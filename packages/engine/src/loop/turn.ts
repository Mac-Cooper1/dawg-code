/**
 * The turn loop. See docs/specs/phase-2-engine-core.md, "The turn loop".
 *
 *   loop:
 *     make room           (trim or compact when the context passes the threshold)
 *     request             = prefix + tool schemas + history
 *     stream the reply    → message and reasoning deltas
 *     no tool calls       → the turn is over
 *     run the calls       → results appended in call order
 *     safe point          → notes (instructions, repeats, background commands, mode, date)
 *
 * The loop owns retry policy, because the model client never retries: an empty reply and a
 * request that fails in a way that may pass (a dropped stream, a lost connection) are each sent
 * again once; a context overflow compacts and sends again once. Notes are only ever appended
 * where they cannot separate a tool call from its result.
 *
 * Phase 6, milestone 10: a background session's reply stopped for a foreground request
 * ("preempted") is no failure and uses none of those up: the same request is sent again, as often
 * as it happens, and waits for its turn in the model client.
 */
import type { ErrorInfo } from "@dawg/protocol";
import type { AssistantMessage, Message } from "../contracts/messages.ts";
import {
  type ModelClient,
  ModelError,
  type ModelReply,
  type ModelRequest,
} from "../contracts/model.ts";
import type { PromptPrefix, SystemNote } from "../contracts/prompt.ts";
import type { MessageExtras } from "../session/writer.ts";
import { type PreparedCall, type PreparedReply, prepareToolCalls } from "../toolcall/index.ts";
import { errorInfo, errorInfoFrom } from "./errors.ts";
import { type ExecutedCall, type ExecutorHost, executeToolCalls } from "./executor.ts";
import { RepeatDetector } from "./repeat.ts";
import type { LoopLimits, LoopResult } from "./types.ts";

/** What room-making did. "failed" leaves history as it was. */
export type RoomResult = "ok" | "compacted" | "failed" | "interrupted";

/**
 * When room is checked: before a turn's first request, before a later request of the same turn,
 * or because the model said a request does not fit.
 */
export type RoomCheck = "turn_start" | "mid_turn" | "overflow";

export interface TurnHost extends ExecutorHost {
  readonly loopLimits: LoopLimits;
  /** The client and the per-request fields (sampling, effort, slot...) for the next request. */
  model(): {
    client: ModelClient;
    options: Omit<ModelRequest, "messages" | "tools" | "signal">;
  };
  prefix(): PromptPrefix;
  /** The model's view after the system message: session context, then history. */
  view(): readonly Message[];
  isCallIdTaken(id: string): boolean;
  appendMessage(message: Message, extras?: MessageExtras): Promise<void>;
  appendNote(note: SystemNote): Promise<void>;
  /** Appends the notes that wait for a safe point (mode, date, background commands...). */
  flushNotes(): Promise<void>;
  /** Called after a batch's results are all in history: instruction files for touched paths. */
  afterToolBatch(executed: readonly ExecutedCall[]): Promise<void>;
  /**
   * Accounts one finished request and emits `usage.updated`. `requestViewLength` is how many
   * messages of the view the request held, so later growth can be estimated on top of it.
   */
  recordUsage(reply: ModelReply, malformedCalls: number, requestViewLength: number): void;
  /**
   * Trims or compacts when needed, and records the prompt size the next request's reply limit is
   * cut to. Called before every request; `"overflow"` when the model said it does not fit.
   */
  makeRoom(turnId: string, signal: AbortSignal, check: RoomCheck): Promise<RoomResult>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /**
   * Stop hooks (Phase 4), when the model ends its turn: true when they kept it going (the host
   * has appended what they said). Absent: the turn ends.
   */
  onStop?(turn: { turnId: string; lastText: string | null; signal: AbortSignal }): Promise<boolean>;
  /**
   * Whether a hook asked to stop processing (`continue: false`), checked at each safe point: the
   * turn then ends there. Absent: never.
   */
  hookStopRequested?(): boolean;
  /**
   * Added (round 7 follow-up): set when the turn must end with a structured answer
   * (../structured-output). Absent: the turn ends when the model stops calling tools.
   */
  readonly structuredOutput?: StructuredTurn;
  /**
   * Added (round 8): told when a request goes out ("request"), when any part of the reply arrives
   * ("output"), a tool call's arguments included, which no event carries, and when the reply is
   * over however it ended ("ended"). A workflow's stall watchdog (../workflows/stall.ts) uses it
   * to tell a model still writing from a stalled one, and never times what comes between replies.
   */
  streamed?(kind: "request" | "output" | "ended"): void;
  /**
   * Phase 6, milestone 10: told when a reply was stopped for a foreground request, before it is
   * sent again: what the host keeps of it for clients that come later goes. Absent: nothing.
   */
  gaveWay?(turnId: string): void;
  /**
   * Added (round 8): send tool calls' input as the model writes it, on `message.delta`
   * (`toolInput`). Absent: not sent.
   */
  readonly toolInputDeltas?: boolean;
}

