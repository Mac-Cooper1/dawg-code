/**
 * The updater without main: a state a test (or the browser preview) sets. By default it is a
 * development copy, which never checks, as a checkout is. `setState` plays main's updater moving
 * on; `checks` and `restarts` count what the page asked for.
 */
import type { DawgBridge } from "../../shared/bridge.ts";
import type { UpdateChannel, UpdateState } from "../../shared/updates.ts";

export interface FakeUpdates {
  readonly api: DawgBridge["updates"];
  /** Replaces part of the state and tells every listener, as main does. */
  setState(next: Partial<UpdateState>): void;
  /** The desktop settings' channel changed (the memory bridge calls this, as main's does). */
  setChannel(channel: UpdateChannel): void;
  /** How many times the page asked to check. */
  readonly checks: number;
  /** How many times the page asked to restart into an update. */
  readonly restarts: number;
}

export interface FakeUpdatesOptions {
  currentVersion?: string;
  state?: Partial<UpdateState>;
}

export function createFakeUpdates(options: FakeUpdatesOptions = {}): FakeUpdates {
  let state: UpdateState = {
    currentVersion: options.currentVersion ?? "0.0.0",
    channel: "stable",
    unsupported: "development",
    status: "idle",
    availableVersion: null,
    checkedAt: null,
    error: null,
    ...options.state,
  };
  let checks = 0;
  let restarts = 0;
  const listeners = new Set<(state: UpdateState) => void>();
  const publish = (next: Partial<UpdateState>) => {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener({ ...state });
  };
  return {
    api: {
      state: async () => ({ ...state }),
      check: async () => {
        checks += 1;
        return { ...state };
      },
      restart: async () => {
        if (state.status !== "ready") return false;
        restarts += 1;
        return true;
      },
      onState: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    setState: publish,
    setChannel(channel) {
      if (channel !== state.channel) publish({ channel });
    },
    get checks() {
      return checks;
    },
    get restarts() {
      return restarts;
    },
  };
}
