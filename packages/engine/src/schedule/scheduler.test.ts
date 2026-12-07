import type { ScheduledTask } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { parseCron, type Zone } from "./cron.ts";
import { intervalToCron, parseLoopArguments } from "./interval.ts";
import { oneShotLead, recurringDelay, taskFraction } from "./jitter.ts";
import {
  DEFAULT_LOOP_PROMPT_LABEL,
  MAX_SCHEDULED_TASKS,
  ScheduleError,
  SessionSchedules,
  TASK_MAX_AGE_MS,
} from "./scheduler.ts";

const UTC: Zone = { offsetMinutes: () => 0 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-06T10:02:00Z");

function schedules(ids?: string[]): SessionSchedules {
  let n = 0;
  return new SessionSchedules({
    zone: UTC,
    newId: () => ids?.[n++] ?? (n++).toString(16).padStart(8, "0"),
  });
}

function randomIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
  );
}

describe("jitter", () => {
  it("delays a recurring run by a fixed share of half its gap, at most 30 minutes", () => {
    const cases: [string, number][] = [
      ["*/10 * * * *", 5 * MINUTE],
      ["*/30 * * * *", 15 * MINUTE],
      ["0 * * * *", 30 * MINUTE],
      ["0 9 * * *", 30 * MINUTE],
    ];
    for (const [expr, max] of cases) {
      const cron = parseCron(expr);
      const slot = Date.parse("2026-12-06T09:00:00Z");
      const delays = randomIds(200).map((id) => recurringDelay(cron, slot, id, UTC));
      expect(Math.min(...delays), expr).toBeGreaterThanOrEqual(0);
      expect(Math.max(...delays), expr).toBeLessThan(max);
      // Spread over the allowance, not bunched.
      expect(Math.max(...delays), expr).toBeGreaterThan(max * 0.8);
    }
  });

  it("is the same for every run of an evenly spaced task, and follows the gap otherwise", () => {
    const hourly = parseCron("0 * * * *");
    const a = recurringDelay(hourly, Date.parse("2026-12-06T09:00:00Z"), "abc", UTC);
    const b = recurringDelay(hourly, Date.parse("2026-12-06T14:00:00Z"), "abc", UTC);
    expect(a).toBe(b);
    // :00 and :15: a 15-minute gap, then a 45-minute one.
    const uneven = parseCron("0,15 * * * *");
    expect(recurringDelay(uneven, Date.parse("2026-12-06T09:00:00Z"), "abc", UTC)).toBeLessThan(
      7.5 * MINUTE,
    );
    expect(recurringDelay(uneven, Date.parse("2026-12-06T09:15:00Z"), "abc", UTC)).toBeLessThan(
      22.5 * MINUTE,
    );
    expect(taskFraction("abc")).toBe(taskFraction("abc"));
  });

  it("runs a one-shot task up to 90 seconds early only on the hour or half hour", () => {
    for (const id of randomIds(100)) {
      const lead = oneShotLead(Date.parse("2026-12-06T15:00:00Z"), id, UTC);
      expect(lead).toBeGreaterThanOrEqual(0);
      expect(lead).toBeLessThan(90_000);
      expect(oneShotLead(Date.parse("2026-12-06T15:30:00Z"), id, UTC)).toBeLessThan(90_000);
      expect(oneShotLead(Date.parse("2026-12-06T15:07:00Z"), id, UTC)).toBe(0);
    }
  });
});

