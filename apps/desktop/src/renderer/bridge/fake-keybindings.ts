/**
 * Keybindings without main: a state a test (or the browser preview) sets, and a pretend open
 * that records what was asked. `setState` plays a file changing on disk.
 *
 * Round 8: `write` records the changes and plays them on the state much as main would (dawg's
 * file first, replacing Claude Code's bindings key by key), so the page can be tried without
 * main. `refuseNextWrite` plays a refusal, such as a file that does not parse.
 */
import type { DawgBridge } from "../../shared/bridge.ts";
import {
  APP_ACTIONS,
  type AppKeybinding,
  EMPTY_KEYBINDINGS,
  type KeybindingEdit,
  type KeybindingsOpenResult,
  type KeybindingsState,
  type KeybindingsWriteInput,
  type KeybindingTarget,
  type KeystrokeInfo,
} from "../../shared/keybindings.ts";

export interface FakeKeybindings {
  readonly api: DawgBridge["keybindings"];
  /** Replaces the state and tells every listener, as main does when a file changes. */
  setState(state: KeybindingsState): void;
  /** How many times the page asked to open the file. */
  readonly opened: KeybindingsOpenResult[];
  /** Every write the page asked for, in order. */
  readonly writes: KeybindingsWriteInput[];
  /** The next write saves nothing and answers this sentence. */
  refuseNextWrite(message: string): void;
}

export interface FakeKeybindingsOptions {
  state?: KeybindingsState;
  homeDir?: string;
}

/** One keystroke from the file's text ("ctrl+shift+k", "ctrl++"). */
function stroke(text: string): KeystrokeInfo {
  const parts = text.endsWith("++") ? [...text.slice(0, -2).split("+"), "+"] : text.split("+");
  const key = parts.pop() ?? "";
  return {
    key,
    ctrl: parts.includes("ctrl"),
    alt: parts.includes("alt"),
    shift: parts.includes("shift"),
    cmd: parts.includes("cmd"),
  };
}

function target(action: string | null): KeybindingTarget {
  if (action === null) return { kind: "unbind" };
  if (action.startsWith("command:")) return { kind: "command", name: action.slice(8) };
  return { kind: "action", id: APP_ACTIONS[action] ?? action.replace(/^dawg:/, "") };
}

const sameSlot = (binding: AppKeybinding, edit: KeybindingEdit) =>
  binding.context === edit.context && binding.keys === edit.keys;

/** The state after `edits`, as main would read the files after writing them. */
function applied(
  state: KeybindingsState,
  edits: readonly KeybindingEdit[],
  path: string,
): KeybindingsState {
  let bindings = [...state.bindings];
  let overridden = [...state.overridden];
  for (const edit of edits) {
    const theirs = [...bindings, ...overridden].filter(
      (binding) => binding.origin === "claude" && sameSlot(binding, edit),
    );
    bindings = bindings.filter((binding) => !sameSlot(binding, edit));
    overridden = overridden.filter((binding) => !sameSlot(binding, edit));
    if ("remove" in edit) {
      bindings.push(...theirs);
      continue;
    }
    const own: AppKeybinding = {
      context: edit.context,
      keys: edit.keys,
      chord: edit.keys.split(" ").map(stroke),
      action: edit.action,
      origin: "dawg",
      path,
      target: target(edit.action),
      reason: null,
    };
    const firstClaude = bindings.findIndex((binding) => binding.origin === "claude");
    bindings.splice(firstClaude === -1 ? bindings.length : firstClaude, 0, own);
    overridden.push(...theirs);
  }
  return {
    ...state,
    files: state.files.some((file) => file.origin === "dawg")
      ? state.files.map((file) =>
          file.origin === "dawg" && file.status === "missing"
            ? { ...file, status: "loaded" }
            : file,
        )
      : [{ path, origin: "dawg", status: "loaded" }, ...state.files],
    bindings,
    overridden,
  };
}

export function createFakeKeybindings(options: FakeKeybindingsOptions = {}): FakeKeybindings {
  let state = structuredClone(options.state ?? EMPTY_KEYBINDINGS);
  const listeners = new Set<(state: KeybindingsState) => void>();
  const opened: KeybindingsOpenResult[] = [];
  const writes: KeybindingsWriteInput[] = [];
  let refusal: string | null = null;
  const path = `${options.homeDir ?? "/Users/you"}/.dawg/keybindings.json`;
  const tell = () => {
    for (const listener of [...listeners]) listener(structuredClone(state));
  };
  return {
    api: {
      get: async () => structuredClone(state),
      open: async () => {
        const result = { path, created: opened.length === 0 };
        opened.push(result);
        return result;
      },
      write: async (input) => {
        writes.push(structuredClone(input));
        if (refusal !== null) {
          const message = refusal;
          refusal = null;
          return { saved: false, message, state: structuredClone(state) };
        }
        state = applied(state, input.edits, path);
        tell();
        return { saved: true, message: null, state: structuredClone(state) };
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
      tell();
    },
    opened,
    writes,
    refuseNextWrite(message) {
      refusal = message;
    },
  };
}
