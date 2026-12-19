/**
 * A dawg's Jobs view (Phase 6, milestone 15; the spec's "Jobs"): its jobs as the engine keeps them,
 * and what the person does to them from here. Only the person's own client pauses, resumes,
 * changes the schedule of, runs now or deletes a job; nothing here makes one or changes what one
 * does, which only a yes on the card in a chat does.
 *
 * - A dawg's jobs are read (`dawg.jobs`) when its Jobs view shows, and again on `dawg.jobsChanged`
 *   and on each `dawg.run.updated` of that dawg, so its last run and the "In line" button follow.
 *   Heard while the view does not show, the list is read again when it shows.
 * - A change answers with the job as it is now, which replaces the one shown at once.
 * - A refused schedule comes back in the engine's words for the editor to show under its field.
 */
import {
  type DawgJob,
  type DawgRunInfo,
  ErrorCodes,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type RosterEvent,
  RpcError,
} from "@dawg/protocol";
import { JOB_WORDS } from "../dawgs/job-words.ts";

// ---------------------------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------------------------

export interface DawgJobsEntry {
  phase: "loading" | "ready" | "failed";
  /** Oldest first, as the engine lists them. */
  jobs: readonly DawgJob[];
  /** Why its jobs file is not used, in the engine's words. */
  problem: string | null;
  /** Why they could not be read, when `phase` is failed. */
  error: string | null;
  /** They changed since they were read, while the view did not show: read again when it does. */
  stale?: true;
}

export interface JobsState {
  /** Each dawg's jobs, read since the window connected; absent: not read, or let go. */
  dawgs: Readonly<Record<string, DawgJobsEntry>>;
  /** Runs "Run now" left in an inbox from this window, by their id: what Last says of them. */
  askedNow: Readonly<Record<string, true>>;
}

export const NO_JOBS: JobsState = { dawgs: {}, askedNow: {} };

/** A dawg's jobs without one of them. */
function withoutDawg(state: JobsState, dawgId: string): JobsState {
  if (!(dawgId in state.dawgs)) return state;
  const { [dawgId]: _gone, ...dawgs } = state.dawgs;
  return { ...state, dawgs };
}

/** The entry with a job as the engine answered it, in its place. */
function withJob(entry: DawgJobsEntry, job: DawgJob): DawgJobsEntry {
  const at = entry.jobs.findIndex((one) => one.id === job.id);
  const jobs =
    at === -1 ? [...entry.jobs, job] : entry.jobs.map((one, i) => (i === at ? job : one));
  return { ...entry, jobs };
}

/** Whether a job's last run waits in the inbox: "Run now" then says "In line". */
export function isInLine(job: Pick<DawgJob, "lastRun">): boolean {
  return job.lastRun?.status === "queued";
}

// ---------------------------------------------------------------------------------------------
// The runtime
// ---------------------------------------------------------------------------------------------

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export interface JobsDeps {
  get(): JobsState;
  set(jobs: JobsState): void;
  request: Request;
  sentence(error: unknown): string;
  /** The dawg whose page shows, with its view, or null. */
  shown(): { dawgId: string; page: string } | null;
  /** Says what failed, as a notice. */
  notice(text: string): void;
}

export interface JobsActions {
  /** Reads a dawg's jobs again, after they could not be read. */
  readDawgJobs(dawgId: string): Promise<void>;
  /** "Run now": a run of the job left in its dawg's inbox (`dawg.job.run`). */
  runJob(dawgId: string, jobId: string): Promise<void>;
  /** Pauses or resumes a job. */
  setJobPaused(dawgId: string, jobId: string, paused: boolean): Promise<void>;
  /**
   * Gives a job a new schedule: five cron fields, in local time. Resolves with the engine's words
   * when it refused, for the editor to show under its field, else null.
   */
  setJobSchedule(dawgId: string, jobId: string, cron: string): Promise<string | null>;
  /** Deletes a job once the person has said so; a run of it still waiting goes too. */
  deleteJob(dawgId: string, jobId: string): Promise<boolean>;
}

export interface JobsRuntime {
  actions: JobsActions;
  /** The place shown changed: a Jobs view that shows is read. */
  follow(): void;
  heard(event: RosterEvent): void;
  /** The engine is back: what was read may be old. */
  reconnected(): void;
  dispose(): void;
}

