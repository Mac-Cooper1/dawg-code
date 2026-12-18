/**
 * The person's limits on a dawg's runs (Phase 6, milestone 12; the spec's "Budgets"), and what
 * measures a run against them.
 *
 * - **Whose limit.** A dawg's own (`budgets` in its record), else the Dawgs settings' default,
 *   else dawg-code's (`DAWG_RUN_BUDGETS`). The wait for an answer falls back to the engine's
 *   (`limits.handoffWaitMs`), the same one handoffs wait by.
 * - **Minutes** count only work: a run's time while its turn is at work and has the model. Time in
 *   line for the model (the person's coding comes first, milestone 10) and time an ask waits on the
 *   person are left out. Measured on the engine's clock, so a test moves it.
 * - **Tokens** are the run's session's totals: prompt tokens read plus tokens written, the cached
 *   ones free. A reply the person's work stopped (preempted) is in no total, and counts for nothing.
 * - **A day** is the local day of the engine's clock. Its runs and minutes are read back from the
 *   dawg's activity (./activity.ts), whichever process ran them.
 * - **The home** is measured before and after each run: what its files hold on disk, walked
 *   without following a link, bounded in entries and time. The same walk says which files changed.
 */
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import {
  DAWG_RUN_BUDGETS,
  DAWG_RUN_LIMITS,
  type DawgRunLimit,
  type DawgSettings,
  visibleText,
} from "@dawg/protocol";
import type { LoggedEvent } from "../runtime/event-log.ts";
import type { SessionRuntime } from "../runtime/session.ts";
import type { DawgRecord } from "./record.ts";

/** Every limit on one dawg's runs, as it holds now. */
export interface RunBudgets {
  minutesPerRun: number;
  tokensPerRun: number;
  minutesPerDay: number;
  runsPerDay: number;
  homeBytes: number;
  /** How long an ask waits for the person, in milliseconds. */
  askWaitMs: number;
}

/** A dawg's limits: its own, else the settings' defaults, else dawg-code's. */
export function budgetsOf(
  record: DawgRecord,
  settings: Pick<DawgSettings, "budgets">,
  askWaitMs: number,
): RunBudgets {
  const own = record.budgets;
  const defaults = settings.budgets ?? {};
  const pick = (name: Exclude<keyof RunBudgets, "askWaitMs">) =>
    own[name] ?? defaults[name] ?? DAWG_RUN_BUDGETS[name];
  const minutes = own.askWaitMinutes ?? defaults.askWaitMinutes;
  return {
    minutesPerRun: pick("minutesPerRun"),
    tokensPerRun: pick("tokensPerRun"),
    minutesPerDay: pick("minutesPerDay"),
    runsPerDay: pick("runsPerDay"),
    homeBytes: pick("homeBytes"),
    askWaitMs: minutes === undefined ? askWaitMs : minutes * 60_000,
  };
}

/** How often a run at work is looked at between its events. */
export const METER_TICK_MS = 1000;

type StatusPayload = { status: string; queuePosition?: number | null };
type UsagePayload = {
  usage: { totals: { promptTokens: number; completionTokens: number; cachedTokens: number } };
};

/**
 * Measures one run's work and tokens as its session's events come, and says once when either
 * passes its limit. The run's turn is the runner's to interrupt.
 *
 * Review: time is work while the turn works with the model and no ask of it waits on the person
 * (raised in the run, or in the chat that started its chain), and also whenever work it started
 * goes on beside the turn (a background command, a subagent, a workflow), an ask waiting or not.
 */
export class RunMeter {
  readonly #session: MeteredSession;
  readonly #now: () => number;
  readonly #limits: { workMs: number; tokens: number; dayLeftMs: number };
  readonly #onLimit: (limit: DawgRunLimit) => void;
  readonly #stops: (() => void)[];
  readonly #timer: ReturnType<typeof setInterval>;
  #workMs: number;
  #tokens = 0;
  #status = "idle";
  #queued = false;
  /** Since when it has been at work, or null while it is not. */
  #since: number | null = null;
  #limit: DawgRunLimit | null = null;

  constructor(
    session: MeteredSession,
    input: {
      now: () => number;
      /** The run's limits: its minutes and tokens, and what the day has left. */
      limits: { workMs: number; tokens: number; dayLeftMs: number };
      /** Work done before (a run carried on after a restart). */
      workMs?: number;
      onLimit: (limit: DawgRunLimit) => void;
      tickMs?: number;
    },
  ) {
    this.#session = session;
    this.#now = input.now;
    this.#limits = input.limits;
    this.#onLimit = input.onLimit;
    this.#workMs = input.workMs ?? 0;
    this.#status = session.status;
    this.#stops = [
      session.subscribe((event) => this.#heard(event)),
      session.onAsking(() => this.#look()),
    ];
    this.#timer = setInterval(() => this.#look(), input.tickMs ?? METER_TICK_MS);
    this.#timer.unref?.();
    this.#settle(this.#working());
  }

  /** Milliseconds of work so far. */
  get workMs(): number {
    return this.#workMs + (this.#since === null ? 0 : Math.max(0, this.#now() - this.#since));
  }

  get tokens(): number {
    return this.#tokens;
  }

  /** The limit it passed, or null. */
  get limit(): DawgRunLimit | null {
    return this.#limit;
  }

  /** Stops measuring. What was measured stays. */
  stop(): void {
    this.#settle(false);
    for (const stop of this.#stops) stop();
    clearInterval(this.#timer);
  }

  #heard(event: LoggedEvent): void {
    if (event.event === "session.status") {
      const { status, queuePosition } = event.payload as unknown as StatusPayload;
      this.#status = status;
      this.#queued = (queuePosition ?? null) !== null;
    } else if (event.event === "usage.updated") {
      const { totals } = (event.payload as unknown as UsagePayload).usage;
      this.#tokens =
        Math.max(0, totals.promptTokens - totals.cachedTokens) + totals.completionTokens;
    }
    this.#look();
  }

  #working(): boolean {
    const session = this.#session;
    if (session.workingBeside) return true;
    return this.#status === "working" && !this.#queued && !session.asking;
  }

  #look(): void {
    this.#settle(this.#working());
    this.#check();
  }

