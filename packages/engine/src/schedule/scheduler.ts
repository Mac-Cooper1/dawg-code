/**
 * One session's scheduled prompts: what is scheduled, when each fires next, and the self-paced
 * loop if there is one. Pure bookkeeping on times it is given; `runner.ts` owns the clock, the
 * timer and the turns.
 *
 * As the scheduled-tasks page documents:
 * - at most 50 tasks a session, each with an 8-character id;
 * - a recurring task (and a loop) expires 30 days after it was made: no run happens after that
 *   (review, round 6), so its last run before it is its final one; a run still waiting when it
 *   expires is dropped; a one-shot task goes once it has fired;
 * - runs missed while the session was busy are not made up: a task fires once, and its next run
 *   is the first one still ahead;
 * - on resume, tasks come back except expired recurring ones and one-shot tasks whose time has
 *   passed; a self-paced loop's wakeup does not (rerun `/loop` to restart it).
 * - a self-paced loop waits between 1 minute and 1 hour between iterations, as the model asks
 *   through ScheduleWakeup. It holds one of the 50 places from its start, wakeup or not.
 * - a bare `/loop`'s task carries `defaultPrompt`, and only that flag makes a run read loop.md:
 *   a prompt that merely reads like the default prompt's name is refused (review, round 6).
 */
import { randomBytes } from "node:crypto";
import type { LoopKind, ScheduledTask } from "@dawg/protocol";
import {
  type Cron,
  CronError,
  describeCron,
  LOCAL_ZONE,
  nextFire,
  parseCron,
  type Zone,
} from "./cron.ts";
import {
  FIVE_MINUTE_LEAD_MS,
  FIVE_MINUTE_RUN_GAP_MS,
  isEveryFiveMinutes,
  oneShotLead,
  recurringDelay,
} from "./jitter.ts";

export const MAX_SCHEDULED_TASKS = 50;
export const TASK_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const MIN_WAKEUP_SECONDS = 60;
export const MAX_WAKEUP_SECONDS = 3600;
/** CLAUDE_CODE_LOOP_KEEPALIVE: the extra iteration's delay ("about 20 minutes later"). */
export const KEEPALIVE_DELAY_SECONDS = 20 * 60;
/** The longest prompt kept for a task; longer ones are refused. */
export const MAX_PROMPT_CHARS = 20_000;
/** How many skipped runs are walked past before jumping straight to the next one from now. */
const MAX_SKIPPED_RUNS = 100_000;

/** Shown in place of the prompt for a bare `/loop`: the text is read again at each run. */
export const DEFAULT_LOOP_PROMPT_LABEL = "(the default loop prompt)";

export class ScheduleError extends Error {
  override name = "ScheduleError";
}

interface Entry {
  id: string;
  cron: Cron | null;
  prompt: string;
  /**
   * Phase 6, milestone 6 (last check): the prompt is the person's own words, as they gave them to
   * `/loop`. Never a task the model made, a bare `/loop`'s file, or a prompt ScheduleWakeup wrote.
   */
  persons: boolean;
  /** A bare `/loop`: the prompt is the default loop prompt, read at each run. */
  defaultPrompt: boolean;
  recurring: boolean;
  loop: LoopKind | null;
  createdAt: number;
  /** The run a recurring or one-shot cron task is planned for, before jitter. */
  slot: number | null;
  nextFireAt: number;
  lastFiredAt: number | null;
  fireCount: number;
  expiresAt: number | null;
  reason: string | null;
  humanSchedule: string;
}

/** The self-paced loop of the session, while it runs. */
interface SelfPacedLoop {
  id: string;
  prompt: string;
  /** The prompt the person gave `/loop`; null for a bare one. */
  given: string | null;
  defaultPrompt: boolean;
  startedAt: number;
  expiresAt: number;
  /** Iterations started, the first (the `/loop` turn itself) included. */
  iterations: number;
  /** The model asked for the next iteration (or to stop) during the current one. */
  answered: boolean;
  /** CLAUDE_CODE_LOOP_KEEPALIVE's one extra iteration has been used. */
  keptAlive: boolean;
}

