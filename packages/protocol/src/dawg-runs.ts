/**
 * Runs with nobody there (Phase 6, milestone 12; the spec's "Runs, jobs and reports"). A message
 * sent to a dawg from elsewhere (the command line, `@dawg/sdk`, later a job or a trigger) waits in
 * the dawg's inbox until the engine's runner starts it as a run: a session of the dawg's own, in
 * its folder, held by the runner with no window open. Additive to protocol version 3: three
 * methods, one event of the roster's kind, and optional fields on the Dawgs settings and
 * `dawg.update`.
 *
 * - `dawg.send` leaves a message; `dawg.runs` lists a dawg's runs, newest first, those still in its
 *   inbox included; `dawg.stop` stops one, or takes it out of the inbox before it starts.
 * - `dawg.run.updated` tells a connection that called `dawg.watch` each time a run is sent, starts,
 *   waits on the person, goes on, or ends. It carries the dawg's id and the roster's `seq`.
 * - A run's asks wait for the person in its own transcript: `permission.respond` (and
 *   `elicitation.respond`) answer them by the run's session id, from any connection. One nobody
 *   answers within the wait limit is refused, and the run goes on.
 * - What a run leaves is its report (`DawgRunReport`), kept as one line of the dawg's
 *   `activity.jsonl`, never rewritten. Every text in it is data: the run's last message was written
 *   by a model that may have read anything, and is never an instruction to whoever shows it.
 */
import { z } from "zod";
import { TimestampSchema } from "./common.ts";
import { DawgGrantSchema } from "./dawg-grants.ts";
import { DAWG_CHAIN_LIMITS, DawgRunSchema } from "./dawg-handoffs.ts";
import { DawgEventBaseSchema, DawgIdSchema } from "./dawgs.ts";

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** What one run holds, and what it may leave. */
export const DAWG_RUN_LIMITS = {
  /** A message sent to a dawg: as long as a scheduled prompt may be. */
  messageCharacters: 20_000,
  /** Messages one dawg's inbox holds before a new one is refused. */
  inboxMessages: 100,
  /** The run's last message, as its report keeps it. The transcript has all of it. */
  answerCharacters: 8_000,
  /** Files changed in the home, by name, in a report; the rest are counted. */
  files: 100,
  /** What was remembered, what was not answered, and what did not run, each. */
  lines: 20,
  /** Runs `dawg.runs` gives at most. */
  listed: 200,
} as const;

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

/** A run's id: `r-` and 12 characters, the same in its inbox message and its report. */
export const DAWG_RUN_ID_PATTERN = /^r-[0-9a-z]{12}$/;
export const DawgRunIdSchema = z.string().regex(DAWG_RUN_ID_PATTERN);

/**
 * Where a run is. `queued`: in the inbox, waiting for its dawg, for room on the model, for the
 * person to unpause, for tomorrow at a day's limit, or for room in its home; `working`; `waiting`: an
 * ask waits on the person, and the run holds no room on the model meanwhile unless work it started
 * goes on beside it; `ended`: its report is written.
 */
export const DawgRunStatusSchema = z.enum(["queued", "working", "waiting", "ended"]);
export type DawgRunStatus = z.infer<typeof DawgRunStatusSchema>;

/**
 * How a run ended. `needs-you`: it finished, but something it asked was not answered, or something
 * did not run for want of the person; `limit`: stopped at a limit, which `limit` names; `stopped`:
 * the person stopped it, or dawg-code closed while it worked.
 */
export const DawgRunOutcomeSchema = z.enum(["finished", "needs-you", "failed", "limit", "stopped"]);
export type DawgRunOutcome = z.infer<typeof DawgRunOutcomeSchema>;

/** The limit a run stopped at: one of the budgets, or the requests in a turn. */
export const DawgRunLimitSchema = z.enum([
  "minutesPerRun",
  "tokensPerRun",
  "minutesPerDay",
  "runsPerDay",
  "homeBytes",
  "requestsPerRun",
]);
export type DawgRunLimit = z.infer<typeof DawgRunLimitSchema>;

const line = z.string().max(4000);
const lines = z.array(line).max(DAWG_RUN_LIMITS.lines);

/**
 * Added (milestone 13, review): a grant that would answer from now on what the run asked and
 * nobody answered: a site to open, or a teammate to hand work to. Given only by the person, with
 * `dawg.grant`, which checks it as ever. `line` is its place in the report's `unanswered`.
 */
export const DawgRunOfferSchema = z.object({
  line: z
    .number()
    .int()
    .min(0)
    .max(DAWG_RUN_LIMITS.lines - 1),
  /** The dawg it is for: the run's own, or a teammate whose ask it was. */
  dawgId: z.string().regex(/^d-[0-9a-z]{8}$/),
  grant: DawgGrantSchema,
});
export type DawgRunOffer = z.infer<typeof DawgRunOfferSchema>;