  /** Counts the work since the last look, and whether it works from now on. */
  #settle(working: boolean): void {
    const now = this.#now();
    if (this.#since !== null) this.#workMs += Math.max(0, now - this.#since);
    this.#since = working ? now : null;
  }

  #check(): void {
    if (this.#limit !== null) return;
    const limits = this.#limits;
    const workMs = this.workMs;
    const limit: DawgRunLimit | null =
      this.#tokens > limits.tokens
        ? "tokensPerRun"
        : workMs > limits.workMs
          ? "minutesPerRun"
          : workMs > limits.dayLeftMs
            ? "minutesPerDay"
            : null;
    if (limit === null) return;
    this.#limit = limit;
    this.#onLimit(limit);
  }
}

/** What a meter reads of a run's session. */
export type MeteredSession = Pick<
  SessionRuntime,
  "subscribe" | "onAsking" | "status" | "asking" | "workingBeside"
>;

/** What a home holds, as one walk found it. */
export interface HomeMeasure {
  /** Bytes on disk: each file's blocks, links and folders included. */
  bytes: number;
  /** Each file by its path in the home, with what changes when it does. */
  files: Map<string, string>;
  /** False when the walk stopped at a limit: `bytes` is then at least this, and `files` partial. */
  complete: boolean;
  /**
   * Milestone 17: each entry at the top of the home, with what it and all it holds take on disk,
   * for the Workspace view. Together they are `bytes`.
   */
  tops?: Map<string, TopEntry>;
}

/** One entry at the top of a home, as a walk found it. */
export interface TopEntry {
  kind: "file" | "folder" | "link" | "other";
  bytes: number;
}

/** How far a walk of a home goes. */
export const HOME_WALK = { entries: 200_000, ms: 60_000 } as const;

/**
 * Walks a home without following a link: what its files hold on disk, and each one's size and
 * time. A folder swapped for something else while it is read is left out. Never throws.
 */
export async function measureHome(
  home: string,
  limits: { entries: number; ms: number } = HOME_WALK,
): Promise<HomeMeasure> {
  const files = new Map<string, string>();
  const tops = new Map<string, TopEntry>();
  const started = Date.now();
  let bytes = 0;
  let entries = 0;
  let complete = true;
  const folders = [""];
  try {
    const top = await lstat(home);
    if (!top.isDirectory()) return { bytes: 0, files, complete: true, tops };
  } catch {
    return { bytes: 0, files, complete: true, tops };
  }
  while (folders.length > 0) {
    if (entries >= limits.entries || Date.now() - started > limits.ms) {
      complete = false;
      break;
    }
    const relative = folders.pop() as string;
    const folder = path.join(home, relative);
    const before = await lstat(folder).catch(() => null);
    if (before === null || !before.isDirectory()) continue;
    const names = await readdir(folder).catch(() => [] as string[]);
    const after = await lstat(folder).catch(() => null);
    // Swapped for a link or another folder meanwhile: what it listed is not the home's.
    if (after === null || !after.isDirectory() || after.ino !== before.ino) continue;
    for (const name of names) {
      entries += 1;
      if (entries > limits.entries) {
        complete = false;
        break;
      }
      const inside = relative === "" ? name : path.join(relative, name);
      const info = await lstat(path.join(home, inside)).catch(() => null);
      if (info === null) continue;
      bytes += info.blocks * 512;
      if (relative === "") {
        const kind = info.isDirectory()
          ? "folder"
          : info.isFile()
            ? "file"
            : info.isSymbolicLink()
              ? "link"
              : "other";
        tops.set(name, { kind, bytes: info.blocks * 512 });
      } else {
        const entry = tops.get(inside.split(path.sep)[0] as string);
        if (entry !== undefined) entry.bytes += info.blocks * 512;
      }
      if (info.isDirectory()) folders.push(inside);
      else files.set(inside, `${info.ino}:${info.size}:${info.mtimeMs}`);
    }
  }
  return { bytes, files, complete, tops };
}

/** The files a run added, changed or removed in its home, by name; null when either walk stopped. */
export function changedFiles(
  before: HomeMeasure | null,
  after: HomeMeasure | null,
): { changed: string[]; more: number } | null {
  if (before === null || after === null || !before.complete || !after.complete) return null;
  const changed: string[] = [];
  for (const [name, stamp] of after.files) if (before.files.get(name) !== stamp) changed.push(name);
  for (const name of before.files.keys()) if (!after.files.has(name)) changed.push(name);
  changed.sort();
  // A file's name is the dawg's to choose: what hides or reorders text in it is written out.
  const named = changed
    .slice(0, DAWG_RUN_LIMITS.files)
    .map((name) => visibleText(name).slice(0, 4096));
  return { changed: named, more: changed.length - named.length };
}
