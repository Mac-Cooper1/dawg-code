/**
 * A dawg's jobs (Phase 6, milestone 15; the spec's "Jobs"): saved prompts that run on a schedule,
 * each in a run of the dawg's own, with no chat open.
 *
 * - **Kept** with the durable tasks' store code (../schedule/durable-store.ts), in
 *   `<id>/jobs.json`, keyed by the dawg's id. The file is a protected path, closed to every
 *   session's commands: it changes only through dawg-code, at the person's word. Each job is a
 *   durable task with its `job`: its name, whether it is paused, its last run.
 * - **Made only by the person.** A dawg asks in a chat (./job-tool.ts), and only the person's yes on
 *   the card makes or changes a job (`make`). Nothing here is reached by a model.
 * - **The store's rules:** cron in local time, the jitter, at most 50 a dawg, and the 7-day catch-up:
 *   a time missed while it could not run (dawg-code closed, the Mac asleep or on battery, the dawg
 *   or all dawgs paused) makes one run when it can, if it was due within the last 7 days; never a backlog. A
 *   recurring job has no 30-day limit: it is listed, can be paused, and stops with "Pause all".
 * - **Firing.** While the runner works (./runner.ts), each of its looks asks `tick`: a job that is
 *   due, not paused, of a dawg that is not paused, with "Pause all" off and the battery holding
 *   nothing back (milestone 16), is claimed under the file's lock (so two processes never both fire
 *   it) and leaves a message in the dawg's inbox: a run with
 *   cause `job`, its prompt, and the job's mode. A job whose run still waits in the inbox leaves no
 *   second one: its time moves on (the spec's "one run, not two").
 * - **The person's own client** pauses, resumes, changes the schedule of, deletes and runs a job now
 *   (./job-handlers.ts). Pausing or deleting one takes its run out of the inbox when it has not
 *   started. A paused job's next time is planned afresh when it is resumed; a one-off keeps its time,
 *   and runs once if that passed, within the 7 days.
 * - **Triggers** (milestone 18, ./triggers.ts) are jobs that start on an event. They are in the same
 *   file, in a list of their own: this reads and writes it for both, and neither list's work
 *   touches the other.
 * - **Told.** The roster looks at each dawg's file with its other files (`look`) and tells its
 *   watchers `dawg.jobsChanged`, whichever process changed it, and a dawg's next time (`next`).
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  checkDawgLine,
  DAWG_JOB_LIMITS,
  type DawgJob,
  type DawgJobAsk,
  type DawgRun,
  type DawgRunInfo,
  hiddenDawgCharacter,
  type PermissionMode,
} from "@dawg/protocol";
import { CronError, LOCAL_ZONE, nextFire, parseCron, type Zone } from "../schedule/cron.ts";
import { claimedRun, MISSED_RUN_WINDOW_MS, replanned, staleness } from "../schedule/durable.ts";
import {
  type DurableRecord,
  DurableStoreError,
  DurableTaskStore,
  type JobFields,
} from "../schedule/durable-store.ts";
import type { TriggerRecord } from "../schedule/durable-trigger.ts";
import { type PlannedRun, planFirstRun } from "../schedule/scheduler.ts";
import { isItself } from "./folders.ts";
import { type DawgInbox, type InboxMessage, newRunId, queuedRun } from "./inbox.ts";
import { DawgError, type DawgStore } from "./store.ts";
import { JOBS } from "./words.ts";

export const JOBS_FILE = "jobs.json";
/** The most times a run is counted as standing for: every minute of the 7-day window. */
const MAX_COUNTED = 7 * 24 * 60;
/** How many runs of a one-off may be taken out before they start, and it is still given one. */
const MAX_AGAIN = 20;

/** A job as it is kept: a durable task with its job's fields. */
export type JobRecord = DurableRecord & { job: JobFields };

