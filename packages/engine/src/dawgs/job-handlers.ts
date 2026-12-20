/**
 * The protocol's methods about jobs (Phase 6, milestone 15), for the host (../host/host.ts):
 * `dawg.jobs`, `dawg.job.update`, `dawg.job.remove` and `dawg.job.run`, the person's own client's.
 * None makes a job or changes what one does: only the card a dawg raises in a chat does
 * (./job-tool.ts). `dawg.jobsChanged` reaches a connection through its roster watch, as the
 * roster's other events do. Milestone 18: a job that starts on an event (./triggers.ts) is listed
 * with the others, and the same methods hold for it (./every-job.ts).
 */
import type { DawgJob, Handlers } from "@dawg/protocol";
import type { DawgChats } from "./chats.ts";
import { EveryJob, type JobExtras } from "./every-job.ts";
import type { DawgRunner } from "./runner.ts";

export function jobHandlers(
  runner: DawgRunner,
  chats: DawgChats,
): Pick<Handlers, "dawg.jobs" | "dawg.job.update" | "dawg.job.remove" | "dawg.job.run"> {
  const every = new EveryJob(runner.jobs, runner.triggers);
  const extras: JobExtras = {
    runs: (dawgId) => runner.runs(dawgId),
    chatTitle: async (dawgId, sessionId) => {
      const listed = await chats.list(dawgId, true).catch(() => []);
      return listed.find((chat) => chat.id === sessionId)?.title ?? null;
    },
  };
  /** One job as `dawg.jobs` gives it now. */
  const viewOf = async (dawgId: string, id: string): Promise<DawgJob> => {
    const { jobs: views } = await every.list(dawgId, extras);
    const view = views.find((one) => one.id === id);
    if (view === undefined) throw new Error("The job changed meanwhile; read the jobs again.");
    return view;
  };
  return {
    "dawg.jobs": ({ dawgId }) => every.list(dawgId, extras),
    "dawg.job.update": async ({ dawgId, jobId, paused, cron }) => {
      const { id } = await every.update(dawgId, jobId, {
        ...(paused === undefined ? {} : { paused }),
        ...(cron === undefined ? {} : { cron }),
      });
      return { job: await viewOf(dawgId, id) };
    },
    "dawg.job.remove": async ({ dawgId, jobId }) => ({
      removed: await every.remove(dawgId, jobId),
    }),
    "dawg.job.run": async ({ dawgId, jobId }) => ({ run: await every.runNow(dawgId, jobId) }),
  };
}
