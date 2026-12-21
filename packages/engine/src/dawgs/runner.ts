/**
 * The runner (Phase 6, milestone 12; the spec's "Runs, jobs and reports"): the one place that
 * starts a dawg's runs with nobody there. One per engine; it works only once started (`start`),
 * which the app's engine host does, so a terminal's `dawg` never runs a dawg's inbox by itself; but
 * for the one message it was told to wait for, with no such host (`runOne`, milestone 19).
 *
 * - **What starts a run.** A message in a dawg's inbox (./inbox.ts), left by `dawg.send` in any
 *   process. The runner looks at the inboxes once a second while it works, and at once when a
 *   message is sent through this engine.
 * - **Admission.** One run per dawg at a time, whichever process runs it: the inbox's lock says
 *   which. Across dawgs, at most `slots` runs at work, and at least one: the model's background
 *   room. A run that waits on the person holds none of it. A paused dawg, or "Pause all", starts
 *   nothing; its messages stay where they are. The oldest message, of any dawg, goes first.
 * - **Before it starts,** the day's budgets and the home's size are measured. Over one, the run
 *   ends at once as stopped at that limit, with a report naming it, and its message leaves the
 *   inbox: the person reads why, and nothing piles up meanwhile.
 * - **The run** is a session of the dawg in its `runs/`, as it is now (./chats.ts,
 *   `openUnattended`), held here, never by a connection, on the model as background work
 *   (milestone 10). Its prompt is the sender's words after dawg-code's note, never the person's
 *   (./unattended.ts). Its asks are raised in it and wait (`askWaitMs`), then are refused and it
 *   goes on. At a limit of minutes or tokens its turn is interrupted (./budgets.ts).
 * - **The report** is one line of the dawg's activity (./activity.ts), and an entry in its work
 *   log, which its chats are told of at their next turn.
 * - **Closing.** A run that waits on the person when the engine closes is let go as it is: the next
 *   runner to hold the inbox, here after a restart or in another process, brings its turn back and
 *   waits on with what is left of its limit. A run at work then ends as stopped.
 * - **One host** (milestone 16, ./host-lock.ts). A runner walks the inboxes only while its process
 *   holds `dawgs/host.lock`, taken when it starts and, while another process holds it, taken over
 *   when that one lets go or dies. Review: one that finds the lock another's stops what it runs, at
 *   its next look: two processes never both work for a dawg. With the Mac on battery and "Pause on
 *   battery" on (`holdForBattery`), no run starts by itself; one at work goes on.
 * - **On the way out** (milestone 16, review). Whoever takes the model away stops the runs first and
 *   waits (`stopRuns`): a runner left going would fail every message that waits, one after another.
 *   A message whose run had not begun its turn stays in the inbox.
 * - **A teammate's handoff that did not wait** (milestone 14) is a message too, with the chain it
 *   was handed over in. Its run is the teammate's, in that chain, as deep and as limited as one
 *   that waited; it starts only while the sender's grant still holds, unless the person said yes
 *   to it on its card; and when it ends, the sender hears of its report (./wakes.ts).
 * - **Jobs** (milestone 15, ./jobs.ts): each look of the one host (milestone 16) first fires the
 *   dawgs' jobs that are due, each into its dawg's inbox; on battery they wait, as messages do. A
 *   job's run is told it is that job, by its name, before its prompt, works in the mode the job was
 *   approved in or a stricter one, and its report names the job.
 * - **Triggers** (milestone 18, ./triggers.ts) are jobs that start on an event: each look of the one
 *   host watches for theirs too. Such a run is told what happened before its prompt, as data.
 */
import path from "node:path";
import {
  askedText,
  DAWG_CHAIN_LIMITS,
  DAWG_RUN_LIMITS,
  type Dawg,
  type DawgHost,
  type DawgHostKind,
  type DawgRun,
  type DawgRunInfo,
  type DawgRunLimit,
  type DawgRunOffer,
  type DawgRunOutcome,
  type DawgRunReport,
  type DawgSettings,
  type PendingRequest,
  visibleLine,
  visibleText,
} from "@dawg/protocol";
import type { SessionRuntime } from "../runtime/session.ts";
import type { TurnOutcome } from "../runtime/types.ts";
import { SessionStoreError } from "../session/errors.ts";
import { type ActivityLine, DawgActivity, runOfLine, startOfDay } from "./activity.ts";
import {
  budgetsOf,
  changedFiles,
  HOME_WALK,
  type HomeMeasure,
  measureHome,
  type RunBudgets,
  RunMeter,
} from "./budgets.ts";
import { type ChainState, merged } from "./chain-record.ts";
import type { DawgChats } from "./chats.ts";
import { HOME_DIR, RUNS_DIR } from "./folders.ts";
import { hostProblem, writtenHost } from "./grants.ts";
import {
  absorb,
  type CarriedChain,
  type Chain,
  carriedOf,
  NO_WAIT_MS,
  plainWhy,
  type RunAccount,
  releaseRun,
  waitedMinutes,
  waitLimit,
} from "./handoffs.ts";
import { DawgHostLock } from "./host-lock.ts";
import {
  DawgInbox,
  type InboxHandoff,
  type InboxHold,
  type InboxMessage,
  newRunId,
  queuedRun,
} from "./inbox.ts";
import { DawgJobs } from "./jobs.ts";
import { DawgReads } from "./reads.ts";

import type { DawgRecord } from "./record.ts";
import type { DawgRoster } from "./roster.ts";
import { SETTINGS_FILE } from "./shared-settings.ts";
import type { DawgStore } from "./store.ts";
import { storedWait } from "./stored.ts";
import { mayHandTo } from "./team.ts";
import { happenedText } from "./trigger-happened.ts";
import type { TriggerEngine } from "./trigger-place.ts";
import { DawgTriggers, type TriggersOptions } from "./triggers.ts";
import type { UnattendedRun } from "./unattended.ts";
import { CHAT, HANDOFFS, HOSTING, JOBS, NO_WAIT, RUNS, TRIGGERS } from "./words.ts";

/** How often the inboxes are looked at while the runner works. */
export const RUNNER_LOOK_MS = 1000;
/** Run transcripts are kept for at least this many runs of a dawg, and this long. */
export const KEPT_RUNS = { runs: 200, days: 90 } as const;

export interface RunnerHost {
  store: DawgStore;
  roster: DawgRoster;
  chats: DawgChats;
  dataRoot: string;
  now(): number;
  /** The engine's wait for an answer, for a dawg and settings that set none. */
  askWaitMs: number;
  /** Milestone 18: what of the engine its dawgs' triggers watch with. Absent: none is watched. */
  engine?: TriggerEngine;
}

export interface RunnerOptions {
  /** Runs at work at once across dawgs: the model's background room. At least one. */
  slots?: number;
  lookMs?: number;
  /** How often a run at work is measured between its events. */
  tickMs?: number;
  /**
   * Review: how often a dawg whose messages wait at a day's limit or for room in its home is looked
   * at again. Default 10 seconds.
   */
  recheckMs?: number;
  /** How far a walk of a home goes before it counts as over the limit (`HOME_WALK`). */
  homeWalk?: { entries: number; ms: number };
  /** How often a run at work keeps its minutes so far, for after a crash. Default 15 seconds. */
  keepMs?: number;
  /**
   * Second look: how long a dawg whose home was too big to measure waits before its home is walked
   * again, the first time; it doubles each time after, up to an hour. Default two minutes.
   */
  walkWaitMs?: number;
  /**
   * Last check: how long a walk of a home serves, kept until a run starts, before the home is
   * walked again. Default three minutes.
   */
  walkFreshMs?: number;
  /** For tests: how a home is walked (`measureHome`). */
  measure?: (home: string, limits: { entries: number; ms: number }) => Promise<HomeMeasure>;
  /** Milestone 18, for tests: how the dawgs' triggers watch. */
  triggers?: TriggersOptions;
  /** Milestone 16: what this process says it is in `dawgs/host.lock`. Default "other". */
  host?: DawgHostKind;
  /** Milestone 16: how often a host lock another process holds is looked at (`HOST_CHECK_MS`). */
  hostCheckMs?: number;
}

/** Review: how often a run at work keeps its minutes so far. */
const KEEP_MS = 15_000;
/** Review: how often a dawg held back at a limit is looked at again. */
const RECHECK_MS = 10_000;
/** Second look: the first wait after a home too big to measure, and the longest. */
const WALK_WAIT_MS = 2 * 60_000;
const WALK_WAIT_MAX_MS = 60 * 60_000;
/** Last check: how long a walk of a home serves before the home is walked again. */
const WALK_FRESH_MS = 3 * 60_000;

/** How a run ended, for its line in the activity. */
type Ended = Pick<ActivityLine, "sessionId" | "startedAt" | "endedAt" | "report">;

/**
 * Milestone 19: how a message run by itself here (`runOne`) went: it ended, with its report; another
 * process runs it, or ran it; or it did not start, and waits in the inbox, in words that say why.
 */
export type RanHere =
  | { kind: "ended"; run: DawgRunInfo }
  | { kind: "elsewhere" }
  | { kind: "waits"; why: string };