export interface JobsHost {
  store: DawgStore;
  inbox: DawgInbox;
  dataRoot: string;
  now(): number;
  zone?: Zone;
  /** Milestone 16: whether the Mac's battery holds back what would start by itself. */
  onBattery(): boolean;
  /** A run was left in an inbox: the runner looks at once. */
  look(): void;
  /** Takes a run out of the inbox before it starts, as the person's `dawg.stop` does. */
  stop(dawgId: string, runId: string): Promise<boolean>;
  /**
   * Review: whether a run of this id has its line in the dawg's activity: `never` when the line
   * says it was stopped before it started. Null for none.
   */
  reported(dawgId: string, runId: string): Promise<"ran" | "never" | null>;
  /** A run of a job that never reached the inbox: one line in the activity, saying why. */
  notRun(
    dawgId: string,
    line: { runId: string; run: DawgRun; asked: string; why: string },
  ): Promise<void>;
  /** A dawg's jobs changed here: the roster looks soon. */
  changed(): void;
}

/** What `make` is given: the job as the card showed it, the name the person left, and where. */
export interface NewJob {
  name: string;
  cron: string;
  prompt: string;
  recurring: boolean;
  mode: PermissionMode;
  /** The chat it was approved in. */
  sessionId: string;
  /**
   * The job it changes, when it changes one, as the card showed it. Second look: a job that has
   * changed since is left as it is, so an older card's yes never puts back what a newer one changed.
   */
  replaces: DawgJobAsk["replaces"];
}

/** What a dawg's file held when last read, and its stamp then. */
interface Known {
  stamp: string | null;
  jobs: JobRecord[];
  /** Milestone 18: those that start on an event. */
  triggers: TriggerRecord[];
  problem: string | null;
}

/** A job's name as the person may keep it: a dawg's name's rules. Throws a refusal at `name`. */
export function checkedJobName(text: string): string {
  const checked = checkDawgLine(text, DAWG_JOB_LIMITS.nameCharacters);
  if (!checked.ok) {
    throw new DawgError("InvalidParams", JOBS.nameProblem(checked.problem), {
      data: { field: "name" },
    });
  }
  // Review: a character an emoji does not hold, which a card writes out, is never kept.
  const hidden = hiddenDawgCharacter(checked.line, { oneLine: true });
  if (hidden !== null) {
    throw new DawgError(
      "InvalidParams",
      JOBS.nameProblem({
        kind: "hidden",
        character: hidden.character,
        before: checked.line.slice(0, hidden.index),
      }),
      { data: { field: "name" } },
    );
  }
  return checked.line;
}

/** A job as a card that would change it shows it: what is compared when the yes comes. */
export function shownJob(job: JobRecord): NonNullable<DawgJobAsk["replaces"]> {
  return {
    jobId: job.id,
    name: job.job.name,
    schedule: job.humanSchedule,
    prompt: job.prompt,
    mode: job.mode ?? "default",
  };
}

/** The run a job's message is: its cause, and the job. */
export function jobRun(record: JobRecord): DawgRun {
  return {
    cause: "job",
    from: null,
    job: { id: record.id, name: record.job.name, schedule: record.humanSchedule },
  };
}

/**
 * Review: the id of a job's run for one of its times, made from the dawg, the job and the time, so
 * whoever fires it, here or in another process, before or after a crash, names the same run.
 * `again`: another for the same time, when the ones before it never started.
 */
export function jobRunId(
  dawgId: string,
  job: Pick<DurableRecord, "id" | "nextFireAt">,
  again = 0,
): string {
  const digest = createHash("sha256")
    .update(
      `${dawgId}\u0000${job.id}\u0000${job.nextFireAt}${again === 0 ? "" : `\u0000${again}`}`,
      "utf8",
    )
    .digest();
  let id = "r-";
  for (let i = 0; i < 12; i += 1) id += ID_CHARACTERS[(digest[i] as number) % ID_CHARACTERS.length];
  return id;
}
const ID_CHARACTERS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** How many times a job was due from its planned time to `now`, within the catch-up window. */
function missedTimes(record: DurableRecord, now: number, zone: Zone): number {
  let cron: ReturnType<typeof parseCron>;
  try {
    cron = parseCron(record.cron);
  } catch {
    return 0;
  }
  let after = Math.max((record.slot ?? record.nextFireAt) - 1, now - MISSED_RUN_WINDOW_MS);
  let count = 0;
  while (count < MAX_COUNTED) {
    const next = nextFire(cron, after, zone);
    if (next === null || next > now) break;
    count += 1;
    after = next;
  }
  return count;
}

