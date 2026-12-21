/**
 * A dawg's jobs, whatever starts them (Phase 6, milestones 15, 18 and 19): those at a time
 * (./jobs.ts) and those on an event (./triggers.ts), listed together and changed the same way by the
 * person's own client: the app, through the host (./job-handlers.ts), and the terminal, with no
 * engine (./desk.ts). None of it makes a job or changes what one does: only a card in a chat does.
 */
import type { DawgJob, DawgRunInfo } from "@dawg/protocol";
import type { TriggerRecord } from "../schedule/durable-trigger.ts";
import type { DawgJobs, JobRecord } from "./jobs.ts";
import type { DawgTriggers } from "./triggers.ts";

/** What a listing adds to each job: the dawg's runs, and the title of the chat it was made in. */
export interface JobExtras {
  runs(dawgId: string): Promise<DawgRunInfo[]>;
  chatTitle(dawgId: string, sessionId: string): Promise<string | null>;
}

export class EveryJob {
  readonly #jobs: DawgJobs;
  readonly #triggers: DawgTriggers;

  constructor(jobs: DawgJobs, triggers: DawgTriggers) {
    this.#jobs = jobs;
    this.#triggers = triggers;
  }

  /** Oldest first, whatever starts them. */
  async list(
    dawgId: string,
    extras: JobExtras,
  ): Promise<{ jobs: DawgJob[]; problem: string | null }> {
    const { jobs: timed, problem } = await this.#jobs.list(dawgId, extras);
    const onEvents = await this.#triggers.list(dawgId, extras);
    return { jobs: [...timed, ...onEvents].sort((a, b) => a.createdAt - b.createdAt), problem };
  }

  /** As they are kept: each has an id and a name. */
  async read(
    dawgId: string,
  ): Promise<{ jobs: (JobRecord | TriggerRecord)[]; problem: string | null }> {
    const { jobs, triggers, problem } = await this.#jobs.read(dawgId);
    return { jobs: [...jobs, ...triggers], problem };
  }

  /** Pauses or resumes one, or changes its schedule; when it is due next, null when nothing says. */
  async update(
    dawgId: string,
    id: string,
    change: { paused?: boolean; cron?: string },
  ): Promise<{ id: string; nextAt: number | null }> {
    if (await this.#triggers.has(dawgId, id)) {
      await this.#triggers.update(dawgId, id, change);
      return { id, nextAt: null };
    }
    return { id, nextAt: (await this.#jobs.update(dawgId, id, change)).nextFireAt };
  }

  async remove(dawgId: string, id: string): Promise<boolean> {
    return (await this.#triggers.has(dawgId, id))
      ? this.#triggers.remove(dawgId, id)
      : this.#jobs.remove(dawgId, id);
  }

  async runNow(dawgId: string, id: string): Promise<DawgRunInfo> {
    return (await this.#triggers.has(dawgId, id))
      ? this.#triggers.runNow(dawgId, id)
      : this.#jobs.runNow(dawgId, id);
  }
}
