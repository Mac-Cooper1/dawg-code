/**
 * One dawg session as an ACP session: its events become `session/update` notifications, its
 * permission requests and plans become `session/request_permission`, its questions and MCP
 * servers' requests for input become `elicitation/create` (when the editor shows forms), and a
 * prompt turn runs until the turn it started ends.
 *
 * - Only a turn the editor is waiting on (a `session/prompt` in flight, not cancelled) may ask
 *   the editor anything. A turn dawg started by itself (a background agent finishing) is shown
 *   as it runs, but its requests are refused, as under `dawg -p`: nobody is there to answer.
 *   The engine is let put questions and forms to this client only while the editor's prompt
 *   starts or runs a turn, so a turn dawg starts by itself otherwise gets the engine's own
 *   "nobody can answer".
 * - Nothing is allowed unless the editor picked an allowing option of that very request: an
 *   answer that is cancelled, malformed, an error, or arrives after the prompt was cancelled is
 *   a refusal. The same holds for forms: only an accepted answer that fits the form is sent on;
 *   anything else is a decline.
 * - `session/load` replays the stored events through the same translation, before the answer;
 *   live events that arrive meanwhile wait until the replay is done.
 * - The model, effort and mode are config options; a change made inside dawg (a slash command,
 *   ExitPlanMode, settings turning auto mode off) is sent as `config_option_update`.
 * - Round 8: the task list goes as `plan_update` to an editor that takes it (else as `plan`),
 *   compactions as `compaction_update` (else as a line of dawg's own), and a command Bash runs
 *   in the editor's terminal shows that terminal in its call.
 */
