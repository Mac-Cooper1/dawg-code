/**
 * Phase 6, milestone 12: each of the person's limits stops a run, on the engine's clock moved by
 * the test, and the report names the limit.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const MINUTE = 60_000;
/** A reply that never ends: the run is at work with the model until it is stopped. */
const endless = { text: "Working on it", fault: { type: "stall" as const, afterEvents: 1 } };

/** Waits until the model has been sent this many conversation requests. */
async function requests(count: number): Promise<void> {
  const until = Date.now() + 10_000;
  while (h.mock.chatRequests.filter((r) => r.lane === "main").length < count) {
    if (Date.now() > until) throw new Error("the model was not asked");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("a run's budgets", () => {
  it("stops a run at its minutes of work, by the clock", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { minutesPerRun: 5 } });
    h.mock.addReplies(endless);
    const sent = await h.engine.runner.send(rex, "Work on this for a long time.");
    await requests(1);
    h.advanceClock(4 * MINUTE);
    // Under its limit, it works on.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await h.engine.runner.runs(rex))[0]?.status).toBe("working");
    h.advanceClock(2 * MINUTE);
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "limit", limit: "minutesPerRun" });
    expect(line.report.why).toContain("5 minutes of work in a run");
    expect(line.report.workMs).toBeGreaterThan(5 * MINUTE);
  });

  it("counts the work of a background subagent while the run's ask waits (review)", async () => {
    h = await startRuns({ waitMs: 60 * MINUTE });
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { minutesPerRun: 30 } });
    h.mock.addLane("helper", { match: { lastUser: "HELPER-JOB" }, replies: [endless] });
    h.mock.addReplies(
      toolCall("Agent", {
        description: "Heavy job",
        prompt: "HELPER-JOB grind for hours",
        run_in_background: true,
      }),
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Done within the limit."),
    );
    const sent = await h.engine.runner.send(rex, "Go.");
    await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "waiting");
    await vi.waitFor(() =>
      expect(h.mock.chatRequests.filter((r) => r.lane === "helper")).toHaveLength(1),
    );
    h.advanceClock(31 * MINUTE);
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "limit", limit: "minutesPerRun" });
  });

  it("stops a run at its tokens", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { tokensPerRun: 1000 } });
    h.mock.addReplies(
      {
        ...toolCall("Glob", { pattern: "*.md" }),
        usage: { promptTokens: 1500, completionTokens: 20, cachedTokens: 0 },
      },
      text("Never sent."),
    );
    const sent = await h.engine.runner.send(rex, "Read everything.");
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "limit", limit: "tokensPerRun", tokens: 1520 });
    expect(line.report.why).toContain("1,000 tokens");
  });

  it("counts cached tokens as free", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { tokensPerRun: 1000 } });
    h.mock.addReplies({
      text: "Done.",
      usage: { promptTokens: 1500, completionTokens: 20, cachedTokens: 1200 },
    });
    const sent = await h.engine.runner.send(rex, "Read it again.");
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "finished", tokens: 320 });
  });

  it("stops a run at the day's minutes, and starts none more that day", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { minutesPerDay: 3 } });
    h.mock.addReplies(endless);
    const first = await h.engine.runner.send(rex, "Work on this.");
    await requests(1);
    h.advanceClock(4 * MINUTE);
    const stopped = await reportOf(h, rex, first.runId);
    expect(stopped.report).toMatchObject({ outcome: "limit", limit: "minutesPerDay" });

    // The day's minutes are spent: the next run does not start, and says why.
    const second = await h.engine.runner.send(rex, "And this.");
    const refused = await reportOf(h, rex, second.runId);
    expect(refused).toMatchObject({ startedAt: null, sessionId: null });
    expect(refused.report).toMatchObject({ outcome: "limit", limit: "minutesPerDay" });
    expect(refused.report.why).toContain("tomorrow");
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(1);
  });

  it("starts no more runs than the day allows, and starts again the next day", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { runsPerDay: 1 } });
    h.mock.addReplies(text("First."), text("Next day."));
    const first = await h.engine.runner.send(rex, "One.");
    expect((await reportOf(h, rex, first.runId)).report.outcome).toBe("finished");
    const second = await h.engine.runner.send(rex, "Two.");
    const refused = await reportOf(h, rex, second.runId);
    expect(refused.report).toMatchObject({ outcome: "limit", limit: "runsPerDay" });
    expect(refused.report.why).toContain("its 1 run today");

    h.advanceClock(24 * 60 * MINUTE);
    const third = await h.engine.runner.send(rex, "Three.");
    expect((await reportOf(h, rex, third.runId)).report).toMatchObject({
      outcome: "finished",
      answer: "Next day.",
    });
  });

  it("starts no run while the home holds more than its limit", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { homeBytes: 1000 } });
    await mkdir(h.of(rex, "home"), { recursive: true });
    await writeFile(h.of(rex, "home", "big.bin"), Buffer.alloc(64 * 1024, 1));
    const sent = await h.engine.runner.send(rex, "Tidy up.");
    const line = await reportOf(h, rex, sent.runId);
    expect(line.sessionId).toBeNull();
    expect(line.report).toMatchObject({ outcome: "limit", limit: "homeBytes" });
    expect(line.report.homeBytes).toBeGreaterThanOrEqual(64 * 1024);
    expect(line.report.why).toContain("over its limit of 1000 bytes");
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  it("says when a run leaves its home over the limit, and what it changed there", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { homeBytes: 4096 } });
    // A slow answer: the run is at work while its home fills, as a command of its own would fill it.
    h.mock.addReplies({ text: "Done.", pacing: { firstEventDelayMs: 1500 } });
    const sent = await h.engine.runner.send(rex, "Make a big file.");
    await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "working");
    await writeFile(h.of(rex, "home", "big.bin"), Buffer.alloc(64 * 1024, 1));
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report.files).toEqual({ changed: ["big.bin"], more: 0 });
    expect(line.report.outcome).toBe("needs-you");
    expect(line.report.why).toContain("No run starts until there is room");
  });
});
