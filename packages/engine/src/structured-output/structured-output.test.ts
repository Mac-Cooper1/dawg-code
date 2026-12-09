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

async function compiled(schema: unknown): Promise<OutputSchema> {
  const result = await compileOutputSchema(schema);
  if (!result.ok) throw new Error(result.problem);
  return result.schema;
}

async function problemOf(schema: unknown): Promise<string> {
  const result = await compileOutputSchema(schema);
  if (result.ok) throw new Error("the schema compiled");
  return result.problem;
}

/** The problems of a check, or none when it passed. */
function problemsOf(check: AnswerCheck): string[] {
  return check.ok ? [] : check.problems;
}

function nested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {};
  for (let i = 1; i < depth; i += 1) value = { a: value };
  return value;
}

describe("compiling an output schema", () => {
  it("takes a draft-07 schema, with or without $schema", async () => {
    expect((await compileOutputSchema(PERSON)).ok).toBe(true);
    for (const $schema of [
      "http://json-schema.org/draft-07/schema#",
      "http://json-schema.org/draft-07/schema",
      "https://json-schema.org/draft-07/schema#",
    ]) {
      const result = await compileOutputSchema({ $schema, ...PERSON });
      expect(result.ok && result.schema.draft).toBe("draft-07");
    }
    // definitions and $defs both resolve; unknown keywords are ignored.
    expect(
      (
        await compileOutputSchema({
          type: "object",
          properties: { a: { $ref: "#/definitions/A" }, b: { $ref: "#/$defs/B" } },
          definitions: { A: { type: "string" } },
          $defs: { B: { type: "number" } },
          "x-pydantic": true,
        })
      ).ok,
    ).toBe(true);
  });

  it("checks 2019-09 and 2020-12 with their own validators, and draft-06 as draft-07", async () => {
    // Round 8: `unevaluatedProperties` and `$defs` mean what those drafts say.
    const pet = {
      type: "object",
      $defs: { name: { type: "string", minLength: 1 } },
      properties: { name: { $ref: "#/$defs/name" } },
      required: ["name"],
      anyOf: [
        { properties: { legs: { type: "integer" } } },
        { properties: { wings: { type: "integer" } } },
      ],
      unevaluatedProperties: false,
    };
    for (const [$schema, draft] of [
      ["https://json-schema.org/draft/2020-12/schema", "2020-12"],
      ["https://json-schema.org/draft/2019-09/schema#", "2019-09"],
      ["http://json-schema.org/draft/2020-12/schema", "2020-12"],
    ] as const) {
      const schema = await compiled({ $schema, ...pet });
      expect(schema.draft).toBe(draft);
      expect((await schema.check({ name: "Rex", legs: 4 })).ok).toBe(true);
      expect(problemsOf(await schema.check({ name: "Rex", legs: 4, tail: true }))).toEqual([
        'the answer: must NOT have unevaluated properties ("tail")',
      ]);
      expect(problemsOf(await schema.check({ name: "" }))).toEqual([
        "/name: must NOT have fewer than 1 characters",
      ]);
    }
    // Under draft-07 the keyword is unknown, so the same schema lets the extra field through.
    const seven = await compiled(pet);
    expect((await seven.check({ name: "Rex", legs: 4, tail: true })).ok).toBe(true);
    // Draft-06 is checked by the draft-07 validator.
    const six = await compiled({ $schema: "http://json-schema.org/draft-06/schema#", ...PERSON });
    expect(six.draft).toBe("draft-06");
    expect(problemsOf(await six.check({ name: "Ada", age: -1 }))).toEqual(["/age: must be >= 0"]);
  });

  it("refuses draft-04 and any other $schema, naming it", async () => {
    expect(await problemOf({ $schema: "http://json-schema.org/draft-04/schema#", ...PERSON })).toBe(
      '$schema names "http://json-schema.org/draft-04/schema#", which is not a draft answers can be checked with: leave $schema out for draft-07, or name http://json-schema.org/draft-07/schema#, http://json-schema.org/draft-06/schema#, https://json-schema.org/draft/2019-09/schema or https://json-schema.org/draft/2020-12/schema.',
    );
    expect(await problemOf({ $schema: "https://example.com/my-schema", ...PERSON })).toMatch(
      /^\$schema names "https:\/\/example\.com\/my-schema", which is not a draft/,
    );
    expect(await problemOf({ $schema: 7, ...PERSON })).toMatch(/^\$schema names 7/);
  });

  it("refuses a schema that does not compile, saying why", async () => {
    expect(await problemOf({ type: "object", properties: { a: { type: "strng" } } })).toMatch(
      /schema is invalid: data\/properties\/a\/type must be equal to one of the allowed values/,
    );
    expect(
      await problemOf({ type: "object", properties: { a: { $ref: "#/definitions/X" } } }),
    ).toMatch(/can't resolve reference #\/definitions\/X/);
    expect(
      await problemOf({ type: "object", properties: { a: { type: "string", pattern: "([" } } }),
    ).toMatch(/Invalid regular expression/);
    // 2020-12's own meta-schema judges a 2020-12 schema.
    expect(
      await problemOf({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        prefixItems: 3,
      }),
    ).toMatch(/schema is invalid/);
  });

  it("refuses a root that is not an object, and a schema that is not one", async () => {
    expect(await problemOf({ type: "array", items: { type: "string" } })).toMatch(
      /root must describe a JSON object/,
    );
    expect(await problemOf({ type: "string" })).toMatch(/root must describe a JSON object/);
    expect((await compileOutputSchema({ type: ["object", "null"] })).ok).toBe(true);
    expect(await problemOf([PERSON])).toBe("the schema must be a JSON object.");
    expect(await problemOf("{}")).toBe("the schema must be a JSON object.");
  });

  it("refuses a schema too large or too deep", async () => {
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
    expect(await problemOf(wide)).toMatch(/characters as JSON, over the limit of 100,000/);
    expect(await problemOf({ type: "object", properties: nested(200) })).toMatch(
      /nested more than 100 levels/,
    );
  });

  it("compiles a schema that refers to one definition many times quickly, and checks with it", async () => {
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
    const output = await compiled(schema);
    expect(performance.now() - started).toBeLessThan(COMPILE_TIME_MS);
    expect((await output.check({ r0: { k0: "short" }, r2499: { k299: "fine" } })).ok).toBe(true);
    const wrong = await output.check({ r7: { k3: "far too long" }, r2499: { k299: 9 } });
    expect(problemsOf(wrong)).toEqual([
      "/r7/k3: must NOT have more than 9 characters",
      "/r2499/k299: must be string",
    ]);
  });

  it("compiles a schema once, so an early check and the session share it", async () => {
    const first = await compiled({ ...PERSON, description: "kept" });
    expect(await compiled({ ...PERSON, description: "kept" })).toBe(first);
    expect(await compiled({ ...PERSON, description: "another" })).not.toBe(first);
  });

  it("refuses $async, which answers later", async () => {
    // Review fix: Ajv made a validator that answers later, so every answer was refused and a
    // wrong one left a rejection no one handled.
    expect(await problemOf({ type: "object", $async: true })).toBe(
      "it sets $async, which JSON Schema does not have: answers are checked at once. Leave $async out.",
    );
    expect(
      await problemOf({ type: "object", properties: { a: { $async: true, type: "string" } } }),
    ).toBe("async schema in sync schema.");
    expect((await compileOutputSchema({ type: "object", $async: false })).ok).toBe(true);
  });

  it("honours nullable as Ajv does, and refuses it without type", async () => {
    // Kept (review note): Ajv reads OpenAPI's `nullable` itself and has no option to stop.
    const schema = await compiled({
      type: "object",
      properties: { nick: { type: "string", nullable: true } },
    });
    expect((await schema.check({ nick: null })).ok).toBe(true);
    expect((await schema.check({ nick: "Rex" })).ok).toBe(true);
    expect(await problemOf({ type: "object", properties: { nick: { nullable: true } } })).toMatch(
      /"nullable" cannot be used without "type"/,
    );
  });
});

describe("checking an answer", () => {
  it("accepts a matching answer and ignores format", async () => {
    const schema = await compiled(PERSON);
    expect(await schema.check({ name: "Ada", age: 36 })).toMatchObject({
      ok: true,
      value: { name: "Ada", age: 36 },
    });
    expect((await schema.check({ name: "Ada", age: 36, email: "not an address" })).ok).toBe(true);
  });

  it("lists what is wrong, briefly", async () => {
    const schema = await compiled(PERSON);
    expect(problemsOf(await schema.check({ name: 7, age: -1, extra: true }))).toEqual([
      'the answer: must NOT have additional properties ("extra")',
      "/name: must be string",
      "/age: must be >= 0",
    ]);
    expect(problemsOf(await schema.check({}))).toEqual([
      "the answer: must have required property 'name'",
      "the answer: must have required property 'age'",
    ]);
    const choice = await compiled({ type: "object", properties: { kind: { enum: ["a", "b"] } } });
    expect(problemsOf(await choice.check({ kind: "c" }))).toEqual([
      '/kind: must be equal to one of the allowed values: ["a","b"]',
    ]);
  });

  it("caps the problems listed, for a large answer too", async () => {
    const schema = await compiled({
      type: "object",
      properties: { items: { type: "array", items: { type: "integer" } } },
    });
    const many = problemsOf(await schema.check({ items: Array.from({ length: 50 }, () => "x") }));
    expect(many).toHaveLength(21);
    expect(many[20]).toBe("... and 30 more.");
    const large = problemsOf(
      await schema.check({ items: Array.from({ length: 30_000 }, () => "xyz") }),
    );
    expect(large).toHaveLength(21);
    expect(large[20]).toBe("... and 29,980 more.");
  });

  it("refuses an answer too large or too deep before checking it", async () => {
    const schema = await compiled({ type: "object" });
    const huge = await schema.check({ text: "x".repeat(MAX_ANSWER_CHARS) });
    expect(problemsOf(huge)).toEqual([
      expect.stringMatching(
        /^The answer is 500,0\d\d characters as JSON, over the limit of 500,000\.$/,
      ),
    ]);
    // Refused before the checker had it.
    expect(huge.ms).toBeUndefined();
    expect(problemsOf(await schema.check(nested(MAX_ANSWER_DEPTH + 1)))).toEqual([
      "The answer is nested more than 64 levels deep.",
    ]);
    expect((await schema.check(nested(MAX_ANSWER_DEPTH))).ok).toBe(true);
    // Deeper than JSON.stringify could ever write out.
    expect((await schema.check(nested(200_000))).ok).toBe(false);
  });

  it("refuses what is not an object", async () => {
    const schema = await compiled({ type: ["object", "null"] });
    for (const answer of [null, [], "text", 3]) {
      expect(await schema.check(answer)).toEqual({
        ok: false,
        problems: ["The answer must be a JSON object, given as the call's input."],
      });
    }
  });

  it("stops a check that takes too long, and checks again afterwards", async () => {
    // A pattern that backtracks without end on a string that almost matches.
    const schema = await compiled({
      type: "object",
      properties: { word: { type: "string", pattern: "^(a+)+$" } },
    });
    const started = Date.now();
    const slow = await schema.check({ word: `${"a".repeat(40)}!` });
    expect(Date.now() - started).toBeLessThan(CHECK_TIME_MS * 5);
    expect(problemsOf(slow)).toEqual([expect.stringMatching(/took longer than 1 second/)]);
    expect(slow.ms).toBeGreaterThanOrEqual(CHECK_TIME_MS - 50);
    // The checker was stopped; a new one compiles the schema again and checks.
    expect((await schema.check({ word: "aaa" })).ok).toBe(true);
  });

  it("checks nothing when the turn has no time left, and less when it has little", async () => {
    const schema = await compiled({
      type: "object",
      properties: { word: { type: "string", pattern: "^(a+)+$" } },
    });
    expect(problemsOf(await schema.check({ word: "aaa" }, 0))).toEqual([
      "No time is left in this turn for checking answers, so this one was not checked.",
    ]);
    const started = performance.now();
    const short = await schema.check({ word: `${"a".repeat(40)}!` }, 50);
    expect(performance.now() - started).toBeLessThan(CHECK_TIME_MS / 2);
    expect(problemsOf(short)).toEqual([
      "No time is left in this turn for checking answers, so this one was not checked.",
    ]);
  });
});

/** A schema whose check costs `cost` ms of the checker's time (not the thread's). */
function slowSchema(cost: number, pass: boolean) {
  const given: number[] = [];
  const schema: OutputSchema = {
    schema: {},
    text: "{}",
    draft: "draft-07",
    async check(answer, timeoutMs = CHECK_TIME_MS): Promise<AnswerCheck> {
      given.push(timeoutMs);
      if (timeoutMs <= 0) return { ok: false, problems: ["no time"] };
      const ms = Math.min(cost, timeoutMs);
      return pass
        ? { ok: true, value: answer as Record<string, unknown>, ms }
        : { ok: false, problems: ["wrong"], ms };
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
  it("checks one answer per reply, and counts the others as misses", async () => {
    // Review fix: many calls in one reply each held the thread for a second. Round 8: they run
    // at once now (the checks are awaited), and still only the first is checked.
    const { schema, given } = slowSchema(0, false);
    const turn = new OutputTurn(5, schema);
    const replies = await Promise.all(
      ["a", "b", "c"].map(async (id) => ({ id, output: await turn.answer({}, id) })),
    );
    expect(given).toHaveLength(1);
    expect(replies.map((r) => r.output.isError)).toEqual([true, true, true]);
    expect(JSON.stringify(replies[1]?.output.content)).toContain(
      "Only one StructuredOutput call is checked per reply",
    );
    expect(turn.afterBatch(executed(replies))).toBeNull();
    // The next reply gets its own check; two more misses reach the limit.
    const next = await Promise.all(
      ["d", "e"].map(async (id) => ({ id, output: await turn.answer({}, id) })),
    );
    expect(given).toHaveLength(2);
    expect(turn.afterBatch(executed(next))).toMatchObject({
      error: {
        kind: "invalid_model_output",
        detail: "Last attempt: wrong",
      },
    });
    expect(turn.outcome()).toEqual({ rejected: 5, limitReached: true });
  });

  it("gives checks a second per attempt in all, then takes answers without a check", async () => {
    // Review fix: accepted answers do not use attempts up (a Stop hook can keep the turn going),
    // so the time for checks is bounded on its own. Round 8: what is counted is the checker's
    // time for each check.
    const { schema, given } = slowSchema(300, true);
    const turn = new OutputTurn(1, schema);
    const after: unknown[] = [];
    for (let reply = 0; reply < 6; reply += 1) {
      const id = `call-${reply}`;
      const output = await turn.answer({ reply }, id);
      after.push(turn.afterBatch(executed([{ id, output }])));
    }
    // Each check had what was left of one second; the answers after that had nothing.
    expect(given).toEqual([1_000, 700, 400, 100, 0, 0]);
    // The checked answers were accepted; the unchecked ones are misses that do not fail the turn.
    expect(after).toEqual([
      { error: null },
      { error: null },
      { error: null },
      { error: null },
      null,
      null,
    ]);
    // The last accepted answer stands.
    expect(turn.outcome()).toEqual({ output: { reply: 3 }, rejected: 2, limitReached: false });
  });

  it("forces the call after asking again, until a reply calls a tool", async () => {
    const { schema } = slowSchema(0, true);
    const turn = new OutputTurn(5, schema);
    expect(turn.forcing).toBe(false);
    expect(turn.missing()).toMatchObject({ note: { type: "text" } });
    expect(turn.forcing).toBe(true);
    expect(turn.afterBatch([])).toBeNull();
    expect(turn.forcing).toBe(false);
    turn.missing();
    expect(turn.forcing).toBe(true);
    turn.outcome();
    expect(turn.forcing).toBe(false);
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
  it("carries the schema in its description and takes any object", async () => {
    const output = await StructuredOutput.from({ type: "json_schema", schema: PERSON });
    if (!(output instanceof StructuredOutput)) throw new Error(output.problem);
    expect(output.tool.name).toBe("StructuredOutput");
    expect(output.tool.description).toContain('"required": [\n    "name",\n    "age"\n  ]');
    expect(output.tool.description).toContain("Schema (JSON Schema draft-07):");
    expect(output.tool.inputSchema).toMatchObject({ type: "object", additionalProperties: true });
    expect(await StructuredOutput.from({ type: "text", schema: PERSON } as never)).toEqual({
      problem: 'the type must be "json_schema".',
    });
  });

  it("names the draft the answers are checked with", async () => {
    const output = await StructuredOutput.from({
      type: "json_schema",
      schema: { $schema: "https://json-schema.org/draft/2020-12/schema", ...PERSON },
    });
    if (!(output instanceof StructuredOutput)) throw new Error(output.problem);
    expect(output.tool.description).toContain("Schema (JSON Schema 2020-12):");
  });

  it("offers the schema as the parameters for constrained decoding when it is in the subset", async () => {
    const inside = await StructuredOutput.from({ type: "json_schema", schema: PERSON });
    if (!(inside instanceof StructuredOutput)) throw new Error(inside.problem);
    // `format` is dropped: the check ignores it, and the grammar would not.
    expect(inside.tool.requestSchema).toEqual({
      type: "object",
      properties: {
        name: { type: "string" },
        age: { type: "integer", minimum: 0 },
        email: { type: "string" },
      },
      required: ["name", "age"],
      additionalProperties: false,
    });
    const outside = await StructuredOutput.from({
      type: "json_schema",
      schema: { ...PERSON, properties: { name: { type: "string", pattern: "^[A-Z]" } } },
    });
    if (!(outside instanceof StructuredOutput)) throw new Error(outside.problem);
    expect(outside.tool.requestSchema).toBeUndefined();
  });
});
