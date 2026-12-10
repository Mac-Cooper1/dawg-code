/**
 * Structured output, round 8: constrained decoding against the scripted model server (which
 * records each request), the fallback when the server refuses it, drafts other than 07, and the
 * checker's worker seen from a session.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { httpError, text, toolCall } from "@dawg/mock-model";
import type { OutputFormat } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, historyProblems, startHarness } from "./__fixtures__/harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const SCHEMA = {
  type: "object",
  properties: { name: { type: "string" }, legs: { type: "integer", minimum: 0 } },
  required: ["name", "legs"],
};
const FORMAT: OutputFormat = { type: "json_schema", schema: SCHEMA };
const ASKED = [{ type: "text" as const, text: "Describe a dog." }];

type Body = {
  tools?: { function: { name: string; parameters: Record<string, unknown> } }[];
  tool_choice?: unknown;
};

/** What request `n` sent: StructuredOutput's parameters and the tool_choice. */
function sent(harness: Harness, n: number) {
  const body = harness.mock.chatRequests[n]?.body as Body | undefined;
  const tool = body?.tools?.find((t) => t.function.name === "StructuredOutput");
  return { parameters: tool?.function.parameters, toolChoice: body?.tool_choice };
}

const PERMISSIVE = {
  type: "object",
  description: "The answer: an object that follows the schema in the tool's description.",
  additionalProperties: true,
};

async function eventsFile(harness: Harness, sessionId: string): Promise<string> {
  const paths = await harness.engine.store.paths(harness.project, sessionId);
  return readFile(path.join(paths.dir, "events.jsonl"), "utf8");
}