describe("scheduled tasks", () => {
  it("gives 8-character ids and plans the first run", () => {
    const s = new SessionSchedules({ zone: UTC });
    const task = s.add({ cron: "7 * * * *", prompt: "check", recurring: true }, T0);
    expect(task.id).toMatch(/^[0-9a-f]{8}$/);
    expect(task.cron).toBe("7 * * * *");
    expect(task.humanSchedule).toBe("every hour at :07");
    const slot = Date.parse("2026-12-06T10:07:00Z");
    expect(task.nextFireAt).toBeGreaterThanOrEqual(slot);
    expect(task.nextFireAt).toBeLessThan(slot + 30 * MINUTE);
    expect(task.expiresAt).toBe(T0 + TASK_MAX_AGE_MS);
  });

  it("holds at most 50 tasks", () => {
    const s = schedules();
    for (let i = 0; i < MAX_SCHEDULED_TASKS; i++) {
      s.add({ cron: "0 9 * * *", prompt: `task ${i}`, recurring: true }, T0);
    }
    expect(() => s.add({ cron: "0 9 * * *", prompt: "one more", recurring: true }, T0)).toThrow(
      ScheduleError,
    );
    expect(s.size).toBe(MAX_SCHEDULED_TASKS);
    // Deleting one makes room again.
    s.delete(s.list()[0]?.id ?? "");
    s.add({ cron: "0 9 * * *", prompt: "one more", recurring: true }, T0);
  });

  it("counts a self-paced loop among the 50 between its wakeups (review: ScheduleWakeup made a 51st)", () => {
    const s = schedules();
    for (let i = 0; i < MAX_SCHEDULED_TASKS - 1; i++) {
      s.add({ cron: "0 9 * * *", prompt: `task ${i}`, recurring: true }, T0);
    }
    s.startSelfPaced({ prompt: "loop" }, T0);
    // The loop holds the 50th place, with no wakeup listed yet.
    expect(() => s.add({ cron: "0 9 * * *", prompt: "p49", recurring: true }, T0)).toThrow(
      /50 scheduled tasks/,
    );
    s.wakeup({ delaySeconds: 60, reason: null, prompt: null }, T0);
    expect(s.size).toBe(MAX_SCHEDULED_TASKS);
    // Fired, it gives its place back to no one: the next wakeup still fits.
    const loopId = s.selfPacedLoop as string;
    s.fire(loopId, T0 + MINUTE);
    expect(() => s.add({ cron: "0 9 * * *", prompt: "p49", recurring: true }, T0)).toThrow(
      ScheduleError,
    );
    s.wakeup({ delaySeconds: 60, reason: null, prompt: null }, T0 + MINUTE);
    expect(s.size).toBe(MAX_SCHEDULED_TASKS);
  });

  it("refuses an empty prompt, a bad expression and a date that never comes", () => {
    const s = schedules();
    expect(() => s.add({ cron: "0 9 * * *", prompt: "  ", recurring: true }, T0)).toThrow(/empty/);
    expect(() => s.add({ cron: "0 9 * *", prompt: "x", recurring: true }, T0)).toThrow(/five/);
    expect(() => s.add({ cron: "0 0 31 2 *", prompt: "x", recurring: false }, T0)).toThrow(/never/);
    expect(s.size).toBe(0);
  });

  it("runs */5 four minutes 45 seconds apart, starting 15 seconds before the mark", () => {
    const s = schedules(["fivefive"]);
    const task = s.add({ cron: "*/5 * * * *", prompt: "poll", recurring: true }, T0);
    expect(task.nextFireAt).toBe(Date.parse("2026-12-06T10:04:45Z"));
    const fired = s.fire(task.id, task.nextFireAt);
    expect(fired?.nextFireAt).toBe(task.nextFireAt + 285_000);
    // A late run (the session was busy) counts from when it ran.
    const late = (fired?.nextFireAt ?? 0) + 2 * MINUTE;
    expect(s.fire(task.id, late)?.nextFireAt).toBe(late + 285_000);
  });

  it("removes a one-shot task once it fires, and never plans it before it was made", () => {
    const s = schedules(["oneshot1"]);
    const task = s.add({ cron: "3 10 * * *", prompt: "remind", recurring: false }, T0);
    expect(task.nextFireAt).toBe(Date.parse("2026-12-06T10:03:00Z"));
    expect(task.humanSchedule).toBe("once at 10:03 on 6 Dec");
    expect(s.due(task.nextFireAt - 1)).toBeNull();
    expect(s.due(task.nextFireAt)?.id).toBe(task.id);
    const fired = s.fire(task.id, task.nextFireAt);
    expect(fired?.last).toBe(true);
    expect(s.size).toBe(0);
    // On the hour, made a moment before: early, but not before it was made.
    const soon = Date.parse("2026-12-06T10:59:50Z");
    const t2 = s.add({ cron: "0 11 * * *", prompt: "x", recurring: false }, soon);
    expect(t2.nextFireAt).toBeGreaterThanOrEqual(soon);
    expect(t2.nextFireAt).toBeLessThanOrEqual(Date.parse("2026-12-06T11:00:00Z"));
  });

  it("does not make up runs missed while the session was busy", () => {
    const s = schedules(["hourly01"]);
    const task = s.add({ cron: "0 * * * *", prompt: "check", recurring: true }, T0);
    const delay = task.nextFireAt - Date.parse("2026-12-06T11:00:00Z");
    // Busy from 11:00 until 14:40: it fires once, and its next run is still ahead.
    const busyUntil = Date.parse("2026-12-06T14:40:00Z");
    expect(s.due(busyUntil)?.id).toBe(task.id);
    const fired = s.fire(task.id, busyUntil);
    expect(fired?.last).toBe(false);
    const expected =
      Date.parse("2026-12-06T14:00:00Z") + delay > busyUntil
        ? Date.parse("2026-12-06T14:00:00Z") + delay
        : Date.parse("2026-12-06T15:00:00Z") + delay;
    expect(fired?.nextFireAt).toBe(expected);
    expect(s.due(busyUntil)).toBeNull();
  });

  it("ends a recurring task at 30 days: its last run before then is the final one", () => {
    const s = schedules(["expiring"]);
    const task = s.add({ cron: "0 9 * * *", prompt: "daily", recurring: true }, T0);
    const before = s.fire(task.id, T0 + TASK_MAX_AGE_MS - 2 * DAY);
    expect(before?.last).toBe(false);
    // The next day's run would come after the limit, so this one is the last.
    const final = s.fire(task.id, T0 + TASK_MAX_AGE_MS - HOUR);
    expect(final?.last).toBe(true);
    expect(final?.recurring).toBe(true);
    expect(s.size).toBe(0);
  });

  it("never runs anything after the limit (review: a yearly cron ran again a year on)", () => {
    const s = schedules(["yearly01", "daily001", "never001"]);
    const yearly = s.add({ cron: "0 9 1 1 *", prompt: "happy new year", recurring: true }, T0);
    const fired = s.fire(yearly.id, yearly.nextFireAt);
    expect(fired).toMatchObject({ last: true, nextFireAt: null });
    expect(s.get(yearly.id)).toBeNull();
    // A run still waiting (the session was busy) when the limit passes is dropped, not run.
    const daily = s.add({ cron: "0 9 * * *", prompt: "daily", recurring: true }, T0);
    const expiresAt = daily.expiresAt as number;
    expect(s.expire(expiresAt)).toEqual([]);
    expect(s.expire(expiresAt + 1)).toEqual([daily.id]);
    expect(s.due(expiresAt + HOUR)).toBeNull();
    // A recurring task whose first run is after the limit is refused, not kept for nothing.
    expect(() => s.add({ cron: "0 9 1 6 *", prompt: "in June", recurring: true }, T0)).toThrow(
      /30-day limit/,
    );
  });

  it("refuses the default loop prompt's name as a prompt; only a bare /loop's flag reads loop.md", () => {
    const s = schedules(["model001", "loop0001"]);
    expect(() =>
      s.add({ cron: "*/10 * * * *", prompt: DEFAULT_LOOP_PROMPT_LABEL, recurring: true }, T0),
    ).toThrow(ScheduleError);
    expect(() =>
      s.add(
        { cron: "*/10 * * * *", prompt: `  ${DEFAULT_LOOP_PROMPT_LABEL} `, recurring: true },
        T0,
      ),
    ).toThrow(/bare \/loop/);
    const bare = s.add(
      { cron: "*/10 * * * *", prompt: "", recurring: true, loop: "fixed", defaultPrompt: true },
      T0,
    );
    expect(s.isDefaultPrompt(bare.id)).toBe(true);
    expect(bare).toMatchObject({ prompt: DEFAULT_LOOP_PROMPT_LABEL, defaultPrompt: true });
    const written = s.add({ cron: "*/10 * * * *", prompt: "check CI", recurring: true }, T0);
    expect(s.isDefaultPrompt(written.id)).toBe(false);
    expect(written).not.toHaveProperty("defaultPrompt");
  });

  it("deletes by id, and says when there was none", () => {
    const s = schedules(["deleteme"]);
    s.add({ cron: "0 9 * * *", prompt: "x", recurring: true }, T0);
    expect(s.delete("nothere")).toBe(false);
    expect(s.delete("deleteme")).toBe(true);
    expect(s.list()).toEqual([]);
  });
});

