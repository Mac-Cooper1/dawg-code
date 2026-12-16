/**
 * Phase 6, milestone 1: who is told what about the dawgs, whoever changed them, and that nothing
 * is done while nobody watches.
 */
import { mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DawgListResult, RosterEvent } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DawgRoster, listResult } from "./roster.ts";
import { DawgStore } from "./store.ts";

/** Milestone 7: the roster's events about group chats carry a `groupId` in its place. */
const dawgIdOf = (payload: object): string => (payload as { dawgId?: string }).dawgId ?? "";

/** Waits for what is checked, long enough for a slow machine. */
const soon = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });

const REX = { name: "Rex", role: "Builder", description: "Builds things." };

let root: string;
/** Another process's: it shares the files and nothing else. */
let other: DawgStore;
let roster: DawgRoster;
const stops: (() => void)[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-roster-"));
  other = new DawgStore({ dataRoot: root });
  roster = new DawgRoster({ store: new DawgStore({ dataRoot: root }), lookMs: 5 });
});
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await rm(root, { recursive: true, force: true });
});

async function watch() {
  const events: RosterEvent[] = [];
  const { answer, stop } = await roster.watch((event) => events.push(event));
  stops.push(stop);
  return { events, answer, stop };
}

/** A client's view: the list, and every event after it applied in order. */
function applied(answer: DawgListResult, events: readonly RosterEvent[]) {
  const dawgs = new Map<string, unknown>();
  for (const dawg of [...answer.dawgs, ...answer.unreadable]) dawgs.set(dawg.id, dawg);
  for (const { event, payload } of events) {
    if (event === "dawg.removed") dawgs.delete(payload.dawgId);
    else if (event === "dawg.updated")
      dawgs.set(payload.dawgId, payload.dawg ?? payload.unreadable);
  }
  return dawgs;
}

const asMap = ({ dawgs, unreadable }: DawgListResult) =>
  new Map<string, unknown>([...dawgs, ...unreadable].map((dawg) => [dawg.id, dawg]));

