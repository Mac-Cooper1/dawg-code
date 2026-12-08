/**
 * One dawg session as an ACP session: its events become `session/update` notifications, its
 * permission requests and plans become `session/request_permission`, and a prompt turn runs
 * until the turn it started ends.
 *
 * - Only a turn the editor is waiting on (a `session/prompt` in flight, not cancelled) may ask
 *   the editor anything. A turn dawg started by itself (a background agent finishing) is shown
 *   as it runs, but its requests are refused, as under `dawg -p`: nobody is there to answer.
 * - Nothing is allowed unless the editor picked an allowing option of that very request: an
 *   answer that is cancelled, malformed, an error, or arrives after the prompt was cancelled is
 *   a refusal.
 * - `session/load` replays the stored events through the same translation, before the answer;
 *   live events that arrive meanwhile wait until the replay is done.
 */
import type {
  AgentContext,
  ContentBlock,
  PromptResponse,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { RequestError } from "@agentclientprotocol/sdk";
import { BUILTIN_COMMANDS, parseSlashCommand } from "@dawg/engine";
import {
  type Client,
  type CommandInfo,
  type EngineEvent,
  ErrorCodes,
  type EventPayload,
  type PermissionMode,
  type PermissionResponse,
  type PlanResponse,
  RpcError,
  type SessionSnapshot,
  type SessionStatus,
} from "@dawg/protocol";
import { z } from "zod";
import {
  AcpInputError,
  availableCommands,
  type Choice,
  COMMANDS_NOT_IN_ACP,
  chunks,
  MODE_NAMES,
  modeState,
  permissionAsk,
  planAsk,
  planEntries,
  promptBlocks,
  promptFromBlocks,
  stopReasonFor,
  toolCallFinished,
  toolCallStarted,
} from "./translate.ts";

/** What the editor answers to `session/request_permission`, checked before it is believed. */
const PermissionAnswerSchema = z.object({
  outcome: z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal("selected"), optionId: z.string() }),
    z.object({ outcome: z.literal("cancelled") }),
  ]),
});

const NOBODY_WAITING =
  "Nobody in the editor is waiting on this turn (dawg started it by itself), so it was not allowed.";
const NOT_ANSWERED = "The person did not allow it in the editor.";

/** The built-in commands' other names (`/new`, `/continue`...), each to its command's name. */
const ALIASES: ReadonlyMap<string, string> = new Map(
  BUILTIN_COMMANDS.flatMap((command) =>
    (command.aliases ?? []).map((alias) => [alias.toLowerCase(), command.name.toLowerCase()]),
  ),
);

/** Something the person is told once, before anything else: a notice, or the agent's text. */
interface Notice {
  title: string;
  text: string;
}

/** dawg's protocol errors as the editor's: the engine's message, under ACP's codes. */
export function acpError(error: unknown): Error {
  if (error instanceof RequestError) return error;
  if (error instanceof AcpInputError) return new RequestError(-32602, error.message);
  if (error instanceof RpcError) {
    switch (error.code) {
      case ErrorCodes.InvalidParams:
      case ErrorCodes.InvalidState:
        return new RequestError(-32602, error.message);
      case ErrorCodes.SessionNotFound:
        return new RequestError(-32002, error.message);
      case ErrorCodes.SessionBusy:
        return new RequestError(-32600, error.message);
      default:
        return new RequestError(-32603, error.message);
    }
  }
  return new RequestError(-32603, error instanceof Error ? error.message : String(error));
}

export interface SessionDeps {
  /** dawg's protocol client (the in-process engine). */
  client: Client;
  /** The editor. */
  acp: AgentContext;
  /** The editor shows `notice` updates (`session.notices`). */
  notices: boolean;
  /** Images were offered at initialization. */
  images: boolean;
  verbose: (line: string) => void;
}

interface PromptRun {
  /** The turn the prompt started, once dawg has said which. */
  turnId: string | null;
  cancelled: boolean;
  /** Set while the request that starts the turn is on its way; settles once it is answered. */
  starting: Promise<void> | null;
}

