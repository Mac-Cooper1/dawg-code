/**
 * Triggers (Phase 6, milestone 18; the spec's "Triggers"): a dawg's jobs that start on an event in
 * place of a schedule. Three kinds: something changes in a folder (./trigger-folder.ts), a watch
 * command prints a line (./trigger-command.ts), a pull request's checks change (./trigger-checks.ts).
 *
 * - **Kept** with the dawg's other jobs, in `<id>/jobs.json` (./jobs.ts, ../schedule/durable-trigger.ts),
 *   and made only by the person's yes on the card (./job-tool.ts, `make`). Nothing here is reached by
 *   a model, and nothing that happens is ever the person's word.
 * - **Watched** by the one host (./host-lock.ts): each look of its runner asks `tick`. One that is
 *   not the host, or no longer is, watches nothing (`rest`): its commands stop, and the host starts
 *   them, so two copies of dawg-code never run one twice, nor stop each other's.
 * - A trigger is **on** unless it, its dawg or every dawg is paused, the battery holds the dawgs' work
 *   back, or what it needs is gone; then its watching stops.
 *   What a dawg may watch and run is asked afresh every few seconds, and at once when its record
 *   changes (./trigger-place.ts), so a grant taken back stops it.
 * - **Fires into the inbox,** as a job does: a run with cause `trigger`, the trigger's name, its
 *   prompt, and what happened beside it (`InboxMessage.happened`), bounded, never in the prompt.
 *   Events are gathered until they settle. At most one run of a trigger waits or works at a time:
 *   what happens meanwhile is gathered for the next. So a storm makes one run after another, and the
 *   dawg's limits of a day hold them (./runner.ts).
 * - **Under the file's lock,** as a job: the run is left first, under an id made from the dawg, the
 *   trigger and how often it has fired, and the claim is written after. A crash between the two
 *   leaves one run, never two.
 * - **What happened and started no run yet** is kept in the file when the watching stops (`pending`),
 *   so a pause of the dawg, or dawg-code closing while a run works, loses none of it. Pausing the
 *   trigger itself drops it: resumed, it starts from how things are then.
 * - **What a watch command left running** is stopped when it ends and when it stops
 *   (./trigger-command.ts). When dawg-code itself ended without stopping one (it was killed), the
 *   next one stops what is left at its first look, before any command starts, by what was written
 *   down (./trigger-running.ts) and whatever the jobs files say. Until that is certain, none starts,
 *   and Jobs says so.
 * - **What the file could not be given** (the disk is full, its lock is held) stays in memory
 *   (`#owed`) until a write takes it, tried again a minute later, and a pull request's checks count
 *   as seen only then.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  DAWG_JOB_LIMITS,
  DAWG_TRIGGER_LIMITS,
  type DawgJob,
  type DawgJobAsk,
  type DawgJobTrigger,
  type DawgRun,
  type DawgRunInfo,
  type DawgTrigger,
  dawgTriggerWords,
  type PermissionMode,
  visibleLine,
} from "@dawg/protocol";
import type { WatchFolder } from "../hooks/file-watch.ts";
import { isWithin } from "../permissions/paths.ts";
import { displayPath } from "../permissions/wording.ts";
import type { NamedDeps } from "../pull-request/named.ts";
import { trafficOffInSettings } from "../pull-request/traffic.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import { sandboxMark, stopMarked } from "../sandbox/marks.ts";
import type {
  Happened,
  SeenChecks,
  StoredTriggerEvent,
  TriggerRecord,
} from "../schedule/durable-trigger.ts";
import { HOME_DIR } from "./folders.ts";
import { type DawgInbox, newRunId, queuedRun } from "./inbox.ts";
import { checkedJobName, type DawgJobs } from "./jobs.ts";
import type { DawgRecord } from "./record.ts";
import { DawgError, type DawgStore } from "./store.ts";
import { ChecksWatch } from "./trigger-checks.ts";
import { CommandWatch, type Search } from "./trigger-command.ts";
import { FolderWatch } from "./trigger-folder.ts";
import { Gate } from "./trigger-gate.ts";
import { together } from "./trigger-happened.ts";
import { realOrNull, type TriggerEngine, TriggerPlace } from "./trigger-place.ts";
import { type RunningCommand, RunningCommands } from "./trigger-running.ts";
import { JOBS, TRIGGERS } from "./words.ts";

/** How long what a dawg may watch and run serves before it is asked again. */
const PLACE_MS = 5_000;
/** How long a run that could not be left in the inbox waits before it is tried again. */
const AGAIN_MS = 60_000;
/** How long a watch that stops waits for a run of it that is being left: longer than for a lock. */
const FIRING_MS = 4_000;
/**
 * How long a watch command may take to end by itself when dawg-code closes: the app gives its engine
 * 1.5 s for everything (apps/desktop/src/engine-host/index.ts).
 */
const CLOSING_GRACE_MS = 400;
/** Folders walked at once, and pull requests looked at, across every dawg. */
const AT_ONCE = 3;
/** What happened longer ago than this starts no run any more: a job's own catch-up. */
const PENDING_MS = 7 * 24 * 60 * 60_000;

export interface TriggersHost {
  store: DawgStore;
  inbox: DawgInbox;
  jobs: DawgJobs;
  /** What of the engine the watching works with; null where there is none (a test's pieces). */
  engine: TriggerEngine | null;
  /** The person's home folder, for a folder in words, where there is no engine to say it. */
  homeDir?: string;
  /** Milestone 19: why nothing is watched here, where the runner never works (a terminal). */
  notHere?: string;
  now(): number;
  /** The runner works here: it watches while it is the host. */
  started(): boolean;
  /** Whether it is (milestone 16); null before that is known. */
  hosts(): boolean | null;
  /** Milestone 16: the Mac's battery holds back what would start by itself. */
  onBattery(): boolean;
  /** A run was left in an inbox: the runner looks at once. */
  look(): void;
  /** Why the messages in a dawg's inbox wait at one of its limits now; null when they do not. */
  held(dawgId: string): string | null;
}

