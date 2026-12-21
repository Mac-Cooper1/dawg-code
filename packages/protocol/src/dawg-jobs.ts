/**
 * Jobs (Phase 6, milestone 15; the spec's "Jobs"): a dawg's saved prompts that run on a schedule.
 * Additive to protocol version 3: four methods, one event of the roster's kind, and the optional
 * `DawgRun.job` (dawg-handoffs.ts) and `PermissionRequest.dawgJob` (dawg-job-ask.ts).
 *
 * - **Only the person makes one.** A dawg asks in a chat (`CronCreate` with `durable: true`), and
 *   the person answers a card that shows the schedule and the whole prompt. Nothing else makes,
 *   renews or changes what a job does: no method here makes one.
 * - **A job fires into its dawg's inbox,** with no chat open, as a run with cause `job` and the
 *   job's name in `DawgRun.job`. A paused job, a paused dawg and "Pause all" start nothing. A time
 *   missed (dawg-code closed, the Mac asleep or on battery, the dawgs paused) makes one run when it
 *   can, if it was due within the last 7 days, never a backlog; and a job whose last run still waits in the
 *   inbox does not leave a second.
 * - **The person's own client** pauses, resumes, changes the schedule of, runs now and deletes a
 *   job. Changing what it does asks again, in a chat.
 * - Its runs work in the mode it was approved in, or the dawg's mode when that is stricter.
 * - Milestone 18: a job may start on an event in place of a schedule (`DawgJob.trigger`,
 *   dawg-triggers.ts). It is listed with the others and the same methods hold for it, but for a new
 *   schedule, which it has none of.
 * - `dawg.jobsChanged` tells a connection that called `dawg.watch` that a dawg's jobs changed, by
 *   this engine or another process: `dawg.jobs` reads them again.
 */
import { z } from "zod";
import { PermissionModeSchema, TimestampSchema } from "./common.ts";
import { DAWG_JOB_ID_PATTERN, DAWG_JOB_LIMITS } from "./dawg-job-ask.ts";
import { DawgRunInfoSchema } from "./dawg-runs.ts";
import { DawgJobTriggerSchema } from "./dawg-triggers.ts";
import { DawgEventBaseSchema, DawgIdSchema } from "./dawgs.ts";

export const DawgJobIdSchema = z.string().regex(DAWG_JOB_ID_PATTERN);

/** One job of a dawg, as the Jobs view shows it. */
export const DawgJobSchema = z.object({
  id: DawgJobIdSchema,
  dawgId: DawgIdSchema,
  /** Its name, as the person approved it. Notifications use it, never the prompt. */
  name: z.string(),
  /** The five fields of its schedule, in local time, and the schedule in dawg-code's words. */
  cron: z.string(),
  schedule: z.string(),
  /** False: it runs once, and is then gone. */
  recurring: z.boolean(),
  /** The whole prompt each run is given, as the person approved it. */
  prompt: z.string().max(DAWG_JOB_LIMITS.promptCharacters * 12),
  /** Paused: it does not fire until it is resumed, and its next time is planned from then. */
  paused: z.boolean(),
  /**
   * When it is due next, as planned. While it is paused, or its dawg is, or "Pause all" is on, or
   * the battery holds it (`DawgHost.onBattery`), it waits past this time; a client says so.
   */
  nextAt: TimestampSchema,
  /** The mode it was approved in. Its runs work in it, or in the dawg's mode when stricter. */
  mode: PermissionModeSchema,
  /** When the person approved it, and in which chat; the chat's title, when it has one. */
  createdAt: TimestampSchema,
  madeIn: z.object({ sessionId: z.string(), title: z.string().nullable() }).nullable(),
  /** Its last run, from its schedule or "Run now", as `dawg.runs` gives it; null before any. */
  lastRun: DawgRunInfoSchema.nullable(),
  /**
   * Set when its last run stood for several times it was due and missed (dawg-code closed, the Mac
   * asleep or on battery, the dawgs paused): how many, and when the one run was left in the inbox.
   */
  caughtUp: z.object({ missed: z.number().int().min(2), at: TimestampSchema }).nullable(),
  /**
   * Added (milestone 18): it starts on an event. `schedule` is then the event in words, `cron` is
   * empty, `recurring` true and `nextAt` 0: it has no next time.
   */
  trigger: DawgJobTriggerSchema.optional(),
});
export type DawgJob = z.infer<typeof DawgJobSchema>;

/**
 * A dawg's jobs, oldest first. `problem` says why its jobs file is not used, when it cannot be
 * read as dawg-code writes it: none of it runs, and a new job moves it aside.
 */
export const DawgJobsMethod = {
  params: z.object({ dawgId: DawgIdSchema }),
  result: z.object({ jobs: z.array(DawgJobSchema), problem: z.string().nullable() }),
};

/**
 * The person pauses or resumes a job, or changes when it runs. A new schedule is five cron fields
 * in local time, checked as `CronCreate` checks them; one refused is an `InvalidParams` error whose
 * `data.field` is `cron`. What the job does never changes here. Milestone 18: a trigger takes no
 * `cron`, refused the same way; what starts it changes on a card in a chat.
 */
export const DawgJobUpdateMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    jobId: DawgJobIdSchema,
    paused: z.boolean().optional(),
    cron: z.string().min(1).max(200).optional(),
  }),
  result: z.object({ job: DawgJobSchema }),
};

/**
 * The person deletes a job. A run of it still in the inbox goes too, stopped before it started;
 * one at work goes on. False when the dawg had no such job.
 */
export const DawgJobRemoveMethod = {
  params: z.object({ dawgId: DawgIdSchema, jobId: DawgJobIdSchema }),
  result: z.object({ removed: z.boolean() }),
};

/**
 * "Run now": a run of the job, left in the inbox as its schedule would leave it, paused job or
 * not. Its schedule stays as it is. When a run of it still waits in the inbox, that one is given
 * and no second is left.
 */
export const DawgJobRunMethod = {
  params: z.object({ dawgId: DawgIdSchema, jobId: DawgJobIdSchema }),
  result: z.object({ run: DawgRunInfoSchema }),
};

/** A dawg's jobs changed, here or in another process: `dawg.jobs` gives them as they are. */
export const DawgJobsChangedEventSchema = DawgEventBaseSchema.extend({});