describe("self-paced loops", () => {
  it("wakes only a loop that runs, within one minute and one hour", () => {
    const s = schedules(["loop0001"]);
    expect(() => s.wakeup({ delaySeconds: 300, reason: null, prompt: null }, T0)).toThrow(
      /No self-paced loop/,
    );
    const { id } = s.startSelfPaced({ prompt: "check CI" }, T0);
    expect(id).toBe("loop0001");
    const short = s.wakeup({ delaySeconds: 10, reason: "build almost done", prompt: null }, T0);
    expect(short).toMatchObject({ clampedDelaySeconds: 60, wasClamped: true });
    const long = s.wakeup({ delaySeconds: 5000, reason: "quiet", prompt: null }, T0);
    expect(long).toMatchObject({ clampedDelaySeconds: 3600, wasClamped: true });
    const ok = s.wakeup({ delaySeconds: 420, reason: "waiting on review", prompt: null }, T0);
    expect(ok).toMatchObject({ clampedDelaySeconds: 420, wasClamped: false });
    expect(ok.scheduledFor).toBe(T0 + 420_000);
    // One pending wakeup, shown as a one-shot task.
    expect(s.list()).toEqual([
      expect.objectContaining({
        id,
        loop: "self-paced",
        recurring: false,
        cron: null,
        reason: "waiting on review",
        humanSchedule: "in 7 minutes (self-paced)",
      }),
    ]);
  });

  it("ends when an iteration schedules nothing, and goes on when it does", () => {
    const s = schedules(["loop0002"]);
    const { id } = s.startSelfPaced({ prompt: "check CI" }, T0);
    s.wakeup({ delaySeconds: 600, reason: null, prompt: null }, T0);
    expect(s.iterationEnded(id, T0, false)).toBe("continues");
    // The wakeup fires: a new iteration, which schedules nothing.
    const fired = s.fire(id, T0 + 600_000);
    expect(fired).toMatchObject({ loop: "self-paced", prompt: "check CI", last: true });
    expect(s.iterationEnded(id, T0 + 660_000, false)).toBe("ended");
    expect(s.selfPacedLoop).toBeNull();
    expect(s.size).toBe(0);
  });

  it("with the keepalive, gives a later iteration one extra run about 20 minutes on", () => {
    const s = schedules(["loop0003"]);
    const { id } = s.startSelfPaced({ prompt: null }, T0);
    // The first iteration scheduling nothing ends the loop, keepalive or not.
    expect(s.iterationEnded(id, T0, true)).toBe("ended");
    const again = s.startSelfPaced({ prompt: null }, T0).id;
    expect(s.list()).toEqual([]);
    s.wakeup({ delaySeconds: 60, reason: null, prompt: null }, T0);
    s.fire(again, T0 + 60_000);
    expect(s.iterationEnded(again, T0 + 90_000, true)).toBe("kept-alive");
    expect(s.get(again)).toMatchObject({
      nextFireAt: T0 + 90_000 + 20 * MINUTE,
      prompt: DEFAULT_LOOP_PROMPT_LABEL,
    });
    s.fire(again, T0 + 90_000 + 20 * MINUTE);
    expect(s.iterationEnded(again, T0 + 22 * MINUTE, true)).toBe("ended");
  });

  it("stops at once, cancelling the pending wakeup", () => {
    const s = schedules(["loop0004"]);
    s.startSelfPaced({ prompt: "x" }, T0);
    s.wakeup({ delaySeconds: 600, reason: null, prompt: null }, T0);
    expect(s.wakeupPending).toBe(true);
    expect(s.stopSelfPaced()).toEqual({ stopped: true, cancelledWakeups: 1 });
    expect(s.stopSelfPaced()).toEqual({ stopped: false, cancelledWakeups: 0 });
    expect(s.size).toBe(0);
  });

  it("refuses to wake a loop past its 30 days", () => {
    const s = schedules(["loop0005"]);
    s.startSelfPaced({ prompt: "x" }, T0);
    expect(() =>
      s.wakeup({ delaySeconds: 600, reason: null, prompt: null }, T0 + TASK_MAX_AGE_MS),
    ).toThrow(/30 days/);
    expect(s.selfPacedLoop).toBeNull();
  });
});