/**
 * A turn that must end with a structured answer, given through a tool. It decides; the loop
 * only ends the turn or asks again where it says.
 */
export interface StructuredTurn {
  /**
   * After a batch's results are in: `{ error: null }` when it held an accepted answer (the turn
   * ends as when the model stops), `{ error }` when the answers have run out, null to carry on.
   */
  afterBatch(executed: readonly ExecutedCall[]): { error: ErrorInfo | null } | null;
  /**
   * The model ended a reply without calling tools: a note asking for the answer, the error that
   * ends the turn when the answers have run out, or null when an answer came earlier in the turn.
   */
  missing(): { note: SystemNote } | { error: ErrorInfo } | null;
}

interface Partial_ {
  text: string;
  reasoning: string;
}

type Attempt =
  | { kind: "reply"; reply: ModelReply }
  | { kind: "interrupted"; partial: Partial_ }
  | { kind: "error"; error: unknown; partial: Partial_ };

/**
 * A turn carried on after its session restarted while it waited on the person: the remaining
 * calls of the reply that was being run (see runtime/waiting-turn.ts).
 */
export interface ResumedBatch {
  /** The assistant message that made the calls. */
  messageId: string;
  /** Its calls without results, in call order. */
  calls: readonly PreparedCall[];
  /** Calls whose `tool.started` went out before the restart. */
  alreadyStarted: ReadonlySet<string>;
  /** The text of that message, the turn's final text unless the model writes more. */
  lastText: string | null;
}

/**
 * Round 7 follow-up: a call the turn makes before its first request, for the person (a saved
 * workflow run as a slash command). It is recorded as an assistant message and then takes the
 * same path as a call the model made: hooks, the permission check, the tool's own checks.
 */
export interface SeededCall {
  toolName: string;
  input: Record<string, unknown>;
}

