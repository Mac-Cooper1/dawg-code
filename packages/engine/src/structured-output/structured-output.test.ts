import type { ValidateFunction } from "ajv/dist/ajv.js";
import { describe, expect, it } from "vitest";
import type { ExecutedCall } from "../loop/executor.ts";
import {
  type AnswerCheck,
  attemptsFrom,
  CHECK_TIME_MS,
  COMPILE_TIME_MS,
  compileOutputSchema,
  DEFAULT_OUTPUT_ATTEMPTS,
  MAX_ANSWER_CHARS,
  MAX_ANSWER_DEPTH,
  MAX_SCHEMA_CHARS,
  type OutputSchema,
  OutputTurn,
  StructuredOutput,
} from "./index.ts";
import { checkAnswer } from "./schema.ts";

const PERSON = {
  type: "object",
  properties: {
    name: { type: "string" },
    age: { type: "integer", minimum: 0 },
    email: { type: "string", format: "email" },
  },
  required: ["name", "age"],
  additionalProperties: false,
};

function compiled(schema: unknown): OutputSchema {
  const result = compileOutputSchema(schema);
  if (!result.ok) throw new Error(result.problem);
  return result.schema;
}

function problemOf(schema: unknown): string {
  const result = compileOutputSchema(schema);
  if (result.ok) throw new Error("the schema compiled");
  return result.problem;
}

function nested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let i = 1; i < depth; i += 1) value = { a: value };
  return value;
}

describe("compiling an output schema", () => {
  it("takes a draft-07 schema, with or without $schema", () => {
    expect(compileOutputSchema(PERSON).ok).toBe(true);
    for (const $schema of [
      "http://json-schema.org/draft-07/schema#",
      "http://json-schema.org/draft-07/schema",
      "https://json-schema.org/draft-07/schema#",
    ]) {
      expect(compileOutputSchema({ $schema, ...PERSON }).ok).toBe(true);
    }
    // definitions and $defs both resolve; unknown keywords are ignored.
    expect(
      compileOutputSchema({
        type: "object",
        properties: { a: { $ref: "#/definitions/A" }, b: { $ref: "#/$defs/B" } },
        definitions: { A: { type: "string" } },
        $defs: { B: { type: "number" } },
        "x-pydantic": true,
      }).ok,
    ).toBe(true);
  });

  it("refuses a schema that names another draft", () => {
    expect(
      problemOf({ $schema: "https://json-schema.org/draft/2020-12/schema", ...PERSON }),
    ).toMatch(
      /^\$schema names "https:\/\/json-schema\.org\/draft\/2020-12\/schema", but answers are checked with JSON Schema draft-07/,
    );
    expect(problemOf({ $schema: 7, ...PERSON })).toMatch(/^\$schema names 7/);
  });

  it("refuses a schema that does not compile, saying why", () => {
    expect(problemOf({ type: "object", properties: { a: { type: "strng" } } })).toMatch(
      /schema is invalid: data\/properties\/a\/type must be equal to one of the allowed values/,
    );
    expect(problemOf({ type: "object", properties: { a: { $ref: "#/definitions/X" } } })).toMatch(
      /can't resolve reference #\/definitions\/X/,
    );
    expect(
      problemOf({ type: "object", properties: { a: { type: "string", pattern: "([" } } }),
    ).toMatch(/Invalid regular expression/);
  });

  it("refuses a root that is not an object, and a schema that is not one", () => {
    expect(problemOf({ type: "array", items: { type: "string" } })).toMatch(
      /root must describe a JSON object/,
    );
    expect(problemOf({ type: "string" })).toMatch(/root must describe a JSON object/);
    expect(compileOutputSchema({ type: ["object", "null"] }).ok).toBe(true);
    expect(problemOf([PERSON])).toBe("the schema must be a JSON object.");
    expect(problemOf("{}")).toBe("the schema must be a JSON object.");
  });

  it("refuses a schema too large or too deep", () => {
    const wide = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 5_000 }, (_, i) => [
          `field_${i}`,
          { type: "string", description: "x".repeat(10) },
        ]),
      ),
    };
    expect(JSON.stringify(wide).length).toBeGreaterThan(MAX_SCHEMA_CHARS);
    expect(problemOf(wide)).toMatch(/characters as JSON, over the limit of 100,000/);
    expect(problemOf({ type: "object", properties: nested(200) })).toMatch(
      /nested more than 100 levels/,
    );
  });

  it("compiles a schema that refers to one definition many times quickly, and checks with it", () => {
    // Review fix: Ajv inlined every reference by default, so this schema (under the size limit)
    // took minutes and gigabytes to compile. References are calls now, compiled once.
    const fields = Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [`k${i}`, { type: "string", maxLength: 9 }]),
    );
    const refs = Object.fromEntries(
      Array.from({ length: 2_500 }, (_, i) => [`r${i}`, { $ref: "#/definitions/D" }]),
    );
    const schema = {
      type: "object",
      definitions: { D: { type: "object", properties: fields } },
      properties: refs,
    };
    expect(JSON.stringify(schema).length).toBeGreaterThan(MAX_SCHEMA_CHARS * 0.9);
    expect(JSON.stringify(schema).length).toBeLessThanOrEqual(MAX_SCHEMA_CHARS);
    const started = performance.now();
    const output = compiled(schema);
    expect(performance.now() - started).toBeLessThan(COMPILE_TIME_MS);
    expect(output.check({ r0: { k0: "short" }, r2499: { k299: "fine" } }).ok).toBe(true);
    const wrong = output.check({ r7: { k3: "far too long" }, r2499: { k299: 9 } });
    expect(wrong.ok ? [] : wrong.problems).toEqual([
      "/r7/k3: must NOT have more than 9 characters",
      "/r2499/k299: must be string",
    ]);
  });

  it("compiles a schema once, so an early check and the session share it", () => {
    const first = compiled({ ...PERSON, description: "kept" });
    expect(compiled({ ...PERSON, description: "kept" })).toBe(first);
    expect(compiled({ ...PERSON, description: "another" })).not.toBe(first);
  });

  it("refuses $async, which draft-07 does not have", () => {
    // Review fix: Ajv made a validator that answers later, so every answer was refused and a
    // wrong one left a rejection no one handled.
    expect(problemOf({ type: "object", $async: true })).toBe(
      "it sets $async, which JSON Schema draft-07 does not have: answers are checked at once. Leave $async out.",
    );
    expect(problemOf({ type: "object", properties: { a: { $async: true, type: "string" } } })).toBe(
      "async schema in sync schema.",
    );
    expect(compileOutputSchema({ type: "object", $async: false }).ok).toBe(true);
  });

  it("honours nullable as Ajv does, and refuses it without type", () => {
    // Kept (review note): Ajv reads OpenAPI's `nullable` itself and has no option to stop.
    const schema = compiled({
      type: "object",
      properties: { nick: { type: "string", nullable: true } },
    });
    expect(schema.check({ nick: null }).ok).toBe(true);
    expect(schema.check({ nick: "Rex" }).ok).toBe(true);
    expect(problemOf({ type: "object", properties: { nick: { nullable: true } } })).toMatch(
      /"nullable" cannot be used without "type"/,
    );
  });
});