describe("resume", () => {
  const stored = (over: Partial<ScheduledTask>): ScheduledTask => ({
    id: "stored01",
    cron: "0 * * * *",
    humanSchedule: "every hour",
    prompt: "check",
    recurring: true,
    loop: null,
    createdAt: T0 - 2 * HOUR,
    nextFireAt: T0 - HOUR,
    lastFiredAt: null,
    fireCount: 3,
    expiresAt: T0 - 2 * HOUR + TASK_MAX_AGE_MS,
    reason: null,
    ...over,
  });

  it("brings back what is still due later, and leaves out the rest with a reason", () => {
    const s = schedules();
    const outcome = s.restore(
      [
        stored({}),
        stored({ id: "oneshot2", recurring: false, cron: "0 9 * * *", expiresAt: null }),
        stored({
          id: "oneshot3",
          recurring: false,
          cron: "0 9 7 12 *",
          nextFireAt: T0 + 20 * HOUR,
          expiresAt: null,
        }),
        stored({ id: "expired1", expiresAt: T0 - MINUTE }),
        stored({ id: "selfpace", cron: null, loop: "self-paced", recurring: false }),
      ],
      T0,
    );
    expect(outcome.restored).toBe(2);
    expect(outcome.dropped).toEqual([
      expect.stringContaining("oneshot2"),
      expect.stringContaining("expired1"),
      expect.stringContaining("/loop again"),
    ]);
    // Missed runs are not made up: the next is the first after now, with jitter.
    const hourly = s.get("stored01");
    expect(hourly?.nextFireAt).toBeGreaterThan(T0);
    expect(hourly?.nextFireAt).toBeGreaterThanOrEqual(Date.parse("2026-12-06T11:00:00Z"));
    expect(hourly).toMatchObject({ fireCount: 3, createdAt: T0 - 2 * HOUR });
    expect(s.get("oneshot3")?.nextFireAt).toBe(T0 + 20 * HOUR);
    expect(s.due(T0)).toBeNull();
  });
});

