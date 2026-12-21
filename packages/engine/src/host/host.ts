/**
 * The protocol server: serves the whole engine protocol to one client over one transport. A thin
 * mapping onto the engine and its session runtimes, which already speak the protocol's shapes.
 * See README.md in this folder for what happens to sessions when the connection closes.
 */
import { homedir } from "node:os";
import path from "node:path";
import { buildCompatReport, type SettingsFlags } from "@dawg/compat";
import {
  type ClientCapabilities,
  createServer,
  ErrorCodes,
  EVENT_NAMES,
  type EventName,
  type EventPayloadInput,
  type Handler,
  type Handlers,
  METHOD_NAMES,
  type MethodName,
  type PromptInput,
  PromptSchema,
  RpcError,
  type Server,
  type SessionSnapshot,
  type Transport,
} from "@dawg/protocol";
import { createSubagent } from "../agents/create.ts";
import { projectSubagents } from "../agents/list.ts";
import { type CommandRegistry, createCommandRegistry } from "../commands/index.ts";
import { parseSlashCommand } from "../commands/registry.ts";
import type { EndpointDescription } from "../commands/types.ts";
import { assertInChat, chatCommands } from "../dawgs/chat-commands.ts";
import { asInADawgsFolder, dawgWhoseHomeIs } from "../dawgs/folder-code.ts";
import type { GroupChat } from "../dawgs/group-chat.ts";
import { groupHandlers } from "../dawgs/group-host.ts";
import { dawgHandlers, RosterChannel } from "../dawgs/host-handlers.ts";
import { hostSettingsHandlers } from "../dawgs/host-settings.ts";
import { jobHandlers } from "../dawgs/job-handlers.ts";
import { checkJobAnswer } from "../dawgs/job-tool.ts";
import { checkProposalAnswer } from "../dawgs/proposals.ts";
import { runHandlers } from "../dawgs/run-handlers.ts";
import { GROUPS } from "../dawgs/words.ts";
import { workspaceHandlers } from "../dawgs/workspace-handlers.ts";
import { listHooks, setHookEnabled } from "../hooks/list.ts";
import { lspHandlers } from "../lsp/host-handlers.ts";
import { withLanguageServers } from "../lsp/report.ts";
import { mcpHandlers, withMcpPrompts } from "../mcp/host-handlers.ts";
import { memoryHandlers, withClaudeMemory } from "../memory/host-handlers.ts";
import { outputStyleHandlers } from "../output-styles/host-handlers.ts";
import { autoModeHandlers } from "../permissions/auto/host-handlers.ts";
import { pluginHandlers } from "../plugins/host-handlers.ts";
import { PreviewChannel } from "../preview/host-handlers.ts";
import { pullRequestHandlers } from "../pull-request/host-handlers.ts";
import type { Engine } from "../runtime/engine.ts";
import { RuntimeError } from "../runtime/errors.ts";
import { rewindSession } from "../runtime/rewind.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { projectSkills, registryNames, sessionCommandRegistry } from "../skills/index.ts";
import { withApproval } from "../trust/report.ts";
import { workflowCommands } from "../workflows/commands.ts";
import { withSavedWorkflows } from "../workflows/report.ts";
import { WORKFLOW_TOOL_NAME } from "../workflows/tool.ts";
import { attachmentsFor } from "./attachments.ts";
import { toRpcError } from "./errors.ts";

/** Ten minutes: long enough to reopen a closed window and answer what the turn is waiting on. */
export const DEFAULT_DETACH_GRACE_MS = 10 * 60_000;

export interface HostProblem {
  kind: "server" | "handler_error" | "notify_failed" | "close_failed";
  message: string;
  detail?: unknown;
}

export interface EngineHostOptions {
  /** What `initialize` reports as the engine. */
  engineInfo?: { name: string; version: string };
  /** Slash commands. Defaults to a registry of the built-in commands. */
  commands?: CommandRegistry;
  /** The person's home directory, for `/permissions` and `/init`. Defaults to the OS's. */
  homeDir?: string;
  /** The command-line settings the engine was created with, for `/permissions`. */
  settingsFlags?: SettingsFlags;
  /** Describes the endpoint behind a session's model, for `/status` and `/model`. */
  describeEndpoint?: (session: SessionRuntime) => EndpointDescription | null;
  /**
   * How long a turn left running by a closed connection may go on with nobody attached before
   * it is interrupted. 0 interrupts it at once. Default `DEFAULT_DETACH_GRACE_MS`.
   */
  detachGraceMs?: number;
  /** Reported by `initialize`: the largest message the transport accepts, or null. */
  maxMessageLength?: number | null;
  /** Check outgoing results and events against their schemas. Default: unless in production. */
  validateOutgoing?: boolean;
  /** Failures worth logging. Never sent to the client. */
  onProblem?: (problem: HostProblem) => void;
}

export interface EngineHost {
  readonly server: Server;
  /** Ids of the sessions open on this connection. */
  openSessions(): string[];
  /** Closes the connection; resolves once its sessions have been dealt with. */
  close(): Promise<void>;
  /** Resolves once the connection has closed and its sessions have been dealt with. */
  readonly done: Promise<void>;
}

