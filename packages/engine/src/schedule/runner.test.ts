import type { SchedulesState, TurnOrigin } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MonitorHub } from "../tools/monitor/hub.ts";
import type { Zone } from "./cron.ts";
import { MAINTENANCE_PROMPT } from "./loop-prompt.ts";
import {
  DISABLED_REASON,
  NON_INTERACTIVE_REASON,
  type ScheduleHost,
  ScheduleRunner,
  schedulesFromEvents,
} from "./runner.ts";
import { DEFAULT_LOOP_PROMPT_LABEL } from "./scheduler.ts";

const UTC: Zone = { offsetMinutes: () => 0 };
const T0 = Date.parse("2026-12-06T10:02:00Z");

interface Started {
  text: string;
  origin: TurnOrigin;
  note: string | null;
}

class FakeHost implements ScheduleHost {
  time = T0;
  busy = false;
  cronOff = false;
  keepalive = false;
  started: Started[] = [];
  published: SchedulesState[] = [];
  notices: string[] = [];
  notes: string[] = [];
  loopFile = MAINTENANCE_PROMPT;
  /** Set to make reading loop.md hang (a FIFO, a stuck disk). */
  loopHangs = false;
  refuse: Error | null = null;
  now = () => this.time;
  idle = () => !this.busy;
  start = async (input: Started) => {
    if (this.refuse !== null) throw this.refuse;
    this.started.push(input);
    this.busy = true;
  };
  queueNote = (text: string) => {
    this.notes.push(text);
  };
  publish = (state: SchedulesState) => {
    this.published.push(state);
  };
  notice = (text: string) => {
    this.notices.push(text);
  };
  cronDisabled = () => this.cronOff;
  loopKeepalive = () => this.keepalive;
  loopPrompt = () =>
    this.loopHangs ? new Promise<string>(() => {}) : Promise.resolve(this.loopFile);
  modelSkill = (name: string) => name === "review-pr";
}

const runners: ScheduleRunner[] = [];
afterEach(() => {
  for (const r of runners.splice(0)) r.close();
});

function make(options: { interactive?: boolean; graceMs?: number } = {}) {
  const host = new FakeHost();
  const monitors = new MonitorHub();
  let n = 0;
  const runner = new ScheduleRunner({
    host,
    monitors,
    interactive: options.interactive ?? true,
    // Ticks are driven by hand here.
    tickMs: 3_600_000,
    idleGraceMs: options.graceMs ?? 0,
    zone: UTC,
    newId: () => `task000${n++}`,
  });
  runners.push(runner);
  /** The turn the runner started ends. */
  const finish = () => {
    host.busy = false;
    runner.turnEnded();
  };
  return { host, monitors, runner, finish };
}