describe("checking an answer", () => {
  it("accepts a matching answer and ignores format", () => {
    const schema = compiled(PERSON);
    expect(schema.check({ name: "Ada", age: 36 })).toEqual({
      ok: true,
      value: { name: "Ada", age: 36 },
    });
    expect(schema.check({ name: "Ada", age: 36, email: "not an address" }).ok).toBe(true);
  });

  it("lists what is wrong, briefly", () => {
    const check = compiled(PERSON).check({ name: 7, age: -1, extra: true });
    expect(check.ok).toBe(false);
    if (check.ok) return;
    expect(check.problems).toEqual([
      'the answer: must NOT have additional properties ("extra")',
      "/name: must be string",
      "/age: must be >= 0",
    ]);
    const missing = compiled(PERSON).check({});
    expect(missing.ok ? [] : missing.problems).toEqual([
      "the answer: must have required property 'name'",
      "the answer: must have required property 'age'",
    ]);
    const choice = compiled({ type: "object", properties: { kind: { enum: ["a", "b"] } } }).check({
      kind: "c",
    });
    expect(choice.ok ? [] : choice.problems).toEqual([
      '/kind: must be equal to one of the allowed values: ["a","b"]',
    ]);
  });

  it("caps the problems listed, for a large answer too", () => {
    const schema = compiled({
      type: "object",
      properties: { items: { type: "array", items: { type: "integer" } } },
    });
    const many = schema.check({ items: Array.from({ length: 50 }, () => "x") });
    expect(many.ok ? [] : many.problems).toHaveLength(21);
    expect(many.ok ? "" : many.problems[20]).toBe("... and 30 more.");
    const large = schema.check({ items: Array.from({ length: 30_000 }, () => "xyz") });
    expect(large.ok ? [] : large.problems).toHaveLength(21);
    expect(large.ok ? "" : large.problems[20]).toBe("... and 29,980 more.");
  });

  it("refuses an answer too large or too deep before checking it", () => {
    const schema = compiled({ type: "object" });
    const huge = schema.check({ text: "x".repeat(MAX_ANSWER_CHARS) });
    expect(huge.ok ? [] : huge.problems).toEqual([
      expect.stringMatching(
        /^The answer is 500,0\d\d characters as JSON, over the limit of 500,000\.$/,
      ),
    ]);
    const deep = schema.check(nested(MAX_ANSWER_DEPTH + 1));
    expect(deep.ok ? [] : deep.problems).toEqual([
      "The answer is nested more than 64 levels deep.",
    ]);
    expect(schema.check(nested(MAX_ANSWER_DEPTH)).ok).toBe(true);
    // Deeper than JSON.stringify could ever write out.
    expect(schema.check(nested(200_000)).ok).toBe(false);
  });

  it("refuses what is not an object", () => {
    const schema = compiled({ type: ["object", "null"] });
    for (const answer of [null, [], "text", 3]) {
      expect(schema.check(answer)).toEqual({
        ok: false,
        problems: ["The answer must be a JSON object, given as the call's input."],
      });
    }
  });

  it("stops a check that takes too long", () => {
    // A pattern that backtracks without end on a string that almost matches.
    const schema = compiled({
      type: "object",
      properties: { word: { type: "string", pattern: "^(a+)+$" } },
    });
    const started = Date.now();
    const slow = schema.check({ word: `${"a".repeat(40)}!` });
    expect(Date.now() - started).toBeLessThan(CHECK_TIME_MS * 5);
    expect(slow.ok ? [] : slow.problems).toEqual([
      expect.stringMatching(/took longer than 1 second/),
    ]);
    // The schema still works afterwards.
    expect(schema.check({ word: "aaa" }).ok).toBe(true);
  });

  it("checks nothing when the turn has no time left, and less when it has little", () => {
    const schema = compiled({
      type: "object",
      properties: { word: { type: "string", pattern: "^(a+)+$" } },
    });
    const none = schema.check({ word: "aaa" }, 0);
    expect(none.ok ? [] : none.problems).toEqual([
      "No time is left in this turn for checking answers, so this one was not checked.",
    ]);
    const started = performance.now();
    const short = schema.check({ word: `${"a".repeat(40)}!` }, 50);
    expect(performance.now() - started).toBeLessThan(CHECK_TIME_MS / 2);
    expect(short.ok ? [] : short.problems).toEqual([
      "No time is left in this turn for checking answers, so this one was not checked.",
    ]);
  });

  it("refuses a validator that answers later, and handles its failure", async () => {
    // Review fix: a promise is never taken as a pass, and its rejection is caught.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const later = Object.assign(() => Promise.reject(new Error("checked later")), {
        errors: null,
      }) as unknown as ValidateFunction;
      expect(checkAnswer({ a: 1 }, later)).toEqual({
        ok: false,
        problems: ["The answer could not be checked (the schema's check does not answer at once)."],
      });
      const throws = Object.assign(
        () => {
          throw new Error("no such keyword");
        },
        { errors: null },
      ) as unknown as ValidateFunction;
      expect(checkAnswer({ a: 1 }, throws)).toEqual({
        ok: false,
        problems: ["The answer could not be checked (no such keyword)."],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

/** A schema whose check takes `cost` ms of the time it is given, and passes when told to. */
function slowSchema(cost: number, pass: boolean) {
  const given: number[] = [];
  const schema: OutputSchema = {
    schema: {},
    text: "{}",
    check(answer, timeoutMs = CHECK_TIME_MS): AnswerCheck {
      given.push(timeoutMs);
      if (timeoutMs <= 0) return { ok: false, problems: ["no time"] };
      const until = performance.now() + Math.min(cost, timeoutMs);
      while (performance.now() < until) {
        // Holds the thread, as a slow pattern does.
      }
      return pass
        ? { ok: true, value: answer as Record<string, unknown> }
        : { ok: false, problems: ["wrong"] };
    },
  };
  return { schema, given };
}

/** What the executor hands the loop for these StructuredOutput calls. */
function executed(calls: { id: string; output: { isError?: boolean } }[]): ExecutedCall[] {
  return calls.map(({ id, output }) => ({
    call: { id, name: "StructuredOutput", arguments: {} },
    result: { content: [{ type: "text", text: "x" }] },
    outcome: output.isError === true ? "error" : "success",
    display: null,
    touched: { read: [], written: [] },
    durationMs: 0,
  })) as unknown as ExecutedCall[];
}

describe("a turn's answers", () => {
  it("checks one answer per reply, and counts the others as misses", () => {
    // Review fix: many calls in one reply each held the thread for a second.
    const { schema, given } = slowSchema(0, false);
    const turn = new OutputTurn(5, schema);
    const replies = ["a", "b", "c"].map((id) => ({ id, output: turn.answer({}, id) }));
    expect(given).toHaveLength(1);
    expect(replies.map((r) => r.output.isError)).toEqual([true, true, true]);
    expect(JSON.stringify(replies[1]?.output.content)).toContain(
      "Only one StructuredOutput call is checked per reply",
    );
    expect(turn.afterBatch(executed(replies))).toBeNull();
    // The next reply gets its own check; two more misses reach the limit.
    const next = ["d", "e"].map((id) => ({ id, output: turn.answer({}, id) }));
    expect(given).toHaveLength(2);
    expect(turn.afterBatch(executed(next))).toMatchObject({
      error: {
        kind: "invalid_model_output",
        detail: "Last attempt: wrong",
      },
    });
    expect(turn.outcome()).toEqual({ rejected: 5, limitReached: true });
  });

  it("gives checks a second per attempt in all, then takes answers without a check", () => {
    // Review fix: accepted answers do not use attempts up (a Stop hook can keep the turn going),
    // so the time for checks is bounded on its own.
    const { schema, given } = slowSchema(300, true);
    const turn = new OutputTurn(1, schema);
    const started = performance.now();
    const after: unknown[] = [];
    for (let reply = 0; reply < 6; reply += 1) {
      const id = `call-${reply}`;
      const output = turn.answer({ reply }, id);
      after.push(turn.afterBatch(executed([{ id, output }])));
    }
    const spent = performance.now() - started;
    expect(spent).toBeLessThan(CHECK_TIME_MS + 500);
    // Each check had what was left of one second (four fit, fewer on a busy machine); the
    // answers after that had nothing.
    expect(given).toHaveLength(6);
    expect(given[0]).toBe(CHECK_TIME_MS);
    const checked = given.findIndex((ms) => ms <= 0);
    expect(checked).toBeGreaterThanOrEqual(2);
    expect(checked).toBeLessThanOrEqual(4);
    for (let i = 1; i <= checked; i += 1) {
      expect(given[i]).toBeLessThan(given[i - 1] as number);
    }
    expect(given.slice(checked).every((ms) => ms <= 0)).toBe(true);
    // The checked answers were accepted; the unchecked ones are misses that do not fail the turn.
    expect(after).toEqual([
      ...Array.from({ length: checked }, () => ({ error: null })),
      ...Array.from({ length: 6 - checked }, () => null),
    ]);
    // The last accepted answer stands.
    expect(turn.outcome()).toEqual({
      output: { reply: checked - 1 },
      rejected: 6 - checked,
      limitReached: false,
    });
  });
});

describe("the attempts a turn has", () => {
  it("reads MAX_STRUCTURED_OUTPUT_RETRIES as Workflows do", () => {
    expect(attemptsFrom({})).toEqual({ attempts: DEFAULT_OUTPUT_ATTEMPTS, problem: null });
    expect(attemptsFrom({ MAX_STRUCTURED_OUTPUT_RETRIES: " 2 " })).toEqual({
      attempts: 2,
      problem: null,
    });
    expect(attemptsFrom({ MAX_STRUCTURED_OUTPUT_RETRIES: "20" }).attempts).toBe(20);
    for (const raw of ["0", "21", "1.5", "lots"]) {
      const read = attemptsFrom({ MAX_STRUCTURED_OUTPUT_RETRIES: raw });
      expect(read.attempts).toBe(DEFAULT_OUTPUT_ATTEMPTS);
      expect(read.problem).toMatch(/must be a whole number from 1 to 20/);
    }
  });
});

describe("the StructuredOutput tool", () => {
  it("carries the schema in its description and takes any object", () => {
    const output = StructuredOutput.from({ type: "json_schema", schema: PERSON });
    if (!(output instanceof StructuredOutput)) throw new Error(output.problem);
    expect(output.tool.name).toBe("StructuredOutput");
    expect(output.tool.description).toContain('"required": [\n    "name",\n    "age"\n  ]');
    expect(output.tool.inputSchema).toMatchObject({ type: "object", additionalProperties: true });
    expect(StructuredOutput.from({ type: "text", schema: PERSON } as never)).toEqual({
      problem: 'the type must be "json_schema".',
    });
  });
});
