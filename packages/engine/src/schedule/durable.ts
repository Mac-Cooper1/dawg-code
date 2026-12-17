/**
 * Durable tasks (round 8): `CronCreate` with `durable: true`. The Agent SDK's reference says the
 * flag "requests persistence ... so the job survives restarts", that it is not available in every
 * session (then the job is made session-only, and the output says so), and that CronList lists
 * durable jobs with the session's own. The scheduled-tasks page keeps them per project folder
 * ("to run a saved task in another folder ... create it again in that folder").
 *
 * So a durable task belongs to a folder, not a session. Decided here, where the docs are silent:
 * - It is kept in dawg's data folder (./durable-store.ts), never in the repository, so a cloned
 *   repository cannot plant one. A `scheduled_tasks.json` a repository ships is never read.
 * - Every session of the folder lists it and can cancel it. It fires only while dawg runs with a
 *   session of the folder open and idle (the app, or `dawg` in a terminal), as an ordinary turn
 *   under that session's mode: in the session that made it when that one is open in this engine,
 *   else in the first other one that is idle. Another session waits a moment after this engine
 *   first sees the task due (`otherSessionGraceMs`), so a process that has the maker open can
 *   take it first. Engines in several processes share the file: a run is claimed under the
 *   file's lock, so it runs once.
 * - Missed runs make one run, never a backlog, as for Desktop's scheduled tasks: a run missed
 *   while no session of the folder was open runs once when one is, if it was due within the last
 *   seven days (Desktop's catch-up window); an older one-shot run is dropped and an older
 *   recurring one moves to its next time. The 30-day limit holds as for a session's tasks.
 * - Deleting the session that made a task removes the task: deleting a conversation removes
 *   what it scheduled (plans go with it too). Closing, resuming or clearing it changes nothing.
 * - Limits: 50 a folder (as a session), 200 in all, a prompt of at most 20,000 characters.
 *
 * Review (round 8), since a durable task runs later with nobody watching:
 * - Making one asks the person (tools/schedule), and the task keeps the mode of the session that
 *   made it. It runs only in a session in that mode or a stricter one (`modeAllows`); a session in
 *   a more permissive mode holds it and is told which mode it waits for.
 * - A turn dawg started by itself cannot make one, so a task cannot keep itself going.
 * - It keeps the folder's device and inode: a folder replaced by another at the same path does not
 *   run it (it stays listed, with a notice, to be cancelled).
 * - A run claimed for a session that is cancelled before it starts does not start; one whose
 *   session closes first is put back for another session or a later opening.
 */
import type { PermissionMode, ScheduledTask } from "@dawg/protocol";
import { type Cron, CronError, LOCAL_ZONE, nextFire, parseCron, type Zone } from "./cron.ts";
import {
  type DurableRecord,
  DurableTaskStore,
  durableFolder,
  folderIdentity,
  MAX_DURABLE_PER_FOLDER,
  MAX_DURABLE_TASKS,
} from "./durable-store.ts";
import {
  DEFAULT_LOOP_PROMPT_LABEL,
  MAX_PROMPT_CHARS,
  type PlannedRun,
  pastExpiry,
  planFirstRun,
  planNextRun,
  ScheduleError,
  TASK_MAX_AGE_MS,
} from "./scheduler.ts";

/** Desktop's catch-up window: a run missed longer ago than this does not run. */
export const MISSED_RUN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** How many ticks a session that did not make a task waits past its time before taking it. */
const OTHER_SESSION_GRACE_TICKS = 10;

/**
 * Review (round 8): the modes a durable task made in each mode runs in: its own, and the stricter
 * ones. plan < dontAsk < default < acceptEdits, and default < auto; acceptEdits and auto are not
 * interchangeable, and a session that bypasses permissions runs only what was made in one.
 */