export interface TriggersOptions {
  /** For tests: how a folder is watched. */
  watchFolder?: WatchFolder;
  /** For tests: how what watch commands left running is stopped (../sandbox/marks.ts). */
  search?: Search;
}

/** What `make` is given: the trigger as the card showed it, the name the person left, and where. */
export interface NewTrigger {
  name: string;
  event: StoredTriggerEvent;
  prompt: string;
  mode: PermissionMode;
  sessionId: string;
  /** The trigger it changes, as the card showed it: one changed since is left as it is. */
  replaces: DawgJobAsk["replaces"];
}

/** One trigger as it is watched here. */
interface Live {
  dawgId: string;
  id: string;
  /** What it watches for: what happened is kept with the trigger only while that is its event. */
  event: StoredTriggerEvent;
  /** What it was started with: another, and it is started again. */
  key: string;
  watch: FolderWatch | CommandWatch | ChecksWatch;
  /** No run left before is still without its claim: looked for once, and after a failed write. */
  claimed: boolean;
  /** Its run is being left: what it was given is in no one else's hands meanwhile. */
  firing: Promise<void>;
}

/** What happened, and how the checks stand, that a trigger's file could not be given yet. */
interface Owed {
  event: StoredTriggerEvent;
  happened: Happened | null;
  seen: SeenChecks | null;
  /** Not tried again before this. */
  until: number;
}

/** What a trigger is watched with now, or why it is not; `taken`: the dawg may not any more. */
type Wanted = { key: string } | { why: string; taken: boolean };

/** Why a trigger that is on is not watched, or is in trouble. */
interface Trouble {
  why: string;
  /** Nothing is tried again before this. */
  until?: number;
}

/** What an earlier host's commands may have left running: `#findLeft`. */
interface Before {
  clear: boolean;
  unsure: boolean;
  /** Not looked for again before this. */
  until: number;
  looking: Promise<void> | null;
}

const beforeAnyLook = (): Before => ({ clear: false, unsure: false, until: 0, looking: null });

const keyOf = (dawgId: string, id: string) => `${dawgId}/${id}`;

/** An event as the protocol gives it, written out in full. `home`: the dawg's. */
export function shownEvent(event: StoredTriggerEvent, home: string): DawgTrigger {
  if (event.kind !== "folder") return event;
  return {
    kind: "folder",
    path: event.own ? path.join(home, event.path) : event.path,
    own: event.own,
  };
}

/** An event in words, where a job's schedule is: "when something changes in ~/notes". */
export function eventWords(event: StoredTriggerEvent, homeDir: string): string {
  if (event.kind !== "folder") return dawgTriggerWords(event);
  const folder = event.own
    ? TRIGGERS.ownFolder(event.path)
    : visibleLine(displayPath(event.path, { homeDir: realOrNull(homeDir) ?? homeDir }), 400);
  return dawgTriggerWords({ ...event, path: folder }, folder);
}

/** A run's id, made from the dawg, the trigger and how often it has fired (./jobs.ts, `jobRunId`). */
export function triggerRunId(
  dawgId: string,
  trigger: Pick<TriggerRecord, "id" | "fireCount" | "createdAt">,
): string {
  const digest = createHash("sha256")
    .update(
      `${dawgId}\u0000${trigger.id}\u0000${trigger.createdAt}\u0000event ${trigger.fireCount}`,
    )
    .digest();
  const characters = "0123456789abcdefghijklmnopqrstuvwxyz";
  let id = "r-";
  for (let i = 0; i < 12; i += 1) id += characters[(digest[i] as number) % characters.length];
  return id;
}

export class DawgTriggers {
  readonly #host: TriggersHost;
  readonly #watchFolder: WatchFolder | undefined;
  readonly #live = new Map<string, Live>();
  /** Watches that are stopping, by trigger: the next of one waits for it. */
  readonly #closing = new Map<string, Promise<void>>();
  readonly #places = new Map<
    string,
    { record: string; at: number; place: TriggerPlace | null; problem: string | null }
  >();
  readonly #trouble = new Map<string, Trouble>();
  /**
   * Paused or deleted since the look under way began. What that look read of them is old: it once
   * started one again just after the person paused it, a watch command included, until the next.
   */
  readonly #dropped = new Set<string>();
  /** What is kept here because the file did not take it, by trigger. */
  readonly #owed = new Map<string, Owed>();
  /** What each dawg's watchers were last told of how its triggers are watched. */
  readonly #told = new Map<string, string>();
  /** The dawgs' runs at work here, whose changes to a folder are their own. */
  readonly #runs = new Map<SessionRuntime, string>();
  readonly #walks = new Gate(AT_ONCE);
  readonly #lookups = new Gate(AT_ONCE);
  readonly #searches = new Gate(AT_ONCE);
  readonly #search: Search;
  readonly #running: RunningCommands;
  /**
   * What watch commands of a host that ended without stopping them left running: looked for at the
   * first look of this one as the host, and again (`until`) while it is not certain that nothing is.
   */
  #before: Before = beforeAnyLook();
  /** This process looks as the host: something may be watched here. */
  #hosting = false;
  /** Commands stopped here that may have left something running, and when it is looked for again. */
  readonly #left = new Map<string, { command: RunningCommand; until: number }>();
  #making: Promise<unknown> = Promise.resolve();
  #settingsProblem: string | null = null;
  #closed = false;

  constructor(host: TriggersHost, options: TriggersOptions = {}) {
    this.#host = host;
    this.#watchFolder = options.watchFolder;
    const search = options.search ?? stopMarked;
    this.#search = (marks, since) => this.#searches.run(() => search(marks, since));
    this.#running = new RunningCommands(host.store.dir);
  }

  // The person's own client ---------------------------------------------------------------------

