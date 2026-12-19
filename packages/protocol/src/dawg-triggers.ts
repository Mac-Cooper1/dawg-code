/**
 * Triggers (Phase 6, milestone 18; the spec's "Triggers"): jobs that start on an event in place of a
 * schedule. Additive to protocol version 3: no method and no event of its own. A trigger is a job
 * everywhere a job is (`DawgJob.trigger`, `DawgJobAsk.trigger`), asked for on the same card, listed,
 * paused, run now and deleted by the same methods, told by the same `dawg.jobsChanged`.
 *
 * - **Three kinds:** a file under a folder is added, changed or removed; a command the engine keeps
 *   running in the dawg's sandbox prints a line; a check of one pull request finishes, or its result
 *   changes. All three are named now, since one added later would break an older client.
 * - **Only the person makes one,** or changes its event or its prompt, by a yes on the card.
 * - **Its run** has cause `trigger`, and `DawgRun.job` names it: its id, its name, and its event in
 *   words where a job's schedule is. What happened is in the turn's prompt, before the job's own
 *   prompt, fenced as data: a file's name, a command's line and a check's name are nobody's
 *   instruction and nobody's yes.
 * - **For a client that knows no triggers,** a trigger reads as a job with no time of its own:
 *   `schedule` is its event in words, `cron` is empty, and `nextAt` (`firstAt` on the card) is 0.
 *
 * This file imports nothing of the protocol, since common.ts reads it through dawg-job-ask.ts.
 */
import { z } from "zod";

/** How many triggers of a kind there may be, and what one run is told. */
export const DAWG_TRIGGER_LIMITS = {
  /** Watch commands of one dawg, paused ones too: each is a program kept running. */
  commands: 5,
  /** Watch commands of every dawg together. */
  commandsInAll: 10,
  /** Folders one dawg watches, and pull requests it looks at. */
  folders: 10,
  pullRequests: 10,
  /** A watch command's characters. */
  commandCharacters: 4_000,
  /** Lines of what happened that a run is given: the newest, with a count of the rest. */
  lines: 40,
  /** Characters of one such line. */
  lineCharacters: 500,
} as const;

/** A host as a remote names it: lower case, no port. */
const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?$/;
/** One part of a repository's path. It never begins with a hyphen, which a program could take for an option. */
const PART = "[A-Za-z0-9_.][A-Za-z0-9_.~-]{0,99}";
const OWNER = new RegExp(`^${PART}(?:/${PART}){0,19}$`);
const NAME = new RegExp(`^${PART}$`);
/** `.` and `..` are no names. */
const plain = (text: string) => !text.split("/").some((part) => part === "." || part === "..");

/** A pull request's repository, and its number. A merge request of a GitLab project is one too. */
export const DawgTriggerPullRequestSchema = z.object({
  kind: z.literal("pull-request"),
  host: z.string().regex(HOST),
  /** A GitLab project in subgroups keeps them all: "group/subgroup". */
  owner: z.string().regex(OWNER).refine(plain),
  name: z.string().regex(NAME).refine(plain),
  number: z.number().int().positive().max(1_000_000_000),
});

/** What starts a trigger's runs, written out in full, as the card shows it and the engine keeps it. */
export const DawgTriggerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("folder"),
    /** The folder, whole: files under it at any depth count. */
    path: z.string().min(1).max(4096),
    /** It is the dawg's own folder (its home), or in it. */
    own: z.boolean(),
  }),
  z.object({
    kind: z.literal("command"),
    /** The whole command, exactly as it runs. */
    command: z.string().min(1).max(DAWG_TRIGGER_LIMITS.commandCharacters),
  }),
  DawgTriggerPullRequestSchema,
]);
export type DawgTrigger = z.infer<typeof DawgTriggerSchema>;
export type DawgTriggerKind = DawgTrigger["kind"];

/** `DawgJob.trigger`: what starts it, and how the watching goes. */
export const DawgJobTriggerSchema = z.object({
  event: DawgTriggerSchema,
  /** The engine that answers is watching for it now. False while anything stops that. */
  watching: z.boolean(),
  /**
   * Why it is not watching, or watches with trouble, in dawg-code's words: the folder was taken
   * back, the command cannot be sandboxed or keeps ending, gh is not signed in. Null when there is
   * nothing to say. While the person has paused it, its dawg or all dawgs, or the battery holds the
   * dawgs' work back (`DawgHost.onBattery`), which a client sees, only that something its command
   * started may still be running. While another process runs the dawgs' work, it says so.
   */
  why: z.string().max(4000).nullable(),
  /**
   * Why a run of it waits in the inbox and does not start: its dawg is at the day's limit, or has no
   * room in its home. What happens meanwhile is gathered for the run after. Null otherwise.
   */
  held: z.string().max(4000).nullable(),
  /** When it last started a run by itself; null before that. */
  lastFiredAt: z.number().int().nonnegative().nullable(),
});
export type DawgJobTrigger = z.infer<typeof DawgJobTriggerSchema>;

/**
 * An event in words, where a schedule stands: "when something changes in ~/notes", "when a line
 * comes from a command", "when the checks change on owner/name #12". `folder` is the folder as a
 * person reads it; a host other than github.com is named.
 */
export function dawgTriggerWords(event: DawgTrigger, folder: string | null = null): string {
  switch (event.kind) {
    case "folder":
      return `when something changes in ${folder ?? event.path}`;
    case "command":
      return "when a line comes from a command";
    case "pull-request": {
      const host = event.host === "github.com" ? "" : `${event.host}/`;
      return `when the checks change on ${host}${event.owner}/${event.name} #${event.number}`;
    }
  }
}
