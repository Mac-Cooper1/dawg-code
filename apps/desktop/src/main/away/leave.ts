/**
 * Phase 6, milestone 16 (review): the order things stop in once dawg-code is let go, on every way
 * out (Quit, Quit completely, an update's restart): the dawgs' runs, and only then the models they
 * work on. The other way round, the runner went on without a model: the run at work failed, and
 * every message waiting in an inbox was taken, failed and gone, one after another.
 *
 * A quit is held (`preventDefault`) while these stop, each for a time, so no llama-server outlives
 * the app and no report is lost. **Never while the Mac shuts down, restarts or logs out:** macOS
 * takes a quit that is held as a no, and calls it off. Then nothing is waited for: the engine host
 * is told to end (`will-quit`), and its runner lets go at once; the models' own watchdog stops them
 * when main is gone (@dawg/models), so here too the runs stop first.
 */

/** How long the runs have to stop and write their reports: a home may take a while to measure. */
export const RUNS_STOP_MS = 8_000;
/** How long the models have: llama-server gets SIGTERM, then SIGKILL after 10 s. */
export const MODELS_STOP_MS = 12_000;

export interface LeaveDeps {
  /** Stops the dawgs' runs and starts no other; resolves once their reports are written. */
  stopRuns(): Promise<unknown>;
  /** Stops the models, and what else must not outlive the app. */
  stopModels(): Promise<unknown>;
  /** Quits for good (`app.quit`): the next `before-quit` is let through. */
  quit(): void;
  log(message: string): void;
}

export interface Leaving {
  /** Once the quit is let go (./away.ts). `shuttingDown`: the Mac is, so nothing holds it. */
  beforeQuit(event: { preventDefault(): void }, shuttingDown: boolean): void;
  /** The app is on its way out: nothing of it starts again. */
  readonly begun: boolean;
}

export function createLeaving(deps: LeaveDeps): Leaving {
  let begun = false;
  const within = async (what: string, work: () => Promise<unknown>, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        deps.log(`${what} did not stop in ${ms / 1000} s; quitting without waiting longer.`);
        resolve();
      }, ms);
    });
    try {
      await Promise.race([work(), late]);
    } catch (error) {
      deps.log(`${what} could not be stopped: ${error instanceof Error ? error.message : error}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
  return {
    get begun() {
      return begun;
    },
    beforeQuit(event, shuttingDown) {
      // The second time round, everything has stopped; or the Mac is in a hurry.
      if (begun || shuttingDown) {
        begun = true;
        return;
      }
      begun = true;
      event.preventDefault();
      void (async () => {
        await within("The dawgs' runs", deps.stopRuns, RUNS_STOP_MS);
        await within("The models", deps.stopModels, MODELS_STOP_MS);
        deps.quit();
      })();
    },
  };
}
