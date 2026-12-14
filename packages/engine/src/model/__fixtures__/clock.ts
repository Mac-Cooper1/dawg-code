/** Phase 6, milestone 10: time a test moves by hand, for everything that waits on the gate's clock. */
import type { GateClock } from "../gate.ts";

export class FakeClock implements GateClock {
  #now = 1_000;
  #next = 0;
  readonly #timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.#now;
  }

  after(ms: number, fn: () => void): () => void {
    this.#next += 1;
    const id = this.#next;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return () => {
      this.#timers.delete(id);
    };
  }

  /** Timers set and neither fired nor cancelled. */
  get timers(): number {
    return this.#timers.size;
  }

  /** Moves time forward, firing each timer at its own moment, in order. */
  advance(ms: number): void {
    const end = this.#now + ms;
    while (true) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.#timers) {
        if (entry[1].at <= end && (next === null || entry[1].at < next[1].at)) next = entry;
      }
      if (next === null) break;
      this.#timers.delete(next[0]);
      this.#now = Math.max(this.#now, next[1].at);
      next[1].fn();
    }
    this.#now = end;
  }
}
