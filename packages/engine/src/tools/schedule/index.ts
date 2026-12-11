/**
 * The scheduling tools, under their documented names and inputs (tools reference; Agent SDK's
 * `CronCreateInput`, `CronListInput`, `CronDeleteInput` and `ScheduleWakeupInput`): CronCreate,
 * CronList, CronDelete and ScheduleWakeup. All wording is dawg's own.
 *
 * They need no permission, as documented: a scheduled prompt runs later as an ordinary turn under
 * the session's own mode and rules, so scheduling one can never do more than the model could do
 * now. They work only in a main session (`../../schedule/runner.ts`); subagents do not get them.
 *
 * Round 8: `durable: true` keeps the task for the session's folder across sessions and restarts
 * (../../schedule/durable.ts), in dawg's own data folder rather than Claude Code's
 * `.claude/scheduled_tasks.json`. As the Agent SDK's reference says, where it cannot be kept the
 * task is made for the session only, and the result says so ("durable: false").
 *
 * Review (round 8): a durable task runs later with nobody watching, so `durable: true` is the
 * one call here that asks: the request shows the schedule and the whole prompt, and says it runs
 * by itself in later sessions of the folder. Modes, rules, hooks and auto mode's check decide as
 * for any other ask. A turn dawg started by itself cannot make one (the runner refuses), so a task
 * cannot keep itself going.
 */
import type { ScheduledTask } from "@dawg/protocol";
import type { PermissionSubject } from "../../contracts/permissions.ts";
import type { ToolDefinition, ToolOutput, ToolProbeContext } from "../../contracts/tools.ts";
import { CronError } from "../../schedule/cron.ts";
import { durableRunNote, MISSED_RUN_WINDOW_MS } from "../../schedule/durable.ts";
import { type ScheduleRunner, scheduleRunnerOf } from "../../schedule/runner.ts";
import {
  MAX_SCHEDULED_TASKS,
  MAX_WAKEUP_SECONDS,
  MIN_WAKEUP_SECONDS,
  ScheduleError,
  waitText,
} from "../../schedule/scheduler.ts";

export interface CronCreateInput {
  cron: string;
  prompt: string;
  recurring?: boolean;
  durable?: boolean;
}

export interface CronDeleteInput {
  id: string;
}

export interface ScheduleWakeupInput {
  delaySeconds?: number;
  reason?: string;
  prompt?: string;
  noop?: boolean;
  stop?: boolean;
}

function text(value: string, isError = false): ToolOutput {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

const NO_RUNNER = "Scheduled prompts work only in a main session, not in a subagent.";

function runnerOf(ctx: ToolProbeContext): ScheduleRunner | null {
  return scheduleRunnerOf(ctx.state);
}

function failure(error: unknown): ToolOutput {
  if (error instanceof ScheduleError || error instanceof CronError)
    return text(error.message, true);
  throw error;
}

/** "in 4 minutes", "in 2 hours", "now". */
function fromNow(at: number, now: number): string {
  const ms = at - now;
  if (ms < 60_000) return ms <= 0 ? "now" : "in under a minute";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 120) return `in ${minutes} minutes`;
  const hours = Math.round(minutes / 6) / 10;
  if (hours < 48) return `in ${hours} hours`;
  return `in ${Math.round(hours / 24)} days`;
}

function oneLine(value: string, max = 200): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const NONE: PermissionSubject = { kind: "none" };

/**
 * Review (round 8): CronCreate asks only where a durable task would be kept. Where it would not
 * (no runner, scheduling off, no store, or a turn dawg started by itself, which is refused), the
 * call makes at most a task for this session, which needs no permission.
 */
function cronCreatePermission(input: CronCreateInput, ctx: ToolProbeContext): PermissionSubject {
  if (input.durable !== true) return NONE;
  const runner = runnerOf(ctx);
  if (
    runner === null ||
    runner.selfStartedTurn ||
    runner.inactiveReason() !== null ||
    runner.durableUnavailable() !== null
  ) {
    return NONE;
  }
  // Review (round 8): allowed one at a time, so the ask always tells the person a task is kept.
  return { kind: "other", specifier: null, onceOnly: true };
}