const RUNS_IN: Readonly<Record<PermissionMode, readonly PermissionMode[]>> = {
  plan: ["plan"],
  dontAsk: ["plan", "dontAsk"],
  default: ["plan", "dontAsk", "default"],
  acceptEdits: ["plan", "dontAsk", "default", "acceptEdits"],
  auto: ["plan", "dontAsk", "default", "auto"],
  bypassPermissions: ["plan", "dontAsk", "default", "acceptEdits", "auto", "bypassPermissions"],
};

/** Whether a task made in `made` mode may run in a session in `now` mode. */
export function modeAllows(made: PermissionMode | undefined, now: PermissionMode): boolean {
  return RUNS_IN[made ?? "default"].includes(now);
}

/**
 * Phase 6, milestone 15: the stricter of two modes, for a job's run (the mode it was approved in,
 * and its dawg's now): the one the other allows, else default, where neither allows the other
 * (acceptEdits and auto).
 */
export function stricterMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  if (modeAllows(a, b)) return b;
  if (modeAllows(b, a)) return a;
  return "default";
}

/** "runs only in sessions in default mode or a stricter one", for CronList and /tasks. */
export function modeRule(made: PermissionMode | undefined): string {
  const mode = made ?? "default";
  return mode === "plan"
    ? "runs only in sessions in plan mode"
    : `runs only in sessions in ${mode} mode or a stricter one`;
}

/** Review (round 8): where and whether a durable task runs, for CronList and /tasks. */
export function durableRunNote(task: ScheduledTask): string | null {
  if (task.durable !== true) return null;
  if (task.otherFolder === true) {
    return "made for another folder that was at this path, so it does not run: cancel it";
  }
  return modeRule(task.madeInMode);
}

/**
 * Why a stored task should go or move on without running; null when it may run. Phase 6,
 * milestone 15: shared with a dawg's jobs (../dawgs/jobs.ts), which have no 30-day limit.
 */
export function staleness(
  record: DurableRecord,
  now: number,
  zone: Zone,
): "expired" | "missed" | "replan" | null {
  if (record.recurring && record.expiresAt !== null && now > record.expiresAt) return "expired";
  if (record.nextFireAt > now) return null;
  if (!record.recurring) {
    return record.nextFireAt < now - MISSED_RUN_WINDOW_MS ? "missed" : null;
  }
  // A recurring task runs once for its latest missed time, if that was within the window.
  const cron = parseCron(record.cron);
  const recent = nextFire(cron, now - MISSED_RUN_WINDOW_MS, zone);
  return recent === null || recent > now ? "replan" : null;
}

/**
 * A recurring task moved on to its next time after `now`, without a run; null when it has none
 * left (no next time, or past its 30-day limit). Phase 6, milestone 15: shared with jobs.
 */
export function replanned(record: DurableRecord, now: number, zone: Zone): DurableRecord | null {
  const plan = planOf(record, parseCron(record.cron));
  if (!planNextRun(plan, now, zone)) return null;
  const moved = { ...record, slot: plan.slot, nextFireAt: plan.nextFireAt };
  return pastExpiry(moved) ? null : moved;
}

/**
 * A due task as it is kept once a run of it is claimed at `now`: counted, and moved on to its next
 * time, or `last` when this run is its last (one-shot, or none after its 30-day limit). Phase 6,
 * milestone 15: shared with jobs.
 */
export function claimedRun(
  stored: DurableRecord,
  now: number,
  zone: Zone,
): { next: DurableRecord; last: boolean } {
  const next: DurableRecord = { ...stored, fireCount: stored.fireCount + 1, lastFiredAt: now };
  let last = !stored.recurring;
  if (stored.recurring) {
    if (stored.expiresAt !== null && now >= stored.expiresAt) last = true;
    else {
      const plan = planOf(next, parseCron(next.cron));
      if (!planNextRun(plan, now, zone)) last = true;
      else {
        next.slot = plan.slot;
        next.nextFireAt = plan.nextFireAt;
        // No run after the 30-day limit: when the next would be, this one is the last.
        if (pastExpiry(next)) last = true;
      }
    }
  }
  return { next, last };
}

