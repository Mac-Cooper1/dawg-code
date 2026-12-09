/**
 * Structured output (round 7 follow-up): a session opened with an `outputFormat` owes every turn
 * an answer through the StructuredOutput tool, checked against the schema.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall, toolCalls } from "@dawg/mock-model";
import type { OutputFormat } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, historyProblems, startHarness } from "./__fixtures__/harness.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const FORMAT: OutputFormat = {
  type: "json_schema",
  schema: {
    type: "object",
    properties: { name: { type: "string" }, legs: { type: "integer", minimum: 0 } },
    required: ["name", "legs"],
  },
};

const ASKED = [{ type: "text" as const, text: "Describe a dog." }];

function lastRequestText(harness: Harness): string {
  return JSON.stringify(harness.mock.messages(-1));
}

describe("structured output", () => {
  it("records a valid answer and ends the turn there", async () => {
    h = await startHarness({
      script: [
        toolCall("Read", { file_path: "dog.txt" }),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }, { text: "Here it is." }),
      ],
      files: { "dog.txt": "Rex has four legs.\n" },
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    expect(session.prefix.tools.at(-1)?.name).toBe("StructuredOutput");
    const outcome = await session.run({ content: ASKED });

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.error).toBeNull();
    expect(outcome.structuredOutput).toEqual({
      output: { name: "Rex", legs: 4 },
      rejected: 0,
      limitReached: false,
    });
    expect(h.ofType(session.id, "turn.finished")[0]?.payload).toMatchObject({
      stopReason: "completed",
      finalText: "Here it is.",
      structuredOutput: { output: { name: "Rex", legs: 4 }, rejected: 0, limitReached: false },
    });
    // No request after the accepted answer.
    expect(h.mock.chatRequests).toHaveLength(2);
    type Tools = { tools?: { function: { name: string; description: string } }[] };
    const tools = (h.mock.chatRequests[0]?.body as Tools | undefined)?.tools ?? [];
    const offered = tools.find((t) => t.function.name === "StructuredOutput");
    expect(offered?.function.description).toContain("Schema (JSON Schema draft-07):");
    expect(offered?.function.description).toContain('"legs"');
    expect(historyProblems(session.view)).toEqual([]);
    expect(h.problems).toEqual([]);
  });

  it("sends a mismatch back with what is wrong, then takes a corrected answer", async () => {
    h = await startHarness({
      script: [
        toolCall("StructuredOutput", { name: "Rex", legs: "four" }),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.structuredOutput).toEqual({
      output: { name: "Rex", legs: 4 },
      rejected: 1,
      limitReached: false,
    });
    const results = h.ofType(session.id, "tool.finished").map((e) => e.payload.outcome);
    expect(results).toEqual(["error", "success"]);
    expect(lastRequestText(h)).toContain(
      "The answer does not match the schema, so it was not recorded:",
    );
    expect(lastRequestText(h)).toContain("/legs: must be integer");
    expect(h.mock.chatRequests).toHaveLength(2);
    expect(h.problems).toEqual([]);
  });

  it("asks again when a reply ends without the call", async () => {
    h = await startHarness({
      script: [
        text("Rex, a dog with four legs."),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.structuredOutput).toMatchObject({
      output: { name: "Rex", legs: 4 },
      rejected: 1,
    });
    expect(lastRequestText(h)).toContain(
      "This turn is not finished: its answer has to come as a StructuredOutput call.",
    );
    expect(historyProblems(session.view)).toEqual([]);
  });

  it("ends the turn in error when the attempts run out", async () => {
    h = await startHarness({
      files: {
        ".dawg/settings.json": JSON.stringify({ env: { MAX_STRUCTURED_OUTPUT_RETRIES: "2" } }),
      },
      script: [toolCall("StructuredOutput", { name: "Rex" }), text("I cannot say how many legs.")],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    expect(outcome.stopReason).toBe("error");
    expect(outcome.error).toMatchObject({
      kind: "invalid_model_output",
      message:
        "The model gave no answer that matches the output schema in 2 attempts (MAX_STRUCTURED_OUTPUT_RETRIES).",
      detail: "Last attempt: The reply ended without calling it.",
    });
    expect(outcome.structuredOutput).toEqual({ rejected: 2, limitReached: true });
    expect(h.ofType(session.id, "turn.finished")[0]?.payload).toMatchObject({
      stopReason: "error",
      structuredOutput: { rejected: 2, limitReached: true },
    });
    expect(h.mock.chatRequests).toHaveLength(2);
    expect(historyProblems(session.view)).toEqual([]);
    expect(h.problems).toEqual([]);

    // The next turn starts with its attempts whole.
    h.mock.addReplies(toolCall("StructuredOutput", { name: "Rex", legs: 4 }));
    const next = await session.run({ content: ASKED });
    expect(next.structuredOutput).toEqual({
      output: { name: "Rex", legs: 4 },
      rejected: 0,
      limitReached: false,
    });
  });

  it("runs Stop hooks once the answer is in, and takes a later answer when they keep the turn going", async () => {
    h = await startHarness({
      script: [
        text("Rex."),
        toolCall("StructuredOutput", { name: "Rex", legs: 3 }),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const marker = path.join(h.root, "stopped-once");
    const log = path.join(h.root, "stop-log");
    const hook = `echo stop >> ${log}; [ -f ${marker} ] || { touch ${marker}; echo 'Count the legs again.' >&2; exit 2; }`;
    await mkdir(path.join(h.home, ".dawg"), { recursive: true });
    await writeFile(
      path.join(h.home, ".dawg", "settings.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: hook }] }] } }),
    );
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    expect(outcome.stopReason).toBe("completed");
    expect(outcome.structuredOutput).toEqual({
      output: { name: "Rex", legs: 4 },
      rejected: 1,
      limitReached: false,
    });
    // Not when the reply without the call was asked again: only when the turn would end.
    expect((await readFile(log, "utf8")).trim().split("\n")).toEqual(["stop", "stop"]);
    expect(lastRequestText(h)).toContain("Count the legs again.");
    expect(h.mock.chatRequests).toHaveLength(3);
    expect(historyProblems(session.view)).toEqual([]);
  });

  it("refuses an answer that is huge or nested too deeply", async () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 100; i += 1) deep = { a: deep };
    h = await startHarness({
      script: [
        // In large pieces: the mock's default ones would make this slow.
        toolCall(
          "StructuredOutput",
          { name: "x".repeat(510_000), legs: 4 },
          { pacing: { chunkSize: 100_000 } },
        ),
        toolCall("StructuredOutput", { name: "Rex", legs: 4, extra: deep }),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
      ],
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });

    expect(outcome.structuredOutput).toEqual({
      output: { name: "Rex", legs: 4 },
      rejected: 2,
      limitReached: false,
    });
    const results = h
      .ofType(session.id, "tool.finished")
      .map((e) => JSON.stringify(e.payload.content));
    expect(results[0]).toContain("over the limit of 500,000");
    expect(results[1]).toContain("The answer is nested more than 64 levels deep.");
    expect(historyProblems(session.view)).toEqual([]);
  });

  it("checks one answer per reply, in the checker's thread, so slow calls never hold the engine", async () => {
    // Review fix: each call was checked, a second each, holding the engine's thread for N seconds.
    // Round 8: the one check runs in the checker's worker, so the thread is not held at all.
    const slow = `${"a".repeat(40)}!`;
    h = await startHarness({
      script: [
        toolCalls(
          Array.from({ length: 8 }, () => ({ name: "StructuredOutput", arguments: { s: slow } })),
        ),
        text("never reached"),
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
    let last = performance.now();
    let longestStall = 0;
    const tick = setInterval(() => {
      const now = performance.now();
      longestStall = Math.max(longestStall, now - last);
      last = now;
    }, 20);
    const started = performance.now();
    const outcome = await session.run({ content: ASKED });
    const took = performance.now() - started;
    clearInterval(tick);

    // Eight seconds before; one check of a second now (with room for a loaded machine).
    expect(took).toBeLessThan(4_000);
    expect(longestStall).toBeLessThan(600);
    expect(outcome.stopReason).toBe("error");
    expect(outcome.structuredOutput).toEqual({ rejected: 8, limitReached: true });
    const results = h
      .ofType(session.id, "tool.finished")
      .map((e) => JSON.stringify(e.payload.content));
    expect(results).toHaveLength(8);
    expect(results.filter((r) => r.includes("took longer than 1 second"))).toHaveLength(1);
    expect(
      results.filter((r) => r.includes("Only one StructuredOutput call is checked per reply")),
    ).toHaveLength(7);
    expect(h.mock.chatRequests).toHaveLength(1);
    expect(historyProblems(session.view)).toEqual([]);
  });

  it("refuses a schema that does not compile before the session opens", async () => {
    h = await startHarness({ script: [] });
    const open = (schema: Record<string, unknown>) =>
      h?.engine.createSession({ cwd: h.project, outputFormat: { type: "json_schema", schema } });
    await expect(
      open({ type: "object", properties: { a: { type: "strng" } } }),
    ).rejects.toMatchObject({
      code: "InvalidParams",
      message: expect.stringMatching(
        /^The output schema \(outputFormat\) cannot be used: schema is invalid: data\/properties\/a\/type must be equal to one of the allowed values/,
      ),
    });
    // Round 8: 2019-09 and 2020-12 are taken; draft-04 is not.
    await expect(
      open({ $schema: "http://json-schema.org/draft-04/schema#", type: "object" }),
    ).rejects.toMatchObject({
      code: "InvalidParams",
      message: expect.stringContaining(
        '$schema names "http://json-schema.org/draft-04/schema#", which is not a draft answers can be checked with',
      ),
    });
    await expect(open({ type: "object", $async: true })).rejects.toMatchObject({
      code: "InvalidParams",
      message: expect.stringContaining("it sets $async"),
    });
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  it("keeps the schema of an open session, and takes one when a closed session opens again", async () => {
    h = await startHarness({ script: [toolCall("StructuredOutput", { name: "Rex", legs: 4 })] });
    const session = await h.engine.createSession({ cwd: h.project });
    expect(session.prefix.tools.some((t) => t.name === "StructuredOutput")).toBe(false);
    await expect(
      h.engine.resumeSession(session.id, { outputFormat: FORMAT }),
    ).rejects.toMatchObject({
      code: "InvalidState",
    });
    await session.close();
    const again = await h.engine.resumeSession(session.id, { outputFormat: FORMAT });
    const outcome = await again.run({ content: ASKED });
    expect(outcome.structuredOutput?.output).toEqual({ name: "Rex", legs: 4 });
    // `/clear` opens a session in its place that owes answers in the same shape.
    const cleared = await h.engine.clearSession(again.id);
    expect(cleared.outputFormat).toEqual(FORMAT);
    expect(cleared.prefix.tools.at(-1)?.name).toBe("StructuredOutput");
  });

  it("never gives a subagent the tool, nor asks it for an answer", async () => {
    h = await startHarness({
      engine: { subagents: true },
      mock: { contextWindow: 200_000 },
      script: {
        lanes: {
          sub: { match: { lastUser: "TASK-SUB" }, replies: [text("The dog is Rex.")] },
          parent: {
            match: { lastUser: "Describe a dog." },
            replies: [
              toolCall("Agent", { description: "Look", prompt: "TASK-SUB" }),
              toolCall("StructuredOutput", { name: "Rex", legs: 4 }),
            ],
          },
        },
      },
    });
    const session = await h.engine.createSession({ cwd: h.project, outputFormat: FORMAT });
    const outcome = await session.run({ content: ASKED });
    expect(outcome.structuredOutput?.output).toEqual({ name: "Rex", legs: 4 });
    const toolsOf = (lane: string) =>
      h?.mock.chatRequests
        .filter((r) => r.lane === lane)
        .map((r) => (r.body as { tools?: { function: { name: string } }[] }).tools ?? [])
        .map((tools) => tools.some((t) => t.function.name === "StructuredOutput"));
    expect(toolsOf("sub")).toEqual([false]);
    expect(toolsOf("parent")).toEqual([true, true]);
  });

  it("leaves a session without a schema as it was", async () => {
    h = await startHarness({ script: [text("A dog.")] });
    const session = await h.engine.createSession({ cwd: h.project });
    const outcome = await session.run({ content: ASKED });
    expect(outcome.stopReason).toBe("completed");
    expect(outcome.structuredOutput).toBeUndefined();
    expect(h.ofType(session.id, "turn.finished")[0]?.payload).not.toHaveProperty(
      "structuredOutput",
    );
  });
});
