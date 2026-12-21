/**
 * Phase 6, milestone 16 (the spec's "Working with no window"): the engine host tells main about the
 * work that goes on while the person is away, window or none.
 *
 * - How many runs are at work (`dawg-working`), whenever that changes: main shows the menu bar item
 *   while any is, and holds the Mac awake for them when the person asked it to.
 * - What unattended work there is now (`away-state`, answering `away-ask`): the dawgs at work, those
 *   that need the person, what quitting would stop (runs at work here, messages waiting, jobs set),
 *   and "Pause all". Main asks when the person quits (the Quit question names what stops) and when the
 *   menu bar item is clicked. A run counts as this process's by having been told of here, whoever
 *   holds the host lock (review); a message that waits and a job, by the lock: another host goes on
 *   with them.
 * - The menu bar item's "Pause all dawgs" and "Resume all dawgs" (`dawg-pause-all`).
 *
 * It watches as a window does, on a protocol connection of its own (`dawg.watch`, `dawg.runs`,
 * `dawg.settings`), so the mock engine and the real one are watched alike. Names go to main as the
 * engine has them; main writes them out where it shows them.
 */
import {
  createClient,
  createMemoryTransportPair,
  type Dawg,
  type DawgRunInfo,
  type RosterEvent,
  type Transport,
} from "@dawg/protocol";
import { type AwayState, AwayStateSchema, NO_AWAY_STATE } from "../shared/away.ts";
import type { HostToMain, MainToHost } from "../shared/engine-host-messages.ts";

export interface DawgAwayOptions {
  /** Serves the protocol on one more transport: this watcher's own connection. */
  connect(transport: Transport): void;
  send(message: HostToMain): void;
  log(message: string): void;
}

export interface DawgAway {
  /** Watching has begun (the list is in), or could not. */
  readonly ready: Promise<void>;
  /** One of main's messages: `away-ask` and `dawg-pause-all` are this watcher's. */
  receive(message: MainToHost): void;
  close(): void;
}

/** Runs whose status is kept, at most: more than any dawg-code has at work at once. */
const KEPT_RUNS = 2000;
/** A dawg's runs listed when its inbox is counted: as many as an inbox holds, and a few more. */
const LISTED_RUNS = 120;

