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
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import {
  type ClientCapabilities,
  type CommandInfo,
  type ContentPart,
  type EngineEvent,
  type EventPayload,
  type McpServerInfo,
  type MethodName,
  type MethodParams,
  type MethodResult,
  PermissionModeSchema,
  type PermissionResponse,
  type PlanResponse,
  type QuestionAnswer,
  type QuestionResponse,
  type SessionSnapshot,
  type SessionStatus,
  type Usage,
} from "@dawg/protocol";
import { type EngineProcess, type EngineSettings, startEngineProcess } from "./engine-process.ts";
import { HookCallbacks, type HookRegistration, hookRegistrations } from "./hooks.ts";
import { startToolServer, type ToolServer } from "./mcp-http.ts";
import { SdkServer } from "./tools.ts";
import type {
  AssistantContentBlock,
  AssistantMessageBody,
  McpServerStatus,
  MessageUsage,
  Options,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query,
  SDKMessage,
  SDKPermissionDenial,
  SDKResultMessage,
  SDKSystemMessage,
  SDKUserMessage,
  SlashCommand,
  StreamEvent,
  UserContentBlock,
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
  #early: EngineEvent[] = [];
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
  #stream: { messageId: string; index: number; open: "text" | "thinking" | null } | null = null;
  /** Requests waiting on `canUseTool`: what aborts each, and its turn. */
  readonly #asks = new Map<string, { controller: AbortController; turnId: string }>();

  readonly #notes: string[];
  /** `options.hooks`, as they were when the query was made. */
  readonly #hooks: HookRegistration[];

  constructor(prompt: string | AsyncIterable<SDKUserMessage>, options: Options, notes: string[]) {
    this.#prompt = prompt;
    this.#options = options;
    this.#notes = notes;
    this.#hooks = hookRegistrations(options.hooks, (message) => {
      throw new TypeError(`query(): ${message}`);
    });
    this.#partial = options.includePartialMessages === true;
    this.#includeEvents = options.dawg?.includeEvents === true;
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
      await new Promise<void>((resolve) => this.#pullers.push(resolve));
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
    await this.#request("session.setMode", { sessionId: this.#session(), mode });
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
    await this.#request("session.setModel", { sessionId: this.#session(), model: target });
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
    return (await this.#mcpServers()).map((s) => ({ name: s.name, status: s.state }));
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
      this.#hooks.length === 0 ? null : new HookCallbacks(this.#hooks, (line) => this.#log(line));
    const settings = engineSettings(options, cwd);
    if (sdkServers.size > 0 || hooks !== null) {
      const server = await startToolServer(sdkServers, hooks ?? undefined);
      this.#toolServer = server;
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
      elicitation: false,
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
    engine.client.onEvent((event) => this.#onEvent(event));
    engine.client.onClose(() => {
      if (this.#stopRequested) return;
      const tail = engine.stderrTail();
      this.#lost = new Error(`The engine stopped unexpectedly.${tail === "" ? "" : `\n${tail}`}`);
      this.#wake();
    });
    this.#checkStop();

    const snapshot = await this.#orStop(this.#open(engine, cwd, mcpServers));
    this.#initialModel = this.#model;
    this.#push(await this.#init(engine, snapshot, cwd));
    this.#resolveReady(true);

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
    // Approved before a new session opens, so its SessionStart hooks run too; a resumed
    // session's project is only known once it is open.
    if (approve && options.resume === undefined) await this.#approve(cwd);

    const create = () => {
      const params: MethodParams<"session.create"> = { cwd, ...shared, promptFollows: true };
      if (options.permissionMode !== undefined) params.mode = options.permissionMode;
      if (options.model !== undefined) params.model = options.model;
      // The caller's systemPrompt is for the main conversation: an `agent` named by settings
      // would take its place, so the session runs as no agent (subagents are unchanged).
      if (options.systemPrompt !== undefined) params.agent = null;
      const dirs = (options.additionalDirectories ?? []).map((d) => path.resolve(cwd, d));
      if (dirs.length > 0) params.additionalDirectories = dirs;
      return client.request("session.create", params);
    };
    const resume = (sessionId: string) =>
      client.request("session.resume", { sessionId, ...shared });

    let snapshot: SessionSnapshot;
    let resumed = true;
    if (engine.forked !== null) {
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
    if (approve && options.resume !== undefined) await this.#approve(snapshot.session.projectDir);
    if (resumed) {
      if (options.model !== undefined && options.model !== snapshot.session.model) {
        const { model } = await client.request("session.setModel", {
          sessionId: id,
          model: options.model,
        });
        this.#model = model;
      }
      // A session saved in bypassPermissions mode opens in it only with the switch; else it
      // goes back to default mode before anything runs.
      const wanted =
        options.permissionMode ??
        (snapshot.session.mode === "bypassPermissions" &&
        options.allowDangerouslySkipPermissions !== true
          ? "default"
          : undefined);
      if (wanted !== undefined && wanted !== snapshot.session.mode) {
        const { mode } = await client.request("session.setMode", { sessionId: id, mode: wanted });
        this.#mode = mode;
        if (options.permissionMode === undefined) {
          this.#log(
            "The resumed session was in bypassPermissions mode; it runs in default mode, since allowDangerouslySkipPermissions is not set.",
          );
        }
      }
      if (options.systemPrompt !== undefined && snapshot.session.agent != null) {
        this.#log(
          `The resumed session runs as the agent ${snapshot.session.agent}, whose instructions take the place of systemPrompt.`,
        );
      }
      const have = new Set([snapshot.session.cwd, ...snapshot.additionalDirectories]);
      for (const dir of options.additionalDirectories ?? []) {
        const absolute = path.resolve(cwd, dir);
        if (have.has(absolute)) continue;
        await client.request("session.command", {
          sessionId: id,
          name: "add-dir",
          args: `"${absolute.replace(/["\\]/g, (c) => `\\${c}`)}"`,
        });
      }
    }
    return snapshot;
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
    this.#projectDir = snapshot.session.projectDir;
    this.#commands = snapshot.commands;
    this.#status = snapshot.session.status;
    this.#model = snapshot.session.model ?? snapshot.modelInfo?.id ?? "";
    this.#mode = snapshot.session.mode;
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
      output_style: "default",
      skills: this.#commands
        .filter((c) => c.kind === "skill" && promptMayRun(c))
        .map((c) => c.name),
      plugins: [],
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
      await this.#orStop(this.#request("session.setModel", { sessionId: this.#session(), model }));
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

  #onEvent(event: EngineEvent): void {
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

  #handle(event: EngineEvent): void {
    if (this.#includeEvents) {
      this.#push({
        type: "dawg_event",
        uuid: randomUUID(),
        session_id: event.payload.sessionId,
        event,
      });
    }
    if (event.payload.sessionId !== this.#sessionId) return;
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
        break;
      case "turn.started":
        this.#turnsStarted += 1;
        break;
      case "turn.finished":
        this.#finished.set(event.payload.turnId, event.payload);
        this.#latest = event.payload;
        this.#stream = null;
        this.#toolCalls.clear();
        this.#replyUsage.clear();
        for (const [requestId, ask] of this.#asks) {
          if (ask.turnId === event.payload.turnId) this.#cancelAsk(requestId);
        }
        break;
      case "subagent.updated": {
        const agent = event.payload.agent;
        if (agent.status === "queued" || agent.status === "running")
          this.#working.add(agent.agentId);
        else this.#working.delete(agent.agentId);
        break;
      }
      case "message.started":
        if (this.#partial) {
          this.#stream = { messageId: event.payload.messageId, index: -1, open: null };
          this.#pushStream({
            type: "message_start",
            message: this.#body(event.payload.messageId, [], null, ZERO_USAGE),
          });
        }
        break;
      case "message.delta":
        this.#streamText(event.payload.messageId, "text", event.payload.text);
        break;
      case "reasoning.delta":
        this.#streamText(event.payload.messageId, "thinking", event.payload.text);
        break;
      case "message.finished":
        this.#closeBlock();
        this.#reply = event.payload;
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
      case "error":
        this.#log(`Error: ${event.payload.error.message}`);
        break;
      case "hook.skipped":
        this.#log(
          `Hooks in ${event.payload.sources.map((s) => s.path).join(", ")} were not run: they wait for approval. Set dawg.approveProjectCode to approve the project's code.`,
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
    const last = withUsage ? this.#last : null;
    const cached = last?.cachedTokens ?? 0;
    const usage: MessageUsage = {
      input_tokens: Math.max(0, (last?.promptTokens ?? 0) - cached),
      output_tokens: last?.completionTokens ?? 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    };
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
    const content: UserContentBlock[] = [];
    for (const part of payload.content) {
      if (part.type === "text") content.push({ type: "text", text: part.text });
      else {
        content.push({
          type: "image",
          source: { type: "base64", media_type: part.mediaType, data: part.data },
        });
      }
    }
    this.#push({
      type: "user",
      uuid: randomUUID(),
      session_id: this.#session(),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: payload.toolCallId,
            content: content.filter((c) => c.type !== "tool_result") as (
              | { type: "text"; text: string }
              | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
            )[],
            is_error: payload.outcome !== "success",
          },
        ],
      },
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
    const controller = this.#track(request.requestId, ask.turnId);
    const suggestions = suggestionsFrom(request.suggestions);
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
    const answer = permissionAnswer(result, this.#options.allowDangerouslySkipPermissions === true);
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
      const mode = permissionAnswer(
        result,
        this.#options.allowDangerouslySkipPermissions === true,
      ).mode;
      response = { decision: "approve", ...(mode === null ? {} : { mode }) };
    }
    await this.#answer(controller, () =>
      this.#request("plan.respond", {
        sessionId: ask.sessionId,
        requestId: ask.requestId,
        response,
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