  /** Whether a job of a dawg's, by its id, is one that starts on an event. */
  async has(dawgId: string, id: string): Promise<boolean> {
    return (await this.#host.jobs.read(dawgId)).triggers.some((trigger) => trigger.id === id);
  }

  /** A dawg's triggers as the protocol gives them, each a job. */
  async list(
    dawgId: string,
    extras: {
      runs: (dawgId: string) => Promise<DawgRunInfo[]>;
      chatTitle: (dawgId: string, sessionId: string) => Promise<string | null>;
    },
  ): Promise<DawgJob[]> {
    const { triggers } = await this.#host.jobs.read(dawgId);
    if (triggers.length === 0) return [];
    const runs = await extras.runs(dawgId);
    const views: DawgJob[] = [];
    for (const trigger of triggers) {
      const { sessionId } = trigger;
      views.push({
        id: trigger.id,
        dawgId,
        name: trigger.job.name,
        cron: "",
        schedule: this.words(trigger.event),
        recurring: true,
        prompt: trigger.prompt,
        paused: trigger.job.paused,
        nextAt: 0,
        mode: trigger.mode,
        createdAt: trigger.createdAt,
        madeIn:
          sessionId === null
            ? null
            : { sessionId, title: await extras.chatTitle(dawgId, sessionId) },
        lastRun: runs.find((run) => run.runId === trigger.job.lastRunId) ?? null,
        caughtUp: null,
        trigger: await this.#state(dawgId, trigger),
      });
    }
    return views;
  }

  words(event: StoredTriggerEvent): string {
    return eventWords(event, this.#host.engine?.homeDir ?? this.#host.homeDir ?? "/");
  }

  /** A trigger as a card that would change it shows it: what is compared when the yes comes. */
  shown(dawgId: string, trigger: TriggerRecord): NonNullable<DawgJobAsk["replaces"]> {
    return {
      jobId: trigger.id,
      name: trigger.job.name,
      schedule: this.words(trigger.event),
      prompt: trigger.prompt,
      mode: trigger.mode,
      trigger: shownEvent(trigger.event, this.#home(dawgId)),
    };
  }

  #home(dawgId: string): string {
    return path.join(this.#host.store.folder(dawgId), HOME_DIR);
  }

  /** How one is watched, and why not, in dawg-code's words. */
  async #state(dawgId: string, trigger: TriggerRecord): Promise<DawgJobTrigger> {
    const key = keyOf(dawgId, trigger.id);
    const waits = (await this.#host.jobs.waiting(dawgId, trigger.id)) !== null;
    const state = {
      event: shownEvent(trigger.event, this.#home(dawgId)),
      held: waits ? this.#host.held(dawgId) : null,
      lastFiredAt: trigger.lastFiredAt,
    };
    if (trigger.job.paused) {
      return { ...state, watching: false, why: this.#leftRunning(key, trigger) };
    }
    if (!this.#host.started()) {
      return { ...state, watching: false, why: this.#host.notHere ?? TRIGGERS.notHere };
    }
    if (this.#host.hosts() === false) {
      return { ...state, watching: false, why: TRIGGERS.elsewhere };
    }
    return { ...state, ...this.#watching(key, trigger) };
  }

  /** Something of a stopped command's may still run: why, for the person. Null when nothing does. */
  #leftRunning(key: string, trigger: TriggerRecord): string | null {
    if (trigger.event.kind !== "command") return null;
    return this.#left.has(key) || this.#before.unsure ? TRIGGERS.leftRunning : null;
  }

  #watching(key: string, trigger: TriggerRecord): { watching: boolean; why: string | null } {
    const live = this.#live.get(key);
    const trouble = this.#trouble.get(key);
    if (trouble !== undefined) return { watching: live !== undefined, why: trouble.why };
    if (live === undefined) {
      return { watching: false, why: this.#settingsProblem ?? this.#leftRunning(key, trigger) };
    }
    const { watch } = live;
    if (watch instanceof FolderWatch) return { watching: true, why: null };
    if (watch instanceof CommandWatch) return { watching: watch.running, why: watch.problem() };
    return { watching: watch.reading, why: watch.problem() };
  }

  /**
   * The person said yes on the card: the trigger as it showed it, with the name they left. A new
   * one, or (`replaces`) one changed in place, keeping its id, pause and last run.
   */
  make(dawgId: string, input: NewTrigger): Promise<TriggerRecord> {
    // One at a time here, so two cards answered at once cannot both take the last place there is.
    const made = this.#making.then(() => this.#make(dawgId, input));
    this.#making = made.catch(() => {});
    return made;
  }

  async #make(dawgId: string, input: NewTrigger): Promise<TriggerRecord> {
    const { jobs } = this.#host;
    const dawgName = await jobs.dawgName(dawgId);
    if (!jobs.own(dawgId)) throw new DawgError("InvalidState", JOBS.jobsFolder(dawgName));
    const name = checkedJobName(input.name);
    const shown = input.replaces;
    const refused = await this.refusal(dawgId, input.event, shown?.jobId ?? null);
    if (refused !== null) throw new DawgError("InvalidState", refused);
    const now = this.#host.now();
    const made = await jobs.changeTriggers(dawgId, async (triggers, others) => {
      if (triggers === null) throw new DawgError("InvalidState", JOBS.jobsUnread(dawgName));
      const replaced = shown === null ? null : triggers.find((one) => one.id === shown.jobId);
      if (shown !== null && replaced === undefined) {
        throw new DawgError("InvalidState", JOBS.noSuchJobOf(dawgName, shown.jobId));
      }
      if (shown !== null && replaced != null) {
        if (!isDeepStrictEqual(shown, this.shown(dawgId, replaced))) {
          throw new DawgError("InvalidState", JOBS.changedSince(replaced.job.name));
        }
      }
      if (replaced == null && triggers.length + others.length >= DAWG_JOB_LIMITS.jobs) {
        throw new DawgError("InvalidState", JOBS.full(dawgName, DAWG_JOB_LIMITS.jobs));
      }
      const same = replaced != null && isDeepStrictEqual(replaced.event, input.event);
      const record: TriggerRecord = {
        id: replaced?.id ?? jobs.newId([...triggers, ...others]),
        event: input.event,
        prompt: input.prompt,
        createdAt: replaced?.createdAt ?? now,
        sessionId: input.sessionId,
        mode: input.mode,
        job: {
          name,
          paused: replaced?.job.paused ?? false,
          lastRunId: replaced?.job.lastRunId ?? null,
        },
        lastFiredAt: replaced?.lastFiredAt ?? null,
        fireCount: replaced?.fireCount ?? 0,
        // Of another event, nothing was seen yet.
        seen: same ? (replaced?.seen ?? null) : null,
        pending: same ? (replaced?.pending ?? null) : null,
      };
      const kept =
        replaced == null
          ? [...triggers, record]
          : triggers.map((one) => (one === replaced ? record : one));
      return { triggers: kept, result: record };
    });
    this.#host.look();
    return made;
  }

  /**
   * Why this trigger cannot be made, or resumed, as things are now: there are as many of its kind as
   * there may be (but for `except`, the one changed), its folder may not be read, its command is one
   * a rule keeps from running. For the card, and again at the yes. Null when it can.
   */
  async refusal(
    dawgId: string,
    event: StoredTriggerEvent,
    except: string | null,
  ): Promise<string | null> {
    const { jobs, store } = this.#host;
    const { record } = await store.get(dawgId);
    const own = (await jobs.read(dawgId)).triggers.filter(
      (one) => one.id !== except && one.event.kind === event.kind,
    );
    const { name } = record;
    if (event.kind === "folder" && own.length >= DAWG_TRIGGER_LIMITS.folders) {
      return TRIGGERS.tooManyFolders(name, DAWG_TRIGGER_LIMITS.folders);
    }
    if (event.kind === "pull-request" && own.length >= DAWG_TRIGGER_LIMITS.pullRequests) {
      return TRIGGERS.tooManyPullRequests(name, DAWG_TRIGGER_LIMITS.pullRequests);
    }
    if (event.kind === "command") {
      if (own.length >= DAWG_TRIGGER_LIMITS.commands) {
        return TRIGGERS.tooManyCommands(name, DAWG_TRIGGER_LIMITS.commands);
      }
      let all = own.length;
      for (const other of await store.ids()) {
        if (other === dawgId) continue;
        const known = await jobs.read(other).catch(() => null);
        all += known?.triggers.filter((one) => one.event.kind === "command").length ?? 0;
      }
      if (all >= DAWG_TRIGGER_LIMITS.commandsInAll) {
        return TRIGGERS.tooManyCommandsInAll(DAWG_TRIGGER_LIMITS.commandsInAll);
      }
    }
    const { place, problem } = await this.#placeOf(record, true);
    if (place === null) return problem;
    if (event.kind === "folder") return place.folderProblem(event)?.why ?? null;
    if (event.kind === "command") return place.commandProblem(event.command);
    return null;
  }

  /** The place a dawg's card is made in (./job-tool.ts). Throws when it cannot be set up. */
  async place(dawgId: string): Promise<TriggerPlace> {
    const { record } = await this.#host.store.get(dawgId);
    const { place, problem } = await this.#placeOf(record, true);
    if (place === null) throw new DawgError("InvalidState", problem ?? TRIGGERS.notHere);
    return place;
  }

  /** The person pauses or resumes one. A new schedule is refused: it has none. */
  async update(
    dawgId: string,
    id: string,
    change: { paused?: boolean; cron?: string },
  ): Promise<TriggerRecord> {
    const { jobs } = this.#host;
    const name = await jobs.usable(dawgId);
    const updated = await jobs.changeTriggers(dawgId, async (triggers) => {
      const found = triggers?.find((one) => one.id === id);
      if (triggers === null || found === undefined) {
        throw new DawgError("InvalidParams", JOBS.noSuchJobOf(name, id));
      }
      if (change.cron !== undefined) {
        throw new DawgError("InvalidParams", TRIGGERS.noSchedule(found.job.name), {
          data: { field: "cron" },
        });
      }
      if (change.paused === undefined || change.paused === found.job.paused) {
        return { triggers: null, result: found };
      }
      const next: TriggerRecord = {
        ...found,
        job: { ...found.job, paused: change.paused },
        // Resumed, it starts from how things are then.
        seen: null,
        pending: null,
      };
      return { triggers: triggers.map((one) => (one === found ? next : one)), result: next };
    });
    if (updated.job.paused) {
      this.#drop(keyOf(dawgId, id));
      await jobs.stopWaiting(dawgId, id);
    }
    this.#host.look();
    return updated;
  }

  /** The person deletes one: its run still in the inbox goes too. */
  async remove(dawgId: string, id: string): Promise<boolean> {
    const { jobs } = this.#host;
    await jobs.usable(dawgId);
    const removed = await jobs.changeTriggers(dawgId, async (triggers) => {
      const left = (triggers ?? []).filter((one) => one.id !== id);
      return left.length === (triggers ?? []).length
        ? { triggers: null, result: false }
        : { triggers: left, result: true };
    });
    this.#drop(keyOf(dawgId, id));
    await jobs.stopWaiting(dawgId, id);
    this.#host.look();
    return removed;
  }

  /** "Run now": a run of it in the inbox, told that nothing happened. One still waiting is given. */
  async runNow(dawgId: string, id: string): Promise<DawgRunInfo> {
    const { jobs, inbox } = this.#host;
    const name = await jobs.usable(dawgId);
    const left = await jobs.changeTriggers(dawgId, async (triggers) => {
      const stored = triggers?.find((one) => one.id === id);
      if (triggers === null || stored === undefined) {
        throw new DawgError("InvalidParams", JOBS.noSuchJobOf(name, id));
      }
      const waiting = await jobs.waiting(dawgId, id);
      if (waiting !== null) return { triggers: null, result: waiting };
      const message = await inbox.leave(dawgId, stored.prompt, this.#run(stored), {
        id: newRunId(),
        mode: stored.mode,
        happened: null,
      });
      const marked = { ...stored, job: { ...stored.job, lastRunId: message.id } };
      return { triggers: triggers.map((one) => (one === stored ? marked : one)), result: message };
    });
    this.#host.look();
    return queuedRun(dawgId, left);
  }

  #run(trigger: TriggerRecord): DawgRun {
    return {
      cause: "trigger",
      from: null,
      job: { id: trigger.id, name: trigger.job.name, schedule: this.words(trigger.event) },
    };
  }

  // Watching ------------------------------------------------------------------------------------

  /**
   * A run of a dawg's opened here, whoever started it: what it changes in a folder is its own, until
   * a moment after it closes.
   */
  follow(dawgId: string, session: SessionRuntime): void {
    // Where nothing is watched, nothing is followed.
    if (!this.#host.started() || this.#closed) return;
    this.#runs.set(session, dawgId);
    this.#ownWork(dawgId, this.#host.now());
  }

  #ownWork(dawgId: string, now: number): void {
    for (const live of this.#live.values()) {
      if (live.dawgId === dawgId && live.watch instanceof FolderWatch) live.watch.ownWork(now);
    }
  }

  /**
   * Milestone 19: a run of a dawg's in another process, a terminal's `send --wait`, changes folders
   * as one here does: its own work too, as long as that process is at the dawg's inbox.
   */
  async #ownWorkElsewhere(now: number): Promise<void> {
    const dawgs = new Set<string>();
    for (const { dawgId, watch } of this.#live.values()) {
      if (watch instanceof FolderWatch && watch.mayBeOwn) dawgs.add(dawgId);
    }
    for (const dawgId of dawgs) {
      if ((await this.#host.inbox.holder(dawgId)) !== null) this.#ownWork(dawgId, now);
    }
  }

  /**
   * Milestone 16: another process does the dawgs' work now. Whatever is watched here stops at once,
   * what happened kept with each trigger for that one; as the host again, this one begins as at a
   * launch. Does nothing while nothing is watched.
   */
  rest(): void {
    if (!this.#hosting) return;
    this.#hosting = false;
    for (const [key, live] of this.#live) this.#stop(key, live);
    this.#trouble.clear();
    // How a pull request's checks stand is the host's to say now: it finds what changed itself.
    for (const [key, owed] of this.#owed) if (owed.seen !== null) this.#owed.delete(key);
    this.#before = beforeAnyLook();
    for (const dawgId of this.#told.keys()) this.#host.jobs.triggersChanged(dawgId);
    this.#told.clear();
  }

  /**
   * One look at every dawg's triggers, as the host. The runner's looks never overlap. Never throws.
   */
  async tick(): Promise<void> {
    if (this.#closed) return;
    this.#hosting = true;
    this.#dropped.clear();
    const { store, jobs } = this.#host;
    const now = this.#host.now();
    for (const [session, dawgId] of this.#runs) {
      const waits = session.status === "waiting" && !session.workingBeside;
      if (!waits) this.#ownWork(dawgId, now);
      if (session.closed) this.#runs.delete(session);
    }
    await this.#ownWorkElsewhere(now);
    const { settings, problem } = await store.settings();
    this.#settingsProblem = problem === null ? null : TRIGGERS.settingsProblem(problem);
    const on = new Set<string>();
    const seen = new Map<string, readonly TriggerRecord[]>();
    for (const dawgId of await store.ids().catch(() => [] as string[])) {
      const known = await jobs.read(dawgId).catch(() => null);
      if (known === null || known.problem !== null || known.triggers.length === 0) continue;
      seen.set(dawgId, known.triggers);
      // On battery as while all are paused: what happened so far is kept, and a client says why.
      if (problem !== null || settings.pauseAll === true || this.#host.onBattery()) continue;
      const record = await store.get(dawgId).then(
        ({ record: r }) => r,
        () => null,
      );
      if (record === null || record.paused) continue;
      for (const trigger of known.triggers) {
        if (trigger.job.paused) continue;
        const key = keyOf(dawgId, trigger.id);
        on.add(key);
        await this.#look(key, record, trigger, now).catch((error: unknown) => {
          const why = error instanceof Error ? error.message : String(error);
          this.#trouble.set(key, { why: TRIGGERS.placeFailed(why) });
        });
      }
    }
    for (const [key, live] of this.#live) if (!on.has(key)) this.#stop(key, live);
    for (const key of this.#trouble.keys()) if (!on.has(key)) this.#trouble.delete(key);
    // Closed meanwhile: nothing more is looked for.
    if (this.#closed) return;
    await this.#payOwed(now);
    this.#findLeft(now);
    this.#tell(seen);
  }

  /** One trigger that is on: watched as it should be, and fired when what happened has settled. */
  async #look(key: string, record: DawgRecord, trigger: TriggerRecord, now: number): Promise<void> {
    const { place, problem } = await this.#placeOf(record, false);
    // Closed, paused or deleted meanwhile: nothing starts any more.
    if (this.#closed || this.#dropped.has(key)) return;
    let live = this.#live.get(key);
    const wanted: Wanted =
      place === null ? { why: problem ?? "", taken: false } : this.#wanted(trigger, place);
    if (place === null || "why" in wanted) {
      this.#trouble.set(key, { why: "why" in wanted ? wanted.why : "" });
      if ("taken" in wanted && wanted.taken) {
        // The dawg may not read it any more: nothing of what changed there reaches it.
        const { jobs } = this.#host;
        const left =
          trigger.pending !== null ||
          this.#owed.has(key) ||
          (await jobs.waiting(record.id, trigger.id)) !== null;
        if (live !== undefined || left) await this.#forget(key, live, trigger);
        return;
      }
      if (live !== undefined) this.#stop(key, live);
      return;
    }
    if (live !== undefined && live.key !== wanted.key) {
      this.#stop(key, live);
      live = undefined;
    }
    if (live === undefined) {
      if (this.#closing.has(key)) return;
      // What may still run goes first (`#findLeft`); `#watching` says when that is not certain.
      if (trigger.event.kind === "command" && (!this.#before.clear || this.#left.has(key))) {
        this.#trouble.delete(key);
        return;
      }
      const until = this.#trouble.get(key)?.until;
      if (until !== undefined && now < until) return;
      if (
        trigger.event.kind === "command" &&
        this.#commands() >= DAWG_TRIGGER_LIMITS.commandsInAll
      ) {
        this.#trouble.set(key, { why: TRIGGERS.tooManyRunning(DAWG_TRIGGER_LIMITS.commandsInAll) });
        return;
      }
      live = {
        dawgId: record.id,
        id: trigger.id,
        event: trigger.event,
        key: wanted.key,
        watch: this.#start(record.id, trigger, place),
        claimed: false,
        firing: Promise.resolve(),
      };
      this.#live.set(key, live);
      this.#trouble.delete(key);
      const { watch } = live;
      if (watch instanceof FolderWatch) {
        for (const [session, dawgId] of this.#runs) {
          if (dawgId === record.id && !session.closed) watch.ownWork(now);
        }
      }
    }
    if (live.watch instanceof FolderWatch && live.watch.failed) {
      // The system gave it up: watched again a while later, from how the folder is then.
      this.#stop(key, live);
      this.#trouble.set(key, { why: TRIGGERS.folderNotWatched, until: now + AGAIN_MS });
      return;
    }
    const trouble = this.#trouble.get(key);
    if (trouble?.until === undefined) this.#trouble.delete(key);
    live.watch.look(now);
    if (trouble?.until !== undefined && now < trouble.until) return;
    live.firing = this.#fire(key, record.name, trigger, live, now);
    await live.firing;
  }

  /** What every watch command of this data root is marked with. */
  #rootMark(): string {
    const root = this.#host.store.dir;
    return sandboxMark("watch", realOrNull(root) ?? root);
  }

  /** What commands may have left running is looked for, in the background, until it is gone. */
  #findLeft(now: number): void {
    const before = this.#before;
    if (!before.clear && before.looking === null && now >= before.until) {
      before.looking = this.#findBefore()
        .catch(() => false)
        .then((clear) => {
          before.clear = clear;
          before.unsure = !clear;
          before.until = this.#host.now() + AGAIN_MS;
          before.looking = null;
          if (clear) this.#host.look();
        });
    }
    for (const [key, { command, until }] of this.#left) {
      if (now < until || this.#closing.has(key)) continue;
      const looked = this.#search([command.mark], command.since)
        .then(async ({ clear }) => {
          if (!clear) {
            this.#left.set(key, { command, until: this.#host.now() + AGAIN_MS });
            return;
          }
          this.#left.delete(key);
          await this.#running.remove([command.mark]);
        })
        .catch(() => {})
        .finally(() => {
          if (this.#closing.get(key) === looked) this.#closing.delete(key);
        });
      this.#closing.set(key, looked);
    }
  }

  /** What ran when the last host ended, stopped; false while it is not certain that nothing does. */
  async #findBefore(): Promise<boolean> {
    const commands = await this.#running.read();
    if (commands?.length === 0) return true;
    // None of this one's runs yet. Where the file cannot be read, what all of them carry is looked for.
    if (commands === null) {
      const { clear } = await this.#search([this.#rootMark()], 0);
      if (clear) await this.#running.clear().catch(() => {});
      return clear;
    }
    const marks = commands.map(({ mark }) => mark);
    const { clear } = await this.#search(marks, Math.min(...commands.map(({ since }) => since)));
    if (clear) await this.#running.remove(marks).catch(() => {});
    return clear;
  }

  #commands(): number {
    let running = 0;
    for (const { watch } of this.#live.values()) if (watch instanceof CommandWatch) running += 1;
    return running;
  }

  /** What a trigger is watched with now, as a key that changes when it must start again; or why not. */
  #wanted(trigger: TriggerRecord, place: TriggerPlace): Wanted {
    const { event } = trigger;
    if (event.kind === "folder") {
      const problem = place.folderProblem(event);
      if (problem !== null) return problem;
      const info = lstatSync(place.folderPath(event));
      return { key: JSON.stringify([event, `${info.dev}:${info.ino}`, place.writesIn(event)]) };
    }
    if (event.kind === "command") {
      const why = place.commandProblem(event.command) ?? place.sandboxProblem();
      if (why !== null) return { why, taken: false };
      return { key: JSON.stringify([event, place.key]) };
    }
    if (this.#host.engine?.pullRequests === undefined) {
      return { why: TRIGGERS.checksOff, taken: false };
    }
    return { key: JSON.stringify(event) };
  }

  #start(dawgId: string, trigger: TriggerRecord, place: TriggerPlace): Live["watch"] {
    const { event } = trigger;
    switch (event.kind) {
      case "folder": {
        const folder = place.folderPath(event);
        return new FolderWatch({
          folder: realOrNull(folder) ?? folder,
          // As the dawg may read now, not when the watching began.
          hides: (file) => this.#places.get(dawgId)?.place?.hides(file) ?? true,
          ownWrites: place.writesIn(event),
          gate: this.#walks,
          ...(this.#watchFolder === undefined ? {} : { watch: this.#watchFolder }),
        });
      }
      case "command":
        return new CommandWatch({
          command: event.command,
          place,
          now: () => this.#host.now(),
          rootMark: this.#rootMark(),
          running: this.#running,
          search: this.#search,
        });
      case "pull-request":
        return new ChecksWatch({
          wanted: event,
          seen: this.#owedOf(keyOf(dawgId, trigger.id), event)?.seen ?? trigger.seen,
          gate: this.#lookups,
          deps: () => this.#lookupDeps(dawgId),
        });
    }
  }

  /** What a pull request's lookup runs with: a folder of dawg-code's own, and no program of a dawg's. */
  #lookupDeps(dawgId: string): NamedDeps {
    const { engine, store } = this.#host;
    const place = this.#places.get(dawgId)?.place ?? null;
    const homeDir = engine?.homeDir ?? "/";
    return {
      ...engine?.pullRequests,
      cwd: store.dir,
      exclude: [engine?.storeRoot ?? store.dir, ...(place?.confinement.writeFolders ?? [])],
      // The person's own settings files alone: nothing in a dawg's home turns a lookup on.
      trafficOff: () => trafficOffInSettings({ projectDir: homeDir, homeDir }),
    };
  }

  /** A dawg's place, made again when its record changed, every few seconds, or when asked (`fresh`). */
  async #placeOf(
    record: DawgRecord,
    fresh: boolean,
  ): Promise<{ place: TriggerPlace | null; problem: string | null }> {
    const { engine } = this.#host;
    if (engine === null) return { place: null, problem: TRIGGERS.notHere };
    const now = Date.now();
    const text = JSON.stringify(record);
    const known = this.#places.get(record.id);
    if (!fresh && known?.record === text && now - known.at < PLACE_MS) return known;
    const made = await TriggerPlace.of(record, engine).then(
      (place) => ({ place, problem: null }),
      (error: unknown) => ({
        place: null,
        problem: TRIGGERS.placeFailed(error instanceof Error ? error.message : String(error)),
      }),
    );
    this.#places.set(record.id, { record: text, at: now, ...made });
    return made;
  }

  /**
   * What happened has settled, and no run of it waits or works: one is left in the inbox with it,
   * under the file's lock, and then claimed. Otherwise how a pull request's checks stand is kept,
   * with what changed, so that neither is lost. What the file does not take stays here (`#owed`),
   * and is tried again. Never throws.
   */
  async #fire(
    key: string,
    dawgName: string,
    trigger: TriggerRecord,
    live: Live,
    now: number,
  ): Promise<void> {
    const { jobs, inbox } = this.#host;
    const { dawgId, watch } = live;
    const owed = this.#owedOf(key, trigger.event);
    const before = this.#fresh(owed?.happened ?? null, now);
    const stands = () =>
      (watch instanceof ChecksWatch ? watch.unkept() : null) ?? owed?.seen ?? null;
    let seen = stands();
    const settled = watch.settled(now);
    let taken = before;
    let left = false;
    let failed: string | null = null;
    try {
      const some = settled || before !== null || this.#fresh(trigger.pending, now) !== null;
      const start =
        some &&
        !(await inbox.waiting(dawgId)).some((message) => message.run.job?.id === trigger.id);
      // Left by a process that died, or could not write, before its claim: claimed before anything
      // else is kept, so that what it was told of goes and what happened since stays.
      const unclaimed =
        !live.claimed && (await jobs.there(dawgId, triggerRunId(dawgId, trigger))) !== null;
      if (start || unclaimed || before !== null || seen !== null) {
        // Together, so neither is newer than the other.
        seen = stands();
        if (settled && (start || seen !== null)) taken = together(before, watch.take());
        this.#owed.delete(key);
        await jobs.changeTriggers(dawgId, async (triggers) => {
          const found = this.#same(triggers, trigger.id, trigger.event, dawgName);
          if (triggers === null || found === null) return { triggers: null, result: null };
          const stored = await this.#claimed(dawgId, found, now);
          let next: TriggerRecord = {
            ...stored,
            seen: seen ?? stored.seen,
            pending: together(this.#fresh(stored.pending, now), taken),
          };
          if (start && next.pending !== null) {
            const runId = triggerRunId(dawgId, stored);
            try {
              await inbox.leave(dawgId, stored.prompt, this.#run(stored), {
                id: runId,
                mode: stored.mode,
                happened: next.pending,
              });
              left = true;
              next = { ...this.#claim(stored, runId, now), seen: next.seen };
            } catch (error) {
              failed = error instanceof Error ? error.message : String(error);
            }
          }
          return { triggers: triggers.map((one) => (one === found ? next : one)), result: null };
        });
      }
      live.claimed = true;
      if (seen !== null && watch instanceof ChecksWatch) watch.kept(seen);
    } catch (error) {
      // The file could not be read or written (its lock is held, the disk is full). A run that was
      // left holds what happened: only its claim is missing, and is looked for again.
      failed = error instanceof Error ? error.message : String(error);
      live.claimed = false;
      this.#owe(key, { event: trigger.event, happened: left ? null : taken, seen }, now);
    }
    if (failed === null) this.#trouble.delete(key);
    else {
      const why = left ? TRIGGERS.notKept(failed) : TRIGGERS.notLeft(dawgName, failed);
      this.#trouble.set(key, { why, until: now + AGAIN_MS });
    }
    if (left) this.#host.look();
  }

  /** The trigger as the file holds it; null when it is gone, paused, or starts on something else. */
  #same(
    triggers: readonly TriggerRecord[] | null,
    id: string,
    event: StoredTriggerEvent,
    dawgName: string,
  ): TriggerRecord | null {
    // Not "gone": what happened waits until the file can be read.
    if (triggers === null) throw new Error(JOBS.jobsUnread(dawgName));
    const found = triggers.find((one) => one.id === id);
    if (found === undefined || found.job.paused) return null;
    return isDeepStrictEqual(found.event, event) ? found : null;
  }

  #claim(trigger: TriggerRecord, runId: string, now: number): TriggerRecord {
    return {
      ...trigger,
      fireCount: trigger.fireCount + 1,
      lastFiredAt: now,
      job: { ...trigger.job, lastRunId: runId },
      // The run holds it.
      pending: null,
    };
  }

  /**
   * Under the lock: the trigger with the claim its last run was left without, when there is one.
   * Every write that adds to `pending` goes through here, so what is dropped with the claim is what
   * that run was told of, and no more.
   */
  async #claimed(dawgId: string, trigger: TriggerRecord, now: number): Promise<TriggerRecord> {
    const runId = triggerRunId(dawgId, trigger);
    const there = await this.#host.jobs.there(dawgId, runId);
    return there === null ? trigger : this.#claim(trigger, runId, now);
  }

  #owedOf(key: string, event: StoredTriggerEvent): Owed | null {
    const owed = this.#owed.get(key);
    return owed !== undefined && isDeepStrictEqual(owed.event, event) ? owed : null;
  }

  #owe(key: string, owed: Omit<Owed, "until">, now: number): void {
    if (owed.happened === null && owed.seen === null) return;
    this.#owed.set(key, { ...owed, until: now + AGAIN_MS });
  }

  /** What is owed to a trigger that is not watched now (its dawg is paused): given again. */
  async #payOwed(now: number): Promise<void> {
    for (const [key, owed] of this.#owed) {
      if (this.#live.has(key) || this.#closing.has(key) || now < owed.until) continue;
      const [dawgId = "", id = ""] = key.split("/");
      await this.#keep(dawgId, id, owed).then(
        () => this.#owed.delete(key),
        () => this.#owe(key, owed, now),
      );
    }
  }

  /** What happened too long ago starts nothing any more. */
  #fresh(happened: Happened | null, now: number): Happened | null {
    return happened === null || now - happened.at > PENDING_MS ? null : happened;
  }

  /**
   * Keeps what happened and started no run yet, and how the checks stand, with the trigger. Nothing
   * when the trigger is gone, paused or another; throws when the file does not take it.
   */
  async #keep(dawgId: string, id: string, owed: Omit<Owed, "until">): Promise<void> {
    const { jobs, store } = this.#host;
    const { event, happened, seen } = owed;
    if (happened === null && seen === null) return;
    // A dawg that is deleted has nothing to keep it with.
    if (!(await store.ids()).includes(dawgId)) return;
    const now = this.#host.now();
    await jobs.changeTriggers(dawgId, async (triggers) => {
      const found = this.#same(triggers, id, event, dawgId);
      if (triggers === null || found === null) return { triggers: null, result: null };
      const stored = await this.#claimed(dawgId, found, now);
      const kept: TriggerRecord = {
        ...stored,
        seen: seen ?? stored.seen,
        pending: together(stored.pending, happened),
      };
      return { triggers: triggers.map((one) => (one === found ? kept : one)), result: null };
    });
  }

  /** Stops watching; what happened and started no run yet is kept with the trigger. */
  #stop(key: string, live: Live, keep = true): void {
    this.#live.delete(key);
    const { watch, dawgId, id, event } = live;
    const stopped = (async () => {
      if (watch instanceof CommandWatch) {
        await watch.close(this.#closed ? CLOSING_GRACE_MS : undefined);
        const command = watch.left;
        if (command !== null) {
          this.#left.set(key, { command, until: this.#host.now() + AGAIN_MS });
        }
      } else await watch.close();
      // What its last look was doing ends first: it may give back what it could not write. Not
      // waited for without end, so that quitting never hangs on a disk that answers nothing.
      await Promise.race([live.firing, setTimeout(FIRING_MS, undefined, { ref: false })]);
      const before = this.#owedOf(key, event);
      this.#owed.delete(key);
      if (!keep) return;
      const unkept = watch instanceof ChecksWatch ? watch.unkept() : null;
      const owed = {
        event,
        happened: together(before?.happened ?? null, watch.take()),
        seen: unkept ?? before?.seen ?? null,
      };
      await this.#keep(dawgId, id, owed).catch(() => this.#owe(key, owed, this.#host.now()));
    })()
      .catch(() => {})
      .finally(() => {
        if (this.#closing.get(key) === stopped) this.#closing.delete(key);
      });
    this.#closing.set(key, stopped);
  }

  /** Paused or deleted by the person: nothing of what happened is kept. */
  #drop(key: string): void {
    this.#dropped.add(key);
    const live = this.#live.get(key);
    if (live !== undefined) this.#stop(key, live, false);
    this.#trouble.delete(key);
    const drop = () => void this.#owed.delete(key);
    drop();
    void this.#closing.get(key)?.then(drop);
  }

  /** A folder the dawg may no longer read: what changed there goes, and the run that waits with it. */
  async #forget(key: string, live: Live | undefined, trigger: TriggerRecord): Promise<void> {
    const { jobs } = this.#host;
    const dawgId = key.slice(0, key.indexOf("/"));
    if (live !== undefined) this.#stop(key, live, false);
    this.#owed.delete(key);
    if (trigger.pending !== null) {
      await jobs.changeTriggers(dawgId, async (triggers) => ({
        triggers:
          triggers?.map((one) => (one.id === trigger.id ? { ...one, pending: null } : one)) ?? null,
        result: null,
      }));
    }
    await jobs.stopWaiting(dawgId, trigger.id);
  }