export async function runTurn(
  host: TurnHost,
  turn: { turnId: string; signal: AbortSignal; resume?: ResumedBatch; seed?: SeededCall },
): Promise<LoopResult> {
  const { turnId, signal } = turn;
  const limits = host.loopLimits;
  const repeats = new RepeatDetector();
  let requests = 0;
  let lastText: string | null = turn.resume?.lastText ?? null;
  let cutOffInARow = 0;
  /** Notes the loop itself raised, appended at the next safe point. */
  const pending: SystemNote[] = [];

  const appendPending = async (): Promise<void> => {
    while (pending.length > 0) await host.appendNote(pending.shift() as SystemNote);
  };

  const interrupted = async (): Promise<LoopResult> => {
    await host.appendNote({ type: "interrupted" });
    return { stopReason: "interrupted", finalText: lastText, error: null };
  };

  /** After a batch's results are all in: repeats, then the safe point. A result ends the turn. */
  const afterBatch = async (executed: readonly ExecutedCall[]): Promise<LoopResult | null> => {
    let repeatedTimes = 0;
    let repeatedTool = "";
    for (const e of executed) {
      const times = repeats.observe(e.call, e.result);
      if (times >= repeatedTimes) {
        repeatedTimes = times;
        repeatedTool = e.call.name;
      }
    }
    await host.afterToolBatch(executed);
    // Round 7 follow-up: an accepted structured answer ends the turn as the model stopping does,
    // so Stop hooks run and may keep it going; too many rejected answers end it in error.
    const answered = host.structuredOutput?.afterBatch(executed) ?? null;
    if (answered !== null) {
      await appendPending();
      if (answered.error !== null) {
        return { stopReason: "error", finalText: lastText, error: answered.error };
      }
      const keepGoing =
        host.onStop !== undefined && (await host.onStop({ turnId, lastText, signal }));
      if (signal.aborted) return interrupted();
      if (!keepGoing) return { stopReason: "completed", finalText: lastText, error: null };
    }
    if (repeatedTimes >= limits.repeatStopAt) {
      await appendPending();
      return {
        stopReason: "error",
        finalText: lastText,
        error: errorInfo(
          "repetition",
          `The model made the same ${repeatedTool} call with the same result ${repeatedTimes} times in a row, so the turn was stopped.`,
          null,
          true,
        ),
      };
    }
    if (repeatedTimes >= limits.repeatNoteAt) {
      pending.push({ type: "repeating", toolName: repeatedTool, times: repeatedTimes });
    }
    await appendPending();
    await host.flushNotes();
    // A hook said `continue: false`; its reason is already in history (hooks reference).
    if (host.hookStopRequested?.() === true) {
      return { stopReason: "completed", finalText: lastText, error: null };
    }
    return null;
  };

  const resume =
    turn.resume ?? (turn.seed === undefined ? undefined : await seedCall(host, turnId, turn.seed));
  if (resume !== undefined) {
    const { messageId, calls, alreadyStarted } = resume;
    const executed = await executeToolCalls(
      calls,
      { turnId, messageId, signal, alreadyStarted },
      host,
    );
    if (signal.aborted) return interrupted();
    const ended = await afterBatch(executed);
    if (ended !== null) return ended;
  }

  while (true) {
    if (signal.aborted) return interrupted();
    if (requests >= limits.maxRequestsPerTurn) {
      return { stopReason: "turn_limit", finalText: lastText, error: null };
    }

    const room = await host.makeRoom(turnId, signal, requests === 0 ? "turn_start" : "mid_turn");
    if (room === "interrupted" || signal.aborted) return interrupted();

    let messageId = host.newId("message");
    let started = false;
    const ensureStarted = () => {
      if (started) return;
      started = true;
      host.emit("message.started", { turnId, messageId });
    };
    const finishMessage = (text: string, reasoning: string, calls: PreparedReply["calls"]) => {
      ensureStarted();
      host.emit("message.finished", {
        turnId,
        messageId,
        text,
        reasoning: reasoning === "" ? null : reasoning,
        toolCalls: calls.map((c) => ({ toolCallId: c.call.id, toolName: c.call.name })),
      });
    };

    // Phase 6, milestone 10: a reply that gave way ends with no text, which clients put in place
    // of what they were sent of it (protocol README, rule 7). It is written again as a message of
    // its own, so nobody watching keeps half a reply, or sees its start twice.
    const startOver = () => {
      if (!started) return;
      finishMessage("", "", []);
      started = false;
      messageId = host.newId("message");
    };

    const attempt = await requestWithRetries(host, turnId, signal, {
      id: () => messageId,
      ensureStarted,
      startOver,
    });
    if (attempt.kind === "interrupted") {
      const { text, reasoning } = attempt.partial;
      if (text !== "" || reasoning !== "") {
        // Keep what the person already saw; calls are dropped, since none of them is complete.
        const partial: AssistantMessage = { role: "assistant", content: text, toolCalls: [] };
        if (reasoning !== "") partial.reasoning = reasoning;
        await host.appendMessage(partial, { info: { finishReason: "unknown" } });
        if (text.trim() !== "") lastText = text;
      }
      if (started) finishMessage(text, reasoning, []);
      return interrupted();
    }
    if (attempt.kind === "error") {
      if (started) finishMessage(attempt.partial.text, attempt.partial.reasoning, []);
      return { stopReason: "error", finalText: lastText, error: errorInfoFrom(attempt.error) };
    }

    const reply = attempt.reply;
    requests += 1;
    // Nothing is appended while a request runs, so this is the view the request was built from.
    const requestViewLength = host.view().length;
    const tools = host.prefix().tools;
    const prepared = prepareToolCalls(reply, tools, {
      newId: () => host.newId("call"),
      isIdTaken: (id) => host.isCallIdTaken(id),
    });

    const cutOff = reply.finishReason === "length";
    if (isEmpty(reply) && !cutOff) {
      // Sent twice and empty twice.
      if (started) finishMessage("", reply.reasoning, []);
      host.recordUsage(reply, prepared.malformedCount, requestViewLength);
      return {
        stopReason: "error",
        finalText: lastText,
        error: errorInfo(
          "invalid_model_output",
          "The model sent an empty reply twice in a row.",
          null,
          true,
        ),
      };
    }

    const usable = prepared.content.trim() !== "" || prepared.calls.length > 0;
    if (usable) {
      const message: AssistantMessage = {
        role: "assistant",
        content: prepared.content,
        toolCalls: prepared.calls.map((c) => c.call),
      };
      if (reply.reasoning !== "") message.reasoning = reply.reasoning;
      await host.appendMessage(message, {
        info: { model: reply.model, finishReason: reply.finishReason, usage: reply.usage },
      });
      lastText = prepared.content.trim() === "" ? null : prepared.content;
    }
    finishMessage(prepared.content, reply.reasoning, prepared.calls);
    host.recordUsage(reply, prepared.malformedCount, requestViewLength);

    if (prepared.notice !== null) pending.push({ type: "text", text: prepared.notice });
    if (cutOff) {
      pending.push({ type: "output_truncated" });
      cutOffInARow = usable ? 0 : cutOffInARow + 1;
      if (cutOffInARow >= limits.maxCutOffInARow) {
        await appendPending();
        return {
          stopReason: "error",
          finalText: lastText,
          error: errorInfo(
            "invalid_model_output",
            "The model's replies kept stopping at the output limit before anything usable was written.",
            null,
            true,
          ),
        };
      }
    } else {
      cutOffInARow = 0;
    }

    if (prepared.calls.length === 0) {
      if (!cutOff) {
        // Round 7 follow-up: a turn that still owes its structured answer is not ending, so it is
        // asked for (before Stop hooks, which run when the turn would end), while attempts remain.
        const missing = host.structuredOutput?.missing() ?? null;
        if (missing !== null) {
          await appendPending();
          if ("error" in missing) {
            return { stopReason: "error", finalText: lastText, error: missing.error };
          }
          await host.appendNote(missing.note);
          continue;
        }
        // Stop hooks may keep the turn going; what they said is now in history.
        if (host.onStop !== undefined && (await host.onStop({ turnId, lastText, signal }))) {
          if (signal.aborted) return interrupted();
          continue;
        }
        if (signal.aborted) return interrupted();
        return { stopReason: "completed", finalText: lastText, error: null };
      }
      // Cut off mid-text: let the model carry on, told to send less at once.
      await appendPending();
      continue;
    }

    const executed = await executeToolCalls(prepared.calls, { turnId, messageId, signal }, host);
    if (signal.aborted) return interrupted();
    const ended = await afterBatch(executed);
    if (ended !== null) return ended;
  }
}

