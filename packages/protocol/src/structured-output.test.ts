import { describe, expect, test } from "vitest";
import { events } from "./events.ts";
import { methods } from "./methods.ts";
import { OutputFormatSchema, TurnStructuredOutputSchema } from "./structured-output.ts";

describe("structured output (round 7 follow-up)", () => {
  test("an output format is a JSON Schema object of type json_schema", () => {
    const schema = { type: "object", properties: { a: { type: "string" } } };
    expect(OutputFormatSchema.parse({ type: "json_schema", schema })).toEqual({
      type: "json_schema",
      schema,
    });
    expect(OutputFormatSchema.safeParse({ type: "json", schema }).success).toBe(false);
    expect(OutputFormatSchema.safeParse({ type: "json_schema", schema: [] }).success).toBe(false);
    expect(OutputFormatSchema.safeParse({ type: "json_schema" }).success).toBe(false);
  });

  test("session.create and session.resume take one, and keep it whole", () => {
    const outputFormat = {
      type: "json_schema",
      schema: { type: "object", properties: { n: { type: "integer", minimum: 1 } } },
    };
    const created = methods["session.create"].params.parse({ cwd: "/tmp/p", outputFormat });
    expect(created.outputFormat).toEqual(outputFormat);
    const resumed = methods["session.resume"].params.parse({ sessionId: "s1", outputFormat });
    expect(resumed.outputFormat).toEqual(outputFormat);
    expect(methods["session.create"].params.parse({ cwd: "/tmp/p" }).outputFormat).toBeUndefined();
  });

  test("turn.finished carries the answer, whole, and stays valid without it", () => {
    const base = {
      sessionId: "s1",
      seq: 3,
      time: 1_765_188_000_000,
      turnId: "t1",
      finalText: null,
      error: null,
      durationMs: 5,
    };
    const output = { todos: [{ file: "a.ts", line: 3, extra: { deep: [1, 2] } }], total: 1 };
    const parsed = events["turn.finished"].parse({
      ...base,
      stopReason: "completed",
      structuredOutput: { output, rejected: 0, limitReached: false },
    });
    expect(parsed.structuredOutput?.output).toEqual(output);
    expect(events["turn.finished"].parse({ ...base, stopReason: "completed" })).not.toHaveProperty(
      "structuredOutput",
    );
    expect(
      TurnStructuredOutputSchema.safeParse({ rejected: -1, limitReached: false }).success,
    ).toBe(false);
    expect(TurnStructuredOutputSchema.safeParse({ rejected: 5, limitReached: true }).success).toBe(
      true,
    );
  });
});
