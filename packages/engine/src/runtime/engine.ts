/**
 * The engine: opens, lists and manages sessions, and holds what they share. A protocol server and
 * the command-line tool both sit on this API. See README.md in this folder.
 */

import { randomUUID } from "node:crypto";
import { open as openFile, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  type AgentDefinition,
  loadInstructions,
  readAgentSetting,
  readSessionAgents,
  renderInstructions,
  type Settings,
} from "@dawg/compat";
import type {
  ClientCapabilities,
  ForkPoint,
  OutputFormat,
  PermissionMode,
  SessionSummary as ProtocolSummary,
  SessionStatus,
} from "@dawg/protocol";
import { type MainAgent, resolveMainAgent } from "../agents/main-agent.ts";
import { mapEffort, SubagentManager } from "../agents/manager.ts";
import { AgentRegistry } from "../agents/registry.ts";
import { childPaths, parentOfChild } from "../agents/store.ts";
import { CheckpointStore, DEFAULT_CHECKPOINT_RETENTION } from "../checkpoints/index.ts";
import type { RequestPriority } from "../contracts/model.ts";
import { DEFAULT_TOOL_LIMITS } from "../contracts/tools.ts";
import { DawgChats } from "../dawgs/chats.ts";
import { isDawgFolder, refuseDawgFolders, withoutGitIn } from "../dawgs/coding-refused.ts";
import type { DawgMemberLink } from "../dawgs/group-member.ts";
import { DawgGroups } from "../dawgs/groups.ts";
import { type DawgRunLink, HANDOFF_WAIT_MS, type HandoffTeam } from "../dawgs/handoffs.ts";
import type { DawgRole } from "../dawgs/role.ts";
import { DawgRoster } from "../dawgs/roster.ts";
import { DawgRunner } from "../dawgs/runner.ts";
import { DawgStore } from "../dawgs/store.ts";
import { DawgWorkspace } from "../dawgs/workspace.ts";
import { AppWorktreeHooks } from "../hooks/app-worktrees.ts";
import { DEFAULT_LOOP_LIMITS, type IdKind } from "../loop/types.ts";
import { DEFAULT_LSP_OPTIONS, LspManager } from "../lsp/manager.ts";
import { McpManager } from "../mcp/manager.ts";
import { autoMemoryEnabled, type MemoryIndex } from "../memory/index.ts";
import { gatedClient } from "../model/background.ts";
import { BackgroundGates } from "../model/gate.ts";
import { type SlotPool, SlotScheduler, scheduledClient } from "../model/slots.ts";
import { autoModeRefusal, type ClassifierTarget } from "../permissions/auto/index.ts";
import { createPermissionEngine } from "../permissions/index.ts";
import { PluginManager } from "../plugins/manager.ts";
import { createPluginSecretStore, PluginValues } from "../plugins/values.ts";
import { PreviewRouter } from "../preview/router.ts";
import { PREVIEW_TOOLS } from "../preview/tools.ts";
import { renderProjectText } from "../prompt/project-text.ts";
import { SandboxHost } from "../sandbox/runtime.ts";
import { DurableSchedules } from "../schedule/durable.ts";
import {
  type SessionRecord,
  SessionStore,
  SessionStoreError,
  type SessionWriter,
  type SessionSummary as StoredSummary,
} from "../session/index.ts";
import { StructuredOutput } from "../structured-output/index.ts";
import { CODE_TOOLS, CORE_TOOLS, SCHEDULING_TOOLS, WEB_TOOLS } from "../tools/index.ts";
import { INTERACTIVE_TOOLS } from "../tools/interactive/index.ts";
import { type CodeTrust, NO_CODE_TRUST } from "../trust/index.ts";
import type { EngineContext } from "./context.ts";
import { gatherEnvironment } from "./environment.ts";
import { RuntimeError } from "./errors.ts";
import { EventLog, type LoggedEvent, type ReplayPage } from "./event-log.ts";
import { chooseStart, type RuntimeInit, SessionRuntime } from "./session.ts";
import { loadSessionSettings } from "./settings-reload.ts";
import { readSidecar, type Sidecar, writeSidecar } from "./sidecar.ts";
import { eventsFromRecords, promptSeqOf, promptSeqs } from "./transcript.ts";
import {
  DEFAULT_RUNTIME_LIMITS,
  type EngineOptions,
  type ForkSessionOptions,
  type ListSessionsOptions,
  type NewSessionOptions,
  type ResumeSessionOptions,
} from "./types.ts";

const EVENTS_FILE = "events.jsonl";

function defaultNewId(kind: IdKind): string {
  return `${kind}-${randomUUID()}`;
}

/** Phase 6: where a stored session is kept: with its project's sessions, or with its dawg's chats. */
interface Place {
  store: SessionStore;
  /** What it is filed under there: its working directory. */
  cwd: string;
  /** The dawg whose chat it is, or null. */
  dawgId: string | null;
}

export class Engine {
  readonly store: SessionStore;
  /** Added (Phase 6): the dawgs, and who watches them (../dawgs). */
  readonly dawgs: DawgRoster;
  /** Added (Phase 6, milestone 2): their chats (../dawgs/chats.ts). */
  readonly chats: DawgChats;
  /** Added (Phase 6, milestone 7): their group chats (../dawgs/groups.ts). */
  readonly groups: DawgGroups;
  /** Added (Phase 6, milestone 12): their runs with nobody there (../dawgs/runner.ts). */
  readonly runner: DawgRunner;
  /** Added (Phase 6, milestone 17): their homes and copies of repositories (../dawgs/workspace.ts). */
  readonly workspace: DawgWorkspace;
  readonly #ctx: EngineContext;
  readonly #open = new Map<string, SessionRuntime>();
  readonly #listeners = new Set<(event: LoggedEvent) => void>();
  /** Sessions `deleteSession` is deleting right now; nothing may open them meanwhile. */
  readonly #deleting = new Set<string>();
  /** One scheduler per pool of model slots, so sessions on one server share its slots. */
  readonly #schedulers = new WeakMap<SlotPool, SlotScheduler>();

