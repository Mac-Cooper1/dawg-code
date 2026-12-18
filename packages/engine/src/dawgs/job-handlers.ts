/**
 * The protocol's methods about jobs (Phase 6, milestone 15), for the host (../host/host.ts):
 * `dawg.jobs`, `dawg.job.update`, `dawg.job.remove` and `dawg.job.run`, the person's own client's.
 * None makes a job or changes what one does: only the card a dawg raises in a chat does
 * (./job-tool.ts). `dawg.jobsChanged` reaches a connection through its roster watch, as the
 * roster's other events do. Milestone 18: a job that starts on an event (./triggers.ts) is listed
 * with the others, and the same methods hold for it.
 */
import type { DawgJob, Handlers } from "@dawg/protocol";
import type { DawgChats } from "./chats.ts";
import type { JobRecord } from "./jobs.ts";
import type { DawgRunner } from "./runner.ts";

export function jobHandlers(
  runner: DawgRunner,
  chats: DawgChats,
): Pick<Handlers, "dawg.jobs" | "dawg.job.update" | "dawg.job.remove" | "dawg.job.run"> {
  const { jobs, triggers } = runner;
  const extras = {
    runs: (dawgId: string) => runner.runs(dawgId),
    chatTitle: async (dawgId: string, sessionId: string) => {
      const listed = await chats.list(dawgId, true).catch(() => []);
      return listed.find((chat) => chat.id === sessionId)?.title ?? null;
    },
  };
  const list = async (dawgId: string) => {
    const { jobs: timed, problem } = await jobs.list(dawgId, extras);
    const onEvents = await triggers.list(dawgId, extras);
    // Oldest first, whatever starts them.
    const all = [...timed, ...onEvents].sort((a, b) => a.createdAt - b.createdAt);
    return { jobs: all, problem };
  };
  /** One job as `dawg.jobs` gives it now. */
  const viewOf = async (dawgId: string, kept: Pick<JobRecord, "id">): Promise<DawgJob> => {
    const { jobs: views } = await list(dawgId);
    const view = views.find((one) => one.id === kept.id);
    if (view === undefined) throw new Error("The job changed meanwhile; read the jobs again.");
    return view;
  };
  return {
    "dawg.jobs": ({ dawgId }) => list(dawgId),
    "dawg.job.update": async ({ dawgId, jobId, paused, cron }) => {
      const change = {
        ...(paused === undefined ? {} : { paused }),
        ...(cron === undefined ? {} : { cron }),
      };
      const kept = (await triggers.has(dawgId, jobId))
        ? await triggers.update(dawgId, jobId, change)
        : await jobs.update(dawgId, jobId, change);
      return { job: await viewOf(dawgId, kept) };
    },
    "dawg.job.remove": async ({ dawgId, jobId }) => ({
      removed: (await triggers.has(dawgId, jobId))
        ? await triggers.remove(dawgId, jobId)
        : await jobs.remove(dawgId, jobId),
    }),
    "dawg.job.run": async ({ dawgId, jobId }) => ({
      run: (await triggers.has(dawgId, jobId))
        ? await triggers.runNow(dawgId, jobId)
        : await jobs.runNow(dawgId, jobId),
    }),
  };
}
