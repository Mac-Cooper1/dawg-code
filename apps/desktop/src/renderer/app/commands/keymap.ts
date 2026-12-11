/**
 * The keybindings files in the window (Phase 5, Part B, "Keybindings"): what main read from
 * `~/.dawg/keybindings.json` and Claude Code's `~/.claude/keybindings.json` (dawg's winning key by
 * key), turned into key presses this window runs, and the keys each action ends up with.
 *
 * - A binding to an app action (`dawg:<id>`, or a documented action the app has, such as
 *   `app:interrupt`) adds those keys to the action. A key bound to something else, or to `null`,
 *   no longer does what it did by default. A `null` takes the key only from the action it was
 *   bound to: everything else in the window still gets it (round 8 review).
 * - `command:<name>` sends `/name` in the session the window shows.
 * - "Global" bindings work anywhere in the window but a dialog or menu; one without ⌃, ⌥ or ⌘
 *   waits while focus is in a text field, so typing stays typing. "Chat" bindings work in the
 *   message field. In the terminal, ⌃-keys stay the shell's.
 * - A chord ("ctrl+k ctrl+s") waits up to three seconds for its next key.
 *
 * Menu accelerators follow (menu.ts): an action shows its first single-key binding, or its first
 * default key that no binding took. A chord cannot be a menu accelerator: round 8 shows an
 * action's chord after its label when it has no single key (main/menu.ts).
 *
 * Settings → Shortcuts changes the bindings (keymap-edit.ts).
 */
import type {
  AppKeybinding,
  KeybindingsState,
  KeybindingTarget,
  KeystrokeInfo,
} from "../../../shared/keybindings.ts";
import { type PlatformOs, usesCommandKey } from "../platform.tsx";
import {
  isInTerminal,
  isTypingTarget,
  type KeyPress,
  matchesShortcut,
  type Shortcut,
} from "./keys.ts";
import type { Command } from "./types.ts";

/** How long a chord waits for its next key, as documented. */
export const CHORD_TIMEOUT_MS = 3000;

/** The file's named keys, as `KeyboardEvent.key` has them. Mouse wheels are not keys here. */
export const NAMED_KEYS: Readonly<Record<string, string>> = {
  escape: "Escape",
  enter: "Enter",
  tab: "Tab",
  space: " ",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  pageup: "PageUp",
  pagedown: "PageDown",
  home: "Home",
  end: "End",
  backspace: "Backspace",
  delete: "Delete",
};

/**
 * One keystroke from the file as a window shortcut, or null when this window cannot see it (a
 * mouse wheel, or the Windows key off a Mac).
 */
export function strokeShortcut(stroke: KeystrokeInfo, os: PlatformOs): Shortcut | null {
  const key =
    stroke.key.length === 1
      ? stroke.key
      : // Round 8: the function keys, "f1" to "f24", as the file writes them.
        (NAMED_KEYS[stroke.key] ??
        (/^f([1-9]|1\d|2[0-4])$/.test(stroke.key) ? stroke.key.toUpperCase() : undefined));
  if (key === undefined) return null;
  if (stroke.cmd && !usesCommandKey(os)) return null;
  return {
    key,
    ...(stroke.cmd ? { mod: true } : {}),
    ...(stroke.ctrl ? { ctrl: true } : {}),
    ...(stroke.alt ? { alt: true } : {}),
    ...(stroke.shift ? { shift: true } : {}),
  };
}

/** A binding this window applies, with its keys as window shortcuts. */
export interface KeymapEntry {
  binding: AppKeybinding;
  chord: Shortcut[];
  target: KeybindingTarget;
}

export interface Keymap {
  /** Every binding the window applies, "Chat" before "Global", then in the files' order. */
  entries: KeymapEntry[];
  /**
   * Bindings the window does not apply, with why: a context or action the app lacks, keys it
   * cannot see, or (`dawg:` actions) an id no action has.
   */
  skipped: { binding: AppKeybinding; reason: string }[];
}

export const EMPTY_KEYMAP: Keymap = { entries: [], skipped: [] };

/**
 * The window's keymap from main's state. `knownAction` says whether an app action id exists
 * (the registry's `commandById`), so a `dawg:` binding to nothing is reported, not run.
 */
