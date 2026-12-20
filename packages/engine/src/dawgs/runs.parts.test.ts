/**
 * Phase 6, milestone 12: the parts runs are built from, each alone. The inbox reads only what it
 * wrote, the activity is read back from its end, and a run's minutes leave out its waits.
 */
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DAWG_RUN_BUDGETS, type DawgRunReport } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import {
  type ActivityLine,
  DawgActivity,
  lineText,
  MAX_LINE_BYTES,
  startOfDay,
} from "./activity.ts";
import { budgetsOf, changedFiles, measureHome, RunMeter } from "./budgets.ts";
import { DawgInbox } from "./inbox.ts";
import type { DawgRecord } from "./record.ts";
import { DawgStore } from "./store.ts";

let root: string;
let store: DawgStore;
let rex: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-runs-"));
  store = new DawgStore({ dataRoot: root });
  rex = (await store.create({ name: "Rex", role: "Lead", description: "Leads." })).record.id;
});
afterEach(() => rm(root, { recursive: true, force: true }));

const send = { cause: "send" as const, from: null };

describe("the inbox", () => {
  it("keeps messages in order, private to the person, and takes no more than it holds", async () => {
    let now = 1_700_000_000_000;
    const inbox = new DawgInbox({ store, dataRoot: root, now: () => now });
    const first = await inbox.leave(rex, "  First.  ", send);
    now += 1;
    const second = await inbox.leave(rex, "Second.", send);
    expect((await inbox.waiting(rex)).map((m) => [m.id, m.message])).toEqual([
      [first.id, "First."],
      [second.id, "Second."],
    ]);
    expect((await stat(inbox.folder(rex))).mode & 0o777).toBe(0o700);
    await expect(inbox.leave(rex, "   ", send)).rejects.toThrow("the message is empty");
    for (let i = 2; i < 100; i += 1) await inbox.leave(rex, `Message ${i}.`, send);
    await expect(inbox.leave(rex, "One more.", send)).rejects.toThrow("100 messages waiting");
  });

  it("reads nothing it did not write: links, other files and broken ones are left where they are", async () => {
    const inbox = new DawgInbox({ store, dataRoot: root });
    const kept = await inbox.leave(rex, "Real.", send);
    const folder = inbox.folder(rex);
    const outside = path.join(root, "outside.json");
    await writeFile(
      outside,
      JSON.stringify({ v: 1, id: "r-000000000000", run: send, message: "Planted.", sentAt: 1 }),
    );
    await symlink(outside, path.join(folder, "000000000000001-r-000000000000.json"));
    await writeFile(path.join(folder, "000000000000002-r-111111111111.json"), "{not json");
    await writeFile(
      path.join(folder, "000000000000003-r-222222222222.json"),
      JSON.stringify({ v: 1, id: "r-333333333333", run: send, message: "Wrong name.", sentAt: 3 }),
    );
    await writeFile(path.join(folder, "notes.txt"), "Hello");
    expect((await inbox.waiting(rex)).map((m) => m.id)).toEqual([kept.id]);
  });

  it("is refused when the inbox is a link", async () => {
    const inbox = new DawgInbox({ store, dataRoot: root });
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, inbox.folder(rex));
    await expect(inbox.leave(rex, "Hello.", send)).rejects.toThrow("is a link");
    expect(await inbox.waiting(rex)).toEqual([]);
    expect(await inbox.hold(rex)).toBeNull();
  });

  it("is held by one holder at a time, and says which session a run has", async () => {
    const one = new DawgInbox({ store, dataRoot: root });
    const two = new DawgInbox({ store, dataRoot: root });
    const message = await one.leave(rex, "Hello.", send);
    const held = await one.hold(rex);
    expect(held).not.toBeNull();
    expect(await two.hold(rex)).toBeNull();
    await one.markStarted(rex, message.id, { sessionId: "s1", startedAt: 5, workMs: 7 });
    expect(await two.started(rex, message.id)).toEqual({
      v: 1,
      sessionId: "s1",
      startedAt: 5,
      workMs: 7,
      // Milestone 19 (second look): the lock it is worked on under.
      by: expect.stringMatching(/^[0-9a-f]{24}$/),
    });
    await one.done(rex, message);
    expect(await two.waiting(rex)).toEqual([]);
    expect(await two.started(rex, message.id)).toBeNull();
    await held?.release();
    expect(await two.hold(rex)).not.toBeNull();
  });
});

const report = (workMs: number): DawgRunReport => ({
  outcome: "finished",
  limit: null,
  why: null,
  answer: "Done.",
  workMs,
  tokens: 10,
  files: null,
  homeBytes: null,
  remembered: [],
  unanswered: [],
  notRun: [],
});

const lineOf = (runId: string, startedAt: number, workMs: number): Omit<ActivityLine, "v"> => ({
  runId,
  sessionId: "s1",
  run: send,
  asked: "Do it.",
  sentAt: startedAt,
  startedAt,
  endedAt: startedAt + workMs,
  report: report(workMs),
});

