/**
 * Phase 6, milestone 12: a run outlives the engine that held it. One waiting on the person is let
 * go as it is and brought back by the next runner, here after a restart, with what is left of its
 * wait; one at work ends stopped. And two processes running the inboxes never both run a message.
 */
import { spawn } from "node:child_process";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { text, toolCall } from "@dawg/mock-model";
import type { PermissionRequest } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "../runtime/engine.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { laneFor, makeTeam } from "./__fixtures__/handoffs.ts";
import {
  activityOf,
  askIn,
  reportOf,
  runBecomes,
  startRuns,
  stateOf,
} from "./__fixtures__/runs.ts";
import { DawgDesk } from "./desk.ts";
import { DawgInbox } from "./inbox.ts";
import { RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const PROCESS = fileURLToPath(new URL("./__fixtures__/runner-process.ts", import.meta.url));
/** A look or a request can take more than the second `vi.waitFor` waits, on a busy machine. */
const WAIT = { timeout: 10_000 };

/** Starts an engine's runner and waits until this message's run is at work. */
async function runBefore(engine: Engine, dawgId: string, runId: string): Promise<void> {
  engine.runner.start();
  await runBecomes(engine, dawgId, runId, (run) => run.status === "working");
}

/** A run of Rex's that asks to write outside its home, and waits. */
async function waitingRun() {
  const rex = await h.make();
  h.mock.addReplies(
    toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
    text("Went on after the restart."),
  );
  const sent = await h.engine.runner.send(rex, "Write out.md in the project.");
  const waiting = await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "waiting");
  const sessionId = waiting.sessionId as string;
  const asked = await askIn(h, sessionId);
  const { requestId } = (asked.payload as unknown as { request: PermissionRequest }).request;
  return { rex, sent, sessionId, requestId };
}

describe("a run waiting on the person", () => {
  it("is let go as it is when the engine closes, and waits again after a restart", async () => {
    h = await startRuns();
    const { rex, sent, sessionId, requestId } = await waitingRun();
    await h.engine.close();
    // Nothing was reported: it waits still.
    expect(await activityOf(h, rex)).toEqual([]);

    const again = h.newEngine();
    again.runner.start();
    const back = await runBecomes(again, rex, sent.runId, (run) => run.status === "waiting");
    expect(back.sessionId).toBe(sessionId);
    const held = again.runner.session(sessionId);
    expect(
      held?.pending().map((p) => (p.kind === "permission" ? p.request.requestId : "")),
    ).toEqual([requestId]);
    held?.respondPermission(requestId, { behavior: "allow", scope: "once" });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({
      outcome: "finished",
      answer: "Went on after the restart.",
    });
    expect(line.sessionId).toBe(sessionId);
  });

  it("is refused after a restart once its wait is over, and goes on", async () => {
    h = await startRuns({ waitMs: 10 * 60_000 });
    const { rex, sent } = await waitingRun();
    await h.engine.close();
    // The wait ran out while nothing ran.
    h.advanceClock(11 * 60_000);
    const again = h.newEngine({ limits: { handoffWaitMs: 10 * 60_000 } });
    again.runner.start();
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report.outcome).toBe("needs-you");
    expect(line.report.unanswered).toHaveLength(1);
    expect(line.report.answer).toBe("Went on after the restart.");
  });
});