import type {
  AgentContext,
  ContentBlock,
  CreateElicitationRequest,
  PromptResponse,
  SessionConfigOption,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { BUILTIN_COMMANDS, parseSlashCommand } from "@dawg/engine";
import {
  type Client,
  type CommandInfo,
  type ElicitationAction,
  type ElicitationContent,
  type EngineEvent,
  ErrorCodes,
  type EventPayload,
  type ModelInfo,
  onlyThePersonCard,
  type PermissionMode,
  type PermissionResponse,
  type PlanResponse,
  personOnlyRefusal,
  type QuestionResponse,
  RpcError,
  type SessionSnapshot,
  type SessionStatus,
} from "@dawg/protocol";
import { z } from "zod";
import type { ModelChoice } from "../models.ts";
import {
  type ElicitationAnswer,
  ElicitationAnswerSchema,
  pageDone,
  pageDoneForm,
  questionAnswers,
  questionForm,
  serverAnswer,
  serverForm,
  serverUrl,
} from "./forms.ts";
import {
  AcpInputError,
  availableCommands,
  bounded,
  type Choice,
  COMMANDS_NOT_IN_ACP,
  chunks,
  configOptions,
  EFFORT_DEFAULT,
  label,
  MODE_NAMES,
  modelChoices,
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
const NOBODY_TO_ANSWER =
  "Nobody in the editor is waiting on this turn (dawg started it by itself), so nobody can answer.";
const NO_FORMS = "The editor cannot show questions, so nobody can answer.";
const TOO_LONG_TO_ASK = "The questions are too long to show in the editor, so nobody can answer.";

/** The id of the task list's plan, for an editor that takes plans by id. */
const TASKS_PLAN_ID = "tasks";

/** The `session.updated` fields the config options show. */
const CONFIG_FIELDS: ReadonlySet<string> = new Set(["mode", "model", "effort"]);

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
  /** The editor takes `plan_update` and `plan_removed` (`clientCapabilities.plan`). */
  plans: boolean;
  /** The editor takes `compaction_update` (`session.compaction`). */
  compaction: boolean;
  /** Images were offered at initialization. */
  images: boolean;
  /** The `elicitation/create` modes the editor advertised (`clientCapabilities.elicitation`). */
  elicitation: { form: boolean; url: boolean };
  /**
   * Whether the engine may put questions and MCP servers' requests for input to this client from
   * now on, for one session. Off, it answers them itself as nobody can, as under `dawg -p`.
   */
  answering: (sessionId: string, on: { questions: boolean; elicitation: boolean }) => void;
  /** The models this dawg can use, for the model option. */
  models: () => Promise<ModelChoice[]>;
  /** For tests: how long an editor without forms waits on a page's server (default 10 min). */
  pageWaitMs?: number;
  verbose: (line: string) => void;
}

/** An engine request put to the editor as forms, until it is resolved. */
interface FormAsk {
  /** Cancels the editor's request (`$/cancel_request`) while it is still waiting. */
  stop: AbortController;
  waiting: boolean;
  /** The prompt it was asked during. */
  run: PromptRun;
  /** A subagent's: answered after the prompt's turn ended too, while the engine still waits. */
  outlivesRun: boolean;
  /** A page the editor opened: the `elicitationId` to complete once the engine accepts. */
  completes: string | null;
  /** Without forms, the limit on the wait for the server to say the page is done. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Declines a page still waited on, when the editor cancels. */
  giveUp: (() => void) | null;
  /** How the engine's request was resolved, once it was. */
  resolved: "accept" | "other" | null;
}

/** How long, without forms, the server is waited on to say a page is done (-32042). */
const PAGE_WAIT_MS = 10 * 60_000;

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
  /** The model the session uses now, what it can do, and the effort (null: its default). */
  #model: string;
  #modelInfo: ModelInfo | null;
  #effort: string | null;
  /** The models the model option lists, as last asked. */
  #models: ModelChoice[] = [];
  /** Set while `session/set_config_option` changes something: its answer carries the state. */
  #settingConfig = 0;
  /** dawg changed a config value itself while a `session/set_config_option` was on its way. */
  #configChanged = false;
  /** Forms put to the editor, by the engine's request id. */
  readonly #forms = new Map<string, FormAsk>();
  /** Set once `session/close` or `session/delete` began: no prompt starts any more. */
  #closing = false;
  #run: PromptRun | null = null;
  /** Turns that ended lately, by id, for a prompt whose events came before its answer. */
  readonly #finished = new Map<string, EventPayload<"turn.finished">>();
  /** Calls started and not yet finished: their input, for the finished call's locations. */
  readonly #calls = new Map<string, Record<string, unknown>>();
  /** Calls already shown as running. */
  readonly #running = new Set<string>();
  /** Calls whose command runs in an editor's terminal (round 8): the terminal's id. */
  readonly #terminals = new Map<string, string>();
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
    this.#modelInfo = snapshot.modelInfo;
    this.#model = snapshot.modelInfo?.id ?? snapshot.session.model ?? "";
    this.#effort = snapshot.session.effort;
  }

  /** Holds live events back until `replay` is done (`session/load`). */
  holdLiveEvents(): void {
    this.#gate = { upTo: Number.POSITIVE_INFINITY, queue: [] };
  }

  modeState() {
    return modeState(this.mode, this.allowedModes);
  }

  /** The session's config options: model, effort (when the model has levels) and mode. */
  configOptions(): SessionConfigOption[] {
    return configOptions(this.#configState());
  }

  /** The models the model option lists from now on. */
  setModelChoices(models: ModelChoice[]): void {
    this.#models = models;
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
        if (payload.modelInfo !== null) this.#modelInfo = payload.modelInfo;
        this.#model = payload.modelInfo?.id ?? payload.model ?? this.#model;
        this.#effort = payload.effort;
        if (payload.changed.includes("mode")) {
          this.#send({ sessionUpdate: "current_mode_update", currentModeId: payload.mode });
        }
        if (payload.changed.includes("title")) {
          this.#send({ sessionUpdate: "session_info_update", title: payload.title });
        }
        // Changed another way than by the editor's own `session/set_config_option`, whose
        // answer carries the whole state; while one is on its way, held back until it ends.
        if (payload.changed.some((field) => CONFIG_FIELDS.has(field))) {
          if (this.#settingConfig === 0) this.#sendConfig();
          else this.#configChanged = true;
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
      case "tool.started": {
        const { toolCallId } = event.payload;
        this.#calls.set(toolCallId, event.payload.input);
        this.#send({ sessionUpdate: "tool_call", ...toolCallStarted(event.payload, this.cwd) });
        // Its terminal was made before the call was shown (events held back by a load).
        const terminalId = this.#terminals.get(toolCallId);
        if (terminalId !== undefined) this.#showTerminal(toolCallId, terminalId);
        break;
      }
      case "tool.progress":
        this.#markRunning(event.payload.toolCallId);
        break;
      case "tool.finished": {
        const { toolCallId } = event.payload;
        const input = this.#calls.get(toolCallId) ?? null;
        const terminalId = this.#terminals.get(toolCallId) ?? null;
        this.#calls.delete(toolCallId);
        this.#running.delete(toolCallId);
        this.#terminals.delete(toolCallId);
        this.#send({
          sessionUpdate: "tool_call_update",
          ...toolCallFinished(event.payload, input, this.cwd, terminalId),
        });
        break;
      }
      case "tasks.updated":
        this.#plan(event.payload.tasks);
        break;
      case "compaction.started":
        if (!replaying) this.#compactionStarted(event.payload);
        break;
      case "compaction.finished":
        if (!replaying) this.#compactionFinished(event.payload);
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
      case "question.asked":
        if (!replaying) void this.#askQuestion(event.payload);
        break;
      case "elicitation.requested":
        if (!replaying) void this.#askServer(event.payload);
        break;
      case "request.resolved":
        if (!replaying) this.#resolved(event.payload);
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

  /**
   * The task list (TodoWrite), whole. An editor that takes `plan_update` gets it as the plan
   * "tasks", removed once the list is empty; any other gets the one `plan` ACP has always had.
   */
  #plan(tasks: EventPayload<"tasks.updated">["tasks"]): void {
    const entries = planEntries(tasks);
    if (!this.#deps.plans) {
      this.#send({ sessionUpdate: "plan", entries });
    } else if (entries.length === 0) {
      this.#send({ sessionUpdate: "plan_removed", planId: TASKS_PLAN_ID });
    } else {
      this.#send({
        sessionUpdate: "plan_update",
        plan: { type: "items", planId: TASKS_PLAN_ID, entries },
      });
    }
  }

  /**
   * A compaction began (automatic, or `/compact`). An editor that takes `compaction_update` is
   * told so under the compaction's id; any other gets a line of dawg's own, as its own message.
   * Only live: a replay shows the conversation as it was said.
   */
  #compactionStarted(payload: EventPayload<"compaction.started">): void {
    if (this.#deps.compaction) {
      this.#send({
        sessionUpdate: "compaction_update",
        compactionId: payload.compactionId,
        status: "in_progress",
      });
      return;
    }
    const why = payload.trigger === "auto" ? " (the context is nearly full)" : "";
    this.#line(
      `compaction-${payload.compactionId}-started`,
      `Compacting the conversation${why}...`,
    );
  }

  /** A compaction ended: how, its summary when it completed, the error when it failed. */
  #compactionFinished(payload: EventPayload<"compaction.finished">): void {
    const error = payload.error === null ? null : label(payload.error.message, 1_000);
    if (this.#deps.compaction) {
      this.#send({
        sessionUpdate: "compaction_update",
        compactionId: payload.compactionId,
        status:
          payload.outcome === "interrupted"
            ? "cancelled"
            : payload.outcome === "completed"
              ? "completed"
              : "failed",
        ...(payload.outcome === "completed" && payload.summary !== null && payload.summary !== ""
          ? { summary: [{ type: "text" as const, text: bounded(payload.summary) }] }
          : {}),
        ...(payload.outcome === "failed" && error !== null ? { error } : {}),
      });
      return;
    }
    const tokens = (n: number) => `${n.toLocaleString("en-US")} tokens`;
    const text =
      payload.outcome === "completed"
        ? `Compacted the conversation${payload.contextAfter === null ? "" : `: its context went from ${tokens(payload.contextBefore)} to ${tokens(payload.contextAfter)}`}.`
        : payload.outcome === "interrupted"
          ? "The compaction was stopped; the conversation is as it was."
          : `The compaction failed${error === null ? "" : `: ${error}`}. The conversation is as it was.`;
    this.#line(`compaction-${payload.compactionId}-finished`, text);
  }

  /** A line of dawg's own as a message of its own, so the editor does not join it to another. */
  #line(messageId: string, text: string): void {
    this.#send({
      sessionUpdate: "agent_message_chunk",
      messageId,
      content: { type: "text", text },
    });
  }

  /**
   * Bash runs this call's command in the editor's terminal `terminalId` (round 8): the call
   * shows that terminal, which shows the output live, until it ends and after.
   */
  showTerminal(toolCallId: string, terminalId: string): void {
    this.#terminals.set(toolCallId, terminalId);
    if (this.#calls.has(toolCallId)) this.#showTerminal(toolCallId, terminalId);
  }

  #showTerminal(toolCallId: string, terminalId: string): void {
    this.#running.add(toolCallId);
    this.#send({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
      content: [{ type: "terminal", terminalId }],
    });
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
    // Phase 6: a card only the person answers (a Workflow's step to a dawg) is never put to the
    // editor, whose answer may be a setting of its own, and no other window reaches this engine.
    // Refused at once, its turn at work or ended, saying where they can answer it.
    if (onlyThePersonCard(request)) {
      const message = personOnlyRefusal(request);
      this.#say(`${request.title} It was refused without asking: ${message}`);
      await respond({ behavior: "deny", message, unasked: true });
      return;
    }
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

  /** A tool call the editor was shown and that is still running, else null. */
  #knownCall(toolCallId: string | null): string | null {
    return toolCallId !== null && this.#calls.has(toolCallId) ? toolCallId : null;
  }

  /** Keeps track of the engine's request `requestId` while the editor is asked about it. */
  #track(requestId: string, run: PromptRun, outlivesRun: boolean): FormAsk {
    const ask: FormAsk = {
      stop: new AbortController(),
      waiting: false,
      run,
      outlivesRun,
      completes: null,
      timer: null,
      giveUp: null,
      resolved: null,
    };
    this.#forms.set(requestId, ask);
    return ask;
  }

  /** Stops tracking `ask`, unless something else took its place. */
  #untrack(requestId: string, ask: FormAsk): void {
    if (ask.timer !== null) clearTimeout(ask.timer);
    ask.timer = null;
    if (this.#forms.get(requestId) === ask) this.#forms.delete(requestId);
  }

  /**
   * Puts a form to the editor. The editor's answer, or null for anything that is not a clear
   * answer: an error, a malformed answer, or one that comes after the prompt was cancelled, the
   * session closed, or the engine's request was resolved (the editor's request is then
   * cancelled). The prompt's own requests also end with its turn; a subagent's outlive it, and
   * are answered while the engine still waits.
   */
  async #form(ask: FormAsk, params: CreateElicitationRequest): Promise<ElicitationAnswer | null> {
    ask.stop = new AbortController();
    ask.waiting = true;
    let raw: unknown;
    try {
      raw = await this.#deps.acp.request("elicitation/create", params, {
        cancellationSignal: ask.stop.signal,
        stopWaitingOnCancel: true,
      });
    } catch (error) {
      this.#deps.verbose(
        `The editor did not answer a request for input: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    } finally {
      ask.waiting = false;
    }
    if (ask.stop.signal.aborted || ask.resolved !== null || ask.run.cancelled || this.#closed) {
      return null;
    }
    if (this.#run !== ask.run && !ask.outlivesRun) return null;
    const parsed = ElicitationAnswerSchema.safeParse(raw);
    if (!parsed.success) {
      this.#deps.verbose("The editor's answer to a request for input was malformed: declined.");
      return null;
    }
    return parsed.data;
  }

  /** AskUserQuestion: the questions as a form; anything but an accepted, fitting answer dismisses. */
  async #askQuestion(payload: EventPayload<"question.asked">): Promise<void> {
    const respond = (response: QuestionResponse) =>
      this.#deps.client
        .request("question.respond", {
          sessionId: this.id,
          requestId: payload.requestId,
          response,
        })
        .then(
          () => true,
          () => false,
        );
    const dismiss = (message?: string) =>
      respond(message === undefined ? { outcome: "dismissed" } : { outcome: "dismissed", message });
    const run = await this.#runFor(payload.turnId, false);
    if (run === null) {
      await dismiss(NOBODY_TO_ANSWER);
      return;
    }
    if (!this.#deps.elicitation.form) {
      await dismiss(NO_FORMS);
      return;
    }
    const params = questionForm(this.id, payload, this.#knownCall(payload.toolCallId));
    if (params === null) {
      await dismiss(TOO_LONG_TO_ASK);
      return;
    }
    const ask = this.#track(payload.requestId, run, false);
    try {
      const answer = await this.#form(ask, params);
      if (answer === null || answer.action !== "accept") {
        await dismiss();
        return;
      }
      const answers = questionAnswers(payload.questions, answer.content);
      if (answers === null) {
        this.#deps.verbose("The editor's answers did not fit the questions: dismissed.");
        await dismiss();
        return;
      }
      if (!(await respond({ outcome: "answered", answers }))) await dismiss();
    } finally {
      this.#untrack(payload.requestId, ask);
    }
  }

  /**
   * An MCP server's request for input: a form, or a page to open (URL mode), each only when the
   * editor advertised that mode; anything but an accepted answer that fits the form declines.
   */
  async #askServer(payload: EventPayload<"elicitation.requested">): Promise<void> {
    const { requestId } = payload;
    const respond = (action: ElicitationAction, content?: ElicitationContent) =>
      this.#deps.client
        .request("elicitation.respond", {
          sessionId: this.id,
          requestId,
          action,
          ...(content === undefined ? {} : { content }),
        })
        .then(
          () => true,
          () => false,
        );
    const subagent = payload.agent !== undefined;
    const run = await this.#runFor(payload.turnId, subagent);
    if (run === null) {
      await respond("decline");
      return;
    }
    // A subagent's call is not one the editor was shown.
    const toolCallId = subagent ? null : this.#knownCall(payload.toolCallId);
    // A subagent's request belongs to the subagent, which may go on after the prompt's turn.
    const ask = this.#track(requestId, run, subagent);
    let waitsForEngine = false;
    try {
      if (payload.mode === "url") {
        // Never a form instead: a page is for what must not pass through dawg or the editor.
        const params = this.#deps.elicitation.url ? serverUrl(this.id, payload, toolCallId) : null;
        if (params === null) {
          await respond("decline");
          return;
        }
        const answer = await this.#form(ask, params);
        if (ask.resolved !== null) {
          // The server said the page was done just as the editor answered (the form was not
          // taken back): the engine answered by itself.
          if (
            ask.resolved === "accept" &&
            payload.completion === true &&
            !ask.stop.signal.aborted
          ) {
            this.#complete(requestId);
          }
          return;
        }
        if (answer === null || answer.action !== "accept") {
          await respond("decline");
          return;
        }
        if (payload.completion === true) {
          waitsForEngine = await this.#waitForPage(ask, payload, toolCallId, respond);
          return;
        }
        // An ordinary page: opening it is the answer.
        if (!(await respond("accept"))) await respond("decline");
        return;
      }
      const params = this.#deps.elicitation.form ? serverForm(this.id, payload, toolCallId) : null;
      if (params === null) {
        await respond("decline");
        return;
      }
      const answer = await this.#form(ask, params);
      if (answer === null || answer.action !== "accept") {
        await respond("decline");
        return;
      }
      const content = serverAnswer(payload.fields, answer.content);
      if (content === null) {
        this.#deps.verbose("The editor's answer did not fit the server's form: declined.");
        await respond("decline");
        return;
      }
      if (!(await respond("accept", content))) await respond("decline");
    } finally {
      if (!waitsForEngine) this.#untrack(requestId, ask);
    }
  }

  /**
   * A page the editor opened for a call the server refused until it is done (-32042): the
   * server may say when it is done (the engine then answers by itself, and the editor is told
   * with `elicitation/complete`), but need not, and cannot when it named no page
   * (`serverCompletes: false`). So the person is asked, with a one-field form, as the app's card
   * asks; for a page with no name only cancel or close takes that form back. An editor without
   * forms gets the server's word or, after `pageWaitMs`, an accept, so the engine calls again
   * once; for a page with no name, the accept at once. True while the engine's request is still
   * to be resolved, with `ask` kept until it is.
   */
  async #waitForPage(
    ask: FormAsk,
    payload: EventPayload<"elicitation.requested">,
    toolCallId: string | null,
    respond: (action: ElicitationAction) => Promise<boolean>,
  ): Promise<boolean> {
    const params = this.#deps.elicitation.form ? pageDoneForm(this.id, payload, toolCallId) : null;
    if (params === null && payload.serverCompletes === false) {
      // No form, and nothing to wait for: opening the page is the answer.
      if (!(await respond("accept"))) await respond("decline");
      return false;
    }
    ask.completes = payload.requestId;
    if (params !== null) {
      const answer = await this.#form(ask, params);
      // The engine's request ended first (for a page the server named, its word that the page
      // is done): the form was taken back.
      if (ask.resolved !== null) return false;
      if (answer?.action === "accept" && pageDone(answer.content)) {
        if (await respond("accept")) return true;
      } else if (answer !== null) {
        this.#deps.verbose("The person did not say they were done on the page: declined.");
      }
      await respond("decline");
      return false;
    }
    ask.giveUp = () => void respond("decline");
    ask.timer = setTimeout(() => {
      ask.timer = null;
      ask.giveUp = null;
      this.#deps.verbose("No word from the server that the page is done: dawg calls again.");
      void respond("accept");
    }, this.#deps.pageWaitMs ?? PAGE_WAIT_MS);
    return true;
  }

  /** Tells the editor a page it opened is done with (`elicitation/complete`). */
  #complete(elicitationId: string): void {
    void this.#deps.acp.notify("elicitation/complete", { elicitationId }).catch(() => {});
  }

  /** The engine's request is no longer pending: a form still open in the editor is taken down. */
  #resolved(payload: EventPayload<"request.resolved">): void {
    const ask = this.#forms.get(payload.requestId);
    if (ask === undefined) return;
    this.#forms.delete(payload.requestId);
    const accepted =
      payload.kind === "elicitation" &&
      payload.outcome === "answered" &&
      payload.response?.action === "accept";
    ask.resolved = accepted ? "accept" : "other";
    if (ask.timer !== null) clearTimeout(ask.timer);
    ask.timer = null;
    ask.giveUp = null;
    if (ask.waiting) ask.stop.abort();
    if (ask.completes !== null && accepted) this.#complete(ask.completes);
  }

  /**
   * Takes back every form still open in the editor, and gives up every page still waited on:
   * the session's own and its subagents', whose requests outlive the prompt's turn.
   */
  #withdraw(): void {
    for (const ask of this.#forms.values()) {
      if (ask.waiting) ask.stop.abort();
      if (ask.timer !== null) clearTimeout(ask.timer);
      ask.timer = null;
      const giveUp = ask.giveUp;
      ask.giveUp = null;
      giveUp?.();
    }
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
    if (this.#closing) {
      throw new RequestError(-32002, `Session ${this.id} is closing.`, { sessionId: this.id });
    }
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
      // Images go only to a model that reads them: the model the session uses now, which may
      // not be the one images were offered for at initialization.
      if (input.content.some((part) => part.type === "image") && !this.#readsImages()) {
        this.#say(
          `This session's model, ${this.#model}, cannot read images, so the prompt was not sent. Switch to a model that reads images, or send it without them.`,
        );
        return { stopReason: "refusal" };
      }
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
      if (this.#run === run) {
        this.#run = null;
        this.#answering(false);
      }
    }
  }

  /** Whether the session's model reads images; the default model's answer until it is known. */
  #readsImages(): boolean {
    return this.#modelInfo?.vision ?? this.#deps.images;
  }

  /**
   * Lets the engine ask this client questions and forms (on), or has it answer them as nobody
   * can (off). Only for an editor that shows forms: otherwise it stays off, as it always was.
   */
  #answering(on: boolean): void {
    const { form, url } = this.#deps.elicitation;
    if (!form && !url) return;
    this.#deps.answering(this.id, { questions: on && form, elicitation: on });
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
        // On while the prompt's turn starts and runs, so it may ask; a turn dawg starts by
        // itself meanwhile is still refused below (`#runFor`).
        this.#answering(true);
        // Known before `starting` settles, so a request that came first finds its turn.
        run.turnId = await start();
        return run.turnId;
      } catch (error) {
        // Off while the prompt waits for a turn dawg started by itself to end.
        this.#answering(false);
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
    // A subagent's form is taken back too: the engine would wait on it after the turn.
    this.#withdraw();
    this.#interrupt();
    this.#wake();
  }

  /**
   * `session/set_config_option`: through the engine, as the app's pickers do; a value the option
   * does not list, or the engine's refusal, is an error. The whole state after it comes back.
   */
  async setConfigOption(configId: string, value: unknown): Promise<SessionConfigOption[]> {
    const option = this.configOptions().find((o) => o.id === configId);
    if (option === undefined) {
      throw new RequestError(
        -32602,
        `There is no config option "${configId}". The options are ${this.configOptions()
          .map((o) => o.id)
          .join(", ")}.`,
      );
    }
    if (typeof value !== "string") {
      throw new RequestError(-32602, `"${configId}" takes one of the values it lists.`);
    }
    this.#settingConfig++;
    let failed = true;
    try {
      switch (configId) {
        case "mode": {
          if (!modeState(this.mode, this.allowedModes).availableModes.some((m) => m.id === value)) {
            throw new RequestError(
              -32602,
              `There is no mode "${value}". The modes are ${this.allowedModes.join(", ")}.`,
            );
          }
          await this.setMode(value);
          break;
        }
        case "model": {
          // Asked afresh: a model the endpoint serves now, as the app's picker offers it.
          this.#models = await this.#deps.models();
          if (!modelChoices(this.#models, this.#model).some((m) => m.id === value)) {
            throw new RequestError(-32602, `There is no model "${value}" to switch to.`);
          }
          const result = await this.#deps.client
            .request("session.setModel", { sessionId: this.id, model: value })
            .catch((error: unknown) => {
              throw acpError(error);
            });
          if (result.modelInfo !== null) this.#modelInfo = result.modelInfo;
          this.#model = result.modelInfo?.id ?? result.model;
          this.#effort = result.effort;
          break;
        }
        case "effort": {
          const levels = this.#modelInfo?.effortLevels ?? [];
          if (value !== EFFORT_DEFAULT && !levels.includes(value)) {
            throw new RequestError(
              -32602,
              `There is no effort "${value}". The levels are ${[EFFORT_DEFAULT, ...levels].join(", ")}.`,
            );
          }
          const result = await this.#deps.client
            .request("session.setEffort", {
              sessionId: this.id,
              effort: value === EFFORT_DEFAULT ? null : value,
            })
            .catch((error: unknown) => {
              throw acpError(error);
            });
          this.#effort = result.effort;
          break;
        }
      }
      failed = false;
    } finally {
      this.#settingConfig--;
      // A failed change has no answer that carries the state: what dawg changed meanwhile (an
      // approved plan, auto mode turning off) goes as an update.
      if (failed && this.#configChanged) this.#sendConfig();
      this.#configChanged = false;
    }
    return this.configOptions();
  }

  #sendConfig(): void {
    this.#send({ sessionUpdate: "config_option_update", configOptions: this.configOptions() });
  }

  #configState() {
    return {
      mode: this.mode,
      allowedModes: this.allowedModes,
      model: this.#model,
      effort: this.#effort,
      effortLevels: this.#modelInfo?.effortLevels ?? [],
      models: this.#models,
    };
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

  /**
   * `session/close` (or `session/delete`) began: the running prompt is cancelled, as
   * `session/cancel` does, and no other starts.
   */
  beginClose(): void {
    this.#closing = true;
    this.cancel();
  }

  /** The connection ended, or the session was closed on it: anything still waiting gives up. */
  close(): void {
    this.#closed = true;
    this.#closing = true;
    for (const ask of this.#forms.values()) {
      if (ask.waiting) ask.stop.abort();
      if (ask.timer !== null) clearTimeout(ask.timer);
      ask.timer = null;
      ask.giveUp = null;
    }
    this.#forms.clear();
    this.#wake();
  }
}
