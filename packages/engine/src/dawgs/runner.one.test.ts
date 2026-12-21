/**
 * Phase 6, milestone 19: one message of an inbox run by an engine whose runner has not started, for
 * a terminal that waits on its report (`dawg dawgs send --wait` with no dawg-code open).
 */
import { writeFile } from "node:fs/promises";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ChatHarness, startChats } from "./__fixtures__/chats.ts";
import { DawgDesk } from "./desk.ts";
import { DawgInbox } from "./inbox.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

/** An engine as a terminal's: its runner never started, with limits to look at often. */
async function start(engine: { clock?: () => number } = {}): Promise<{
  rex: string;
  desk: DawgDesk;
  leave: (t: string) => Promise<string>;
}> {
  h = await startChats([], {
    engine: {
      capabilities: { permissionPrompts: true },
      limits: { handoffWaitMs: 60 * 60_000 },
      dawgRuns: { lookMs: 20, tickMs: 20 },
      ...engine,
    },
  });
  const rex = await h.make();
  const desk = new DawgDesk({ dataRoot: h.storeRoot });
  const leave = async (message: string) =>
    (await h.engine.runner.inbox.leave(rex, message, { cause: "send", from: null })).id;
  return { rex, desk, leave };
}

describe("one message run here", () => {
  it("is run with its report, and no other message is", async () => {
    const { rex, desk, leave } = await start();
    const older = await leave("An older message.");
    const id = await leave("Say hello.");
    h.mock.addReplies(text("Hello."));
    const ran = await h.engine.runner.runOne(rex, id);
    expect(ran).toMatchObject({
      kind: "ended",
      run: { runId: id, status: "ended", report: { outcome: "finished", answer: "Hello." } },
    });
    expect(h.mock.chatRequests).toHaveLength(1);
    expect((await desk.inbox.waiting(rex)).map((m) => m.id)).toEqual([older]);
    // And it is this dawg's run as any other: the desk reads it back from the files.
    expect((await desk.runs(rex)).map(({ runId, status }) => [runId, status])).toEqual([
      [older, "queued"],
      [id, "ended"],
    ]);
    // The second time there is nothing to run: it ran.
    expect(await h.engine.runner.runOne(rex, id)).toEqual({ kind: "elsewhere" });
  });

  it("has what it asks refused at once, and its report says what", async () => {
    // Within one millisecond of the engine's clock: no wait tells such an ask from any other.
    const { rex, leave } = await start({ clock: () => Date.UTC(2026, 10, 20, 12) });
    const scout = await h.make({ name: "Scout" });
    const id = await leave("Have Scout look.");
    h.mock.addReplies(
      toolCall("DawgSend", { to: "scout", message: "Look." }),
      text("Nobody let me ask Scout."),
    );
    // Nothing waits an hour for a person who is not there: the test would never end.
    const ran = await h.engine.runner.runOne(rex, id);
    expect(ran).toMatchObject({
      kind: "ended",
      run: { report: { outcome: "needs-you", unanswered: ["use DawgSend"] } },
    });
    expect(JSON.stringify(h.bodies().at(-1)?.messages)).toContain("nobody is here to allow it");
    expect((await h.engine.dawgs.store.get(rex)).record.grants.dawgs).toEqual([]);
    expect(
      await new DawgInbox({ store: h.engine.dawgs.store, dataRoot: h.storeRoot }).waiting(scout),
    ).toEqual([]);
  });

  it("stops when it is told to, and when the person pauses every dawg", async () => {
    const { rex, desk, leave } = await start();
    for (const how of ["stop", "pause"] as const) {
      const id = await leave(`Work for long (${how}).`);
      h.mock.addReplies(text("Never said.", { pacing: { firstEventDelayMs: 60_000 } }));
      const running = h.engine.runner.runOne(rex, id);
      await vi.waitFor(async () => {
        expect((await h.engine.runner.runs(rex))[0]).toMatchObject({
          runId: id,
          status: "working",
        });
      }, 10_000);
      if (how === "stop") expect(await h.engine.runner.stop(rex, id)).toBe(true);
      else await desk.store.setSettings({ pauseAll: true });
      expect(await running).toMatchObject({
        kind: "ended",
        run: { report: { outcome: "stopped", answer: null } },
      });
    }
  });

  it("does not start while it may not, says why, and waits in the inbox", async () => {
    const { rex, desk, leave } = await start();
    const id = await leave("Later.");
    const why = async () => {
      const ran = await h.engine.runner.runOne(rex, id);
      expect((await desk.inbox.waiting(rex)).map((m) => m.id)).toEqual([id]);
      return ran;
    };
    const { store } = desk;
    await store.update(rex, { paused: true });
    expect(await why()).toEqual({ kind: "waits", why: "Rex is paused" });
    await store.update(rex, { paused: false });
    await store.setSettings({ pauseAll: true });
    expect(await why()).toEqual({ kind: "waits", why: "All dawgs are paused" });
    await store.setSettings({ pauseAll: false });
    await store.update(rex, { budgets: { homeBytes: 1 } });
    await h.engine.chats.open(rex, { kind: "main" });
    await writeFile(h.of(rex, "home", "big.txt"), "x".repeat(10_000));
    expect(await why()).toMatchObject({
      kind: "waits",
      why: expect.stringContaining("no room in its home"),
    });
    await store.update(rex, { budgets: { homeBytes: null, runsPerDay: 1 } });
    const first = await leave("First.");
    h.mock.addReplies(text("Done."));
    expect(await h.engine.runner.runOne(rex, first)).toMatchObject({ kind: "ended" });
    expect(await why()).toMatchObject({
      kind: "waits",
      why: expect.stringContaining("At today's limit of 1 run"),
    });
    // Another process at work on this inbox: the message is that one's.
    await store.update(rex, { budgets: { runsPerDay: null } });
    const hold = await desk.inbox.hold(rex);
    expect(await h.engine.runner.runOne(rex, id)).toEqual({ kind: "elsewhere" });
    await hold?.release();
  });
});
