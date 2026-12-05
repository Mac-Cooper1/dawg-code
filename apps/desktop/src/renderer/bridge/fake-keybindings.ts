/**
 * Keybindings without main: a state a test (or the browser preview) sets, and a pretend open
 * that records what was asked. `setState` plays a file changing on disk.
 */
import type { DawgBridge } from "../../shared/bridge.ts";
import {
  EMPTY_KEYBINDINGS,
  type KeybindingsOpenResult,
  type KeybindingsState,
} from "../../shared/keybindings.ts";

export interface FakeKeybindings {
  readonly api: DawgBridge["keybindings"];
  /** Replaces the state and tells every listener, as main does when a file changes. */
  setState(state: KeybindingsState): void;
  /** How many times the page asked to open the file. */
  readonly opened: KeybindingsOpenResult[];
}

export interface FakeKeybindingsOptions {
  state?: KeybindingsState;
  homeDir?: string;
}

export function createFakeKeybindings(options: FakeKeybindingsOptions = {}): FakeKeybindings {
  let state = structuredClone(options.state ?? EMPTY_KEYBINDINGS);
  const listeners = new Set<(state: KeybindingsState) => void>();
  const opened: KeybindingsOpenResult[] = [];
  const path = `${options.homeDir ?? "/Users/you"}/.dawg/keybindings.json`;
  return {
    api: {
      get: async () => structuredClone(state),
      open: async () => {
        const result = { path, created: opened.length === 0 };
        opened.push(result);
        return result;
      },
      onChanged: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    setState(next) {
      state = structuredClone(next);
      for (const listener of [...listeners]) listener(structuredClone(state));
    },
    opened,
  };
}