describe("a paused dawg's run (review)", () => {
  it("brought back after a restart keeps only its ask open, and ends at the end of its wait", async () => {
    h = await startRuns({ waitMs: 10 * 60_000 });
    const { rex, sent, sessionId } = await waitingRun();
    const before = h.mock.chatRequests.filter((r) => r.lane === "main").length;
    await h.engine.close();
    await h.engine.dawgs.store.update(rex, { paused: true });
    await h.engine.dawgs.store.setSettings({ pauseAll: true });
    h.advanceClock(11 * 60_000);
    const again = h.newEngine({ limits: { handoffWaitMs: 10 * 60_000 } });
    again.runner.start();
    const line = await reportOf(h, rex, sent.runId);
    expect(line.sessionId).toBe(sessionId);
    expect(line.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedPaused });
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(before);
  });

  it("paused while it waits, ends at the end of its wait", async () => {
    // Long enough for the pause to be written and seen first, on a busy machine.
    h = await startRuns({ waitMs: 4000 });
    const { rex, sent } = await waitingRun();
    const before = h.mock.chatRequests.filter((r) => r.lane === "main").length;
    await h.engine.dawgs.store.update(rex, { paused: true });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedPaused });
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(before);
  });

  it("paused while its first-handoff card waits, ends at the end of its wait (second look)", async () => {
    h = await startRuns({ waitMs: 4000 });
    const { rex } = await makeTeam(h);
    laneFor(
      h,
      "rex",
      "rex",
      {
        toolCalls: [
          { id: "send", name: "DawgSend", arguments: { to: "scout", message: "Find it." } },
        ],
      },
      text("Worked on while paused."),
    );
    const sent = await h.engine.runner.send(rex, "Ask Scout.");
    await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "waiting");
    const before = h.mock.chatRequests.filter((r) => r.lane === "rex").length;
    await h.engine.dawgs.store.update(rex, { paused: true });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedPaused });
    expect(h.mock.chatRequests.filter((r) => r.lane === "rex")).toHaveLength(before);
  });

  it("paused while it waits, goes on when the person answers: the answer is theirs", async () => {
    h = await startRuns();
    const { rex, sent, sessionId, requestId } = await waitingRun();
    await h.engine.dawgs.store.update(rex, { paused: true });
    // The runner has seen the pause: no new run of Rex's would start now.
    await vi.waitFor(async () => expect((await stateOf(h, rex))?.paused).toBe(true), WAIT);
    h.engine.runner.session(sessionId)?.respondPermission(requestId, {
      behavior: "allow",
      scope: "once",
    });
    expect((await reportOf(h, rex, sent.runId)).report.answer).toBe("Went on after the restart.");
  });

  it("is carried on where that cannot be written down (milestone 19)", async () => {
    h = await startRuns();
    const { rex, sent, sessionId, requestId } = await waitingRun();
    await h.engine.close();
    const marks = vi.spyOn(DawgInbox.prototype, "markStarted");
    marks.mockRejectedValueOnce(new Error("No space left."));
    const again = h.newEngine();
    again.runner.start();
    await vi.waitFor(() => expect(again.runner.session(sessionId)).toBeDefined(), WAIT);
    await vi.waitFor(() => expect(marks).toHaveBeenCalled(), WAIT);
    marks.mockRestore();
    again.runner.session(sessionId)?.respondPermission(requestId, {
      behavior: "allow",
      scope: "once",
    });
    expect((await reportOf(h, rex, sent.runId)).report.answer).toBe("Went on after the restart.");
    await again.close();
  });

  it("brought back takes its room as a new run does", async () => {
    h = await startRuns({ slots: 1 });
    const { rex, sent, sessionId } = await waitingRun();
    await h.engine.close();
    const scout = await h.make({ name: "Scout", role: "Scout", description: "Finds things." });
    laneFor(h, "scout", "scout", { text: "Working", fault: { type: "stall", afterEvents: 1 } });
    const again = h.newEngine();
    // Rex's inbox is held a moment, so that Scout's run has the one room first.
    const inbox = new DawgInbox({ store: again.dawgs.store, dataRoot: h.storeRoot });
    const holding = await inbox.hold(rex);
    const forScout = await inbox.leave(scout, "Long work.", { cause: "send", from: null });
    await runBefore(again, scout, forScout.id);
    await holding?.release();
    // Looks go by: Rex's run, carried over, waits for the room as a new run would.
    await vi.waitFor(async () => {
      const { dawgs } = await again.dawgs.list();
      expect(dawgs.find((dawg) => dawg.id === rex)?.state).toBe("waiting-for-model");
    }, WAIT);
    expect(again.runner.session(sessionId)).toBeUndefined();
    await again.runner.stop(scout, forScout.id);
    await runBecomes(again, rex, sent.runId, (run) => run.sessionId === sessionId);
    await vi.waitFor(() => expect(again.runner.session(sessionId)).toBeDefined(), WAIT);
    await again.close();
  });

  it("keeps its minutes as it goes, so a crash loses none of them", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies({ text: "Working", fault: { type: "stall", afterEvents: 1 } });
    const sent = await h.engine.runner.send(rex, "Long work.");
    // At work with the model, which is when minutes count.
    await vi.waitFor(() => expect(h.mock.chatRequests.length).toBeGreaterThan(0), WAIT);
    h.advanceClock(7 * 60_000);
    const inbox = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    await vi.waitFor(
      async () =>
        expect((await inbox.started(rex, sent.runId))?.workMs).toBeGreaterThanOrEqual(7 * 60_000),
      WAIT,
    );
    await h.engine.runner.stop(rex, sent.runId);
  });
});

describe("a run at work when the engine closes", () => {
  it("ends stopped, saying why", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.mock.addReplies({ text: "Working", fault: { type: "stall", afterEvents: 1 } });
    const sent = await h.engine.runner.send(rex, "Long work.");
    await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "working");
    await h.engine.close();
    const [line] = await activityOf(h, rex);
    expect(line?.report).toMatchObject({ outcome: "stopped", why: RUNS.stoppedByClosing });
    expect(
      await new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot }).waiting(rex),
    ).toEqual([]);
  });
});