/** A durable task that fired: what the turn it starts needs. */
export interface DurableFiring {
  id: string;
  prompt: string;
  humanSchedule: string;
  recurring: boolean;
  /** Its last run: one-shot, or the last before its 30-day limit. */
  last: boolean;
  /** The session that made it. */
  sessionId: string | null;
  /** Review (round 8): the mode it was made in (see `modeAllows`). */
  mode: PermissionMode;
  /** The task as stored before this run was claimed, and when it was: to put the run back. */
  record: DurableRecord;
  claimedAt: number;
}

/** A session that lists the folder's durable tasks, and may run them. */
export interface DurableMember {
  readonly sessionId: string;
  readonly folder: string;
  /** False for a `dawg -p` run: it lists them, never runs them. */
  readonly canRun: boolean;
  /** Open, idle long enough, nothing half-typed, scheduling on, nothing else waiting to start. */
  ready(now: number): boolean;
  /** Review (round 8): the session's permission mode now. */
  mode(): PermissionMode;
  /** Starts the run's turn once it can (the run is claimed already). */
  run(firing: DurableFiring): void;
  /** The folder's durable tasks changed. */
  changed(): void;
  /** Tells the person something that needs no answer. */
  notice(text: string): void;
}

export interface DurableSchedulesOptions {
  /** The data root (`~/.dawg`). */
  storeRoot: string;
  now(): number;
  zone?: Zone;
  /** How often what is due is checked, and the file looked at for changes. Default 1 s. */
  tickMs?: number;
  newId?: () => string;
}

interface Folder {
  folder: string;
  members: DurableMember[];
  /** The file's stamp when last read; undefined before the first read. */
  stamp: string | null | undefined;
  tasks: DurableRecord[];
  /** Why the file is not used, when it is broken. */
  problem: string | null;
  /** Sessions told about `problem`. */
  told: Set<string>;
  /** Cancelled here, until the file says so too. */
  cancelled: Set<string>;
  /** When this engine first saw each task due (its clock), for the wait of other sessions. */
  dueSeen: Map<string, number>;
  /** The first read, which `join` waits on before listing. */
  loaded: Promise<void> | null;
  /** Review (round 8): the folder's device and inode as last seen; null when it cannot be read. */
  identity: string | null | undefined;
  /** Runs a session was told wait for a stricter mode ("<id>@<time>#<session>"). */
  heldTold: Set<string>;
  /** Tasks a session was told were made for another folder at this path ("<id>#<session>"). */
  movedTold: Set<string>;
}

/** Whether a task was made for another folder than the one at its path now. */
function madeElsewhere(record: DurableRecord, identity: string | null | undefined): boolean {
  return record.folderId !== undefined && identity !== undefined && identity !== record.folderId;
}

function viewOf(record: DurableRecord, identity: string | null | undefined): ScheduledTask {
  return {
    id: record.id,
    cron: record.cron,
    humanSchedule: record.humanSchedule,
    prompt: record.prompt,
    recurring: record.recurring,
    loop: null,
    createdAt: record.createdAt,
    nextFireAt: record.nextFireAt,
    lastFiredAt: record.lastFiredAt,
    fireCount: record.fireCount,
    expiresAt: record.expiresAt,
    reason: null,
    durable: true,
    // Review (round 8): where it runs, and whether the folder is still the one it was made for.
    madeInMode: record.mode ?? "default",
    ...(madeElsewhere(record, identity) ? { otherFolder: true } : {}),
  };
}

function planOf(record: DurableRecord, cron: Cron): PlannedRun {
  return {
    id: record.id,
    cron,
    recurring: record.recurring,
    slot: record.slot,
    nextFireAt: record.nextFireAt,
    humanSchedule: record.humanSchedule,
  };
}

