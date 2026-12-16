/**
 * Phase 6, milestone 12: what starts when. One run per dawg; across dawgs as many as the model's
 * background room, a run waiting on the person holding none of it; a paused dawg, or "Pause all",
 * starts nothing; the person stops a run at work or one still in the inbox.
 */
import path from "node:path";
import { type ScriptReply, text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { laneFor } from "./__fixtures__/handoffs.ts";
import { askIn, reportOf, runBecomes, startRuns } from "./__fixtures__/runs.ts";
import { RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const endless: ScriptReply = { text: "Working", fault: { type: "stall", afterEvents: 1 } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

async function two() {
  const rex = await h.make({ name: "Rex" });
  const scout = await h.make({ name: "Scout", role: "Scout", description: "Finds things." });
  return { rex, scout };
}

async function stateOf(id: string) {
  const { dawgs } = await h.engine.dawgs.list();
  return dawgs.find((dawg) => dawg.id === id);
}

describe("one dawg", () => {
  it("runs one message at a time, in order; the person stops one at work or still waiting", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies(endless, text("The second."));
    const first = await h.engine.runner.send(rex, "First.");
    const second = await h.engine.runner.send(rex, "Second.");
    const third = await h.engine.runner.send(rex, "Third.");
    await runBecomes(h.engine, rex, first.runId, (run) => run.status === "working");
    await settle();
    const listed = await h.engine.runner.runs(rex);
    expect(listed.map((run) => [run.runId, run.status])).toEqual([
      [third.runId, "queued"],
      [second.runId, "queued"],
      [first.runId, "working"],
    ]);

    // Taken out of the inbox before it starts: it ends stopped, and never runs.
    expect(await h.engine.runner.stop(rex, third.runId)).toBe(true);
    const gone = await reportOf(h, rex, third.runId);
    expect(gone).toMatchObject({ sessionId: null, startedAt: null });
    expect(gone.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedBeforeStart });

    // Stopped at work: its turn ends, and the next one starts.
    expect(await h.engine.runner.stop(rex, first.runId)).toBe(true);
    expect((await reportOf(h, rex, first.runId)).report).toMatchObject({
      outcome: "stopped",
      why: RUNS.stoppedByPerson,
    });
    expect((await reportOf(h, rex, second.runId)).report.answer).toBe("The second.");
    expect(await h.engine.runner.stop(rex, second.runId)).toBe(false);
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(2);
  });

  it("starts nothing while it is paused, and its messages wait", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.dawgs.store.update(rex, { paused: true });
    h.mock.addReplies(text("Back to work."));
    const sent = await h.engine.runner.send(rex, "When you can.");
    await settle();
    expect((await h.engine.runner.runs(rex))[0]?.status).toBe("queued");
    expect(h.mock.chatRequests).toHaveLength(0);
    await h.engine.dawgs.store.update(rex, { paused: false });
    expect((await reportOf(h, rex, sent.runId)).report.answer).toBe("Back to work.");
  });

  it("starts nothing for any dawg under Pause all, and says so on the roster", async () => {
    h = await startRuns();
    const { rex, scout } = await two();
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    laneFor(h, "rex", "rex", text("Rex is back."));
    laneFor(h, "scout", "scout", text("Scout is back."));
    const forRex = await h.engine.runner.send(rex, "When you can.");
    const forScout = await h.engine.runner.send(scout, "You too.");
    await settle();
    expect(h.mock.chatRequests).toHaveLength(0);
    expect(await stateOf(rex)).toMatchObject({ state: "paused", stateDetail: RUNS.allPaused });
    await h.engine.dawgs.store.setSettings({ pauseAll: false });
    expect((await reportOf(h, rex, forRex.runId)).report.answer).toBe("Rex is back.");
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout is back.");
    expect((await stateOf(rex))?.state).toBe("resting");
  });
});

