/**
 * Added (Phase 5, round 6): scheduled prompts, `/loop` and monitors (Phase 5 spec, "Scheduled
 * tasks, loops and monitors"; code.claude.com/docs/en/scheduled-tasks and the tools reference's
 * Monitor tool). Additive to protocol version 2: one method, one event, and optional fields on
 * `turn.started`, `SessionSnapshot` and `BackgroundTask`.
 *
 * - A scheduled prompt belongs to one open session. The model makes them with `CronCreate` (a
 *   cron expression, once or recurring), `/loop` makes them for the person (a fixed interval, or
 *   self-paced with the model choosing each next delay through `ScheduleWakeup`). They fire only
 *   while the session is open and idle, as ordinary turns under its permission mode.
 *   `schedules.updated` carries the whole list each time it changes, and is stored, so a replay
 *   rebuilds it; a snapshot carries the latest. `schedules.cancel` takes one away.
 * - A monitor is a background command (`BackgroundTask.monitor`) whose output lines reach the
 *   model as events. Stopping one is `background.stop`, as for any background command.
 * - A turn the engine starts by itself for either says so in `turn.started`'s `origin`, so it is
 *   never shown as something the person typed.
 */
import { z } from "zod";
import { SessionIdSchema, TimestampSchema } from "./common.ts";

/** How `/loop` made a task: on a fixed interval, or self-paced (the model picks each delay). */
export const LoopKindSchema = z.enum(["fixed", "self-paced"]);
export type LoopKind = z.infer<typeof LoopKindSchema>;

/** One scheduled prompt of a session. */
export const ScheduledTaskSchema = z.object({
  /** Eight characters, what `CronDelete` and `schedules.cancel` take. */
  id: z.string().min(1),
  /** The five-field cron expression, in local time; null for a self-paced loop's next wakeup. */
  cron: z.string().nullable(),
  /** For people: "every 5 minutes", "once at 15:00 on 6 Dec", "in 20 minutes (self-paced)". */
  humanSchedule: z.string(),
  /** What is sent when it fires. For a bare `/loop`, the default loop prompt's name. */
  prompt: z.string(),
  recurring: z.boolean(),
  /** Set when `/loop` made it; null when the model scheduled it with `CronCreate`. */
  loop: LoopKindSchema.nullable(),
  createdAt: TimestampSchema,
  /**
   * When it fires next, jitter included. A time already past means it is due and waits for the
   * turn that is running to end.
   */
  nextFireAt: TimestampSchema,
  lastFiredAt: TimestampSchema.nullable(),
  /** How many times it has fired. */
  fireCount: z.number().int().nonnegative(),
  /**
   * When a recurring task (or a loop) ends: nothing runs after this time, so its last run before
   * it is its final one. Null for a one-shot task, which goes once it has fired.
   */
  expiresAt: TimestampSchema.nullable(),
  /** A self-paced loop's reason for its last chosen delay; null otherwise. */
  reason: z.string().nullable(),
  /**
   * Added in review (round 6): true for a bare `/loop`, whose runs read the default loop prompt
   * (loop.md, or dawg's own) each time; `prompt` then only names it. Absent otherwise.
   */
  defaultPrompt: z.boolean().optional(),
});
export type ScheduledTask = z.infer<typeof ScheduledTaskSchema>;

/** A session's scheduled prompts, and whether they can fire. */
export const SchedulesStateSchema = z.object({
  /** Oldest first. */
  tasks: z.array(ScheduledTaskSchema),
  /**
   * False when nothing scheduled fires in this session: `CLAUDE_CODE_DISABLE_CRON` is set, or
   * it is a `dawg -p` run, which ends with its turn.
   */
  active: z.boolean(),
  /** Why not, for people; null while active. */
  inactiveReason: z.string().nullable(),
});
export type SchedulesState = z.infer<typeof SchedulesStateSchema>;

/**
 * The session's scheduled prompts changed: one was added, fired, moved to its next time, expired
 * or was cancelled. Carries the whole list. The common fields are written out here rather than
 * taken from events.ts, which imports this file.
 */
export const SchedulesUpdatedEventSchema = z.object({
  sessionId: SessionIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
  ...SchedulesStateSchema.shape,
});

/**
 * Why the engine started a turn by itself, on `turn.started`. Absent on the person's own turns.
 * - schedule: a scheduled prompt or a loop fired; `prompt` holds what was sent.
 * - monitor: a monitor's output lines arrived while the session was idle; `prompt` holds them.
 */
export const TurnOriginSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("schedule"),
    scheduleId: z.string().min(1),
    humanSchedule: z.string(),
    loop: LoopKindSchema.nullable(),
  }),
  z.object({
    kind: z.literal("monitor"),
    /** The monitor's background task. */
    taskId: z.string().min(1),
    description: z.string(),
    /** Output lines this turn carries (some may have been summarised). */
    lines: z.number().int().nonnegative(),
  }),
]);
export type TurnOrigin = z.infer<typeof TurnOriginSchema>;

export const SchedulesCancelParamsSchema = z.object({
  sessionId: SessionIdSchema,
  id: z.string().min(1),
});

export const SchedulesCancelResultSchema = z.object({
  /** False when no such task was scheduled any more (it fired once and went, or expired). */
  cancelled: z.boolean(),
});

export const SchedulesCancelMethod = {
  params: SchedulesCancelParamsSchema,
  result: SchedulesCancelResultSchema,
};