  constructor(options: EngineOptions) {
    const clock = options.clock ?? Date.now;
    const tools = options.tools ?? [
      ...CORE_TOOLS,
      ...INTERACTIVE_TOOLS,
      ...WEB_TOOLS,
      // Round 6: CronCreate, CronList, CronDelete, ScheduleWakeup and Monitor (../schedule).
      ...SCHEDULING_TOOLS,
      // Round 6: NotebookEdit and LSP (../lsp).
      ...CODE_TOOLS,
      // Round 9: the preview tools, offered only where the client has a preview (../preview).
      ...PREVIEW_TOOLS,
    ];
    const webSearch = options.webSearch ?? (() => null);
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    if (toolMap.size !== tools.length) throw new Error("Two tools share a name.");
    const profile = options.profile;
    // Round 6: the language servers sessions share (../lsp); none when the options say so.
    const lsp =
      options.lsp === false
        ? undefined
        : new LspManager({
            homeDir: options.homeDir,
            trust: options.trust ?? NO_CODE_TRUST,
            ...DEFAULT_LSP_OPTIONS,
            ...options.lsp,
          });
    // Round 5: plugins (../plugins). Their MCP servers join each plan of the MCP manager.
    const plugins = new PluginManager({
      homeDir: options.homeDir,
      storeRoot: options.storeRoot,
      ...(options.plugins?.git === undefined ? {} : { git: options.plugins.git }),
      // Round 9: npm for npm sources, and where plugins' sensitive values are kept.
      ...(options.plugins?.npm === undefined ? {} : { npm: options.plugins.npm }),
      values: new PluginValues({
        storeRoot: options.storeRoot,
        secrets: createPluginSecretStore({
          dataRoot: options.storeRoot,
          ...(options.plugins?.env === undefined ? {} : { env: options.plugins.env }),
        }),
      }),
      // Review (round 9): a plugin's language servers are checked again once it changes.
      changed: async () => {
        await lsp?.refreshAll();
      },
    });
    const storeOptions = {
      root: options.storeRoot,
      now: () => new Date(clock()),
      ...(options.durability === undefined ? {} : { durability: options.durability }),
    };
    this.store = new SessionStore(storeOptions);
    this.dawgs = new DawgRoster({
      store: new DawgStore({
        dataRoot: options.storeRoot,
        now: clock,
        ...(options.takeDawgAway === undefined ? {} : { takeAway: options.takeDawgAway }),
      }),
      now: clock,
    });
    this.#ctx = {
      store: this.store,
      storeRoot: options.storeRoot,
      homeDir: options.homeDir,
      models: options.models,
      assembler: options.assembler,
      compactor: options.compactor,
      estimator: options.estimator,
      profileFor: typeof profile === "function" ? profile : () => profile,
      permissions: options.permissions ?? createPermissionEngine(),
      tools,
      toolMap,
      toolLimits: { ...DEFAULT_TOOL_LIMITS, ...options.toolLimits },
      limits: { ...DEFAULT_LOOP_LIMITS, ...DEFAULT_RUNTIME_LIMITS, ...options.limits },
      capabilities: {
        permissionPrompts: true,
        questions: true,
        planApproval: true,
        elicitation: true,
        ...options.capabilities,
      },
      settingsFlags: options.settingsFlags,
      ...(options.promptSet === undefined ? {} : { promptSet: options.promptSet }),
      ...(options.projectText === undefined ? {} : { projectText: options.projectText }),
      ...(options.callbackHooks === undefined ? {} : { callbackHooks: options.callbackHooks }),
      ...(options.skillNames === undefined ? {} : { skillNames: options.skillNames }),
      ...(options.noSkillShell === true ? { noSkillShell: true } : {}),
      externalImports: options.externalImports ?? "block",
      ripgrepPath: options.ripgrepPath ?? null,
      generateTitles: options.generateTitles ?? true,
      trust: options.trust ?? NO_CODE_TRUST,
      subagents: options.subagents ?? true,
      checkpointRetention: options.checkpointRetention ?? DEFAULT_CHECKPOINT_RETENTION,
      autoMemory: options.autoMemory ?? false,
      statusLine: options.statusLine ?? true,
      scheduling: options.scheduling ?? true,
      // Round 8: durable tasks, one store per data root (../schedule/durable.ts).
      durable: new DurableSchedules({
        storeRoot: options.storeRoot,
        now: clock,
        tickMs: options.limits?.scheduleTickMs ?? DEFAULT_RUNTIME_LIMITS.scheduleTickMs,
      }),
      sandbox: new SandboxHost(
        options.sandboxAvailability === undefined
          ? {}
          : { availability: options.sandboxAvailability },
      ),
      mcp: new McpManager({
        homeDir: options.homeDir,
        storeRoot: options.storeRoot,
        trust: options.trust ?? NO_CODE_TRUST,
        plugins: async (input) =>
          (await plugins.components(input.cwd, input.projectDir).catch(() => null))?.mcpServers ??
          [],
        ...options.mcp,
      }),
      plugins,
      ...(lsp === undefined ? {} : { lsp }),
      // Round 6: main sessions' pull requests (../pull-request), unless the options say none.
      ...(options.pullRequests === false ? {} : { pullRequests: options.pullRequests ?? {} }),
      // Round 9: preview tool calls to the windows that hold the sessions (../preview).
      preview: new PreviewRouter(),
      clock,
      newId: options.newId ?? defaultNewId,
      // Phase 6, milestone 17 (review): git is never asked about a dawg's folder, whoever asks.
      environment: withoutGitIn(options.storeRoot, options.environment ?? gatherEnvironment),
      slots: (pool) => {
        let scheduler = this.#schedulers.get(pool);
        if (scheduler === undefined) {
          scheduler = new SlotScheduler(pool.slots);
          this.#schedulers.set(pool, scheduler);
        }
        return scheduler;
      },
      conversations: new Map(),
      gates: new BackgroundGates(options.backgroundWork),
      publish: (event) => {
        for (const listener of this.#listeners) {
          try {
            listener(event);
          } catch {
            // One failing listener must not affect the others.
          }
        }
      },
      onClosed: (runtime) => {
        if (this.#open.get(runtime.id) === runtime) this.#open.delete(runtime.id);
        this.chats.closed(runtime);
      },
      services: () => ({ searchProvider: webSearch() }),
    };
    this.chats = new DawgChats(this.dawgs, {
      ctx: this.#ctx,
      newStore: (folder) => new SessionStore({ ...storeOptions, folder }),
      get: (sessionId) => this.#open.get(sessionId),
      openSessions: () => this.openSessions(),
      start: ({ writer, ...init }) => this.#start(writer, init.dawg.home, init),
      summary: (place, stored) => this.#summaryOf(place, stored),
    });
    this.groups = new DawgGroups({
      ctx: this.#ctx,
      dawgs: this.dawgs.store,
      chats: this.chats,
      roster: this.dawgs,
      newStore: (folder) => new SessionStore({ ...storeOptions, folder }),
    });
    this.dawgs.followGroups(this.groups);
    this.runner = new DawgRunner(
      {
        store: this.dawgs.store,
        roster: this.dawgs,
        chats: this.chats,
        dataRoot: options.storeRoot,
        now: clock,
        askWaitMs: this.#ctx.limits.handoffWaitMs ?? HANDOFF_WAIT_MS,
        // Phase 6, milestone 18: what its dawgs' triggers watch with.
        engine: this.#ctx,
      },
      options.dawgRuns,
    );
    this.chats.useRunner(this.runner);
    // Phase 6, milestone 14: a coding session's workflows hand their dawg steps to the chats.
    this.#ctx.dawgTeam = this.chats;
    // Phase 6, milestone 13: a resting dawg with a report to read says so on the roster.
    this.dawgs.followReports(this.runner.reads);
    // Phase 6, milestone 15: and when its next job is due; its watchers hear when its jobs change.
    this.dawgs.followJobs(this.runner.jobs);
    this.workspace = new DawgWorkspace({
      ctx: this.#ctx,
      store: this.dawgs.store,
      chats: this.chats,
      askWaitMs: this.#ctx.limits.handoffWaitMs ?? HANDOFF_WAIT_MS,
      now: clock,
    });
  }

