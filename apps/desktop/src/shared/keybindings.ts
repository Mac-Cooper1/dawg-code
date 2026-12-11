/**
 * Keybindings (Phase 5, Part B, "Keybindings"): the bridge's contract for them. Main reads
 * `~/.dawg/keybindings.json` and Claude Code's `~/.claude/keybindings.json` with @dawg/compat,
 * dawg's file winning key by key, watches both, and sends the window what the app applies. The
 * window runs the bindings (renderer/app/commands/keymap.ts) and shows them, with every problem,
 * in Settings → Shortcuts.
 *
 * Kept apart from bridge.ts so the feature's types sit together; bridge.ts adds the calls.
 *
 * Round 8: Settings → Shortcuts changes bindings. The window sends main the changes (`write`),
 * main writes them into `~/.dawg/keybindings.json` with @dawg/compat, and the new state goes to
 * every window as when the file changes on disk.
 */
import { z } from "zod";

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
  /**
   * Round 8, dawg's file only: why Settings → Shortcuts cannot change it (it does not parse, or
   * it is a link out of `~/.dawg`), as a sentence. Null or left out: it can.
   */
  writeProblem?: string | null;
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

// ---------------------------------------------------------------------------------------------
// Changing bindings (round 8)
// ---------------------------------------------------------------------------------------------

/**
 * The documented actions the app has, by the app action that does them. Main reads the same
 * table from @dawg/compat (`APP_ACTION_COMMANDS`); a test keeps the two alike.
 */
export const APP_ACTIONS: Readonly<Record<string, string>> = {
  "app:interrupt": "session.stop",
  "chat:cycleMode": "mode.cycle",
  "app:toggleTodos": "pane.tasks",
};

/**
 * Keys that can never be bound, with why (the docs' "Reserved shortcuts"), as the file writes
 * them. Main's reader uses @dawg/compat's `RESERVED_KEYSTROKES`; a test keeps the two alike.
 */
export const RESERVED_KEYS: Readonly<Record<string, string>> = {
  "ctrl+c": "Ctrl+C always interrupts",
  "ctrl+d": "Ctrl+D always exits",
  "ctrl+m": "Ctrl+M always arrives as Enter",
  "ctrl+[": "Ctrl+[ always arrives as Escape",
  "ctrl+i": "Ctrl+I always arrives as Tab",
  "ctrl+h": "Ctrl+H always arrives as Backspace",
};

/** One keystroke as the file writes it: modifiers in the order ctrl, alt, shift, cmd, then the key. */
export function keystrokeText(stroke: KeystrokeInfo): string {
  return [
    stroke.ctrl ? "ctrl" : null,
    stroke.alt ? "alt" : null,
    stroke.shift ? "shift" : null,
    stroke.cmd ? "cmd" : null,
    stroke.key,
  ]
    .filter((part) => part !== null)
    .join("+");
}

/** A chord as the file writes it: "ctrl+k ctrl+s". */
export function chordText(chord: readonly KeystrokeInfo[]): string {
  return chord.map(keystrokeText).join(" ");
}

/** The contexts Settings → Shortcuts binds in. */
export const EDIT_CONTEXTS = ["Global", "Chat"] as const;
export type EditContext = (typeof EDIT_CONTEXTS)[number];

/**
 * An action the page may bind: one of the app's (`dawg:<id>`), a documented one the app has, or
 * a slash command (`command:<name>`). The same forms @dawg/compat reads.
 */
export const EDIT_ACTION =
  /^(?:dawg:[a-z][\w.-]*|command:[A-Za-z0-9][\w:.-]*|app:interrupt|chat:cycleMode|app:toggleTodos)$/;

const EditKeysSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[^\p{Cc}]+$/u, "Not keys");

/** One change to dawg's file: keys to an action or to null (unbind), or the entry removed. */
export const KeybindingEditSchema = z.union([
  z.strictObject({
    context: z.enum(EDIT_CONTEXTS),
    keys: EditKeysSchema,
    action: z.string().max(200).regex(EDIT_ACTION, "Not an action the app binds").nullable(),
  }),
  z.strictObject({
    context: z.enum(EDIT_CONTEXTS),
    keys: EditKeysSchema,
    remove: z.literal(true),
  }),
]);
export type KeybindingEdit = z.infer<typeof KeybindingEditSchema>;

/** `keybindings.write`'s input: the changes, saved together in one write. */
export const KeybindingsWriteInputSchema = z.strictObject({
  edits: z.array(KeybindingEditSchema).min(1).max(64),
});
export type KeybindingsWriteInput = z.infer<typeof KeybindingsWriteInputSchema>;

/** What a write did. A refusal (the file does not parse, a link out of `~/.dawg`) is not thrown. */
export interface KeybindingsWriteResult {
  saved: boolean;
  /** Why nothing was saved, as a sentence; null when it was. */
  message: string | null;
  /** The files as they are now. */
  state: KeybindingsState;
}