describe("across dawgs", () => {
  it("runs as many at once as there is room on the model, the others waiting for it", async () => {
    h = await startRuns({ slots: 1 });
    const { rex, scout } = await two();
    laneFor(h, "rex", "rex", endless);
    laneFor(h, "scout", "scout", text("Scout's answer."));
    const forRex = await h.engine.runner.send(rex, "Long work.");
    await runBecomes(h.engine, rex, forRex.runId, (run) => run.status === "working");
    const forScout = await h.engine.runner.send(scout, "Short work.");
    await settle();
    expect((await h.engine.runner.runs(scout))[0]?.status).toBe("queued");
    expect(await stateOf(scout)).toMatchObject({ state: "waiting-for-model" });
    await h.engine.runner.stop(rex, forRex.runId);
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout's answer.");
  });

  it("with room for two, runs two at once", async () => {
    h = await startRuns({ slots: 2 });
    const { rex, scout } = await two();
    laneFor(h, "rex", "rex", endless);
    laneFor(h, "scout", "scout", endless);
    const forRex = await h.engine.runner.send(rex, "Long work.");
    const forScout = await h.engine.runner.send(scout, "Long work too.");
    await runBecomes(h.engine, rex, forRex.runId, (run) => run.status === "working");
    await runBecomes(h.engine, scout, forScout.runId, (run) => run.status === "working");
    await h.engine.runner.stop(rex, forRex.runId);
    await h.engine.runner.stop(scout, forScout.runId);
  });

  it("keeps the room of a run that waits while its subagent works (review)", async () => {
    h = await startRuns({ slots: 1 });
    const { rex, scout } = await two();
    h.mock.addLane("helper", { match: { lastUser: "HELPER-JOB" }, replies: [endless] });
    laneFor(
      h,
      "rex",
      "rex",
      toolCall("Agent", { description: "Heavy", prompt: "HELPER-JOB", run_in_background: true }),
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Rex is done."),
    );
    laneFor(h, "scout", "scout", text("Scout's answer."));
    const forRex = await h.engine.runner.send(rex, "Work beside.");
    await runBecomes(h.engine, rex, forRex.runId, (run) => run.status === "waiting");
    await vi.waitFor(() =>
      expect(h.mock.chatRequests.filter((r) => r.lane === "helper")).toHaveLength(1),
    );
    const forScout = await h.engine.runner.send(scout, "Short work.");
    // Several looks go by: Scout's message waits for the room Rex's helper holds.
    await vi.waitFor(async () =>
      expect(await stateOf(scout)).toMatchObject({ state: "waiting-for-model" }),
    );
    expect((await h.engine.runner.runs(scout))[0]?.status).toBe("queued");
    await h.engine.runner.stop(rex, forRex.runId);
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout's answer.");
  });

  it("gives the room of a run that waits on the person to another dawg's", async () => {
    h = await startRuns({ slots: 1 });
    const { rex, scout } = await two();
    laneFor(
      h,
      "rex",
      "rex",
      toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
      text("Rex wrote it."),
    );
    laneFor(h, "scout", "scout", text("Scout's answer."));
    const forRex = await h.engine.runner.send(rex, "Write out.md in the project.");
    const waiting = await runBecomes(
      h.engine,
      rex,
      forRex.runId,
      (run) => run.status === "waiting",
    );
    const forScout = await h.engine.runner.send(scout, "Short work.");
    expect((await reportOf(h, scout, forScout.runId)).report.answer).toBe("Scout's answer.");

    const asked = await askIn(h, waiting.sessionId as string);
    const { requestId } = (asked.payload as unknown as { request: PermissionRequest }).request;
    h.engine.runner
      .session(waiting.sessionId as string)
      ?.respondPermission(requestId, { behavior: "deny", message: "Not today." });
    expect((await reportOf(h, rex, forRex.runId)).report).toMatchObject({
      outcome: "finished",
      unanswered: [],
    });
  });
});
