/** Round 8: a stall clock for tests. */
import type { StallClock } from "../stall.ts";

/** A clock that moves only when told to, firing what falls due on the way. */
export function manualClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: StallClock & { advance(ms: number): void; readonly pending: number } = {
    now: () => now,
    after(ms, fn) {
      seq += 1;
      const id = seq;
      timers.set(id, { at: now + ms, fn });
      return () => {
        timers.delete(id);
      };
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of timers) {
          if (entry[1].at <= end && (next === null || entry[1].at < next[1].at)) next = entry;
        }
        if (next === null) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
    get pending() {
      return timers.size;
    },
  };
  return clock;
}