describe("/loop arguments", () => {
  it("reads a leading interval, a trailing clause, or neither", () => {
    expect(parseLoopArguments("5m check the deploy")).toEqual({
      interval: { text: "5m", minutes: 5 },
      prompt: "check the deploy",
    });
    expect(parseLoopArguments("check the deploy every 2 hours")).toEqual({
      interval: { text: "every 2 hours", minutes: 120 },
      prompt: "check the deploy",
    });
    expect(parseLoopArguments("tidy up, every day")).toMatchObject({
      interval: { minutes: 1440 },
      prompt: "tidy up",
    });
    expect(parseLoopArguments("30s ping")).toMatchObject({ interval: { minutes: 1 } });
    expect(parseLoopArguments("90s ping")).toMatchObject({ interval: { minutes: 2 } });
    expect(parseLoopArguments("15m")).toEqual({
      interval: { text: "15m", minutes: 15 },
      prompt: null,
    });
    expect(parseLoopArguments("")).toEqual({ interval: null, prompt: null });
    expect(parseLoopArguments("check every file")).toEqual({
      interval: null,
      prompt: "check every file",
    });
    expect(parseLoopArguments("3 tests are failing, fix them")).toEqual({
      interval: null,
      prompt: "3 tests are failing, fix them",
    });
  });

  it("turns intervals into clean cron steps, rounding the rest and saying so", () => {
    const now = new Date(2026, 11, 6, 10, 17);
    expect(intervalToCron(1, now)).toEqual({ cron: "* * * * *", minutes: 1, rounded: null });
    expect(intervalToCron(5, now)).toEqual({ cron: "*/5 * * * *", minutes: 5, rounded: null });
    expect(intervalToCron(7, now)).toMatchObject({ cron: "*/6 * * * *", minutes: 6 });
    expect(intervalToCron(7, now).rounded).toMatch(/every 6 minutes/);
    expect(intervalToCron(60, now)).toEqual({ cron: "17 * * * *", minutes: 60, rounded: null });
    // 90 minutes is as far from 1 hour as from 2: the longer wins.
    expect(intervalToCron(90, now)).toMatchObject({ cron: "17 */2 * * *", minutes: 120 });
    expect(intervalToCron(1440, now)).toEqual({
      cron: "17 10 * * *",
      minutes: 1440,
      rounded: null,
    });
    expect(intervalToCron(10_080, now)).toMatchObject({ cron: "17 10 * * 0" });
    expect(intervalToCron(30 * 1440, now)).toMatchObject({ minutes: 10_080 });
  });
});
