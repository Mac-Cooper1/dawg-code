/**
 * Round 8: noticing a workflow agent that has stalled (workflows page, "When an agent stalls and
 * restarts"). An agent whose output stops arriving for its stall window is stopped and started
 * again from the same task, by the run (./run.ts); this file only decides when that window has
 * gone by.
 *
 * What counts as the agent making progress is dawg's choice, made for local models. The clock
 * runs only while a reply is being written: from the first part of a reply to the reply's end.
 * - Any part of a reply arriving starts the window again: text, reasoning, or a tool call's
 *   arguments as they stream (the session tells of those through `watchStream`, since no event
 *   carries them).
 * - A request whose first output has not come yet is not timed. That is what keeps a healthy agent
 *   on a slow local model from being restarted: reading a long prompt, or waiting for a free slot
 *   on a shared server, can take minutes before the first token. A request that sends nothing at
 *   all is not left hanging: the model client's own idle watchdog ends it, and the agent's reply
 *   counts as lost (also a reason to start it again).
 * - Nothing between replies is timed (review, round 8): a turn's setup before its first request,
 *   its tools (and their permission prompts), compactions, and its Stop and SubagentStop hooks
 *   after the last reply. Each of those has limits of its own.
 * - Nor while the agent is queued for a seat, before it starts, or after it ends.
 *
 * The window is the call's `stallMs`, else `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS` (the process's
 * environment, then the settings' `env`), else the documented ten minutes.
 */

/** The documented default stall window: ten minutes. */
export const DEFAULT_STALL_MS = 600_000;
export const STALL_VARIABLE = "CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS";
/** The shortest window dawg uses; a shorter `stallMs` is raised to it. */
export const MIN_STALL_MS = 1_000;
/** The longest a timer can wait. */
export const MAX_STALL_MS = 2_147_483_647;
/** The documented most attempts an agent gets: the first and five restarts. */
export const MAX_ATTEMPTS = 6;

/** What an agent's session tells its run while it works. */
export type AgentPulse =
  /** A model request went out; its first output has not come. */
  | { kind: "request" }
  /** Part of the model's reply arrived. */
  | { kind: "output" }
  /** The reply ended, however it ended: nothing after it is timed until the next request. */
  | { kind: "ended" }
  /** One of its tool calls started or ended. */
  | { kind: "tool"; id: string; running: boolean }
  /** Its conversation is being compacted, or that ended. */
  | { kind: "compaction"; running: boolean };

/** Time, made replaceable for tests. */
export interface StallClock {
  now(): number;
  /** Calls `fn` after `ms`; returns a function that cancels it. */
  after(ms: number, fn: () => void): () => void;
}

export const realClock: StallClock = {
  now: () => Date.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** The window from the environment: the variable when it is a whole number of milliseconds. */
export function stallWindow(...envs: Array<Record<string, string | undefined> | undefined>): {
  ms: number;
  problem: string | null;
} {
  for (const env of envs) {
    const raw = (env?.[STALL_VARIABLE] ?? "").trim();
    if (raw === "") continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      return {
        ms: DEFAULT_STALL_MS,
        problem: `${STALL_VARIABLE} must be a whole number of milliseconds, so "${raw.slice(0, 40)}" was ignored and agents get the default ten minutes.`,
      };
    }
    return { ms: clampWindow(n), problem: null };
  }
  return { ms: DEFAULT_STALL_MS, problem: null };
}

export function clampWindow(ms: number): number {
  return Math.min(MAX_STALL_MS, Math.max(MIN_STALL_MS, Math.round(ms)));
}

/** One attempt's watchdog. `onStall` is called at most once. */
export class StallWatch {
  readonly #windowMs: number;
  readonly #clock: StallClock;
  readonly #onStall: () => void;
  #running = false;
  /** A request is out and its reply has not ended. */
  #streaming = false;
  /** That request's first output has not come yet. */
  #reading = false;
  #compacting = false;
  readonly #tools = new Set<string>();
  /** When the clock last started from zero. */
  #since = 0;
  #cancel: (() => void) | null = null;
  #done = false;

  constructor(windowMs: number, clock: StallClock, onStall: () => void) {
    this.#windowMs = windowMs;
    this.#clock = clock;
    this.#onStall = onStall;
  }

  /** Whether the window is running down now. */
  get counting(): boolean {
    return (
      !this.#done &&
      this.#running &&
      this.#streaming &&
      !this.#reading &&
      !this.#compacting &&
      this.#tools.size === 0
    );
  }

  /** The agent started working (true) or went back to waiting for a seat (false). */
  running(on: boolean): void {
    if (this.#running === on) return;
    this.#running = on;
    this.#reset();
  }

  pulse(pulse: AgentPulse): void {
    if (this.#done) return;
    switch (pulse.kind) {
      case "request":
        // A new request means the last reply's tool calls are all done.
        this.#streaming = true;
        this.#reading = true;
        this.#tools.clear();
        break;
      case "output":
        this.#reading = false;
        break;
      case "ended":
        this.#streaming = false;
        this.#reading = false;
        break;
      case "tool":
        if (pulse.running) this.#tools.add(pulse.id);
        else this.#tools.delete(pulse.id);
        break;
      case "compaction":
        this.#compacting = pulse.running;
        break;
    }
    this.#reset();
  }

  /** The attempt ended: nothing more is watched. */
  stop(): void {
    this.#done = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  /**
   * Starts the window again from now. One timer at a time: it is not set again for each part of
   * a reply, only checked when it fires, so a fast stream costs nothing.
   */
  #reset(): void {
    this.#since = this.#clock.now();
    if (!this.counting) {
      this.#cancel?.();
      this.#cancel = null;
      return;
    }
    if (this.#cancel === null) this.#arm(this.#windowMs);
  }

  #arm(ms: number): void {
    this.#cancel = this.#clock.after(ms, () => {
      this.#cancel = null;
      if (!this.counting) return;
      const quiet = this.#clock.now() - this.#since;
      if (quiet < this.#windowMs) {
        this.#arm(this.#windowMs - quiet);
        return;
      }
      this.#done = true;
      this.#onStall();
    });
  }
}