/** A dawg's inbox this runner holds, and the run it is at. */
interface Held {
  dawgId: string;
  hold: InboxHold;
  message: InboxMessage;
  info: DawgRunInfo;
  session: SessionRuntime | null;
  meter: RunMeter | null;
  /**
   * Why the runner ends it: the person stopped it, the engine closes, or (review) its dawg is
   * paused and the wait it was in ran out; milestone 13: "Pause all" was turned on while it worked;
   * milestone 16: another process took the dawgs' host lock.
   */
  stopping: "person" | "closing" | "paused" | "pausedAll" | "lost" | null;
  /** Review: its dawg is paused, or "Pause all" is on, as the last look found. */
  paused: boolean;
  /** Milestone 13: "Pause all" was on at the last look, so turning it on is told from its being on. */
  pausedAll: boolean;
  /** Second look: its home as measured when it was let start; null for one brought back. */
  measured: HomeMeasure | null;
  limit: DawgRunLimit | null;
  /** Milestone 19: run in a terminal with nobody to ask: its asks are refused at once. */
  nobody: boolean;
  /** Let go waiting, to be brought back by the next runner. */
  parked: boolean;
  /** Milestone 16 (second look): its turn has ended: nothing stops it any more. */
  over: boolean;
  /**
   * Milestone 14 (review): a handoff that did not wait: the chain itself when this engine made it,
   * and the run's own, for the turn its report wakes to go on in.
   */
  live: Chain | null;
  chain: Chain | null;
  notRun: string[];
  done: Promise<void>;
}

export class DawgRunner {
  readonly #host: RunnerHost;
  readonly #inbox: DawgInbox;
  readonly #activity: DawgActivity;
  /** Milestone 13: which reports the person has read. */
  readonly #reads: DawgReads;
  /** Milestone 15: the dawgs' jobs, fired at each look. */
  readonly #jobs: DawgJobs;
  /** Milestone 18: those that start on an event, watched at each look. */
  readonly #triggers: DawgTriggers;
  readonly #slots: number;
  readonly #lookMs: number;
  readonly #tickMs: number | undefined;
  readonly #recheckMs: number;
  readonly #homeWalk: { entries: number; ms: number };
  readonly #keepMs: number;
  readonly #held = new Map<string, Held>();
  /** Milestone 14: by dawg, who follows its runs: the rows of handoffs that did not wait. */
  readonly #followers = new Map<string, Set<() => void>>();
  /**
   * Review: dawgs whose messages wait at a limit (a day's, or the room in their home), until when
   * they are looked at again: their messages are never dropped.
   */
  readonly #blocked = new Map<string, number>();
  /** Milestone 18: and why, as the roster says it, for the Jobs view. */
  readonly #blockedWhy = new Map<string, string>();
  /** Second look: each dawg's walk of its home before a run, one at a time, and what it found. */
  readonly #walks = new Map<string, { done: HomeMeasure | null; at: number }>();
  /** Last check: how long a walk's result serves before the home is walked again. */
  readonly #walkFreshMs: number;
  /** Second look: how long a dawg whose home was too big to measure waited last. */
  readonly #walkWaits = new Map<string, number>();
  readonly #walkWaitMs: number;
  readonly #measure: NonNullable<RunnerOptions["measure"]>;
  /** Dawgs whose inbox a stop is looking at here, which a look leaves alone meanwhile. */
  readonly #stopping = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | null = null;
  /** Milestone 16: the one host's lock, and the take `start` began. */
  readonly #hostLock: DawgHostLock;
  #hosting: Promise<unknown> | null = null;
  /** Milestone 16: on battery with "Pause on battery" on: nothing starts by itself. */
  #onBattery = false;
  /** Milestone 16 (review): whether the last look found this process the host; null before any. */
  #hosted: boolean | null = null;
  /** Milestone 16 (review): the runs are stopped because dawg-code is on its way out. */
  #leaving = false;
  #started = false;
  #closed = false;
  #looking: Promise<void> | null = null;
  #again = false;