export interface NewTask {
  cron: string;
  prompt: string;
  recurring: boolean;
  loop?: LoopKind | null;
  defaultPrompt?: boolean;
  /** The person's own words (`/loop` with a prompt); absent or false for the model's. */
  persons?: boolean;
}

export interface WakeupRequest {
  delaySeconds: number;
  reason: string | null;
  prompt: string | null;
}

export interface WakeupResult {
  id: string;
  scheduledFor: number;
  clampedDelaySeconds: number;
  wasClamped: boolean;
}

/** What firing a due task means for the turn it starts. */
export interface Firing {
  id: string;
  prompt: string;
  defaultPrompt: boolean;
  humanSchedule: string;
  loop: LoopKind | null;
  recurring: boolean;
  /** Set when this was the task's last run: it expired, or was one-shot. */
  last: boolean;
  /** The prompt is the person's own words, as they gave them (`Entry.persons`). */
  persons: boolean;
  /** For a recurring task that goes on: when it runs next. */
  nextFireAt: number | null;
  expiresAt: number | null;
}

export interface RestoreOutcome {
  restored: number;
  /** Why tasks were left behind, for the person. */
  dropped: string[];
}

export interface SchedulesOptions {
  zone?: Zone;
  /** New task ids; default 8 random hex characters. */
  newId?: () => string;
}

export class SessionSchedules {
  readonly #zone: Zone;
  readonly #newId: () => string;
  readonly #entries = new Map<string, Entry>();
  #loop: SelfPacedLoop | null = null;

  constructor(options: SchedulesOptions = {}) {
    this.#zone = options.zone ?? LOCAL_ZONE;
    this.#newId = options.newId ?? (() => randomBytes(4).toString("hex"));
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The self-paced loop's id while one runs. */
  get selfPacedLoop(): string | null {
    return this.#loop?.id ?? null;
  }

  #id(): string {
    for (let i = 0; i < 20; i++) {
      const id = this.#newId();
      if (!this.#entries.has(id) && id !== this.#loop?.id) return id;
    }
    throw new ScheduleError("Could not make a new task id.");
  }

  /** Places taken: the tasks, and a self-paced loop between iterations (it keeps its place). */
  get #held(): number {
    const loop = this.#loop;
    return this.#entries.size + (loop !== null && !this.#entries.has(loop.id) ? 1 : 0);
  }