export function buildKeymap(
  state: KeybindingsState | null,
  os: PlatformOs,
  knownAction: (id: string) => boolean,
): Keymap {
  if (state === null) return EMPTY_KEYMAP;
  const entries: KeymapEntry[] = [];
  const skipped: Keymap["skipped"] = [];
  for (const binding of state.bindings) {
    const target = binding.target;
    if (target === null) {
      skipped.push({ binding, reason: binding.reason ?? "The app does nothing with it." });
      continue;
    }
    if (target.kind === "action" && !knownAction(target.id)) {
      skipped.push({ binding, reason: `No app action is called “${target.id}”.` });
      continue;
    }
    const chord = binding.chord.map((stroke) => strokeShortcut(stroke, os));
    if (chord.length === 0 || chord.some((stroke) => stroke === null)) {
      skipped.push({ binding, reason: "This window cannot see those keys." });
      continue;
    }
    entries.push({ binding, chord: chord as Shortcut[], target });
  }
  // The narrower context first: in the message field, a Chat binding wins over a Global one.
  entries.sort(
    (a, b) => Number(b.binding.context === "Chat") - Number(a.binding.context === "Chat"),
  );
  return { entries, skipped };
}

function sameShortcut(a: Shortcut, b: Shortcut): boolean {
  return (
    a.key === b.key &&
    (a.mod === true) === (b.mod === true) &&
    (a.ctrl === true) === (b.ctrl === true) &&
    (a.alt === true) === (b.alt === true) &&
    (a.shift === true) === (b.shift === true)
  );
}

/** True when a Global binding takes these keys (alone, or as a chord's first key) everywhere. */
export function keyTaken(keymap: Keymap, shortcut: Shortcut): boolean {
  return keymap.entries.some((entry) => {
    const first = entry.chord[0];
    return (
      entry.binding.context === "Global" && first !== undefined && sameShortcut(first, shortcut)
    );
  });
}

/**
 * Round 8 (review): true when a binding for the message field (a null included) takes these
 * keys there, from the message field's own use of them (⇧Tab cycles the mode).
 */
export function chatKeyTaken(keymap: Keymap, shortcut: Shortcut): boolean {
  return keymap.entries.some((entry) => {
    const first = entry.chord[0];
    return entry.binding.context === "Chat" && first !== undefined && sameShortcut(first, shortcut);
  });
}

/**
 * Round 8 (review): true when the binding that decides this press here is a null: the window's
 * own shortcut for it does not run (a Global null is in `keyTaken` already; this covers a null
 * for the message field). The press still reaches every other handler.
 */
export function pressUnbound(
  keymap: Keymap,
  press: KeyPress,
  place: PressPlace,
  os: PlatformOs,
): boolean {
  const entry = keymap.entries.find(
    (candidate) =>
      candidate.chord.length === 1 &&
      applies(candidate, place) &&
      pressMatches(press, candidate.chord[0] as Shortcut, os),
  );
  return entry?.target.kind === "unbind";
}

/**
 * An action's keys after the files: its single-key Global bindings first, then its default keys
 * that no Global binding took.
 */
export function effectiveKeys(command: Command, keymap: Keymap): Shortcut[] {
  const bound = keymap.entries
    .filter(
      (entry) =>
        entry.binding.context === "Global" &&
        entry.target.kind === "action" &&
        entry.target.id === command.id &&
        entry.chord.length === 1,
    )
    .map((entry) => entry.chord[0] as Shortcut);
  const defaults = (command.shortcut?.keys ?? []).filter(
    (shortcut) => command.shortcut?.scope !== "window" || !keyTaken(keymap, shortcut),
  );
  const keys: Shortcut[] = [];
  for (const shortcut of [...bound, ...defaults]) {
    if (!keys.some((known) => sameShortcut(known, shortcut))) keys.push(shortcut);
  }
  return keys;
}

/** The bindings of an action that are chords, shown on the Shortcuts page. */
export function chordBindings(command: Command, keymap: Keymap): KeymapEntry[] {
  return keymap.entries.filter(
    (entry) =>
      entry.target.kind === "action" && entry.target.id === command.id && entry.chord.length > 1,
  );
}

// ---------------------------------------------------------------------------------------------
// Matching key presses
// ---------------------------------------------------------------------------------------------

/** Where a press lands, as far as the keymap cares. */
export interface PressPlace {
  /** Focus is in the message field: "Chat" bindings apply. */
  chat: boolean;
  /** Focus is in a text field, the code editor or the terminal. */
  typing: boolean;
  /** Focus is in the terminal, whose ⌃-keys are the shell's. */
  terminal: boolean;
}

