/**
 * The protocol's methods about jobs (Phase 6, milestone 15), for the host (../host/host.ts):
 * `dawg.jobs`, `dawg.job.update`, `dawg.job.remove` and `dawg.job.run`, the person's own client's.
 * None makes a job or changes what one does: only the card a dawg raises in a chat does
 * (./job-tool.ts). `dawg.jobsChanged` reaches a connection through its roster watch, as the
 * roster's other events do.
 */
import type { DawgJob, Handlers } from "@dawg/protocol";
import type { DawgChats } from "./chats.ts";
import type { JobRecord } from "./jobs.ts";
import type { DawgRunner } from "./runner.ts";

export function jobHandlers(
  runner: DawgRunner,
  chats: DawgChats,
): Pick<Handlers, "dawg.jobs" | "dawg.job.update" | "dawg.job.remove" | "dawg.job.run"> {
  const { jobs } = runner;
  const extras = {
    runs: (dawgId: string) => runner.runs(dawgId),
    chatTitle: async (dawgId: string, sessionId: string) => {
      const listed = await chats.list(dawgId, true).catch(() => []);
      return listed.find((chat) => chat.id === sessionId)?.title ?? null;
    },
  };
  /** One job as `dawg.jobs` gives it now. */
  const viewOf = async (dawgId: string, kept: JobRecord): Promise<DawgJob> => {
    const { jobs: views } = await jobs.list(dawgId, extras);
    const view = views.find((one) => one.id === kept.id);
    if (view === undefined) throw new Error("The job changed meanwhile; read the jobs again.");
    return view;
  };
  return {
    "dawg.jobs": ({ dawgId }) => jobs.list(dawgId, extras),
    "dawg.job.update": async ({ dawgId, jobId, paused, cron }) => {
      const kept = await jobs.update(dawgId, jobId, {
        ...(paused === undefined ? {} : { paused }),
        ...(cron === undefined ? {} : { cron }),
      });
      return { job: await viewOf(dawgId, kept) };
    },
    "dawg.job.remove": async ({ dawgId, jobId }) => ({
      removed: await jobs.remove(dawgId, jobId),
    }),
    "dawg.job.run": async ({ dawgId, jobId }) => ({ run: await jobs.runNow(dawgId, jobId) }),
  };
}
