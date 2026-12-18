/**
 * Phase 6, milestone 16: what holds the runner back besides "Pause all". With the Mac on battery and
 * "Pause on battery" on, no run starts by itself, and the roster says why; a run already at work
 * goes on to its report. Plugged in, the messages that waited run. And `dawg.settings` says which
 * process runs the dawgs' work, and whether the battery holds it.
 *
 * Review: before the model goes, the run at work is stopped and nothing else is started; and a
 * host whose lock another process took stops what it runs.
 */
import { existsSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "../host/__fixtures__/setup.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { activityOf, reportOf, runBecomes, startRuns, stateOf } from "./__fixtures__/runs.ts";
import { HOSTING, RUNS } from "./words.ts";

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

describe("on the way out, before the model goes (review)", () => {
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
  async function takenOver(h: ChatHarness): Promise<void> {
    const { file } = h.engine.runner.hostLock;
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
