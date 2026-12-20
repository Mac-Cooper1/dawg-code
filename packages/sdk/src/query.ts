/**
 * `query()`: one conversation with dawg, as an async generator of messages.
 *
 * Each query starts its own engine process (engine-process.ts) and its own loopback server for
 * in-process tools (mcp-http.ts), opens one session, sends the prompt (or each message of a
 * stream of prompts), and turns the engine's protocol events into the message shapes the Claude
 * Agent SDK documents. When the query ends, fails, is interrupted, aborted or stopped early, the
 * session is closed and everything the query started is stopped before the generator finishes.
 *
 * It never writes to standard output or error, installs no signal handler and never exits the
 * process: what the engine has to say goes to `options.stderr`, and nowhere without it.
 */
import { randomUUID } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import {
  type ClientCapabilities,
  type CommandInfo,
  type ContentPart,
  type EventPayload,
  isSessionEvent,
  type McpServerInfo,
  type MethodName,
  type MethodParams,
  type MethodResult,
  onlyThePersonCard,
  PermissionModeSchema,
  type PermissionResponse,
  type PlanResponse,
  personOnlyRefusal,
  type QuestionAnswer,
  type QuestionResponse,
  type SessionEvent,
  type SessionSnapshot,
  type SessionStatus,
  type ToolInputDelta,
  type Usage,
  writtenDawgHandle,
} from "@dawg/protocol";
import { chatChoice, dawgNamed, notForADawg } from "./dawgs.ts";
import { elicitationAnswer, elicitationRequest } from "./elicitation.ts";
import { type EngineProcess, type EngineSettings, startEngineProcess } from "./engine-process.ts";
import {
  callbackFailedMessage,
  hookMessages,
  hookShown,
  type Scrub,
  scrubber,
} from "./hook-messages.ts";
import { HookCallbacks, type HookRegistration, hookRegistrations } from "./hooks.ts";
import { agentInfos, mcpStatus, modelInfos } from "./info.ts";
import { startToolServer, type ToolServer } from "./mcp-http.ts";
import {
  checkMoreOptions,
  levelForBudget,
  levelForModel,
  type QuerySettings,
  readQuerySettings,
  replaysUserMessages,
  skillNames,
  toolNames,
  wantedEffort,
} from "./options.ts";
import { rewindProblems, rewindRefusal, type WorkingFolder, workingFolders } from "./rewind.ts";
import { SubagentMessages, toolResultBlock, usageOf, ZERO_USAGE } from "./subagents.ts";
import { SdkServer } from "./tools.ts";
import type {
  AccountInfo,
  AgentInfo,
  AssistantContentBlock,
  AssistantMessageBody,
  EffortLevel,
  McpServerConfig,
  McpServerStatus,
  McpSetServersResult,
  MessageUsage,
  ModelInfo,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  RewindFilesResult,
  SDKControlInitializeResponse,
  SDKMessage,
  SDKPermissionDenial,
  SDKResultMessage,
  SDKSystemMessage,
  SDKUserMessage,
  SlashCommand,
  StreamEvent,
} from "./types.ts";

const SDK_VERSION = (createRequire(import.meta.url)("../package.json") as { version: string })
  .version;

/** How long the first message waits for MCP servers still starting, so it can list their tools. */
const MCP_WAIT_MS = 3_000;
/** After background agents end: time for the turn they wake to start, as `dawg -p` allows. */
const BACKGROUND_GRACE_MS = 250;
/** Events kept while the session opens; far more than an opening sends. */
const EARLY_EVENTS = 10_000;

/** Thrown by a query whose `abortController` was aborted. */
export class AbortError extends Error {
  override name = "AbortError";
}

/** Internal: the query was stopped (close, return, abort); never reaches the caller. */
class Stopped extends Error {
  override name = "Stopped";
}

type TurnFinished = EventPayload<"turn.finished">;
type Reply = EventPayload<"message.finished">;

interface Totals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
}

/** One prompt's run: from sending it to its result. */
interface PromptRun {
  startedAt: number;
  before: Totals;
  denials: SDKPermissionDenial[];
  /** The caller stopped it (`interrupt()`, or `canUseTool` with `interrupt`). */
  interrupted: boolean;
}

const NO_TOTALS: Totals = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };

/**
 * Starts a conversation. `prompt` is one prompt, or an async iterable of user messages for
 * several turns (streaming input). Nothing starts until the first message is asked for.
 */
export function query(input: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}): Query {
  const options = input?.options ?? {};
  const notes = checkOptions(input?.prompt, options);
  return new DawgQuery(input.prompt, options, notes);
}

class DawgQuery implements Query {
  readonly #prompt: string | AsyncIterable<SDKUserMessage>;
  readonly #options: Options;
  readonly #partial: boolean;
  readonly #includeEvents: boolean;

  // The caller's side: messages waiting to be taken, and callers waiting for one.
  readonly #queue: SDKMessage[] = [];
  #pullers: (() => void)[] = [];
  #ended = false;
  #failure: Error | null = null;
  /** Set by close, return and abort: what is still queued or still comes is dropped. */
  #discard = false;