export function watchAway(options: DawgAwayOptions): DawgAway {
  const [clientEnd, engineEnd] = createMemoryTransportPair();
  options.connect(engineEnd);
  const client = createClient(clientEnd, { timeoutMs: 0 });
  const dawgs = new Map<string, Pick<Dawg, "id" | "name" | "state" | "stateDetail">>();
  const kept = (dawg: Dawg) => ({
    id: dawg.id,
    name: dawg.name,
    state: dawg.state,
    stateDetail: dawg.stateDetail,
  });
  /**
   * This process's runs: each one's dawg and status as last told, the latest `KEPT_RUNS` of them.
   * Another process's are in `dawg.runs` alone, and no event would ever say they ended.
   */
  const runs = new Map<string, { dawgId: string; status: DawgRunInfo["status"] }>();
  let started = false;
  let closed = false;
  let told = -1;

  const keep = (run: DawgRunInfo) => {
    runs.delete(run.runId);
    runs.set(run.runId, { dawgId: run.dawgId, status: run.status });
    for (const oldest of runs.keys()) {
      if (runs.size <= KEPT_RUNS) break;
      runs.delete(oldest);
    }
  };
  const tellWorking = () => {
    if (!started || closed) return;
    const working = Math.min(
      [...runs.values()].filter(({ status }) => status === "working").length,
      9999,
    );
    if (working === told) return;
    told = working;
    options.send({ type: "dawg-working", runs: working });
  };

  client.onEvent((raw) => {
    const event = raw as RosterEvent;
    if (event.event === "dawg.updated") {
      const { dawg } = event.payload;
      if (dawg === null) dawgs.delete(event.payload.dawgId);
      else dawgs.set(dawg.id, kept(dawg));
    } else if (event.event === "dawg.removed") {
      dawgs.delete(event.payload.dawgId);
      for (const [runId, run] of runs) {
        if (run.dawgId === event.payload.dawgId) runs.delete(runId);
      }
      tellWorking();
    } else if (event.event === "dawg.run.updated") {
      keep(event.payload.run);
      tellWorking();
    }
  });

  /** Each dawg's runs, as `dawg.runs` lists them; a dawg it cannot read has none. */
  const runsOf = async (dawgId: string): Promise<DawgRunInfo[]> =>
    client
      .request("dawg.runs", { dawgId, limit: LISTED_RUNS })
      .then(({ runs: listed }) => listed)
      .catch(() => [] as DawgRunInfo[]);

  /** "Pause all", and whether this engine runs the dawgs' work (an older engine does not say). */
  const work = async () => {
    const answer = await client.request("dawg.settings", {}).catch(() => null);
    return { pauseAll: answer?.settings.pauseAll === true, here: answer?.host?.here !== false };
  };

  /**
   * Milestone 15: how many jobs each dawg has that would run while dawg-code is open, read afresh: a
   * paused job runs neither way, nor does one of a paused dawg's. Milestone 18: one that starts on an
   * event is as much a job, though it has no next time.
   */
  const jobsSet = async (): Promise<Map<string, number>> => {
    const set = new Map<string, number>();
    const list = await client.request("dawg.list", {}).catch(() => null);
    const working = (list?.dawgs ?? []).filter((dawg) => !dawg.paused);
    await Promise.all(
      working.map(async ({ id }) => {
        const answer = await client.request("dawg.jobs", { dawgId: id }).catch(() => null);
        const count = (answer?.jobs ?? []).filter((job) => !job.paused).length;
        if (count > 0) set.set(id, count);
      }),
    );
    return set;
  };

  /** The work there is now, read afresh. */
  const state = async (): Promise<AwayState> => {
    if (!started) return NO_AWAY_STATE;
    const { pauseAll, here } = await work();
    const now: AwayState = { working: [], needs: [], running: [], waiting: [], jobs: [], pauseAll };
    const set = here && !pauseAll ? await jobsSet() : null;
    for (const dawg of [...dawgs.values()].slice(0, 100)) {
      const listed = await runsOf(dawg.id);
      const atWork = listed.find(({ status }) => status === "working");
      const asks = listed.find(({ status }) => status === "waiting");
      const named = { dawgId: dawg.id, name: dawg.name };
      const line = dawg.stateDetail?.slice(0, 2000) ?? null;
      if (atWork !== undefined || dawg.state === "working") {
        now.working.push({ ...named, line, runId: atWork?.runId ?? null });
      } else if (dawg.state === "needs-you") {
        now.needs.push({ ...named, line, runId: asks?.runId ?? null });
      }
      // Milestone 19: a run a terminal works on itself (`dawg dawgs send --wait`) goes on when this
      // process quits, whoever hosts. Second look: another of the dawg's may be beside it.
      const ours = listed.some(
        ({ runId, status, elsewhere }) =>
          status === "working" &&
          elsewhere !== true &&
          (here || runs.get(runId)?.status === "working"),
      );
      if (ours) now.running.push(named);
      // What waits while another process hosts is that one's to run: it goes on when this one quits.
      if (!here) continue;
      // A run that waits on the person keeps its message in the inbox until its report.
      const count = listed.filter(
        ({ status }) => status === "queued" || status === "waiting",
      ).length;
      if (count > 0) now.waiting.push({ ...named, count: Math.min(count, 1000) });
      const jobs = set?.get(dawg.id) ?? 0;
      if (jobs > 0) now.jobs.push({ ...named, count: jobs });
    }
    return now;
  };

  const ready = (async () => {
    await client.initialize({
      client: { name: "dawg-code engine host (away)", version: "0" },
      capabilities: {},
    });
    const list = await client.request("dawg.watch", {});
    for (const dawg of list.dawgs) {
      dawgs.set(dawg.id, kept(dawg));
    }
    // Runs at work here before this watched: listed once. One another process holds is not this
    // one's to count, and no event would ever say it ended.
    if ((await work()).here) {
      for (const dawg of list.dawgs) {
        for (const run of await runsOf(dawg.id)) {
          if (!runs.has(run.runId) && run.elsewhere !== true) keep(run);
        }
      }
    }
    started = true;
    tellWorking();
  })().catch((error: unknown) => {
    if (!closed) {
      options.log(
        `The dawgs' work could not be watched: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  return {
    ready,
    receive(message) {
      if (closed) return;
      if (message.type === "away-ask") {
        const { requestId } = message;
        void ready
          .then(state)
          .catch(() => NO_AWAY_STATE)
          .then((now) => {
            if (closed) return;
            // Checked as main will check it, so none is dropped there without a word.
            const checked = AwayStateSchema.safeParse(now);
            options.send({
              type: "away-state",
              requestId,
              state: checked.success ? checked.data : NO_AWAY_STATE,
            });
          });
      } else if (message.type === "dawg-pause-all") {
        void client
          .request("dawg.setSettings", { pauseAll: message.on })
          .catch((error: unknown) => {
            options.log(
              `"Pause all" could not be changed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      }
    },
    close() {
      closed = true;
      client.close();
    },
  };
}