/**
 * Records a seeded call as an assistant message with no text and announces it as one, so history,
 * clients and a restart see it the way they see a call the model made. The call goes through the
 * same preparation, so a tool the session does not offer becomes an error result, never a run.
 */
async function seedCall(host: TurnHost, turnId: string, seed: SeededCall): Promise<ResumedBatch> {
  const messageId = host.newId("message");
  const prepared = prepareToolCalls(
    {
      content: "",
      toolCalls: [{ id: "", name: seed.toolName, arguments: JSON.stringify(seed.input) }],
      finishReason: "tool_calls",
    },
    host.prefix().tools,
    { newId: () => host.newId("call"), isIdTaken: (id) => host.isCallIdTaken(id) },
  );
  host.emit("message.started", { turnId, messageId });
  await host.appendMessage(
    { role: "assistant", content: "", toolCalls: prepared.calls.map((c) => c.call) },
    { info: { finishReason: "tool_calls" } },
  );
  host.emit("message.finished", {
    turnId,
    messageId,
    text: "",
    reasoning: null,
    toolCalls: prepared.calls.map((c) => ({ toolCallId: c.call.id, toolName: c.call.name })),
  });
  return { messageId, calls: prepared.calls, alreadyStarted: new Set(), lastText: null };
}

/** No text and no calls. Reasoning alone gives the person nothing. */
function isEmpty(reply: ModelReply): boolean {
  return reply.content.trim() === "" && reply.toolCalls.length === 0;
}