  /** Events of every session open in this engine. Returns a function that stops them. */
  subscribe(listener: (event: LoggedEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** The data root (`~/.dawg`): sessions, plans, the person's agents' memory. */
  get storeRoot(): string {
    return this.#ctx.storeRoot;
  }

  /** Consent for the code a setup supplies (hooks, MCP servers). */
  get trust(): CodeTrust {
    return this.#ctx.trust;
  }

  /** The MCP servers every session shares (../mcp). */
  get mcp(): McpManager {
    return this.#ctx.mcp;
  }

  /** Installed plugins and marketplaces (../plugins). */
  get plugins(): PluginManager {
    return this.#ctx.plugins;
  }

  /** Added (round 6): the language servers sessions share (../lsp); null when there are none. */
  /** Added (round 9): where preview tool calls go to the windows that hold their sessions. */
  get preview(): PreviewRouter {
    return this.#ctx.preview;
  }

  get lsp(): LspManager | null {
    return this.#ctx.lsp ?? null;
  }

  /**
   * Added (round 8): where one side request outside any session goes (Settings → Permissions'
   * review of auto mode's rules, ../permissions/auto/host-handlers.ts): the configured model's
   * side client, the helper when there is one, through its pool's scheduler as a session's side
   * requests go, at the model's lowest effort with its profile's template options.
   */
  async sideTarget(): Promise<ClassifierTarget> {
    const connection = await this.#ctx.models.connect(null);
    const side = connection.utility ?? { client: connection.client };
    const scheduled =
      side.pool === undefined
        ? side.client
        : scheduledClient(side.client, this.#ctx.slots(side.pool), { owner: "settings" });
    // Phase 6, milestone 10: the person waits for it, so background work gives way to it.
    const client = gatedClient(scheduled, {
      gate: (endpoint) => this.#ctx.gates.ofSide(connection, endpoint),
    });
    const endpoint = side.client.endpoint;
    const weakest = endpoint.template?.reasoningEffortLevels?.[0];
    const kwargs = this.#ctx.profileFor(endpoint).chatTemplateKwargs;
    return {
      client,
      ...(side.pool === undefined && side.slot !== undefined ? { slot: side.slot } : {}),
      ...(weakest === undefined ? {} : { reasoningEffort: weakest }),
      ...(kwargs === null ? {} : { chatTemplateKwargs: kwargs }),
    };
  }

  #worktreeHooks: AppWorktreeHooks | null = null;

  /** Added (round 5): WorktreeCreate and WorktreeRemove for the app's worktree sessions. */
  get worktreeHooks(): AppWorktreeHooks {
    this.#worktreeHooks ??= new AppWorktreeHooks({
      homeDir: this.#ctx.homeDir,
      storeRoot: this.#ctx.storeRoot,
      trust: this.#ctx.trust,
      now: this.#ctx.clock,
      ...(this.#ctx.settingsFlags === undefined ? {} : { settingsFlags: this.#ctx.settingsFlags }),
    });
    return this.#worktreeHooks;
  }

  /** An open session, or undefined. */
  get(sessionId: string): SessionRuntime | undefined {
    return this.#open.get(sessionId);
  }

  openSessions(): SessionRuntime[] {
    return [...this.#open.values()];
  }

  /** Creates a session in a directory and opens it. */
  async createSession(
    options: NewSessionOptions,
    /** For SessionStart hooks: "clear" when `/clear` made it. */
    startSource: "startup" | "clear" = "startup",
    /**
     * Round 5 (review): what `/clear` carries over: a project's settings file named the agent.
     * Round 9: and which working directories the person added, of those it passes.
     */
    carried: { agentFromProject?: boolean; personDirectories?: readonly string[] } = {},
  ): Promise<SessionRuntime> {
    const ctx = this.#ctx;
    const cwd = path.resolve(options.cwd);
    // Phase 6, milestone 17 (review): no coding session works in a dawg's folder, or reaches one.
    refuseDawgFolders(ctx.storeRoot, [
      cwd,
      ...(options.projectDir === undefined ? [] : [options.projectDir]),
      ...(options.additionalDirectories ?? []).map((d) => path.resolve(cwd, d)),
      // `--add-dir`, the person's flag.
      ...(ctx.settingsFlags?.addDirs ?? []).map((d) => path.resolve(cwd, d)),
    ]);
    await assertDirectory(cwd);
    // Added (round 4): `--agents`, read whole before anything is written.
    const sessionAgents = sessionAgentsOf(options.agents);
    // Added (round 7 follow-up): so is the output schema.
    const output = await structuredOutputOf(options.outputFormat);
    // A worktree session belongs to its main project: personal settings come from there.
    const projectDir = options.projectDir === undefined ? cwd : path.resolve(options.projectDir);
    if (projectDir !== cwd) await assertDirectory(projectDir);
    const { settings, stamp: settingsStamp } = await loadSessionSettings({
      projectDir: cwd,
      localDir: projectDir,
      homeDir: ctx.homeDir,
      ...(ctx.settingsFlags === undefined ? {} : { flags: ctx.settingsFlags }),
    });
    // Added (round 5): the agent it runs as: `--agent` (session.create's `agent`), else the
    // `agent` setting. One asked for by name must exist; the setting's is skipped with a notice.
    // Round 5 (review): an `agent` of null is none, the setting not read.
    const fromSetting =
      options.agent === undefined
        ? (await readAgentSetting({ projectDir: cwd, localDir: projectDir, homeDir: ctx.homeDir }))
            .setting
        : null;
    const main = await this.#mainAgent({
      name: options.agent ?? fromSetting?.name ?? null,
      strict: options.agent !== undefined && startSource !== "clear",
      cwd,
      projectDir,
      settings,
      ...(sessionAgents === undefined ? {} : { sessionAgents }),
    });
    // Round 5 (review): an agent a project's settings file names never gets bypassPermissions;
    // `--agent`, the dialog's choice and the person's own settings keep the usual rules.
    const agentFromProject =
      main.agent !== null &&
      (carried.agentFromProject === true ||
        (fromSetting !== null && fromSetting.source.scope !== "user"));
    const own =
      main.agent === null || options.mode !== undefined
        ? { mode: null, notice: null }
        : this.#agentModeOf(main, settings, agentFromProject);
    if (own.notice !== null) {
      main.parts.startNotices = [...(main.parts.startNotices ?? []), own.notice];
    }
    // Round 5 (review): kept with the session, so each opening works the agent's mode out again.
    const modeFromAgent = own.mode !== null;
    let mode = options.mode ?? own.mode ?? settings.permissions.defaultMode ?? "default";
    if (mode === "bypassPermissions" && settings.permissions.bypassDisabled) {
      throw new RuntimeError(
        "InvalidState",
        "bypassPermissions mode is turned off by permissions.disableBypassPermissionsMode.",
      );
    }
    // Round 7: auto mode needs the sandbox on and working. Asked for by name, it is refused;
    // from settings or an agent, the session starts in default mode and says why.
    if (mode === "auto") {
      const refusal = autoModeRefusal(settings, () => ctx.sandbox.availability());
      if (refusal !== null) {
        if (options.mode === "auto") throw new RuntimeError("InvalidState", refusal);
        mode = "default";
        main.parts.startNotices = [
          ...(main.parts.startNotices ?? []),
          `This session starts in default mode rather than auto mode. ${refusal}`,
        ];
      }
    }
    const asked = (options.additionalDirectories ?? []).map((d) => path.resolve(cwd, d));
    const directories = unique(
      [...settings.permissions.additionalDirectories, ...asked].filter(
        // Phase 6, milestone 17 (review): one a project's settings name in a dawg's folder too.
        (d) => d !== cwd && !isDawgFolder(ctx.storeRoot, d),
      ),
    );
    // Round 9: the folders whoever made the session named (the app, the library) are the
    // person's, even where a project's settings name them too; auto mode trusts them
    // (`projectDirectories`). `--add-dir` already is, as a flag. `/clear` says which were.
    const personDirectories = unique(
      (carried.personDirectories ?? asked).filter((d) => directories.includes(d)),
    );
    const connection = await ctx.models.connect(options.model ?? null);
    const levels = connection.client.endpoint.template?.reasoningEffortLevels ?? [];
    // Round 5: an agent's own effort, mapped onto the model's levels, unless one was chosen.
    const agentEffort = main.agent?.effort == null ? null : mapEffort(main.agent.effort, levels);
    const effort =
      options.effort !== undefined && levels.includes(options.effort)
        ? options.effort
        : agentEffort;
    const instructions = await loadInstructions({
      cwd,
      homeDir: ctx.homeDir,
      projectDir: cwd,
      externalImports: ctx.externalImports,
    });
    const environment = await ctx.environment({
      cwd,
      additionalDirectories: directories,
      now: ctx.clock(),
    });
    // A session that has the project's text in its notes has it in the first one, so its memory is
    // read here, for the note and the session alike (../prompt/project-text.ts).
    const start = chooseStart(ctx, { settings, connection });
    let projectText = "";
    let memory: MemoryIndex | null | undefined;
    if (start.projectText === "note") {
      memory = start.set.memory
        ? await SessionRuntime.loadMemory({ ctx, settings }, projectDir)
        : null;
      projectText = renderProjectText({
        instructions: renderInstructions(instructions.files),
        memory,
        agentMemory: start.set.memory ? (main.agent?.memory?.prompt ?? "") : "",
      });
    }
    const contextMessage = ctx.assembler.sessionContext(environment, projectText);
    const writer = await this.store.create({
      cwd,
      title: options.title ?? null,
      initialState: {
        mode,
        model: options.model ?? null,
        effort,
        additionalDirectories: directories,
        ...(personDirectories.length === 0 ? {} : { personDirectories }),
        // Round 5: kept with the session, so a resume runs as the same agent.
        ...(main.agent === null ? {} : { agent: main.agent.name }),
        ...(modeFromAgent ? { modeFromAgent: true } : {}),
        ...(agentFromProject ? { agentFromProject: true } : {}),
      },
      // Written as a note, never as a prompt: it must not start a turn.
      initialMessages: [{ ...contextMessage, kind: "note" }],
    });
    const runtime = await this.#start(writer, cwd, {
      ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
      ...(options.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
      ...(sessionAgents === undefined ? {} : { sessionAgents }),
      ...(output === undefined ? {} : { output }),
      ...main.parts,
      ...(memory === undefined ? {} : { memory }),
      settings,
      settingsStamp,
      instructions,
      connection,
      capabilities: options.capabilities,
      ...(options.priority === undefined ? {} : { priority: options.priority }),
      startSource,
      sidecar: {
        v: 1,
        lastSeq: 0,
        projectDir,
        mode,
        model: options.model ?? null,
        effort,
        lastTurnFailed: false,
        forkPoint: null,
        ...(main.agent === null ? {} : { agent: main.agent.name }),
      },
    });
    // The person types meanwhile: the model may as well read what every reply begins with.
    runtime.readStartEarly();
    return runtime;
  }

