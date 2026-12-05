/**
 * Keybindings (Phase 5, Part B, "Keybindings"): the bridge's contract for them. Main reads
 * `~/.dawg/keybindings.json` and Claude Code's `~/.claude/keybindings.json` with @dawg/compat,
 * dawg's file winning key by key, watches both, and sends the window what the app applies. The
 * window runs the bindings (renderer/app/commands/keymap.ts) and shows them, with every problem,
 * in Settings → Shortcuts.
 *
 * Kept apart from bridge.ts so the feature's types sit together; bridge.ts adds the calls.
 */

/** One keystroke as the file writes it, parsed: "ctrl+shift+k" is `{ key: "k", ctrl, shift }`. */
export interface KeystrokeInfo {
  /** A lower-case character ("k", "/") or a named key ("enter", "escape", "up", "pageup", "space"). */
  key: string;
  ctrl: boolean;
  /** The Option key. */
  alt: boolean;
  shift: boolean;
  /** The Command key. */
  cmd: boolean;
}

/** What a key does in the app. */
export type KeybindingTarget =
  /** Runs an app action from the registry: `dawg:<id>`, or a documented action the app has. */
  | { kind: "action"; id: string }
  /** `command:<name>`: sends `/name` in the session the window shows. */
  | { kind: "command"; name: string }
  /** `null` in the file: the key does nothing in the app. */
  | { kind: "unbind" };

export type KeybindingOrigin = "dawg" | "claude";

export interface AppKeybinding {
  /** The documented context: the app applies "Global" and "Chat". */
  context: string;
  /** As written, normalised: "ctrl+k ctrl+s". */
  keys: string;
  /** One keystroke, or more for a chord. */
  chord: KeystrokeInfo[];
  /** The action as written; null unbinds. */
  action: string | null;
  origin: KeybindingOrigin;
  /** The file it comes from. */
  path: string;
  /** What the app does with it, or null when it does nothing with it. */
  target: KeybindingTarget | null;
  /** Why the app does nothing with it; null when `target` is set. */
  reason: string | null;
}

export interface KeybindingsFileInfo {
  path: string;
  origin: KeybindingOrigin;
  status: "missing" | "loaded" | "partly-supported" | "invalid";
}

export interface KeybindingsProblem {
  path: string;
  origin: KeybindingOrigin;
  context: string | null;
  /** The keys as written; null for a problem with the file or a block. */
  keys: string | null;
  message: string;
}

/** Everything the window needs: what is in effect, what dawg's file replaces, what is wrong. */
export interface KeybindingsState {
  /** dawg's file first, then Claude Code's, which dawg never writes. */
  files: KeybindingsFileInfo[];
  /** In effect: dawg's bindings, then Claude Code's that dawg's do not replace. */
  bindings: AppKeybinding[];
  /** Claude Code's bindings that dawg's file replaces. */
  overridden: AppKeybinding[];
  problems: KeybindingsProblem[];
}

/** What `/keybindings` and Settings → Shortcuts' button opened. */
export interface KeybindingsOpenResult {
  path: string;
  /** True when the file did not exist and was made from the template. */
  created: boolean;
}

export const EMPTY_KEYBINDINGS: KeybindingsState = {
  files: [],
  bindings: [],
  overridden: [],
  problems: [],
};