/** The message field: the composer's text area. */
export function isChatTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-composer-input]") !== null;
}

export function pressPlace(target: EventTarget | null): PressPlace {
  return {
    chat: isChatTarget(target),
    typing: isTypingTarget(target),
    terminal: isInTerminal(target),
  };
}

/** True for a modifier on its own: it starts no keystroke. */
function isModifierKey(press: KeyPress): boolean {
  return ["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"].includes(press.key);
}

/**
 * The press is this keystroke. A punctuation key written without `shift` ("?") also matches with
 * ⇧ held, since that is how the character is typed on most layouts.
 */
export function pressMatches(press: KeyPress, shortcut: Shortcut, os: PlatformOs): boolean {
  if (matchesShortcut(press, shortcut, os)) return true;
  if (shortcut.shift || !press.shiftKey || shortcut.key.length !== 1) return false;
  if (/[a-z0-9]/.test(shortcut.key) || press.key !== shortcut.key) return false;
  return matchesShortcut({ ...press, shiftKey: false }, shortcut, os);
}

function applies(entry: KeymapEntry, place: PressPlace): boolean {
  if (entry.binding.context === "Chat" && !place.chat) return false;
  const first = entry.chord[0];
  if (!first) return false;
  // Plain keys in a text field are typing, unless the binding is the message field's own.
  if (
    entry.binding.context === "Global" &&
    place.typing &&
    !first.ctrl &&
    !first.alt &&
    !first.mod
  ) {
    return false;
  }
  return !(place.terminal && entry.chord.some((stroke) => stroke.ctrl));
}

export type KeymapResult =
  | { kind: "match"; entry: KeymapEntry }
  /** The press starts or continues a chord: wait for the next key. */
  | { kind: "pending" }
  /** Not the keymap's: the window's own shortcuts get it. */
  | { kind: "none" };

/** Matches key presses against the keymap, one chord at a time. */
export class KeymapMatcher {
  #pending: KeyPress[] = [];
  #at = 0;
  readonly #keymap: () => Keymap;
  readonly #os: PlatformOs;
  readonly #now: () => number;

  constructor(keymap: () => Keymap, os: PlatformOs, now: () => number = () => Date.now()) {
    this.#keymap = keymap;
    this.#os = os;
    this.#now = now;
  }

  get pending(): boolean {
    return this.#pending.length > 0;
  }

  reset(): void {
    this.#pending = [];
  }

  feed(press: KeyPress, place: PressPlace): KeymapResult {
    if (isModifierKey(press)) return this.pending ? { kind: "pending" } : { kind: "none" };
    const now = this.#now();
    if (this.pending && now - this.#at > CHORD_TIMEOUT_MS) this.reset();
    const result = this.#match([...this.#pending, press], place);
    if (result.kind !== "none" || !this.pending) {
      this.#after(result, press, now);
      return result;
    }
    // The press broke a chord: the chord is dropped and the press counts on its own.
    this.reset();
    const alone = this.#match([press], place);
    this.#after(alone, press, now);
    return alone;
  }

  #after(result: KeymapResult, press: KeyPress, now: number): void {
    if (result.kind === "pending") {
      this.#pending.push(press);
      this.#at = now;
    } else {
      this.reset();
    }
  }

  #match(presses: readonly KeyPress[], place: PressPlace): KeymapResult {
    const candidates = this.#keymap().entries.filter(
      (entry) =>
        entry.chord.length >= presses.length &&
        applies(entry, place) &&
        presses.every((press, index) =>
          pressMatches(press, entry.chord[index] as Shortcut, this.#os),
        ),
    );
    // A key that starts a longer chord waits for it (the report says so). An unbound chord does
    // not: it only takes its own keys away, so its first key stays free (the docs' way of
    // reclaiming a chord's prefix for a key of its own).
    if (
      candidates.some(
        (entry) => entry.chord.length > presses.length && entry.target.kind !== "unbind",
      )
    ) {
      return { kind: "pending" };
    }
    const exact = candidates.find((entry) => entry.chord.length === presses.length);
    // Round 8 (review): a null takes the keys only from the action they were bound to (the
    // window's shortcuts check `keyTaken`; the message field's ⇧Tab, `chatKeyTaken`). The press
    // is not the keymap's: it goes on to every other handler (Esc in Settings, a selection).
    if (exact === undefined || exact.target.kind === "unbind") return { kind: "none" };
    return { kind: "match", entry: exact };
  }
}
