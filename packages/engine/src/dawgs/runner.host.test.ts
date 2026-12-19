/**
 * Phase 6, milestone 16: what holds the runner back besides "Pause all". With the Mac on battery and
 * "Pause on battery" on, no run starts by itself, and the roster says why; a run already at work
 * goes on to its report, which wakes no chat meanwhile. Plugged in, the messages that waited run,
 * and a chat whose teammates reported is woken. And `dawg.settings` says which process runs the
 * dawgs' work, and whether the battery holds it.
 *
 * Review: before the model goes, the run at work is stopped and nothing else is started; and a
 * host whose lock another process took stops what it runs. Second look: a run that waits on the
 * person is never ended by either, however soon after it was brought back; nor is one that finished.
 */
import { existsSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "../host/__fixtures__/setup.ts";
import type { Engine } from "../runtime/engine.ts";
import { type ChatHarness, MAIN, say } from "./__fixtures__/chats.ts";
import { bodiesOf, grantHandoffs, laneFor, makeTeam } from "./__fixtures__/handoffs.ts";
import { activityOf, reportOf, runBecomes, startRuns, stateOf } from "./__fixtures__/runs.ts";
import { HOSTING, RUNS } from "./words.ts";

const SLOW = { timeout: 15_000 };

let harness: ChatHarness | null = null;
afterEach(async () => {
  expect(harness?.problems ?? []).toEqual([]);
  await harness?.close();
  harness = null;
});

async function started(options: Parameters<typeof startRuns>[0]): Promise<ChatHarness> {
  harness = await startRuns(options);
  return harness;
}

describe("Pause on battery", () => {
  it("holds new runs, lets the one at work finish, and lets them go once plugged in", async () => {
    const h = await started({ slots: 2 });
    const rex = await h.make();
    const scout = await h.make({ name: "Scout", role: "Scout", description: "Finds things." });
    // Rex's reply takes a while to begin: its run is at work when the Mac goes on battery.
    h.mock.addReplies({ ...text("Rex is done."), pacing: { firstEventDelayMs: 1500 } });
    const working = await h.engine.runner.send(rex, "Read the notes.");
    await runBecomes(h.engine, rex, working.runId, (run) => run.status === "working");
    h.engine.runner.holdForBattery(true);
    expect(h.engine.runner.onBattery).toBe(true);
    const held = await h.engine.runner.send(scout, "Find the release date.");

    // The run at work goes on to its report.
    expect((await reportOf(h, rex, working.runId)).report).toMatchObject({
      outcome: "finished",
      answer: "Rex is done.",
    });
    // Scout's message waits, and the roster says why: a hold of its own, not "Pause all".
    await vi.waitFor(async () =>
      expect(await stateOf(h, scout)).toMatchObject({
        state: "resting",
        stateDetail: HOSTING.onBattery,
      }),
    );
    expect(
      (await h.engine.runner.runs(scout)).find((run) => run.runId === held.runId)?.status,
    ).toBe("queued");
    expect(h.mock.chatRequests.filter((r) => r.lane === "main")).toHaveLength(1);
    expect((await h.engine.dawgs.store.settings()).settings.pauseAll).toBeUndefined();

    // Plugged in: it runs.
    h.mock.addReplies(text("Scout found it."));
    h.engine.runner.holdForBattery(false);
    expect((await reportOf(h, scout, held.runId)).report).toMatchObject({
      outcome: "finished",
      answer: "Scout found it.",
    });
  });

  /**
   * Rex's chat handed work to Scout and Biscuit without waiting; the Mac went on battery while both
   * worked, and both have reported since.
   */
  async function reportedOnBattery() {
    const h = await started({ share: true, slots: 2 });
    const { rex, scout, biscuit } = await makeTeam(h);
    await grantHandoffs(h, rex, scout, biscuit);
    const slow = { pacing: { firstEventDelayMs: 1500 } };
    laneFor(h, "scout", "scout", { ...text("Scout found nine changes."), ...slow });
    laneFor(h, "biscuit", "biscuit", { ...text("Biscuit wrote the page."), ...slow });
    const handOver = (to: string, message: string) => ({
      id: `later-${to}`,
      name: "DawgSend",
      arguments: { to, message, wait: false },
    });
    laneFor(
      h,
      "rex",
      "rex",
      { toolCalls: [handOver("scout", "Find them."), handOver("biscuit", "Write it.")] },
      text("Handed over."),
      text("Heard."),
      text("Heard again."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    await chat.run(say("Get the changes, and the page."));
    await vi.waitFor(() => {
      for (const lane of ["scout", "biscuit"]) {
        expect(h.mock.chatRequests.some((r) => r.lane === lane)).toBe(true);
      }
    }, SLOW);
    h.engine.runner.holdForBattery(true);
    for (const dawg of [scout, biscuit]) {
      await vi.waitFor(async () => expect(await activityOf(h, dawg)).toHaveLength(1), SLOW);
      // Its run is over whole: whoever was to hear of it has.
      await vi.waitFor(() => expect(existsSync(h.of(dawg, "inbox", "run.lock"))).toBe(false), SLOW);
    }
    const turns = () =>
      h.ofType(chat.id, "turn.started").map(({ payload }) => payload.wake === true);
    /** What Rex was last given, as text. */
    const told = () => JSON.stringify(bodiesOf(h, "rex").at(-1)?.messages);
    return { h, chat, turns, told };
  }

  it("wakes no chat with a teammate's report, and wakes it once, with all, once plugged in", async () => {
    const { h, chat, turns, told } = await reportedOnBattery();
    expect(chat.busy).toBe(false);
    expect(turns()).toEqual([false]);

    h.engine.runner.holdForBattery(false);
    await vi.waitFor(() => expect(turns()).toEqual([false, true]), SLOW);
    expect((await chat.waitForIdle())?.finalText).toBe("Heard.");
    expect(told()).toContain("Scout found nine changes.");
    expect(told()).toContain("Biscuit wrote the page.");
    expect(turns()).toHaveLength(2);
  });

  it("gives the reports with the person's next message there, and wakes nobody after", async () => {
    const { h, chat, turns, told } = await reportedOnBattery();
    expect((await chat.run(say("Anything yet?"))).finalText).toBe("Heard.");
    expect(told()).toContain("Scout found nine changes.");
    expect(told()).toContain("Biscuit wrote the page.");
    h.engine.runner.holdForBattery(false);
    // What plugging in does, whole: nothing is left to wake the chat with.
    await h.engine.chats.wakes.pluggedIn();
    expect(chat.busy).toBe(false);
    expect(turns()).toEqual([false, false]);
  });
});

/** Rex at work on a reply that takes a while to begin, and three messages waiting for Scout. */
async function oneAtWork(options: Parameters<typeof startRuns>[0] = {}) {
  const h = await started(options);
  const rex = await h.make();
  const scout = await h.make({ name: "Scout", role: "Scout", description: "Finds things." });
  h.mock.addReplies({ ...text("Rex is done."), pacing: { firstEventDelayMs: 3000 } });
  const sent = await h.engine.runner.send(rex, "Read the notes.");
  await runBecomes(h.engine, rex, sent.runId, (run) => run.status === "working");
  await vi.waitFor(() => expect(h.mock.chatRequests).toHaveLength(1), { timeout: 10_000 });
  for (const n of [1, 2, 3]) await h.engine.runner.send(scout, `Message ${n}.`);
  return { h, rex, scout, sent };
}

/**
 * Rex's run waits on the person, and dawg-code was started again: the next engine is bringing the
 * run back, its session open, and goes on with it once `go` is called.
 */
async function beingBroughtBack() {
  const h = await started({ hostCheckMs: 60_000 });
  const rex = await h.make();
  h.mock.addReplies(
    toolCall("Write", { file_path: path.join(h.project, "out.md"), content: "x\n" }),
    text("Went on."),
  );
  const sent = await h.engine.runner.send(rex, "Write out.md in the project.");
  const run = await runBecomes(h.engine, rex, sent.runId, (r) => r.status === "waiting");
  await h.engine.close();
  const next = h.newEngine();
  let go = () => {};
  const gate = new Promise<void>((resolve) => {
    go = resolve;
  });
  const opening = new Promise<void>((resolve) => {
    const reopen = next.chats.reopenUnattended.bind(next.chats);
    next.chats.reopenUnattended = async (...args) => {
      const session = await reopen(...args);
      resolve();
      await gate;
      return session;
    };
  });
  next.runner.start();
  await opening;
  /** Nothing was reported, and this engine brings the same session back, its ask still open. */
  const waitsStill = async (engine: Engine) => {
    const back = await runBecomes(engine, rex, sent.runId, (r) => r.status === "waiting");
    expect(back.sessionId).toBe(run.sessionId);
    expect(engine.runner.session(run.sessionId as string)?.pending()).toHaveLength(1);
    expect(await activityOf(h, rex)).toEqual([]);
  };
  return { h, rex, next, go, waitsStill };
}

describe("on the way out, before the model goes (review)", () => {
  it("keeps a run that waits on the person, still being brought back (second look)", async () => {
    const { h, rex, next, go, waitsStill } = await beingBroughtBack();
    const stopped = next.runner.stopRuns();
    go();
    await stopped;
    expect(await activityOf(h, rex)).toEqual([]);
    await next.close();
    const last = h.newEngine();
    last.runner.start();
    await waitsStill(last);
  });

  // With milestone 14: work handed over without waiting, whose run is stopped as dawg-code quits.
  it("wakes no chat with the report of a run it stops: its model is about to go", async () => {
    const h = await started({ share: true });
    const { rex, scout } = await makeTeam(h);
    await grantHandoffs(h, rex, scout);
    laneFor(h, "scout", "scout", {
      ...text("Never said."),
      pacing: { firstEventDelayMs: 60_000 },
    });
    const handOver = { to: "scout", message: "Find every change.", wait: false };
    laneFor(
      h,
      "rex",
      "rex",
      toolCall("DawgSend", handOver),
      text("Handed it over."),
      text("Woken."),
    );
    const chat = await h.engine.chats.open(rex, MAIN);
    expect((await chat.run(say("Get the changes."))).finalText).toBe("Handed it over.");
    await vi.waitFor(() => expect(h.mock.chatRequests.some((r) => r.lane === "scout")).toBe(true), {
      timeout: 15_000,
    });
    await h.engine.runner.stopRuns();
    expect((await activityOf(h, scout)).map((line) => line.report.outcome)).toEqual(["stopped"]);
    expect(chat.busy).toBe(false);
    expect(h.ofType(chat.id, "turn.started")).toHaveLength(1);
  });

  it("keeps the outcome of a run that finished before the stop (second look)", async () => {
    const h = await started({});
    const rex = await h.make();
    h.mock.addReplies({ ...text("Rex is done."), pacing: { firstEventDelayMs: 1500 } });
    const sent = await h.engine.runner.send(rex, "Read the notes.");
    const run = await runBecomes(h.engine, rex, sent.runId, (r) => r.status === "working");
    const session = h.engine.runner.session(run.sessionId as string);
    if (session === undefined) throw new Error("the run's session is not held here");
    // Its turn over, its session closes before its home is measured: the test holds that up.
    let go = () => {};
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    const over = new Promise<void>((resolve) => {
      const close = session.close.bind(session);
      session.close = async (...args) => {
        resolve();
        await gate;
        return close(...args);
      };
    });
    await over;
    const pressed = h.engine.runner.stop(rex, sent.runId);
    const stopped = h.engine.runner.stopRuns();
    go();
    await stopped;
    // Nor does the person's Stop say that it stopped what had ended.
    expect(await pressed).toBe(false);
    expect((await activityOf(h, rex)).map((line) => line.report)).toMatchObject([
      { outcome: "finished", answer: "Rex is done.", why: null },
    ]);
  });

  it("keeps it too when the stop comes as the turn ends (second look)", async () => {
    const h = await started({});
    const rex = await h.make();
    h.mock.addReplies({ ...text("Rex is done."), pacing: { firstEventDelayMs: 1500 } });
    const sent = await h.engine.runner.send(rex, "Read the notes.");
    const run = await runBecomes(h.engine, rex, sent.runId, (r) => r.status === "working");
    let stopped: Promise<boolean> | null = null;
    h.engine.runner.session(run.sessionId as string)?.subscribe((event) => {
      if (event.event === "turn.finished") stopped ??= h.engine.runner.stop(rex, sent.runId);
    });
    const line = await reportOf(h, rex, sent.runId);
    expect(line.report).toMatchObject({ outcome: "finished", answer: "Rex is done.", why: null });
    expect(await stopped).toBe(false);
    // Unread, as any report the person has not seen.
    const [shown] = await h.engine.runner.runs(rex);
    expect(shown?.read).not.toBe(true);
  });

  it("stops the run at work and starts no other, so nothing that waits is failed", async () => {
    const { h, rex, scout, sent } = await oneAtWork();
    await h.engine.runner.stopRuns();
    // Written by the time it resolves: whoever waits for it may take the model away.
    expect((await activityOf(h, rex)).map((line) => [line.runId, line.report.outcome])).toEqual([
      [sent.runId, "stopped"],
    ]);
    expect((await activityOf(h, rex))[0]?.report.why).toBe(RUNS.stoppedByClosing);
    await h.engine.runner.look();
    expect(await h.engine.runner.inbox.waiting(scout)).toHaveLength(3);
    expect(await activityOf(h, scout)).toEqual([]);
    expect(h.mock.chatRequests).toHaveLength(1);
    // Still the host until the engine closes: no other process starts on them meanwhile.
    expect((await h.engine.runner.hostInfo()).here).toBe(true);
  });

  it("puts back a message whose run had not begun its turn", async () => {
    const h = await started({});
    const rex = await h.make();
    let opened = () => {};
    const opening = new Promise<void>((resolve) => {
      opened = resolve;
    });
    let go = () => {};
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    const open = h.engine.chats.openUnattended.bind(h.engine.chats);
    h.engine.chats.openUnattended = async (...args) => {
      const session = await open(...args);
      opened();
      await gate;
      return session;
    };
    await h.engine.runner.send(rex, "Read the notes.");
    await opening;
    const stopped = h.engine.runner.stopRuns();
    go();
    await stopped;
    expect(await h.engine.runner.inbox.waiting(rex)).toHaveLength(1);
    expect(await activityOf(h, rex)).toEqual([]);
    expect(h.mock.chatRequests).toEqual([]);
  });
});

describe("a host that loses its lock (review)", () => {
  /** Another process's lock in place of this one's, in one step: this test's parent, which lives. */
  async function takenOver(h: ChatHarness, engine: Engine = h.engine): Promise<void> {
    const { file } = engine.runner.hostLock;
    const since = new Date().toISOString();
    const lock = { pid: process.ppid, hostname: hostname(), since, token: "other", by: "terminal" };
    await writeFile(`${file}.new`, JSON.stringify(lock));
    await rename(`${file}.new`, file);
  }

  it("stops what it runs once another process has it, and starts nothing more", async () => {
    const { h, rex, scout, sent } = await oneAtWork({ hostCheckMs: 60_000 });
    await takenOver(h);
    expect((await reportOf(h, rex, sent.runId)).report).toMatchObject({
      outcome: "stopped",
      why: RUNS.stoppedLost,
    });
    expect(await h.engine.runner.hostInfo()).toMatchObject({
      here: false,
      holder: { pid: process.ppid, by: "terminal" },
    });
    expect(await h.engine.runner.inbox.waiting(scout)).toHaveLength(3);
    expect(h.mock.chatRequests).toHaveLength(1);
    await unlink(h.engine.runner.hostLock.file);
    // Free again: this one hosts, and what waited runs.
    h.mock.addReplies(text("One."), text("Two."), text("Three."));
    await vi.waitFor(async () => expect(await activityOf(h, scout)).toHaveLength(3), {
      timeout: 20_000,
    });
  });

  it("leaves a run it was bringing back, which waits on the person, as it was (second look)", async () => {
    const { h, rex, next, go, waitsStill } = await beingBroughtBack();
    await takenOver(h, next);
    // A look that began before may have found the lock in place.
    await next.runner.look();
    await next.runner.look();
    expect((await next.runner.hostInfo()).here).toBe(false);
    go();
    // Let go: its inbox is free again.
    await vi.waitFor(() => expect(existsSync(h.of(rex, "inbox", "run.lock"))).toBe(false), {
      timeout: 10_000,
    });
    await unlink(next.runner.hostLock.file);
    await waitsStill(next);
  });

  it("takes a lock that was only removed again, and goes on", async () => {
    const { h, rex, sent } = await oneAtWork();
    await unlink(h.engine.runner.hostLock.file);
    await vi.waitFor(() => expect(existsSync(h.engine.runner.hostLock.file)).toBe(true));
    h.mock.addReplies(text("One."), text("Two."), text("Three."));
    expect((await reportOf(h, rex, sent.runId)).report).toMatchObject({
      outcome: "finished",
      answer: "Rex is done.",
    });
  });
});

describe("which process runs the dawgs' work", () => {
  it("is this one once its runner started, and the battery is said", async () => {
    const h = await started({ start: false });
    expect(await h.engine.runner.hostInfo()).toEqual({
      here: false,
      holder: null,
      problem: null,
      onBattery: false,
    });
    h.engine.runner.start();
    h.engine.runner.holdForBattery(true);
    await vi.waitFor(async () =>
      expect(await h.engine.runner.hostInfo()).toEqual({
        here: true,
        holder: null,
        problem: null,
        onBattery: true,
      }),
    );
    // Closed, it lets go: another process may host.
    await h.engine.close();
    expect(h.engine.runner.hostLock.held).toBe(false);
  });
});

describe("over the protocol", () => {
  it("dawg.settings and dawg.setSettings say which process runs the dawgs' work", async () => {
    const s = await setup({ engine: { dawgRuns: { lookMs: 20 } } });
    try {
      const client = (await s.connect()).client;
      expect((await client.request("dawg.settings", {})).host).toEqual({
        here: false,
        holder: null,
        problem: null,
        onBattery: false,
      });
      s.engine.runner.start();
      s.engine.runner.holdForBattery(true);
      await vi.waitFor(async () =>
        expect((await client.request("dawg.settings", {})).host).toEqual({
          here: true,
          holder: null,
          problem: null,
          onBattery: true,
        }),
      );
      const changed = await client.request("dawg.setSettings", { pauseAll: true });
      expect(changed.settings.pauseAll).toBe(true);
      expect(changed.host).toMatchObject({ here: true, onBattery: true });
    } finally {
      await s.close();
    }
  });
});