export class AcpSession {
  readonly id: string;
  cwd: string;
  projectDir: string;
  mode: PermissionMode;
  /** The modes `session/set_mode` offers. */
  allowedModes: PermissionMode[];
  readonly #deps: SessionDeps;
  #commands: CommandInfo[];
  #status: SessionStatus;
  #run: PromptRun | null = null;
  /** Turns that ended lately, by id, for a prompt whose events came before its answer. */
  readonly #finished = new Map<string, EventPayload<"turn.finished">>();
  /** Calls started and not yet finished: their input, for the finished call's locations. */
  readonly #calls = new Map<string, Record<string, unknown>>();
  /** Calls already shown as running. */
  readonly #running = new Set<string>();
  /** Characters of each message's text and thinking already sent as chunks. */
  readonly #sentText = new Map<string, number>();
  readonly #sentThought = new Map<string, number>();
  /** Set while `session/load` replays: live events wait here. */
  #gate: { upTo: number; queue: EngineEvent[] } | null = null;
  #waiters: (() => void)[] = [];
  #notices: Notice[] = [];
  #closed = false;
  /** Set when a command moved the conversation to another dawg session. */
  #movedTo: string | null = null;

  constructor(deps: SessionDeps, snapshot: SessionSnapshot, allowedModes: PermissionMode[]) {
    this.#deps = deps;
    this.id = snapshot.session.id;
    this.cwd = snapshot.session.cwd;
    this.projectDir = snapshot.session.projectDir;
    this.mode = snapshot.session.mode;
    this.allowedModes = allowedModes;
    this.#commands = snapshot.commands;
    this.#status = snapshot.session.status;
  }

  /** Holds live events back until `replay` is done (`session/load`). */
  holdLiveEvents(): void {
    this.#gate = { upTo: Number.POSITIVE_INFINITY, queue: [] };
  }

  modeState() {
    return modeState(this.mode, this.allowedModes);
  }