  // The run.
  #driving: Promise<void> | null = null;
  #stopRequested = false;
  #abortReason: AbortError | null = null;
  #lost: Error | null = null;
  readonly #stopped: Promise<void>;
  #resolveStopped: () => void = () => {};
  readonly #ready: Promise<boolean>;
  #resolveReady: (open: boolean) => void = () => {};
  #engine: EngineProcess | null = null;
  #toolServer: ToolServer | null = null;
  #input: AsyncIterator<SDKUserMessage> | null = null;
  #wakers: (() => void)[] = [];
  readonly #onAbort = () => {
    this.#abortReason ??= new AbortError("The query was aborted.");
    this.#queue.length = 0;
    this.#discard = true;
    this.#stop();
  };

  // The session, as its events tell it.
  #sessionId: string | null = null;
  #projectDir = "";
  /** Phase 6: the session is a chat with a dawg, whose rules and mode are the person's to change. */
  #dawgChat = false;
  #early: SessionEvent[] = [];
  #commands: CommandInfo[] = [];
  #status: SessionStatus = "idle";
  #model = "";
  #mode: PermissionMode = "default";
  #initialModel = "";
  /** A model `setModel` asked for during a turn, for the next. */
  #nextModel: string | null = null;
  #contextWindow = 0;
  #totals: Totals = { ...NO_TOTALS };
  #last: Usage["last"] | null = null;
  readonly #finished = new Map<string, TurnFinished>();
  #latest: TurnFinished | null = null;
  #turnsStarted = 0;
  readonly #working = new Set<string>();
  #run: PromptRun | null = null;
  /** A finished reply waiting for its usage (the engine reports it just after). */
  #reply: Reply | null = null;
  readonly #replyUsage = new Map<string, MessageUsage>();
  readonly #toolCalls = new Map<string, { name: string; input: Record<string, unknown> }>();
  readonly #compactions = new Map<string, "auto" | "manual">();
  #stream: {
    messageId: string;
    index: number;
    open: "text" | "thinking" | "tool" | null;
    /** Round 8: each tool call's block, by its place among the reply's calls. */
    tools: Map<number, number>;
  } | null = null;
  /** Round 8: the tools the replies called, by call id (hooks run before a call starts). */
  readonly #callNames = new Map<string, string>();
  /** Requests waiting on `canUseTool`: what aborts each, and its turn. */
  readonly #asks = new Map<string, { controller: AbortController; turnId: string }>();

  readonly #notes: string[];
  /** `options.hooks`, as they were when the query was made. */
  readonly #hooks: HookRegistration[];

  // Round 8.
  readonly #subagents: SubagentMessages;
  /** Messages made before the first one (SessionStart hooks, a failed callback), sent after it. */
  #initSent = false;
  #held: (() => SDKMessage)[] = [];
  /** Takes the query's loopback address and token out of what hooks said. */
  #scrub: Scrub = scrubber([]);
  /** The `settings` option, once read. */
  #querySettings: QuerySettings | null = null;
  /** The session's working folders as it opened, for `rewindFiles()`'s checks (rewind.ts). */
  #roots: WorkingFolder[] = [];
  /** The effort level the query asks for (Claude Code's), and what it started with. */
  #wantedEffort: EffortLevel | null = null;
  #startEffort: EffortLevel | null = null;
  #effort: string | null = null;
  #effortLevels: readonly string[] = [];
  #outputStyle = "default";
  /** Ids `stopTask()` takes: subagents, workflow runs and background commands. */
  readonly #tasks = new Map<string, "agent" | "workflow" | "background">();

  constructor(prompt: string | AsyncIterable<SDKUserMessage>, options: Options, notes: string[]) {
    this.#prompt = prompt;
    this.#options = options;
    this.#notes = notes;
    this.#hooks = hookRegistrations(options.hooks, (message) => {
      throw new TypeError(`query(): ${message}`);
    });
    this.#partial = options.includePartialMessages === true;
    this.#includeEvents = options.dawg?.includeEvents === true;
    this.#subagents = new SubagentMessages({
      sessionId: () => this.#session(),
      model: () => this.#model,
      forwardText: options.forwardSubagentText === true,
      push: (message) => this.#push(message),
    });
    this.#stopped = new Promise((resolve) => {
      this.#resolveStopped = resolve;
    });
    this.#ready = new Promise((resolve) => {
      this.#resolveReady = resolve;
    });
    options.abortController?.signal.addEventListener("abort", this.#onAbort, { once: true });
  }

  // -------------------------------------------------------------------------------------------
  // The generator
  // -------------------------------------------------------------------------------------------

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(): Promise<IteratorResult<SDKMessage, void>> {
    this.#start();
    while (true) {
      const message = this.#queue.shift();
      if (message !== undefined) return { value: message, done: false };
      if (this.#ended) {
        const failure = this.#failure;
        if (failure !== null) {
          this.#failure = null;
          throw failure;
        }
        return { value: undefined, done: true };
      }
      await new Promise<void>((resolve) => {
        this.#pullers.push(resolve);
        // An opened session with no prompt waits for this (see #run_).
        this.#wake();
      });
    }
  }

  /** Stops early (`break` in a `for await` loop): everything is stopped before it resolves. */
  async return(): Promise<IteratorResult<SDKMessage, void>> {
    await this.#finish();
    return { value: undefined, done: true };
  }

  async throw(error: unknown): Promise<IteratorResult<SDKMessage, void>> {
    await this.#finish();
    throw error;
  }

  /** `await using q = query(...)`: stops the query when the block ends. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#finish();
  }

  close(): void {
    this.#queue.length = 0;
    this.#discard = true;
    this.#stop();
    if (this.#driving === null) this.#end();
  }

  async #finish(): Promise<void> {
    this.close();
    await this.#driving;
    this.#failure = null;
  }

  // -------------------------------------------------------------------------------------------
  // Steering
  // -------------------------------------------------------------------------------------------

  async interrupt(): Promise<void> {
    if (!(await this.#whenOpen())) return;
    if (this.#run !== null) this.#run.interrupted = true;
    await this.#request("session.interrupt", { sessionId: this.#session() });
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (!PermissionModeSchema.safeParse(mode).success) {
      throw new TypeError(`setPermissionMode(): "${String(mode)}" is not a permission mode.`);
    }
    if (mode === "bypassPermissions" && this.#options.allowDangerouslySkipPermissions !== true) {
      throw new Error(
        "setPermissionMode(): bypassPermissions needs allowDangerouslySkipPermissions: true.",
      );
    }
    await this.#mustBeOpen();
    if (this.#dawgChat) await this.#dawgMode(mode);
    else await this.#request("session.setMode", { sessionId: this.#session(), mode });
  }

  /**
   * Phase 6, milestone 19: a mode for a dawg's chat is this session's alone. The dawg's own, which
   * only the person changes, still bounds it: a looser one is not taken, and that is said.
   */
  async #dawgMode(asked: PermissionMode): Promise<void> {
    const { mode } = await this.#request("session.setMode", {
      sessionId: this.#session(),
      mode: asked,
      forSession: true,
    });
    this.#mode = mode;
    if (mode === asked) return;
    this.#log(
      `A dawg's mode is the person's to loosen: ${asked} is not stricter than the dawg's own, so this chat works in ${mode} mode.`,
    );
  }

  async setModel(model?: string): Promise<void> {
    await this.#mustBeOpen();
    const target = model ?? this.#initialModel;
    if (target === "") return;
    // The engine changes model between turns: during one, the change waits for the next.
    if (this.#run !== null) {
      this.#nextModel = target;
      return;
    }
    await this.#switchModel(target);
  }

  /** Switches model, then asks the new one for the query's effort (round 8). */
  async #switchModel(model: string): Promise<void> {
    const result = await this.#request("session.setModel", { sessionId: this.#session(), model });
    this.#effort = result.effort;
    this.#effortLevels = result.modelInfo?.effortLevels ?? [];
    await this.#applyEffort();
  }

  /**
   * Added (round 8): a reasoning budget, as an effort level the model offers. Null goes back to
   * what the query started with.
   */
  async setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void> {
    if (
      maxThinkingTokens !== null &&
      (!Number.isInteger(maxThinkingTokens) || maxThinkingTokens < 0)
    ) {
      throw new TypeError("setMaxThinkingTokens(): give a whole number of tokens, or null.");
    }
    await this.#mustBeOpen();
    this.#wantedEffort =
      maxThinkingTokens === null ? this.#startEffort : levelForBudget(maxThinkingTokens);
    if (this.#wantedEffort === null) {
      if (this.#effort !== null) {
        this.#effort = (
          await this.#request("session.setEffort", { sessionId: this.#session(), effort: null })
        ).effort;
      }
      return;
    }
    await this.#applyEffort();
  }

  /** Asks the session for the query's effort, as a level its model offers. */
  async #applyEffort(): Promise<void> {
    const wanted = this.#wantedEffort;
    if (wanted === null) return;
    const level = levelForModel(wanted, this.#effortLevels);
    if (level === null) {
      this.#log(
        `The model ${this.#model} has no effort levels, so the query's effort (${wanted}) has no effect.`,
      );
      return;
    }
    if (level === this.#effort) return;
    this.#effort = (
      await this.#request("session.setEffort", { sessionId: this.#session(), effort: level })
    ).effort;
  }

  /** The commands a prompt can run: /compact, /clear and custom commands and skills. */
  async supportedCommands(): Promise<SlashCommand[]> {
    await this.#mustBeOpen();
    return this.#commands.filter(promptMayRun).map((c) => ({
      name: c.name,
      description: c.description,
      argumentHint: c.argumentHint ?? "",
    }));
  }

  async mcpServerStatus(): Promise<McpServerStatus[]> {
    await this.#mustBeOpen();
    return (await this.#mcpServers()).map(mcpStatus);
  }

  /** Added (round 8): the endpoint's models; effort levels are known for the session's alone. */
  async supportedModels(): Promise<ModelInfo[]> {
    await this.#mustBeOpen();
    const engine = this.#engine as EngineProcess;
    const listed = await engine.models().catch((error: unknown) => {
      this.#log(errorMessage(error));
      return [];
    });
    return modelInfos(listed, { id: this.#model, effortLevels: this.#effortLevels });
  }

  /** Added (round 8): the agents the session can start, the query's own first. */
  async supportedAgents(): Promise<AgentInfo[]> {
    await this.#mustBeOpen();
    const listed = await this.#request("project.subagents", { projectDir: this.#projectDir });
    return agentInfos(this.#options.agents, listed.agents);
  }

  /** Added (round 8): restarts one of the session's MCP servers. */
  async reconnectMcpServer(serverName: string): Promise<void> {
    await this.#mustBeOpen();
    const server = (await this.#mcpServers()).find((s) => s.name === serverName);
    if (server === undefined) {
      throw new Error(`reconnectMcpServer(): the session has no MCP server named ${serverName}.`);
    }
    if (server.scope === "session") {
      throw new Error(
        `reconnectMcpServer(): ${serverName} is one of the query's own servers (mcpServers), which dawg cannot restart while the session is open yet.`,
      );
    }
    await this.#request("mcp.restart", { projectDir: this.#projectDir, name: serverName });
  }

  /**
   * Added (round 8), refused: dawg's switch for a server is the person's own, kept in dawg's data
   * folder beyond the query, so a library call must not flip it.
   */
  async toggleMcpServer(serverName: string, _enabled: boolean): Promise<void> {
    throw new Error(
      `toggleMcpServer(): dawg cannot turn ${serverName} on or off for one query yet: its switch is the person's and is kept beyond the query. Leave the server out of mcpServers, or deny its tools with disallowedTools.`,
    );
  }

  /** Added (round 8), refused: a session's own servers are set when it opens. */
  async setMcpServers(_servers: Record<string, McpServerConfig>): Promise<McpSetServersResult> {
    throw new Error(
      "setMcpServers(): dawg sets a session's own MCP servers when it opens (the mcpServers option) and cannot change them while it is open yet.",
    );
  }

  /** Added (round 8): stops a background shell command, a subagent or a workflow run. */
  async stopTask(taskId: string): Promise<void> {
    if (typeof taskId !== "string" || taskId === "") {
      throw new TypeError("stopTask(): give a task's id.");
    }
    await this.#mustBeOpen();
    const sessionId = this.#session();
    const kind = this.#tasks.get(taskId);
    if (kind === "agent") await this.#request("subagent.stop", { sessionId, agentId: taskId });
    else if (kind === "workflow")
      await this.#request("workflow.cancel", { sessionId, runId: taskId });
    else await this.#request("background.stop", { sessionId, taskId });
  }

  /** Added (round 8): the session as it opened, with what it offers. */
  async initializationResult(): Promise<SDKControlInitializeResponse> {
    await this.#mustBeOpen();
    const [commands, agents, models, styles] = await Promise.all([
      this.supportedCommands(),
      this.supportedAgents(),
      this.supportedModels(),
      this.#request("outputStyles.list", {
        projectDir: this.#projectDir,
        sessionId: this.#session(),
      }).catch(() => null),
    ]);
    return {
      commands,
      agents,
      output_style: this.#outputStyle,
      available_output_styles: styles === null ? [] : styles.styles.map((style) => style.name),
      models,
      account: {},
      claude_code_version: (this.#engine as EngineProcess).version,
    };
  }

  /** Added (round 8): there is no account for a local model. */
  async accountInfo(): Promise<AccountInfo> {
    await this.#mustBeOpen();
    return {};
  }

  /**
   * Added (round 8): puts the files back as they were before the prompt whose user message has
   * this id (its checkpoint's). The conversation is left as it is. Review fix: nothing is written
   * when a file changed since dawg's file tools wrote it, is no longer a plain file, or sits in a
   * folder that is now a link (rewind.ts); the engine is never asked to overwrite.
   */
  async rewindFiles(
    userMessageId: string,
    options: { dryRun?: boolean } = {},
  ): Promise<RewindFilesResult> {
    if (typeof userMessageId !== "string" || userMessageId === "") {
      throw new TypeError("rewindFiles(): give the id of a user message the session took.");
    }
    await this.#mustBeOpen();
    if (this.#options.enableFileCheckpointing !== true) {
      return {
        canRewind: false,
        error: "File rewinding is not enabled: set enableFileCheckpointing: true.",
      };
    }
    const sessionId = this.#session();
    const { checkpoints } = await this.#request("session.checkpoints", { sessionId });
    const checkpoint = checkpoints.find((c) => c.id === userMessageId);
    if (checkpoint === undefined) {
      return { canRewind: false, error: "No file checkpoint found for this message." };
    }
    if (!checkpoint.tracked) {
      return {
        canRewind: false,
        error: "This checkpoint's saved files are gone: it is older than the ones dawg keeps.",
      };
    }
    if (this.#run !== null || this.#status === "working") {
      return {
        canRewind: false,
        error:
          "Files cannot be rewound while a turn runs: call interrupt() first, or rewind after the result.",
      };
    }
    const problems = await rewindProblems(checkpoint.restore, this.#roots);
    if (problems.length > 0) return { canRewind: false, error: rewindRefusal(problems) };
    if (options.dryRun === true) {
      return { canRewind: true, filesChanged: checkpoint.restore.map((step) => step.path) };
    }
    try {
      const result = await this.#request("session.rewind", {
        sessionId,
        checkpointId: checkpoint.id,
        action: "files",
        overwrite: false,
      });
      // Changed between the check and the write: the engine wrote nothing.
      if (result.outcome === "conflicts") {
        return {
          canRewind: false,
          error: rewindRefusal(
            result.conflicts.map((file) => ({
              path: file,
              why: "changed since dawg's file tools last wrote it",
            })),
          ),
        };
      }
      const files = result.files ?? { restored: [], deleted: [], skipped: [] };
      let links = 0;
      for (const skipped of files.skipped) {
        this.#log(`rewindFiles(): ${skipped.path} was left as it is: ${skipped.reason}.`);
        const info = await lstat(skipped.path).catch(() => null);
        if (info?.isSymbolicLink() === true) links += 1;
      }
      return {
        canRewind: true,
        filesChanged: [...files.restored, ...files.deleted],
        skippedLinks: links,
      };
    } catch (error) {
      return { canRewind: false, error: errorMessage(error) };
    }
  }

  /** True once the session is open, false when the query ended (or ends) without one open. */
  async #whenOpen(): Promise<boolean> {
    this.#start();
    return (await this.#ready) && !this.#stopRequested;
  }

  async #mustBeOpen(): Promise<void> {
    if (!(await this.#whenOpen())) throw new Error("The query has ended.");
  }

  #session(): string {
    if (this.#sessionId === null) throw new Error("The query has no session open.");
    return this.#sessionId;
  }

  #request<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    const engine = this.#engine;
    if (engine === null) throw new Error("The query has no engine running.");
    return engine.client.request(method, params);
  }

  // -------------------------------------------------------------------------------------------
  // Running
  // -------------------------------------------------------------------------------------------

  #start(): void {
    if (this.#driving !== null || this.#ended) return;
    if (this.#options.abortController?.signal.aborted === true) this.#onAbort();
    if (this.#stopRequested) {
      this.#failure = this.#abortReason;
      this.#end();
      return;
    }
    this.#driving = this.#drive();
  }

  async #drive(): Promise<void> {
    try {
      const failure = await this.#run_();
      if (failure !== null && !this.#discard) this.#failure = failure;
    } catch (error) {
      // A stop is the caller's doing, and so is what fails because of it.
      if (!(error instanceof Stopped) && !this.#discard) {
        // When the engine died, what failed because of it says less than why it died.
        this.#failure = this.#lost ?? (error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      await this.#shutDown();
      if (this.#abortReason !== null) this.#failure = this.#abortReason;
      this.#end();
    }
  }

  /** The whole query. Returns the error a one-prompt query throws after an error result. */
  async #run_(): Promise<Error | null> {
    const options = this.#options;
    for (const note of this.#notes) this.#log(note);
    const cwd = path.resolve(options.cwd ?? process.cwd());
    const info = await stat(cwd).catch(() => null);
    if (info === null || !info.isDirectory()) {
      throw new Error(`The working directory ${cwd} is not a folder dawg can open.`);
    }
    // Round 8: the settings option, read (never written) before anything starts.
    const extra = await readQuerySettings(options.settings, cwd);
    this.#querySettings = extra;
    for (const note of extra?.notes ?? []) this.#log(note);
    if (
      extra?.mode === "bypassPermissions" &&
      options.permissionMode === undefined &&
      options.allowDangerouslySkipPermissions !== true
    ) {
      throw new TypeError(
        "query(): settings.permissions.defaultMode bypassPermissions needs allowDangerouslySkipPermissions: true.",
      );
    }
    this.#wantedEffort = wantedEffort(options, extra?.effort ?? null);
    this.#startEffort = this.#wantedEffort;
    this.#checkStop();

    // In-process tools: one loopback server for all of them, which only this query's engine
    // can reach (it holds the server's token).
    const sdkServers = new Map<string, SdkServer>();
    const mcpServers: Record<string, unknown> = {};
    for (const [name, config] of Object.entries(options.mcpServers ?? {})) {
      if (config.type === "sdk") sdkServers.set(name, config.instance as SdkServer);
      else mcpServers[name] = config;
    }
    // Hook callbacks are served there too, to the same engine alone.
    const hooks =
      this.#hooks.length === 0
        ? null
        : new HookCallbacks(
            this.#hooks,
            (line) => this.#log(line),
            // Round 8: as documented, a failed callback is also an informational message.
            (failure) =>
              this.#pushAfterInit(() =>
                callbackFailedMessage(failure, this.#session(), this.#scrub),
              ),
          );
    const settings = engineSettings(options, cwd, extra);
    if (sdkServers.size > 0 || hooks !== null) {
      const server = await startToolServer(sdkServers, hooks ?? undefined);
      this.#toolServer = server;
      // Whatever a hook says, the query's own address and token never reach a message.
      this.#scrub = scrubber([
        new URL(server.hookUrl(0)).host,
        server.authorization.replace(/^Bearer /, ""),
      ]);
      for (const name of sdkServers.keys()) mcpServers[name] = server.config(name);
      if (hooks !== null) {
        settings.hooks = {
          authorization: server.authorization,
          callbacks: hooks.settings((index) => server.hookUrl(index)),
        };
      }
    }
    this.#checkStop();

    const answers = options.canUseTool !== undefined;
    const capabilities: ClientCapabilities = {
      permissionPrompts: answers,
      questions: answers,
      planApproval: answers,
      // Round 8: MCP servers' requests for input go to onElicitation; without it they are declined.
      elicitation: options.onElicitation !== undefined,
      subagentEvents: true,
      ...(this.#partial ? { toolInputDeltas: true } : {}),
    };
    this.#engine = await startEngineProcess({
      cwd,
      env: environment(options.env),
      settings,
      capabilities,
      clientVersion: SDK_VERSION,
      stderr: options.stderr ?? null,
    });
    const engine = this.#engine;
    engine.client.onEvent((event) => {
      // Phase 6: a query follows its session and that session's subagents, not dawgs.
      if (isSessionEvent(event)) this.#onEvent(event);
    });
    engine.client.onClose(() => {
      if (this.#stopRequested) return;
      const tail = engine.stderrTail();
      this.#lost = new Error(`The engine stopped unexpectedly.${tail === "" ? "" : `\n${tail}`}`);
      this.#wake();
    });
    this.#checkStop();

    const snapshot = await this.#orStop(this.#open(engine, cwd, mcpServers));
    this.#initialModel = this.#model;
    await this.#orStop(this.#applyEffort());
    this.#push(await this.#init(engine, snapshot, cwd));
    this.#initSent = true;
    for (const make of this.#held.splice(0)) this.#push(make());
    this.#resolveReady(true);

    if (typeof this.#prompt === "string" && this.#prompt.trim() === "") {
      // Round 8: a resumed session opened with no prompt (to rewind its files, as documented)
      // stays open until the caller asks for the next message or stops the query.
      await this.#until(() => this.#queue.length === 0 && this.#pullers.length > 0);
      return null;
    }
    if (typeof this.#prompt === "string") {
      const run = await this.#runPrompt([{ type: "text", text: this.#prompt }]);
      // As the Agent SDK does: a one-prompt query that ends in error throws after its result,
      // unless the caller stopped it.
      if (run.result.subtype !== "success" && !run.interrupted) {
        return new Error(run.result.errors.join(" ") || "The query ended with an error.");
      }
      return null;
    }
    const iterator = this.#prompt[Symbol.asyncIterator]();
    this.#input = iterator;
    while (true) {
      const next = await this.#orStop(iterator.next());
      if (next.done === true) break;
      this.#checkStop();
      await this.#runPrompt(contentFrom(next.value));
    }
    return null;
  }

  /** Opens the session: new, resumed, continued or forked, as the options say. */
  async #open(
    engine: EngineProcess,
    cwd: string,
    mcpServers: Record<string, unknown>,
  ): Promise<SessionSnapshot> {
    const options = this.#options;
    const client = engine.client;
    const shared: Pick<
      MethodParams<"session.resume">,
      "mcpServers" | "strictMcpConfig" | "agents" | "outputFormat"
    > = {};
    if (Object.keys(mcpServers).length > 0) shared.mcpServers = mcpServers;
    if (options.strictMcpConfig === true) shared.strictMcpConfig = true;
    if (options.agents !== undefined && Object.keys(options.agents).length > 0) {
      shared.agents = options.agents as unknown as Record<string, Record<string, unknown>>;
    }
    // Round 7 follow-up: the engine compiles the schema and refuses one it cannot use.
    if (options.outputFormat !== undefined) shared.outputFormat = options.outputFormat;
    const approve = options.dawg?.approveProjectCode === true;
    const handle = options.dawg?.handle;
    // Approved before a new session opens, so its SessionStart hooks run too; a resumed
    // session's project is only known once it is open.
    if (approve && options.resume === undefined && handle === undefined) await this.#approve(cwd);

    const extra = this.#querySettings;
    const model = options.model ?? extra?.model ?? undefined;
    const folders = [...(options.additionalDirectories ?? []), ...(extra?.directories ?? [])].map(
      (d) => path.resolve(cwd, d),
    );
    const create = () => {
      const params: MethodParams<"session.create"> = { cwd, ...shared, promptFollows: true };
      const mode = options.permissionMode ?? extra?.mode ?? undefined;
      if (mode !== undefined) params.mode = mode;
      if (model !== undefined) params.model = model;
      // The caller's systemPrompt is for the main conversation: an `agent` named by settings
      // would take its place, so the session runs as no agent (subagents are unchanged).
      if (options.systemPrompt !== undefined) params.agent = null;
      if (folders.length > 0) params.additionalDirectories = [...new Set(folders)];
      return client.request("session.create", params);
    };
    const resume = (sessionId: string) =>
      client.request("session.resume", { sessionId, ...shared });

    let snapshot: SessionSnapshot;
    let resumed = true;
    if (handle !== undefined) {
      // Phase 6, milestone 19: a chat of the dawg named, which takes what the person set up.
      snapshot = await this.#openDawg(client, handle);
    } else if (engine.forked !== null) {
      snapshot = await resume(engine.forked);
    } else if (options.resume !== undefined) {
      snapshot = await resume(options.resume);
    } else if (options.continue === true) {
      const { sessions } = await client.request("session.list", { projectDir: cwd, limit: 1 });
      const latest = sessions[0];
      if (latest === undefined) {
        snapshot = await create();
        resumed = false;
      } else {
        snapshot = await resume(latest.id);
      }
    } else {
      snapshot = await create();
      resumed = false;
    }
    this.#adopt(snapshot);
    const id = snapshot.session.id;
    const ownFolders = snapshot.session.dawg !== undefined;
    if (approve && ownFolders) {
      // Phase 6, milestone 19: what is in a dawg's home may be its own writing: only the person
      // approves code there, in the app or in a chat at a terminal.
      this.#log(
        "This is a chat with a dawg, and only you approve the code in its home: dawg.approveProjectCode is left out.",
      );
    } else if (approve && options.resume !== undefined) {
      await this.#approve(snapshot.session.projectDir);
    }
    if (resumed) {
      if (model !== undefined && model !== snapshot.session.model) {
        const switched = await client.request("session.setModel", { sessionId: id, model });
        this.#model = switched.model;
        this.#effort = switched.effort;
        this.#effortLevels = switched.modelInfo?.effortLevels ?? [];
      }
      // A session saved in bypassPermissions mode opens in it only with the switch; else it
      // goes back to default mode before anything runs.
      // The query's mode wins over the saved one: the option's, else the settings option's
      // (round 8 review fix; a bypass mode from either needed the switch, see #run_).
      const asked = options.permissionMode ?? extra?.mode ?? undefined;
      // Phase 6, milestone 19: for a dawg's chat, this session's alone, within the dawg's own.
      if (ownFolders && asked !== undefined) await this.#dawgMode(asked);
      const wanted =
        asked ??
        (snapshot.session.mode === "bypassPermissions" &&
        options.allowDangerouslySkipPermissions !== true
          ? "default"
          : undefined);
      if (!ownFolders && wanted !== undefined && wanted !== snapshot.session.mode) {
        const { mode } = await client.request("session.setMode", { sessionId: id, mode: wanted });
        this.#mode = mode;
        if (asked === undefined) {
          this.#log(
            "The resumed session was in bypassPermissions mode; it runs in default mode, since allowDangerouslySkipPermissions is not set.",
          );
        }
      }
      // Phase 6: a chat with a dawg is always that dawg's.
      if (options.systemPrompt !== undefined && snapshot.session.dawg !== undefined) {
        this.#log(
          "This is a chat with a dawg, whose own instructions take the place of systemPrompt.",
        );
      }
      if (options.systemPrompt !== undefined && snapshot.session.agent != null) {
        this.#log(
          `The resumed session runs as the agent ${snapshot.session.agent}, whose instructions take the place of systemPrompt.`,
        );
      }
      // Phase 6: nor does it get a folder but by the person's grant. It opens without these.
      if (ownFolders && folders.length > 0) {
        this.#log(
          "This is a chat with a dawg, which gets a folder only as a grant from you: additionalDirectories is left out.",
        );
      }
      // Milestone 19: nor an allow rule. The engine sets them aside (dawgs/settings.ts); what the
      // query denies holds.
      if (ownFolders && [...(options.allowedTools ?? []), ...(extra?.allow ?? [])].length > 0) {
        this.#log(
          "This is a chat with a dawg, whose rules only you change: allowedTools is left out. canUseTool can answer what it asks.",
        );
      }
      // Round 9 review: a folder the session already has is sent too. /add-dir makes it the
      // person's, which a folder only a project's settings named is not: auto mode trusts it.
      const have = new Set([snapshot.session.cwd]);
      for (const absolute of ownFolders ? [] : folders) {
        if (have.has(absolute)) continue;
        have.add(absolute);
        await client.request("session.command", {
          sessionId: id,
          name: "add-dir",
          args: `"${absolute.replace(/["\\]/g, (c) => `\\${c}`)}"`,
        });
      }
    }
    this.#roots = await workingFolders([
      cwd,
      snapshot.session.cwd,
      snapshot.session.projectDir,
      ...snapshot.additionalDirectories,
      ...(ownFolders ? [] : folders),
    ]);
    return snapshot;
  }

  /**
   * Phase 6, milestone 19: a chat of the dawg `options.dawg.handle` names: a new one, the one
   * `resume` names (which must be this dawg's), or with `continue` its latest. `forkSession` goes on
   * in a copy of the last two. It is opened as the app opens one, so nothing of the query's is in it.
   */
  async #openDawg(client: EngineProcess["client"], handle: string): Promise<SessionSnapshot> {
    const { resume, forkSession } = this.#options;
    const { dawgs, unreadable } = await client.request("dawg.list", {});
    const broken = unreadable.find((one) => one.handle === writtenDawgHandle(handle));
    if (broken !== undefined) throw new Error(broken.message);
    const dawgId = dawgNamed(handle, dawgs).id;
    const { chats } = await client.request("dawg.chats", { dawgId, includeArchived: true });
    const chat = chatChoice({ resume, continue: this.#options.continue }, chats);
    // Only a chat the dawg has is copied: opening one of another's is refused in the engine's words.
    const copied =
      chat.kind === "saved" ? chats.find(({ id }) => id === chat.sessionId) : undefined;
    if (forkSession === true && copied !== undefined) {
      return client.request("session.fork", { sessionId: copied.id });
    }
    return client.request("dawg.openChat", { dawgId, chat });
  }

  /** `dawg.approveProjectCode`: consent to the project's code as it is now, as the CLI's flag does. */
  async #approve(projectDir: string): Promise<void> {
    const report = await this.#request("project.inspect", { projectDir });
    const approval = report.approval;
    if (approval === null || approval.approved) return;
    const waiting = approval.items.filter((item) => item.status === "needs-approval");
    await this.#request("project.trust", { projectDir, hash: approval.hash, approved: true });
    this.#log(
      `Approved ${waiting.length} ${waiting.length === 1 ? "item" : "items"} of project code (dawg.approveProjectCode): ${waiting.map((item) => item.name).join("; ")}`,
    );
  }

  /** Takes a session as the one this query follows. */
  #adopt(snapshot: SessionSnapshot): void {
    this.#sessionId = snapshot.session.id;
    this.#dawgChat = snapshot.session.dawg !== undefined;
    this.#projectDir = snapshot.session.projectDir;
    this.#commands = snapshot.commands;
    this.#status = snapshot.session.status;
    this.#model = snapshot.session.model ?? snapshot.modelInfo?.id ?? "";
    this.#mode = snapshot.session.mode;
    this.#effort = snapshot.session.effort;
    this.#effortLevels = snapshot.modelInfo?.effortLevels ?? [];
    this.#contextWindow = snapshot.usage?.contextWindow ?? snapshot.modelInfo?.contextWindow ?? 0;
    this.#totals = snapshot.usage === null ? { ...NO_TOTALS } : totalsOf(snapshot.usage);
    if (this.#run !== null) this.#run.before = { ...this.#totals };
    for (const event of this.#early.splice(0)) this.#handle(event);
  }

  /** The first message: what the session has, once its MCP servers have had time to connect. */
  async #init(
    engine: EngineProcess,
    snapshot: SessionSnapshot,
    cwd: string,
  ): Promise<SDKSystemMessage> {
    const sessionId = this.#session();
    const builtIn = (await this.#orStop(engine.tools(sessionId))) ?? [];
    let servers = await this.#mcpServers();
    const deadline = Date.now() + MCP_WAIT_MS;
    while (servers.some((s) => s.state === "starting") && Date.now() < deadline) {
      await this.#orStop(delay(50));
      servers = await this.#mcpServers();
    }
    const fromServers = servers
      .filter((s) => s.state === "connected")
      .flatMap((s) => s.tools.map((t) => t.name));
    const styles = await this.#orStop(
      this.#request("outputStyles.list", { projectDir: this.#projectDir, sessionId }).catch(
        () => null,
      ),
    );
    this.#outputStyle = styles?.active ?? "default";
    return {
      type: "system",
      subtype: "init",
      uuid: randomUUID(),
      session_id: sessionId,
      apiKeySource: "none",
      claude_code_version: engine.version,
      cwd: snapshot.session.cwd || cwd,
      tools: [...new Set([...builtIn, ...fromServers])],
      mcp_servers: servers.map((s) => ({ name: s.name, status: s.state })),
      model: this.#model,
      permissionMode: this.#mode,
      slash_commands: this.#commands
        .filter((c) => c.kind !== "skill" && promptMayRun(c))
        .map((c) => c.name),
      output_style: this.#outputStyle,
      skills: this.#commands
        .filter((c) => c.kind === "skill" && promptMayRun(c))
        .map((c) => c.name),
      plugins: [],
      ...(this.#effort === null ? {} : { effort: this.#effort }),
    };
  }

  async #mcpServers(): Promise<McpServerInfo[]> {
    if (this.#engine === null || this.#sessionId === null) return [];
    return this.#engine.client
      .request("mcp.list", { projectDir: this.#projectDir, sessionId: this.#sessionId })
      .then((listed) => listed.servers)
      .catch(() => []);
  }

  /** One prompt: sends it (or runs it as a slash command), waits for its end, yields its result. */
  async #runPrompt(
    content: ContentPart[],
  ): Promise<{ result: SDKResultMessage; interrupted: boolean }> {
    const run: PromptRun = {
      startedAt: Date.now(),
      before: { ...this.#totals },
      denials: [],
      interrupted: false,
    };
    this.#run = run;
    if (this.#nextModel !== null) {
      const model = this.#nextModel;
      this.#nextModel = null;
      await this.#orStop(this.#switchModel(model));
    }
    const first = content[0];
    const command =
      content.length === 1 && first?.type === "text" ? slashCommand(first.text) : null;
    const known =
      command === null ? undefined : this.#commands.find((c) => c.name === command.name);
    // A prompt may come from anyone (an app's end user, a file, another model), so it never runs
    // a command meant for the person at the keyboard (/mode, /export, /add-dir and the like).
    if (known !== undefined && !promptMayRun(known)) {
      const result = this.#result(run, null, null, refusalFor(known.name));
      this.#run = null;
      this.#push(result);
      return { result, interrupted: false };
    }
    let turnId: string | null;
    let output: string | null = null;
    if (command !== null && known !== undefined) {
      const result = await this.#orStop(
        this.#request("session.command", {
          sessionId: this.#session(),
          name: command.name,
          args: command.args,
        }),
      );
      if (result.openedSession !== null) this.#adopt(result.openedSession);
      output = result.output;
      turnId = result.turnId;
    } else {
      turnId = (
        await this.#orStop(
          this.#request("session.prompt", { sessionId: this.#session(), prompt: { content } }),
        )
      ).turnId;
    }

    let end: TurnFinished | null = null;
    if (turnId !== null) {
      const id = turnId;
      await this.#until(() => this.#finished.has(id));
      end = this.#finished.get(id) ?? null;
      // Background agents: the session wakes itself with a turn when one ends, so the prompt is
      // done once none is left working and no turn of its own follows.
      while (this.#working.size > 0) {
        const before = this.#turnsStarted;
        await this.#until(() => this.#working.size === 0);
        await this.#until(() => this.#status !== "working");
        await this.#orStop(delay(BACKGROUND_GRACE_MS));
        if (this.#turnsStarted !== before) await this.#until(() => this.#status !== "working");
        end = this.#latest ?? end;
      }
    } else {
      // A command that answered at once may still have work running (`/compact`).
      await this.#until(() => this.#status !== "working");
    }
    this.#flushReply(false);
    const result = this.#result(run, end, output);
    this.#run = null;
    this.#push(result);
    return { result, interrupted: run.interrupted };
  }

  #result(
    run: PromptRun,
    end: TurnFinished | null,
    output: string | null,
    refusal: string | null = null,
  ): SDKResultMessage {
    const delta = (key: keyof Totals) => Math.max(0, this.#totals[key] - run.before[key]);
    const cached = delta("cachedTokens");
    const input = Math.max(0, delta("promptTokens") - cached);
    const outputTokens = delta("completionTokens");
    const duration = Date.now() - run.startedAt;
    const stopReason = refusal !== null ? "error" : (end?.stopReason ?? "completed");
    const base = {
      type: "result" as const,
      uuid: randomUUID(),
      session_id: this.#session(),
      duration_ms: duration,
      duration_api_ms: duration,
      is_error: stopReason !== "completed",
      num_turns: delta("requests"),
      stop_reason:
        stopReason === "completed" ? "end_turn" : stopReason === "turn_limit" ? "tool_use" : null,
      total_cost_usd: 0,
      usage: {
        input_tokens: input,
        output_tokens: outputTokens,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
      modelUsage:
        this.#model === ""
          ? {}
          : {
              [this.#model]: {
                inputTokens: input,
                outputTokens,
                cacheReadInputTokens: cached,
                cacheCreationInputTokens: 0,
                webSearchRequests: 0,
                costUSD: 0,
                contextWindow: this.#contextWindow,
                maxOutputTokens: 0,
              },
            },
      permission_denials: run.denials,
    };
    const answer = end?.structuredOutput;
    if (stopReason === "completed") {
      return {
        ...base,
        subtype: "success",
        result: end === null ? (output ?? "") : (end.finalText ?? ""),
        ...(answer?.output === undefined ? {} : { structured_output: answer.output }),
      };
    }
    const errors: string[] = [];
    if (refusal !== null) {
      errors.push(refusal);
    } else if (stopReason === "turn_limit") {
      const limit = this.#options.maxTurns;
      errors.push(
        limit === undefined
          ? "The turn reached its limit of model requests."
          : `The turn reached its limit of ${limit} model ${limit === 1 ? "request" : "requests"} (maxTurns).`,
      );
    } else if (stopReason === "interrupted") {
      errors.push("The turn was interrupted.");
    } else if (end?.error) {
      const detail = end.error.detail?.split("\n")[0];
      errors.push(detail ? `${end.error.message} (${detail})` : end.error.message);
    } else {
      errors.push("The turn failed.");
    }
    return {
      ...base,
      subtype:
        stopReason === "turn_limit"
          ? "error_max_turns"
          : answer?.limitReached === true
            ? "error_max_structured_output_retries"
            : "error_during_execution",
      errors,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Events to messages
  // -------------------------------------------------------------------------------------------

  #onEvent(event: SessionEvent): void {
    try {
      if (this.#sessionId === null) {
        if (this.#early.length < EARLY_EVENTS) this.#early.push(event);
        return;
      }
      this.#handle(event);
    } catch (error) {
      this.#log(`dawg could not follow an engine event (${errorMessage(error)}).`);
    }
  }

  #handle(event: SessionEvent): void {
    if (event.payload.sessionId !== this.#sessionId) {
      // Round 8: a subagent's own session.
      if (this.#subagents.has(event.payload.sessionId)) {
        this.#subagents.observe(event);
        this.#subagents.handle(event);
      }
      return;
    }
    this.#subagents.observe(event);
    if (this.#includeEvents) {
      this.#push({
        type: "dawg_event",
        uuid: randomUUID(),
        session_id: event.payload.sessionId,
        event,
      });
    }
    if (event.event === "usage.updated") {
      this.#totals = totalsOf(event.payload.usage);
      this.#last = event.payload.usage.last;
      this.#contextWindow = event.payload.usage.contextWindow;
      this.#flushReply(true);
      this.#wake();
      return;
    }
    this.#flushReply(false);
    switch (event.event) {
      case "session.status":
        this.#status = event.payload.status;
        break;
      case "session.updated":
        if (event.payload.model !== null) this.#model = event.payload.model;
        this.#mode = event.payload.mode;
        this.#effort = event.payload.effort;
        if (event.payload.modelInfo !== null) {
          this.#effortLevels = event.payload.modelInfo.effortLevels;
        }
        break;
      case "turn.started":
        this.#turnsStarted += 1;
        this.#replayPrompt(event.payload);
        break;
      case "turn.finished":
        this.#finished.set(event.payload.turnId, event.payload);
        this.#latest = event.payload;
        this.#stream = null;
        this.#toolCalls.clear();
        this.#callNames.clear();
        this.#replyUsage.clear();
        for (const [requestId, ask] of this.#asks) {
          if (ask.turnId === event.payload.turnId) this.#cancelAsk(requestId);
        }
        break;
      case "subagent.updated": {
        const agent = event.payload.agent;
        this.#tasks.set(agent.agentId, "agent");
        if (agent.status === "queued" || agent.status === "running")
          this.#working.add(agent.agentId);
        else this.#working.delete(agent.agentId);
        break;
      }
      case "workflow.updated":
        this.#tasks.set(event.payload.run.runId, "workflow");
        break;
      case "background.updated":
        this.#tasks.set(event.payload.task.taskId, "background");
        break;
      case "message.started":
        if (this.#partial) {
          this.#stream = {
            messageId: event.payload.messageId,
            index: -1,
            open: null,
            tools: new Map(),
          };
          this.#pushStream({
            type: "message_start",
            message: this.#body(event.payload.messageId, [], null, ZERO_USAGE),
          });
        }
        break;
      case "message.delta":
        if (event.payload.toolInput !== undefined) {
          this.#streamToolInput(event.payload.messageId, event.payload.toolInput);
        } else {
          this.#streamText(event.payload.messageId, "text", event.payload.text);
        }
        break;
      case "reasoning.delta":
        this.#streamText(event.payload.messageId, "thinking", event.payload.text);
        break;
      case "message.finished":
        this.#closeBlock();
        this.#reply = event.payload;
        for (const call of event.payload.toolCalls)
          this.#callNames.set(call.toolCallId, call.toolName);
        break;
      case "tool.started":
        this.#toolCalls.set(event.payload.toolCallId, {
          name: event.payload.toolName,
          input: event.payload.input,
        });
        this.#pushToolUse(event.payload.messageId, event.payload.toolCallId);
        break;
      case "tool.finished":
        this.#toolFinished(event.payload);
        break;
      case "compaction.started":
        this.#compactions.set(event.payload.compactionId, event.payload.trigger);
        break;
      case "compaction.finished": {
        const trigger = this.#compactions.get(event.payload.compactionId) ?? "auto";
        this.#compactions.delete(event.payload.compactionId);
        if (event.payload.outcome === "completed") {
          this.#push({
            type: "system",
            subtype: "compact_boundary",
            uuid: randomUUID(),
            session_id: event.payload.sessionId,
            compact_metadata: { trigger, pre_tokens: event.payload.contextBefore },
          });
        }
        break;
      }
      case "permission.requested":
        void this.#askPermission(event.payload);
        break;
      case "question.asked":
        void this.#askQuestion(event.payload);
        break;
      case "plan.proposed":
        void this.#askPlan(event.payload);
        break;
      case "request.resolved":
        if (event.payload.outcome === "cancelled") this.#cancelAsk(event.payload.requestId);
        break;
      case "elicitation.requested":
        void this.#askElicitation(event.payload);
        break;
      case "hook.ran": {
        const ran = event.payload;
        if (!hookShown(ran.hook.event, this.#options.includeHookEvents === true)) break;
        const toolName =
          ran.toolCallId === null
            ? null
            : (this.#callNames.get(ran.toolCallId) ??
              this.#toolCalls.get(ran.toolCallId)?.name ??
              null);
        let pair: ReturnType<typeof hookMessages> | null = null;
        const made = () => {
          pair ??= hookMessages(ran, toolName, this.#session(), this.#scrub);
          return pair;
        };
        this.#pushAfterInit(() => made()[0]);
        this.#pushAfterInit(() => made()[1]);
        break;
      }
      case "error":
        this.#log(`Error: ${event.payload.error.message}`);
        break;
      case "hook.skipped":
        this.#log(
          `Hooks in ${event.payload.sources.map((s) => s.path).join(", ")} were not run: they wait for approval. ${this.#dawgChat ? "Only you give it for a dawg's home, in the dawg-code app or with `dawg dawgs chat` at a terminal." : "Set dawg.approveProjectCode to approve the project's code."}`,
        );
        break;
    }
    this.#wake();
  }

  #body(
    messageId: string,
    content: AssistantContentBlock[],
    stopReason: AssistantMessageBody["stop_reason"],
    usage: MessageUsage,
  ): AssistantMessageBody {
    return {
      id: messageId,
      type: "message",
      role: "assistant",
      model: this.#model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage,
    };
  }

  #pushAssistant(
    messageId: string,
    content: AssistantContentBlock[],
    stopReason: AssistantMessageBody["stop_reason"],
  ): void {
    this.#push({
      type: "assistant",
      uuid: randomUUID(),
      session_id: this.#session(),
      message: this.#body(
        messageId,
        content,
        stopReason,
        this.#replyUsage.get(messageId) ?? ZERO_USAGE,
      ),
      parent_tool_use_id: null,
    });
  }

  #pushStream(event: StreamEvent): void {
    this.#push({
      type: "stream_event",
      event,
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: this.#session(),
    });
  }

  #streamText(messageId: string, kind: "text" | "thinking", text: string): void {
    const stream = this.#stream;
    if (!this.#partial || stream === null || stream.messageId !== messageId || text === "") return;
    if (stream.open !== kind) {
      this.#closeBlock();
      stream.index += 1;
      stream.open = kind;
      this.#pushStream({
        type: "content_block_start",
        index: stream.index,
        content_block:
          kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" },
      });
    }
    this.#pushStream({
      type: "content_block_delta",
      index: stream.index,
      delta:
        kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text },
    });
  }

  /** Round 8: a piece of a tool call's input, as `input_json_delta` (includePartialMessages). */
  #streamToolInput(messageId: string, piece: ToolInputDelta): void {
    const stream = this.#stream;
    if (!this.#partial || stream === null || stream.messageId !== messageId) return;
    let block = stream.tools.get(piece.index);
    // A call's first piece names it: it opens a block (a retried request starts over).
    if (piece.toolName !== undefined || block === undefined) {
      this.#closeBlock();
      stream.index += 1;
      block = stream.index;
      stream.tools.set(piece.index, block);
      stream.open = "tool";
      this.#pushStream({
        type: "content_block_start",
        index: block,
        content_block: {
          type: "tool_use",
          id: piece.toolCallId ?? "",
          name: piece.toolName ?? "",
          input: {},
        },
      });
    }
    // Pieces of a call whose block has closed (calls written at once) are left to its message.
    if (piece.arguments === "" || stream.open !== "tool" || block !== stream.index) return;
    this.#pushStream({
      type: "content_block_delta",
      index: block,
      delta: { type: "input_json_delta", partial_json: piece.arguments },
    });
  }

  /** Round 8: a message made before the first one waits for it (it needs the session's id). */
  #pushAfterInit(make: () => SDKMessage): void {
    if (this.#initSent) this.#push(make());
    else this.#held.push(make);
  }

  /** Round 8: `extraArgs: { "replay-user-messages": null }`: the prompt, with its checkpoint's id. */
  #replayPrompt(turn: EventPayload<"turn.started">): void {
    if (!replaysUserMessages(this.#options) || turn.wake === true || turn.origin !== undefined) {
      return;
    }
    const content: SDKUserMessage["message"]["content"] = turn.prompt.content.map((part) =>
      part.type === "text"
        ? { type: "text" as const, text: part.text }
        : {
            type: "image" as const,
            source: { type: "base64" as const, media_type: part.mediaType, data: part.data },
          },
    );
    this.#push({
      type: "user",
      uuid: turn.turnId,
      session_id: this.#session(),
      message: { role: "user", content },
      parent_tool_use_id: null,
      isReplay: true,
    });
  }

  #closeBlock(): void {
    const stream = this.#stream;
    if (stream === null || stream.open === null) return;
    stream.open = null;
    this.#pushStream({ type: "content_block_stop", index: stream.index });
  }

  /**
   * Yields a finished reply, with its usage when the engine has just reported it (it does so
   * right after the reply), as one assistant message for its reasoning and text.
   */
  #flushReply(withUsage: boolean): void {
    const reply = this.#reply;
    if (reply === null) return;
    this.#reply = null;
    const usage: MessageUsage = usageOf(withUsage ? this.#last : null);
    this.#replyUsage.set(reply.messageId, usage);
    const stopReason = reply.toolCalls.length > 0 ? "tool_use" : "end_turn";
    if (this.#partial && this.#stream?.messageId === reply.messageId) {
      this.#pushStream({
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: usage.output_tokens },
      });
      this.#pushStream({ type: "message_stop" });
      this.#stream = null;
    }
    const content: AssistantContentBlock[] = [];
    if (reply.reasoning !== null && reply.reasoning !== "") {
      content.push({ type: "thinking", thinking: reply.reasoning, signature: "" });
    }
    if (reply.text !== "") content.push({ type: "text", text: reply.text });
    // Tool calls follow as messages of their own as they start, with their inputs.
    if (content.length > 0 || reply.toolCalls.length === 0) {
      this.#pushAssistant(reply.messageId, content, stopReason);
    }
  }

  #pushToolUse(messageId: string, toolCallId: string): void {
    const call = this.#toolCalls.get(toolCallId);
    if (call === undefined) return;
    this.#pushAssistant(
      messageId,
      [{ type: "tool_use", id: toolCallId, name: call.name, input: call.input }],
      "tool_use",
    );
  }

  #toolFinished(payload: EventPayload<"tool.finished">): void {
    if (!this.#toolCalls.has(payload.toolCallId)) {
      // A call the turn ended before it started: its use comes first, so every result has one.
      this.#toolCalls.set(payload.toolCallId, { name: payload.toolName, input: {} });
      this.#pushToolUse(`msg_${payload.toolCallId}`, payload.toolCallId);
    }
    const call = this.#toolCalls.get(payload.toolCallId);
    if (payload.outcome === "denied" && this.#run !== null && call !== undefined) {
      this.#run.denials.push({
        tool_name: payload.toolName,
        tool_use_id: payload.toolCallId,
        tool_input: call.input,
      });
    }
    this.#push({
      type: "user",
      uuid: randomUUID(),
      session_id: this.#session(),
      message: { role: "user", content: [toolResultBlock(payload)] },
      parent_tool_use_id: null,
      tool_use_result: payload.display,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Requests for an answer: canUseTool
  // -------------------------------------------------------------------------------------------

  #track(requestId: string, turnId: string): AbortController {
    const controller = new AbortController();
    this.#asks.set(requestId, { controller, turnId });
    return controller;
  }

  #cancelAsk(requestId: string): void {
    const ask = this.#asks.get(requestId);
    if (ask === undefined) return;
    this.#asks.delete(requestId);
    ask.controller.abort();
  }

  async #callback(
    toolName: string,
    input: Record<string, unknown>,
    context: Omit<Parameters<NonNullable<Options["canUseTool"]>>[2], "signal">,
    controller: AbortController,
  ): Promise<PermissionResult | { failed: string }> {
    const canUseTool = this.#options.canUseTool;
    if (canUseTool === undefined) return { failed: "nothing can answer it" };
    try {
      const result: unknown = await canUseTool(toolName, input, {
        ...context,
        signal: controller.signal,
      });
      if (!isPlainObject(result) || (result.behavior !== "allow" && result.behavior !== "deny")) {
        return { failed: "the permission callback gave no answer dawg can use" };
      }
      return result as PermissionResult;
    } catch (error) {
      const message = errorMessage(error);
      this.#log(`The permission callback failed: ${message}`);
      return { failed: `the permission callback failed (${message})` };
    }
  }

  /** Sends an answer, unless the request went away (the turn ended, the query stopped). */
  async #answer(controller: AbortController, send: () => Promise<unknown>): Promise<void> {
    if (controller.signal.aborted || this.#stopRequested || this.#engine === null) return;
    try {
      await send();
    } catch (error) {
      if (!this.#stopRequested) this.#log(`An answer could not be sent: ${errorMessage(error)}`);
    }
  }

  async #askPermission(ask: EventPayload<"permission.requested">): Promise<void> {
    const { request, sessionId } = ask;
    // Phase 6: a card only the person answers (a dawg's proposal, milestone 9; a first handoff,
    // milestone 6; a coding session's Workflow step to a dawg, milestone 14; a job it asks for,
    // milestone 15). No callback is asked, and no other client can reach this engine: refused at once, saying where they can answer it,
    // and the turn goes on. So is one raised after its turn ended, by a workflow still at work.
    if (onlyThePersonCard(request)) {
      const message = personOnlyRefusal(request);
      this.#log(`${request.title} It was refused without asking: ${message}`);
      await this.#answer(new AbortController(), () =>
        this.#request("permission.respond", {
          sessionId,
          requestId: request.requestId,
          response: { behavior: "deny", message, unasked: true },
        }),
      );
      return;
    }
    const controller = this.#track(request.requestId, ask.turnId);
    // Phase 6: only the person changes a dawg's rules, grants or mode. In its chat, or for an ask
    // from a teammate's run, a callback allows the call once, whatever it would save.
    const once = this.#dawgChat || request.askedBy !== undefined;
    const suggestions = once ? [] : suggestionsFrom(request.suggestions);
    const result = await this.#callback(
      request.toolName,
      request.input,
      {
        ...(suggestions.length > 0 ? { suggestions } : {}),
        decisionReason: request.reason,
        toolUseID: request.toolCallId,
        ...(request.agent === undefined ? {} : { agentID: request.agent.agentId }),
        requestId: request.requestId,
      },
      controller,
    );
    this.#asks.delete(request.requestId);
    const answer = permissionAnswer(
      result,
      this.#options.allowDangerouslySkipPermissions === true,
      once,
    );
    if (answer.note !== null) this.#log(answer.note);
    await this.#answer(controller, async () => {
      const client = (this.#engine as EngineProcess).client;
      if (answer.mode !== null)
        await client.request("session.setMode", { sessionId, mode: answer.mode });
      await client.request("permission.respond", {
        sessionId,
        requestId: request.requestId,
        response: answer.response,
      });
      if (answer.interrupt) {
        if (this.#run !== null) this.#run.interrupted = true;
        await client.request("session.interrupt", { sessionId });
      }
    });
  }

  /** `AskUserQuestion`: asked as a call of that tool; the answers come back in `updatedInput`. */
  async #askQuestion(ask: EventPayload<"question.asked">): Promise<void> {
    const controller = this.#track(ask.requestId, ask.turnId);
    const result = await this.#callback(
      "AskUserQuestion",
      { questions: ask.questions },
      { toolUseID: ask.toolCallId, requestId: ask.requestId },
      controller,
    );
    this.#asks.delete(ask.requestId);
    let response: QuestionResponse;
    if ("failed" in result) {
      response = { outcome: "dismissed", message: `No answer: ${result.failed}.` };
    } else if (result.behavior === "deny") {
      response = { outcome: "dismissed", message: result.message || "The question was dismissed." };
    } else {
      const answers = answersFrom(ask.questions, result.updatedInput?.answers);
      response =
        answers.length === 0
          ? { outcome: "dismissed", message: "No answer was given." }
          : { outcome: "answered", answers };
    }
    await this.#answer(controller, () =>
      this.#request("question.respond", {
        sessionId: ask.sessionId,
        requestId: ask.requestId,
        response,
      }),
    );
  }

  /** A plan to approve: asked as a call of `ExitPlanMode`. */
  async #askPlan(ask: EventPayload<"plan.proposed">): Promise<void> {
    const controller = this.#track(ask.requestId, ask.turnId);
    const result = await this.#callback(
      "ExitPlanMode",
      { plan: ask.plan, ...(ask.planPath === null ? {} : { planFilePath: ask.planPath }) },
      { toolUseID: ask.toolCallId, requestId: ask.requestId },
      controller,
    );
    this.#asks.delete(ask.requestId);
    let response: PlanResponse;
    if ("failed" in result) {
      response = { decision: "reject", message: `Not approved: ${result.failed}.` };
    } else if (result.behavior === "deny") {
      response = { decision: "reject", ...(result.message ? { message: result.message } : {}) };
    } else {
      // Phase 6: an approval naming a mode would set the dawg's for every chat: it only ends the plan.
      // Milestone 19: here alone, and where the dawg's own mode is plan, for this turn.
      const once = this.#dawgChat || ask.askedBy !== undefined;
      const { mode, note } = permissionAnswer(
        result,
        this.#options.allowDangerouslySkipPermissions === true,
        once,
      );
      if (note !== null) this.#log(note);
      response = {
        decision: "approve",
        ...(mode === null ? {} : { mode }),
        ...(once ? { once: true } : {}),
      };
    }
    await this.#answer(controller, () =>
      this.#request("plan.respond", {
        sessionId: ask.sessionId,
        requestId: ask.requestId,
        response,
      }),
    );
  }

  /**
   * Round 8: an MCP server's request for input, answered by `onElicitation`. Its answer is
   * checked against the form; one that does not fit is declined.
   */
  async #askElicitation(ask: EventPayload<"elicitation.requested">): Promise<void> {
    const onElicitation = this.#options.onElicitation;
    if (onElicitation === undefined) return;
    const controller = this.#track(ask.requestId, ask.turnId);
    const request = elicitationRequest(ask);
    let answer: ReturnType<typeof elicitationAnswer>;
    if (request === null) {
      answer = { action: "decline", problem: "the request is too large to pass on" };
    } else {
      try {
        answer = elicitationAnswer(
          ask,
          await onElicitation(request, { signal: controller.signal }),
        );
      } catch (error) {
        answer = { action: "decline", problem: `the callback failed (${errorMessage(error)})` };
      }
    }
    this.#asks.delete(ask.requestId);
    if (answer.problem !== undefined && !controller.signal.aborted) {
      this.#log(
        `The MCP server ${ask.server}'s request for input was declined: ${answer.problem}.`,
      );
    }
    await this.#answer(controller, () =>
      this.#request("elicitation.respond", {
        sessionId: ask.sessionId,
        requestId: ask.requestId,
        action: answer.action,
        ...(answer.content === undefined ? {} : { content: answer.content }),
      }),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------------------------

  #push(message: SDKMessage): void {
    if (this.#discard) return;
    this.#queue.push(message);
    this.#wakePullers();
  }

  #wakePullers(): void {
    const pullers = this.#pullers;
    this.#pullers = [];
    for (const wake of pullers) wake();
  }

  #wake(): void {
    const wakers = this.#wakers;
    this.#wakers = [];
    for (const wake of wakers) wake();
  }

  async #until(done: () => boolean): Promise<void> {
    while (!done()) {
      this.#checkStop();
      if (this.#lost !== null) throw this.#lost;
      await new Promise<void>((resolve) => this.#wakers.push(resolve));
    }
  }

  #checkStop(): void {
    if (this.#stopRequested) throw new Stopped("The query was stopped.");
  }

  /** Waits for `promise`, or stops waiting when the query is stopped. */
  #orStop<T>(promise: Promise<T>): Promise<T> {
    this.#checkStop();
    return Promise.race([
      promise,
      this.#stopped.then(() => {
        throw new Stopped("The query was stopped.");
      }),
    ]);
  }

  #stop(): void {
    if (this.#stopRequested) return;
    this.#stopRequested = true;
    this.#resolveStopped();
    for (const requestId of [...this.#asks.keys()]) this.#cancelAsk(requestId);
    this.#wake();
  }

  #end(): void {
    this.#ended = true;
    this.#resolveReady(false);
    this.#wakePullers();
  }

  /** Closes the session and stops everything the query started. */
  async #shutDown(): Promise<void> {
    this.#stop();
    this.#resolveReady(false);
    const input = this.#input;
    this.#input = null;
    if (input?.return !== undefined) {
      // Not waited for: the caller's stream may be waiting on something that never comes.
      try {
        void Promise.resolve(input.return()).catch(() => {});
      } catch {
        // A stream that fails to end is the caller's to deal with.
      }
    }
    await this.#engine?.close().catch(() => {});
    await this.#toolServer?.close().catch(() => {});
    this.#options.abortController?.signal.removeEventListener("abort", this.#onAbort);
  }

  #log(line: string): void {
    const stderr = this.#options.stderr;
    if (stderr === undefined) return;
    try {
      stderr(`${line}\n`);
    } catch {
      // The caller's callback failing must not stop the query.
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const SETTING_SOURCES = ["user", "project", "local"] as const;

/** The options dawg reads. */
const KNOWN_OPTIONS = new Set([
  "abortController",
  "additionalDirectories",
  "agents",
  "allowDangerouslySkipPermissions",
  "allowedTools",
  "canUseTool",
  "continue",
  "cwd",
  "dawg",
  "disallowedTools",
  "env",
  "forkSession",
  "hooks",
  "includePartialMessages",
  "maxTurns",
  "mcpServers",
  "model",
  "outputFormat",
  "permissionMode",
  "resume",
  "settingSources",
  "stderr",
  "strictMcpConfig",
  "systemPrompt",
  // Round 8 (options.ts).
  "effort",
  "enableFileCheckpointing",
  "extraArgs",
  "forwardSubagentText",
  "includeHookEvents",
  "maxThinkingTokens",
  "onElicitation",
  "settings",
  "skills",
  "thinking",
  "tools",
]);

/**
 * Agent SDK options dawg does not support yet whose absence could let through what they were
 * meant to stop, or change where things run or what is kept: refused rather than ignored. Other
 * options dawg does not know are reported on `stderr`.
 */
const REFUSED_OPTIONS = new Map<string, string | null>([
  ["sandbox", null],
  ["permissionPromptToolName", null],
  ["spawnClaudeCodeProcess", null],
  ["executable", null],
  ["pathToClaudeCodeExecutable", null],
  // Managed policy is the organization's, read from where it puts it, not a query's option.
  ["managedSettings", null],
  // false: dawg saves every session.
  ["persistSession", null],
  // How tools are named or asked about.
  ["toolAliases", "dawg cannot route built-in tools to MCP tools yet"],
  ["permissionPrompts", null],
  // Round 8: refused with why.
  [
    "plugins",
    "dawg loads plugins that are installed and turned on in settings, and cannot load a folder for one query yet",
  ],
  ["fallbackModel", "dawg cannot switch to another model when a request fails yet"],
  ["sessionStore", "dawg keeps sessions in its own folder and cannot keep them elsewhere yet"],
]);

/**
 * Mistakes in the options fail at once, before anything starts. Returns notes for `stderr` about
 * options that have no effect here.
 */
function checkOptions(prompt: unknown, options: Options): string[] {
  const fail = (message: string): never => {
    throw new TypeError(`query(): ${message}`);
  };
  if (typeof prompt === "string") {
    // Round 8: an empty prompt opens a resumed session alone (to rewind its files).
    if (prompt.trim() === "" && options?.resume === undefined && options?.continue !== true) {
      fail("the prompt is empty (an empty prompt only opens a session to resume).");
    }
  } else if (
    prompt === null ||
    typeof prompt !== "object" ||
    typeof (prompt as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== "function"
  ) {
    fail("prompt is a string, or an async iterable of user messages.");
  }
  if (!isPlainObject(options)) fail("options is an object.");
  if (options.settingSources !== undefined) {
    const named = Array.isArray(options.settingSources) ? options.settingSources : [];
    if (!SETTING_SOURCES.every((source) => named.includes(source))) {
      fail(
        'dawg always reads the user\'s, the project\'s and the local settings: settingSources must name all three ("user", "project", "local") or be left out.',
      );
    }
  }
  if (options.permissionMode !== undefined) {
    if (!PermissionModeSchema.safeParse(options.permissionMode).success) {
      fail(`"${String(options.permissionMode)}" is not a permission mode.`);
    }
    if (
      options.permissionMode === "bypassPermissions" &&
      options.allowDangerouslySkipPermissions !== true
    ) {
      fail("permissionMode bypassPermissions needs allowDangerouslySkipPermissions: true.");
    }
  }
  if (
    options.maxTurns !== undefined &&
    (!Number.isInteger(options.maxTurns) || options.maxTurns < 1)
  ) {
    fail("maxTurns is a whole number of 1 or more.");
  }
  for (const key of ["allowedTools", "disallowedTools", "additionalDirectories"] as const) {
    const value = options[key];
    if (
      value !== undefined &&
      (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    ) {
      fail(`${key} is a list of strings.`);
    }
  }
  for (const key of ["canUseTool", "stderr"] as const) {
    if (options[key] !== undefined && typeof options[key] !== "function")
      fail(`${key} is a function.`);
  }
  if (
    options.resume !== undefined &&
    (typeof options.resume !== "string" || options.resume === "")
  ) {
    fail("resume is a session id.");
  }
  if (options.mcpServers !== undefined) {
    if (!isPlainObject(options.mcpServers)) fail("mcpServers is an object of server definitions.");
    // Tools are named mcp__<server>__<tool>, with characters other than letters, digits, _ and -
    // made _: two keys that come out the same would give two tools one name.
    const named = new Map<string, string>();
    for (const [name, config] of Object.entries(options.mcpServers)) {
      if (!isPlainObject(config)) fail(`the MCP server ${name} has no definition.`);
      if (config.type === "sdk" && !(config.instance instanceof SdkServer)) {
        fail(`the MCP server ${name} is of type "sdk" but was not made by createSdkMcpServer().`);
      }
      const normal = name.replace(/[^A-Za-z0-9_-]/g, "_");
      const other = named.get(normal);
      if (other !== undefined) {
        fail(
          `the MCP servers "${other}" and "${name}" would both name their tools mcp__${normal}__*. Rename one of them.`,
        );
      }
      named.set(normal, name);
    }
  }
  if (options.agents !== undefined) {
    if (!isPlainObject(options.agents)) fail("agents is an object of agent definitions.");
    for (const [name, agent] of Object.entries(options.agents)) {
      if (!isPlainObject(agent)) fail(`the agent ${name} has no definition.`);
      if (
        agent.permissionMode === "bypassPermissions" &&
        options.allowDangerouslySkipPermissions !== true
      ) {
        fail(
          `the agent ${name} asks for permissionMode bypassPermissions, which needs allowDangerouslySkipPermissions: true.`,
        );
      }
    }
  }
  const system = options.systemPrompt;
  if (
    system !== undefined &&
    typeof system !== "string" &&
    !(Array.isArray(system) && system.every((s) => typeof s === "string")) &&
    !(isPlainObject(system) && (system.type === "custom" || system.type === "preset"))
  ) {
    fail('systemPrompt is a string, a list of strings, or { type: "preset", append }.');
  }
  hookRegistrations(options.hooks, fail);
  checkMoreOptions(options, fail);
  const format = options.outputFormat;
  if (
    format !== undefined &&
    !(isPlainObject(format) && format.type === "json_schema" && isPlainObject(format.schema))
  ) {
    fail('outputFormat is { type: "json_schema", schema: <a JSON Schema object> }.');
  }
  // Phase 6, milestone 19: a chat with a dawg has the dawg's own setup.
  const handle = options.dawg?.handle as unknown;
  if (handle !== undefined) {
    if (typeof handle !== "string" || handle.trim() === "") {
      fail("dawg.handle is a dawg's handle, such as rex (listDawgs() lists them).");
    }
    const refused = notForADawg(options as Record<string, unknown>);
    if (refused.length > 0) {
      fail(
        `a chat with a dawg (dawg.handle) works with the dawg's own MCP servers, subagents and answers: leave out ${refused.join(", ")}.`,
      );
    }
  }
  const context = options.dawg?.contextSize;
  if (context !== undefined && (!Number.isInteger(context) || context < 1)) {
    fail("dawg.contextSize is a whole number of tokens.");
  }
  const notes: string[] = [];
  for (const [key, value] of Object.entries(options)) {
    if (KNOWN_OPTIONS.has(key) || value === undefined) continue;
    // Sessions are always saved, so asking for that is no change.
    if (key === "persistSession" && value === true) continue;
    if (REFUSED_OPTIONS.has(key)) {
      const why = REFUSED_OPTIONS.get(key);
      fail(
        why === null || why === undefined
          ? `dawg does not support the option ${key} yet, and running without it could do what it was meant to prevent. Leave it out (see README.md).`
          : `dawg does not support the option ${key}: ${why}. Leave it out (see README.md).`,
      );
    }
    notes.push(`dawg does not support the option ${key}; it has no effect.`);
  }
  return notes;
}

/** What the engine process is told on its side channel. */
function engineSettings(
  options: Options,
  cwd: string,
  extra: QuerySettings | null,
): EngineSettings {
  // Round 8: the settings option's rules join the options', as one flag settings level.
  const settings: EngineSettings = {
    allowedTools: [...(options.allowedTools ?? []), ...(extra?.allow ?? [])],
    disallowedTools: [...(options.disallowedTools ?? []), ...(extra?.deny ?? [])],
  };
  if (extra?.bypassDisabled === true) settings.bypassDisabled = true;
  if (extra !== null && Object.keys(extra.env).length > 0) settings.settingsEnv = extra.env;
  const tools = toolNames(options);
  if (tools !== null) settings.tools = tools;
  const skills = skillNames(options);
  if (skills !== null) settings.skills = skills;
  const dawg = options.dawg ?? {};
  if (dawg.endpoint !== undefined) settings.endpoint = dawg.endpoint;
  // The keys go on the side channel, never in the engine's environment, where a command it runs
  // could read them (`ps -E` shows a process's environment as it started).
  const env = options.env ?? process.env;
  const apiKey = dawg.apiKey ?? env.DAWG_API_KEY;
  if (apiKey !== undefined) settings.apiKey = apiKey;
  if (env.DAWG_SEARCH_API_KEY !== undefined) settings.searchApiKey = env.DAWG_SEARCH_API_KEY;
  // Without the switch, nothing in the query runs in bypassPermissions mode: not the session,
  // an agent that asks for it, a mode from the person's settings, or a resumed session's.
  if (options.allowDangerouslySkipPermissions !== true) settings.bypassDisabled = true;
  if (dawg.modelFile !== undefined) settings.modelFile = path.resolve(cwd, dawg.modelFile);
  if (dawg.contextSize !== undefined) settings.contextSize = dawg.contextSize;
  if (dawg.sandbox === true) settings.sandbox = true;
  const model = options.model ?? extra?.model ?? undefined;
  if (model !== undefined) settings.model = model;
  if (options.maxTurns !== undefined) settings.maxTurns = options.maxTurns;
  const system = options.systemPrompt;
  const joined = (value: string | string[]) => (Array.isArray(value) ? value.join("\n\n") : value);
  if (typeof system === "string" || Array.isArray(system)) {
    settings.systemPrompt = { replace: joined(system) };
  } else if (system?.type === "custom") {
    settings.systemPrompt = { replace: joined(system.prompt) };
  } else if (system?.type === "preset" && system.append !== undefined && system.append !== "") {
    settings.systemPrompt = { append: system.append };
  }
  // Phase 6, milestone 19: a dawg's chat is copied once its dawg is known (`#openDawg`).
  if (
    options.forkSession === true &&
    dawg.handle === undefined &&
    (options.resume !== undefined || options.continue === true)
  ) {
    settings.fork = { sessionId: options.resume ?? null, cwd };
  }
  return settings;
}

/** Keys the engine needs that the commands it runs must not see: sent on the side channel. */
const SECRET_ENV = new Set(["DAWG_API_KEY", "DAWG_SEARCH_API_KEY"]);

/**
 * The engine's whole environment: `env` as given (unset values left out), or this process's,
 * without dawg's keys.
 */
function environment(env: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? process.env)) {
    if (typeof value === "string" && !SECRET_ENV.has(key)) out[key] = value;
  }
  return out;
}

function totalsOf(usage: Usage): Totals {
  const { requests, promptTokens, completionTokens, cachedTokens } = usage.totals;
  return { requests, promptTokens, completionTokens, cachedTokens };
}

/** A streamed user message as a prompt: its text and images. */
function contentFrom(message: SDKUserMessage): ContentPart[] {
  if (!isPlainObject(message) || message.type !== "user" || !isPlainObject(message.message)) {
    throw new TypeError(
      'Streaming input takes user messages: { type: "user", message: { role: "user", content } }.',
    );
  }
  const content = message.message.content;
  const parts: ContentPart[] = [];
  if (typeof content === "string") {
    if (content.trim() !== "") parts.push({ type: "text", text: content });
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isPlainObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
        parts.push({ type: "text", text: block.text });
      } else if (
        block.type === "image" &&
        isPlainObject(block.source) &&
        block.source.type === "base64" &&
        typeof block.source.data === "string" &&
        typeof block.source.media_type === "string"
      ) {
        parts.push({ type: "image", mediaType: block.source.media_type, data: block.source.data });
      }
    }
  }
  if (parts.length === 0) {
    throw new TypeError("A streamed user message had no text or image in it.");
  }
  return parts;
}