  constructor(host: RunnerHost, options: RunnerOptions = {}) {
    this.#host = host;
    this.#inbox = new DawgInbox({ store: host.store, dataRoot: host.dataRoot, now: host.now });
    this.#activity = new DawgActivity((dawgId) => host.store.folder(dawgId));
    this.#reads = new DawgReads((dawgId) => host.store.folder(dawgId), this.#activity);
    this.#jobs = new DawgJobs({
      store: host.store,
      inbox: this.#inbox,
      dataRoot: host.dataRoot,
      now: () => host.now(),
      onBattery: () => this.#onBattery,
      look: () => void this.look(),
      stop: (dawgId, runId) => this.stop(dawgId, runId),
      notRun: (dawgId, line) => this.#notRun(dawgId, line),
      // Review: a job's run already reported, found by its id among the newest lines.
      reported: async (dawgId, runId) => {
        const lines = await this.#activity.back(dawgId, { limit: DAWG_RUN_LIMITS.listed });
        const line = lines.find((kept) => kept.runId === runId);
        if (line === undefined) return null;
        return line.startedAt === null && line.report.outcome === "stopped" ? "never" : "ran";
      },
      changed: () => host.roster.workChanged(),
    });
    this.#triggers = new DawgTriggers(
      {
        store: host.store,
        inbox: this.#inbox,
        jobs: this.#jobs,
        engine: host.engine ?? null,
        now: () => host.now(),
        started: () => this.started,
        hosts: () => this.#hosted,
        onBattery: () => this.#onBattery,
        look: () => void this.look(),
        held: (dawgId) =>
          this.#blocked.has(dawgId) ? (this.#blockedWhy.get(dawgId) ?? null) : null,
      },
      options.triggers,
    );
    this.#slots = Math.max(1, Math.floor(options.slots ?? 1));
    this.#lookMs = options.lookMs ?? RUNNER_LOOK_MS;
    this.#tickMs = options.tickMs;
    this.#recheckMs = options.recheckMs ?? RECHECK_MS;
    this.#homeWalk = options.homeWalk ?? HOME_WALK;
    this.#keepMs = options.keepMs ?? KEEP_MS;
    this.#walkWaitMs = options.walkWaitMs ?? WALK_WAIT_MS;
    this.#walkFreshMs = options.walkFreshMs ?? WALK_FRESH_MS;
    this.#measure = options.measure ?? measureHome;
    this.#hostLock = new DawgHostLock({
      dataRoot: host.dataRoot,
      dir: host.store.dir,
      by: options.host ?? "other",
      ...(options.hostCheckMs === undefined ? {} : { checkMs: options.hostCheckMs }),
    });
  }

  /** The inboxes, for whatever leaves a message without an engine (`dawg dawgs send`). */
  get inbox(): DawgInbox {
    return this.#inbox;
  }

  get activity(): DawgActivity {
    return this.#activity;
  }

  /** Milestone 13: which reports the person has read, for the roster too. */
  get reads(): DawgReads {
    return this.#reads;
  }

  /** Milestone 16: nothing more starts here: dawg-code is on its way out (`stopRuns`, `close`). */
  get leaving(): boolean {
    return this.#leaving || this.#closed;
  }

  /** Milestone 15: the dawgs' jobs, for the chats that ask for them, the host and the roster. */
  get jobs(): DawgJobs {
    return this.#jobs;
  }

  /** Milestone 18: their jobs that start on an event, for the same. */
  get triggers(): DawgTriggers {
    return this.#triggers;
  }

  /**
   * Starts running the dawgs' inboxes in this process, until `close`. Milestone 16: only while it
   * holds the host lock, taken now, or later when the process that holds it lets go or dies.
   */
  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#hosting = this.#hostLock.take();
    void this.look();
  }

  /** Milestone 16: `dawgs/host.lock`, for `dawg dawgs host` to take before it starts. */
  get hostLock(): DawgHostLock {
    return this.#hostLock;
  }

  /** Milestone 16: which process runs the dawgs' work, for `dawg.settings`. */
  hostInfo(): Promise<DawgHost> {
    return this.#hostLock.describe(this.#onBattery);
  }

  /**
   * Milestone 16: the Mac runs on battery and "Pause on battery" is on (the app's main and
   * `dawg dawgs host` say so). No run starts by itself meanwhile; one at work goes on.
   */
  holdForBattery(on: boolean): void {
    if (this.#onBattery === on) return;
    this.#onBattery = on;
    void this.look();
    if (!on) void this.#host.chats.wakes.pluggedIn();
  }

  get onBattery(): boolean {
    return this.#onBattery;
  }

  get started(): boolean {
    return this.#started && !this.#closed;
  }

  /** `dawg.send`: leaves a message, and looks at once when this runner works. */
  async send(dawgId: string, message: string): Promise<DawgRunInfo> {
    const left = await this.#inbox.leave(dawgId, message, { cause: "send", from: null });
    const info = queuedRun(dawgId, left);
    this.#tell(dawgId, info);
    void this.look();
    return info;
  }

  /**
   * Milestone 14: a teammate's handoff that does not wait (./handoffs.ts): left with the chain it
   * is part of, and looked at at once when this runner works.
   */
  async leave(
    dawgId: string,
    message: string,
    run: DawgRun,
    handoff: InboxHandoff,
  ): Promise<DawgRunInfo> {
    const left = await this.#inbox.leave(dawgId, message, run, { handoff });
    const info = queuedRun(dawgId, left);
    this.#tell(dawgId, info);
    void this.look();
    return info;
  }

  /**
   * Milestone 14: `listener` hears each time a run of this dawg is sent, starts, waits, goes on or
   * ends here, until the function returned is called.
   */
  follow(dawgId: string, listener: () => void): () => void {
    const set = this.#followers.get(dawgId) ?? new Set<() => void>();
    set.add(listener);
    this.#followers.set(dawgId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.#followers.get(dawgId) === set) this.#followers.delete(dawgId);
    };
  }

  /**
   * Milestone 14: where one run of a dawg is now, and while it waits in the inbox, how many runs
   * are ahead of it there; null when it is not among the dawg's runs. Never throws.
   */
  async place(dawgId: string, runId: string): Promise<{ run: DawgRunInfo; ahead: number } | null> {
    const runs = await this.runs(dawgId).catch(() => [] as DawgRunInfo[]);
    const run = runs.find((r) => r.runId === runId);
    if (run === undefined) return null;
    const ahead =
      run.status !== "queued"
        ? 0
        : runs.filter(
            (r) =>
              r.runId !== runId &&
              (r.status === "working" ||
                r.status === "waiting" ||
                (r.status === "queued" && r.sentAt <= run.sentAt)),
          ).length;
    return { run, ahead };
  }

  /** `dawg.runs`: in the inbox, at work, then ended, newest first in each. */
  async runs(dawgId: string, limit: number = DAWG_RUN_LIMITS.listed): Promise<DawgRunInfo[]> {
    await this.#host.store.get(dawgId);
    const held = this.#held.get(dawgId);
    const waiting = await this.#inbox.waiting(dawgId);
    const queued: DawgRunInfo[] = [];
    const working: DawgRunInfo[] = [];
    // Milestone 19: the live process other than this one that is at work on this inbox.
    const other =
      held === undefined && waiting.length > 0 ? await this.#inbox.holder(dawgId) : null;
    const folder = path.join(this.#host.store.folder(dawgId), RUNS_DIR);
    for (const message of waiting) {
      if (held?.message.id === message.id) continue;
      const started = await this.#inbox.started(dawgId, message.id);
      if (started === null) queued.push(queuedRun(dawgId, message));
      else {
        // Another process at work on it, or one that stopped with it: its session says more. Second
        // look: which of the two, by the lock it was started under. One that waits on the person
        // while the other process has the inbox is said to: this one cannot carry it on yet.
        const elsewhere = other !== null && started.by === other.token;
        const waits =
          other !== null && !elsewhere && (await storedWait(folder, started.sessionId)) !== null;
        working.push({
          ...queuedRun(dawgId, message),
          sessionId: started.sessionId,
          status: waits ? "waiting" : "working",
          startedAt: started.startedAt,
          ...(elsewhere ? { elsewhere } : {}),
        });
      }
    }
    if (held !== undefined) working.unshift({ ...held.info });
    // Milestone 13: and whether the person has opened each report.
    const read = await this.#reads.read(dawgId);
    const ended = (await this.#activity.back(dawgId, { limit })).map((line) => ({
      ...runOfLine(dawgId, line),
      read: read.has(line.runId),
    }));
    // One whose report is written has ended, though its message is still to leave the inbox (or was
    // left there by a crash in between): listed once, with its report.
    const over = new Set(ended.map(({ runId }) => runId));
    const unended = [...queued.reverse(), ...working]
      .filter(({ runId }) => !over.has(runId))
      .map((run) => ({ ...run, read: false }));
    return [...unended, ...ended].slice(0, limit);
  }

  /**
   * Milestone 13: `dawg.markRead`. Only runs that ended, among those `dawg.runs` lists, are
   * marked; each one marked now is told again, read.
   */
  async markRead(dawgId: string, runIds: readonly string[]): Promise<void> {
    await this.#host.store.get(dawgId);
    const lines = await this.#activity.back(dawgId, { limit: DAWG_RUN_LIMITS.listed });
    const before = await this.#reads.read(dawgId);
    const wanted = new Set(runIds);
    const marked = lines.filter(({ runId }) => wanted.has(runId) && !before.has(runId));
    if (marked.length === 0) return;
    await this.#reads.mark(
      dawgId,
      marked.map(({ runId }) => runId),
    );
    for (const line of marked) this.#tell(dawgId, { ...runOfLine(dawgId, line), read: true });
    this.#host.roster.workChanged();
  }

  /** `dawg.stop`. False when it ended already, or another process holds it. */
  async stop(dawgId: string, runId: string): Promise<boolean> {
    const held = this.#held.get(dawgId);
    if (held?.message.id === runId) {
      if (held.stopping !== null || held.over || held.info.status === "ended") return false;
      held.stopping = "person";
      held.session?.interrupt();
      await held.done;
      // Second look (milestone 16): false when its turn finished before the stop could reach it.
      return held.stopping === "person";
    }
    if (this.#stopping.has(dawgId)) return false;
    this.#stopping.add(dawgId);
    try {
      // Another run of this dawg's is at work here: its inbox is this process's already.
      const own = held === undefined ? await this.#inbox.hold(dawgId) : null;
      if (held === undefined && own === null) return false;
      try {
        const message = (await this.#inbox.waiting(dawgId)).find(({ id }) => id === runId);
        if (message === undefined) return false;
        if ((await this.#inbox.started(dawgId, runId)) !== null) return false;
        const now = this.#host.now();
        // Milestone 13: the person's own act, so its report is read from the start.
        await this.#report(
          dawgId,
          message,
          {
            sessionId: null,
            startedAt: null,
            endedAt: now,
            report: emptyReport("stopped", null, RUNS.stoppedBeforeStart),
          },
          true,
        );
        return true;
      } finally {
        await own?.release();
      }
    } finally {
      this.#stopping.delete(dawgId);
    }
  }

  /**
   * A run a teammate's handoff started (./handoffs.ts) is a run too: the teammate's budgets hold,
   * and it leaves a report. Refused, in words for the sender, while the teammate's day or home is
   * over a limit.
   */
  async account(
    dawgId: string,
    run: DawgRun,
    asked: string,
  ): Promise<RunAccount | { refused: string }> {
    const { store } = this.#host;
    const now = () => this.#host.now();
    const { record } = await store.get(dawgId);
    const { settings, problem } = await store.settings();
    // Second look: a handoff the person watches is not refused for settings that cannot be read:
    // it takes dawg-code's own limits meanwhile. Runs nobody watches stay closed (`#look`).
    const budgets = budgetsOf(record, problem === null ? settings : {}, this.#host.askWaitMs);
    const today = await this.#activity.since(dawgId, startOfDay(now()));
    const home = `${store.folder(dawgId)}/${HOME_DIR}`;
    // Second look: a home found too big to measure lately is not walked again for a handoff.
    if (this.#walkWaits.has(dawgId) && (this.#blocked.get(dawgId) ?? 0) > Date.now()) {
      return {
        refused: RUNS.teammateAtLimit(record.name, RUNS.unmeasured(this.#homeWalk.entries)),
      };
    }
    const before = await measureHome(home, this.#homeWalk);
    const over =
      this.#refused(budgets, today) ?? (this.#full(before, budgets) ? "homeBytes" : null);
    if (over !== null) {
      return { refused: RUNS.teammateAtLimit(record.name, this.#why(over, budgets, before)) };
    }
    const runId = newRunId();
    const sentAt = now();
    let meter: RunMeter | null = null;
    let passed: string | null = null;
    const tickMs = this.#tickMs;
    return {
      watch: (session, onLimit) => {
        this.#triggers.follow(dawgId, session);
        meter = new RunMeter(session, {
          now,
          limits: {
            workMs: budgets.minutesPerRun * 60_000,
            tokens: budgets.tokensPerRun,
            dayLeftMs: budgets.minutesPerDay * 60_000 - today.workMs,
          },
          onLimit: (limit) => {
            passed ??= RUNS.limitWhy(limit, budgets, before.bytes);
            onLimit();
          },
          ...(tickMs === undefined ? {} : { tickMs }),
        });
      },
      get passed() {
        return passed;
      },
      end: async (ended) => {
        const used = meter as RunMeter | null;
        used?.stop();
        // The handoff has closed its run already: nothing of it works on unmeasured.
        const after = await measureHome(home, this.#homeWalk);
        const remembered = await this.#host.chats.memory
          .madeIn(dawgId, ended.sessionId)
          .catch(() => []);
        const outcome: DawgRunOutcome = ended.outcome;
        const report: DawgRunReport = {
          ...emptyReport(outcome, used?.limit ?? null, ended.why),
          answer:
            ended.answer === null
              ? null
              : cut(visibleText(ended.answer), DAWG_RUN_LIMITS.answerCharacters),
          workMs: Math.round(used?.workMs ?? 0),
          tokens: used?.tokens ?? 0,
          files: changedFiles(before, after),
          homeBytes: after.bytes,
          remembered: rememberedLines(remembered),
        };
        if (report.outcome === "limit" && report.limit === null) report.limit = "requestsPerRun";
        // Review: a home over its limit, or too big to measure, needs the person.
        if (report.outcome === "finished" && this.#full(after, budgets)) {
          report.outcome = "needs-you";
          report.why = this.#why("homeBytes", budgets, after);
        }
        const line = {
          runId,
          sessionId: ended.sessionId,
          run,
          asked: askedText(asked),
          sentAt,
          startedAt: sentAt,
          endedAt: now(),
          report,
        };
        await this.#activity.append(dawgId, line).catch(() => {});
        // Milestone 13: its answer is in the sender's chat, so a report of one that finished, or
        // that was stopped, is read from the start. Review: one that failed, stopped at a limit
        // or needs the person waits to be read, as any run's.
        const read =
          (report.outcome === "finished" || report.outcome === "stopped") &&
          (await this.#reads.mark(dawgId, [runId]).then(
            () => true,
            () => false,
          ));
        this.#tell(dawgId, { ...runOfLine(dawgId, { v: 1, ...line }), read });
        this.#host.roster.workChanged();
        await this.#prune(dawgId);
      },
    };
  }

  /**
   * Milestone 12, with group chats: a member's turn is measured against its dawg's minutes and
   * tokens in a turn, as a handoff's run is, and its turn interrupted at either. It is the person's
   * own turn in the group chat, bounded by the group chat's own limits, so it is no run: it starts
   * at any time of day, is in no day's count, and leaves no report.
   */
  async meterTurn(
    dawgId: string,
    session: SessionRuntime,
    onLimit: () => void,
  ): Promise<{ readonly passed: string | null; stop(): void }> {
    const { record } = await this.#host.store.get(dawgId);
    const { settings, problem } = await this.#host.store.settings();
    const budgets = budgetsOf(record, problem === null ? settings : {}, this.#host.askWaitMs);
    let passed: string | null = null;
    const meter = new RunMeter(session, {
      now: () => this.#host.now(),
      limits: {
        workMs: budgets.minutesPerRun * 60_000,
        tokens: budgets.tokensPerRun,
        dayLeftMs: Number.POSITIVE_INFINITY,
      },
      onLimit: (limit) => {
        passed ??= RUNS.limitWhy(limit, budgets, 0);
        onLimit();
      },
      ...(this.#tickMs === undefined ? {} : { tickMs: this.#tickMs }),
    });
    return {
      get passed() {
        return passed;
      },
      stop: () => meter.stop(),
    };
  }

  /**
   * Milestone 19: runs one message of a dawg's inbox here, whether or not this runner has started,
   * for a terminal that waits for its report with no dawg-code to run it (`dawg dawgs send --wait`).
   * Nothing else in any inbox is looked at, and no job fires. The inbox's lock is its claim, as ever,
   * so no other process runs it too. It starts under the same limits as any run. Nobody can answer
   * what it asks, here or elsewhere, so each ask is refused at once and its report says which.
   * `started` is called once the inbox is this process's and the message is being run. It takes no
   * host lock (milestone 16): the run is the work of a person who waits for it, on battery too, and
   * the app may open and host meanwhile.
   */
  async runOne(dawgId: string, runId: string, started: () => void = () => {}): Promise<RanHere> {
    if (this.leaving || this.#held.has(dawgId)) return { kind: "elsewhere" };
    // Review: no home is walked for an inbox another process is at work on.
    if ((await this.#inbox.holder(dawgId)) !== null) return { kind: "elsewhere" };
    const { record } = await this.#host.store.get(dawgId);
    const { settings, problem } = await this.#host.store.settings();
    if (problem !== null) return { kind: "waits", why: problem };
    if (record.paused) return { kind: "waits", why: RUNS.isPaused(record.name) };
    if (settings.pauseAll === true) return { kind: "waits", why: RUNS.allPaused };
    const budgets = budgetsOf(record, settings, this.#host.askWaitMs);
    const today = await this.#activity.since(dawgId, startOfDay(this.#host.now()));
    const over = this.#refused(budgets, today);
    if (over !== null) return { kind: "waits", why: RUNS.atDayLimit(over, budgets) };
    const home = `${this.#host.store.folder(dawgId)}/${HOME_DIR}`;
    const measured = await this.#measure(home, this.#homeWalk);
    if (this.#full(measured, budgets)) {
      const why = measured.complete
        ? RUNS.noRoom(measured.bytes, budgets.homeBytes)
        : RUNS.tooBig(this.#homeWalk.entries);
      return { kind: "waits", why };
    }
    const hold = await this.#inbox.hold(dawgId);
    if (hold === null) return { kind: "elsewhere" };
    const message = (await this.#inbox.waiting(dawgId)).find(({ id }) => id === runId);
    if (message === undefined || this.leaving || this.#held.has(dawgId)) {
      await hold.release();
      return { kind: "elsewhere" };
    }
    const running = this.#begin(dawgId, hold, message, measured, true);
    const held = this.#held.get(dawgId);
    started();
    // "Pause all" stops it where it is, as a runner that has started does at each look.
    const looking = setInterval(() => {
      void this.#host.store.settings().then(
        (now) => {
          if (now.settings.pauseAll === true && held !== undefined) this.#stopForPauseAll(held);
        },
        () => {},
      );
    }, this.#lookMs);
    await running.finally(() => clearInterval(looking));
    const lines = await this.#activity.back(dawgId, { limit: DAWG_RUN_LIMITS.listed });
    const line = lines.find((kept) => kept.runId === runId);
    if (line !== undefined) return { kind: "ended", run: runOfLine(dawgId, line) };
    // Paused while it was being let start: nothing ran, and its message waits.
    return { kind: "waits", why: RUNS.didNotStart };
  }

  /** A run's session held here, by its id: its asks are answered through it. */
  session(sessionId: string): SessionRuntime | undefined {
    for (const held of this.#held.values()) {
      if (held.session?.id === sessionId && !held.session.closed) return held.session;
    }
    return undefined;
  }

  /**
   * Milestone 16 (review): stops every run here and starts no other, for a process about to take
   * the model away: resolves once their reports are written. What waits in an inbox stays there.
   * The host lock is kept until `close`.
   */
  async stopRuns(): Promise<void> {
    this.#leaving = true;
    // Milestone 18: nothing is watched any more either, and every watch command stops.
    const stopped = Promise.all([this.#letGo("closing"), this.#triggers.close()]);
    // A look under way may have begun one more.
    await this.#looking?.catch(() => {});
    await Promise.all([stopped, this.#letGo("closing"), this.#triggers.close()]);
  }

  /**
   * Lets go of every run held here: one waiting on the person as it is, for the next host to bring
   * back; one at work ends, stopped. Second look: one whose turn has ended goes on to its report,
   * and one being brought back is let go once it is known to wait (`#run`). Resolves once each has
   * ended.
   */
  async #letGo(why: "closing" | "lost"): Promise<void> {
    const held = [...this.#held.values()];
    for (const run of held) {
      if (run.parked || run.over) continue;
      if (run.session !== null && run.info.status === "waiting") {
        run.parked = true;
        void run.session.close().catch(() => {});
      } else {
        run.stopping ??= why;
        run.session?.interrupt();
      }
    }
    await Promise.all(held.map((run) => run.done.catch(() => {})));
  }

  /** Stops looking. A run waiting on the person is let go as it is; one at work ends, stopped. */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    // Milestone 18: nothing is watched any more, and every watch command stops: beside the runs, as
    // the app gives its engine little time, and at once, whatever a look under way waits for.
    const unwatched = this.#triggers.close();
    await this.#looking?.catch(() => {});
    await Promise.all([unwatched, this.#letGo("closing"), this.#triggers.close()]);
    // Milestone 16: another process may host from now on.
    await this.#hostLock.release();
  }

  // Looking ---------------------------------------------------------------------------------------

  /** One look at every inbox: starts what may start. Looks never overlap. */
  look(): Promise<void> {
    if (!this.#started || this.#closed || this.#leaving) return Promise.resolve();
    if (this.#looking !== null) {
      this.#again = true;
      return this.#looking;
    }
    this.#looking = this.#look()
      .catch(() => {})
      .finally(() => {
        this.#looking = null;
        if (this.#again) {
          this.#again = false;
          void this.look();
        } else this.#later();
      });
    return this.#looking;
  }

  #later(): void {
    if (this.#closed || this.#timer !== null) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.look();
    }, this.#lookMs);
    this.#timer.unref?.();
  }

  async #look(): Promise<void> {
    const { store, chats } = this.#host;
    // Milestone 15: what is due fires first, so its message is looked at in this same look.
    // Milestone 16: only by the one host, so two copies of dawg-code never run a job twice.
    if (await this.#hosts()) {
      await this.#jobs.tick();
      // Milestone 18: and what happened that a trigger waits for.
      await this.#triggers.tick().catch(() => {});
    }
    const { settings, problem } = await store.settings();
    const paused = (record: { paused: boolean } | null) =>
      record === null || record.paused || settings.pauseAll === true || problem !== null;
    // Review: a run held here learns at each look whether its dawg is paused meanwhile.
    for (const held of this.#held.values()) {
      const record = await store.get(held.dawgId).then(
        ({ record: r }) => r,
        () => null,
      );
      held.paused = paused(record);
      // Milestone 13 (the approved design): turning "Pause all" on stops a run at work where it
      // is. One that waits on the person keeps its ask open; an answer carries it on, as theirs.
      // Review: it counts as seen only once the run stopped or was left waiting, so a run whose
      // session is still opening is looked at again (and `#run` checks once more before its turn).
      const all = settings.pauseAll === true;
      if (!all) held.pausedAll = false;
      else if (!held.pausedAll && this.#stopForPauseAll(held)) held.pausedAll = true;
    }
    // Milestone 16: nothing more starts here unless this process is the one host.
    if (!(await this.#hosts())) return;
    const candidates: { dawgId: string; first: InboxMessage }[] = [];
    for (const dawgId of await store.ids().catch(() => [] as string[])) {
      if (this.#held.has(dawgId) || this.#stopping.has(dawgId)) continue;
      if (!(await this.#inbox.any(dawgId))) {
        this.#blocked.delete(dawgId);
        // Milestone 16: a job that is due waits on battery, and the roster says why.
        const due =
          this.#onBattery &&
          (this.#jobs.next(dawgId) ?? Number.POSITIVE_INFINITY) <= this.#host.now() &&
          !paused(
            await store.get(dawgId).then(
              ({ record: r }) => r,
              () => null,
            ),
          );
        chats.queued(dawgId, due ? { state: "resting", stateDetail: HOSTING.jobOnBattery } : null);
        continue;
      }
      const [first] = await this.#inbox.waiting(dawgId);
      if (first !== undefined) candidates.push({ dawgId, first });
    }
    candidates.sort((a, b) => a.first.sentAt - b.first.sentAt);
    for (const { dawgId, first } of candidates) {
      if (this.#closed || this.#leaving) return;
      let measured: HomeMeasure | null = null;
      // Review: settings that cannot be read hold every run back, and say why.
      if (problem !== null) {
        const file = path.join(store.dir, SETTINGS_FILE);
        chats.queued(dawgId, {
          state: "needs-you",
          stateDetail: RUNS.settingsProblem(visibleLine(file, 4096), problem),
        });
        continue;
      }
      // One that started already, here before a restart or in a process that died, is brought back
      // paused or not, so that its ask stays open; while paused it does no more (`#follow`).
      const carried = (await this.#inbox.started(dawgId, first.id)) !== null;
      if (!carried) {
        const record = await store.get(dawgId).then(
          ({ record: r }) => r,
          () => null,
        );
        if (record === null || record.paused) {
          chats.queued(dawgId, null);
          continue;
        }
        if (settings.pauseAll === true) {
          chats.queued(dawgId, { state: "paused", stateDetail: RUNS.allPaused });
          continue;
        }
        // Milestone 16: on battery, a hold of its own: its messages wait until the Mac is plugged in.
        if (this.#onBattery) {
          chats.queued(dawgId, { state: "resting", stateDetail: HOSTING.onBattery });
          continue;
        }
        // At a limit: its messages wait, and the roster says why, until the next look at it.
        if ((this.#blocked.get(dawgId) ?? 0) > Date.now()) continue;
        // Last check: no walk of its home starts while there is no room for its run anyway.
        if (this.#busy() >= this.#slots) {
          chats.queued(dawgId, { state: "waiting-for-model", stateDetail: CHAT.inLine });
          continue;
        }
        // Second look: the day's budgets and the home's size come first, the home measured on its
        // own, holding no room on the model and never twice at once.
        measured = await this.#admitted(dawgId, record, settings);
        if (measured === null) continue;
      }
      // Review: a run brought back takes its room too, until it waits on the person.
      if (this.#busy() >= this.#slots) {
        chats.queued(dawgId, { state: "waiting-for-model", stateDetail: CHAT.inLine });
        continue;
      }
      const hold = await this.#inbox.hold(dawgId).catch(() => null);
      if (hold === null) {
        // Review: an inbox another live process holds is said to be, with its lock to remove
        // when no such process runs.
        const holder = await this.#inbox.holder(dawgId);
        if (holder !== null) {
          const detail = RUNS.heldElsewhere(holder.pid, visibleLine(holder.host), holder.lock);
          chats.queued(dawgId, { state: "resting", stateDetail: detail });
        }
        continue;
      }
      // Under the hold: the first message as it is now. Another process may have run it.
      const [message] = await this.#inbox.waiting(dawgId);
      if (message === undefined || this.#held.has(dawgId) || this.#closed || this.#leaving) {
        await hold.release();
        continue;
      }
      void this.#begin(dawgId, hold, message, measured);
    }
  }

  /**
   * Milestone 16: whether this process is the host now. One that is not, or no longer is, takes the
   * lock over when it is free (`follow`), and looks again then. Review: one whose lock went takes it
   * again at once when nobody else has it, and goes on; when another process has, what it runs
   * stops here.
   */
  async #hosts(): Promise<boolean> {
    await this.#hosting;
    if (
      (await this.#hostLock.stillHeld()) ||
      (this.#hosted === true && (await this.#hostLock.take()).taken)
    ) {
      this.#hosted = true;
      return true;
    }
    this.#hosted = false;
    this.#hostLock.follow(() => void this.look());
    void this.#letGo("lost");
    // Milestone 18: its watch commands stop too; the one that hosts starts them.
    this.#triggers.rest();
    return false;
  }

  /**
   * Second look: whether a new run of this dawg may start: its day's budgets, then its home, walked
   * once on its own (`#walks`), with no room on the model held meanwhile. The home as measured when
   * it may; null while the walk goes on, or when a limit holds its messages back, which the roster
   * says and which is looked at again later: a walk that could not measure the whole home, after
   * minutes that grow each time.
   */
  async #admitted(
    dawgId: string,
    record: DawgRecord,
    settings: DawgSettings,
  ): Promise<HomeMeasure | null> {
    const budgets = budgetsOf(record, settings, this.#host.askWaitMs);
    const today = await this.#activity.since(dawgId, startOfDay(this.#host.now()));
    const day = this.#refused(budgets, today);
    if (day !== null) {
      this.#hold(dawgId, this.#recheckMs, {
        state: "resting",
        stateDetail: RUNS.atDayLimit(day, budgets),
      });
      return null;
    }
    // Last check: a walk's result is kept until a run starts, and walked again only once stale.
    let walk = this.#walks.get(dawgId);
    if (walk?.done != null && Date.now() - walk.at > this.#walkFreshMs) {
      this.#walks.delete(dawgId);
      walk = undefined;
    }
    if (walk === undefined) {
      const started: { done: HomeMeasure | null; at: number } = { done: null, at: 0 };
      this.#walks.set(dawgId, started);
      void this.#measure(`${this.#host.store.folder(dawgId)}/${HOME_DIR}`, this.#homeWalk)
        .then((measured) => {
          started.done = measured;
          started.at = Date.now();
        })
        .catch(() => {
          this.#walks.delete(dawgId);
        })
        .finally(() => void this.look());
      return null;
    }
    if (walk.done === null) return null;
    const measured = walk.done;
    if (!measured.complete) {
      // Walked again when its wait is over, whatever the age of this one.
      this.#walks.delete(dawgId);
      // A home too big to measure is looked at again after minutes that grow each time.
      const last = this.#walkWaits.get(dawgId);
      const wait = last === undefined ? this.#walkWaitMs : Math.min(last * 2, WALK_WAIT_MAX_MS);
      this.#walkWaits.set(dawgId, wait);
      this.#hold(dawgId, wait, {
        state: "needs-you",
        stateDetail: RUNS.tooBig(this.#homeWalk.entries),
      });
      return null;
    }
    this.#walkWaits.delete(dawgId);
    if (measured.bytes > budgets.homeBytes) {
      this.#hold(dawgId, this.#recheckMs, {
        state: "needs-you",
        stateDetail: RUNS.noRoom(measured.bytes, budgets.homeBytes),
      });
      return null;
    }
    this.#blocked.delete(dawgId);
    return measured;
  }

  /**
   * Milestone 13: "Pause all" was turned on while the run worked: it stops where it is. Whether
   * that is settled for this run: stopped, stopping already, or left waiting on the person. False
   * for one whose session is not at work yet, to be looked at again.
   */
  #stopForPauseAll(held: Held): boolean {
    if (held.stopping !== null || held.over || held.info.status === "waiting") return true;
    if (held.session === null || held.info.status !== "working") return false;
    held.stopping = "pausedAll";
    held.session.interrupt();
    return true;
  }

  /** Review: whether its dawg is paused, or "Pause all" on, now; settings unread count as paused. */
  async #pausedNow(dawgId: string): Promise<boolean> {
    const { store } = this.#host;
    const record = await store.get(dawgId).then(
      ({ record: r }) => r,
      () => null,
    );
    const { settings, problem } = await store.settings();
    return record === null || record.paused || settings.pauseAll === true || problem !== null;
  }

  /** A dawg's messages wait at a limit until `ms` from now, and the roster says why meanwhile. */
  #hold(dawgId: string, ms: number, shown: { state: Dawg["state"]; stateDetail: string }): void {
    this.#blocked.set(dawgId, Date.now() + ms);
    this.#blockedWhy.set(dawgId, shown.stateDetail);
    this.#host.chats.queued(dawgId, shown);
  }

  /**
   * Runs at work here: started, and not waiting on the person. Review: one that waits while work
   * it started goes on beside its turn (a subagent, a background command) still holds its room.
   */
  #busy(): number {
    let busy = 0;
    for (const held of this.#held.values()) {
      if (held.info.status !== "waiting" || held.session?.workingBeside === true) busy += 1;
    }
    return busy;
  }

  #begin(
    dawgId: string,
    hold: InboxHold,
    message: InboxMessage,
    measured: HomeMeasure | null,
    nobody = false,
  ): Promise<void> {
    const held: Held = {
      dawgId,
      hold,
      message,
      info: queuedRun(dawgId, message),
      session: null,
      meter: null,
      stopping: null,
      paused: false,
      pausedAll: false,
      limit: null,
      nobody,
      parked: false,
      over: false,
      live: null,
      chain: null,
      notRun: [],
      measured,
      done: Promise.resolve(),
    };
    this.#held.set(dawgId, held);
    this.#host.chats.queued(dawgId, null);
    // Its home changes from now on: the next run's is walked afresh.
    this.#walks.delete(dawgId);
    held.done = this.#run(held)
      .catch(() => {})
      .finally(async () => {
        held.meter?.stop();
        if (this.#held.get(dawgId) === held) this.#held.delete(dawgId);
        await hold.release().catch(() => {});
        void this.look();
      });
    return held.done;
  }

  // A run ------------------------------------------------------------------------------------------

  async #run(held: Held): Promise<void> {
    const { dawgId, message } = held;
    const { store, chats } = this.#host;
    const now = () => this.#host.now();
    const started = await this.#inbox.started(dawgId, message.id);
    const { record } = await store.get(dawgId);
    const { settings } = await store.settings();
    held.paused = record.paused || settings.pauseAll === true;
    held.pausedAll = settings.pauseAll === true;
    // Milestone 13: paused while it was being let start: nothing starts, and its message waits.
    if (started === null && held.paused) return;
    const budgets = budgetsOf(record, settings, this.#host.askWaitMs);
    const askWaitMs = waitLimit(held.nobody ? NO_WAIT_MS : budgets.askWaitMs);
    const today = await this.#activity.since(dawgId, startOfDay(now()));
    const home = `${store.folder(dawgId)}/${HOME_DIR}`;
    // Measured as it was admitted (`#admitted`); none for one brought back.
    const before = held.measured;
    // From the moment its report is being written, the run is over: nothing stops it again.
    const end = (ended: Ended) => {
      held.info = { ...held.info, status: "ended" };
      // Milestone 13: stopped by the person's own act, its report is read from the start.
      const theirs = held.stopping === "person" || held.stopping === "pausedAll";
      return this.#report(dawgId, message, ended, theirs);
    };

    // Milestone 14: a teammate's handoff that did not wait runs in the chain it was handed over in.
    const handoff = message.handoff ?? null;
    const liveChain = handoff === null ? null : chats.takeChain(message.id);
    held.live = liveChain;
    // Second look: as its record has it now, where the chain has one; else as the message carried.
    const keptChain = handoff?.chain === undefined ? null : await chats.chains.read(handoff.chain);
    const from = message.run.from;
    // Milestone 15: a job's run is told it is that job, and works in its mode or a stricter one.
    // Milestone 18: so is a trigger's, with what happened before its prompt.
    const { cause } = message.run;
    const job = cause === "job" || cause === "trigger" ? (message.run.job ?? null) : null;
    const happened = cause === "trigger" ? (message.happened ?? null) : null;
    const unattended: UnattendedRun = {
      run: message.run,
      note:
        handoff !== null && from !== null
          ? NO_WAIT.fromTeammate({ name: from.name, handle: from.handle ?? from.name })
          : job === null
            ? RUNS.fromElsewhere
            : cause === "job"
              ? JOBS.fromJob(job.name, job.schedule)
              : happened === null
                ? TRIGGERS.fromEventByHand(job.name, job.schedule)
                : TRIGGERS.fromEvent(job.name, job.schedule),
      ...(message.mode === undefined ? {} : { mode: message.mode }),
      label: { id: record.id, name: record.name, handle: record.handle },
      asked: askedText(message.message),
      waitMs: askWaitMs,
      hops:
        handoff?.hops ??
        Math.min(
          record.budgets.hopsPerChain ?? settings.hopsPerChain ?? DAWG_CHAIN_LIMITS.hops,
          DAWG_CHAIN_LIMITS.maxHops,
        ),
      most: handoff?.most ?? record.budgets.handoffsPerChain ?? DAWG_CHAIN_LIMITS.handoffs,
      ...(handoff === null
        ? {}
        : {
            chain: {
              depth: handoff.depth,
              dawgs: [...new Set([...handoff.dawgs, ...(keptChain?.dawgs ?? [])])],
              handoffs: Math.max(handoff.handoffs, keptChain?.handoffs ?? 0),
              ...(handoff.chain === undefined ? {} : { id: handoff.chain }),
            },
          }),
      // Milestone 14: made in this engine, the chain itself is shared with the sender.
      ...(liveChain === null ? {} : { live: liveChain }),
      // Review: a wait that runs out while its dawg is paused ends the run there.
      stopWhenPaused: () => {
        if (!held.paused) return false;
        held.stopping ??= "paused";
        return true;
      },
    };
    // Milestone 14: one that has not started needs the person's leave as it is now.
    if (started === null) {
      const refused = await this.#stillAllowed(record, message);
      if (refused !== null) {
        await end({
          sessionId: null,
          startedAt: null,
          endedAt: now(),
          report: emptyReport("stopped", null, refused),
        });
        return;
      }
    }
    let session: SessionRuntime;
    const startedAt = started?.startedAt ?? now();
    const title =
      handoff !== null && from !== null
        ? HANDOFFS.runTitle(from.name, unattended.asked)
        : job !== null
          ? JOBS.runTitle(job.name)
          : RUNS.runTitle(unattended.asked);
    try {
      session =
        started === null
          ? await this.#openNew(dawgId, unattended, title, handoff?.sessionId)
          : await chats.reopenUnattended(dawgId, started.sessionId, unattended);
    } catch (error) {
      // Second look (milestone 16): on the way out, or no longer the host: it waits for the next.
      if (this.#lettingGo(held)) return;
      await end({
        sessionId: started?.sessionId ?? null,
        startedAt,
        endedAt: now(),
        report: emptyReport("failed", null, RUNS.couldNotStart(plainWhy(error))),
      });
      return;
    }
    held.session = session;
    this.#triggers.follow(dawgId, session);
    // Milestone 13 (review): paused while its session opened, before its turn: nothing starts.
    // The session goes, and its message stays in the inbox for when the person resumes.
    // Review (milestone 16): nor when dawg-code is on its way out, or no longer the host.
    if (
      started === null &&
      (this.#lettingGo(held) || (held.stopping === null && (await this.#pausedNow(dawgId))))
    ) {
      held.session = null;
      await session.close().catch(() => {});
      await chats.dropRun(dawgId, session.id).catch(() => {});
      return;
    }
    held.chain = session.runChain;
    if (started === null) {
      await this.#inbox.markStarted(dawgId, message.id, {
        sessionId: session.id,
        startedAt,
        workMs: 0,
      });
      if (this.#lettingGo(held)) {
        await this.#inbox.notStarted(dawgId, message.id);
        held.session = null;
        await session.close().catch(() => {});
        await chats.dropRun(dawgId, session.id).catch(() => {});
        return;
      }
    } else if (this.#lettingGo(held) && session.status === "waiting") {
      // Second look (milestone 16): let go while it was being brought back, and it waits on the
      // person: it waits on, as it was, for the next host.
      held.parked = true;
      await session.close().catch(() => {});
      return;
    } else {
      // Milestone 19 (second look): carried on, so it is this process that is at it now. That only
      // tells the others: the run goes on where it cannot be written.
      const { workMs } = started;
      await this.#inbox
        .markStarted(dawgId, message.id, { sessionId: session.id, startedAt, workMs })
        .catch(() => {});
    }
    const meter = new RunMeter(session, {
      now,
      limits: {
        workMs: budgets.minutesPerRun * 60_000,
        tokens: budgets.tokensPerRun,
        dayLeftMs: budgets.minutesPerDay * 60_000 - today.workMs,
      },
      workMs: started?.workMs ?? 0,
      onLimit: (limit) => {
        held.limit ??= limit;
        session.interrupt();
      },
      ...(this.#tickMs === undefined ? {} : { tickMs: this.#tickMs }),
    });
    held.meter = meter;
    // Review: its minutes are kept as it goes, so a crash loses none of them from the budgets:
    // one write at a time, and none while they have not grown.
    let kept = started?.workMs ?? 0;
    let keeping: Promise<void> | null = null;
    const keep = (): Promise<void> => {
      const workMs = Math.round(meter.workMs);
      if (keeping !== null || workMs === kept) return keeping ?? Promise.resolve();
      keeping = this.#inbox
        .markStarted(dawgId, message.id, { sessionId: session.id, startedAt, workMs })
        .then(() => {
          kept = workMs;
        })
        .catch(() => {})
        .finally(() => {
          keeping = null;
        });
      return keeping;
    };
    const keeper = setInterval(() => void keep(), this.#keepMs);
    keeper.unref?.();
    const stopFollowing = this.#follow(held, session, startedAt, keep);
    let outcome: TurnOutcome | null = null;
    let failed: string | null = null;
    try {
      // Stopped, or the engine closing, while its session opened: its turn never starts.
      if (held.stopping !== null) outcome = null;
      else if (started === null) {
        const prompt = { type: "text" as const, text: message.message };
        const { turnId } = await session.prompt(
          // Milestone 18: what happened is a part of its own, attached: nobody's words.
          happened === null
            ? { content: [prompt] }
            : {
                content: [{ type: "text", text: happenedText(happened) }, prompt],
                attachedParts: [0],
              },
          { dawgRun: { run: message.run, note: unattended.note } },
        );
        outcome = await this.#idle(held, session);
        if (outcome?.turnId !== turnId) outcome = null;
      } else {
        // Brought back: a turn that waited carries on when it is answered or its wait is over.
        outcome = await this.#idle(held, session);
      }
    } catch (error) {
      failed = plainWhy(error);
    } finally {
      clearInterval(keeper);
      stopFollowing();
      meter.stop();
    }
    // Second look (milestone 16): the report is of the turn as it ended, whatever stop comes while
    // the home is measured. One that came as the turn ended, too late to cut it short, stopped
    // nothing.
    held.over = true;
    if (outcome?.stopReason === "completed" || outcome?.stopReason === "turn_limit") {
      held.stopping = null;
    }
    if (held.parked) {
      // Let go waiting: what it worked so far is kept for whoever brings it back.
      await keep();
      await keep();
      await session.close().catch(() => {});
      return;
    }
    // Closed at once: nothing it scheduled or started in the background works on unmeasured.
    const { lines: unanswered, offers } = unansweredIn(session, askWaitMs, dawgId);
    // Review: project code its home defines that waited for approval, beside its hooks.
    for (const file of session.heldBack()) {
      if (held.notRun.length < DAWG_RUN_LIMITS.lines) held.notRun.push(RUNS.codeNotRun(file));
    }
    await session.close().catch(() => {});
    const after = await measureHome(home, this.#homeWalk);
    const remembered = await chats.memory.madeIn(dawgId, session.id).catch(() => []);
    const report = this.#reportOf(held, outcome, failed, budgets, after, unanswered);
    report.files = changedFiles(before, after);
    report.remembered = rememberedLines(remembered);
    // Milestone 13 (review): what the person may grant so the same ask goes through next time.
    if (offers.length > 0) report.offers = offers;
    await end({
      sessionId: session.id,
      startedAt,
      endedAt: now(),
      report,
    });
    await this.#prune(dawgId);
  }

  /**
   * Milestone 16 (review): whether dawg-code itself lets go of it: it closes, or is the host no
   * longer. A run whose turn has not begun did nothing yet, so its message waits for the next host
   * rather than ending as stopped. Second look: so does one brought back that waits on the person.
   */
  #lettingGo(held: Held): boolean {
    return held.stopping === "closing" || held.stopping === "lost";
  }

  /**
   * Milestone 14: whether a teammate's handoff that did not wait may start now. The person let it
   * go ahead by the sender's grant, which must still hold, or by a yes on its card, which does.
   * Why it may not, in words for its report and its sender; null when it may.
   */
  async #stillAllowed(record: DawgRecord, message: InboxMessage): Promise<string | null> {
    const { handoff, run } = message;
    if (handoff === undefined || run.from === null || handoff.consent === "card") return null;
    const sender = await this.#host.store.get(run.from.id).then(
      ({ record: r }) => r,
      () => null,
    );
    if (sender === null) return NO_WAIT.senderGone(record.name);
    if (!mayHandTo(sender, record.id)) return NO_WAIT.noGrantNow(sender.name, record.name);
    return null;
  }

  /** The day's limit a new run would pass, or null. */
  #refused(
    budgets: RunBudgets,
    today: { runs: number; workMs: number },
  ): "runsPerDay" | "minutesPerDay" | null {
    if (today.runs >= budgets.runsPerDay) return "runsPerDay";
    if (today.workMs >= budgets.minutesPerDay * 60_000) return "minutesPerDay";
    return null;
  }

  /** Waits for the run's turn to end, or for it to be let go waiting. */
  #idle(held: Held, session: SessionRuntime): Promise<TurnOutcome | null> {
    return new Promise((resolve, reject) => {
      const parked = setInterval(() => {
        if (held.parked && session.closed) {
          clearInterval(parked);
          resolve(null);
        }
      }, 50);
      parked.unref?.();
      session.waitForIdle().then(
        (outcome) => {
          clearInterval(parked);
          resolve(outcome);
        },
        (error: unknown) => {
          clearInterval(parked);
          reject(error);
        },
      );
    });
  }

  /** Follows the run's session: its status for the person, and what did not run for want of them. */
  #follow(
    held: Held,
    session: SessionRuntime,
    startedAt: number,
    keep: () => Promise<void>,
  ): () => void {
    const update = (status: DawgRunInfo["status"]) => {
      if (held.info.status === status && held.info.sessionId === session.id) return;
      held.info = { ...held.info, status, sessionId: session.id, startedAt };
      this.#tell(held.dawgId, held.info);
      void keep();
      // A run that waits on the person holds no room: another may start.
      void this.look();
    };
    update(session.status === "waiting" ? "waiting" : "working");
    return session.subscribe((event) => {
      if (event.event === "session.status") {
        if (session.status === "waiting") update("waiting");
        else if (session.status === "working") update("working");
      } else if (event.event === "hook.skipped") {
        const { sources } = event.payload as unknown as { sources: { path: string }[] };
        const files = sources.map((source) => source.path).join(", ");
        if (held.notRun.length < DAWG_RUN_LIMITS.lines) held.notRun.push(RUNS.hooksNotRun(files));
      }
    });
  }

  /** Review: whether a home is over its limit, or holds more than a walk measures. */
  #full(measured: HomeMeasure, budgets: RunBudgets): boolean {
    return !measured.complete || measured.bytes > budgets.homeBytes;
  }

  /** A limit in words; the home's says when it was too big to measure. */
  #why(limit: DawgRunLimit, budgets: RunBudgets, home: HomeMeasure): string {
    if (limit === "homeBytes" && !home.complete) return RUNS.unmeasured(this.#homeWalk.entries);
    return RUNS.limitWhy(limit, budgets, home.bytes);
  }

  #reportOf(
    held: Held,
    outcome: TurnOutcome | null,
    failed: string | null,
    budgets: RunBudgets,
    after: HomeMeasure,
    unanswered: string[],
  ): DawgRunReport {
    const answer = outcome?.finalText?.trim() ?? "";
    const base = {
      ...emptyReport("finished", null, null),
      // Written out: what hides or reorders text in a model's words never reaches the person so.
      answer: answer === "" ? null : cut(visibleText(answer), DAWG_RUN_LIMITS.answerCharacters),
      workMs: Math.round(held.meter?.workMs ?? 0),
      tokens: held.meter?.tokens ?? 0,
      homeBytes: after.bytes,
      unanswered,
      notRun: held.notRun,
    };
    const ended = (o: DawgRunOutcome, limit: DawgRunLimit | null, why: string | null) => ({
      ...base,
      outcome: o,
      limit,
      why,
    });
    if (held.limit !== null) {
      return ended("limit", held.limit, this.#why(held.limit, budgets, after));
    }
    if (held.stopping === "person") return ended("stopped", null, RUNS.stoppedByPerson);
    if (held.stopping === "closing") return ended("stopped", null, RUNS.stoppedByClosing);
    if (held.stopping === "lost") return ended("stopped", null, RUNS.stoppedLost);
    if (held.stopping === "paused") return ended("stopped", null, RUNS.stoppedPaused);
    if (held.stopping === "pausedAll") return ended("stopped", null, RUNS.stoppedPausedAll);
    if (failed !== null) return ended("failed", null, RUNS.couldNotStart(failed));
    // Review: each way a turn ends without a word from it, said as it is.
    if (outcome === null) return ended("stopped", null, RUNS.noOutcome);
    if (outcome.stopReason === "interrupted") return ended("stopped", null, RUNS.interrupted);
    if (outcome.stopReason === "error") {
      return ended("failed", null, outcome.error?.message ?? RUNS.noAnswer);
    }
    if (outcome.stopReason === "turn_limit") {
      return ended(
        "limit",
        "requestsPerRun",
        RUNS.limitWhy("requestsPerRun", budgets, after.bytes),
      );
    }
    // It finished; what waits on the person says it needs them.
    if (this.#full(after, budgets)) {
      return ended("needs-you", null, this.#why("homeBytes", budgets, after));
    }
    if (unanswered.length > 0 || held.notRun.length > 0) return ended("needs-you", null, null);
    return base;
  }

  /**
   * The run's line in its dawg's activity, its work log, and its message gone from the inbox.
   * Milestone 13: `read` when the person ended it themselves, so its report is read already.
   */
  async #report(dawgId: string, message: InboxMessage, ended: Ended, read = false): Promise<void> {
    const line = {
      runId: message.id,
      sessionId: ended.sessionId,
      run: message.run,
      asked: askedText(message.message),
      sentAt: message.sentAt,
      startedAt: ended.startedAt,
      endedAt: ended.endedAt,
      report: ended.report,
    };
    // Written once: a line already there (a process that died after writing it) is not written
    // again, nor is the work log's entry before it.
    const there = await this.#activity.back(dawgId, {
      more: (kept) => kept.endedAt >= message.sentAt,
    });
    // Second look: the run goes from its chain's record, which goes with its last run.
    const chain = await this.#release(message);
    if (!there.some((kept) => kept.runId === message.id)) {
      // Milestone 14: a teammate's handoff that did not wait is work for that teammate.
      const from = message.run.from;
      await this.#host.chats.ran({
        dawgId,
        from: from === null ? null : { id: from.id, name: from.name, handle: from.handle },
        asked: message.message,
        outcome: ended.report.outcome,
        why: ended.report.why,
        time: ended.endedAt,
        // Milestone 15: a job's run is logged by the job's name.
        ...(message.run.job === undefined ? {} : { job: { name: message.run.job.name } }),
      });
      await this.#activity.append(dawgId, line).catch(() => {});
      await this.#wake(dawgId, message, line.asked, ended.report, chain);
    }
    await this.#inbox.done(dawgId, message);
    const marked =
      read &&
      (await this.#reads.mark(dawgId, [message.id]).then(
        () => true,
        () => false,
      ));
    this.#tell(dawgId, { ...runOfLine(dawgId, { v: 1, ...line }), read: marked });
    // Milestone 13: the roster says a report waits to be read, or no longer.
    this.#host.roster.workChanged();
  }

  /**
   * Milestone 14: the sender of a teammate's handoff that did not wait hears how it ended: now,
   * where its session is open here, else at its next turn here (./wakes.ts). Never throws.
   */
  async #wake(
    dawgId: string,
    message: InboxMessage,
    asked: string,
    report: DawgRunReport,
    /** Second look: what its chain's record held when the run ended. */
    kept: ChainState | null,
  ): Promise<void> {
    const from = message.run.from;
    const handoff = message.handoff;
    if (handoff === undefined || from === null) return;
    // Review: the turn it wakes goes on in the chain the work was handed over in.
    const held = [...this.#held.values()].find((h) => h.message.id === message.id);
    const live = held?.live ?? this.#host.chats.takeChain(message.id);
    const ran = held?.chain ?? live;
    // Second look: with all the chain did, here or elsewhere, while the run worked.
    if (live !== null) absorb(live, kept);
    const chain: CarriedChain = merged(
      ran === null
        ? {
            live: null,
            hops: handoff.hops,
            most: handoff.most,
            handoffs: handoff.handoffs,
            dawgs: handoff.dawgs,
            ...(handoff.chain === undefined ? {} : { id: handoff.chain }),
          }
        : carriedOf(ran, live),
      kept,
    );
    const teammate = await this.#host.store.get(dawgId).then(
      ({ record }) => ({ id: record.id, name: record.name, handle: record.handle }),
      () => null,
    );
    if (teammate === null) return;
    await this.#host.chats.wakes
      .deliver({ sessionId: from.sessionId, senderId: from.id, teammate, asked, report, chain })
      .catch(() => {});
  }

  /**
   * Milestone 14 (second look): a message of a chain with a record has ended, run or not: its run
   * goes from the record. What the record held, or null. Never throws.
   */
  async #release(message: InboxMessage): Promise<ChainState | null> {
    const chainId = message.handoff?.chain;
    const sessionId = message.handoff?.sessionId;
    if (chainId === undefined || sessionId === undefined) return null;
    return releaseRun(this.#host.chats.chains, chainId, sessionId).catch(() => null);
  }

  /**
   * Milestone 15: a run of a job that never reached the inbox (it could not be left there, or a
   * one-off was missed for too long): one line in the activity, failed, saying why. Never throws.
   */
  async #notRun(
    dawgId: string,
    line: { runId: string; run: DawgRun; asked: string; why: string },
  ): Promise<void> {
    const now = this.#host.now();
    const kept = {
      runId: line.runId,
      sessionId: null,
      run: line.run,
      asked: askedText(line.asked),
      sentAt: now,
      startedAt: null,
      endedAt: now,
      report: emptyReport("failed", null, line.why),
    };
    await this.#activity.append(dawgId, kept).catch(() => {});
    this.#tell(dawgId, { ...runOfLine(dawgId, { v: 1, ...kept }), read: false });
    this.#host.roster.workChanged();
  }

  /** Run transcripts beyond the last 200, and older than 90 days, go. Never throws. */
  async #prune(dawgId: string): Promise<void> {
    const cutoff = this.#host.now() - KEPT_RUNS.days * 24 * 60 * 60_000;
    await this.#host.chats
      .pruneRuns(
        dawgId,
        KEPT_RUNS.runs,
        cutoff,
        (sessionId) => this.session(sessionId) !== undefined,
      )
      .catch(() => {});
  }

  /**
   * The session of a run that has not started. Milestone 14 (second look): a handoff that did not
   * wait chose its id when it was left. Where a file is at that id (a crash between making the
   * session and marking the message started, or one put there), the run takes an id of its own,
   * and its row follows the run. Third look: such a file is never opened: the runs folder is no
   * protected path, so what is in it is no run's until the runner made it so. It is left as it
   * is, and is no run anywhere: the activity, the day's budgets and the report know the run by its
   * own session.
   */
  async #openNew(
    dawgId: string,
    unattended: UnattendedRun,
    title: string,
    chosen: string | undefined,
  ): Promise<SessionRuntime> {
    const chats = this.#host.chats;
    if (chosen === undefined) return chats.openUnattended(dawgId, unattended, title);
    try {
      return await chats.openUnattended(dawgId, unattended, title, chosen);
    } catch (error) {
      // A file there. A lock another process holds is never taken over, nor run around.
      if (!(error instanceof SessionStoreError) || error.file === null) throw error;
    }
    return chats.openUnattended(dawgId, unattended, title);
  }

  /** Milestone 13: a run not ended is unread; one that ended says whether it was read. */
  #tell(dawgId: string, info: DawgRunInfo): void {
    this.#host.roster.runUpdated(dawgId, { ...info, read: info.read ?? false });
    for (const listener of [...(this.#followers.get(dawgId) ?? [])]) {
      try {
        listener();
      } catch {
        // One failing follower must not keep the others from hearing.
      }
    }
  }
}

export function emptyReport(
  outcome: DawgRunOutcome,
  limit: DawgRunLimit | null,
  why: string | null,
): DawgRunReport {
  return {
    outcome,
    limit,
    why,
    answer: null,
    workMs: 0,
    tokens: 0,
    files: null,
    homeBytes: null,
    remembered: [],
    unanswered: [],
    notRun: [],
  };
}

/**
 * What a run asked that nobody answered: each ask refused at the end of its wait, told from one a
 * stop cut short by how long it waited. From the run's whole log, so a wait that ran over a
 * restart counts too.
 */
function unansweredIn(
  session: SessionRuntime,
  waitMs: number,
  dawgId: string,
): { lines: string[]; offers: DawgRunOffer[] } {
  const asked = new Map<string, { time: number; line: string; offer: Offered | null }>();
  const lines: string[] = [];
  const offers: DawgRunOffer[] = [];
  // Milestone 19: with nobody to ask, it may be refused within the millisecond it was raised in.
  const least = waitedMinutes(waitMs) === null ? 0 : waitMs * 0.95;
  let after = 0;
  for (;;) {
    const page = session.eventsAfter(after, 500);
    for (const event of page.events) {
      after = event.payload.seq;
      const payload = event.payload as unknown as Record<string, unknown> & { time: number };
      if (event.event === "permission.requested" || event.event === "elicitation.requested") {
        const pending = {
          kind: event.event === "permission.requested" ? "permission" : "elicitation",
          ...payload,
        } as unknown as PendingRequest;
        asked.set(requestIdOf(pending), {
          time: payload.time,
          line: unansweredLine(pending),
          offer: offerOf(pending, dawgId),
        });
      } else if (event.event === "request.resolved" && payload.outcome === "cancelled") {
        const ask = asked.get(String(payload.requestId));
        // A little early is still its wait: timers are not exact to the millisecond.
        if (ask !== undefined && payload.time - ask.time >= least) {
          if (ask.offer !== null && lines.length < DAWG_RUN_LIMITS.lines) {
            offers.push({ line: lines.length, ...ask.offer });
          }
          lines.push(ask.line);
        }
      }
    }
    if (!page.hasMore || page.events.length === 0) break;
  }
  return { lines: lines.slice(0, DAWG_RUN_LIMITS.lines), offers };
}

type Offered = Omit<DawgRunOffer, "line">;

/**
 * Milestone 13 (review): the grant that would let an unanswered ask through from now on: the
 * first handoff to a teammate, or a site a fetch opens. Nothing else is offered: a command or a
 * folder is the person's to judge in a chat. A site is offered only when `dawg.grant` could give
 * it; it checks it again when the person does.
 */
function offerOf(pending: PendingRequest, dawgId: string): Offered | null {
  if (pending.kind !== "permission") return null;
  const { request } = pending;
  if (request.dawgGrant !== undefined) {
    const { from, to } = request.dawgGrant;
    return { dawgId: from.id, grant: { kind: "dawg", dawgId: to.id } };
  }
  if (request.toolName !== "WebFetch") return null;
  const url = (request.input as { url?: unknown }).url;
  if (typeof url !== "string") return null;
  let host: string;
  try {
    host = writtenHost(new URL(url).hostname);
  } catch {
    return null;
  }
  // Second look: only the one site fetched, never a wildcard a URL may hold ("https://*.co.uk/").
  if (host.includes("*") || hostProblem(host) !== null) return null;
  return { dawgId: request.askedBy?.id ?? dawgId, grant: { kind: "host", host } };
}

function requestIdOf(pending: PendingRequest): string {
  return pending.kind === "permission" ? pending.request.requestId : pending.requestId;
}

/** What was asked, as the report says it went unanswered. */
function unansweredLine(pending: PendingRequest): string {
  if (pending.kind !== "permission") return RUNS.formUnanswered;
  const { request } = pending;
  const asking = visibleText(CHAT.asking(request.toolName, request.input));
  return request.askedBy === undefined ? asking : `${visibleLine(request.askedBy.name)}: ${asking}`;
}

/** What a run remembered, one line each, written out as the "Remembered" line writes it. */
function rememberedLines(changes: readonly { change: { line: string } }[]): string[] {
  return changes
    .slice(0, DAWG_RUN_LIMITS.lines)
    .map(({ change }) => visibleText(change.line).slice(0, 4000));
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}