  /** Sends the conversation so far, then the live events that came meanwhile. */
  async replay(upTo: number): Promise<void> {
    if (this.#gate !== null) this.#gate.upTo = upTo;
    let after = 0;
    try {
      while (after < upTo) {
        const page = await this.#deps.client.request("session.replay", {
          sessionId: this.id,
          afterSeq: after,
          limit: 500,
        });
        for (const event of page.events) {
          if (event.payload.seq > upTo) break;
          this.#process(event, true);
        }
        const last = page.events.at(-1)?.payload.seq ?? page.lastSeq;
        if (!page.hasMore || last <= after) break;
        after = last;
      }
    } finally {
      const gate = this.#gate;
      this.#gate = null;
      for (const event of gate?.queue ?? []) {
        if (event.payload.seq > upTo) this.#process(event, false);
      }
    }
  }

  /** Lets live events through without a replay (`session/resume`): those after `upTo`. */
  release(upTo: number): void {
    const gate = this.#gate;
    this.#gate = null;
    for (const event of gate?.queue ?? []) {
      if (event.payload.seq > upTo) this.#process(event, false);
    }
  }

  /** After the editor has the session: its commands, and the project-code notice. */
  announce(): void {
    this.#send({
      sessionUpdate: "available_commands_update",
      availableCommands: availableCommands(this.#commands),
    });
    if (this.#deps.notices) {
      for (const notice of this.#notices.splice(0)) {
        this.#send({
          sessionUpdate: "notice",
          severity: "warning",
          title: notice.title,
          description: notice.text,
        });
      }
    }
  }

  /**
   * Something the person is told once: as a notice when the editor shows them, else as the
   * agent's text before the next prompt's answer.
   */
  addNotice(title: string, text: string): void {
    this.#notices.push({ title, text });
  }

  /** Every event of this session from the engine. */
  handle(event: EngineEvent): void {
    if (this.#gate !== null) {
      this.#gate.queue.push(event);
      return;
    }
    this.#process(event, false);
  }

  #send(update: SessionUpdate): void {
    if (this.#closed) return;
    void this.#deps.acp.notify("session/update", { sessionId: this.id, update }).catch(() => {});
  }

  /** A message from dawg itself, as the agent's. */
  #say(text: string): void {
    for (const piece of chunks(text)) {
      this.#send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } });
    }
  }

  #wake(): void {
    for (const wake of this.#waiters.splice(0)) wake();
  }

  async #until(done: () => boolean): Promise<void> {
    while (!done() && !this.#closed) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  #process(event: EngineEvent, replaying: boolean): void {
    switch (event.event) {
      case "session.status":
        this.#status = event.payload.status;
        break;
      case "session.updated": {
        const { payload } = event;
        this.mode = payload.mode;
        if (replaying) break;
        if (payload.changed.includes("mode")) {
          this.#send({ sessionUpdate: "current_mode_update", currentModeId: payload.mode });
        }
        if (payload.changed.includes("title")) {
          this.#send({ sessionUpdate: "session_info_update", title: payload.title });
        }
        break;
      }
      case "turn.started":
        if (replaying) this.#replayPrompt(event.payload);
        break;
      case "message.delta":
        this.#chunk(
          "agent_message_chunk",
          this.#sentText,
          event.payload.messageId,
          event.payload.text,
        );
        break;
      case "reasoning.delta":
        this.#chunk(
          "agent_thought_chunk",
          this.#sentThought,
          event.payload.messageId,
          event.payload.text,
        );
        break;
      case "message.finished": {
        const { messageId, text, reasoning } = event.payload;
        this.#rest("agent_thought_chunk", this.#sentThought, messageId, reasoning ?? "");
        this.#rest("agent_message_chunk", this.#sentText, messageId, text);
        break;
      }
      case "tool.started":
        this.#calls.set(event.payload.toolCallId, event.payload.input);
        this.#send({ sessionUpdate: "tool_call", ...toolCallStarted(event.payload, this.cwd) });
        break;
      case "tool.progress":
        this.#markRunning(event.payload.toolCallId);
        break;
      case "tool.finished": {
        const { toolCallId } = event.payload;
        const input = this.#calls.get(toolCallId) ?? null;
        this.#calls.delete(toolCallId);
        this.#running.delete(toolCallId);
        this.#send({
          sessionUpdate: "tool_call_update",
          ...toolCallFinished(event.payload, input, this.cwd),
        });
        break;
      }
      case "tasks.updated":
        this.#send({ sessionUpdate: "plan", entries: planEntries(event.payload.tasks) });
        break;
      case "usage.updated":
        if (!replaying && event.payload.usage.contextWindow > 0) {
          this.#send({
            sessionUpdate: "usage_update",
            used: event.payload.usage.contextUsed,
            size: event.payload.usage.contextWindow,
          });
        }
        break;
      case "permission.requested":
        if (!replaying) void this.#askPermission(event.payload);
        break;
      case "plan.proposed":
        if (!replaying) void this.#askPlan(event.payload);
        break;
      case "turn.finished": {
        this.#finished.set(event.payload.turnId, event.payload);
        // Only the latest few are kept: a prompt looks for its own turn as soon as it starts.
        for (const id of this.#finished.keys()) {
          if (this.#finished.size <= 16) break;
          this.#finished.delete(id);
        }
        break;
      }
      case "hook.skipped":
        this.#deps.verbose(
          `Hooks in ${event.payload.sources.map((s) => s.path).join(", ")} were not run: they wait for approval.`,
        );
        break;
      case "error":
        this.#deps.verbose(`Error in session ${this.id}: ${event.payload.error.message}`);
        break;
      default:
        break;
    }
    this.#wake();
  }

  #replayPrompt(payload: EventPayload<"turn.started">): void {
    const origin = payload.origin;
    if (origin !== undefined) {
      // A turn dawg started by itself is never shown as something the person typed.
      const what =
        origin.kind === "schedule"
          ? `(A scheduled prompt ran, ${origin.humanSchedule}.)`
          : `(The monitor "${origin.description}" reported new output.)`;
      this.#say(what);
      return;
    }
    for (const block of promptBlocks(payload.prompt)) {
      this.#send({ sessionUpdate: "user_message_chunk", content: block });
    }
  }

  #chunk(
    kind: "agent_message_chunk" | "agent_thought_chunk",
    sent: Map<string, number>,
    messageId: string,
    text: string,
  ): void {
    if (text === "") return;
    sent.set(messageId, (sent.get(messageId) ?? 0) + text.length);
    for (const piece of chunks(text)) {
      this.#send({ sessionUpdate: kind, messageId, content: { type: "text", text: piece } });
    }
  }

  /** At a message's end: whatever of its whole text the chunks did not carry. */
  #rest(
    kind: "agent_message_chunk" | "agent_thought_chunk",
    sent: Map<string, number>,
    messageId: string,
    whole: string,
  ): void {
    const already = sent.get(messageId) ?? 0;
    sent.delete(messageId);
    if (whole.length > already) this.#chunk(kind, new Map(), messageId, whole.slice(already));
  }

  #markRunning(toolCallId: string): void {
    if (this.#running.has(toolCallId) || !this.#calls.has(toolCallId)) return;
    this.#running.add(toolCallId);
    this.#send({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
  }

  // -------------------------------------------------------------------------------------------
  // Asking the editor
  // -------------------------------------------------------------------------------------------

  /** The editor's pick among `choices`, or null for anything that is not a clear pick. */
  async #pick<R>(
    choices: Choice<R>[],
    toolCall: ToolCallUpdate,
    run: PromptRun,
  ): Promise<R | null> {
    let raw: unknown;
    try {
      raw = await this.#deps.acp.request("session/request_permission", {
        sessionId: this.id,
        toolCall,
        options: choices.map((choice) => choice.option),
      });
    } catch (error) {
      this.#deps.verbose(
        `The editor did not answer a permission request: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
    // Late: the prompt was cancelled, or has ended, while the editor asked.
    if (run.cancelled || this.#run !== run) return null;
    const parsed = PermissionAnswerSchema.safeParse(raw);
    if (!parsed.success) {
      this.#deps.verbose("The editor's answer to a permission request was malformed: refused.");
      return null;
    }
    const outcome = parsed.data.outcome;
    if (outcome.outcome !== "selected") return null;
    return choices.find((choice) => choice.option.optionId === outcome.optionId)?.response ?? null;
  }

  async #askPermission(payload: EventPayload<"permission.requested">): Promise<void> {
    const { request } = payload;
    const respond = (response: PermissionResponse) =>
      this.#deps.client
        .request("permission.respond", {
          sessionId: this.id,
          requestId: request.requestId,
          response,
        })
        // Already resolved (the turn ended or was interrupted): nothing waits on it now.
        .catch(() => {});
    const run = await this.#runFor(payload.turnId, request.agent !== undefined);
    if (run === null) {
      await respond({ behavior: "deny", message: NOBODY_WAITING });
      return;
    }
    // A subagent's call is in its own session, which the editor does not know: it is shown
    // here under an id of its own.
    const own = request.agent === undefined && this.#calls.has(request.toolCallId);
    const toolCallId = own
      ? request.toolCallId
      : `${request.agent?.agentId ?? "request"}/${request.toolCallId}`;
    const { toolCall, choices } = permissionAsk(request, this.cwd, toolCallId);
    if (!own) {
      this.#send({
        sessionUpdate: "tool_call",
        ...(toolCall as ToolCall),
        title: toolCall.title ?? request.title,
      });
    }
    const picked = await this.#pick(choices, toolCall, run);
    const response: PermissionResponse = picked ?? { behavior: "deny", message: NOT_ANSWERED };
    await respond(response);
    const allowed = response.behavior === "allow";
    if (!own) {
      this.#send({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: allowed ? "completed" : "failed",
      });
    } else if (allowed) {
      this.#markRunning(request.toolCallId);
    }
  }

  async #askPlan(payload: EventPayload<"plan.proposed">): Promise<void> {
    const respond = (response: PlanResponse) =>
      this.#deps.client
        .request("plan.respond", { sessionId: this.id, requestId: payload.requestId, response })
        .catch(() => {});
    const run = await this.#runFor(payload.turnId, false);
    if (run === null) {
      await respond({ decision: "reject", message: NOBODY_WAITING });
      return;
    }
    const { toolCall, choices } = planAsk(payload);
    await respond(
      (await this.#pick(choices, toolCall, run)) ?? { decision: "reject", message: NOT_ANSWERED },
    );
  }

  /**
   * The editor's prompt a request belongs to, or null when nobody in the editor waits on it.
   * The session's own requests belong to the turn the prompt started, and to no other: a turn
   * dawg started by itself while the prompt waited for it to end asks nobody. A subagent asks
   * in its own turns, so its requests are put to the editor while the prompt's turn runs.
   */
  async #runFor(turnId: string, subagent: boolean): Promise<PromptRun | null> {
    const run = this.#run;
    if (run === null) return null;
    // The prompt's turn may have started before dawg said which it is: wait for the answer.
    if (run.turnId === null && run.starting !== null) await run.starting;
    if (run.cancelled || this.#run !== run || run.turnId === null) return null;
    return subagent || run.turnId === turnId ? run : null;
  }

  // -------------------------------------------------------------------------------------------
  // Prompt turns
  // -------------------------------------------------------------------------------------------

  async prompt(blocks: readonly ContentBlock[]): Promise<PromptResponse> {
    if (this.#movedTo !== null) {
      throw new RequestError(
        -32602,
        `This conversation continues in dawg session ${this.#movedTo}; load that session.`,
      );
    }
    if (this.#run !== null) {
      throw new RequestError(-32600, "A prompt is already running in this session.");
    }
    let input: ReturnType<typeof promptFromBlocks>;
    try {
      input = promptFromBlocks(blocks, { images: this.#deps.images, cwd: this.cwd });
    } catch (error) {
      throw acpError(error);
    }
    const run: PromptRun = { turnId: null, cancelled: false, starting: null };
    this.#run = run;
    try {
      for (const notice of this.#notices.splice(0)) this.#say(notice.text);
      const only = input.content[0];
      const typed =
        input.content.length === 1 && input.mentions.length === 0 && only?.type === "text"
          ? parseSlashCommand(only.text)
          : null;
      // An alias (`/new`, `/continue`) is its command.
      const command =
        typed === null ? null : { ...typed, name: ALIASES.get(typed.name) ?? typed.name };
      const known =
        command !== null && this.#commands.some((c) => c.name.toLowerCase() === command.name);
      if (known && typed !== null && COMMANDS_NOT_IN_ACP.has(command.name)) {
        this.#say(
          `/${typed.name} opens another session, which an editor's session cannot follow. Start a new session, or load one, from the editor instead.`,
        );
        return { stopReason: "end_turn" };
      }
      let turnId: string | null;
      try {
        turnId = await this.#begin(run, async () => {
          if (known) {
            const result = await this.#deps.client.request("session.command", {
              sessionId: this.id,
              name: command.name,
              args: command.args,
            });
            if (result.output !== null && result.output !== "") this.#say(result.output);
            if (result.openedSession !== null) {
              this.#movedTo = result.openedSession.session.id;
              this.#say(
                `This conversation continues in dawg session ${this.#movedTo}; load that session in the editor to go on.`,
              );
            }
            return result.turnId;
          }
          const { turnId } = await this.#deps.client.request("session.prompt", {
            sessionId: this.id,
            prompt: input,
          });
          return turnId;
        });
      } catch (error) {
        // A UserPromptSubmit hook refused the prompt: dawg refuses to go on, and says why.
        if (
          error instanceof RpcError &&
          error.code === ErrorCodes.InvalidState &&
          /UserPromptSubmit hook blocked/.test(error.message)
        ) {
          this.#say(error.message);
          return { stopReason: "refusal" };
        }
        throw acpError(error);
      }
      if (turnId === null) {
        // A command that answered at once may still have work running (`/compact`).
        await this.#until(() => this.#status !== "working" || run.cancelled);
        return { stopReason: run.cancelled ? "cancelled" : "end_turn" };
      }
      if (run.cancelled) this.#interrupt();
      await this.#until(() => this.#finished.has(turnId));
      const finished = this.#finished.get(turnId);
      if (finished === undefined || run.cancelled) return { stopReason: "cancelled" };
      const stopReason = stopReasonFor(finished);
      if (stopReason !== null) return { stopReason };
      const error = finished.error;
      const detail = error?.detail ? ` (${error.detail.split("\n")[0]})` : "";
      throw new RequestError(-32603, `${error?.message ?? "The turn failed."}${detail}`);
    } finally {
      if (this.#run === run) this.#run = null;
    }
  }

  /**
   * Starts the turn. While another turn runs (one dawg started by itself), waits for it to end
   * and tries again, unless the prompt is cancelled meanwhile. Null when nothing was started.
   */
  async #begin(run: PromptRun, start: () => Promise<string | null>): Promise<string | null> {
    for (;;) {
      if (run.cancelled) return null;
      let started = () => {};
      run.starting = new Promise<void>((resolve) => {
        started = resolve;
      });
      try {
        // Known before `starting` settles, so a request that came first finds its turn.
        run.turnId = await start();
        return run.turnId;
      } catch (error) {
        if (!(error instanceof RpcError) || error.code !== ErrorCodes.SessionBusy) throw error;
      } finally {
        run.starting = null;
        started();
      }
      await this.#until(() => this.#status !== "working" || run.cancelled);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  #interrupt(): void {
    void this.#deps.client
      .request("session.interrupt", { sessionId: this.id })
      .catch((error: unknown) =>
        this.#deps.verbose(
          `Could not interrupt session ${this.id}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  /** `session/cancel`: stops the running turn; the prompt then answers `cancelled`. */
  cancel(): void {
    if (this.#run !== null) this.#run.cancelled = true;
    this.#interrupt();
    this.#wake();
  }

  async setMode(modeId: string): Promise<void> {
    const mode = (Object.keys(MODE_NAMES) as PermissionMode[]).find((m) => m === modeId);
    if (mode === undefined) {
      throw new RequestError(
        -32602,
        `There is no mode "${modeId}". The modes are ${this.allowedModes.join(", ")}.`,
      );
    }
    try {
      await this.#deps.client.request("session.setMode", { sessionId: this.id, mode });
    } catch (error) {
      throw acpError(error);
    }
  }

  /** The connection ended: anything still waiting gives up. */
  close(): void {
    this.#closed = true;
    this.#wake();
  }
}
