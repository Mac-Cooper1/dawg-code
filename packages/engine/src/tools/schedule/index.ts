/**
 * The scheduling tools, under their documented names and inputs (tools reference; Agent SDK's
 * `CronCreateInput`, `CronListInput`, `CronDeleteInput` and `ScheduleWakeupInput`): CronCreate,
 * CronList, CronDelete and ScheduleWakeup. All wording is dawg's own.
 *
 * They need no permission, as documented: a scheduled prompt runs later as an ordinary turn under
 * the session's own mode and rules, so scheduling one can never do more than the model could do
 * now. They work only in a main session (`../../schedule/runner.ts`); subagents do not get them.
 *
 * `durable` (keeping a task in `.claude/scheduled_tasks.json` across sessions) is accepted and
 * reported as not supported: a task lasts as long as its session, and comes back when the session
 * is resumed.
 */
import type { PermissionSubject } from "../../contracts/permissions.ts";
import type { ToolContext, ToolDefinition, ToolOutput } from "../../contracts/tools.ts";
import { CronError } from "../../schedule/cron.ts";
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

function runnerOf(ctx: ToolContext): ScheduleRunner | null {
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

export const cronCreateTool: ToolDefinition<CronCreateInput> = {
  name: "CronCreate",
  description: `Schedule a prompt to run later in this session, once or repeatedly.
- cron: five fields (minute hour day-of-month month day-of-week) in local time. Each is *, a number, a range 1-5, a step */15 or a list 1,15,30; Sunday is 0 or 7. No names (MON, JAN), no L, W or ?.
- prompt: sent when it fires, as if the person typed it, so make it stand on its own.
- recurring: true (default) repeats; false runs once and is removed. For a one-off, pin minute, hour, day and month ("30 14 6 12 *").
- It fires only while this session is open and idle, with the session's permissions; missed runs are not made up. Recurring runs start up to half an interval late (at most 30 minutes) and end after 30 days; a one-off at :00 or :30 may run up to 90 seconds early. At most ${MAX_SCHEDULED_TASKS} tasks.
- The result gives the 8-character id CronDelete takes.`,
  inputSchema: {
    type: "object",
    properties: {
      cron: { type: "string" },
      prompt: { type: "string" },
      recurring: { type: "boolean" },
      durable: {
        type: "boolean",
        description: "Not supported: tasks last as long as the session.",
      },
    },
    required: ["cron", "prompt"],
    additionalProperties: false,
  },
  readOnly: false,
  permission: () => NONE,
  async execute(input, ctx) {
    const runner = runnerOf(ctx);
    if (runner === null) return text(NO_RUNNER, true);
    try {
      const task = runner.create({
        cron: input.cron,
        prompt: input.prompt,
        recurring: input.recurring !== false,
      });
      const now = runner.now();
      const lines = [
        `Scheduled task ${task.id}: ${task.humanSchedule}. Next run at ${runner.timeText(task.nextFireAt)} (${fromNow(task.nextFireAt, now)}).`,
        task.recurring
          ? `It repeats while this session is open and idle, and expires at ${runner.timeText(task.expiresAt ?? task.nextFireAt)} after one final run.`
          : "It runs once, when this session is open and idle, and is then removed.",
        `Cancel it with CronDelete (id "${task.id}").`,
      ];
      if (input.durable === true) {
        lines.push(
          "durable is not supported here: the task lasts as long as this session, and comes back when the session is resumed.",
        );
      }
      return text(lines.join("\n"));
    } catch (error) {
      return failure(error);
    }
  },
};

export const cronListTool: ToolDefinition<Record<string, never>> = {
  name: "CronList",
  description: "List this session's scheduled tasks and loops: id, schedule, next run and prompt.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  readOnly: true,
  permission: () => NONE,
  async execute(_input, ctx) {
    const runner = runnerOf(ctx);
    if (runner === null) return text(NO_RUNNER, true);
    const state = runner.state();
    if (state.tasks.length === 0) {
      return text(
        `No scheduled tasks.${state.inactiveReason === null ? "" : ` ${state.inactiveReason}`}`,
      );
    }
    const now = runner.now();
    const lines = state.tasks.map((t) => {
      const kind =
        t.loop === "fixed" ? " (loop)" : t.loop === "self-paced" ? " (self-paced loop)" : "";
      const reason = t.reason === null ? "" : ` Reason: ${oneLine(t.reason, 120)}.`;
      return `- ${t.id}${kind}: ${t.humanSchedule}; next run at ${runner.timeText(t.nextFireAt)} (${fromNow(t.nextFireAt, now)}). Prompt: ${oneLine(t.prompt)}${reason}`;
    });
    if (state.inactiveReason !== null) lines.push(state.inactiveReason);
    return text(lines.join("\n"));
  },
};

export const cronDeleteTool: ToolDefinition<CronDeleteInput> = {
  name: "CronDelete",
  description: "Cancel a scheduled task or loop of this session by its 8-character id.",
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
    if (!runner.delete(id)) {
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
