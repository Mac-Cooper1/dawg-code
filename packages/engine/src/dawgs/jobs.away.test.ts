/**
 * Phase 6, milestones 15 and 16 together: jobs while the person is away. Only the process that holds
 * the dawgs' host lock fires them, so two copies of dawg-code never run one twice. With the Mac on
 * battery and "Pause on battery" on they wait, the roster saying why, and a time missed makes one
 * run once it is plugged in, or a line saying it did not run after 7 days. One due while dawg-code
 * was closed runs when it opens. One stopped by quitting ends there: its job goes on at its next
 * time, never the same one again.
 */
import { unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "../runtime/engine.ts";
import type { ChatHarness } from "./__fixtures__/chats.ts";
import { activityOf, runBecomes, startRuns, stateOf } from "./__fixtures__/runs.ts";
import type { JobRecord, NewJob } from "./jobs.ts";
import { HOSTING, JOBS, RUNS } from "./words.ts";

let h: ChatHarness;
afterEach(async () => {
  expect(h.problems).toEqual([]);
  await h.close();
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** A job as the person's yes on a card makes it. */
const job = (input: Partial<NewJob> = {}): NewJob => ({
  name: "Morning check",
  cron: "0 * * * *",
  prompt: "Check the dependencies for new versions.",
  recurring: true,
  mode: "default",
  sessionId: "s-weekly",
  replaces: null,
  ...input,
});

/** Two whole looks of a runner, so every job that could fire has. */
async function looked(engine: Engine = h.engine): Promise<void> {
  await engine.runner.look();
  await engine.runner.look();
}

const jobsOf = async (dawgId: string, engine: Engine = h.engine): Promise<JobRecord[]> =>
  (await engine.runner.jobs.read(dawgId)).jobs;

/** How each run of a job's ended, by its name. */
const ends = async (dawgId: string) =>
  (await activityOf(h, dawgId)).map(({ run, report }) => [run.job?.name, report.outcome]);

const SLOW = { timeout: 15_000 };

describe("the one host", () => {
  it("alone fires the jobs: another Dawg Code leaves them until it takes the work over", async () => {
    h = await startRuns({ start: false });
    const rex = await h.make();
    const made = await h.engine.runner.jobs.make(rex, job());
    // Another process hosts: this test's parent, which lives.
    const { file } = h.engine.runner.hostLock;
    const since = new Date().toISOString();
    await writeFile(
      file,
      JSON.stringify({ pid: process.ppid, hostname: hostname(), since, token: "other", by: "app" }),
    );
    h.engine.runner.start();
    h.advanceClock(2 * HOUR);
    await looked();
    expect(await h.engine.runner.inbox.waiting(rex)).toEqual([]);
    expect(await jobsOf(rex)).toEqual([made]);

    // It lets go: this one hosts, and the job runs, once.
    h.mock.addReplies(text("Nothing new."));
    await unlink(file);
    await vi.waitFor(async () => expect(await ends(rex)).toEqual([["Morning check", "finished"]]), {
      timeout: 15_000,
    });
    await looked();
    expect(await ends(rex)).toHaveLength(1);
  });
});

describe("on battery", () => {
  it("jobs wait, the roster says why, and a time missed makes one run once plugged in", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.engine.runner.holdForBattery(true);
    await h.engine.runner.jobs.make(rex, job());
    await looked();
    // None is due yet, so Rex only rests.
    expect((await stateOf(h, rex))?.stateDetail).not.toBe(HOSTING.jobOnBattery);
    h.advanceClock(5 * HOUR);
    await looked();
    expect(await h.engine.runner.inbox.waiting(rex)).toEqual([]);
    expect(await stateOf(h, rex)).toMatchObject({
      state: "resting",
      stateDetail: HOSTING.jobOnBattery,
    });

    h.mock.addReplies(text("Nothing new."));
    h.engine.runner.holdForBattery(false);
    await vi.waitFor(
      async () => expect(await ends(rex)).toEqual([["Morning check", "finished"]]),
      SLOW,
    );
    const [kept] = await jobsOf(rex);
    expect(kept?.job.caughtUp?.missed).toBeGreaterThanOrEqual(5);
    expect(kept?.nextFireAt).toBeGreaterThan(h.engine.runner.jobs.now());
    expect((await stateOf(h, rex))?.stateDetail).not.toBe(HOSTING.jobOnBattery);
  });

  it("a one-off held for over 7 days ends, with a line saying why", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.engine.runner.holdForBattery(true);
    await h.engine.runner.jobs.make(rex, job({ recurring: false }));
    h.advanceClock(9 * DAY);
    await looked();
    const [line] = await activityOf(h, rex);
    expect(line?.report).toMatchObject({ outcome: "failed", why: JOBS.missedLong(7) });
    expect(await jobsOf(rex)).toEqual([]);
  });

  it("a paused dawg's due job leaves it shown as paused", async () => {
    h = await startRuns();
    const rex = await h.make();
    h.engine.runner.holdForBattery(true);
    await h.engine.runner.jobs.make(rex, job());
    await h.engine.dawgs.store.update(rex, { paused: true });
    h.advanceClock(2 * HOUR);
    await looked();
    expect(await stateOf(h, rex)).toMatchObject({ state: "paused" });
  });
});

describe("quitting", () => {
  it("a job due while Dawg Code was closed runs once when it opens", async () => {
    h = await startRuns();
    const rex = await h.make();
    await h.engine.runner.jobs.make(rex, job());
    await h.engine.close();
    h.advanceClock(3 * HOUR);
    h.mock.addReplies(text("Nothing new."));
    const next = h.newEngine();
    next.runner.start();
    await vi.waitFor(
      async () => expect(await ends(rex)).toEqual([["Morning check", "finished"]]),
      SLOW,
    );
    expect((await jobsOf(rex, next))[0]?.job.caughtUp?.missed).toBeGreaterThanOrEqual(3);
  });

  it("stops a job's run where it is: the job goes on at its next time, not the same one", async () => {
    h = await startRuns();
    const rex = await h.make();
    const made = await h.engine.runner.jobs.make(rex, job({ cron: "0 10 * * *" }));
    const slow = { ...text("Never said."), pacing: { firstEventDelayMs: 60_000 } };
    h.mock.addReplies(slow);
    h.advanceClock(made.nextFireAt - h.engine.runner.jobs.now() + 1000);
    const runId = await vi.waitFor(async () => {
      const last = (await jobsOf(rex))[0]?.job.lastRunId;
      expect(last).not.toBeNull();
      return last as string;
    }, SLOW);
    await runBecomes(h.engine, rex, runId, (run) => run.status === "working");
    await vi.waitFor(() => expect(h.mock.chatRequests.length).toBeGreaterThan(0), SLOW);
    // As "Quit completely" does: the runs first, then the engine.
    await h.engine.runner.stopRuns();
    await h.engine.close();
    const [line] = await activityOf(h, rex);
    expect(line).toMatchObject({
      runId,
      run: { job: { id: made.id, name: "Morning check" } },
      report: { outcome: "stopped", why: RUNS.stoppedByClosing },
    });

    // Opened again: nothing runs until tomorrow's time, which was planned as the run was left.
    const next = h.newEngine();
    next.runner.start();
    await looked(next);
    const [kept] = await jobsOf(rex, next);
    expect(kept).toMatchObject({ fireCount: 1, job: { lastRunId: runId, caughtUp: null } });
    expect((kept as JobRecord).nextFireAt).toBeGreaterThan(next.runner.jobs.now());
    expect((kept as JobRecord).nextFireAt - made.nextFireAt).toBeLessThan(2 * DAY);
    expect(await ends(rex)).toEqual([["Morning check", "stopped"]]);
    h.mock.addReplies(text("Nothing new."));
    h.advanceClock((kept as JobRecord).nextFireAt - next.runner.jobs.now() + 1000);
    await vi.waitFor(
      async () =>
        expect(await ends(rex)).toEqual([
          ["Morning check", "stopped"],
          ["Morning check", "finished"],
        ]),
      SLOW,
    );
  });

  it("a one-off stopped so is over, its report saying why", async () => {
    h = await startRuns();
    const rex = await h.make();
    const made = await h.engine.runner.jobs.make(rex, job({ recurring: false }));
    h.mock.addReplies({ ...text("Never said."), pacing: { firstEventDelayMs: 60_000 } });
    h.advanceClock(made.nextFireAt - h.engine.runner.jobs.now() + 1000);
    await vi.waitFor(() => expect(h.mock.chatRequests.length).toBeGreaterThan(0), SLOW);
    await h.engine.runner.stopRuns();
    await h.engine.close();
    expect(await ends(rex)).toEqual([["Morning check", "stopped"]]);
    const next = h.newEngine();
    next.runner.start();
    await looked(next);
    expect(await jobsOf(rex, next)).toEqual([]);
    expect(await ends(rex)).toHaveLength(1);
  });
});