export const cronCreateTool: ToolDefinition<CronCreateInput> = {
  name: "CronCreate",
  description: `Schedule a prompt to run later in this session, once or repeatedly.
- cron: five fields (minute hour day-of-month month day-of-week) in local time. Each is *, a number, a range 1-5, a step */15 or a list 1,15,30; Sunday is 0 or 7. No names (MON, JAN), no L, W or ?.
- prompt: sent when it fires, as if the person typed it, so make it stand on its own.
- recurring: true (default) repeats; false runs once and is removed. For a one-off, pin minute, hour, day and month ("30 14 6 12 *").
- It fires only while this session is open and idle, with the session's permissions; missed runs are not made up. Recurring runs start up to half an interval late (at most 30 minutes) and end after 30 days; a one-off at :00 or :30 may run up to 90 seconds early. At most ${MAX_SCHEDULED_TASKS} tasks.
- durable: true keeps it for this folder across sessions and restarts of dawg, only when the person asks for that. The person is asked to approve it first. It then runs while dawg has a session of this folder open and idle, in this permission mode or a stricter one, and a run missed meanwhile runs once. It cannot be made in a turn dawg started by itself (a scheduled run, a monitor's lines). The result says whether it was kept.
- The result gives the 8-character id CronDelete takes.`,
  inputSchema: {
    type: "object",
    properties: {
      cron: { type: "string" },
      prompt: { type: "string" },
      recurring: { type: "boolean" },
      durable: {
        type: "boolean",
        description:
          "true keeps the task for this folder across sessions and restarts of dawg. Default false: it lasts as long as this session.",
      },
    },
    required: ["cron", "prompt"],
    additionalProperties: false,
  },
  readOnly: false,
  permission: cronCreatePermission,
  async execute(input, ctx) {
    const runner = runnerOf(ctx);
    if (runner === null) return text(NO_RUNNER, true);
    const request = {
      cron: input.cron,
      prompt: input.prompt,
      recurring: input.recurring !== false,
    };
    // Round 8: kept for the folder when the session can; else made for the session, and said.
    let notKept: string | null = null;
    if (input.durable === true) {
      notKept = runner.durableUnavailable();
      if (notKept === null) {
        try {
          return text(durableLines(runner, await runner.createDurable(request)).join("\n"));
        } catch (error) {
          if (error instanceof ScheduleError || error instanceof CronError) return failure(error);
          notKept = `dawg's store of durable tasks could not be written (${error instanceof Error ? error.message : String(error)}).`;
        }
      }
    }
    try {
      const task = runner.create(request);
      const now = runner.now();
      const lines = [
        `Scheduled task ${task.id}: ${task.humanSchedule}. Next run at ${runner.timeText(task.nextFireAt)} (${fromNow(task.nextFireAt, now)}).`,
        task.recurring
          ? `It repeats while this session is open and idle, and expires at ${runner.timeText(task.expiresAt ?? task.nextFireAt)} after one final run.`
          : "It runs once, when this session is open and idle, and is then removed.",
        `Cancel it with CronDelete (id "${task.id}").`,
      ];
      if (notKept !== null) {
        lines.push(
          `durable: false. ${notKept} The task lasts as long as this session, and comes back when the session is resumed.`,
        );
      }
      return text(lines.join("\n"));
    } catch (error) {
      return failure(error);
    }
  },
};

/** Round 8: what CronCreate says of a durable task it made. */
function durableLines(runner: ScheduleRunner, task: ScheduledTask): string[] {
  const now = runner.now();
  const days = Math.round(MISSED_RUN_WINDOW_MS / 86_400_000);
  return [
    `Scheduled durable task ${task.id}: ${task.humanSchedule}. Next run at ${runner.timeText(task.nextFireAt)} (${fromNow(task.nextFireAt, now)}).`,
    `durable: true. It is kept for this folder (${runner.durableFolder ?? "this session's folder"}) in dawg's own data folder, outside the repository, across sessions and restarts of dawg.`,
    `It runs only while dawg is running with a session of this folder open and idle (the app, or dawg in a terminal): in this session when it is open, else in another. A run missed while none was open runs once when one opens, if it was due in the last ${days} days; missed runs never pile up.`,
    `It was made in ${task.madeInMode ?? "default"} mode, so it ${durableRunNote(task) ?? "runs in this folder's sessions"}.`,
    task.recurring
      ? `It expires at ${runner.timeText(task.expiresAt ?? task.nextFireAt)} after one final run.`
      : "It runs once and is then removed.",
    `Cancel it with CronDelete (id "${task.id}") from any session of this folder. Deleting this session removes it too.`,
  ];
}

