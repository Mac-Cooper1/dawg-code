/**
 * Help → "Check for updates…" asks Settings → General's Updates section to come into view, take
 * focus and check. The action and the section do not share a parent, so the request lives here,
 * outside the store, as Export diagnostics' does (diagnostics/open.ts). The section takes it when
 * it mounts or as soon as it is made.
 */
import { useSyncExternalStore } from "react";

let requests = 0;
let taken = 0;
const listeners = new Set<() => void>();

/** Asks the Updates section to show itself and check. */
export function requestUpdatesCheck(): void {
  requests += 1;
  for (const listener of [...listeners]) listener();
}

/** True once for each request (or several made together): the caller handles it. */
export function takeUpdatesCheck(): boolean {
  if (taken === requests) return false;
  taken = requests;
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes whenever a request is made, so an effect can take it. */
export function useUpdatesCheckRequests(): number {
  return useSyncExternalStore(
    subscribe,
    () => requests,
    () => 0,
  );
}