  #roomForOne(): void {
    if (this.#held >= MAX_SCHEDULED_TASKS) {
      throw new ScheduleError(
        `This session already has ${MAX_SCHEDULED_TASKS} scheduled tasks, the most it can hold. Delete one with CronDelete first.`,
      );
    }
  }

  /** Schedules a cron task. Throws ScheduleError (or CronError) with a message for the model. */
  add(task: NewTask, now: number): ScheduledTask {
    const cron = parseCron(task.cron);
    const prompt = task.prompt.trim();
    if (prompt === "" && task.defaultPrompt !== true)
      throw new ScheduleError("The prompt is empty.");
    // Only a bare `/loop` the person typed runs the default loop prompt (loop.md).
    if (task.defaultPrompt !== true && prompt === DEFAULT_LOOP_PROMPT_LABEL) {
      throw new ScheduleError(
        `"${DEFAULT_LOOP_PROMPT_LABEL}" is the name dawg shows for a bare /loop, not a prompt: write out what should run.`,
      );
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new ScheduleError(
        `The prompt is longer than ${MAX_PROMPT_CHARS.toLocaleString("en-US")} characters.`,
      );
    }
    this.#roomForOne();
    const id = this.#id();
    const entry: Entry = {
      id,
      cron,
      prompt: task.defaultPrompt === true ? DEFAULT_LOOP_PROMPT_LABEL : prompt,
      persons: task.persons === true && task.defaultPrompt !== true,
      defaultPrompt: task.defaultPrompt === true,
      recurring: task.recurring,
      loop: task.loop ?? null,
      createdAt: now,
      slot: null,
      nextFireAt: now,
      lastFiredAt: null,
      fireCount: 0,
      expiresAt: task.recurring ? now + TASK_MAX_AGE_MS : null,
      reason: null,
      humanSchedule: "",
    };
    if (!this.#planFirst(entry, now)) {
      throw new CronError(`"${cron.source}" never fires in the next few years.`);
    }
    if (pastExpiry(entry)) {
      throw new ScheduleError(
        `"${cron.source}" first runs after the 30-day limit for recurring tasks, so it would never run. Schedule it once (recurring: false) instead.`,
      );
    }
    this.#entries.set(id, entry);
    return this.#view(entry);
  }

  /** Whether a task runs the default loop prompt (a bare `/loop`), read at each run. */
  isDefaultPrompt(id: string): boolean {
    return this.#entries.get(id)?.defaultPrompt === true;
  }

  /**
   * Drops what has reached the 30-day limit by `now` without running it again, the self-paced
   * loop included. The ids dropped, so the person can be told.
   */
  expire(now: number): string[] {
    const gone: string[] = [];
    for (const entry of [...this.#entries.values()]) {
      if (entry.expiresAt !== null && now > entry.expiresAt) {
        this.#entries.delete(entry.id);
        gone.push(entry.id);
      }
    }
    const loop = this.#loop;
    if (loop !== null && now > loop.expiresAt) {
      this.#entries.delete(loop.id);
      this.#loop = null;
      if (!gone.includes(loop.id)) gone.push(loop.id);
    }
    return gone;
  }

  /** Plans a new or restored task's first run after `now`. False when it never fires. */
  #planFirst(entry: Entry, now: number): boolean {
    return planFirstRun(entry, now, this.#zone);
  }

  /** Plans a recurring task's next run after one at `now`, skipping runs already missed. */
  #planNext(entry: Entry, now: number): boolean {
    return planNextRun(entry, now, this.#zone);
  }

  /** Cancels a task (a self-paced loop's wakeup ends the loop). False when there was none. */
  delete(id: string): boolean {
    const had = this.#entries.delete(id);
    if (this.#loop?.id === id) {
      this.#loop = null;
      return true;
    }
    return had;
  }

  /** Every task, oldest first. */
  list(): ScheduledTask[] {
    return [...this.#entries.values()]
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map((e) => this.#view(e));
  }

  get(id: string): ScheduledTask | null {
    const entry = this.#entries.get(id);
    return entry === undefined ? null : this.#view(entry);
  }

  /** The task due soonest at `now`, if any is. */
  due(now: number): ScheduledTask | null {
    let best: Entry | null = null;
    for (const entry of this.#entries.values()) {
      if (entry.nextFireAt > now) continue;
      if (best === null || entry.nextFireAt < best.nextFireAt) best = entry;
    }
    return best === null ? null : this.#view(best);
  }

  /** When the next task is due; null when none is scheduled. */
  nextDue(): number | null {
    let next: number | null = null;
    for (const entry of this.#entries.values()) {
      if (next === null || entry.nextFireAt < next) next = entry.nextFireAt;
    }
    return next;
  }

  /**
   * Records that a due task fired at `now`: a one-shot task (or a wakeup) goes, as does a
   * recurring one past its expiry; any other moves to its next run. Null for an unknown id.
   */
  fire(id: string, now: number): Firing | null {
    const entry = this.#entries.get(id);
    if (entry === undefined) return null;
    entry.fireCount += 1;
    entry.lastFiredAt = now;
    let last = !entry.recurring;
    if (entry.recurring) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) last = true;
      else if (!this.#planNext(entry, now)) last = true;
      // No run after the 30-day limit: when the next would be, this one is the last.
      else if (pastExpiry(entry)) last = true;
    }
    if (last) this.#entries.delete(id);
    if (entry.loop === "self-paced" && this.#loop?.id === id) {
      this.#loop.iterations += 1;
      this.#loop.answered = false;
    }
    return {
      id,
      prompt: entry.prompt,
      defaultPrompt: entry.defaultPrompt,
      humanSchedule: entry.humanSchedule,
      loop: entry.loop,
      recurring: entry.recurring,
      last,
      persons: entry.persons && !entry.defaultPrompt,
      nextFireAt: last ? null : entry.nextFireAt,
      expiresAt: entry.expiresAt,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Self-paced loops
  // -------------------------------------------------------------------------------------------

  /**
   * Starts a self-paced loop whose first iteration runs now. One at a time: a new one replaces
   * the last (its pending wakeup is cancelled). Returns the loop's id and the one it replaced.
   */
  startSelfPaced(
    input: { prompt: string | null },
    now: number,
  ): { id: string; replaced: string | null } {
    const replaced = this.#loop?.id ?? null;
    if (replaced !== null) this.#entries.delete(replaced);
    else this.#roomForOne();
    const id = this.#id();
    const prompt = input.prompt?.trim() ?? "";
    this.#loop = {
      id,
      prompt: prompt === "" ? DEFAULT_LOOP_PROMPT_LABEL : prompt,
      given: prompt === "" ? null : prompt,
      defaultPrompt: prompt === "",
      startedAt: now,
      expiresAt: now + TASK_MAX_AGE_MS,
      iterations: 1,
      answered: false,
      keptAlive: false,
    };
    return { id, replaced };
  }

  /** Schedules the self-paced loop's next iteration. Throws ScheduleError when none runs. */
  wakeup(request: WakeupRequest, now: number): WakeupResult {
    const loop = this.#loop;
    if (loop === null) {
      throw new ScheduleError(
        "No self-paced loop is running in this session, so there is nothing to wake. Use CronCreate for a one-off reminder.",
      );
    }
    if (now >= loop.expiresAt) {
      this.#entries.delete(loop.id);
      this.#loop = null;
      throw new ScheduleError("The loop has run for 30 days, its limit, and has ended.");
    }
    const asked = Number.isFinite(request.delaySeconds) ? Math.round(request.delaySeconds) : 0;
    const clamped = Math.min(MAX_WAKEUP_SECONDS, Math.max(MIN_WAKEUP_SECONDS, asked));
    loop.answered = true;
    const prompt = request.prompt?.trim();
    if (
      prompt !== undefined &&
      prompt !== "" &&
      prompt !== DEFAULT_LOOP_PROMPT_LABEL &&
      prompt.length <= MAX_PROMPT_CHARS
    ) {
      loop.prompt = prompt;
      loop.defaultPrompt = false;
    }
    if (!this.#scheduleWakeup(loop, now, clamped, request.reason)) {
      this.#entries.delete(loop.id);
      this.#loop = null;
      throw new ScheduleError(
        "That would be after the loop's 30-day limit, so the loop has ended instead.",
      );
    }
    const entry = this.#entries.get(loop.id) as Entry;
    return {
      id: loop.id,
      scheduledFor: entry.nextFireAt,
      clampedDelaySeconds: clamped,
      wasClamped: clamped !== asked,
    };
  }

  /**
   * Plans the loop's next iteration. False, with nothing planned, when it would come after the
   * loop's 30-day limit. Never takes a 51st place: the loop has held its own since it started.
   */
  #scheduleWakeup(
    loop: SelfPacedLoop,
    now: number,
    seconds: number,
    reason: string | null,
  ): boolean {
    const slot = now + seconds * 1000;
    const existing = this.#entries.get(loop.id);
    if (existing === undefined && this.#entries.size >= MAX_SCHEDULED_TASKS) {
      throw new ScheduleError(
        `This session already has ${MAX_SCHEDULED_TASKS} scheduled tasks, the most it can hold. Delete one with CronDelete first.`,
      );
    }
    const entry: Entry = {
      id: loop.id,
      cron: null,
      prompt: loop.prompt,
      // The person's only while it is exactly what they gave: ScheduleWakeup's prompt is the model's.
      persons: loop.given !== null && loop.prompt === loop.given && !loop.defaultPrompt,
      defaultPrompt: loop.defaultPrompt,
      recurring: false,
      loop: "self-paced",
      createdAt: loop.startedAt,
      slot,
      nextFireAt: Math.max(
        now,
        slot - oneShotLead(slot, `${loop.id}:${loop.iterations}`, this.#zone),
      ),
      lastFiredAt: existing?.lastFiredAt ?? null,
      fireCount: loop.iterations - 1,
      expiresAt: loop.expiresAt,
      reason,
      humanSchedule: `in ${waitText(seconds)} (self-paced)`,
    };
    if (pastExpiry(entry)) return false;
    this.#entries.set(loop.id, entry);
    return true;
  }

  /**
   * Ends the self-paced loop and cancels its pending wakeup (ScheduleWakeup's `stop`, Esc or
   * Ctrl+C at an empty prompt). How many wakeups were cancelled; 0 when no loop ran.
   */
  stopSelfPaced(): { stopped: boolean; cancelledWakeups: number } {
    const loop = this.#loop;
    if (loop === null) return { stopped: false, cancelledWakeups: 0 };
    loop.answered = true;
    const cancelled = this.#entries.delete(loop.id) ? 1 : 0;
    this.#loop = null;
    return { stopped: true, cancelledWakeups: cancelled };
  }

  /** Whether a self-paced loop is waiting for its next iteration. */
  get wakeupPending(): boolean {
    return this.#loop !== null && this.#entries.has(this.#loop.id);
  }

  /**
   * An iteration of the self-paced loop ended. When the model scheduled nothing the loop ends,
   * except that `keepalive` (CLAUDE_CODE_LOOP_KEEPALIVE) gives the second or a later iteration
   * one extra run about 20 minutes on. Says what happened, for the person.
   */
  iterationEnded(
    loopId: string,
    now: number,
    keepalive: boolean,
  ): "continues" | "kept-alive" | "ended" | "none" {
    const loop = this.#loop;
    if (loop === null || loop.id !== loopId) return "none";
    if (loop.answered && this.#entries.has(loop.id)) return "continues";
    if (
      keepalive &&
      loop.iterations >= 2 &&
      !loop.keptAlive &&
      this.#keepAlive(loop, now, KEEPALIVE_DELAY_SECONDS)
    ) {
      return "kept-alive";
    }
    this.#entries.delete(loop.id);
    this.#loop = null;
    return "ended";
  }

  /** CLAUDE_CODE_LOOP_KEEPALIVE's extra iteration; false when it cannot be planned. */
  #keepAlive(loop: SelfPacedLoop, now: number, seconds: number): boolean {
    try {
      if (!this.#scheduleWakeup(loop, now, seconds, "kept alive once (CLAUDE_CODE_LOOP_KEEPALIVE)"))
        return false;
    } catch {
      return false;
    }
    loop.keptAlive = true;
    return true;
  }

  // -------------------------------------------------------------------------------------------
  // Resume
  // -------------------------------------------------------------------------------------------

  /**
   * Brings back the tasks a session had when it last ran, from its stored state. Leaves out
   * expired recurring tasks, one-shot tasks whose time has passed, and self-paced wakeups; a
   * recurring task's next run is the first one after `now` (missed runs are not made up).
   */
  restore(tasks: readonly ScheduledTask[], now: number): RestoreOutcome {
    const dropped: string[] = [];
    let restored = 0;
    for (const task of tasks) {
      if (this.#entries.has(task.id) || this.#entries.size >= MAX_SCHEDULED_TASKS) continue;
      if (task.loop === "self-paced") {
        dropped.push(
          `The self-paced loop ${task.id} did not come back with the session: run /loop again to restart it.`,
        );
        continue;
      }
      if (task.cron === null) continue;
      if (!task.recurring && task.nextFireAt <= now) {
        dropped.push(
          `The one-shot task ${task.id} was due while the session was closed, so it did not run.`,
        );
        continue;
      }
      if (task.recurring && task.expiresAt !== null && task.expiresAt <= now) {
        dropped.push(`The recurring task ${task.id} expired while the session was closed.`);
        continue;
      }
      let cron: Cron;
      try {
        cron = parseCron(task.cron);
      } catch {
        continue;
      }
      // Only the stored flag makes a run read loop.md, never the prompt's text.
      const defaultPrompt = task.defaultPrompt === true;
      const entry: Entry = {
        id: task.id,
        cron,
        prompt: task.prompt,
        // Only `/loop` makes a fixed loop, and nothing changes its prompt after.
        persons: task.loop === "fixed" && !defaultPrompt,
        defaultPrompt,
        recurring: task.recurring,
        loop: task.loop,
        createdAt: task.createdAt,
        slot: null,
        nextFireAt: task.nextFireAt,
        lastFiredAt: task.lastFiredAt,
        fireCount: task.fireCount,
        expiresAt: task.expiresAt,
        reason: null,
        humanSchedule: task.humanSchedule,
      };
      if (task.recurring) {
        if (!this.#planFirst(entry, now)) continue;
        if (pastExpiry(entry)) {
          dropped.push(
            `The recurring task ${task.id} reaches its 30-day limit before its next run, so it has ended.`,
          );
          continue;
        }
      } else {
        // A one-shot task keeps its time; its schedule's words are kept as they were.
        entry.slot = task.nextFireAt;
      }
      this.#entries.set(entry.id, entry);
      restored += 1;
    }
    return { restored, dropped };
  }

  #view(entry: Entry): ScheduledTask {
    return {
      id: entry.id,
      cron: entry.cron?.source ?? null,
      humanSchedule: entry.humanSchedule,
      prompt: entry.prompt,
      recurring: entry.recurring,
      loop: entry.loop,
      createdAt: entry.createdAt,
      nextFireAt: entry.nextFireAt,
      lastFiredAt: entry.lastFiredAt,
      fireCount: entry.fireCount,
      expiresAt: entry.expiresAt,
      reason: entry.reason,
      ...(entry.defaultPrompt ? { defaultPrompt: true } : {}),
    };
  }
}

/** Whether a task's next run would come after its 30-day limit. */
export function pastExpiry(entry: { expiresAt: number | null; nextFireAt: number }): boolean {
  return entry.expiresAt !== null && entry.nextFireAt > entry.expiresAt;
}

/**
 * What planning a cron task's runs reads and sets. Shared with durable tasks (./durable.ts),
 * which keep the same fields on disk (round 8).
 */
export interface PlannedRun {
  id: string;
  cron: Cron | null;
  recurring: boolean;
  /** The run it is planned for, before jitter. */
  slot: number | null;
  nextFireAt: number;
  humanSchedule: string;
}

/** Plans a new or restored task's first run after `now`. False when it never fires. */
export function planFirstRun(entry: PlannedRun, now: number, zone: Zone): boolean {
  const cron = entry.cron as Cron;
  const slot = nextFire(cron, now, zone);
  if (slot === null) return false;
  if (!entry.recurring) {
    entry.slot = slot;
    entry.nextFireAt = Math.max(slot - oneShotLead(slot, entry.id, zone), now);
  } else if (isEveryFiveMinutes(cron)) {
    entry.slot = null;
    const early = slot - FIVE_MINUTE_LEAD_MS;
    entry.nextFireAt = early > now ? early : slot;
  } else {
    entry.slot = slot;
    entry.nextFireAt = slot + recurringDelay(cron, slot, entry.id, zone);
  }
  entry.humanSchedule = describeCron(cron, entry.recurring, entry.slot ?? slot, zone);
  return true;
}

/** Plans a recurring task's next run after one at `now`, skipping runs already missed. */
export function planNextRun(entry: PlannedRun, now: number, zone: Zone): boolean {
  const cron = entry.cron as Cron;
  if (isEveryFiveMinutes(cron)) {
    entry.nextFireAt = now + FIVE_MINUTE_RUN_GAP_MS;
    return true;
  }
  let slot = entry.slot ?? now;
  for (let i = 0; i < MAX_SKIPPED_RUNS; i++) {
    const next = nextFire(cron, slot, zone);
    if (next === null) return false;
    slot = next;
    const at = slot + recurringDelay(cron, slot, entry.id, zone);
    if (at > now) {
      entry.slot = slot;
      entry.nextFireAt = at;
      return true;
    }
  }
  // Asleep for very long: start again from now.
  const next = nextFire(cron, now, zone);
  if (next === null) return false;
  entry.slot = next;
  entry.nextFireAt = next + recurringDelay(cron, next, entry.id, zone);
  return true;
}

/** "5 minutes", "1 hour", "90 seconds". */
export function waitText(seconds: number): string {
  if (seconds % 3600 === 0) return seconds === 3600 ? "1 hour" : `${seconds / 3600} hours`;
  if (seconds % 60 === 0) return seconds === 60 ? "1 minute" : `${seconds / 60} minutes`;
  if (seconds < 120) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 6) / 10;
  return `${minutes} minutes`;
}