export function createJobsRuntime(deps: JobsDeps): JobsRuntime {
  const { get, set, request, sentence } = deps;
  const reading = new Set<string>();
  const again = new Set<string>();
  let disposed = false;

  const change = (next: (jobs: JobsState) => JobsState) => {
    const before = get();
    const after = next(before);
    if (after !== before) set(after);
  };
  const shownJobs = (): string | null => {
    const shown = deps.shown();
    return shown !== null && shown.page === "jobs" ? shown.dawgId : null;
  };
  const nameOf = (dawgId: string, jobId: string) =>
    get().dawgs[dawgId]?.jobs.find((job) => job.id === jobId)?.name ?? jobId;
  /** Puts the job the engine answered with in its place, when its dawg's jobs are kept. */
  const keep = (dawgId: string, job: DawgJob) =>
    change((jobs) => {
      const entry = jobs.dawgs[dawgId];
      if (entry === undefined) return jobs;
      return { ...jobs, dawgs: { ...jobs.dawgs, [dawgId]: withJob(entry, job) } };
    });

  /** Reads a dawg's jobs; one read at a time, and one more when asked meanwhile. */
  async function read(dawgId: string): Promise<void> {
    if (reading.has(dawgId)) {
      again.add(dawgId);
      return;
    }
    reading.add(dawgId);
    try {
      do {
        again.delete(dawgId);
        change((jobs) => {
          const entry = jobs.dawgs[dawgId];
          // What was read stays on screen while it is read again.
          if (entry?.phase === "ready") return jobs;
          const loading: DawgJobsEntry = { phase: "loading", jobs: [], problem: null, error: null };
          return { ...jobs, dawgs: { ...jobs.dawgs, [dawgId]: loading } };
        });
        try {
          const answer = await request("dawg.jobs", { dawgId });
          const entry: DawgJobsEntry = {
            phase: "ready",
            jobs: answer.jobs,
            problem: answer.problem,
            error: null,
          };
          change((jobs) => ({ ...jobs, dawgs: { ...jobs.dawgs, [dawgId]: entry } }));
        } catch (error) {
          const failed: DawgJobsEntry = {
            phase: "failed",
            jobs: [],
            problem: null,
            error: sentence(error),
          };
          change((jobs) => ({ ...jobs, dawgs: { ...jobs.dawgs, [dawgId]: failed } }));
        }
      } while (again.has(dawgId) && !disposed);
    } finally {
      reading.delete(dawgId);
    }
  }

  function follow(): void {
    if (disposed) return;
    const dawgId = shownJobs();
    if (dawgId === null || reading.has(dawgId)) return;
    const entry = get().dawgs[dawgId];
    if (entry === undefined || entry.stale === true) void read(dawgId);
  }

  /** A dawg's jobs changed: read again where they show, else when they next do. */
  function stale(dawgId: string): void {
    const entry = get().dawgs[dawgId];
    if (entry === undefined && !reading.has(dawgId)) return;
    if (shownJobs() === dawgId || reading.has(dawgId)) {
      void read(dawgId);
      return;
    }
    if (entry !== undefined && entry.stale !== true) {
      change((jobs) => ({
        ...jobs,
        dawgs: { ...jobs.dawgs, [dawgId]: { ...entry, stale: true } },
      }));
    }
  }

  const actions: JobsActions = {
    readDawgJobs: (dawgId) => read(dawgId),
    async runJob(dawgId, jobId) {
      try {
        const { run } = await request("dawg.job.run", { dawgId, jobId });
        change((jobs) => {
          const entry = jobs.dawgs[dawgId];
          const job = entry?.jobs.find((one) => one.id === jobId);
          const askedNow = { ...jobs.askedNow, [run.runId]: true as const };
          if (entry === undefined || job === undefined) return { ...jobs, askedNow };
          // Shown in line at once; the engine's word follows as `dawg.jobsChanged`.
          const lastRun: DawgRunInfo = run;
          return {
            dawgs: { ...jobs.dawgs, [dawgId]: withJob(entry, { ...job, lastRun }) },
            askedNow,
          };
        });
      } catch (error) {
        deps.notice(`${JOB_WORDS.notRun(nameOf(dawgId, jobId))}: ${sentence(error)}`);
      }
    },
    async setJobPaused(dawgId, jobId, paused) {
      try {
        const { job } = await request("dawg.job.update", { dawgId, jobId, paused });
        keep(dawgId, job);
      } catch (error) {
        deps.notice(`${JOB_WORDS.notChanged(nameOf(dawgId, jobId))}: ${sentence(error)}`);
      }
    },
    async setJobSchedule(dawgId, jobId, cron) {
      try {
        const { job } = await request("dawg.job.update", { dawgId, jobId, cron });
        keep(dawgId, job);
        return null;
      } catch (error) {
        // A schedule the engine refuses stands under its field; anything else is said there too,
        // after what failed, so the person sees it where they were.
        const refused =
          error instanceof RpcError &&
          error.code === ErrorCodes.InvalidParams &&
          (error.data as { field?: unknown } | null | undefined)?.field === "cron";
        return refused
          ? sentence(error)
          : `${JOB_WORDS.notChanged(nameOf(dawgId, jobId))}: ${sentence(error)}`;
      }
    },
    async deleteJob(dawgId, jobId) {
      const name = nameOf(dawgId, jobId);
      try {
        await request("dawg.job.remove", { dawgId, jobId });
      } catch (error) {
        deps.notice(`${JOB_WORDS.notDeleted(name)}: ${sentence(error)}`);
        return false;
      }
      change((jobs) => {
        const entry = jobs.dawgs[dawgId];
        if (entry === undefined) return jobs;
        const left = entry.jobs.filter((job) => job.id !== jobId);
        return { ...jobs, dawgs: { ...jobs.dawgs, [dawgId]: { ...entry, jobs: left } } };
      });
      return true;
    },
  };

  return {
    actions,
    follow,
    heard(event) {
      if (event.event === "dawg.jobsChanged") stale(event.payload.dawgId);
      else if (event.event === "dawg.run.updated") stale(event.payload.dawgId);
      else if (event.event === "dawg.removed") {
        change((jobs) => withoutDawg(jobs, event.payload.dawgId));
      }
    },
    reconnected() {
      change((jobs) => (Object.keys(jobs.dawgs).length === 0 ? jobs : { ...jobs, dawgs: {} }));
      follow();
    },
    dispose() {
      disposed = true;
    },
  };
}
