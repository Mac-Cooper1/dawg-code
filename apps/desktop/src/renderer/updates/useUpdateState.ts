/**
 * The updater's state from main (shared/updates.ts), kept current by main's events. Null until
 * the first answer. Each user (Settings → General's Updates, the title bar's Restart to update)
 * subscribes for as long as it is shown.
 */
import { useEffect, useState } from "react";
import type { DawgBridge } from "../../shared/bridge.ts";
import type { UpdateState } from "../../shared/updates.ts";
import { getBridge } from "../bridge/index.ts";

export function useUpdateState(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    // A bridge made for one test may leave the updater out: then there is nothing to show.
    const api = getBridge().updates as DawgBridge["updates"] | undefined;
    if (api === undefined) return;
    let live = true;
    const stop = api.onState((next) => {
      if (live) setState(next);
    });
    api.state().then(
      // An event that arrived first is newer than this answer.
      (first) => {
        if (live) setState((current) => current ?? first);
      },
      () => undefined,
    );
    return () => {
      live = false;
      stop();
    };
  }, []);
  return state;
}
