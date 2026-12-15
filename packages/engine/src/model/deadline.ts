/**
 * Phase 6, milestone 10: time limits on what asks the model (a hook's prompt or agent, auto
 * mode's check, a helper's first word). In a background session its requests may wait for hours
 * while the person works, and be stopped and sent again. A limit that counted that would run out
 * before the model ever had its chance: a hook that guards a call would then not guard it, for no
 * fault of its own. So a background session's limits leave out the time their own requests
 * waited, and the time of replies that were thrown away. What anything else in the session waits
 * for is not left out: the limit is on one thing, and counts that thing's time.
 */
import type { RequestWaits } from "../contracts/model.ts";
import type { GateClock } from "./gate.ts";

export interface Deadline {
  /** Ends the limit; `late` is not called any more. */
  cancel(): void;
  /** What the requests of the limited thing carry, so their waits are left out of its time. */
  readonly waits?: RequestWaits;
}

/** Calls `late` once the time is up. */
export type TimeLimit = (ms: number, late: () => void) => Deadline;

/** A foreground session's: time is time. It does not keep the process alive. */
export const timeLimit: TimeLimit = (ms, late) => {
  const timer = setTimeout(late, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
};

/** The same, for a limit the process has to live to see. */
export const firmTimeLimit: TimeLimit = (ms, late) => {
  const timer = setTimeout(late, ms);
  return { cancel: () => clearTimeout(timer) };
};

/**
 * The time one thing's requests did not get, up to now: their waits, and the replies thrown away.
 * Requests of it that wait at once count once. `outer` is told too: the waits of a check made by
 * a hook's agent are that hook's as well.
 */
export class ModelWaits implements RequestWaits {
  readonly #clock: GateClock;
  readonly #outer: RequestWaits | null;
  /** Waits going on now, and when the first of them began. */
  #open = 0;
  #since = 0;
  /** Times left out so far, apart from each other and in order. */
  readonly #spans: { from: number; to: number }[] = [];

  constructor(clock: GateClock, outer: RequestWaits | null = null) {
    this.#clock = clock;
    this.#outer = outer;
  }

  waiting(): () => void {
    const outer = this.#outer?.waiting();
    if (this.#open === 0) this.#since = this.#clock.now();
    this.#open += 1;
    let over = false;
    return () => {
      if (over) return;
      over = true;
      this.#open -= 1;
      if (this.#open === 0) this.#leaveOut(this.#since);
      outer?.();
    };
  }

  sent(): () => void {
    const outer = this.#outer?.sent();
    const from = this.#clock.now();
    let thrown = false;
    return () => {
      if (thrown) return;
      thrown = true;
      this.#leaveOut(from);
      outer?.();
    };
  }

  get ms(): number {
    let total = 0;
    const open = this.#open === 0 ? Number.POSITIVE_INFINITY : this.#since;
    // A wait going on now may have begun within a time already left out.
    for (const span of this.#spans) total += Math.max(0, Math.min(span.to, open) - span.from);
    return this.#open === 0 ? total : total + this.#clock.now() - this.#since;
  }

  /** Leaves out the time from `from` to now, joined with what it overlaps. */
  #leaveOut(from: number): void {
    let start = from;
    while (true) {
      const last = this.#spans.at(-1);
      if (last === undefined || last.to < start) break;
      start = Math.min(start, last.from);
      this.#spans.pop();
    }
    this.#spans.push({ from: start, to: this.#clock.now() });
  }
}

/** A background session's limits. `outer` is as in `ModelWaits`. */
export function limitWithoutWaits(clock: GateClock, outer: RequestWaits | null = null): TimeLimit {
  return (ms, late) => {
    const waits = new ModelWaits(clock, outer);
    let counted = 0;
    let cancel = () => {};
    const arm = (delay: number) => {
      cancel = clock.after(delay, () => {
        const waited = waits.ms;
        const more = waited - counted;
        counted = waited;
        if (more > 0) arm(more);
        else late();
      });
    };
    arm(ms);
    return { waits, cancel: () => cancel() };
  };
}
