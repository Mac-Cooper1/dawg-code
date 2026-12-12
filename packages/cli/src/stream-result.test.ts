/** Round 9: `stream-json`'s result line, in the Agent SDK's `SDKResultMessage` shape. */
import type { EventPayload } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { type ResultLineInput, resultLine } from "./stream-result.ts";

type TurnFinished = EventPayload<"turn.finished">;

const totals = (requests: number, prompt: number, completion: number, cached: number) => ({
  requests,
  promptTokens: prompt,
  completionTokens: completion,
  cachedTokens: cached,
});

function input(fields: Partial<ResultLineInput>): ResultLineInput {
  return {
    sessionId: "s-1",
    end: null,
    output: null,
    failure: null,
    model: "qwen-test",
    contextWindow: 32_768,
    before: totals(3, 1_000, 100, 400),
    after: totals(5, 2_500, 180, 1_300),
    durationMs: 1_234,
    denials: [],
    maxTurns: null,
    ...fields,
  };
}

const finished = (fields: Partial<TurnFinished>) =>
  ({
    sessionId: "s-1",
    seq: 9,
    time: 1,
    turnId: "turn-1",
    stopReason: "completed",
    finalText: "Done.",
    durationMs: 1_000,
    ...fields,
  }) as TurnFinished;

describe("the result line", () => {
  it("counts this run's requests and tokens, with the neutral values", () => {
    const line = resultLine(input({ end: finished({}) }));
    expect(line).toMatchObject({
      type: "result",
      subtype: "success",
      session_id: "s-1",
      duration_ms: 1_234,
      duration_api_ms: 1_234,
      is_error: false,
      num_turns: 2,
      result: "Done.",
      stop_reason: "end_turn",
      total_cost_usd: 0,
      // 1,500 prompt tokens, 900 of them from the cache.
      usage: {
        input_tokens: 600,
        output_tokens: 80,
        cache_read_input_tokens: 900,
        cache_creation_input_tokens: 0,
      },
      modelUsage: {
        "qwen-test": { inputTokens: 600, outputTokens: 80, costUSD: 0, contextWindow: 32_768 },
      },
    });
    expect(line).not.toHaveProperty("errors");
  });

  it("gives a command's own answer when no turn ran", () => {
    expect(resultLine(input({ output: "Compacted." }))).toMatchObject({
      subtype: "success",
      result: "Compacted.",
    });
  });

  it("names why it failed, by subtype and in errors", () => {
    expect(
      resultLine(input({ end: finished({ stopReason: "turn_limit" }), maxTurns: 3 })),
    ).toMatchObject({
      subtype: "error_max_turns",
      is_error: true,
      stop_reason: "tool_use",
      errors: ["The turn reached its limit of 3 model requests."],
    });
    const failed = resultLine(
      input({
        end: finished({
          stopReason: "error",
          error: {
            kind: "model_error",
            message: "The model failed.",
            detail: "HTTP 500\nmore",
            retryable: false,
          },
        }),
      }),
    );
    expect(failed).toMatchObject({
      subtype: "error_during_execution",
      stop_reason: null,
      errors: ["The model failed. (HTTP 500)"],
    });
    expect(failed).not.toHaveProperty("result");
    expect(resultLine(input({ failure: "The engine stopped." }))).toMatchObject({
      subtype: "error_during_execution",
      is_error: true,
      errors: ["The engine stopped."],
    });
  });

  it("leaves modelUsage empty without a model", () => {
    expect(resultLine(input({ model: null, end: finished({}) })).modelUsage).toEqual({});
  });
});