  /** Whoever watches a dawg hears when one of its triggers is watched otherwise than it was told. */
  #tell(seen: ReadonlyMap<string, readonly TriggerRecord[]>): void {
    for (const [dawgId, triggers] of seen) {
      const now = JSON.stringify([
        this.#host.held(dawgId),
        triggers.map((one) => {
          const key = keyOf(dawgId, one.id);
          return [one.id, this.#watching(key, one), this.#leftRunning(key, one)];
        }),
      ]);
      const before = this.#told.get(dawgId);
      this.#told.set(dawgId, now);
      if (before !== now) this.#host.jobs.triggersChanged(dawgId);
    }
    for (const dawgId of this.#told.keys()) if (!seen.has(dawgId)) this.#told.delete(dawgId);
    for (const dawgId of this.#places.keys()) if (!seen.has(dawgId)) this.#places.delete(dawgId);
  }

  /**
   * Stops watching, every command with it, for good. Resolves once each has stopped. Safe to call
   * again: a look under way when it was called first may have begun one more.
   */
  async close(): Promise<void> {
    this.#closed = true;
    for (const [key, live] of this.#live) this.#stop(key, live);
    await Promise.all([...this.#closing.values(), this.#before.looking]);
    this.#runs.clear();
  }
}

/** The event a card showed, as a trigger keeps it: a folder in the dawg's home by its path there. */
export function storedEvent(event: DawgTrigger, home: string): StoredTriggerEvent {
  if (event.kind !== "folder") return event;
  if (!event.own) return { kind: "folder", own: false, path: event.path };
  const inside = isWithin(event.path, home) ? path.relative(home, event.path) : "";
  return { kind: "folder", own: true, path: inside };
}