describe("constrained decoding", () => {
  it("sends the bundled runtime the schema as the parameters, and forces the call when asking again", async () => {
    h = await startHarness({
      script: [text("Rex, four legs."), toolCall("StructuredOutput", { name: "Rex", legs: 4 })],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    expect(outcome.structuredOutput).toMatchObject({ output: { name: "Rex", legs: 4 } });
    expect(sent(h, 0)).toEqual({ parameters: SCHEMA, toolChoice: undefined });
    // The request after the reply without the call.
    expect(sent(h, 1)).toEqual({ parameters: SCHEMA, toolChoice: "required" });
    expect(h.mock.chatRequests).toHaveLength(2);
    expect(h.problems).toEqual([]);
  });

  it("keeps the plain parameters for a schema outside the subset", async () => {
    h = await startHarness({ script: [toolCall("StructuredOutput", { code: "AB-12" })] });
    const session = await h.engine.createSession({
      cwd: h.project,
      outputFormat: {
        type: "json_schema",
        schema: { type: "object", properties: { code: { type: "string", pattern: "^[A-Z]+-" } } },
      },
    });
    const outcome = await session.run({ content: ASKED });
    expect(outcome.structuredOutput?.output).toEqual({ code: "AB-12" });
    expect(sent(h, 0).parameters).toEqual(PERMISSIVE);
  });

  it("sends neither to an endpoint whose handling of them is not known", async () => {
    h = await startHarness({
      mock: { kind: "remote" },
      script: [text("Rex."), toolCall("StructuredOutput", { name: "Rex", legs: 4 })],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });
    expect(outcome.structuredOutput?.output).toEqual({ name: "Rex", legs: 4 });
    expect(sent(h, 0)).toEqual({ parameters: PERMISSIVE, toolChoice: undefined });
    expect(sent(h, 1)).toEqual({ parameters: PERMISSIVE, toolChoice: undefined });
  });

  it("falls back to the plain form for the session when the server refuses the schema", async () => {
    h = await startHarness({
      script: [
        httpError(500, "JSON schema error at #/properties/legs: unsupported"),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
        text("Rex again."),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    // The turn never saw the refusal.
    expect(outcome.stopReason).toBe("completed");
    expect(outcome.structuredOutput).toEqual({
      output: { name: "Rex", legs: 4 },
      rejected: 0,
      limitReached: false,
    });
    expect(sent(h, 0).parameters).toEqual(SCHEMA);
    expect(sent(h, 1).parameters).toEqual(PERMISSIVE);
    type ErrorPayload = { turnId: string | null; error: { message: string } };
    const notices = h
      .ofType(session.id, "error")
      .map((e) => e.payload as unknown as ErrorPayload)
      .filter((p) => p.turnId === null);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.error.message).toMatch(
      /^The model server refused structured output's constrained form \(HTTP 500: JSON schema error at #\/properties\/legs: unsupported\), so this session sends the schema in the tool's description only from now on\. Answers are still checked against it\.$/,
    );
    expect(await eventsFile(h, session.id)).toContain(
      "The model server refused structured output's constrained form",
    );

    // For the rest of the session: no parameters and no forced call, without asking again.
    const next = await session.run({ content: ASKED });
    expect(next.structuredOutput?.output).toEqual({ name: "Rex", legs: 4 });
    expect(sent(h, 2)).toEqual({ parameters: PERMISSIVE, toolChoice: undefined });
    expect(sent(h, 3)).toEqual({ parameters: PERMISSIVE, toolChoice: undefined });
    expect(session.prefix.tools.at(-1)).not.toHaveProperty("requestParameters");
    expect(h.ofType(session.id, "error")).toHaveLength(1);
    expect(h.mock.chatRequests).toHaveLength(4);
    expect(historyProblems(session.view)).toEqual([]);
    expect(h.problems).toEqual([]);
  });

  it("falls back when the server refuses the forced call", async () => {
    h = await startHarness({
      script: [
        text("Rex, four legs."),
        httpError(400, "Invalid tool_choice: required"),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.structuredOutput).toMatchObject({ output: { name: "Rex", legs: 4 } });
    expect(sent(h, 1)).toEqual({ parameters: SCHEMA, toolChoice: "required" });
    expect(sent(h, 2)).toEqual({ parameters: PERMISSIVE, toolChoice: undefined });
    const errors = h.ofType(session.id, "error");
    expect(
      errors.map((e) => (e.payload as unknown as { error: { message: string } }).error.message),
    ).toEqual([expect.stringContaining("(HTTP 400: Invalid tool_choice: required)")]);
  });

  it("does not fall back for a failure that is not a refusal", async () => {
    h = await startHarness({
      script: [
        httpError(503, "Loading model"),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });
    // The loop's own retry sends the same request again.
    expect(outcome.structuredOutput?.output).toEqual({ name: "Rex", legs: 4 });
    expect(sent(h, 1).parameters).toEqual(SCHEMA);
    expect(h.ofType(session.id, "error").filter((e) => e.payload.turnId === null)).toEqual([]);
  });
});

describe("drafts other than 07", () => {
  it("checks a 2020-12 schema with $defs and unevaluatedProperties", async () => {
    const schema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      $defs: { legs: { type: "integer", minimum: 0 } },
      properties: { name: { type: "string" }, legs: { $ref: "#/$defs/legs" } },
      required: ["name", "legs"],
      unevaluatedProperties: false,
    };
    h = await startHarness({
      script: [
        toolCall("StructuredOutput", { name: "Rex", legs: 4, tail: "long" }),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const session = await h.engine.createSession({
      cwd: h.project,
      outputFormat: { type: "json_schema", schema },
    });
    const outcome = await session.run({ content: ASKED });
    expect(outcome.structuredOutput).toEqual({
      output: { name: "Rex", legs: 4 },
      rejected: 1,
      limitReached: false,
    });
    expect(JSON.stringify(h.mock.messages(-1))).toContain(
      'the answer: must NOT have unevaluated properties (\\"tail\\")',
    );
    type Tools = { tools: { function: { name: string; description: string } }[] };
    const tool = (h.mock.chatRequests[0]?.body as Tools | undefined)?.tools.find(
      (t) => t.function.name === "StructuredOutput",
    );
    expect(tool?.function.description).toContain("Schema (JSON Schema 2020-12):");
    // In the subset too: `unevaluatedProperties: false` is what the grammar does anyway.
    expect(sent(h, 0).parameters).toEqual({
      type: "object",
      properties: { name: { type: "string" }, legs: { $ref: "#/$defs/legs" } },
      required: ["name", "legs"],
      $defs: { legs: { type: "integer", minimum: 0 } },
    });
  });
});

describe("the checker's worker, seen from a session", () => {
  it("lets the engine answer while a check runs on a pattern that backtracks without end", async () => {
    h = await startHarness({
      script: [
        toolCall("StructuredOutput", { s: `${"a".repeat(40)}!` }),
        toolCall("StructuredOutput", { s: "aaa" }),
      ],
    });
    const session = await h.engine.createSession({
      cwd: h.project,
      outputFormat: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { s: { type: "string", pattern: "^(a+)+$" } },
          required: ["s"],
        },
      },
    });
    const harness = h;
    const running = session.run({ content: ASKED });
    // Once the slow check has started, another engine call answers at once.
    while (harness.ofType(session.id, "tool.started").length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const asked = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const listed = await harness.engine.listSessions({ projectDir: harness.project });
    const answeredIn = performance.now() - asked;
    expect(listed.sessions.map((s) => s.id)).toContain(session.id);
    // Before round 8 the check held the thread for a second.
    expect(answeredIn).toBeLessThan(700);

    const outcome = await running;
    expect(outcome.structuredOutput).toEqual({
      output: { s: "aaa" },
      rejected: 1,
      limitReached: false,
    });
    const results = harness
      .ofType(session.id, "tool.finished")
      .map((e) => JSON.stringify(e.payload.content));
    expect(results[0]).toContain("took longer than 1 second");
  });

  it("answers a huge failing answer with a short list", async () => {
    h = await startHarness({
      script: [
        toolCall(
          "StructuredOutput",
          { rows: Array.from({ length: 60_000 }, () => "x") },
          { pacing: { chunkSize: 100_000 } },
        ),
        toolCall("StructuredOutput", { rows: [1, 2] }),
      ],
    });
    const session = await h.engine.createSession({
      cwd: h.project,
      outputFormat: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: { rows: { type: "array", items: { type: "integer" } } },
          required: ["rows"],
        },
      },
    });
    const outcome = await session.run({ content: ASKED });
    expect(outcome.structuredOutput).toEqual({
      output: { rows: [1, 2] },
      rejected: 1,
      limitReached: false,
    });
    const first = h.ofType(session.id, "tool.finished")[0]?.payload.content;
    const lines = JSON.stringify(first).split("\\n- ");
    // The intro, 20 problems and the count of the rest.
    expect(lines).toHaveLength(22);
    expect(JSON.stringify(first)).toContain("... and 59,980 more.");
  });
});