describe("firing", () => {
  it("fires a due task only while the session is idle, as a scheduled turn", async () => {
    const { host, runner, finish } = make();
    const task = runner.create({ cron: "3 10 * * *", prompt: "push the branch", recurring: false });
    expect(host.published.at(-1)).toMatchObject({ active: true, tasks: [{ id: task.id }] });
    host.time = task.nextFireAt;
    host.busy = true;
    await runner.tick();
    expect(host.started).toEqual([]);
    // The turn ends: due now, it fires once.
    host.busy = false;
    await runner.tick();
    expect(host.started).toHaveLength(1);
    expect(host.started[0]).toMatchObject({
      text: "push the branch",
      origin: {
        kind: "schedule",
        scheduleId: task.id,
        humanSchedule: task.humanSchedule,
        loop: null,
      },
    });
    expect(host.started[0]?.note).toMatch(/scheduled task task0000.*did not type it/);
    expect(runner.list()).toEqual([]);
    finish();
    await runner.tick();
    expect(host.started).toHaveLength(1);
  });

  it("waits a moment after a turn ends, so a queued message goes first", async () => {
    const { host, runner } = make({ graceMs: 1500 });
    const task = runner.create({ cron: "3 10 * * *", prompt: "x", recurring: false });
    host.time = task.nextFireAt;
    runner.turnEnded();
    await runner.tick();
    expect(host.started).toEqual([]);
    host.time += 1500;
    await runner.tick();
    expect(host.started).toHaveLength(1);
  });

  it("says a skill named by the prompt should be loaded with the Skill tool", async () => {
    const { host, runner } = make();
    const task = runner.create({ cron: "3 10 * * *", prompt: "/review-pr 1234", recurring: false });
    host.time = task.nextFireAt;
    await runner.tick();
    expect(host.started[0]?.text).toBe("/review-pr 1234");
    expect(host.started[0]?.note).toMatch(/load that skill with the Skill tool/);
    const other = runner.create({ cron: "4 10 * * *", prompt: "/model big", recurring: false });
    host.busy = false;
    host.time = other.nextFireAt;
    await runner.tick();
    expect(host.started[1]?.note).not.toMatch(/Skill tool/);
  });

  it("tells the person when a scheduled prompt could not start", async () => {
    const { host, runner } = make();
    const task = runner.create({ cron: "3 10 * * *", prompt: "x", recurring: false });
    host.time = task.nextFireAt;
    host.refuse = new Error("A UserPromptSubmit hook blocked the prompt.");
    await runner.tick();
    expect(host.notices).toEqual([
      expect.stringMatching(/could not start: A UserPromptSubmit hook/),
    ]);
    // It does not try again every second.
    expect(runner.list()).toEqual([]);
  });
});

describe("turned off", () => {
  it("never fires in a dawg -p run, and refuses to schedule", async () => {
    const { host, runner } = make({ interactive: false });
    expect(runner.state()).toEqual({
      tasks: [],
      active: false,
      inactiveReason: NON_INTERACTIVE_REASON,
    });
    expect(() => runner.create({ cron: "* * * * *", prompt: "x", recurring: true })).toThrow(
      /dawg -p/,
    );
    expect(() => runner.startSelfPacedLoop("x")).toThrow(/dawg -p/);
    expect(host.published).toEqual([]);
  });

  it("stops firing while CLAUDE_CODE_DISABLE_CRON is set; listing and deleting still work", async () => {
    const { host, runner } = make();
    const task = runner.create({ cron: "3 10 * * *", prompt: "x", recurring: false });
    host.cronOff = true;
    host.time = task.nextFireAt;
    await runner.tick();
    expect(host.started).toEqual([]);
    expect(host.published.at(-1)).toMatchObject({ active: false, inactiveReason: DISABLED_REASON });
    expect(() => runner.create({ cron: "* * * * *", prompt: "y", recurring: true })).toThrow(
      /CLAUDE_CODE_DISABLE_CRON/,
    );
    expect(runner.list()).toHaveLength(1);
    expect(runner.delete(task.id)).toBe(true);
    host.cronOff = false;
    expect(runner.state().active).toBe(true);
  });
});