/** One engine's durable tasks, for every folder it has a session open in. */
export class DurableSchedules {
  readonly store: DurableTaskStore;
  readonly #now: () => number;
  readonly #zone: Zone;
  readonly #tickMs: number;
  readonly #newId: () => string;
  readonly #folders = new Map<string, Folder>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #ticking: Promise<void> | null = null;
  #closed = false;
  /** Runs being put back as their sessions close, which `close` waits for. */
  readonly #releasing = new Set<Promise<unknown>>();

  constructor(options: DurableSchedulesOptions) {
    this.store = new DurableTaskStore(options.storeRoot);
    this.#now = options.now;
    this.#zone = options.zone ?? LOCAL_ZONE;
    this.#tickMs = options.tickMs ?? 1000;
    this.#newId =
      options.newId ??
      (() =>
        Math.floor(Math.random() * 0x1_0000_0000)
          .toString(16)
          .padStart(8, "0"));
  }

  /** How long a session that did not make a task waits past its time before taking it. */
  get otherSessionGraceMs(): number {
    return this.#tickMs * OTHER_SESSION_GRACE_TICKS;
  }

  #folder(folder: string): Folder {
    const key = durableFolder(folder);
    let state = this.#folders.get(key);
    if (state === undefined) {
      state = {
        folder: key,
        members: [],
        stamp: undefined,
        tasks: [],
        problem: null,
        told: new Set(),
        cancelled: new Set(),
        dueSeen: new Map(),
        loaded: null,
        identity: undefined,
        heldTold: new Set(),
        movedTold: new Set(),
      };
      this.#folders.set(key, state);
    }
    return state;
  }

  /** A session opened in a folder: it lists the folder's durable tasks. Returns its leaving. */
  join(member: DurableMember): () => void {
    if (this.#closed) return () => {};
    const state = this.#folder(member.folder);
    state.members.push(member);
    this.#ensureTimer();
    state.loaded ??= (async () => {
      state.identity = await folderIdentity(state.folder);
      await this.#refresh(state);
    })().catch(() => {});
    void state.loaded.then(() => {
      if (!state.members.includes(member)) return;
      this.#tellProblem(state);
      // Only a folder that has some: a session elsewhere gets no event it did not have before.
      if (this.#visible(state).length > 0) member.changed();
    });
    return () => {
      state.members = state.members.filter((m) => m !== member);
      if (state.members.length === 0) this.#folders.delete(state.folder);
      if (this.#folders.size === 0) this.#stopTimer();
    };
  }

  /** Resolves once the folder's file has been read for the first time. */
  async ready(folder: string): Promise<void> {
    await this.#folders.get(durableFolder(folder))?.loaded;
  }

  #visible(state: Folder): DurableRecord[] {
    return state.tasks.filter((t) => !state.cancelled.has(t.id));
  }

  /** The folder's durable tasks, oldest first. */
  list(folder: string): ScheduledTask[] {
    const state = this.#folders.get(durableFolder(folder));
    return state === undefined ? [] : this.#visible(state).map((t) => viewOf(t, state.identity));
  }

  get(folder: string, id: string): ScheduledTask | null {
    const state = this.#folders.get(durableFolder(folder));
    const found = state === undefined ? undefined : this.#visible(state).find((t) => t.id === id);
    return found === undefined || state === undefined ? null : viewOf(found, state.identity);
  }

  /** Why the folder's store is not used, when it is broken; null otherwise. */
  problem(folder: string): string | null {
    return this.#folders.get(durableFolder(folder))?.problem ?? null;
  }

  /**
   * Makes a durable task. Throws ScheduleError or CronError with a message for the model, and
   * DurableStoreError (or a file system error) when the store cannot be written.
   */
  async create(
    folder: string,
    sessionId: string,
    input: { cron: string; prompt: string; recurring: boolean; mode: PermissionMode },
    avoidIds: ReadonlySet<string> = new Set(),
  ): Promise<ScheduledTask> {
    const cron = parseCron(input.cron);
    const prompt = input.prompt.trim();
    if (prompt === "") throw new ScheduleError("The prompt is empty.");
    if (prompt === DEFAULT_LOOP_PROMPT_LABEL) {
      throw new ScheduleError(
        `"${DEFAULT_LOOP_PROMPT_LABEL}" is the name dawg shows for a bare /loop, not a prompt: write out what should run.`,
      );
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new ScheduleError(
        `The prompt is longer than ${MAX_PROMPT_CHARS.toLocaleString("en-US")} characters.`,
      );
    }
    const state = this.#folder(folder);
    const others = await this.store.countOthers(state.folder);
    const identity = await folderIdentity(state.folder);
    const now = this.#now();
    const made = await this.store.update(state.folder, (tasks) => {
      const list = tasks ?? [];
      if (list.length >= MAX_DURABLE_PER_FOLDER) {
        throw new ScheduleError(
          `This folder already has ${MAX_DURABLE_PER_FOLDER} durable tasks, the most it can hold. Delete one with CronDelete first.`,
        );
      }
      if (list.length + others >= MAX_DURABLE_TASKS) {
        throw new ScheduleError(
          `dawg already keeps ${MAX_DURABLE_TASKS} durable tasks across all folders, the most it holds. Delete one first, or schedule this one for this session only.`,
        );
      }
      const taken = new Set([...list.map((t) => t.id), ...avoidIds]);
      let id = "";
      for (let i = 0; i < 20 && (id === "" || taken.has(id)); i++) id = this.#newId();
      if (taken.has(id) || !/^[0-9a-f]{8}$/.test(id)) {
        throw new ScheduleError("Could not make a new task id.");
      }
      const record: DurableRecord = {
        id,
        cron: cron.source,
        prompt,
        recurring: input.recurring,
        createdAt: now,
        sessionId,
        slot: null,
        nextFireAt: now,
        lastFiredAt: null,
        fireCount: 0,
        expiresAt: input.recurring ? now + TASK_MAX_AGE_MS : null,
        humanSchedule: "",
        mode: input.mode,
        ...(identity === null ? {} : { folderId: identity }),
      };
      const plan = planOf(record, cron);
      if (!planFirstRun(plan, now, this.#zone)) {
        throw new CronError(`"${cron.source}" never fires in the next few years.`);
      }
      Object.assign(record, {
        slot: plan.slot,
        nextFireAt: plan.nextFireAt,
        humanSchedule: plan.humanSchedule,
      });
      if (pastExpiry(record)) {
        throw new ScheduleError(
          `"${cron.source}" first runs after the 30-day limit for recurring tasks, so it would never run. Schedule it once (recurring: false) instead.`,
        );
      }
      return { tasks: [...list, record], result: record };
    });
    state.identity = identity;
    await this.#refresh(state);
    return viewOf(made, state.identity);
  }

  /**
   * Cancels a durable task of the folder. Null when this engine does not know it; otherwise it is
   * gone from the lists at once, and the promise says whether the file still had it.
   */
  delete(folder: string, id: string): Promise<boolean> | null {
    const state = this.#folders.get(durableFolder(folder));
    if (state === undefined || !this.#visible(state).some((t) => t.id === id)) return null;
    state.cancelled.add(id);
    this.#changed(state);
    return this.store
      .update(state.folder, (tasks) => {
        if (tasks === null || !tasks.some((t) => t.id === id))
          return { tasks: null, result: false };
        return { tasks: tasks.filter((t) => t.id !== id), result: true };
      })
      .then(
        async (removed) => {
          await this.#refresh(state).catch(() => {});
          return removed;
        },
        async (error: unknown) => {
          // Not cancelled after all: it shows again, and the person is told why.
          state.cancelled.delete(id);
          this.#changed(state);
          throw error;
        },
      );
  }

  /** The session was deleted: the durable tasks it made go with it. How many went. */
  async removeSession(folder: string, sessionId: string): Promise<number> {
    const key = durableFolder(folder);
    if ((await this.store.stamp(key)) === null) return 0;
    const removed = await this.store.update(key, (tasks) => {
      const gone = tasks?.filter((t) => t.sessionId === sessionId).length ?? 0;
      if (tasks === null || gone === 0) return { tasks: null, result: 0 };
      return { tasks: tasks.filter((t) => t.sessionId !== sessionId), result: gone };
    });
    const state = this.#folders.get(key);
    if (state !== undefined) await this.#refresh(state).catch(() => {});
    return removed;
  }

  /** One check of every folder with a session open: changes, stale tasks, a due run. */
  async tick(): Promise<void> {
    if (this.#closed) return;
    if (this.#ticking !== null) return this.#ticking;
    this.#ticking = (async () => {
      for (const state of [...this.#folders.values()]) {
        if (this.#closed || state.members.length === 0) continue;
        try {
          await this.#checkIdentity(state);
          await this.#refresh(state);
          await this.#sweep(state);
          await this.#fireDue(state);
        } catch {
          // The store was busy or could not be read: the next tick tries again.
        }
      }
    })().finally(() => {
      this.#ticking = null;
    });
    return this.#ticking;
  }

  /**
   * Review (round 8): a run claimed for a session that closed before starting it goes back to the
   * file as it was, for another session or a later opening to take. "back" when it went back;
   * "gone" when the task was cancelled or moved on meanwhile (nothing to put back); "dropped" when
   * it could not go back (no room, or the file could not be written), which the folder's other
   * sessions are told.
   */
  release(folder: string, firing: DurableFiring): Promise<"back" | "gone" | "dropped"> {
    const key = durableFolder(folder);
    const job = this.#release(key, firing);
    this.#releasing.add(job);
    void job.finally(() => this.#releasing.delete(job));
    return job;
  }

  async #release(key: string, firing: DurableFiring): Promise<"back" | "gone" | "dropped"> {
    let outcome: "back" | "gone" | "dropped";
    try {
      outcome = await this.store.update(key, (tasks) => {
        const list = tasks ?? [];
        const stored = list.find((t) => t.id === firing.id);
        if (stored !== undefined) {
          // Only the record this claim wrote: a later claim, or an edit, is left alone.
          const ours =
            stored.lastFiredAt === firing.claimedAt &&
            stored.fireCount === firing.record.fireCount + 1;
          if (!ours) return { tasks: null, result: "gone" as const };
          return {
            tasks: list.map((t) => (t.id === firing.id ? firing.record : t)),
            result: "back" as const,
          };
        }
        // A last run took the task out of the file; anything else missing was cancelled.
        if (!firing.last) return { tasks: null, result: "gone" as const };
        if (list.length >= MAX_DURABLE_PER_FOLDER)
          return { tasks: null, result: "dropped" as const };
        return { tasks: [...list, firing.record], result: "back" as const };
      });
    } catch {
      outcome = "dropped";
    }
    const state = this.#folders.get(key);
    if (state !== undefined) {
      await this.#refresh(state).catch(() => {});
      if (outcome === "dropped") {
        for (const member of [...state.members]) {
          member.notice(
            `The durable task ${firing.id} (${firing.humanSchedule}) was due in a session that closed before it started, and could not be kept for another session, so that run was dropped.`,
          );
        }
      }
    }
    return outcome;
  }

  /** Stops for good, once the runs of closing sessions are back in their files. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#stopTimer();
    await Promise.allSettled([...this.#releasing]);
    this.#folders.clear();
  }

  #ensureTimer(): void {
    if (this.#closed || this.#timer !== null) return;
    this.#timer = setInterval(() => void this.tick(), this.#tickMs);
    this.#timer.unref?.();
  }

  #stopTimer(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  #changed(state: Folder): void {
    for (const member of [...state.members]) {
      try {
        member.changed();
      } catch {
        // One session's trouble does not hold the others back.
      }
    }
  }

  /** Reads the file again when it changed. */
  async #refresh(state: Folder): Promise<void> {
    const stamp = await this.store.stamp(state.folder);
    if (stamp === state.stamp) return;
    const read = await this.store.read(state.folder);
    state.stamp = stamp;
    const before = JSON.stringify(state.tasks);
    const problem = read.kind === "broken" ? read.reason : null;
    state.tasks = read.kind === "ok" ? read.tasks : [];
    if (problem !== state.problem) {
      state.problem = problem;
      state.told.clear();
    }
    for (const id of [...state.cancelled]) {
      if (!state.tasks.some((t) => t.id === id)) state.cancelled.delete(id);
    }
    this.#tellProblem(state);
    if (JSON.stringify(state.tasks) !== before) this.#changed(state);
  }

  #tellProblem(state: Folder): void {
    if (state.problem === null) return;
    for (const member of state.members) {
      if (state.told.has(member.sessionId)) continue;
      state.told.add(member.sessionId);
      member.notice(
        `${state.problem} Its tasks do not run. A new durable task moves it aside and starts again.`,
      );
    }
  }

  /** Who hears about a task's end: the session that made it when open here, else the first. */
  #teller(state: Folder, record: DurableRecord): DurableMember | undefined {
    return state.members.find((m) => m.sessionId === record.sessionId) ?? state.members[0];
  }

  /** Why a stored task should go or move on without running; null when it may run. */
  #stale(record: DurableRecord, now: number): "expired" | "missed" | "replan" | null {
    return staleness(record, now, this.#zone);
  }

  /** Ends or moves on what is stale, under the lock, telling one session of each. */
  async #sweep(state: Folder): Promise<void> {
    const now = this.#now();
    if (!state.tasks.some((t) => this.#stale(t, now) !== null)) return;
    const told = await this.store.update(state.folder, (tasks) => {
      if (tasks === null) return { tasks: null, result: [] as [DurableRecord, string][] };
      const notes: [DurableRecord, string][] = [];
      const kept: DurableRecord[] = [];
      for (const record of tasks) {
        const why = this.#stale(record, now);
        if (why === "expired") {
          notes.push([
            record,
            `The durable task ${record.id} reached its 30-day limit and has ended.`,
          ]);
          continue;
        }
        if (why === "missed") {
          notes.push([
            record,
            `The durable task ${record.id} was due over 7 days ago, while no session of this folder was open, so it did not run.`,
          ]);
          continue;
        }
        if (why === "replan") {
          const plan = planOf(record, parseCron(record.cron));
          if (!planNextRun(plan, now, this.#zone)) continue;
          const moved = { ...record, slot: plan.slot, nextFireAt: plan.nextFireAt };
          if (pastExpiry(moved)) {
            notes.push([
              record,
              `The durable task ${record.id} reached its 30-day limit and has ended.`,
            ]);
            continue;
          }
          kept.push(moved);
          continue;
        }
        kept.push(record);
      }
      const changed = kept.length !== tasks.length || kept.some((t, i) => t !== tasks[i]);
      return { tasks: changed ? kept : null, result: notes };
    });
    await this.#refresh(state);
    for (const [record, text] of told) this.#teller(state, record)?.notice(text);
  }

  /** Review (round 8): the folder may have been replaced by another at its path. */
  async #checkIdentity(state: Folder): Promise<void> {
    const identity = await folderIdentity(state.folder);
    if (identity === state.identity) return;
    state.identity = identity;
    this.#changed(state);
  }

  /**
   * Where a due task runs now, or null to wait. Review (round 8): only a session in the mode the
   * task was made in, or a stricter one; a ready session in a more permissive mode is told, once
   * a run, which mode the task waits for.
   */
  #target(state: Folder, record: DurableRecord, now: number): DurableMember | null {
    const runKey = `${record.id}@${record.nextFireAt}`;
    const runners = state.members.filter((m) => m.canRun);
    const fitting: DurableMember[] = [];
    for (const member of runners) {
      const mode = member.mode();
      if (modeAllows(record.mode, mode)) {
        fitting.push(member);
        continue;
      }
      const told = `${runKey}#${member.sessionId}`;
      if (state.heldTold.has(told) || !member.ready(now)) continue;
      state.heldTold.add(told);
      member.notice(
        `The durable task ${record.id} (${record.humanSchedule}) is due, but this session does not run it: it was made in ${record.mode ?? "default"} mode and ${modeRule(record.mode)}, and this session is in ${mode} mode.`,
      );
    }
    const maker = fitting.find((m) => m.sessionId === record.sessionId);
    if (maker !== undefined) return maker.ready(now) ? maker : null;
    const seen = state.dueSeen.get(runKey) ?? now;
    if (now - seen < this.otherSessionGraceMs) return null;
    return fitting.find((m) => m.ready(now)) ?? null;
  }

  /** Review (round 8): a task made for another folder at this path does not run; say so once. */
  #movedAway(state: Folder, record: DurableRecord): boolean {
    if (!madeElsewhere(record, state.identity)) return false;
    for (const member of state.members) {
      const told = `${record.id}#${member.sessionId}`;
      if (state.movedTold.has(told)) continue;
      state.movedTold.add(told);
      member.notice(
        `The durable task ${record.id} (${record.humanSchedule}) was made for a folder that was at this path before, not this one, so it does not run. Cancel it in the Tasks pane or with /tasks cancel ${record.id}.`,
      );
    }
    return true;
  }

  async #fireDue(state: Folder): Promise<void> {
    const now = this.#now();
    const due = this.#visible(state)
      .filter((t) => t.nextFireAt <= now)
      .sort((a, b) => a.nextFireAt - b.nextFireAt);
    // Keyed by the run (id and time), so a recurring task's next run waits afresh.
    const keys = new Set(due.map((t) => `${t.id}@${t.nextFireAt}`));
    for (const key of [...state.dueSeen.keys()]) if (!keys.has(key)) state.dueSeen.delete(key);
    for (const key of keys) if (!state.dueSeen.has(key)) state.dueSeen.set(key, now);
    for (const told of [...state.heldTold]) {
      if (!keys.has(told.slice(0, told.indexOf("#")))) state.heldTold.delete(told);
    }
    for (const record of due) {
      if (this.#movedAway(state, record)) continue;
      const target = this.#target(state, record, now);
      if (target === null) continue;
      const firing = await this.#claim(state, record, now);
      await this.#refresh(state);
      if (firing === null) continue;
      if (!state.members.includes(target)) return;
      target.run(firing);
      // One run a folder a tick: the session it went to is busy now.
      return;
    }
  }

  /** Takes a due run under the lock: null when another process took it or it changed. */
  async #claim(state: Folder, record: DurableRecord, now: number): Promise<DurableFiring | null> {
    return this.store.update(state.folder, (tasks) => {
      const stored = tasks?.find((t) => t.id === record.id);
      if (tasks === null || stored === undefined || stored.nextFireAt !== record.nextFireAt) {
        return { tasks: null, result: null };
      }
      // Checked again under the lock: the file may say so where this engine's copy did not.
      if (madeElsewhere(stored, state.identity)) return { tasks: null, result: null };
      const { next, last } = claimedRun(stored, now, this.#zone);
      const kept = last
        ? tasks.filter((t) => t.id !== stored.id)
        : tasks.map((t) => (t.id === stored.id ? next : t));
      return {
        tasks: kept,
        result: {
          id: stored.id,
          prompt: stored.prompt,
          humanSchedule: stored.humanSchedule,
          recurring: stored.recurring,
          last,
          sessionId: stored.sessionId,
          mode: stored.mode ?? "default",
          record: stored,
          claimedAt: now,
        },
      };
    });
  }
}
