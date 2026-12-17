/**
 * The protocol's methods about runs (Phase 6, milestone 12), for the host (../host/host.ts):
 * `dawg.send`, `dawg.runs` and `dawg.stop`; milestone 13: `dawg.markRead`. `dawg.run.updated`
 * reaches a connection through its roster watch (./host-handlers.ts), as the roster's other
 * events do.
 */
import type { Handlers } from "@dawg/protocol";
import type { DawgRunner } from "./runner.ts";

export function runHandlers(
  runner: DawgRunner,
): Pick<Handlers, "dawg.send" | "dawg.runs" | "dawg.stop" | "dawg.markRead"> {
  return {
    "dawg.send": async ({ dawgId, message }) => ({ run: await runner.send(dawgId, message) }),
    "dawg.runs": async ({ dawgId, limit }) => ({ runs: await runner.runs(dawgId, limit) }),
    "dawg.stop": async ({ dawgId, runId }) => ({ stopped: await runner.stop(dawgId, runId) }),
    "dawg.markRead": async ({ dawgId, runIds }) => {
      await runner.markRead(dawgId, runIds);
      return {};
    },
  };
}