/** A job's first run planned from `now`, with its schedule in words; null when it never runs. */
function planned(
  record: Pick<DurableRecord, "id" | "cron" | "recurring">,
  now: number,
  zone: Zone,
): Pick<DurableRecord, "slot" | "nextFireAt" | "humanSchedule"> | null {
  const plan: PlannedRun = {
    id: record.id,
    cron: parseCron(record.cron),
    recurring: record.recurring,
    slot: null,
    nextFireAt: now,
    humanSchedule: "",
  };
  if (!planFirstRun(plan, now, zone)) return null;
  return { slot: plan.slot, nextFireAt: plan.nextFireAt, humanSchedule: plan.humanSchedule };
}

export class DawgJobs {
  readonly #host: JobsHost;
  readonly #store: DurableTaskStore;
  readonly #zone: Zone;
  readonly #known = new Map<string, Known>();
  /** What the roster was last told of each dawg's file. */
  readonly #told = new Map<string, string | null>();
  /** Milestone 18: dawgs whose triggers are watched otherwise than the roster was last told. */
  readonly #watched = new Set<string>();
  #ticking: Promise<void> | null = null;

  constructor(host: JobsHost) {
    this.#host = host;
    this.#zone = host.zone ?? LOCAL_ZONE;
    this.#store = new DurableTaskStore(host.dataRoot, {
      file: (dawgId) => path.join(host.store.folder(dawgId), JOBS_FILE),
      owner: (dawgId) => dawgId,
    });
  }

  /** The zone schedules are read in. */
  get zone(): Zone {
    return this.#zone;
  }

  /** The engine's clock. */
  now(): number {
    return this.#host.now();
  }

  /** A dawg's name. Throws when there is none, or it cannot be used. */
  async dawgName(dawgId: string): Promise<string> {
    return (await this.#name(dawgId)).name;
  }

  /** Whether a dawg's folder is its own (no link on the way), so its file may be used. */
  own(dawgId: string): boolean {
    try {
      return isItself(this.#host.dataRoot, this.#host.store.folder(dawgId));
    } catch {
      return false;
    }
  }

  /** A dawg's jobs as its file holds them now, read again only when its stamp changed. */
  async read(dawgId: string): Promise<Known> {
    if (!this.own(dawgId)) {
      const { name } = await this.#name(dawgId);
      const known = {
        stamp: "not-its-own",
        jobs: [],
        triggers: [],
        problem: JOBS.jobsFolder(name),
      };
      this.#known.set(dawgId, known);
      return known;
    }
    const stamp = await this.#store.stamp(dawgId);
    const before = this.#known.get(dawgId);
    if (before !== undefined && before.stamp === stamp) return before;
    const read = await this.#store.read(dawgId);
    const known: Known = {
      stamp,
      jobs: read.kind === "ok" ? read.tasks.filter(isJob) : [],
      triggers: read.kind === "ok" ? (read.triggers ?? []) : [],
      problem: read.kind === "broken" ? read.reason : null,
    };
    this.#known.set(dawgId, known);
    return known;
  }

  /** The first job of a dawg's that is not paused, as last read: when it is due. */
  next(dawgId: string): number | undefined {
    const jobs = this.#known.get(dawgId)?.jobs ?? [];
    let next: number | undefined;
    for (const job of jobs) {
      if (job.job.paused) continue;
      if (next === undefined || job.nextFireAt < next) next = job.nextFireAt;
    }
    return next;
  }

  /**
   * For the roster's look: reads what changed, and gives the dawgs whose jobs changed since the
   * roster last asked. Never throws.
   */
  async look(dawgIds: readonly string[]): Promise<string[]> {
    const changed: string[] = [];
    for (const dawgId of dawgIds) {
      const known = await this.read(dawgId).catch(() => null);
      if (known === null) continue;
      const told = this.#told.get(dawgId);
      this.#told.set(dawgId, known.stamp);
      // Milestone 18: how a trigger is watched changes with no file.
      const watched = this.#watched.delete(dawgId);
      if (told !== undefined && (told !== known.stamp || watched)) changed.push(dawgId);
    }
    for (const dawgId of [...this.#told.keys()]) {
      if (!dawgIds.includes(dawgId)) {
        this.#told.delete(dawgId);
        this.#known.delete(dawgId);
      }
    }
    return changed;
  }

  // The person's own client --------------------------------------------------------------------

  /** A dawg's jobs, oldest first, as the protocol gives them. */
  async list(
    dawgId: string,
    extras: {
      runs: (dawgId: string) => Promise<DawgRunInfo[]>;
      chatTitle: (dawgId: string, sessionId: string) => Promise<string | null>;
    },
  ): Promise<{ jobs: DawgJob[]; problem: string | null }> {
    await this.#host.store.get(dawgId);
    const { jobs, problem } = await this.read(dawgId);
    const runs = jobs.some((job) => job.job.lastRunId !== null) ? await extras.runs(dawgId) : [];
    const views: DawgJob[] = [];
    for (const job of jobs) {
      const lastRun = runs.find((run) => run.runId === job.job.lastRunId) ?? null;
      const title = job.sessionId === null ? null : await extras.chatTitle(dawgId, job.sessionId);
      views.push({
        id: job.id,
        dawgId,
        name: job.job.name,
        cron: job.cron,
        schedule: job.humanSchedule,
        recurring: job.recurring,
        prompt: job.prompt,
        paused: job.job.paused,
        nextAt: job.nextFireAt,
        mode: job.mode ?? "default",
        createdAt: job.createdAt,
        madeIn: job.sessionId === null ? null : { sessionId: job.sessionId, title },
        lastRun,
        caughtUp: job.job.caughtUp,
      });
    }
    return { jobs: views, problem };
  }

  /**
   * The person said yes on the card: the job as it showed it, with the name they left. A new one,
   * or (`replaces`) one of the dawg's changed in place, keeping its id, pause and last run.
   */
  async make(dawgId: string, input: NewJob): Promise<JobRecord> {
    const { name: dawgName } = await this.#name(dawgId);
    if (!this.own(dawgId)) throw new DawgError("InvalidState", JOBS.jobsFolder(dawgName));
    const name = checkedJobName(input.name);
    const now = this.#host.now();
    parseCron(input.cron);
    const made = await this.#change(dawgId, (jobs, triggers) => {
      // Review: a file that cannot be read (a newer dawg-code's, or damaged) is never set aside for
      // a new job: every job in it would stop. The person mends it, or deletes it, first.
      if (jobs === null) throw new DawgError("InvalidState", JOBS.jobsUnread(dawgName));
      const list = jobs;
      const shown = input.replaces;
      const replaced = shown === null ? null : (list.find((job) => job.id === shown.jobId) ?? null);
      if (shown !== null && replaced === null) {
        throw new DawgError("InvalidState", JOBS.noSuchJobOf(dawgName, shown.jobId));
      }
      if (shown !== null && replaced !== null && !isDeepStrictEqual(shown, shownJob(replaced))) {
        throw new DawgError("InvalidState", JOBS.changedSince(replaced.job.name));
      }
      if (replaced === null && list.length + triggers.length >= DAWG_JOB_LIMITS.jobs) {
        throw new DawgError("InvalidState", JOBS.full(dawgName, DAWG_JOB_LIMITS.jobs));
      }
      const id = replaced?.id ?? this.newId([...list, ...triggers]);
      const plan = planned({ id, cron: input.cron, recurring: input.recurring }, now, this.#zone);
      if (plan === null) throw new DawgError("InvalidParams", JOBS.neverRuns(input.cron));
      const record: JobRecord = {
        id,
        cron: input.cron,
        prompt: input.prompt,
        recurring: input.recurring,
        createdAt: replaced?.createdAt ?? now,
        sessionId: input.sessionId,
        ...plan,
        lastFiredAt: replaced?.lastFiredAt ?? null,
        fireCount: replaced?.fireCount ?? 0,
        expiresAt: null,
        mode: input.mode,
        job: {
          name,
          paused: replaced?.job.paused ?? false,
          lastRunId: replaced?.job.lastRunId ?? null,
          caughtUp: null,
        },
      };
      const kept =
        replaced === null
          ? [...list, record]
          : list.map((job) => (job === replaced ? record : job));
      return { jobs: kept, result: record };
    });
    return made;
  }

  /**
   * The person pauses or resumes a job, or gives it a new schedule. Pausing takes its run out of
   * the inbox when it has not started; resuming plans a recurring job's next time from now.
   */
  async update(
    dawgId: string,
    jobId: string,
    change: { paused?: boolean; cron?: string },
  ): Promise<JobRecord> {
    const name = await this.usable(dawgId);
    if (change.cron !== undefined) {
      try {
        parseCron(change.cron);
      } catch (error) {
        if (error instanceof CronError) {
          throw new DawgError("InvalidParams", JOBS.badCron(error.message), {
            data: { field: "cron" },
          });
        }
        throw error;
      }
    }
    const now = this.#host.now();
    const updated = await this.#change(dawgId, (jobs) => {
      const list = jobs ?? [];
      const found = list.find((job) => job.id === jobId);
      if (found === undefined) throw new DawgError("InvalidParams", JOBS.noSuchJobOf(name, jobId));
      let next: JobRecord = { ...found, job: { ...found.job } };
      if (change.cron !== undefined && change.cron.trim() !== found.cron) {
        const cron = parseCron(change.cron).source;
        const plan = planned({ id: found.id, cron, recurring: found.recurring }, now, this.#zone);
        if (plan === null) {
          throw new DawgError("InvalidParams", JOBS.neverRuns(cron), { data: { field: "cron" } });
        }
        next = { ...next, cron, ...plan };
      }
      if (change.paused !== undefined && change.paused !== found.job.paused) {
        next.job.paused = change.paused;
        // Resumed: a recurring job starts again from now; a one-off keeps its time.
        if (!change.paused && next.recurring && change.cron === undefined) {
          const plan = planned(next, now, this.#zone);
          if (plan !== null) next = { ...next, ...plan };
        }
      }
      return { jobs: list.map((job) => (job.id === jobId ? next : job)), result: next };
    });
    if (updated.job.paused) await this.stopWaiting(dawgId, jobId);
    return updated;
  }

  /** The person deletes a job: its run still in the inbox goes too. False when there was none. */
  async remove(dawgId: string, jobId: string): Promise<boolean> {
    await this.usable(dawgId);
    const removed = await this.#change(dawgId, (jobs) => {
      const list = jobs ?? [];
      if (!list.some((job) => job.id === jobId)) return { jobs: null, result: false };
      return { jobs: list.filter((job) => job.id !== jobId), result: true };
    });
    // Whether it was there or not: a run of it left waiting goes.
    await this.stopWaiting(dawgId, jobId);
    return removed;
  }

  /**
   * "Run now": a run of the job in the inbox, as its schedule would leave it, paused or not. Its
   * schedule stays. When a run of it waits in the inbox already, that one is given.
   */
  async runNow(dawgId: string, jobId: string): Promise<DawgRunInfo> {
    const name = await this.usable(dawgId);
    // Review: looked for and left under the file's lock, so a look of the schedule meanwhile
    // cannot leave a second run of it beside this one.
    const left = await this.#change(dawgId, async (list) => {
      const stored = (list ?? []).find((one) => one.id === jobId);
      if (list === null || stored === undefined) {
        throw new DawgError("InvalidParams", JOBS.noSuchJobOf(name, jobId));
      }
      const waiting = await this.waiting(dawgId, jobId);
      if (waiting !== null) return { jobs: null, result: waiting };
      const message = await this.#host.inbox.leave(dawgId, stored.prompt, jobRun(stored), {
        id: newRunId(),
        mode: stored.mode ?? "default",
      });
      const marked = { ...stored, job: { ...stored.job, lastRunId: message.id, caughtUp: null } };
      return { jobs: list.map((one) => (one.id === jobId ? marked : one)), result: message };
    });
    this.#host.look();
    return queuedRun(dawgId, left);
  }

  // The schedule --------------------------------------------------------------------------------

  /**
   * One look at every dawg's jobs: what is stale moves on, and what is due fires into its inbox.
   * Looks never overlap. Never throws.
   */
  tick(): Promise<void> {
    if (this.#ticking !== null) return this.#ticking;
    this.#ticking = this.#tick()
      .catch(() => {})
      .finally(() => {
        this.#ticking = null;
      });
    return this.#ticking;
  }

  async #tick(): Promise<void> {
    const { store } = this.#host;
    // Taken before the pauses are read: a job due only after the person paused never fires on a
    // look that read them just before.
    const now = this.#host.now();
    const settings = await store.settings();
    const allPaused = settings.settings.pauseAll === true || settings.problem !== null;
    for (const dawgId of await store.ids()) {
      const known = await this.read(dawgId).catch(() => null);
      if (known === null || known.problem !== null || known.jobs.length === 0) continue;
      await this.#sweep(dawgId, known).catch(() => {});
      if (allPaused || this.#host.onBattery()) continue;
      const record = await store.get(dawgId).then(
        ({ record: r }) => r,
        () => null,
      );
      if (record === null || record.paused) continue;
      const due = (await this.read(dawgId)).jobs
        .filter((job) => !job.job.paused && job.nextFireAt <= now)
        .sort((a, b) => a.nextFireAt - b.nextFireAt);
      for (const job of due) await this.#fire(record.name, dawgId, job, now).catch(() => {});
    }
  }

  /** What missed its time for too long moves on, or (a one-off) ends with a line saying so. */
  async #sweep(dawgId: string, known: Known): Promise<void> {
    const now = this.#host.now();
    const stale = (job: JobRecord) => !job.job.paused && staleness(job, now, this.#zone) !== null;
    if (!known.jobs.some(stale)) return;
    const missed = await this.#change(dawgId, (jobs) => {
      if (jobs === null) return { jobs: null, result: [] as JobRecord[] };
      const ended: JobRecord[] = [];
      const kept: JobRecord[] = [];
      for (const job of jobs) {
        const why = job.job.paused ? null : staleness(job, now, this.#zone);
        if (why === "missed" || why === "expired") ended.push(job);
        else if (why === "replan") {
          const moved = replanned(job, now, this.#zone);
          if (moved === null) ended.push(job);
          else kept.push({ ...moved, job: job.job });
        } else kept.push(job);
      }
      const changed = kept.length !== jobs.length || kept.some((job, i) => job !== jobs[i]);
      return { jobs: changed ? kept : null, result: ended };
    });
    const days = Math.round(MISSED_RUN_WINDOW_MS / 86_400_000);
    for (const job of missed) {
      await this.#host.notRun(dawgId, {
        runId: newRunId(),
        run: jobRun(job),
        asked: job.prompt,
        why: JOBS.missedLong(days),
      });
    }
  }

  /**
   * A due job: claimed under the file's lock, moved on to its next time, and a run of it left in the
   * inbox. A run of it still waiting there stands for this time too.
   */
  async #fire(dawgName: string, dawgId: string, due: JobRecord, now: number): Promise<void> {
    const missed = missedTimes(due, now, this.#zone);
    let failed: { runId: string; why: string } | null = null;
    // Review: under the file's lock, its run is left in the inbox first, under an id made from the
    // job and its time, and the claim is written after. A process that dies between the two leaves
    // the run, and the next look (here or elsewhere) finds it by that id and only writes the claim:
    // no run is lost, and none is left twice.
    const claimed = await this.#change(dawgId, async (jobs) => {
      const stored = jobs?.find((job) => job.id === due.id);
      if (
        jobs === null ||
        stored === undefined ||
        stored.nextFireAt !== due.nextFireAt ||
        stored.job.paused
      ) {
        return { jobs: null, result: null };
      }
      let runId = jobRunId(dawgId, stored);
      let there = await this.there(dawgId, runId);
      // Second look: a one-off whose run was left, then taken out before it started (the job was
      // paused before its claim was written), has not run: it gets a run of another id.
      for (
        let again = 1;
        there === "never" && !stored.recurring && again <= MAX_AGAIN;
        again += 1
      ) {
        runId = jobRunId(dawgId, stored, again);
        there = await this.there(dawgId, runId);
      }
      let left = there !== null;
      // Second look: a clock set back brings a time again whose run is counted already.
      const counted = left && stored.lastFiredAt !== null && stored.lastFiredAt >= due.nextFireAt;
      // A run of it still waiting in the inbox (Run now, or the last time's) stands for this time.
      if (!left && (await this.waiting(dawgId, stored.id)) === null) {
        try {
          await this.#host.inbox.leave(dawgId, stored.prompt, jobRun(stored), {
            id: runId,
            mode: stored.mode ?? "default",
          });
          left = true;
        } catch (error) {
          failed = {
            runId,
            why: JOBS.notLeft(dawgName, error instanceof Error ? error.message : String(error)),
          };
        }
      }
      const { next, last } = claimedRun(stored, now, this.#zone);
      // Review: a time no run was left for is no firing: only its next time moves on. One that
      // could not be left is still the job's last, by the failed line the activity gets for it.
      const caughtUp = left && missed >= 2 ? { missed, at: now } : null;
      const moved: JobRecord = {
        ...next,
        ...(left && !counted
          ? {}
          : { fireCount: stored.fireCount, lastFiredAt: stored.lastFiredAt }),
        job:
          (left && !counted) || failed !== null
            ? { ...stored.job, lastRunId: runId, caughtUp }
            : stored.job,
      };
      const kept = last
        ? jobs.filter((one) => one.id !== stored.id)
        : jobs.map((one) => (one.id === stored.id ? moved : one));
      return { jobs: kept, result: stored };
    });
    const notLeft = failed as { runId: string; why: string } | null;
    if (claimed !== null && notLeft !== null) {
      await this.#host.notRun(dawgId, {
        runId: notLeft.runId,
        run: jobRun(claimed),
        asked: claimed.prompt,
        why: notLeft.why,
      });
    }
    this.#host.look();
  }

  /**
   * Review: whether a run of this id is in the inbox or has its report already (`ran`), or
   * (`never`) its report says the person took it out before it started; null for none.
   */
  async there(dawgId: string, runId: string): Promise<"ran" | "never" | null> {
    if ((await this.#host.inbox.waiting(dawgId)).some((message) => message.id === runId)) {
      return "ran";
    }
    return this.#host.reported(dawgId, runId);
  }

  // Inside ---------------------------------------------------------------------------------------

  /** A run of the job (or trigger) waiting in the inbox, not started yet; null when none. */
  async waiting(dawgId: string, jobId: string): Promise<InboxMessage | null> {
    for (const message of await this.#host.inbox.waiting(dawgId)) {
      if (message.run.job?.id !== jobId) continue;
      if ((await this.#host.inbox.started(dawgId, message.id)) === null) return message;
    }
    return null;
  }

  /** Takes a job's runs that have not started out of the inbox, each ended as stopped. */
  async stopWaiting(dawgId: string, jobId: string): Promise<void> {
    for (let i = 0; i < 3; i += 1) {
      const waiting = await this.waiting(dawgId, jobId);
      if (waiting === null) return;
      if (!(await this.#host.stop(dawgId, waiting.id))) return;
    }
  }

  /** Changes a dawg's file under its lock; refusals pass through, and the file's own trouble too. */
  async #change<T>(
    dawgId: string,
    change: (
      jobs: JobRecord[] | null,
      triggers: TriggerRecord[],
    ) => { jobs: JobRecord[] | null; result: T } | Promise<{ jobs: JobRecord[] | null; result: T }>,
  ): Promise<T> {
    return this.#write(dawgId, async (tasks, triggers) => {
      const { jobs, result } = await change(tasks === null ? null : tasks.filter(isJob), triggers);
      return { tasks: jobs, result };
    });
  }

  /**
   * Milestone 18: changes a dawg's triggers under the same lock, its jobs by time left as they are.
   * `change` gets the triggers (null when the file cannot be read) and how many jobs there are
   * beside them, and gives those to keep, or null for no change.
   */
  async changeTriggers<T>(
    dawgId: string,
    change: (
      triggers: TriggerRecord[] | null,
      others: readonly JobRecord[],
    ) => Promise<{ triggers: TriggerRecord[] | null; result: T }>,
  ): Promise<T> {
    return this.#write(dawgId, async (tasks, held) => {
      const { triggers, result } = await change(
        tasks === null ? null : held,
        (tasks ?? []).filter(isJob),
      );
      return { tasks: null, ...(triggers === null ? {} : { triggers }), result };
    });
  }

  /** Milestone 18: how a dawg's triggers are watched changed: its watchers read its jobs again. */
  triggersChanged(dawgId: string): void {
    this.#watched.add(dawgId);
    this.#host.changed();
  }

  async #write<T>(
    dawgId: string,
    change: (
      tasks: DurableRecord[] | null,
      triggers: TriggerRecord[],
    ) => Promise<{ tasks: DurableRecord[] | null; triggers?: TriggerRecord[]; result: T }>,
  ): Promise<T> {
    try {
      return await this.#store.update(dawgId, (tasks, _broken, triggers) =>
        change(tasks, triggers),
      );
    } catch (error) {
      if (error instanceof DurableStoreError) throw new DawgError("InvalidState", error.message);
      throw error;
    } finally {
      this.#known.delete(dawgId);
      this.#host.changed();
    }
  }

  /** A new job's id: 8 hexadecimal digits, none of the dawg's others'. */
  newId(jobs: readonly { id: string }[]): string {
    const taken = new Set(jobs.map((job) => job.id));
    for (let i = 0; i < 20; i += 1) {
      const id = Math.floor(Math.random() * 0x1_0000_0000)
        .toString(16)
        .padStart(8, "0");
      if (!taken.has(id)) return id;
    }
    throw new DawgError("InvalidState", "Could not make a new job id.");
  }

  /**
   * Review: the dawg's name, once its folder is its own and its jobs file can be read (`read` looks
   * at both); otherwise refused with the reason, never as if it had no such job.
   */
  async usable(dawgId: string): Promise<string> {
    const { name } = await this.#name(dawgId);
    const { problem } = await this.read(dawgId);
    if (problem !== null) throw new DawgError("InvalidState", problem);
    return name;
  }

  /** The dawg, which must be there and readable. */
  async #name(dawgId: string): Promise<{ name: string }> {
    const { record } = await this.#host.store.get(dawgId);
    return { name: record.name };
  }
}

function isJob(task: DurableRecord): task is JobRecord {
  return task.job !== undefined;
}
