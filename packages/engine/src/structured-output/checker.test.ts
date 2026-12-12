/**
 * The checker's worker thread (round 8): checks never hold the engine's thread, a job past its
 * time stops the worker, a job past the worker's memory stops it too, and a new worker takes the
 * next job.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { outputChecker, outputCheckWorkerEntry, setOutputCheckWorker } from "./checker.ts";
import { compileOutputSchema, type OutputSchema } from "./schema.ts";

/** Compiles one schema, checks one good answer, prints "checked" and does nothing more. */
const ONE_CHECK = fileURLToPath(new URL("./__fixtures__/one-check.ts", import.meta.url));

async function compiled(schema: Record<string, unknown>): Promise<OutputSchema> {
  const result = await compileOutputSchema(schema);
  if (!result.ok) throw new Error(result.problem);
  return result.schema;
}

/** The longest the event loop went without a turn while `work` ran. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const tick = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 10);
  try {
    await work();
  } finally {
    clearInterval(tick);
  }
  return Math.max(longest, performance.now() - last);
}

afterEach(async () => {
  await outputChecker().setLimits(null);
});

describe("the checker's worker", () => {
  it("is the file beside the checker, from source", () => {
    const entry = outputCheckWorkerEntry();
    expect(path.basename(entry)).toBe("check-worker.ts");
    expect(existsSync(entry)).toBe(true);
  });

  it("stops a pattern that backtracks without end, while the engine's thread goes on", async () => {
    const schema = await compiled({
      type: "object",
      properties: { word: { type: "string", pattern: "^(a+)+$" } },
    });
    let other = Number.NaN;
    const stall = await longestStall(async () => {
      const slow = schema.check({ word: `${"a".repeat(40)}!` });
      // Something else the engine does meanwhile answers at once.
      const started = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      other = performance.now() - started;
      const result = await slow;
      expect(result.ok ? [] : result.problems).toEqual([
        expect.stringMatching(/took longer than 1 second/),
      ]);
    });
    expect(other).toBeLessThan(250);
    // Before round 8 the check held the thread for the whole second.
    expect(stall).toBeLessThan(400);
  });

  it("stops a check that needs more memory than the worker has, and the next works", async () => {
    // A small heap for this test, with room on both sides: a new worker loads and compiles in
    // about 11 MB, and this answer, with all 480,000 of its problems listed, needs over 64 MB.
    // (A 12 MB heap and an answer that needed about 16 MB left a new worker too little room: on a
    // Linux runner the next check found that the checker could not start.)
    await outputChecker().setLimits({ maxOldGenerationSizeMb: 24, maxYoungGenerationSizeMb: 4 });
    const schema = await compiled({
      type: "object",
      properties: {
        // Four problems for each "x": not an integer, too short, too long, and not "y".
        rows: {
          type: "array",
          items: { type: "integer", minLength: 2, maxLength: 0, pattern: "^y$" },
        },
      },
    });
    const rows = Array.from({ length: 120_000 }, () => "x");
    const heap = process.memoryUsage().heapUsed;
    const huge = await schema.check({ rows });
    expect(huge.ok ? [] : huge.problems).toEqual([
      expect.stringMatching(
        /^The answer could not be checked: checking it needed more memory than the checker is allowed\./,
      ),
    ]);
    // The engine's heap did not take the problems in (480,000 error objects).
    expect(process.memoryUsage().heapUsed - heap).toBeLessThan(40 * 1024 * 1024);
    expect(await schema.check({ rows: [1] })).toEqual({
      ok: true,
      value: { rows: [1] },
      ms: expect.any(Number),
    });
  });

  it("lists a huge failing answer's problems briefly, with the usual limits", async () => {
    const schema = await compiled({
      type: "object",
      properties: { rows: { type: "array", items: { type: "integer" } } },
    });
    const result = await schema.check({ rows: Array.from({ length: 100_000 }, () => "x") });
    const problems = result.ok ? [] : result.problems;
    expect(problems).toHaveLength(21);
    expect(problems[20]).toBe("... and 99,980 more.");
  });

  it("refuses a schema when the worker cannot start, saying so", async () => {
    setOutputCheckWorker(path.join(path.dirname(outputCheckWorkerEntry()), "no-such-worker.js"));
    try {
      await outputChecker().stop();
      const result = await compileOutputSchema({
        type: "object",
        properties: { never: { type: "string", description: "compiled nowhere" } },
      });
      expect(result).toEqual({
        ok: false,
        problem: expect.stringMatching(/^it could not be compiled: the checker stopped \(/),
      });
    } finally {
      setOutputCheckWorker(path.join(import.meta.dirname, "check-worker.ts"));
      await outputChecker().stop();
    }
  });

  // Round 8 review fix: before it, reading the worker's piped output kept a process that had
  // finished alive until the worker was let go, a minute later.
  it("never keeps a process alive: one that checked an answer ends on its own", async () => {
    const child = spawn(process.execPath, [ONE_CHECK], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let checkedAt: number | null = null;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
      if (checkedAt === null && out.includes("checked")) checkedAt = performance.now();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      err += chunk;
    });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const endedAfterMs = checkedAt === null ? null : performance.now() - checkedAt;
    expect({ code, out, err }).toEqual({ code: 0, out: "checked\n", err: "" });
    // The worker is let go after 60 s idle; well under that means it held nothing open.
    expect(endedAfterMs).toBeLessThan(15_000);
  }, 45_000);
});