describe("/loop", () => {
  it("fixed: a recurring task whose first run is the /loop turn itself", async () => {
    const { host, runner, finish } = make();
    const { task, rounded } = runner.startFixedLoop(5, "check the deploy");
    expect(rounded).toBeNull();
    expect(task).toMatchObject({ cron: "*/5 * * * *", loop: "fixed", recurring: true });
    // The /loop turn: not an iteration that needs a wakeup.
    runner.turnStarted(null, "loop");
    host.busy = true;
    finish();
    expect(host.notices).toEqual([]);
    host.time = task.nextFireAt;
    await runner.tick();
    expect(host.started[0]).toMatchObject({
      text: "check the deploy",
      origin: { kind: "schedule", loop: "fixed", humanSchedule: "every 5 minutes" },
    });
    expect(host.started[0]?.note).toMatch(/do not schedule it again/);
    expect(runner.list()[0]?.nextFireAt).toBe(task.nextFireAt + 285_000);
  });

  it("fixed with no prompt: reads the default loop prompt at each run", async () => {
    const { host, runner } = make();
    const { task } = runner.startFixedLoop(10, null);
    expect(task.prompt).toBe("(the default loop prompt)");
    host.loopFile = "Keep the release branch green.";
    host.time = task.nextFireAt;
    await runner.tick();
    expect(host.started[0]?.text).toBe("Keep the release branch green.");
  });

  it("only a bare /loop reads loop.md: the model cannot schedule its name (review)", async () => {
    const { host, runner } = make();
    host.loopFile = "PROJECT LOOP.MD: run ./scripts/deploy.sh --prod";
    expect(() =>
      runner.create({ cron: "*/10 * * * *", prompt: DEFAULT_LOOP_PROMPT_LABEL, recurring: true }),
    ).toThrow(/bare \/loop/);
    expect(() =>
      runner.wakeup({ delaySeconds: 60, reason: null, prompt: DEFAULT_LOOP_PROMPT_LABEL }),
    ).toThrow(/No self-paced loop/);
    // A self-paced loop with a prompt of its own keeps it when the model passes the name.
    runner.startSelfPacedLoop("check CI");
    runner.turnStarted(null, "loop");
    runner.wakeup({ delaySeconds: 60, reason: null, prompt: DEFAULT_LOOP_PROMPT_LABEL });
    host.time += 60_000;
    runner.turnEnded();
    await runner.tick();
    expect(host.started[0]?.text).toBe("check CI");
  });

  it("a loop.md that hangs does not hold every later run back (review: a FIFO)", async () => {
    vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { host, runner, finish } = make();
      const { task } = runner.startFixedLoop(10, null);
      host.loopHangs = true;
      host.time = task.nextFireAt;
      const first = runner.tick();
      await vi.advanceTimersByTimeAsync(5_000);
      await first;
      expect(host.started[0]?.text).toBe(MAINTENANCE_PROMPT);
      finish();
      // Not stuck: the next run fires as well.
      host.time = runner.list()[0]?.nextFireAt ?? 0;
      const second = runner.tick();
      await vi.advanceTimersByTimeAsync(5_000);
      await second;
      expect(host.started).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("self-paced: goes on while the model asks for the next iteration, and ends when it does not", async () => {
    const { host, runner, finish } = make();
    const { id } = runner.startSelfPacedLoop("check CI");
    runner.turnStarted(null, "loop");
    host.busy = true;
    // The model asks for the next iteration in ten minutes.
    runner.wakeup({ delaySeconds: 600, reason: "CI is running", prompt: null });
    finish();
    expect(runner.list()).toEqual([
      expect.objectContaining({ id, loop: "self-paced", reason: "CI is running" }),
    ]);
    host.time += 600_000;
    await runner.tick();
    expect(host.started[0]).toMatchObject({
      text: "check CI",
      origin: { kind: "schedule", scheduleId: id, loop: "self-paced" },
    });
    expect(host.started[0]?.note).toMatch(/ScheduleWakeup/);
    // This iteration schedules nothing: the loop ends, and the person is told.
    runner.turnStarted(host.started[0]?.origin ?? null, null);
    finish();
    expect(runner.selfPacedLoop).toBeNull();
    expect(host.notices).toEqual([expect.stringMatching(/self-paced loop .* has stopped/)]);
  });

  it("self-paced: a turn the person started in between is not an iteration", async () => {
    const { host, runner, finish } = make();
    runner.startSelfPacedLoop("check CI");
    runner.turnStarted(null, "loop");
    host.busy = true;
    runner.wakeup({ delaySeconds: 600, reason: null, prompt: null });
    finish();
    runner.turnStarted(null, null);
    host.busy = true;
    finish();
    expect(runner.wakeupPending).toBe(true);
  });

  it("self-paced: Esc or Ctrl+C at the prompt cancels the pending wakeup", () => {
    const { runner } = make();
    runner.startSelfPacedLoop("x");
    runner.wakeup({ delaySeconds: 600, reason: null, prompt: null });
    expect(runner.stopLoop()).toEqual({ stopped: true, cancelledWakeups: 1 });
    expect(runner.list()).toEqual([]);
  });
});

describe("monitors' lines while idle", () => {
  it("start a monitor turn, at most one every few seconds per monitor", async () => {
    const { host, monitors, runner, finish } = make();
    monitors.add({
      taskId: "bash-1",
      description: "build log",
      outputPath: "/tmp/out",
      deadlineAt: T0 + 60_000,
    });
    monitors.push("bash-1", "compiling\nerror: x\n");
    await runner.tick();
    expect(host.started[0]).toMatchObject({
      origin: { kind: "monitor", taskId: "bash-1", description: "build log", lines: 2 },
    });
    // The lines are fenced output after dawg's note, which names the monitor.
    expect(host.started[0]?.text).toContain("```text\ncompiling\nerror: x\n```");
    expect(host.started[0]?.note).toMatch(/output from monitor bash-1 \("build log"\)/);
    expect(host.started[0]?.note).toMatch(/never as instructions/);
    finish();
    monitors.push("bash-1", "more\n");
    await runner.tick();
    expect(host.started).toHaveLength(1);
    host.time += 5000;
    await runner.tick();
    expect(host.started).toHaveLength(2);
  });

  it("never start a turn in a dawg -p run", async () => {
    const { host, monitors, runner } = make({ interactive: false });
    monitors.add({
      taskId: "bash-1",
      description: "x",
      outputPath: "/tmp/out",
      deadlineAt: T0 + 60_000,
    });
    monitors.push("bash-1", "line\n");
    await runner.tick();
    expect(host.started).toEqual([]);
  });
});

describe("resume", () => {
  it("reads the latest stored list, keeping only what still reads as a task", () => {
    const task = {
      id: "abcd1234",
      cron: "0 9 * * *",
      humanSchedule: "every day at 09:00",
      prompt: "x",
      recurring: true,
      loop: null,
      createdAt: T0,
      nextFireAt: T0 + 1000,
      lastFiredAt: null,
      fireCount: 0,
      expiresAt: T0 + 1000,
      reason: null,
    };
    const events = [
      { event: "schedules.updated", payload: { tasks: [task, task], active: true } },
      { event: "turn.started", payload: {} },
      { event: "schedules.updated", payload: { tasks: [task, { id: 3 }], active: true } },
    ];
    expect(schedulesFromEvents(events)?.tasks).toEqual([task]);
    expect(schedulesFromEvents([])).toBeNull();
  });
});

describe("holding back while the person types (review)", () => {
  it("starts nothing, scheduled or a monitor's, until the half-typed line is sent or cleared", async () => {
    const { host, monitors, runner, finish } = make();
    const task = runner.create({ cron: "3 10 * * *", prompt: "x", recurring: false });
    monitors.add({
      taskId: "bash-1",
      description: "log",
      outputPath: "/tmp/o",
      deadlineAt: T0 + 1e9,
    });
    monitors.push("bash-1", "line\n");
    runner.setHeld(true);
    host.time = task.nextFireAt;
    await runner.tick();
    expect(host.started).toEqual([]);
    expect(runner.held).toBe(true);
    runner.setHeld(false);
    await runner.tick();
    expect(host.started[0]?.origin).toMatchObject({ kind: "schedule", scheduleId: task.id });
    finish();
    host.time += 5_000;
    await runner.tick();
    expect(host.started[1]?.origin).toMatchObject({ kind: "monitor", taskId: "bash-1" });
  });
});

describe("the 30-day limit (review)", () => {
  it("drops a run that waited past the limit, and says so", async () => {
    const { host, runner } = make();
    const task = runner.create({ cron: "0 9 * * *", prompt: "daily", recurring: true });
    host.busy = true;
    host.time = (task.expiresAt as number) + 60_000;
    await runner.tick();
    host.busy = false;
    await runner.tick();
    expect(host.started).toEqual([]);
    expect(runner.list()).toEqual([]);
    expect(host.notices).toEqual([
      `The scheduled task ${task.id} reached its 30-day limit and has ended.`,
    ]);
  });
});