  /**
   * Added (round 5): the agent a session runs as, settled (../agents/main-agent.ts), with the
   * subagents it may start. With no name, nothing changes. An unknown name is InvalidParams when
   * `strict`, else the session runs without it and says so.
   */
  async #mainAgent(input: {
    name: string | null;
    strict: boolean;
    cwd: string;
    projectDir: string;
    settings: Settings;
    sessionAgents?: readonly AgentDefinition[];
  }): Promise<{
    agent: MainAgent | null;
    parts: { mainAgent?: MainAgent; agents?: SubagentManager; startNotices?: string[] };
  }> {
    const ctx = this.#ctx;
    if (input.name === null) return { agent: null, parts: {} };
    // Round 5 (review): the agents of the plugins in force too, as a subagent sees them. Only an
    // approved plugin's parts arrive (../plugins), so that is their consent.
    const plugins = await ctx.plugins.components(input.cwd, input.projectDir).catch(() => null);
    const registry = await AgentRegistry.load({
      homeDir: ctx.homeDir,
      cwd: input.cwd,
      projectDir: input.projectDir,
      ...(input.sessionAgents === undefined ? {} : { sessionAgents: input.sessionAgents }),
      ...(plugins === null ? {} : { plugins: plugins.agents }),
    });
    const agent = await resolveMainAgent({
      name: input.name,
      registry,
      allows: async (spec) =>
        spec.source === null ? true : ctx.trust.allows(spec.source, input.projectDir),
      memoryOn: ctx.autoMemory && (await autoMemoryEnabled(input.settings.files)),
      storeRoot: ctx.storeRoot,
      projectDir: input.projectDir,
    });
    if (agent === null) {
      const known = registry.names.join(", ");
      if (input.strict) {
        throw new RuntimeError(
          "InvalidParams",
          `There is no agent named ${input.name}. The agents here are: ${known}.`,
        );
      }
      return {
        agent: null,
        parts: {
          startNotices: [
            `There is no agent named ${input.name} any more, so this session runs as dawg itself.`,
          ],
        },
      };
    }
    // Its subagents: those `Agent(a, b)` names, or every one; none when it may start none.
    const manager =
      !ctx.subagents || !agent.spawns
        ? undefined
        : new SubagentManager(
            agent.agentTypes === null ? registry : registry.restrictedTo(agent.agentTypes),
          );
    return {
      agent,
      parts: { mainAgent: agent, ...(manager === undefined ? {} : { agents: manager }) },
    };
  }

  /**
   * Round 5: an agent's own mode, where the settings allow it, with a notice when it is refused.
   * Round 5 (review): never bypassPermissions for an agent a project's settings file named, since
   * a file anyone can commit would otherwise turn every check off for whoever opens the project.
   */
  #agentModeOf(
    main: { agent: MainAgent | null },
    settings: Settings,
    fromProject: boolean,
  ): { mode: PermissionMode | null; notice: string | null } {
    const own = main.agent?.permissionMode ?? null;
    if (own === null) return { mode: null, notice: null };
    if (own === "bypassPermissions" && settings.permissions.bypassDisabled) {
      return { mode: null, notice: null };
    }
    if ((own === "bypassPermissions" || own === "auto") && fromProject) {
      return {
        mode: null,
        notice: `The ${main.agent?.name} agent asks for ${own} mode, which an agent named by a project's settings file never gets, so the session starts in its usual mode.`,
      };
    }
    return { mode: own, notice: null };
  }

  /**
   * Opens a stored session. An already open one is returned as it is; it cannot take other MCP
   * servers then (round 4: they start with the opening).
   */
  async resumeSession(
    sessionId: string,
    options: ResumeSessionOptions = {},
  ): Promise<SessionRuntime> {
    this.#assertNotDeleting(sessionId);
    const live = this.#open.get(sessionId);
    if (live !== undefined) {
      if (options.mcpServers !== undefined || options.strictMcpConfig === true) {
        throw new RuntimeError(
          "InvalidState",
          "This session is open already, so its MCP servers stay as they are. Close it to open it with others.",
        );
      }
      // Added (round 4): so do its own agents (`--agents`).
      if (options.agents !== undefined) {
        throw new RuntimeError(
          "InvalidState",
          "This session is open already, so its agents stay as they are. Close it to open it with others.",
        );
      }
      // Added (round 7 follow-up): and its output schema.
      if (options.outputFormat !== undefined) {
        throw new RuntimeError(
          "InvalidState",
          "This session is open already, so its output schema stays as it is. Close it to open it with another.",
        );
      }
      // Phase 6, milestone 10: and whose work it is.
      if (options.priority !== undefined && options.priority !== live.priority) {
        throw new RuntimeError(
          "InvalidState",
          "This session is open already, so its priority stays as it is. Close it to open it with another.",
        );
      }
      if (options.capabilities !== undefined) live.setCapabilities(options.capabilities);
      return live;
    }
    const place = await this.#locate(sessionId);
    return this.#openStored(place, sessionId, options, null);
  }

  /**
   * Copies a session up to a point into a new session and opens it. The parent may be open and
   * even mid-turn: "end" then stops before the running turn.
   */
  async forkSession(sessionId: string, options: ForkSessionOptions = {}): Promise<SessionRuntime> {
    this.#assertNotDeleting(sessionId);
    const place = await this.#locate(sessionId);
    const { store, cwd } = place;
    // Phase 6, milestone 17 (review): nor is one forked there.
    if (place.dawgId === null) refuseDawgFolders(this.#ctx.storeRoot, [cwd]);
    if (options.cwd !== undefined && path.resolve(options.cwd) !== cwd) {
      throw new RuntimeError(
        "InvalidState",
        "A fork runs in its parent's working directory; a different one is not supported yet.",
      );
    }
    const parent = await store.read(cwd, sessionId);
    const point: ForkPoint = options.point ?? { position: "end" };
    const live = this.#open.get(sessionId);
    const atSeq = forkSeq(parent.records, point, live?.activePromptSeq ?? null);
    const parentTitle = parent.snapshot.state.title;
    const title = options.title ?? (parentTitle === null ? null : `${parentTitle} (fork)`);
    const id = await store.fork(cwd, sessionId, { atSeq, title });
    // The fork's file history is its parent's: turns it did not copy come along hidden, so
    // restoring files still undoes them (../checkpoints).
    await live?.checkpointsIdle();
    await CheckpointStore.copy(
      path.join((await store.paths(cwd, sessionId)).dir, "file-history"),
      path.join((await store.paths(cwd, id)).dir, "file-history"),
      (turnId) => {
        const seq = promptSeqOf(turnId);
        return seq !== null && seq <= atSeq;
      },
    ).catch(() => {});
    // Phase 6: a fork of a chat is another chat of the same dawg.
    const { dawgId } = place;
    if (dawgId !== null) {
      await this.chats.forked({ ...place, dawgId }, sessionId, id);
      return this.chats.resume(dawgId, id, options, point);
    }
    // A fork belongs to its parent's project.
    const parentProject =
      live?.projectDir ??
      (await readSidecar((await store.paths(cwd, sessionId)).dir))?.projectDir ??
      cwd;
    // Phase 6, milestone 10: what is made from background work is background work.
    const priority = options.priority ?? live?.priority;
    return this.#openStored(
      place,
      id,
      { ...options, ...(priority === undefined ? {} : { priority }) },
      point,
      parentProject,
    );
  }

  /** Stored sessions, newest activity first. */
  async listSessions(
    options: ListSessionsOptions = {},
  ): Promise<{ sessions: ProtocolSummary[]; nextCursor: string | null }> {
    const projects =
      options.projectDir === undefined
        ? await this.#projects()
        : [path.resolve(options.projectDir)];
    const all: ProtocolSummary[] = [];
    for (const project of projects) {
      const stored = await this.store
        .list(project, { includeArchived: options.includeArchived ?? false })
        .catch(() => [] as StoredSummary[]);
      for (const s of stored) {
        // Phase 6: whatever is filed here, a dawg's chat is listed under its dawg only.
        if (s.dawg !== undefined) continue;
        const summary = await this.#summaryOf({ store: this.store, cwd: project }, s);
        if (summary !== null) all.push(summary);
      }
    }
    const query = options.query?.trim().toLowerCase() ?? "";
    const matching =
      query === "" ? all : all.filter((s) => (s.title ?? "").toLowerCase().includes(query));
    matching.sort((a, b) =>
      a.lastActivityAt === b.lastActivityAt
        ? b.id.localeCompare(a.id)
        : b.lastActivityAt - a.lastActivityAt,
    );
    const start = options.cursor === undefined ? 0 : Math.max(0, Number(options.cursor) || 0);
    const limit = options.limit ?? matching.length;
    const page = matching.slice(start, start + limit);
    const next = start + page.length;
    return { sessions: page, nextCursor: next < matching.length ? String(next) : null };
  }

  async renameSession(sessionId: string, title: string): Promise<ProtocolSummary> {
    this.#assertNotDeleting(sessionId);
    const live = this.#open.get(sessionId);
    if (live !== undefined) return live.rename(title);
    const { store, cwd, dawgId } = await this.#locate(sessionId);
    await this.#withStoreErrors(() => store.rename(cwd, sessionId, title));
    return this.#storedSummary({ store, cwd, dawgId }, sessionId);
  }

  async archiveSession(sessionId: string, archived = true): Promise<ProtocolSummary> {
    this.#assertNotDeleting(sessionId);
    const live = this.#open.get(sessionId);
    if (live !== undefined) return live.setArchived(archived);
    const { store, cwd, dawgId } = await this.#locate(sessionId);
    await this.#withStoreErrors(() => store.archive(cwd, sessionId, archived));
    return this.#storedSummary({ store, cwd, dawgId }, sessionId);
  }

  /**
   * Deletes a stored session for good, open or not. An open one is closed first: a running turn
   * or compaction is interrupted (its `turn.finished` comes first), then `session.deleted` goes
   * out as its last event. Forks of it keep working. Refused while another process has it open.
   * Meanwhile nothing may open, fork, rename or archive it, so no other window can reopen it
   * half-way; a delete that fails leaves it as it was.
   */
  async deleteSession(sessionId: string): Promise<void> {
    this.#assertNotDeleting(sessionId);
    this.#deleting.add(sessionId);
    try {
      await this.#delete(sessionId);
    } finally {
      this.#deleting.delete(sessionId);
    }
  }

  async #delete(sessionId: string): Promise<void> {
    const { store, cwd } = await this.#locate(sessionId);
    await this.#open.get(sessionId)?.closeDeleted();
    try {
      await store.delete(cwd, sessionId);
    } catch (error) {
      if (error instanceof SessionStoreError && error.code === "not-found") {
        throw new RuntimeError("SessionNotFound", `No session ${sessionId}.`, { cause: error });
      }
      if (error instanceof SessionStoreError && error.code === "locked") {
        throw new RuntimeError(
          "InvalidState",
          "The session is open in another process, such as dawg in a terminal; close it there before deleting it.",
          { cause: error },
        );
      }
      throw error;
    }
    // Round 8: the durable tasks the session made go with it (../schedule/durable.ts).
    await this.#ctx.durable?.removeSession(cwd, sessionId).catch(() => 0);
    // Plans are saved as <storeRoot>/plans/<session id>-<request id>.md. Forks never name them.
    const plans = path.join(this.#ctx.storeRoot, "plans");
    const names = await readdir(plans).catch(() => [] as string[]);
    await Promise.all(
      names
        .filter((name) => name.startsWith(`${sessionId}-`) && name.endsWith(".md"))
        .map((name) => rm(path.join(plans, name), { force: true }).catch(() => {})),
    );
  }

  /** Stored events after a sequence number, whether or not the session is open. */
  async replay(sessionId: string, afterSeq: number, limit?: number): Promise<ReplayPage> {
    const live = this.#open.get(sessionId);
    if (live !== undefined) return live.eventsAfter(afterSeq, limit);
    const child = await this.#replayChild(sessionId, afterSeq, limit);
    if (child !== null) return child;
    // Phase 6, milestone 6: a dawg's run for a teammate, while it works or after.
    const run = await this.#replayRun(sessionId, afterSeq, limit);
    if (run !== null) return run;
    // Phase 6, milestone 7: a group chat, and a member's session in one.
    const group = await this.groups.replay(sessionId, afterSeq, limit);
    if (group !== null) return group;
    const member = await this.#replayMember(sessionId, afterSeq, limit);
    if (member !== null) return member;
    const { store, cwd } = await this.#locate(sessionId);
    const paths = await store.paths(cwd, sessionId);
    const file = path.join(paths.dir, EVENTS_FILE);
    if (EventLog.hasEvents(file)) return EventLog.read(file, afterSeq, limit);
    // No log yet: describe the transcript, numbered as opening the session would number it.
    const { records } = await store.read(cwd, sessionId);
    const events = eventsFromRecords(records).map((e, i) => ({
      event: e.event,
      payload: { sessionId, seq: i + 1, time: e.time, ...(e.fields as Record<string, unknown>) },
    })) as ReplayPage["events"];
    const after = events.filter((e) => e.payload.seq > afterSeq);
    const cut = limit !== undefined && after.length > limit;
    return {
      events: cut ? after.slice(0, limit) : after,
      lastSeq: events.length,
      hasMore: cut,
    };
  }

  /**
   * Phase 6: the person changes a session's mode. A chat's is its dawg's, so it changes in the
   * dawg's record and in every chat with it.
   */
  async setMode(runtime: SessionRuntime, mode: PermissionMode): Promise<PermissionMode> {
    if (runtime.dawg === null) return runtime.setMode(mode);
    await this.chats.setMode(runtime, runtime.dawg, mode);
    return runtime.mode;
  }

  /**
   * `/clear`: closes the session and opens a new one in the same directory with the same mode,
   * model, effort and directories. The old session stays stored and resumable.
   */
  async clearSession(sessionId: string): Promise<SessionRuntime> {
    const old = this.#open.get(sessionId);
    if (old === undefined)
      throw new RuntimeError("InvalidState", `Session ${sessionId} is not open.`);
    if (old.busy) throw new RuntimeError("SessionBusy", "A turn is running.");
    // Phase 6: a chat is followed by another chat of its dawg, in its place.
    if (old.dawg !== null) return this.chats.clear(old, old.dawg);
    const model = old.modelSetting;
    const effort = old.effort;
    const options: NewSessionOptions = {
      cwd: old.cwd,
      projectDir: old.projectDir,
      // Round 5 (review): a mode the agent gave is worked out again from the agent as it is now.
      ...(old.modeFromAgent ? {} : { mode: old.mode }),
      additionalDirectories: old.additionalDirectories,
      capabilities: old.capabilities,
      ...(model === null ? {} : { model }),
      ...(effort === null ? {} : { effort }),
      // Round 5: the new session runs as the same agent, or as none when it ran as none.
      agent: old.agentName,
      // Round 7 follow-up: and still owes its answers in the same shape.
      ...(old.outputFormat === null ? {} : { outputFormat: old.outputFormat }),
      // Phase 6, milestone 10: and is the same one's work.
      priority: old.priority,
    };
    await old.close("clear");
    return this.createSession(options, "clear", {
      agentFromProject: old.agentFromProject,
      personDirectories: old.personDirectories,
    });
  }

  /** Closes every open session. */
  async close(): Promise<void> {
    // Phase 6, milestone 12: the runs nobody watches first: one that waits is let go as it is.
    await this.runner.close();
    // Phase 6, milestone 7: a group chat closes its member first.
    await this.groups.close();
    await Promise.all([...this.#open.values()].map((s) => s.close()));
    // Runs claimed for the sessions just closed go back to their files first (review, round 8).
    await this.#ctx.durable?.close();
    await this.#ctx.mcp.close();
    await this.#ctx.lsp?.close();
    // The sandbox's proxy stops once no engine in the process uses it.
    await this.#ctx.sandbox.close();
  }

  // -------------------------------------------------------------------------------------------

  async #openStored(
    { cwd, dawgId }: Place,
    sessionId: string,
    options: ResumeSessionOptions,
    forkPoint: ForkPoint | null,
    /** The project when the session's side folder does not say (a new fork). */
    projectFallback: string = cwd,
  ): Promise<SessionRuntime> {
    this.#assertNotDeleting(sessionId);
    // Phase 6: a chat is opened as its dawg's, whoever asks for it by its id (../dawgs/chats.ts).
    if (dawgId !== null) {
      await this.chats.assertOwnSetup(dawgId, options);
      return this.chats.resume(dawgId, sessionId, options, forkPoint);
    }
    const ctx = this.#ctx;
    // Phase 6, milestone 17 (review): a coding session filed for a dawg's folder stays shut.
    refuseDawgFolders(ctx.storeRoot, [cwd, projectFallback]);
    // Added (round 4): `--agents` with `--resume`, read whole before the session opens.
    const sessionAgents = sessionAgentsOf(options.agents);
    // Added (round 7 follow-up): the output schema for this opening, likewise.
    const output = await structuredOutputOf(options.outputFormat);
    const writer = await this.#withStoreErrors(() => this.store.open(cwd, sessionId));
    try {
      const paths = await this.store.paths(cwd, sessionId);
      const stored = await readSidecar(paths.dir);
      const projectDir = stored?.projectDir ?? projectFallback;
      const { settings, stamp: settingsStamp } = await loadSessionSettings({
        projectDir: cwd,
        localDir: projectDir,
        homeDir: ctx.homeDir,
        ...(ctx.settingsFlags === undefined ? {} : { flags: ctx.settingsFlags }),
      });
      const instructions = await loadInstructions({
        cwd,
        homeDir: ctx.homeDir,
        projectDir: cwd,
        externalImports: ctx.externalImports,
      });
      const connection = await ctx.models.connect(writer.snapshot.state.model);
      const state = writer.snapshot.state;
      // Round 5: it runs as the agent it was created with, while that agent is still defined.
      const main = await this.#mainAgent({
        name: state.agent ?? null,
        strict: false,
        cwd,
        projectDir,
        settings,
        ...(sessionAgents === undefined ? {} : { sessionAgents }),
      });
      // Round 5 (review): a mode the agent gave is the agent's as it is now, approval and the
      // project rule included; one the person chose stays as it was.
      if (state.modeFromAgent === true) {
        const own = this.#agentModeOf(main, settings, state.agentFromProject === true);
        let next = own.mode ?? settings.permissions.defaultMode ?? "default";
        if (next === "bypassPermissions" && settings.permissions.bypassDisabled) next = "default";
        if (own.notice !== null) {
          main.parts.startNotices = [...(main.parts.startNotices ?? []), own.notice];
        }
        if (next !== state.mode) await writer.setState({ mode: next });
      }
      // Round 7: a session left in auto mode opens in default mode while auto mode cannot run.
      if (writer.snapshot.state.mode === "auto") {
        const refusal = autoModeRefusal(settings, () => ctx.sandbox.availability());
        if (refusal !== null) {
          await writer.setState({ mode: "default" });
          main.parts.startNotices = [
            ...(main.parts.startNotices ?? []),
            `This session opens in default mode rather than auto mode. ${refusal}`,
          ];
        }
      }
      const sidecar: Sidecar = {
        v: 1,
        lastSeq: stored?.lastSeq ?? 0,
        projectDir,
        mode: writer.snapshot.state.mode,
        model: state.model,
        effort: state.effort,
        lastTurnFailed: stored?.lastTurnFailed ?? false,
        forkPoint: forkPoint ?? stored?.forkPoint ?? null,
        ...(main.agent === null ? {} : { agent: main.agent.name }),
      };
      return await this.#start(writer, cwd, {
        // Round 4: the servers given for this opening (`--mcp-config` with `--resume`), never
        // those of an earlier one.
        ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
        ...(options.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
        // Round 4: likewise the agents given for this opening (`--agents` with `--resume`).
        ...(sessionAgents === undefined ? {} : { sessionAgents }),
        ...(output === undefined ? {} : { output }),
        ...main.parts,
        settings,
        settingsStamp,
        instructions,
        connection,
        capabilities: options.capabilities,
        ...(options.priority === undefined ? {} : { priority: options.priority }),
        startSource: forkPoint === null ? "resume" : "fork",
        sidecar,
      });
    } catch (error) {
      if (!writer.closed) await writer.close().catch(() => {});
      throw error;
    }
  }

  async #start(
    writer: SessionWriter,
    cwd: string,
    init: {
      settings: Settings;
      settingsStamp: string;
      instructions: Awaited<ReturnType<typeof loadInstructions>>;
      connection: Awaited<ReturnType<EngineContext["models"]["connect"]>>;
      capabilities: Partial<ClientCapabilities> | undefined;
      /** Phase 6, milestone 10: whose work it is; the person's when left out. */
      priority?: RequestPriority;
      sidecar: Sidecar;
      /** Why it opened, for SessionStart hooks. */
      startSource: "startup" | "resume" | "clear" | "fork";
      /** The session's own MCP servers. */
      mcpServers?: Readonly<Record<string, unknown>>;
      /** Only `mcpServers` (`--strict-mcp-config`). */
      strictMcpConfig?: boolean;
      /** Added (round 4): the session's own agents (`--agents`), over every agent file. */
      sessionAgents?: readonly AgentDefinition[];
      /** Added (round 5): the agent it runs as, with the subagents that agent may start. */
      mainAgent?: MainAgent;
      agents?: SubagentManager;
      startNotices?: string[];
      /** Added (round 7 follow-up): its structured output, for this opening. */
      output?: StructuredOutput;
      /** Added (Phase 6): a dawg's chat: its role, what it replaces, and where it is kept. */
      dawg?: DawgRole;
      ctx?: EngineContext;
      /** Added (Phase 6, milestone 6): what a dawg's handoffs are given of the engine. */
      team?: HandoffTeam;
      /** Added (Phase 6, milestone 6): a run, held by the handoff that started it, not here. */
      run?: DawgRunLink;
      /** Added (Phase 6, milestone 7): a member session, held by its group chat, not here. */
      member?: DawgMemberLink;
    } & Pick<RuntimeInit, "memory" | "skills" | "pluginParts" | "outputStyle" | "unattended">,
  ): Promise<SessionRuntime> {
    const ctx = init.ctx ?? this.#ctx;
    const sessionId = writer.sessionId;
    let log: EventLog | null = null;
    try {
      const { records } = await ctx.store.read(cwd, sessionId);
      const paths = await ctx.store.paths(cwd, sessionId);
      log = EventLog.open(path.join(paths.dir, EVENTS_FILE), sessionId, ctx.clock);
      if (log.lastSeq === 0 && records.length > 1) {
        // A fork, or a session written without events: describe its transcript once.
        for (const e of eventsFromRecords(records)) log.emit(e.event, e.fields as never, e.time);
      }
      await writeSidecar(paths.dir, init.sidecar);
      // Added (round 4): with agents of its own, the session's subagents are loaded here with
      // them; otherwise the runtime loads them from the folders.
      const agents =
        init.agents ??
        (init.sessionAgents === undefined || !ctx.subagents
          ? undefined
          : await SubagentManager.load({
              homeDir: ctx.homeDir,
              cwd,
              projectDir: init.sidecar.projectDir,
              sessionAgents: init.sessionAgents,
            }));
      const runtime = await SessionRuntime.start({
        ctx,
        writer,
        records,
        log,
        settings: init.settings,
        settingsStamp: init.settingsStamp,
        instructions: init.instructions,
        connection: init.connection,
        capabilities: { ...ctx.capabilities, ...init.capabilities },
        ...(init.priority === undefined ? {} : { priority: init.priority }),
        sessionDir: paths.dir,
        sidecar: init.sidecar,
        startSource: init.startSource,
        ...(init.mcpServers === undefined ? {} : { mcpServers: init.mcpServers }),
        ...(init.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
        ...(agents === undefined ? {} : { agents }),
        ...(init.mainAgent === undefined ? {} : { mainAgent: init.mainAgent }),
        ...(init.startNotices === undefined ? {} : { startNotices: init.startNotices }),
        ...(init.output === undefined ? {} : { output: init.output }),
        ...(init.dawg === undefined ? {} : { dawg: init.dawg }),
        ...(init.team === undefined ? {} : { team: init.team }),
        ...(init.run === undefined ? {} : { run: init.run }),
        ...(init.member === undefined ? {} : { member: init.member }),
        ...(init.unattended === undefined ? {} : { unattended: init.unattended }),
        ...(init.memory === undefined ? {} : { memory: init.memory }),
        ...(init.skills === undefined ? {} : { skills: init.skills }),
        ...(init.pluginParts === undefined ? {} : { pluginParts: init.pluginParts }),
        ...(init.outputStyle === undefined ? {} : { outputStyle: init.outputStyle }),
      });
      // Phase 6, milestone 6: a run is no connection's to open: its handoff holds it. Milestone 7:
      // nor is a member session, which its group chat holds. Milestone 12: nor is a run nobody
      // watches, which the runner holds.
      if (init.run === undefined && init.member === undefined && init.unattended === undefined) {
        this.#open.set(sessionId, runtime);
      }
      return runtime;
    } catch (error) {
      log?.close();
      await writer.close().catch(() => {});
      throw error;
    }
  }

  #assertNotDeleting(sessionId: string): void {
    if (this.#deleting.has(sessionId)) {
      throw new RuntimeError("InvalidState", "This session is being deleted.");
    }
  }

  /**
   * A subagent's events (../agents): read-only, from its runtime while it works, else from its
   * log in its parent's `subagents/` folder. Null when the id is not a subagent's.
   */
  async #replayChild(id: string, afterSeq: number, limit?: number): Promise<ReplayPage | null> {
    const parent = parentOfChild(id);
    if (parent === null) return null;
    const live = this.#open.get(parent.parentId)?.agents?.runtimeOf(id);
    if (live !== undefined) return live.eventsAfter(afterSeq, limit);
    let dir: string;
    try {
      const { store, cwd } = await this.#locate(parent.parentId);
      dir = (await store.paths(cwd, parent.parentId)).dir;
    } catch {
      return null;
    }
    const paths = childPaths(dir, id);
    const file = path.join(paths.dir, EVENTS_FILE);
    if (EventLog.hasEvents(file)) return EventLog.read(file, afterSeq, limit);
    const exists = await stat(paths.file).then(
      () => true,
      () => false,
    );
    if (!exists) return null;
    return { events: [], lastSeq: 0, hasMore: false };
  }

  /**
   * Phase 6, milestone 6: a dawg's run's events, read-only: from its session while it works, else
   * from its log in its dawg's `runs/`. Null when the id is no run's.
   */
  async #replayRun(id: string, afterSeq: number, limit?: number): Promise<ReplayPage | null> {
    const live = this.chats.runOf(id);
    if (live !== undefined) return live.eventsAfter(afterSeq, limit);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) return null;
    const place = await this.chats.findRun(id).catch(() => null);
    if (place === null) return null;
    const { dir } = await place.store.paths(place.cwd, id);
    const file = path.join(dir, EVENTS_FILE);
    if (EventLog.hasEvents(file)) return EventLog.read(file, afterSeq, limit);
    return { events: [], lastSeq: 0, hasMore: false };
  }

  /**
   * Phase 6, milestone 7: a member session's events, read-only: from its session while it speaks,
   * else from its log in its dawg's `chats/`. Null when the id is no member session's.
   */
  async #replayMember(id: string, afterSeq: number, limit?: number): Promise<ReplayPage | null> {
    const live = this.chats.memberOf(id);
    if (live !== undefined) return live.eventsAfter(afterSeq, limit);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) return null;
    const place = await this.chats.findMember(id).catch(() => null);
    if (place === null) return null;
    const { dir } = await place.store.paths(place.cwd, id);
    const file = path.join(dir, EVENTS_FILE);
    if (EventLog.hasEvents(file)) return EventLog.read(file, afterSeq, limit);
    return { events: [], lastSeq: 0, hasMore: false };
  }

  /** Where a stored session is, and the working directory it is filed under there. */
  async #locate(sessionId: string): Promise<Place> {
    const live = this.#open.get(sessionId);
    if (live !== undefined) {
      return { store: live.store, cwd: live.cwd, dawgId: live.dawg?.id ?? null };
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
      throw new RuntimeError("SessionNotFound", `No session ${sessionId}.`);
    }
    // Phase 6: looked for first, so a copy of a chat among the projects' sessions never stands in
    // for it.
    const chat = await this.chats.find(sessionId);
    if (chat !== null) return chat;
    const root = path.join(this.#ctx.storeRoot, "projects");
    const folders = await readdir(root).catch(() => [] as string[]);
    for (const folder of folders) {
      const file = path.join(root, folder, "sessions", `${sessionId}.jsonl`);
      const cwd = await readMetaCwd(file);
      if (cwd !== null) return { store: this.store, cwd, dawgId: null };
    }
    throw new RuntimeError("SessionNotFound", `No session ${sessionId}.`);
  }

  /** Every project path that has a session folder. */
  async #projects(): Promise<string[]> {
    const root = path.join(this.#ctx.storeRoot, "projects");
    const folders = await readdir(root).catch(() => [] as string[]);
    const out: string[] = [];
    for (const folder of folders) {
      try {
        const claim = JSON.parse(await readFile(path.join(root, folder, "project.json"), "utf8"));
        if (typeof claim?.path === "string") out.push(claim.path);
      } catch {
        // An unclaimed or damaged folder holds no sessions we can list.
      }
    }
    return out;
  }

  async #summaryOf(
    place: Omit<Place, "dawgId">,
    s: StoredSummary,
  ): Promise<ProtocolSummary | null> {
    const live = this.#open.get(s.id);
    if (live !== undefined) return live.summary();
    if (s.cwd === null || s.damaged !== null) return null;
    const paths = await place.store.paths(place.cwd, s.id);
    const sidecar = await readSidecar(paths.dir);
    // Phase 6: a chat is in its dawg's home as it is now, wherever the data root was before.
    const chat = s.dawg !== undefined;
    return {
      id: s.id,
      title: s.title,
      cwd: chat ? place.cwd : s.cwd,
      projectDir: chat ? place.cwd : (sidecar?.projectDir ?? s.cwd),
      createdAt: Date.parse(s.createdAt),
      lastActivityAt: Date.parse(s.lastActivity),
      status: storedStatus(sidecar, s.status === "error"),
      queuePosition: null,
      mode: sidecar?.mode ?? "default",
      model: sidecar?.model ?? null,
      effort: sidecar?.effort ?? null,
      archived: s.archived,
      forkedFrom:
        s.forkedFrom === null
          ? null
          : { sessionId: s.forkedFrom.sessionId, point: sidecar?.forkPoint ?? { position: "end" } },
      lastSeq: sidecar?.lastSeq ?? 0,
      // Round 5: the agent it runs as.
      ...(sidecar?.agent == null ? {} : { agent: sidecar.agent }),
    };
  }

  async #storedSummary({ store, cwd, dawgId }: Place, sessionId: string): Promise<ProtocolSummary> {
    if (dawgId !== null) {
      const chats = await this.chats.list(dawgId, true);
      const chat = chats.find(({ id }) => id === sessionId);
      if (chat !== undefined) return chat;
    }
    const { snapshot } = await store.read(cwd, sessionId);
    const paths = await store.paths(cwd, sessionId);
    const sidecar = await readSidecar(paths.dir);
    return {
      id: sessionId,
      title: snapshot.state.title,
      cwd: snapshot.meta.cwd,
      projectDir: sidecar?.projectDir ?? snapshot.meta.cwd,
      createdAt: Date.parse(snapshot.meta.time),
      lastActivityAt: Date.parse(snapshot.lastTime),
      status: storedStatus(sidecar, false),
      queuePosition: null,
      mode: snapshot.state.mode ?? "default",
      model: snapshot.state.model,
      effort: snapshot.state.effort,
      archived: snapshot.state.archived,
      forkedFrom:
        snapshot.meta.forkedFrom === null
          ? null
          : {
              sessionId: snapshot.meta.forkedFrom.sessionId,
              point: sidecar?.forkPoint ?? { position: "end" },
            },
      lastSeq: sidecar?.lastSeq ?? 0,
      // Round 5: the agent it runs as.
      ...(snapshot.state.agent == null ? {} : { agent: snapshot.state.agent }),
    };
  }

  async #withStoreErrors<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof SessionStoreError) {
        if (error.code === "not-found") {
          throw new RuntimeError("SessionNotFound", error.message, { cause: error });
        }
        if (error.code === "locked") {
          throw new RuntimeError("InvalidState", error.message, { cause: error });
        }
      }
      throw error;
    }
  }
}

