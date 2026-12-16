/**
 * Phase 6, milestone 12: each of the person's limits stops a run, on the engine's clock moved by
 * the test, and the report names the limit.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { askIn, reportOf, runBecomes, startRuns, stateOf } from "./__fixtures__/runs.ts";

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

  it("does not count the time a subagent's ask waits on the person (second look)", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { minutesPerRun: 30 } });
    h.mock.addLane("helper", {
      match: { lastUser: "HELPER-JOB" },
      replies: [
        toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
        text("Helper done."),
      ],
    });
    h.mock.addReplies(
      toolCall("Agent", { description: "Write it", prompt: "HELPER-JOB write out.md" }),
      text("Done."),
    );
    const sent = await h.engine.runner.send(rex, "Go.");
    const waiting = await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "waiting");
    const held = h.engine.runner.session(waiting.sessionId as string);
    // The person takes 45 minutes to answer the helper's ask, within the wait of 60.
    h.advanceClock(45 * MINUTE);
    const [ask] = held?.pending() ?? [];
    if (ask?.kind !== "permission") throw new Error("The helper's ask was not raised in the run.");
    held?.respondPermission(ask.request.requestId, { behavior: "allow", scope: "once" });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "finished", answer: "Done." });
    expect(line.report.workMs).toBeLessThan(MINUTE);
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

  it("stops a run at the day's minutes; the next message waits for tomorrow (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { minutesPerDay: 3 } });
    h.mock.addReplies(endless, text("Next day."));
    const first = await h.engine.runner.send(rex, "Work on this.");
    await requests(1);
    h.advanceClock(4 * MINUTE);
    const stopped = await reportOf(h, rex, first.runId);
    expect(stopped.report).toMatchObject({ outcome: "limit", limit: "minutesPerDay" });

    // The day's minutes are spent: the next message is kept, and the dawg says why.
    const second = await h.engine.runner.send(rex, "And this.");
    await vi.waitFor(async () =>
      expect((await stateOf(h, rex))?.stateDetail).toContain("At today's limit of 3 minutes"),
    );
    expect((await h.engine.runner.runs(rex))[0]).toMatchObject({
      runId: second.runId,
      status: "queued",
    });
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(1);
    h.advanceClock(24 * 60 * MINUTE);
    expect((await reportOf(h, rex, second.runId)).report).toMatchObject({
      outcome: "finished",
      answer: "Next day.",
    });
  });

  it("starts no more runs than the day allows; the rest wait for tomorrow (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { runsPerDay: 1 } });
    h.mock.addReplies(text("First."), text("Next day."));
    const first = await h.engine.runner.send(rex, "One.");
    expect((await reportOf(h, rex, first.runId)).report.outcome).toBe("finished");
    const second = await h.engine.runner.send(rex, "Two.");
    await vi.waitFor(async () =>
      expect(await stateOf(h, rex)).toMatchObject({
        state: "resting",
        stateDetail: "At today's limit of 1 run: its messages wait until tomorrow",
      }),
    );
    expect((await h.engine.runner.runs(rex))[0]?.status).toBe("queued");
    h.advanceClock(24 * 60 * MINUTE);
    expect((await reportOf(h, rex, second.runId)).report).toMatchObject({
      outcome: "finished",
      answer: "Next day.",
    });
  });

  it("keeps a message while the home holds more than its limit, and runs it once there is room (review)", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { homeBytes: 1000 } });
    await mkdir(h.of(rex, "home"), { recursive: true });
    await writeFile(h.of(rex, "home", "big.bin"), Buffer.alloc(64 * 1024, 1));
    h.mock.addReplies(text("Tidied."));
    const sent = await h.engine.runner.send(rex, "Tidy up.");
    await vi.waitFor(async () =>
      expect((await stateOf(h, rex))?.stateDetail).toContain("no room in its home"),
    );
    expect((await stateOf(h, rex))?.state).toBe("needs-you");
    expect(h.mock.chatRequests).toHaveLength(0);
    await rm(h.of(rex, "home", "big.bin"));
    expect((await reportOf(h, rex, sent.runId)).report.answer).toBe("Tidied.");
  });

  it("counts a home with more in it than a walk measures as full (review)", async () => {
    h = await startRuns({ homeWalk: { entries: 5, ms: 60_000 } });
    const rex = await h.make();
    await mkdir(h.of(rex, "home"), { recursive: true });
    for (let i = 0; i < 10; i += 1) await writeFile(h.of(rex, "home", `f${i}`), "");
    await h.engine.runner.send(rex, "Work.");
    await vi.waitFor(async () =>
      expect((await stateOf(h, rex))?.stateDetail).toContain("more than 5 files and folders"),
    );
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  it("says when a run leaves its home over the limit, and what it changed there", async () => {
    h = await startRuns({ homeWalk: { entries: 20, ms: 60_000 } });
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { budgets: { homeBytes: 4096 } });
    h.mock.addReplies(
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Done."),
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Done again."),
    );
    // While its ask waits, its home fills, as a command of its own would fill it.
    const sent = await h.engine.runner.send(rex, "Make a big file.");
    const waiting = await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "waiting");
    await writeFile(h.of(rex, "home", "big.bin"), Buffer.alloc(64 * 1024, 1));
    const asked = await askIn(h, waiting.sessionId as string);
    const { requestId } = (asked.payload as unknown as { request: PermissionRequest }).request;
    h.engine.runner.session(waiting.sessionId as string)?.respondPermission(requestId, {
      behavior: "deny",
    });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report.files).toEqual({ changed: ["big.bin"], more: 0 });
    expect(line.report.outcome).toBe("needs-you");
    expect(line.report.why).toContain("No run starts until there is room");

    // Review: one that leaves more in its home than a walk measures says so, as full.
    await rm(h.of(rex, "home", "big.bin"));
    const next = await h.engine.runner.send(rex, "Make many files.");
    const again = await runBecomes(h.engine, rex, next.runId, (run) => run.status === "waiting");
    for (let i = 0; i < 30; i += 1) await writeFile(h.of(rex, "home", `f${i}`), "");
    const second = await askIn(h, again.sessionId as string);
    const ask = (second.payload as unknown as { request: PermissionRequest }).request;
    h.engine.runner.session(again.sessionId as string)?.respondPermission(ask.requestId, {
      behavior: "deny",
    });
    const full = await reportOf(h, rex, next.runId);
    expect(full.report).toMatchObject({ outcome: "needs-you", files: null });
    expect(full.report.why).toContain("more than 20 files and folders");
  });
});
