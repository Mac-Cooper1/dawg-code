/**
 * A dawg asks to make a job (Phase 6, milestone 15; the spec's "Jobs"). Additive to protocol
 * version 3: one optional field of a permission request (`PermissionRequest.dawgJob`, common.ts),
 * and the shape of its answer.
 *
 * A dawg makes a job with `CronCreate` and `durable: true` in a chat with the person. Nothing is
 * made by the call: the engine raises a permission request that carries the whole job, and only
 * the person's answer to it makes it.
 *
 * - No rule, hook, mode or check answers it, and where nobody can answer, it waits. It is asked
 *   one at a time (`onceOnly`): an "always" answer counts as once, and no rule is saved.
 * - The person sees the schedule and the whole prompt, as each run will be given it, with
 *   whatever hides or reorders text written out. That is what is kept.
 * - The name is the dawg's suggestion: `permission.respond` with "allow" and `updatedInput` of
 *   `DawgJobAnswer` gives the name as the person left it. The engine checks it as it checks a
 *   dawg's name; one it refuses is an `InvalidParams` error whose `data.field` is `name`, and the
 *   request stays open for another answer. Notifications and the Jobs view use the name, never the
 *   prompt.
 * - Changing a job's prompt asks the same way (`replaces`): the job keeps its id, and takes the new
 *   schedule, prompt and name, and the mode of the chat it was asked in.
 * - Milestone 18: a job that starts on an event (`trigger`, dawg-triggers.ts) is asked for on the
 *   same card, its event where the schedule is. Changing its event asks as changing its prompt does.
 *
 * This file imports nothing of the protocol but dawg-triggers.ts, which imports nothing of it
 * either, since common.ts reads it.
 */
import { z } from "zod";
import { DawgTriggerSchema } from "./dawg-triggers.ts";

/** What a job holds, and how many one dawg may have. */
export const DAWG_JOB_LIMITS = {
  /** A job's name, as a dawg's name is counted. */
  nameCharacters: 64,
  /** A job's prompt: as long as a scheduled prompt may be. */
  promptCharacters: 20_000,
  /** Jobs one dawg has at most: the durable store's cap for a folder. */
  jobs: 50,
} as const;

/** A job's id, as the durable store makes one: 8 hexadecimal digits. */
export const DAWG_JOB_ID_PATTERN = /^[0-9a-f]{8}$/;

/**
 * A permission mode, as common.ts's `PermissionModeSchema` has them (this file cannot import it;
 * a test holds the two the same).
 */
export const DawgJobModeSchema = z.enum([
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions",
]);

/** The job a request would change: what it is now. */
const ReplacedJobSchema = z.object({
  jobId: z.string().regex(DAWG_JOB_ID_PATTERN),
  name: z.string(),
  schedule: z.string(),
  prompt: z.string(),
  /** Review: the mode its runs work in now. */
  mode: DawgJobModeSchema,
  /** Added (milestone 18): what starts it now, when it starts on an event. */
  trigger: DawgTriggerSchema.optional(),
});

/** `PermissionRequest.dawgJob`: a job a dawg asks to make, whole, as the card shows it. */
export const DawgJobAskSchema = z.object({
  /** The dawg that asks, in whose name each run works. */
  by: z.object({ dawgId: z.string(), name: z.string() }),
  /** The name the dawg suggests, written out. The person may change it. */
  name: z.string(),
  /** The five fields of its schedule, in local time. */
  cron: z.string(),
  /** Its schedule in dawg-code's words: "every Monday at 09:00". */
  schedule: z.string(),
  /** False: it runs once, and is then gone. */
  recurring: z.boolean(),
  /** When its first run is due, as planned now. */
  firstAt: z.number().int().nonnegative(),
  /** The whole prompt each run is given, written out. */
  prompt: z.string(),
  /**
   * Review: the mode its runs work in at most: the chat's for a new job; for a change, the stricter
   * of the job's mode now and the chat's, so a change never loosens it. Its runs use the dawg's mode
   * when that is stricter still.
   */
  mode: DawgJobModeSchema,
  /** The fields in which something that hides or reorders text was written out. */
  writtenOut: z.array(z.enum(["name", "prompt"])),
  /** The job it would change, as it is now; null for a new one. */
  replaces: ReplacedJobSchema.nullable(),
  /**
   * Added (milestone 18): it starts on this event in place of a schedule, written out in full: the
   * folder, the whole command, or the repository and pull request. That is what is kept. `schedule`
   * is then the event in words, `cron` is empty, `recurring` true and `firstAt` 0.
   */
  trigger: DawgTriggerSchema.optional(),
  /**
   * What the engine would refuse as it stands, in its words for the person: the name, at its field;
   * review: `jobs`, why no job can be made at all now (the dawg's jobs file cannot be read). A yes
   * is refused (`InvalidState`) and the request stays open until the person has mended the file.
   * Milestone 18: `trigger`, why this trigger cannot be made now (the dawg, or all dawgs together,
   * have as many watch commands as they may). A yes is refused the same way until there is room.
   */
  problems: z.object({
    name: z.string().optional(),
    jobs: z.string().optional(),
    trigger: z.string().optional(),
  }),
});
export type DawgJobAsk = z.infer<typeof DawgJobAskSchema>;

/** `updatedInput` of a yes to a job: its name as the person left it. */
export const DawgJobAnswerSchema = z.object({ name: z.string() }).strict();
export type DawgJobAnswer = z.infer<typeof DawgJobAnswerSchema>;
