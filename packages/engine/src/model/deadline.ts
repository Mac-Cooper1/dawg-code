/**
 * Phase 6, milestone 10: time limits on what asks the model (a hook's prompt or agent, auto
 * mode's check). In a background session such a request may wait for hours while the person works,
 * and a limit that counted the wait would run out before the model was ever asked: a hook that
 * guards a call would then not guard it, for no fault of its own. So a background session's
 * limits start again for as long as was spent waiting, until none of it was.
 */
import type { GateClock } from "./gate.ts";

/** Calls `late` once the time is up. Returns what cancels it. */
export type TimeLimit = (ms: number, late: () => void) => () => void;

/** A foreground session's: time is time. It does not keep the process alive. */
export const timeLimit: TimeLimit = (ms, late) => {
  const timer = setTimeout(late, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * Limits that count only time not spent waiting for the model. `waitedMs` is what was waited so
 * far (`SessionWork.waitedMs`), on the same clock.
 */
export function limitWithoutWaits(clock: GateClock, waitedMs: () => number): TimeLimit {
  return (ms, late) => {
    let counted = waitedMs();
    let cancel = () => {};
    const arm = (delay: number) => {
      cancel = clock.after(delay, () => {
        const waited = waitedMs();
        const more = waited - counted;
        counted = waited;
        if (more > 0) arm(more);
        else late();
      });
    };
    arm(ms);
    return () => cancel();
  };
}
