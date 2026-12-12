/**
 * `dawg -p`'s result (round 9): the `subtype` both `json` and `stream-json` carry, and the final
 * line `stream-json` writes after the protocol events.
 *
 * The line has the shape code.claude.com/docs/en/agent-sdk/typescript gives `SDKResultMessage`
 * (the headless docs point `stream-json` readers to it: "Find each result message by type"), in
 * its snake_case names, with the neutral values dawg's library API (packages/sdk) also gives:
 * cost 0, `duration_api_ms` equal to `duration_ms`, no cache writes. Every other line of the
 * stream is still a protocol event (`{"event", "payload"}`), unchanged, so a reader of those keeps
 * working; this line alone has `type`.
 *
 * Decided where the docs are silent or cannot apply: one result line per run, last, for the
 * run's last turn (as `json` reports it), where Claude Code can write one per turn when
 * background work starts another; none after SIGTERM (the docs: a turn stopped that way "records
 * no result"); a run that fails after its session opened gets an `error_during_execution` line
 * naming the failure; `num_turns` and `usage` count this run's model requests only.
 */
import { randomUUID } from "node:crypto";
import type { EventPayload, Usage } from "@dawg/protocol";

type TurnFinished = EventPayload<"turn.finished">;
type Totals = Pick<
  Usage["totals"],
  "requests" | "promptTokens" | "completionTokens" | "cachedTokens"
>;

/**
 * The result's `subtype`, as code.claude.com/docs/en/headless and the Agent SDK name it (the
 * SDK's result message has the same, packages/sdk/src/query.ts). Added in round 8 for `json`.
 */
export function subtypeFor(
  stopReason: TurnFinished["stopReason"],
  answer: TurnFinished["structuredOutput"],
): string {
  if (stopReason === "completed") return "success";
  if (stopReason === "turn_limit") return "error_max_turns";
  if (answer?.limitReached === true) return "error_max_structured_output_retries";
  return "error_during_execution";
}

/** A call the run refused: what a `permission_denials` entry holds. */
export interface Denial {
  tool_name: string;
  tool_use_id: string;
  tool_input: Record<string, unknown>;
}

export interface ResultLineInput {
  sessionId: string;
  /** The run's last turn, or null for a command that answered without one. */
  end: TurnFinished | null;
  /** A command's own answer, when it ran without a turn. */
  output: string | null;
  /** Why the run failed after its session opened, or null. */
  failure: string | null;
  /** The session's model, for `modelUsage`. */
  model: string | null;
  contextWindow: number;
  /** The session's totals when the run started, and now. */
  before: Totals;
  after: Totals;
  durationMs: number;
  denials: readonly Denial[];
  /** `--max-turns`, for the message when the turn reached it. */
  maxTurns: number | null;
}

/** The result line, as an object to serialise. */
export function resultLine(input: ResultLineInput): Record<string, unknown> {
  const delta = (key: keyof Totals) => Math.max(0, input.after[key] - input.before[key]);
  const cached = delta("cachedTokens");
  const inputTokens = Math.max(0, delta("promptTokens") - cached);
  const outputTokens = delta("completionTokens");
  const stopReason = input.failure !== null ? "error" : (input.end?.stopReason ?? "completed");
  const answer = input.end?.structuredOutput;
  const subtype =
    input.failure !== null ? "error_during_execution" : subtypeFor(stopReason, answer);
  const base = {
    type: "result",
    subtype,
    uuid: randomUUID(),
    session_id: input.sessionId,
    duration_ms: input.durationMs,
    duration_api_ms: input.durationMs,
    is_error: stopReason !== "completed",
    num_turns: delta("requests"),
    stop_reason:
      stopReason === "completed" ? "end_turn" : stopReason === "turn_limit" ? "tool_use" : null,
    total_cost_usd: 0,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0,
    },
    modelUsage:
      input.model === null || input.model === ""
        ? {}
        : {
            [input.model]: {
              inputTokens,
              outputTokens,
              cacheReadInputTokens: cached,
              cacheCreationInputTokens: 0,
              webSearchRequests: 0,
              costUSD: 0,
              contextWindow: input.contextWindow,
              maxOutputTokens: 0,
            },
          },
    permission_denials: input.denials,
  };
  if (stopReason === "completed") {
    return {
      ...base,
      result: input.end === null ? (input.output ?? "") : (input.end.finalText ?? ""),
      ...(answer?.output === undefined ? {} : { structured_output: answer.output }),
    };
  }
  return { ...base, errors: [errorText(input, stopReason)] };
}

function errorText(input: ResultLineInput, stopReason: TurnFinished["stopReason"]): string {
  if (input.failure !== null) return input.failure;
  if (stopReason === "turn_limit") {
    return `The turn reached its limit of ${input.maxTurns ?? 200} model requests.`;
  }
  if (stopReason === "interrupted") return "The turn was interrupted.";
  const error = input.end?.error;
  if (error) {
    const detail = error.detail?.split("\n")[0];
    return detail ? `${error.message} (${detail})` : error.message;
  }
  return "The turn failed.";
}