export const cronListTool: ToolDefinition<Record<string, never>> = {
  name: "CronList",
  description:
    "List this session's scheduled tasks and loops, and this folder's durable tasks: id, schedule, next run and prompt.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  readOnly: true,
  permission: () => NONE,
  async execute(_input, ctx) {
    const runner = runnerOf(ctx);
    if (runner === null) return text(NO_RUNNER, true);
    const state = runner.state();
    if (state.tasks.length === 0) {
      const problem = runner.durableProblem();
      return text(
        `No scheduled tasks.${state.inactiveReason === null ? "" : ` ${state.inactiveReason}`}${problem === null ? "" : ` ${problem}`}`,
      );
    }
    const now = runner.now();
    const lines = state.tasks.map((t) => {
      const kind =
        t.loop === "fixed"
          ? " (loop)"
          : t.loop === "self-paced"
            ? " (self-paced loop)"
            : t.durable === true
              ? " (durable: kept for this folder)"
              : "";
      const reason = t.reason === null ? "" : ` Reason: ${oneLine(t.reason, 120)}.`;
      const runs = durableRunNote(t);
      const where = runs === null ? "" : ` It ${runs}.`;
      return `- ${t.id}${kind}: ${t.humanSchedule}; next run at ${runner.timeText(t.nextFireAt)} (${fromNow(t.nextFireAt, now)}). Prompt: ${oneLine(t.prompt)}${reason}${where}`;
    });
    if (state.inactiveReason !== null) lines.push(state.inactiveReason);
    const problem = runner.durableProblem();
    if (problem !== null) lines.push(problem);
    return text(lines.join("\n"));
  },
};

export const cronDeleteTool: ToolDefinition<CronDeleteInput> = {
  name: "CronDelete",
  description:
    "Cancel a scheduled task or loop of this session, or a durable task of this folder, by its 8-character id.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string" } },
    required: ["id"],
    additionalProperties: false,
  },
  readOnly: false,
  permission: () => NONE,
  async execute(input, ctx) {
    const runner = runnerOf(ctx);
    if (runner === null) return text(NO_RUNNER, true);
    const id = input.id.trim();
    let deleted: boolean;
    try {
      deleted = await runner.deleteNow(id);
    } catch (error) {
      return text(
        `The task ${oneLine(id, 40)} could not be cancelled: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
    if (!deleted) {
      const ids = runner.list().map((t) => t.id);
      return text(
        `No scheduled task has the id "${oneLine(id, 40)}".${ids.length === 0 ? " There are none." : ` The tasks are: ${ids.join(", ")}.`}`,
        true,
      );
    }
    return text(`Cancelled scheduled task ${id}.`);
  },
};

export const scheduleWakeupTool: ToolDefinition<ScheduleWakeupInput> = {
  name: "ScheduleWakeup",
  description: `End each iteration of this session's self-paced /loop by choosing when the next one runs.
- delaySeconds: ${MIN_WAKEUP_SECONDS} to ${MAX_WAKEUP_SECONDS}; others are brought within. Shorter while something is changing, longer when nothing is pending.
- reason: why that delay, in a short sentence the person sees.
- prompt: the next iteration's prompt, only if it should change.
- stop: true ends the loop. noop: true changes nothing.`,
  inputSchema: {
    type: "object",
    properties: {
      delaySeconds: { type: "number" },
      reason: { type: "string" },
      prompt: { type: "string" },
      noop: { type: "boolean" },
      stop: { type: "boolean" },
    },
    additionalProperties: false,
  },
  readOnly: false,
  permission: () => NONE,
  async execute(input, ctx) {
    const runner = runnerOf(ctx);
    if (runner === null) return text(NO_RUNNER, true);
    if (input.stop === true) {
      const result = runner.stopLoop();
      if (!result.stopped)
        return text("No self-paced loop is running, so there was nothing to stop.");
      return text(
        `The self-paced loop has ended.${result.cancelledWakeups > 0 ? " Its pending wakeup was cancelled." : ""}`,
      );
    }
    if (input.noop === true) {
      return text(
        runner.wakeupPending
          ? "Nothing changed: the pending wakeup stays as it is."
          : "Nothing changed. No wakeup is pending, so the loop ends after this iteration unless you schedule one.",
      );
    }
    if (input.delaySeconds === undefined) {
      return text(
        `Give delaySeconds (${MIN_WAKEUP_SECONDS} to ${MAX_WAKEUP_SECONDS}), or stop: true to end the loop.`,
        true,
      );
    }
    try {
      const result = runner.wakeup({
        delaySeconds: input.delaySeconds,
        reason: input.reason?.trim() || null,
        prompt: input.prompt ?? null,
      });
      const clamped = result.wasClamped
        ? ` (${input.delaySeconds} seconds is outside ${MIN_WAKEUP_SECONDS} to ${MAX_WAKEUP_SECONDS}, so it was brought within)`
        : "";
      return text(
        `The next iteration runs in ${waitText(result.clampedDelaySeconds)}${clamped}, at ${runner.timeText(result.scheduledFor)}.`,
      );
    } catch (error) {
      return failure(error);
    }
  },
};

/** The scheduling tools, in their order in the tool list. */
export const SCHEDULE_TOOLS = [cronCreateTool, cronListTool, cronDeleteTool, scheduleWakeupTool];

/** Tools a subagent never gets: its turns end with its task, so nothing it schedules could run. */
export const SCHEDULE_TOOL_NAMES = SCHEDULE_TOOLS.map((t) => t.name);