describe("watching", () => {
  it("tells what another process did: made, changed, instructed, broke, mended, deleted", async () => {
    const { events, answer } = await watch();
    expect(answer).toEqual({ dawgs: [], unreadable: [], lastSeqs: {} });
    const last = () => events.at(-1);

    const { record } = await other.create(REX);
    await soon(() => expect(last()).toBeDefined());
    expect(last()).toMatchObject({
      event: "dawg.updated",
      payload: { dawgId: record.id, dawg: { name: "Rex" }, unreadable: null },
    });

    await other.update(record.id, { name: "Max" });
    await soon(() => expect(last()).toMatchObject({ payload: { dawg: { name: "Max" } } }));

    // By hand, so nothing in the record changes with it.
    const folder = path.join(other.dir, record.id);
    const before = events.length;
    await writeFile(path.join(folder, "INSTRUCTIONS.md"), "Build small.");
    await soon(() => expect(events.length).toBeGreaterThan(before));
    expect(last()).toMatchObject({ event: "dawg.updated", payload: { dawg: { name: "Max" } } });

    const aside = path.join(root, "aside.json");
    await rename(path.join(folder, "dawg.json"), aside);
    await soon(() =>
      expect(last()).toMatchObject({
        event: "dawg.updated",
        payload: { dawg: null, unreadable: { id: record.id, problem: "broken" } },
      }),
    );
    await rename(aside, path.join(folder, "dawg.json"));
    await soon(() =>
      expect(last()).toMatchObject({ payload: { dawg: { name: "Max" }, unreadable: null } }),
    );

    await other.delete(record.id);
    await soon(() => expect(last()).toMatchObject({ event: "dawg.removed" }));
    // One more than the last, every time.
    expect(events.map(({ payload }) => payload.seq)).toEqual(events.map((_, i) => i + 1));
  });

  it("tells of a change made here before the change is answered, and once", async () => {
    const { events } = await watch();
    await roster.store.create(REX);
    await roster.changed();
    const said = events.length;
    expect(said).toBeGreaterThan(0);
    await roster.changed();
    await roster.changed();
    expect(events.length).toBe(said);
  });

  it("numbers each dawg's events by itself, and says where a new list stands", async () => {
    roster = new DawgRoster({ store: new DawgStore({ dataRoot: root }), lookMs: 3_600_000 });
    const first = await watch();
    const { record: rex } = await roster.store.create(REX);
    await roster.changed();
    const { record: scout } = await roster.store.create({ ...REX, name: "Scout" });
    await roster.store.update(rex.id, { name: "Max" });
    await roster.changed();
    const seqs = (id: string) =>
      first.events.filter((e) => dawgIdOf(e.payload) === id).map((e) => e.payload.seq);
    expect(seqs(rex.id)).toEqual([1, 2]);
    expect(seqs(scout.id)).toEqual([1]);
    const second = await watch();
    expect(second.answer.lastSeqs).toEqual({ [rex.id]: 2, [scout.id]: 1 });
    expect(second.events).toEqual([]);
    // Everybody leaves and somebody comes back: the numbers go on.
    first.stop();
    second.stop();
    const third = await watch();
    await roster.store.delete(rex.id);
    await roster.changed();
    expect(third.events).toMatchObject([{ event: "dawg.removed", payload: { seq: 3 } }]);
  });

  it("joins a list and its events with nothing between them missed or doubled", async () => {
    let done = false;
    const churn = (async () => {
      for (let i = 0; i < 12; i += 1) {
        const { record } = await other.create({ ...REX, name: `Rex ${i}` });
        await other.update(record.id, { role: "Reviewer" });
        if (i % 3 === 0) await other.delete(record.id);
      }
      done = true;
    })();
    const watchers: Awaited<ReturnType<typeof watch>>[] = [];
    while (!done) watchers.push(await watch());
    await churn;
    await roster.changed();
    const now = asMap(listResult(await other.list()));
    expect(watchers.length).toBeGreaterThan(1);
    expect(now.size).toBe(8);
    for (const { answer, events } of watchers) {
      expect(applied(answer, events)).toEqual(now);
      // What each event says is later than the list: numbered from where it stands.
      const last = new Map(Object.entries(answer.lastSeqs));
      for (const { payload } of events) {
        const before = last.get(dawgIdOf(payload));
        if (before !== undefined) expect(payload.seq).toBe(before + 1);
        last.set(dawgIdOf(payload), payload.seq);
      }
    }
  });

  it("goes on when a listener fails, and after a time the folder cannot be read", async () => {
    const failing = await roster.watch(() => {
      throw new Error("no");
    });
    stops.push(failing.stop);
    const { events } = await watch();
    await other.create(REX);
    await soon(() => expect(events.length).toBeGreaterThan(0));

    const aside = path.join(root, "aside");
    await rename(other.dir, aside);
    await symlink(aside, other.dir);
    const looks = vi.spyOn(roster.store, "stamps");
    await soon(() => expect(looks.mock.calls.length).toBeGreaterThan(3));
    await rm(other.dir);
    await rename(aside, other.dir);
    await other.create({ ...REX, name: "Max" });
    const told = () => events.some((e) => JSON.stringify(e).includes('"name":"Max"'));
    await soon(() => expect(told()).toBe(true));
  });
});

describe("with nobody watching", () => {
  it("there is no timer, and nothing is read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const stamps = vi.spyOn(roster.store, "stamps");
      const list = vi.spyOn(roster.store, "list");
      await roster.changed();
      expect(vi.getTimerCount()).toBe(0);
      const one = await watch();
      const two = await watch();
      expect(vi.getTimerCount()).toBe(1);
      one.stop();
      expect(roster.watching).toBe(true);
      two.stop();
      two.stop();
      expect(roster.watching).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      const looks = stamps.mock.calls.length;
      const reads = list.mock.calls.length;
      await roster.changed();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(stamps).toHaveBeenCalledTimes(looks);
      expect(list).toHaveBeenCalledTimes(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it("looks only at the files' stamps while nothing changes", async () => {
    await other.create(REX);
    await watch();
    const list = vi.spyOn(roster.store, "list");
    const stamps = vi.spyOn(roster.store, "stamps");
    await soon(() => expect(stamps.mock.calls.length).toBeGreaterThan(5));
    expect(list).not.toHaveBeenCalled();
  });
});