async function requestWithRetries(
  host: TurnHost,
  turnId: string,
  signal: AbortSignal,
  message: {
    id(): string;
    ensureStarted(): void;
    /** Phase 6, milestone 10: takes back what was sent of a reply that gave way. */
    startOver(): void;
  },
): Promise<Attempt> {
  const { ensureStarted } = message;
  let retriedEmpty = false;
  let retriedFailure = false;
  let retriedOverflow = false;
  while (true) {
    const messageId = message.id();
    const partial: Partial_ = { text: "", reasoning: "" };
    /** A prompt's progress went out, and no part of the reply after it. */
    let reading = false;
    const { client, options } = host.model();
    const prefix = host.prefix();
    const request: ModelRequest = {
      ...options,
      messages: [prefix.system, ...host.view()],
      tools: prefix.tools,
      signal,
    };
    let reply: ModelReply | null = null;
    try {
      host.streamed?.("request");
      for await (const event of client.stream(request)) {
        if (event.type !== "prompt_progress" && event.type !== "finished")
          host.streamed?.("output");
        reading = event.type === "prompt_progress";
        switch (event.type) {
          case "prompt_progress":
            host.emit("prompt.progress", {
              turnId,
              total: event.total,
              cached: event.cached,
              processed: event.processed,
            });
            break;
          case "text_delta":
            ensureStarted();
            partial.text += event.text;
            host.emit("message.delta", { turnId, messageId, text: event.text });
            break;
          case "reasoning_delta":
            ensureStarted();
            partial.reasoning += event.text;
            host.emit("reasoning.delta", { turnId, messageId, text: event.text });
            break;
          case "tool_call_started":
            ensureStarted();
            if (host.toolInputDeltas === true) {
              host.emit("message.delta", {
                turnId,
                messageId,
                text: "",
                toolInput: {
                  index: event.index,
                  toolCallId: event.id,
                  toolName: event.name,
                  arguments: "",
                },
              });
            }
            break;
          case "tool_call_delta":
            ensureStarted();
            if (host.toolInputDeltas === true && event.arguments !== "") {
              host.emit("message.delta", {
                turnId,
                messageId,
                text: "",
                toolInput: { index: event.index, arguments: event.arguments },
              });
            }
            break;
          case "finished":
            reply = event.reply;
            break;
        }
      }
      host.streamed?.("ended");
    } catch (error) {
      host.streamed?.("ended");
      if (signal.aborted || (error instanceof ModelError && error.kind === "aborted")) {
        return { kind: "interrupted", partial };
      }
      if (error instanceof ModelError && error.kind === "preempted") {
        host.gaveWay?.(turnId);
        // It may wait long before it is read again: no client goes on showing how far it was.
        if (reading) host.emit("prompt.progress", { turnId, total: 0, cached: 0, processed: 0 });
        message.startOver();
        continue;
      }
      if (error instanceof ModelError && error.kind === "context_overflow") {
        if (retriedOverflow) return { kind: "error", error, partial };
        retriedOverflow = true;
        const room = await host.makeRoom(turnId, signal, "overflow");
        if (room === "interrupted" || signal.aborted) return { kind: "interrupted", partial };
        if (room === "failed" || room === "ok") return { kind: "error", error, partial };
        continue;
      }
      if (error instanceof ModelError && error.retryable && !retriedFailure) {
        retriedFailure = true;
        await host.sleep(host.loopLimits.retryDelayMs, signal);
        if (signal.aborted) return { kind: "interrupted", partial };
        continue;
      }
      return { kind: "error", error, partial };
    }
    if (reply === null) {
      return {
        kind: "error",
        error: new ModelError("invalid_response", "the stream ended without a reply"),
        partial,
      };
    }
    if (isEmpty(reply) && reply.finishReason !== "length" && !retriedEmpty) {
      retriedEmpty = true;
      continue;
    }
    return { kind: "reply", reply };
  }
}