/** A prompt that names a slash command: `/compact focus on tests`. */
function slashCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([A-Za-z][A-Za-z0-9_:-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (match === null) return null;
  return { name: (match[1] ?? "").toLowerCase(), args: (match[2] ?? "").trim() };
}

/**
 * Built-in commands a prompt may run, as the Agent SDK documents for its prompts: they change
 * only the conversation. The rest change settings, modes, folders or files, and are the person's.
 */
const PROMPT_COMMANDS = new Set(["compact", "clear"]);

/** Whether a prompt naming this command runs it: /compact, /clear, or a custom command or skill. */
function promptMayRun(command: CommandInfo): boolean {
  return (
    command.source === "user" || command.source === "project" || PROMPT_COMMANDS.has(command.name)
  );
}

/** What a prompt naming a built-in command it may not run gets back. */
function refusalFor(name: string): string {
  const instead: Record<string, string> = {
    mode: "setPermissionMode() or the permissionMode option",
    plan: "setPermissionMode() or the permissionMode option",
    model: "setModel() or the model option",
    "add-dir": "the additionalDirectories option",
    resume: "the resume option",
  };
  const hint = instead[name];
  return `/${name} was not run: a prompt runs only /compact, /clear and custom commands and skills, since the rest are for the person at the keyboard.${hint === undefined ? "" : ` Use ${hint} instead.`}`;
}

/** dawg's suggestions (`Bash(npm test *)`) as the Agent SDK's permission updates. */
function suggestionsFrom(rules: string[]): PermissionUpdate[] {
  const values = rules.map((rule) => {
    const match = /^([^(]+)\(([\s\S]*)\)$/.exec(rule);
    return match === null
      ? { toolName: rule }
      : { toolName: match[1] as string, ruleContent: match[2] as string };
  });
  return values.length === 0
    ? []
    : [{ type: "addRules", rules: values, behavior: "allow", destination: "localSettings" }];
}

/** A `canUseTool` result as the engine's answer. */
function permissionAnswer(
  result: PermissionResult | { failed: string },
  allowBypass: boolean,
  /** Phase 6: a dawg's: nothing the answer would save or change is taken. */
  once: boolean,
): {
  response: PermissionResponse;
  mode: PermissionMode | null;
  interrupt: boolean;
  note: string | null;
} {
  if ("failed" in result) {
    return {
      response: { behavior: "deny", message: `Denied: ${result.failed}.` },
      mode: null,
      interrupt: false,
      note: null,
    };
  }
  if (result.behavior === "deny") {
    const message =
      typeof result.message === "string" && result.message.trim() !== ""
        ? result.message
        : "The permission callback refused this call.";
    return {
      response: { behavior: "deny", message },
      mode: null,
      interrupt: result.interrupt === true,
      note: null,
    };
  }
  if (result.updatedInput !== undefined && !isPlainObject(result.updatedInput)) {
    return {
      response: {
        behavior: "deny",
        message:
          "Denied: the permission callback changed the input to something that is not an object.",
      },
      mode: null,
      interrupt: false,
      note: null,
    };
  }
  const rules: string[] = [];
  let keep = false;
  let mode: PermissionMode | null = null;
  let note: string | null = null;
  for (const update of Array.isArray(result.updatedPermissions) ? result.updatedPermissions : []) {
    if (!isPlainObject(update)) continue;
    if (update.type === "addRules" && update.behavior === "allow" && Array.isArray(update.rules)) {
      for (const rule of update.rules) {
        if (!isPlainObject(rule) || typeof rule.toolName !== "string" || rule.toolName === "")
          continue;
        const content = typeof rule.ruleContent === "string" ? rule.ruleContent : "";
        rules.push(content === "" ? rule.toolName : `${rule.toolName}(${content})`);
      }
      // Rules for this session alone are not saved: the call is allowed once.
      if (update.destination !== "session" && update.destination !== "cliArg") keep = true;
    } else if (update.type === "setMode" && PermissionModeSchema.safeParse(update.mode).success) {
      if (update.mode === "bypassPermissions" && !allowBypass) {
        note =
          "A permission answer asked for bypassPermissions mode without allowDangerouslySkipPermissions, so the mode was not changed.";
      } else {
        mode = update.mode;
      }
    }
  }
  if (once && ((keep && rules.length > 0) || mode !== null || note !== null)) {
    note =
      "A permission answer for a dawg allows that call once: only the person changes a dawg's rules or mode, so nothing was saved.";
    keep = false;
    mode = null;
  }
  const response: PermissionResponse =
    keep && rules.length > 0
      ? { behavior: "allow", scope: "always", rules }
      : { behavior: "allow", scope: "once" };
  if (result.updatedInput !== undefined) response.updatedInput = result.updatedInput;
  return { response, mode, interrupt: false, note };
}

/**
 * `AskUserQuestion` answers as the Agent SDK gives them (question text to the chosen label, or
 * labels joined with ", " for several) in dawg's form.
 */
function answersFrom(
  questions: EventPayload<"question.asked">["questions"],
  given: unknown,
): QuestionAnswer[] {
  if (!isPlainObject(given)) return [];
  const answers: QuestionAnswer[] = [];
  for (const question of questions) {
    const raw = given[question.question];
    const labels = new Set(question.options.map((o) => o.label));
    let values: string[];
    if (typeof raw === "string") {
      const whole = raw.trim();
      values =
        labels.has(whole) || !question.multiSelect
          ? [whole]
          : whole.split(",").map((v) => v.trim());
    } else if (Array.isArray(raw)) {
      values = raw.filter((v): v is string => typeof v === "string").map((v) => v.trim());
    } else {
      continue;
    }
    values = values.filter((v) => v !== "");
    if (values.length === 0) continue;
    const selected = values.filter((v) => labels.has(v));
    const other = values.filter((v) => !labels.has(v));
    answers.push({
      question: question.question,
      selected,
      ...(other.length > 0 ? { text: other.join(", ") } : {}),
    });
  }
  return answers;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