/** The last parent record a fork copies. */
function forkSeq(
  records: readonly SessionRecord[],
  point: ForkPoint,
  activePromptSeq: number | null,
): number {
  const last = records[records.length - 1]?.seq ?? 0;
  const prompts = promptSeqs(records);
  if (point.position === "end") return activePromptSeq === null ? last : activePromptSeq - 1;
  const seq = promptSeqOf(point.turnId);
  if (seq === null || !prompts.includes(seq)) {
    throw new RuntimeError("InvalidState", `The session has no turn ${point.turnId}.`);
  }
  if (point.position === "beforeTurn") return seq - 1;
  if (seq === activePromptSeq) {
    throw new RuntimeError("InvalidState", `Turn ${point.turnId} is still running.`);
  }
  const next = prompts.find((p) => p > seq);
  return next === undefined ? last : next - 1;
}

async function assertDirectory(dir: string): Promise<void> {
  const info = await stat(dir).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw new RuntimeError("InvalidState", `${dir} is not a directory.`);
  }
}

/** The working directory in a transcript's first record, or null when it is not one. */
async function readMetaCwd(file: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof openFile>> | null = null;
  try {
    handle = await openFile(file, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const line = text.slice(0, text.indexOf("\n") === -1 ? text.length : text.indexOf("\n"));
    const meta = JSON.parse(line) as { type?: unknown; cwd?: unknown; dawg?: unknown };
    // Phase 6: a dawg's chat that lies here was copied, and is never opened as a plain session.
    if (meta.dawg !== undefined) return null;
    return meta.type === "meta" && typeof meta.cwd === "string" ? meta.cwd : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * What a listing says about a session that is not open: waiting when it stopped while its turn
 * waited on the person (opening it brings the request back), error when its last turn failed.
 */
function storedStatus(sidecar: Sidecar | null, failed: boolean): SessionStatus {
  if (sidecar?.waitingOn) return "waiting";
  return sidecar?.lastTurnFailed || failed ? "error" : "idle";
}

/**
 * Added (round 4): the session's own agents (`session.create`'s and `session.resume`'s `agents`,
 * the command line's `--agents`), read whole: a value with any problem is refused, naming each.
 */
/** Added (round 7 follow-up): `outputFormat`, compiled before anything is written. */
async function structuredOutputOf(
  format: OutputFormat | undefined,
): Promise<StructuredOutput | undefined> {
  if (format === undefined) return undefined;
  const output = await StructuredOutput.from(format);
  if (output instanceof StructuredOutput) return output;
  throw new RuntimeError(
    "InvalidParams",
    `The output schema (outputFormat) cannot be used: ${output.problem}`,
  );
}

function sessionAgentsOf(
  value: Readonly<Record<string, unknown>> | undefined,
): AgentDefinition[] | undefined {
  if (value === undefined) return undefined;
  const read = readSessionAgents(value);
  if (read.problems.length > 0) {
    throw new RuntimeError(
      "InvalidParams",
      `The session's agents (--agents) cannot be used: ${read.problems.join(" ")}`,
    );
  }
  return read.agents;
}