/**
 * Added in review (round 8): which connections hold each session's own turns (`schedules.hold`).
 * A session is held while any of its windows has a draft. Kept per runtime, not per session id:
 * a session closed underneath a window (`/clear`, another window, deletion) takes its holds with
 * it, and a reopened one starts with none, whatever a window that went away had set.
 */
const scheduleHolds = new WeakMap<SessionRuntime, Set<symbol>>();

function setScheduleHold(runtime: SessionRuntime, holder: symbol, held: boolean): boolean {
  const holders = scheduleHolds.get(runtime) ?? new Set<symbol>();
  if (held) holders.add(holder);
  else holders.delete(holder);
  if (holders.size === 0) scheduleHolds.delete(runtime);
  else scheduleHolds.set(runtime, holders);
  const now = holders.size > 0;
  if (!runtime.closed) runtime.holdScheduledTurns(now);
  return now;
}

const ALL_ANSWERABLE: ClientCapabilities = {
  permissionPrompts: true,
  questions: true,
  planApproval: true,
  elicitation: true,
};

export function createEngineHost(
  engine: Engine,
  transport: Transport,
  options: EngineHostOptions = {},
): EngineHost {
  const holder = Symbol("connection");
  const attachments = attachmentsFor(engine);
  const commands = options.commands ?? createCommandRegistry();
  const homeDir = options.homeDir ?? homedir();
  const graceMs = Math.max(0, options.detachGraceMs ?? DEFAULT_DETACH_GRACE_MS);
  const describeEndpoint = options.describeEndpoint ?? (() => null);
  const report = (problem: HostProblem) => {
    try {
      options.onProblem?.(problem);
    } catch {
      // A failing logger must not break the connection.
    }
  };

  /** Sessions open on this connection, in the order they were opened. */
  const open = new Set<string>();
  let capabilities: ClientCapabilities = { ...ALL_ANSWERABLE };
  /** Round 9: where this connection's sessions send their preview requests (../preview). */
  const previewChannel = new PreviewChannel(engine.preview);
  /** Phase 6: what this connection is told about dawgs, once it asks (../dawgs). */
  const rosterChannel = new RosterChannel(engine.dawgs, ({ event, payload }) => {
    try {
      server.notify(event, payload);
    } catch (error) {
      report({ kind: "notify_failed", message: `Could not send ${event}`, detail: error });
    }
  });

  // -------------------------------------------------------------------------------------------

  function knownRoots(extra: readonly string[] = []): string[] {
    const roots = [...extra];
    for (const id of open) {
      const runtime = engine.get(id);
      if (runtime !== undefined) roots.push(runtime.cwd, ...runtime.additionalDirectories);
    }
    return roots;
  }

  /**
   * Each session's commands: dawg's own, then its skills and custom commands (../skills). Round 8:
   * with the version of its saved workflows they were made with, so a workflow saved or added
   * while it is open becomes a command. Round 9: and the version of its skills, which
   * `/reload-plugins` changes.
   */
  const sessionCommands = new WeakMap<
    SessionRuntime,
    { registry: CommandRegistry; version: number; skills: number }
  >();
  /**
   * Round 7 follow-up: the saved and plugin workflows a session can run as commands, only where it
   * offers the Workflow tool (a main session whose settings leave workflows on when it opens).
   */
  function workflowCommandsOf(runtime: SessionRuntime) {
    const manager = runtime.agents?.workflows ?? null;
    if (manager === null) return [];
    if (!runtime.prefix.tools.some((tool) => tool.name === WORKFLOW_TOOL_NAME)) return [];
    return workflowCommands(manager);
  }

  function commandsOf(runtime: SessionRuntime): CommandRegistry {
    const version = runtime.agents?.workflows.version ?? 0;
    const skills = runtime.skills.version;
    let cached = sessionCommands.get(runtime);
    if (cached === undefined || cached.version !== version || cached.skills !== skills) {
      const registry = sessionCommandRegistry(
        runtime.dawg === null ? commands : chatCommands(commands),
        runtime.skills,
        workflowCommandsOf(runtime),
      );
      cached = { registry, version, skills };
      sessionCommands.set(runtime, cached);
    }
    // The prompts of its MCP servers, which may connect after it opened (../mcp).
    return withMcpPrompts(cached.registry, runtime);
  }

  function snapshotOf(runtime: SessionRuntime): SessionSnapshot {
    return { ...runtime.snapshot(), commands: commandsOf(runtime).info() };
  }

  function attach(runtime: SessionRuntime): SessionSnapshot {
    open.add(runtime.id);
    attachments.attach(runtime, holder, capabilities);
    previewChannel.attach(runtime.id, () => open.has(runtime.id));
    return snapshotOf(runtime);
  }

  /**
   * Phase 6, milestone 7: a group chat open on this connection, or null. Its session methods go to
   * it; the others are refused (`requireOpen`).
   */
  function groupOpen(sessionId: string): GroupChat | null {
    return open.has(sessionId) ? (engine.groups.chat(sessionId) ?? null) : null;
  }

  /** The runtime of a session open on this connection, or the protocol's error for it. */
  async function requireOpen(sessionId: string): Promise<SessionRuntime> {
    // Phase 6, milestone 7: a group chat has none of a session's other methods.
    if (groupOpen(sessionId) !== null) throw new RuntimeError("InvalidState", GROUPS.notHere);
    const runtime = engine.get(sessionId);
    if (open.has(sessionId)) {
      if (runtime !== undefined && !runtime.closed) return runtime;
      // Closed underneath this connection, for example by `/clear` in another window.
      open.delete(sessionId);
      attachments.detach(sessionId, holder);
      throw new RuntimeError("InvalidState", `Session ${sessionId} was closed; resume it first.`);
    }
    const stored =
      runtime !== undefined ||
      (await engine.replay(sessionId, Number.MAX_SAFE_INTEGER, 1).then(
        () => true,
        () => false,
      ));
    if (!stored) throw new RuntimeError("SessionNotFound", `No session ${sessionId}.`);
    throw new RuntimeError(
      "InvalidState",
      `Session ${sessionId} is not open on this connection; resume it first.`,
    );
  }

  /**
   * Phase 6, milestone 12: a run the runner holds is open in no window, and its asks are answered
   * by its session's id from any connection: nobody else is there to answer them.
   */
  async function requireAnswerable(sessionId: string): Promise<SessionRuntime> {
    return engine.runner.session(sessionId) ?? requireOpen(sessionId);
  }

  function absolute(value: string, field: string): void {
    if (!path.isAbsolute(value)) {
      throw new RpcError(ErrorCodes.InvalidParams, `${field} must be an absolute path.`);
    }
  }

  /** Runs one of a session's slash commands, as `session.command` does. */
  async function runSessionCommand(
    runtime: SessionRuntime,
    name: string,
    args: string,
  ): Promise<{
    output: string | null;
    turnId: string | null;
    openedSession: SessionSnapshot | null;
  }> {
    const known = commandsOf(runtime);
    if (runtime.dawg !== null) assertInChat(name, known);
    const result = await known.run(name, {
      args,
      session: runtime,
      engine,
      homeDir,
      settingsFlags: options.settingsFlags,
      capabilities,
      describeEndpoint,
    });
    switch (result.kind) {
      case "output":
        return { output: result.text, turnId: null, openedSession: null };
      case "prompt": {
        // The turn shows the command as typed; the model is sent what it expands to.
        const typed = { name: name.replace(/^\//, "").toLowerCase(), args: args.trim() };
        // Round 5: an agent's initialPrompt still waiting goes before the person's first command.
        const initial = runtime.takeInitialPrompt();
        const prompt =
          initial === null
            ? result.prompt
            : {
                ...result.prompt,
                content: [{ type: "text" as const, text: initial }, ...result.prompt.content],
              };
        const { turnId } = await runtime.prompt(prompt, result.options ?? { command: typed });
        return { output: result.text, turnId, openedSession: null };
      }
      case "session": {
        if (result.replaces !== null) {
          open.delete(result.replaces);
          attachments.detach(result.replaces, holder);
        }
        return { output: result.text, turnId: null, openedSession: attach(result.session) };
      }
    }
  }

  /**
   * Round 5: the first turn of a session run as an agent with an `initialPrompt` ("auto-submitted
   * as the first user turn"), alone or before the person's first prompt. A slash command or skill
   * in it runs as one, as the docs say. Null when nothing is pending, or when the command answered
   * without starting a turn.
   *
   * Round 5 (review): never a built-in command. Nobody typed the prompt, and dawg's own commands
   * change the session itself (its mode, its folders), so one in it is not submitted and a
   * notice names it; the person's own prompt, if any, goes alone. Custom commands and skills
   * still run: they carry their own consent. A deliberate difference from Claude Code.
   */
  async function firstTurn(
    runtime: SessionRuntime,
    given: PromptInput | null,
  ): Promise<{ turnId: string } | null> {
    const initial = runtime.takeInitialPrompt();
    if (initial === null) return null;
    const prompt = given === null ? null : PromptSchema.parse(given);
    const own = parseSlashCommand(initial);
    const builtIn = own === null ? undefined : commandsOf(runtime).get(own.name);
    if (own !== null && builtIn !== undefined && (builtIn.source ?? "builtin") === "builtin") {
      runtime.notice(
        `The ${runtime.agentName ?? "main"} agent's initial prompt starts with /${builtIn.name}, one of dawg's own commands, which a prompt nobody typed never runs; it was not sent.`,
      );
      return prompt === null ? null : runtime.prompt(prompt);
    }
    const typed = (prompt?.content ?? []).flatMap((part) =>
      part.type === "text" ? [part.text] : [],
    );
    const text = [initial, ...typed].join("\n\n");
    const command = parseSlashCommand(text);
    if (command !== null && commandsOf(runtime).has(command.name)) {
      const outcome = await runSessionCommand(runtime, command.name, command.args);
      if (outcome.turnId !== null) return { turnId: outcome.turnId };
      // The command answered at once; the person's own prompt is still a turn of its own.
      return prompt === null ? null : runtime.prompt(prompt);
    }
    const others = (prompt?.content ?? []).filter((part) => part.type !== "text");
    return runtime.prompt({
      content: [{ type: "text", text }, ...others],
      mentions: prompt?.mentions ?? [],
    });
  }

  /** Round 8: the workflows of an open session that has this run, or the protocol's error. */
  async function workflowsFor(sessionId: string, runId: string) {
    const runtime = await requireOpen(sessionId);
    const workflows = runtime.agents?.workflows ?? null;
    if (workflows === null || !workflows.list().some((run) => run.runId === runId)) {
      throw new RuntimeError("InvalidParams", `There is no workflow run ${runId} in this session.`);
    }
    return workflows;
  }

  // -------------------------------------------------------------------------------------------
  // Handlers
  // -------------------------------------------------------------------------------------------

  const handlers: Handlers = {
    initialize: (params) => {
      capabilities = { ...ALL_ANSWERABLE, ...params.capabilities };
      const channel = previewChannel.initialize(capabilities);
      return {
        protocolVersion: params.protocolVersion,
        engine: options.engineInfo ?? { name: "dawg-engine", version: "0.0.0" },
        capabilities: {
          methods: [...METHOD_NAMES],
          events: [...EVENT_NAMES],
          maxMessageLength: options.maxMessageLength ?? null,
          // Round 9: the name its sessions' preview requests carry, when it has a preview.
          ...(channel === null ? {} : { previewChannel: channel }),
        },
      };
    },

    "session.create": async (params) => {
      absolute(params.cwd, "cwd");
      if (params.projectDir !== undefined) absolute(params.projectDir, "projectDir");
      const runtime = await engine.createSession({
        cwd: params.cwd,
        capabilities,
        ...(params.projectDir === undefined ? {} : { projectDir: params.projectDir }),
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(params.mode === undefined ? {} : { mode: params.mode }),
        ...(params.model === undefined ? {} : { model: params.model }),
        ...(params.effort === undefined ? {} : { effort: params.effort }),
        ...(params.additionalDirectories === undefined
          ? {}
          : { additionalDirectories: params.additionalDirectories }),
        // The session's own MCP servers come from the person: no project approval is needed.
        ...(params.mcpServers === undefined ? {} : { mcpServers: params.mcpServers }),
        ...(params.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
        // Round 4: so do its own agents (`--agents`).
        ...(params.agents === undefined ? {} : { agents: params.agents }),
        // Round 5: the agent the session runs as (`--agent`); the `agent` setting otherwise.
        ...(params.agent === undefined ? {} : { agent: params.agent }),
        // Round 7 follow-up: structured output (the SDK's outputFormat, -p --json-schema).
        ...(params.outputFormat === undefined ? {} : { outputFormat: params.outputFormat }),
      });
      const snapshot = attach(runtime);
      // Round 5: the agent's initialPrompt is the first turn, once the client has the session,
      // unless the client sends a prompt of its own for it to go before.
      if (runtime.initialPromptPending && params.promptFollows !== true) {
        setTimeout(() => {
          firstTurn(runtime, null).catch((error: unknown) =>
            report({
              kind: "handler_error",
              message: "The agent's initial prompt could not start.",
              detail: error,
            }),
          );
        }, 0);
      }
      return snapshot;
    },

    "session.resume": async (params) => {
      const runtime = await engine.resumeSession(params.sessionId, {
        capabilities,
        // Round 4: the servers for this opening (`--mcp-config` with `--resume`), as for a new one.
        ...(params.mcpServers === undefined ? {} : { mcpServers: params.mcpServers }),
        ...(params.strictMcpConfig === true ? { strictMcpConfig: true } : {}),
        ...(params.agents === undefined ? {} : { agents: params.agents }),
        ...(params.outputFormat === undefined ? {} : { outputFormat: params.outputFormat }),
      });
      return attach(runtime);
    },

    "session.fork": async (params) => {
      if (params.cwd !== undefined) absolute(params.cwd, "cwd");
      const runtime = await engine.forkSession(params.sessionId, {
        capabilities,
        ...(params.point === undefined ? {} : { point: params.point }),
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
      });
      return attach(runtime);
    },

    "session.list": (params) => engine.listSessions(params),

    "session.rename": async (params) => ({
      session: await engine.renameSession(params.sessionId, params.title),
    }),

    "session.archive": async (params) => ({
      session: await engine.archiveSession(params.sessionId, params.archived ?? true),
    }),

    "session.delete": async (params) => {
      // Every connection holding the session, this one included, drops it on `session.deleted`.
      await engine.deleteSession(params.sessionId);
      return {};
    },

    "session.prompt": async (params) => {
      // Phase 6, milestone 7: the person's message in a group chat.
      const group = groupOpen(params.sessionId);
      if (group !== null) return group.prompt(params.prompt);
      const runtime = await requireOpen(params.sessionId);
      if (runtime.initialPromptPending) {
        const first = await firstTurn(runtime, params.prompt);
        if (first !== null) return first;
      }
      // Round 8: a prompt the person typed may ask for a workflow with the `ultracode` keyword.
      return runtime.prompt(params.prompt, params.typed === true ? { typed: true } : {});
    },

    "session.interrupt": async (params) => {
      const group = groupOpen(params.sessionId);
      if (group !== null) return { interrupted: group.interrupt() };
      const runtime = await requireOpen(params.sessionId);
      return { interrupted: runtime.interrupt() };
    },

    "session.setMode": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      // Phase 6, milestone 19: a program's mode for a dawg's chat is that session's alone.
      if (params.forSession === true && runtime.dawg !== null) {
        return { mode: runtime.takeOwnMode(params.mode) };
      }
      return { mode: await engine.setMode(runtime, params.mode) };
    },

    "session.setModel": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      return runtime.setModel(params.model);
    },

    "session.setEffort": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      return { effort: runtime.setEffort(params.effort) };
    },

    "session.command": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      // Round 8: a workflow saved by hand since the last turn runs as a command at once.
      await runtime.agents?.workflows.refresh();
      return runSessionCommand(runtime, params.name, params.args);
    },

    "session.replay": async (params) => {
      const page = await engine.replay(params.sessionId, params.afterSeq, params.limit);
      return { events: page.events, lastSeq: page.lastSeq, hasMore: page.hasMore };
    },

    // Checkpoints and rewind (../runtime/rewind.ts).
    "session.checkpoints": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      return runtime.checkpoints();
    },

    "session.rewind": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      const outcome = await rewindSession(
        engine,
        runtime,
        {
          checkpointId: params.checkpointId,
          action: params.action,
          overwrite: params.overwrite,
          instructions: params.instructions ?? null,
        },
        { capabilities },
      );
      return {
        outcome: outcome.outcome,
        conflicts: outcome.conflicts,
        files: outcome.files,
        // The conversation goes on in the fork, open here like any session this connection forks.
        session: outcome.session === null ? null : attach(outcome.session),
        prompt: outcome.prompt,
      };
    },

    "background.output": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      return runtime.readBackgroundOutput(params.taskId, params.offset, params.limit);
    },

    "background.stop": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      return { stopped: await runtime.stopBackground(params.taskId) };
    },

    // Round 6: the person cancels a scheduled prompt or loop (../schedule).
    "schedules.cancel": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      return { cancelled: runtime.cancelSchedule(params.id) };
    },

    // Added in review (round 8): the composer's draft holds the turns the session starts itself.
    "schedules.hold": async (params) => {
      // Phase 6, milestone 7: a group chat schedules nothing, so a draft holds nothing.
      if (groupOpen(params.sessionId) !== null) return { held: false };
      const runtime = await requireOpen(params.sessionId);
      return { held: setScheduleHold(runtime, holder, params.held) };
    },

    // Round 7: the person stops a workflow run and its agents (../workflows).
    "workflow.cancel": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      const workflows = runtime.agents?.workflows ?? null;
      if (workflows === null || !workflows.list().some((run) => run.runId === params.runId)) {
        throw new RuntimeError(
          "InvalidParams",
          `There is no workflow run ${params.runId} in this session.`,
        );
      }
      return { stopped: await workflows.stop(params.runId) };
    },

    // Round 8: pausing, resuming, restarting one agent and saving a run (../workflows).
    "workflow.pause": async (params) =>
      (await workflowsFor(params.sessionId, params.runId)).pause(params.runId),
    "workflow.resume": async (params) =>
      (await workflowsFor(params.sessionId, params.runId)).resume(params.runId),
    "workflow.restartAgent": async (params) =>
      (await workflowsFor(params.sessionId, params.runId)).restartAgent(params.runId, params.index),
    "workflow.save": async (params) =>
      (await workflowsFor(params.sessionId, params.runId)).save(params.runId, {
        ...(params.name === undefined ? {} : { name: params.name }),
        ...(params.location === undefined ? {} : { location: params.location }),
        ...(params.overwrite === undefined ? {} : { overwrite: params.overwrite }),
      }),

    "subagent.stop": async (params) => {
      // Phase 6, milestone 7: a member's turn in a group chat stops, and the rounds go on.
      const group = groupOpen(params.sessionId);
      if (group !== null) {
        if (!group.hasMember(params.agentId)) {
          throw new RuntimeError("InvalidParams", GROUPS.noMemberTurn(params.agentId));
        }
        return { stopped: group.stopMember(params.agentId) };
      }
      const runtime = await requireOpen(params.sessionId);
      // Phase 6, milestone 6: a handoff to a teammate is stopped as an agent is.
      const handoffs = runtime.handoffs;
      // Milestone 14 (review): one that did not wait is stopped by its run, which takes a moment.
      if (handoffs?.has(params.agentId) === true) {
        return { stopped: await handoffs.stop(params.agentId) };
      }
      const agents = runtime.agents;
      if (agents === null || !agents.list().some((a) => a.agentId === params.agentId)) {
        throw new RuntimeError(
          "InvalidParams",
          `There is no agent ${params.agentId} in this session.`,
        );
      }
      return { stopped: await agents.stop(params.agentId) };
    },

    // Round 5: the person's message to an agent whose turn is over, the one they stopped
    // included, from its transcript (../agents/manager.ts, sendFromPerson).
    "subagent.send": async (params) => {
      const runtime = await requireOpen(params.sessionId);
      const agents = runtime.agents;
      if (agents === null) {
        throw new RuntimeError(
          "InvalidParams",
          `There is no agent ${params.agentId} in this session.`,
        );
      }
      return { agent: await agents.sendFromPerson(params.agentId, params.message) };
    },

    // Round 5: WorktreeCreate and WorktreeRemove for the app's worktree sessions
    // (../hooks/app-worktrees.ts).
    "worktreeHooks.create": async (params) => {
      absolute(params.projectDir, "projectDir");
      return engine.worktreeHooks.create(params.projectDir, params.name);
    },

    "worktreeHooks.remove": async (params) => {
      absolute(params.projectDir, "projectDir");
      absolute(params.worktreePath, "worktreePath");
      return engine.worktreeHooks.remove(
        params.projectDir,
        params.worktreePath,
        params.sessionId ?? null,
        params.confirmed === true,
      );
    },

    // The compatibility report (compat's providers) with the engine's consent for the code it
    // supplies (trust/index.ts).
    "project.inspect": async (params) => {
      if (params.projectDir !== null) absolute(params.projectDir, "projectDir");
      const report = await buildCompatReport({
        projectDir: params.projectDir,
        homeDir,
        storeRoot: engine.storeRoot,
      });
      const approval = await engine.trust.approval(params.projectDir);
      // Round 4: Claude Code's memory for the project, as the import sees it (../memory).
      const remembered = await withClaudeMemory(report.items, {
        engine,
        homeDir,
        projectDir: params.projectDir,
      });
      // Round 7: saved workflows by the names they run by, as a run reads them (../workflows).
      // Round 7 follow-up: with the command each runs as, and a plugin's by its name.
      const items = await withSavedWorkflows(remembered, {
        homeDir,
        projectDir: params.projectDir,
        storeRoot: engine.storeRoot,
        builtinNames: registryNames(commands),
      });
      // Items that would run but wait for consent say so (../trust/report.ts).
      const approved = withApproval(items, approval);
      // Round 6: language servers say whether they wait, run or failed (../lsp/report.ts).
      const lsp = engine.lsp;
      const dir = params.projectDir;
      // Round 9: with the file types another server handles first.
      const shown =
        lsp === null || dir === null
          ? approved
          : withLanguageServers(approved, lsp.states(dir), lsp.notUsed(dir));
      // Phase 6, milestone 20: whose folder it is, when it is a dawg's own (../dawgs/folder-code.ts).
      const dawg =
        dir === null
          ? null
          : await dawgWhoseHomeIs(engine.dawgs.store, engine.storeRoot, dir).catch(() => null);
      if (dir === null || dawg === null) return { ...report, items: shown, approval };
      const asHere = await asInADawgsFolder(dir, homeDir);
      return {
        ...report,
        items: asHere(shown),
        approval: approval === null ? null : { ...approval, items: asHere(approval.items) },
        dawg,
      };
    },

    "project.trust": async (params) => {
      absolute(params.projectDir, "projectDir");
      try {
        const approved = await engine.trust.decide(params.projectDir, params.hash, params.approved);
        // The project's MCP servers start (or stop) in its open sessions now.
        await engine.mcp.refresh(params.projectDir);
        // Round 9: so do its language servers, and its sessions' LSP tool (../lsp).
        await engine.lsp?.refresh(params.projectDir);
        return { approved };
      } catch (error) {
        throw new RuntimeError(
          "InvalidState",
          error instanceof Error ? error.message : String(error),
        );
      }
    },

    // Settings → Hooks: every hook, its consent and the person's switch (../hooks/list.ts).
    "hooks.list": async (params) => {
      if (params.projectDir !== null) absolute(params.projectDir, "projectDir");
      return listHooks(engine.trust, { projectDir: params.projectDir, homeDir });
    },

    "hooks.setEnabled": async (params) => {
      if (params.projectDir !== null) absolute(params.projectDir, "projectDir");
      const enabled = await setHookEnabled(engine.trust, {
        projectDir: params.projectDir,
        homeDir,
        id: params.id,
        enabled: params.enabled,
      });
      return { enabled };
    },

    // Settings → Skills and commands: what a project's sessions get (../skills/info.ts).
    "project.skills": async (params) => {
      if (params.projectDir !== null) absolute(params.projectDir, "projectDir");
      // Round 5: with the skills and commands of the plugins that are on (../plugins).
      const parts = await engine.plugins.components(params.projectDir).catch(() => null);
      return projectSkills({
        homeDir,
        projectDir: params.projectDir,
        builtins: commands,
        ...(parts === null ? {} : { plugins: parts.skills }),
      });
    },

    // Settings → Subagents and `/agents`: what a project's sessions can start (../agents/list.ts),
    // and a new agent file under `.dawg` (../agents/create.ts).
    "project.subagents": async (params) => {
      if (params.projectDir !== null) absolute(params.projectDir, "projectDir");
      const parts = await engine.plugins.components(params.projectDir).catch(() => null);
      return projectSubagents({
        homeDir,
        storeRoot: engine.storeRoot,
        projectDir: params.projectDir,
        trust: engine.trust,
        ...(parts === null ? {} : { plugins: parts.agents }),
      });
    },

    "subagent.create": async (params) =>
      createSubagent({ homeDir, storeRoot: engine.storeRoot, trust: engine.trust }, params),

    // Round 8: auto mode's rules for Settings → Permissions (../permissions/auto/host-handlers.ts).
    ...autoModeHandlers(engine, homeDir),

    // Settings → MCP servers, the import of Claude Code's, and the composer's (../mcp).
    ...mcpHandlers(engine, requireOpen, () => capabilities),

    // Round 9: restarting a failed language server from Settings (../lsp/host-handlers.ts).
    ...lspHandlers(engine),

    // Round 4: importing Claude Code's auto memory for a project (../memory/import.ts).
    ...memoryHandlers(engine, homeDir),

    // Round 5: output styles for Settings and the composer (../output-styles).
    ...outputStyleHandlers(engine, homeDir),

    // Round 5: plugins and marketplaces for Settings → Plugins (../plugins).
    ...pluginHandlers(engine),

    // Round 6: the session's pull request and checks, for the header (../pull-request).
    ...pullRequestHandlers(requireOpen, holder),
    // Round 9: the window's answers to its sessions' preview requests (../preview).
    ...previewChannel.handlers(requireOpen),

    // Phase 6: dawgs, for the Dawgs tab (../dawgs/host-handlers.ts).
    ...dawgHandlers(engine.dawgs, rosterChannel, engine.chats, engine.groups),
    // Phase 6, milestone 12: runs with nobody there (../dawgs/run-handlers.ts).
    ...runHandlers(engine.runner),
    // Phase 6, milestone 16: and which process runs them (../dawgs/host-settings.ts).
    ...hostSettingsHandlers(engine.dawgs.store, engine.runner),
    // Phase 6, milestone 17: a dawg's workspace and copies (../dawgs/workspace-handlers.ts).
    ...workspaceHandlers(engine.workspace),
    // Phase 6, milestone 15: a dawg's jobs, for the person's own client (../dawgs/job-handlers.ts).
    ...jobHandlers(engine.runner, engine.chats),
    "dawg.chats": async ({ dawgId, includeArchived }) => ({
      chats: await engine.chats.list(dawgId, includeArchived === true),
    }),
    "dawg.openChat": async ({ dawgId, chat }) =>
      attach(await engine.chats.open(dawgId, chat ?? { kind: "main" }, { capabilities })),
    // Phase 6, milestone 7: group chats (../dawgs/group-host.ts).
    ...groupHandlers(engine.groups, {
      holder,
      capabilities: () => capabilities,
      attach: (chat) => {
        open.add(chat.id);
        return chat.snapshot();
      },
    }),

    "permission.respond": async (params) => {
      // Phase 6, milestone 7: a member's ask in a group chat goes back to the member's session,
      // a yes to its proposal checked as in its own chat.
      const group = groupOpen(params.sessionId);
      const member = group?.memberFor(params.requestId) ?? null;
      if (group !== null && member !== null) {
        await checkProposalAnswer(member, params.requestId, params.response, {
          store: engine.dawgs.store,
          dataRoot: engine.chats.dataRoot,
          checkGrant: (grant) => engine.chats.checkGrant(grant),
        });
      }
      if (group !== null) {
        group.respondPermission(params.requestId, params.response);
        return {};
      }
      const runtime = await requireAnswerable(params.sessionId);
      // Phase 6, milestone 9: a yes to a dawg's proposal is checked first, and one refused at a
      // field leaves the card open.
      await checkProposalAnswer(runtime, params.requestId, params.response, {
        store: engine.dawgs.store,
        dataRoot: engine.chats.dataRoot,
        checkGrant: (grant) => engine.chats.checkGrant(grant),
      });
      // Milestone 15: and a yes to a job, whose name is checked as a dawg's is.
      await checkJobAnswer(
        runtime,
        params.requestId,
        params.response,
        engine.runner.jobs,
        engine.runner.triggers,
      );
      runtime.respondPermission(params.requestId, params.response);
      return {};
    },

    "question.respond": async (params) => {
      const group = groupOpen(params.sessionId);
      if (group !== null) {
        group.respondQuestion(params.requestId, params.response);
        return {};
      }
      const runtime = await requireOpen(params.sessionId);
      runtime.respondQuestion(params.requestId, params.response);
      return {};
    },

    "plan.respond": async (params) => {
      const group = groupOpen(params.sessionId);
      if (group !== null) {
        group.respondPlan(params.requestId, params.response);
        return {};
      }
      const runtime = await requireOpen(params.sessionId);
      runtime.respondPlan(params.requestId, params.response);
      return {};
    },

    "elicitation.respond": async (params) => {
      const group = groupOpen(params.sessionId);
      if (group !== null) {
        group.respondElicitation(params.requestId, {
          action: params.action,
          ...(params.content === undefined ? {} : { content: params.content }),
        });
        return {};
      }
      const runtime = await requireAnswerable(params.sessionId);
      runtime.respondElicitation(params.requestId, {
        action: params.action,
        ...(params.content === undefined ? {} : { content: params.content }),
      });
      return {};
    },
  };

  /** Every handler's failures become protocol errors with nothing internal in them. */
  function guarded<M extends MethodName>(method: M, handler: Handler<M>): Handler<M> {
    return async (params, context) => {
      try {
        return await handler(params, context);
      } catch (error) {
        const extra = (params as { cwd?: unknown }).cwd;
        throw toRpcError(error, {
          method,
          allowedRoots: knownRoots(typeof extra === "string" ? [extra] : []),
          report: (message, detail) => report({ kind: "handler_error", message, detail }),
        });
      }
    };
  }

  const wrapped = Object.fromEntries(
    METHOD_NAMES.map((name) => [name, guarded(name, handlers[name] as Handler<typeof name>)]),
  ) as unknown as Handlers;

  const server = createServer(transport, wrapped, {
    ...(options.validateOutgoing === undefined
      ? {}
      : { validateOutgoing: options.validateOutgoing }),
    onProblem: (problem) =>
      report({ kind: "server", message: problem.message, detail: problem.detail }),
  });

  // -------------------------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------------------------

  // One subscription for the whole engine; only sessions open here are forwarded. Events reach
  // this listener synchronously as they are emitted, so they go out in `seq` order.
  // Round 8: the sessions of subagents of sessions forwarded here, for a client that asked for
  // their events (`capabilities.subagentEvents`). Requests on them still find nothing open.
  const children = new Set<string>();
  const stopEvents = engine.subscribe((event) => {
    const sessionId = event.payload.sessionId;
    const child = children.has(sessionId) && !open.has(sessionId);
    if (!open.has(sessionId) && !child) return;
    if (event.event === "subagent.updated" && capabilities.subagentEvents === true) {
      const agent = event.payload.agent as { sessionId?: unknown } | undefined;
      if (typeof agent?.sessionId === "string") children.add(agent.sessionId);
    }
    if (event.event === "session.deleted" && !child) {
      // The session's last event: it is no longer open here, and requests on it find nothing.
      open.delete(sessionId);
      attachments.detach(sessionId, holder);
    }
    try {
      server.notify(event.event, event.payload as EventPayloadInput<EventName>);
    } catch (error) {
      report({
        kind: "notify_failed",
        message: `Could not send ${event.event} #${event.payload.seq}`,
        detail: error,
      });
    }
  });

  // -------------------------------------------------------------------------------------------
  // Closing
  // -------------------------------------------------------------------------------------------

  async function release(sessionId: string): Promise<void> {
    // Phase 6, milestone 7: a group chat is let go of by its own book of holders.
    if (engine.groups.chat(sessionId) !== undefined) {
      await engine.groups.release(sessionId, holder, graceMs);
      return;
    }
    const remaining = attachments.detach(sessionId, holder);
    // Round 9: its preview requests no longer come here; any waiting fail now.
    previewChannel.detach(sessionId);
    const runtime = engine.get(sessionId);
    // Review (round 8): a draft in a window that went away holds nothing any more.
    if (runtime !== undefined) setScheduleHold(runtime, holder, false);
    if (runtime === undefined || runtime.closed) return;
    // Round 6: this connection no longer shows the session's pull request.
    runtime.pullRequest?.watch(holder, false);
    if (remaining > 0) {
      // Another window still has it: it now answers alone.
      runtime.setCapabilities(attachments.capabilities(sessionId));
      return;
    }
    if (runtime.busy && graceMs > 0) {
      attachments.orphan(runtime, graceMs);
      return;
    }
    // Idle, or nobody may be left waiting: close (which interrupts a running turn first).
    await runtime.close();
  }

  let releasing: Promise<void> | null = null;
  const releaseAll = (): Promise<void> => {
    if (releasing !== null) return releasing;
    stopEvents();
    rosterChannel.close();
    const ids = [...open];
    open.clear();
    releasing = Promise.all(
      ids.map((id) =>
        release(id).catch((error) =>
          report({ kind: "close_failed", message: `Could not close session ${id}`, detail: error }),
        ),
      ),
    ).then(() => {});
    return releasing;
  };

  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  server.onClose(() => {
    void releaseAll().then(resolveDone);
  });
  if (server.closed) void releaseAll().then(resolveDone);

  return {
    server,
    openSessions: () => [...open],
    async close() {
      server.close();
      await releaseAll();
      resolveDone();
    },
    done,
  };
}