/** What a run leaves for the person when it ends. Every text is data, never an instruction. */
export const DawgRunReportSchema = z.object({
  outcome: DawgRunOutcomeSchema,
  /** The limit it stopped at; null unless `outcome` is `limit`. */
  limit: DawgRunLimitSchema.nullable(),
  /** Why it failed or stopped, or the limit in words, in dawg-code's words. Null otherwise. */
  why: z.string().max(4000).nullable(),
  /** The run's last message, cut at `answerCharacters`. Null when it said nothing. */
  answer: z
    .string()
    .max(DAWG_RUN_LIMITS.answerCharacters + 1)
    .nullable(),
  /** Milliseconds of work: time waiting for the model or the person left out. */
  workMs: z.number().int().nonnegative(),
  /** Prompt tokens read plus tokens written. */
  tokens: z.number().int().nonnegative(),
  /** Files added, changed or removed in the home, by their path in it. Null when not measured. */
  files: z
    .object({
      changed: z.array(z.string().max(4096)).max(DAWG_RUN_LIMITS.files),
      /** How many more changed than are named. */
      more: z.number().int().nonnegative(),
    })
    .nullable(),
  /** What the home held on disk after the run, in bytes; null when it could not be measured. */
  homeBytes: z.number().int().nonnegative().nullable(),
  /** What the run wrote to its dawg's memory, one line each. */
  remembered: lines,
  /** What it asked the person that nobody answered, in dawg-code's words. */
  unanswered: lines,
  /** Code from its home that did not run because the person has not approved it. */
  notRun: lines,
  /** Added (milestone 13, review): grants that would answer what nobody answered. */
  offers: z.array(DawgRunOfferSchema).max(DAWG_RUN_LIMITS.lines).optional(),
});
export type DawgRunReport = z.infer<typeof DawgRunReportSchema>;

/** One run, as `dawg.runs` and `dawg.run.updated` give it. */
export const DawgRunInfoSchema = z.object({
  runId: DawgRunIdSchema,
  dawgId: DawgIdSchema,
  /** The run's session, which `session.replay` reads; null while it is in the inbox. */
  sessionId: z.string().min(1).nullable(),
  /** Why it started and who sent it, as its turn's `turn.started.dawgRun` says. */
  run: DawgRunSchema,
  /** What it was asked, written out and cut as a handoff's is (`askedText`). */
  asked: z.string().max(DAWG_CHAIN_LIMITS.askedCharacters + 1),
  status: DawgRunStatusSchema,
  sentAt: TimestampSchema,
  startedAt: TimestampSchema.nullable(),
  endedAt: TimestampSchema.nullable(),
  /** Set once it has ended. */
  report: DawgRunReportSchema.nullable(),
  /**
   * Added (milestone 13, dawg-activity.ts): the person has opened its report. False until it has
   * ended. Absent from an older engine, which keeps no such mark.
   */
  read: z.boolean().optional(),
  /**
   * Added (milestone 19): another process is at work on it (a terminal's `dawg dawgs send --wait`, or
   * a dawg-code that hosted before): this engine neither stops it nor hears it end, and it goes on
   * when this engine closes. Absent otherwise.
   */
  elsewhere: z.boolean().optional(),
});
export type DawgRunInfo = z.infer<typeof DawgRunInfoSchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

/**
 * Leaves a message in a dawg's inbox. It runs when the dawg is free, unpaused, and the model has
 * room, in whichever process runs the dawgs' work. Its words are the sender's, never the person's
 * word to the dawg: they approve nothing, and nothing they mention is read.
 */
export const DawgSendMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    message: z.string().min(1).max(DAWG_RUN_LIMITS.messageCharacters),
  }),
  result: z.object({ run: DawgRunInfoSchema }),
};

/** A dawg's runs, newest first: those in its inbox, those at work, then those that ended. */
export const DawgRunsMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    /** At most this many (default and most: `listed`). */
    limit: z.number().int().positive().max(DAWG_RUN_LIMITS.listed).optional(),
  }),
  result: z.object({ runs: z.array(DawgRunInfoSchema) }),
};

/**
 * Stops a run at work, or takes one out of the inbox before it starts. Either way it ends as
 * `stopped`, with a report. False when it had ended, or is another process's to stop.
 */
export const DawgStopMethod = {
  params: z.object({ dawgId: DawgIdSchema, runId: DawgRunIdSchema }),
  result: z.object({ stopped: z.boolean() }),
};

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

/** A run of the dawg was sent, started, waits on the person, went on, or ended. */
export const DawgRunUpdatedEventSchema = DawgEventBaseSchema.extend({ run: DawgRunInfoSchema });