describe("two processes", () => {
  it("never both run one message: only the host does, and the other takes over when it goes", async () => {
    // Milestone 16: the other process takes the dawgs' host lock first, as `dawg dawgs host` does.
    h = await startRuns({ start: false, hostCheckMs: 60_000 });
    const rex = await h.make();
    const scout = await h.make({ name: "Scout", role: "Scout", description: "Finds things." });
    h.mock.addReplies(...Array.from({ length: 13 }, () => text("Done.")));
    // Messages wait before either process looks.
    const inbox = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    const sent: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      for (const id of [rex, scout]) {
        sent.push((await inbox.leave(id, `Message ${i}.`, { cause: "send", from: null })).id);
      }
    }
    const child = spawn(
      process.execPath,
      [PROCESS, h.storeRoot, h.home, JSON.stringify(h.mock.endpoint), "1500"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let said = "";
    child.stdout?.on("data", (chunk) => {
      said += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    await vi.waitFor(() => expect(said).toContain("hosting"), { timeout: 15_000 });
    // This process starts its runner meanwhile, and is not the host.
    h.engine.runner.start();
    await vi.waitFor(async () =>
      expect(await h.engine.runner.hostInfo()).toMatchObject({
        here: false,
        holder: { pid: child.pid, by: "terminal" },
      }),
    );
    // Looks here start nothing while the other process hosts.
    await h.engine.runner.look();
    expect(await exited).toBe(0);
    expect(said).toContain("done");
    const lines = [...(await activityOf(h, rex)), ...(await activityOf(h, scout))];
    expect(lines.map((line) => line.runId).sort()).toEqual([...sent].sort());
    expect(lines.every((line) => line.report.outcome === "finished")).toBe(true);
    // One session each, and the model was asked once for each.
    const runs = [
      ...(await readdir(h.of(rex, "runs"))),
      ...(await readdir(h.of(scout, "runs"))),
    ].filter((name) => name.endsWith(".jsonl"));
    expect(runs).toHaveLength(12);
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(12);

    // The other process let go as it closed: this one hosts now, though it looks only once a
    // minute, and runs what is sent next.
    await vi.waitFor(async () => expect((await h.engine.runner.hostInfo()).here).toBe(true), {
      timeout: 10_000,
    });
    const next = await h.engine.runner.send(rex, "One more.");
    const line = await reportOf(h, rex, next.runId);
    expect(line.report.outcome).toBe("finished");
  });

  it("tell a run left waiting from the one the other is at work on (milestone 19)", async () => {
    h = await startRuns();
    const { rex, sent, sessionId } = await waitingRun();
    await h.engine.close();
    const inbox = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    // Another live process has the inbox: this test's own parent, at work on a message of its own.
    const lock = h.of(rex, "inbox", "run.lock");
    const since = new Date().toISOString();
    const other = { pid: process.ppid, hostname: hostname(), since, token: "a-terminal" };
    await writeFile(lock, JSON.stringify(other));
    const theirs = await inbox.leave(rex, "Theirs.", { cause: "send", from: null });
    await inbox.markStarted(rex, theirs.id, { sessionId: "s-theirs", startedAt: 2, workMs: 0 });
    const again = h.newEngine();
    again.runner.start();
    const desk = new DawgDesk({ dataRoot: h.storeRoot });
    for (const runs of [await again.runner.runs(rex), await desk.runs(rex)]) {
      const of = (id: string) => {
        const run = runs.find(({ runId }) => runId === id);
        return [run?.status, run?.elsewhere];
      };
      expect(of(sent.runId)).toEqual(["waiting", undefined]);
      expect(of(theirs.id)).toEqual(["working", true]);
    }
    // That process goes: the run is carried on here, and names this one's lock from then on.
    await rm(lock);
    await vi.waitFor(() => expect(again.runner.session(sessionId)).toBeDefined(), WAIT);
    await vi.waitFor(async () => {
      const { token } = JSON.parse(await readFile(lock, "utf8")) as { token: string };
      expect((await inbox.started(rex, sent.runId))?.by).toBe(token);
    }, WAIT);
    await again.close();
  });

  it("hold one dawg's inbox one at a time", async () => {
    h = await startRuns();
    const rex = await h.make();
    const one = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    const two = new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot });
    await one.leave(rex, "Hello.", { cause: "send", from: null });
    await h.engine.close();
    const held = await one.hold(rex);
    expect(held).not.toBeNull();
    expect(await two.hold(rex)).toBeNull();
    await held?.release();
    const next = await two.hold(rex);
    expect(next).not.toBeNull();
    await next?.release();
  });
});