describe("the activity", () => {
  it("is read back from its end, across chunks, a broken line skipped", async () => {
    const activity = new DawgActivity((id) => store.folder(id));
    const day = startOfDay(new Date(2026, 11, 15, 12).getTime());
    // Yesterday's run, then many of today's with long answers, so reading crosses chunks.
    await activity.append(rex, lineOf("r-yesterday000", day - 3_600_000, 60_000));
    await writeFile(path.join(store.folder(rex), "activity.jsonl"), "{broken\n", { flag: "a" });
    for (let i = 0; i < 40; i += 1) {
      const id = `r-${String(i).padStart(12, "0")}`;
      await activity.append(rex, {
        ...lineOf(id, day + i * 1000, 1000),
        report: { ...report(1000), answer: "x".repeat(7000) },
      });
    }
    const newest = await activity.back(rex, { limit: 3 });
    expect(newest.map((line) => line.runId)).toEqual([
      "r-000000000039",
      "r-000000000038",
      "r-000000000037",
    ]);
    expect(await activity.since(rex, day)).toEqual({ runs: 40, workMs: 40_000 });
    expect((await activity.back(rex)).map((l) => l.runId).at(-1)).toBe("r-yesterday000");
    expect((await stat(path.join(store.folder(rex), "activity.jsonl"))).mode & 0o777).toBe(0o600);
  });

  it("cuts a line that would be too long, the answer first", () => {
    const long = {
      ...lineOf("r-000000000001", 1, 1),
      report: {
        ...report(1),
        answer: "y".repeat(8000),
        files: {
          changed: Array.from({ length: 100 }, (_, i) => `${"f".repeat(4000)}${i}`),
          more: 0,
        },
      },
    };
    const text = lineText(long);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    const parsed = JSON.parse(text) as ActivityLine;
    expect(parsed.report.files).toEqual({ changed: [], more: 100 });
  });
});

describe("a run's budgets", () => {
  const record = (budgets: DawgRecord["budgets"]) => ({ budgets }) as DawgRecord;

  it("are the dawg's own, else the settings', else dawg-code's", () => {
    const own = budgetsOf(
      record({ minutesPerRun: 5 }),
      { budgets: { minutesPerRun: 9, runsPerDay: 3 } },
      1000,
    );
    expect(own).toMatchObject({ minutesPerRun: 5, runsPerDay: 3, askWaitMs: 1000 });
    expect(own.tokensPerRun).toBe(DAWG_RUN_BUDGETS.tokensPerRun);
    expect(budgetsOf(record({ askWaitMinutes: 2 }), {}, 1000).askWaitMs).toBe(120_000);
  });

  /** A run's session as a meter reads it, its status and work beside its turn set by the test. */
  function fakeSession() {
    const listeners: ((event: LoggedEvent) => void)[] = [];
    const asking: (() => void)[] = [];
    const session = {
      status: "idle",
      asking: false,
      workingBeside: false,
      subscribe: (listener: (event: LoggedEvent) => void) => {
        listeners.push(listener);
        return () => {};
      },
      onAsking: (listener: () => void) => {
        asking.push(listener);
        return () => {};
      },
    };
    const status = (status: string, queuePosition: number | null = null) => {
      session.status = status;
      for (const listener of listeners) {
        listener({
          event: "session.status",
          payload: { sessionId: "s", seq: 1, time: 0, status, queuePosition },
        } as unknown as LoggedEvent);
      }
    };
    const askingNow = (on: boolean) => {
      session.asking = on;
      for (const listener of asking) listener();
    };
    return { session: session as unknown as SessionRuntime, fake: session, status, askingNow };
  }

  it("count only work: not the time in line for the model, nor waiting on the person", () => {
    let now = 0;
    const { session, status, askingNow } = fakeSession();
    const passed: string[] = [];
    const meter = new RunMeter(session, {
      now: () => now,
      limits: { workMs: 10_000, tokens: 100, dayLeftMs: 60_000 },
      onLimit: (limit) => passed.push(limit),
      tickMs: 60_000,
    });
    status("working");
    now += 3000;
    status("working", 1); // In line for the model.
    now += 50_000;
    status("working");
    now += 2000;
    status("waiting"); // An ask waits on the person in the run.
    now += 600_000;
    status("working");
    now += 1000;
    askingNow(true); // Its ask waits in the chat that started its chain (review).
    now += 600_000;
    askingNow(false);
    now += 500;
    status("idle");
    expect(meter.workMs).toBe(6500);
    expect(passed).toEqual([]);
    status("working");
    now += 5000;
    status("working", null);
    expect(passed).toEqual(["minutesPerRun"]);
    meter.stop();
  });

  it("count work beside the turn as work, an ask waiting or not (review)", () => {
    let now = 0;
    const { session, fake, status } = fakeSession();
    const passed: string[] = [];
    const meter = new RunMeter(session, {
      now: () => now,
      limits: { workMs: 60_000, tokens: 100, dayLeftMs: 600_000 },
      onLimit: (limit) => passed.push(limit),
      tickMs: 60_000,
    });
    status("working");
    now += 1000;
    // A background subagent starts, and the turn's ask waits on the person.
    fake.workingBeside = true;
    status("waiting");
    now += 59_500;
    status("waiting");
    expect(meter.workMs).toBe(60_500);
    expect(passed).toEqual(["minutesPerRun"]);
    meter.stop();
  });

  it("measure a home without following a link, and say which files changed", async () => {
    const home = path.join(root, "home");
    await mkdir(path.join(home, "sub"), { recursive: true });
    await writeFile(path.join(home, "a.txt"), "a");
    await writeFile(path.join(home, "sub", "b.txt"), "b".repeat(10_000));
    await symlink(root, path.join(home, "out"));
    const before = await measureHome(home);
    expect([...before.files.keys()].sort()).toEqual(["a.txt", "out", "sub/b.txt"]);
    expect(before.bytes).toBeGreaterThanOrEqual(10_000);
    await writeFile(path.join(home, "a.txt"), "changed");
    await writeFile(path.join(home, "c.txt"), "new");
    await rm(path.join(home, "sub", "b.txt"));
    const after = await measureHome(home);
    expect(changedFiles(before, after)).toEqual({
      changed: ["a.txt", "c.txt", "sub/b.txt"],
      more: 0,
    });
    const stopped = await measureHome(home, { entries: 1, ms: 10_000 });
    expect(stopped.complete).toBe(false);
    expect(changedFiles(before, stopped)).toBeNull();
  });
});
