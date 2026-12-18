/**
 * Phase 6, milestone 16: what holds the runner back besides "Pause all". With the Mac on battery and
 * "Pause on battery" on, no run starts by itself, and the roster says why; a run already at work
 * goes on to its report. Plugged in, the messages that waited run. And `dawg.settings` says which
 * process runs the dawgs' work, and whether the battery holds it.
 */
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setup } from "../host/__fixtures__/setup.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { reportOf, runBecomes, startRuns, stateOf } from "./__fixtures__/runs.ts";
import { HOSTING } from "./words.ts";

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