const ZERO_USAGE: MessageUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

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
]);

/**
 * Agent SDK options dawg does not support yet whose absence could let through what they were
 * meant to stop, or change where things run or what is kept: refused rather than ignored. Other
 * options dawg does not know are reported on `stderr`.
 */
const REFUSED_OPTIONS = new Set([
  "tools",
  "sandbox",
  "permissionPromptToolName",
  "spawnClaudeCodeProcess",
  "executable",
  "pathToClaudeCodeExecutable",
  // Settings of the caller's own (rules, a deny list, managed policy), not read yet.
  "settings",
  "managedSettings",
  // Flags for a Claude Code executable dawg does not run.
  "extraArgs",
  // false: dawg saves every session.
  "persistSession",
  // Limits on the skills and tools a session gets, and how tools are named or asked about.
  "skills",
  "toolAliases",
  "permissionPrompts",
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
    if (prompt.trim() === "") fail("the prompt is empty.");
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
  const format = options.outputFormat;
  if (
    format !== undefined &&
    !(isPlainObject(format) && format.type === "json_schema" && isPlainObject(format.schema))
  ) {
    fail('outputFormat is { type: "json_schema", schema: <a JSON Schema object> }.');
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
      fail(
        `dawg does not support the option ${key} yet, and running without it could do what it was meant to prevent. Leave it out (see README.md).`,
      );
    }
    notes.push(`dawg does not support the option ${key}; it has no effect.`);
  }
  return notes;
}

/** What the engine process is told on its side channel. */
function engineSettings(options: Options, cwd: string): EngineSettings {
  const settings: EngineSettings = {
    allowedTools: options.allowedTools ?? [],
    disallowedTools: options.disallowedTools ?? [],
  };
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
  if (options.model !== undefined) settings.model = options.model;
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
  if (options.forkSession === true && (options.resume !== undefined || options.continue === true)) {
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
