/**
 * Changing bindings from Settings → Shortcuts (round 8): which actions the page binds and in
 * which context, the keys each has now and where they come from, the changes to
 * `~/.dawg/keybindings.json` that change, add, remove or reset them, what a new key would clash
 * with, and the key press the recorder makes of a `KeyboardEvent`.
 *
 * Every change goes into dawg's file, which wins key by key over Claude Code's (read only):
 * - Change gives the action the new keys, and takes its others away: dawg's own entries for
 *   them are dropped, and its default keys and Claude Code's bindings for it are unbound (null).
 * - Remove takes all its keys away in the same way.
 * - Reset drops what dawg's file says about it (its bindings, and the nulls on its default keys
 *   or over Claude Code's bindings for it): it has its default keys again, and Claude Code's.
 * Keys another part of the window handles (Esc in Settings) are the window's: they stay.
 */
import {
  APP_ACTIONS,
  type AppKeybinding,
  chordText,
  type EditContext,
  type KeybindingEdit,
  type KeybindingsState,
  type KeybindingTarget,
  type KeystrokeInfo,
  RESERVED_KEYS,
} from "../../../shared/keybindings.ts";
import { type PlatformOs, usesCommandKey } from "../platform.tsx";
import { chatKeyTaken, type Keymap, keyTaken, NAMED_KEYS, strokeShortcut } from "./keymap.ts";
import { formatShortcut, type KeyPress, type Shortcut, shortcutSignature } from "./keys.ts";
import { COMMANDS } from "./registry.ts";
import { type Command, SCOPE_LABELS, type ShortcutScope } from "./types.ts";

/** What the page binds: an app action, or a slash command. */
export interface BindTarget {
  /** As the file names it: "dawg:palette.toggle", "app:interrupt", "command:compact". */
  action: string;
  /** Where new keys go: "Chat" for `chat:cycleMode`, the message field's own action. */
  context: EditContext;
  /** The registry action it runs; null for a slash command. */
  command: Command | null;
  /** A slash command's name, without the slash; null for an app action. */
  name: string | null;
}

/** The documented name the page writes for an app action that has one. */
const DOCUMENTED: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(APP_ACTIONS).map(([action, id]) => [id, action]),
);

/** A slash command name a binding can carry (`command:<name>`), as @dawg/compat reads it. */
export const COMMAND_NAME = /^[A-Za-z0-9][\w:.-]*$/;

/** True for an action the page can bind: one that runs something. */
export function canBind(command: Command): boolean {
  return command.run !== undefined;
}

export function actionTarget(command: Command): BindTarget {
  const documented = DOCUMENTED[command.id];
  return {
    action: documented ?? `dawg:${command.id}`,
    context: documented === "chat:cycleMode" ? "Chat" : "Global",
    command,
    name: null,
  };
}

export function commandTarget(name: string, context: EditContext = "Global"): BindTarget {
  return { action: `command:${name}`, context, command: null, name };
}

/** A target's name in sentences: the action's title, or "/compact". */
export function targetTitle(target: BindTarget): string {
  return target.command ? target.command.title : `/${target.name}`;
}

function sameTarget(found: KeybindingTarget | null, target: BindTarget): boolean {
  if (found === null) return false;
  if (target.command) return found.kind === "action" && found.id === target.command.id;
  return found.kind === "command" && found.name === target.name;
}

const isEditContext = (context: string): context is EditContext =>
  context === "Global" || context === "Chat";

// ---------------------------------------------------------------------------------------------
// The keys an action has
// ---------------------------------------------------------------------------------------------

export interface ActionKey {
  /** As the file writes them: "cmd+k", "ctrl+k ctrl+s". */
  keys: string;
  /** As this window shows and matches them. */
  chord: Shortcut[];
  context: EditContext;
  /** dawg-code's own key, or a binding in dawg's or Claude Code's file. */
  from: "default" | "dawg" | "claude";
  /** A default another part of the window handles: the file cannot take it away. */
  fixed: boolean;
  /** For a fixed key, where it works ("In Settings, outside a text field"). */
  where: string | null;
}

/** The file's name for a window key ("Escape" → "escape", " " → "space"). */
const FILE_KEYS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(NAMED_KEYS).map(([file, key]) => [key, file]),
);

/** A window shortcut as one keystroke of the file, or null when the file has no name for it. */
export function shortcutStroke(shortcut: Shortcut, os: PlatformOs): KeystrokeInfo | null {
  const mac = usesCommandKey(os);
  const key =
    FILE_KEYS[shortcut.key] ??
    (/^F([1-9]|1\d|2[0-4])$/.test(shortcut.key)
      ? shortcut.key.toLowerCase()
      : [...shortcut.key].length === 1
        ? shortcut.key.toLowerCase()
        : null);
  if (key === null) return null;
  return {
    key,
    ctrl: shortcut.ctrl === true || (shortcut.mod === true && !mac),
    alt: shortcut.alt === true,
    shift: shortcut.shift === true,
    cmd: shortcut.mod === true && mac,
  };
}

const sameShortcut = (a: Shortcut, b: Shortcut) => shortcutSignature(a) === shortcutSignature(b);

/** An action's default keys, as the file writes them, and whether the file can take each away. */
function defaultKeys(
  target: BindTarget,
  os: PlatformOs,
): { shortcut: Shortcut; keys: string | null; context: EditContext; fixed: boolean }[] {
  const shortcut = target.command?.shortcut;
  if (!shortcut) return [];
  const removable = shortcut.scope === "window" || target.action === "chat:cycleMode";
  return shortcut.keys.map((key) => {
    const stroke = shortcutStroke(key, os);
    return {
      shortcut: key,
      keys: stroke ? chordText([stroke]) : null,
      context: target.action === "chat:cycleMode" ? "Chat" : "Global",
      fixed: !removable || stroke === null,
    };
  });
}

/**
 * The keys an action has now: the files' single keys for it, then its default keys no binding
 * took, then the files' chords for it.
 */
export function actionKeys(target: BindTarget, keymap: Keymap, os: PlatformOs): ActionKey[] {
  const singles: ActionKey[] = [];
  const chords: ActionKey[] = [];
  for (const entry of keymap.entries) {
    const context = entry.binding.context;
    if (!isEditContext(context) || !sameTarget(entry.target, target)) continue;
    const key: ActionKey = {
      keys: entry.binding.keys,
      chord: entry.chord,
      context,
      from: entry.binding.origin,
      fixed: false,
      where: null,
    };
    (entry.chord.length > 1 ? chords : singles).push(key);
  }
  const defaults: ActionKey[] = [];
  for (const key of defaultKeys(target, os)) {
    if (!key.fixed) {
      const taken =
        key.context === "Chat"
          ? chatKeyTaken(keymap, key.shortcut)
          : keyTaken(keymap, key.shortcut);
      if (taken) continue;
    }
    const shown = [...singles, ...defaults].some(
      (known) => known.chord.length === 1 && sameShortcut(known.chord[0] as Shortcut, key.shortcut),
    );
    if (shown) continue;
    const scope = target.command?.shortcut?.scope as ShortcutScope;
    defaults.push({
      keys: key.keys ?? key.shortcut.key,
      chord: [key.shortcut],
      context: key.context,
      from: "default",
      fixed: key.fixed,
      where: key.fixed ? SCOPE_LABELS[scope] : null,
    });
  }
  return [...singles, ...defaults, ...chords];
}

// ---------------------------------------------------------------------------------------------
// The changes
// ---------------------------------------------------------------------------------------------

/** Takes one key from the action, in dawg's file. */
function removeOne(target: BindTarget, key: ActionKey, state: KeybindingsState): KeybindingEdit {
  if (key.from === "dawg") {
    // Claude Code's file binds the same keys to it too: dropping dawg's entry would bring that
    // back, so the keys are unbound instead.
    const underneath = state.overridden.some(
      (binding) =>
        binding.origin === "claude" &&
        binding.context === key.context &&
        binding.keys === key.keys &&
        sameTarget(binding.target, target),
    );
    return underneath
      ? { context: key.context, keys: key.keys, action: null }
      : { context: key.context, keys: key.keys, remove: true };
  }
  // A default key, or Claude Code's binding: unbound in dawg's file, which wins.
  return { context: key.context, keys: key.keys, action: null };
}

/**
 * The changes that give the action `keys` in `context`: as well as the keys it has (`keep`), or
 * in their place. Keys another part of the window handles stay.
 */
export function changeEdits(
  target: BindTarget,
  current: readonly ActionKey[],
  keys: string,
  context: EditContext,
  keep: boolean,
  state: KeybindingsState,
): KeybindingEdit[] {
  const edits: KeybindingEdit[] = [];
  const same = (key: ActionKey) => key.keys === keys && key.context === context;
  if (!current.some(same)) edits.push({ context, keys, action: target.action });
  if (!keep) {
    for (const key of current) {
      if (!key.fixed && !same(key)) edits.push(removeOne(target, key, state));
    }
  }
  return edits;
}

/** The changes that leave the action no keys (but those another part of the window handles). */
export function removeEdits(
  target: BindTarget,
  current: readonly ActionKey[],
  state: KeybindingsState,
): KeybindingEdit[] {
  return current.filter((key) => !key.fixed).map((key) => removeOne(target, key, state));
}

/**
 * The changes that give the action its default keys back: what dawg's file says about it goes.
 * Empty when dawg's file does not change it.
 */
export function resetEdits(
  target: BindTarget,
  state: KeybindingsState,
  os: PlatformOs,
): KeybindingEdit[] {
  const defaults = new Set(
    defaultKeys(target, os)
      .filter((key) => !key.fixed && key.keys !== null)
      .map((key) => `${key.context}\n${key.keys}`),
  );
  const overClaude = (binding: AppKeybinding) =>
    state.overridden.some(
      (theirs) =>
        theirs.origin === "claude" &&
        theirs.context === binding.context &&
        theirs.keys === binding.keys &&
        sameTarget(theirs.target, target),
    );
  const edits: KeybindingEdit[] = [];
  for (const binding of state.bindings) {
    if (binding.origin !== "dawg" || !isEditContext(binding.context)) continue;
    const unbinds = binding.target?.kind === "unbind";
    if (
      sameTarget(binding.target, target) ||
      (unbinds && (defaults.has(`${binding.context}\n${binding.keys}`) || overClaude(binding)))
    ) {
      edits.push({ context: binding.context, keys: binding.keys, remove: true });
    }
  }
  return edits;
}

/** True when the edits take Esc from Stop (the documented `app:interrupt`). */
function takesStopsEscape(target: BindTarget, edits: readonly KeybindingEdit[]): boolean {
  return (
    target.action === "app:interrupt" &&
    edits.some(
      (edit) =>
        edit.context === "Global" &&
        edit.keys === "escape" &&
        ("remove" in edit || edit.action === null),
    )
  );
}

const STOP_ESCAPE =
  "Esc will no longer stop a running turn; the Stop button and the command palette still do.";

/**
 * Round 8 (review): what a change loses that the person may not expect, said before it is
 * saved: Esc no longer stopping a running turn. Null when nothing needs saying.
 */
export function lossNote(target: BindTarget, edits: readonly KeybindingEdit[]): string | null {
  return takesStopsEscape(target, edits) ? STOP_ESCAPE : null;
}

/**
 * Round 8 (review): the question asked before Remove leaves the action with no keys at all, or
 * null when it keeps one (a key another part of the window handles) or has none to lose.
 */
export function removeWarning(
  target: BindTarget,
  current: readonly ActionKey[],
  state: KeybindingsState,
): string | null {
  if (current.length === 0 || current.some((key) => key.fixed)) return null;
  if (takesStopsEscape(target, removeEdits(target, current, state))) {
    return `${STOP_ESCAPE} Reset to default brings Esc back.`;
  }
  return target.command
    ? `${quoted(target.command.title)} will have no shortcut. It stays in the command palette.`
    : `/${target.name} will have no shortcut.`;
}

// ---------------------------------------------------------------------------------------------
// Conflicts
// ---------------------------------------------------------------------------------------------

export interface Conflict {
  /**
   * reserved: the key cannot be bound at all, so it cannot be saved. The others are for the
   * person to weigh: another action has the keys (taken), macOS or the menus use them
   * (system), a chord would make a key wait or a key would cut a chord short (prefix), or the
   * key behaves differently in the message field (place), or the action loses a key the person
   * may count on (loses: Esc no longer stopping a turn).
   */
  kind: "reserved" | "taken" | "system" | "prefix" | "place" | "loses";
  message: string;
}

/**
 * Keys macOS, the app's menus and macOS text fields use, by the file's text, with what for. A
 * binding there takes them over (or never sees them, for the system's own).
 */
const MAC_KEYS: Readonly<Record<string, string>> = {
  "cmd+tab": "macOS uses ⌘Tab to switch apps, so dawg-code never sees it",
  "shift+cmd+tab": "macOS uses ⇧⌘Tab to switch apps, so dawg-code never sees it",
  "cmd+space": "macOS uses ⌘Space for Spotlight, so dawg-code may never see it",
  "ctrl+space": "macOS uses ⌃Space to change the input source, so dawg-code may never see it",
  "ctrl+cmd+space": "macOS uses ⌃⌘Space for Emoji & Symbols",
  "shift+cmd+3": "macOS uses ⇧⌘3 for screenshots, so dawg-code never sees it",
  "shift+cmd+4": "macOS uses ⇧⌘4 for screenshots, so dawg-code never sees it",
  "shift+cmd+5": "macOS uses ⇧⌘5 for screenshots, so dawg-code never sees it",
  "ctrl+up": "macOS uses ⌃↑ for Mission Control, so dawg-code may never see it",
  "ctrl+down": "macOS uses ⌃↓ for App Exposé, so dawg-code may never see it",
  "ctrl+left": "macOS uses ⌃← to move between Spaces, so dawg-code may never see it",
  "ctrl+right": "macOS uses ⌃→ to move between Spaces, so dawg-code may never see it",
  "alt+cmd+escape": "macOS uses ⌥⌘Esc for Force Quit, so dawg-code never sees it",
  "ctrl+cmd+q": "macOS uses ⌃⌘Q to lock the screen, so dawg-code never sees it",
  "alt+cmd+d": "macOS uses ⌥⌘D to show or hide the Dock",
  "cmd+q": "⌘Q quits dawg-code (the dawg-code menu); this binding takes it from Quit",
  "cmd+h": "⌘H hides dawg-code (the dawg-code menu); this binding takes it from Hide",
  "alt+cmd+h": "⌥⌘H hides the other apps (the dawg-code menu); this binding takes it",
  "cmd+m": "⌘M minimises the window (the Window menu); this binding takes it",
  "cmd+w": "⌘W closes the window (the File menu); this binding takes it",
  "cmd+`": "⌘` moves between dawg-code’s windows; this binding takes it",
  "cmd+z": "⌘Z is Undo (the Edit menu); this binding takes it, in text fields too",
  "shift+cmd+z": "⇧⌘Z is Redo (the Edit menu); this binding takes it, in text fields too",
  "cmd+x": "⌘X is Cut (the Edit menu); this binding takes it, in text fields too",
  "cmd+c": "⌘C is Copy (the Edit menu); this binding takes it, in text fields too",
  "cmd+v": "⌘V is Paste (the Edit menu); this binding takes it, in text fields too",
  "alt+shift+cmd+v": "⌥⇧⌘V is Paste and Match Style (the Edit menu); this binding takes it",
  "cmd+a": "⌘A is Select All (the Edit menu); this binding takes it, in text fields too",
  "cmd+0": "⌘0 is Actual Size (the View menu); this binding takes it",
  "cmd+=": "⌘= zooms in (the View menu); this binding takes it",
  "shift+cmd+=": "⌘+ zooms in (the View menu); this binding takes it",
  "cmd+-": "⌘− zooms out (the View menu); this binding takes it",
  "ctrl+cmd+f": "⌃⌘F is Enter Full Screen (the View menu); this binding takes it",
};

/** macOS text fields' ⌃-keys, which a binding that works while typing takes from them. */
const TEXT_KEYS: Readonly<Record<string, string>> = {
  "ctrl+a": "moves to the start of the line",
  "ctrl+e": "moves to the end of the line",
  "ctrl+k": "deletes to the end of the line",
  "ctrl+y": "pastes what ⌃K deleted",
  "ctrl+b": "moves back a character",
  "ctrl+f": "moves forward a character",
  "ctrl+p": "moves up a line",
  "ctrl+n": "moves down a line",
  "ctrl+t": "swaps the characters either side of the cursor",
  "ctrl+o": "opens a new line",
};

/**
 * Round 8 (review): the message field's own editing keys, by the file's names, which a binding
 * there cannot take without ⌃, ⌥ or ⌘ (⇧ included: ⇧↩ adds a line).
 */
const FIELD_KEYS: Readonly<Record<string, string>> = {
  enter: "Return sends the message and ⇧Return adds a line",
  backspace: "Delete deletes text",
  delete: "Forward Delete deletes text",
  tab: "Tab completes from a menu and moves focus",
};

/** Keys that move the cursor in the message field, by the file's names. */
const MOVE_KEYS: Readonly<Record<string, string>> = {
  left: "moves the cursor",
  right: "moves the cursor",
  up: "moves the cursor",
  down: "moves the cursor",
  home: "moves the cursor",
  end: "moves the cursor",
  pageup: "moves the cursor",
  pagedown: "moves the cursor",
};

/** Scopes whose keys the keymap never sees: the palette is a dialog. */
const OVERLAY_SCOPES: ReadonlySet<ShortcutScope> = new Set(["palette"]);

/** Scopes where focus is in a text field, so a key without ⌃, ⌥ or ⌘ is typing. */
const TYPING_SCOPES: ReadonlySet<ShortcutScope> = new Set([
  "composer",
  "composer-menu",
  "sidebar-search",
  "rename",
  "comment",
  "files",
  "terminal",
]);

function show(chord: readonly Shortcut[], os: PlatformOs): string {
  return chord.map((stroke) => formatShortcut(stroke, os)).join(" ");
}

function quoted(title: string): string {
  return `“${title}”`;
}

/** What a binding in the files does, for a sentence: "Show the command palette", "/compact". */
function bindingDoes(binding: AppKeybinding, titleOf: (id: string) => string | undefined): string {
  const target = binding.target;
  if (target === null) return binding.action ?? "nothing";
  if (target.kind === "command") return `/${target.name}`;
  if (target.kind === "unbind") return "nothing";
  return titleOf(target.id) ?? target.id;
}

function fileName(binding: AppKeybinding): string {
  return binding.origin === "dawg" ? "dawg’s file" : "Claude Code’s file";
}

const isModified = (stroke: Shortcut) =>
  stroke.ctrl === true || stroke.alt === true || stroke.mod === true;

export interface ConflictInput {
  target: BindTarget;
  /** The keys to bind, as recorded. */
  chord: readonly KeystrokeInfo[];
  context: EditContext;
  keymap: Keymap;
  state: KeybindingsState;
  os: PlatformOs;
  /** An app action's title by id (the registry's). */
  titleOf(id: string): string | undefined;
  /** The registry, for default keys; the app's by default. */
  commands?: readonly Command[];
}

/**
 * What binding these keys would clash with, before anything is saved. Each conflict says what
 * would happen; only a reserved key cannot be saved at all.
 */
export function keyConflicts(input: ConflictInput): Conflict[] {
  const { target, chord, context, keymap, state, os, titleOf } = input;
  const out: Conflict[] = [];
  const add = (kind: Conflict["kind"], message: string) => {
    if (!out.some((known) => known.message === message)) out.push({ kind, message });
  };
  const keys = chordText(chord);
  const shortcuts = chord.map((stroke) => strokeShortcut(stroke, os));
  const shown = shortcuts.every((stroke) => stroke !== null)
    ? show(shortcuts as Shortcut[], os)
    : keys;

  for (const stroke of chord) {
    const text = chordText([stroke]);
    const reserved = RESERVED_KEYS[text];
    if (reserved !== undefined) add("reserved", `${reserved}, so it cannot be bound.`);
  }
  if (out.length > 0) return out;
  if (shortcuts.some((stroke) => stroke === null)) {
    add("reserved", "This window cannot see those keys, so the binding would do nothing.");
    return out;
  }
  const strokes = shortcuts as Shortcut[];
  const first = strokes[0] as Shortcut;
  const firstStroke = chord[0] as KeystrokeInfo;

  // Round 8 (review): in the message field a key without ⌃, ⌥ or ⌘ is the field's own. Its
  // editing keys cannot be taken; a character or a move would stop working there.
  const ownDefault = defaultKeys(target, os).some(
    (key) => key.context === context && key.keys === keys,
  );
  if (
    context === "Chat" &&
    !ownDefault &&
    !firstStroke.ctrl &&
    !firstStroke.alt &&
    !firstStroke.cmd
  ) {
    const own = FIELD_KEYS[firstStroke.key];
    if (own !== undefined) {
      add(
        "reserved",
        `In the message field, ${own}, so ${show([first], os)} cannot be bound there without ⌘, ⌃ or ⌥.`,
      );
      return out;
    }
    const moves = MOVE_KEYS[firstStroke.key];
    if (firstStroke.key === "space" || [...firstStroke.key].length === 1) {
      add(
        "place",
        `In the message field, ${show([first], os)} types ${firstStroke.key === "space" ? "a space" : "a character"}; with this binding it would no longer type it there.`,
      );
    } else if (moves !== undefined) {
      add(
        "place",
        `In the message field, ${show([first], os)} ${moves}; with this binding it would no longer do so there.`,
      );
    }
  }

  if (usesCommandKey(os)) {
    for (const stroke of chord) {
      const text = chordText([stroke]);
      const system = MAC_KEYS[text];
      if (system !== undefined) add("system", `${system}.`);
      // Bindings that work while typing: Chat ones, and Global ones with ⌃, ⌥ or ⌘.
      const typing = context === "Chat" || stroke.ctrl || stroke.alt || stroke.cmd;
      const editing = TEXT_KEYS[text];
      if (editing !== undefined && typing) {
        add(
          "system",
          `In text fields, ${show([strokeShortcut(stroke, os) as Shortcut], os)} ${editing}; this binding takes it there.`,
        );
      }
    }
  }

  // The same keys in the same place: another binding in the files, or another action's key.
  for (const binding of state.bindings) {
    if (!isEditContext(binding.context)) continue;
    const exact = binding.keys === keys;
    if (exact && binding.context === context) {
      if (sameTarget(binding.target, target) || binding.target?.kind === "unbind") continue;
      const does = bindingDoes(binding, titleOf);
      add(
        "taken",
        binding.target === null
          ? `${shown} is bound to ${does} in ${fileName(binding)}, which dawg’s terminal may use; dawg’s file takes the key over.`
          : `${shown} already does ${quoted(does)} (${fileName(binding)}); saving gives it to ${quoted(targetTitle(target))} instead.`,
      );
    } else if (exact && binding.target !== null && binding.target.kind !== "unbind") {
      if (sameTarget(binding.target, target)) continue;
      const does = quoted(bindingDoes(binding, titleOf));
      add(
        "place",
        binding.context === "Chat"
          ? `In the message field, ${shown} does ${does} instead (${fileName(binding)}): a binding for the message field wins there.`
          : `In the message field, this binding wins over ${does}, which ${shown} does elsewhere.`,
      );
    }
  }

  // Other actions' own keys.
  for (const command of input.commands ?? COMMANDS) {
    const own = command.shortcut;
    if (!own || command.id === target.command?.id) continue;
    const scope = own.scope;
    for (const key of own.keys) {
      if (!sameShortcut(key, first)) continue;
      const title = quoted(command.title);
      if (scope === "window") {
        if (context === "Global" && strokes.length === 1 && keyTaken(keymap, key) === false) {
          add("taken", `${shown} is ${title}’s key; saving takes it from ${title}.`);
        } else if (context === "Global" && keyTaken(keymap, key) === false) {
          add(
            "prefix",
            `${show([key], os)} is ${title}’s key; as the start of this chord it would wait for the next key instead, so ${title} would lose it.`,
          );
        } else if (context === "Chat") {
          add(
            "place",
            `In the message field, this binding wins over ${title}, which ${shown} does elsewhere.`,
          );
        }
        continue;
      }
      if (OVERLAY_SCOPES.has(scope)) continue;
      // Keys a part of the window handles: a binding reaches them where it works.
      const reaches = TYPING_SCOPES.has(scope)
        ? context === "Chat"
          ? scope === "composer" || scope === "composer-menu"
          : isModified(first) && !(scope === "terminal" && first.ctrl === true)
        : context === "Global";
      if (!reaches) continue;
      const where = (SCOPE_LABELS[scope] ?? "").replace(/^In /, "in ").replace(/^On /, "on ");
      add(
        "taken",
        `${show([key], os)} is ${title}${where ? ` ${where.charAt(0).toLowerCase()}${where.slice(1)}` : ""}; this binding takes it there.`,
      );
    }
  }

  // Chords: a key bound alone and a chord that starts with it cannot both work.
  for (const entry of keymap.entries) {
    if (entry.target.kind === "unbind" || sameTarget(entry.target, target)) continue;
    const other = entry.chord;
    const shorter = other.length < strokes.length ? other : strokes;
    const longer = other.length < strokes.length ? strokes : other;
    if (shorter.length === longer.length) continue;
    if (!shorter.every((stroke, index) => sameShortcut(stroke, longer[index] as Shortcut)))
      continue;
    const does = quoted(bindingDoes(entry.binding, titleOf));
    const theirs = show(other, os);
    if (other.length < strokes.length) {
      add(
        "prefix",
        `${theirs} does ${does} (${fileName(entry.binding)}); as the start of this chord it would wait for the next key instead, so ${does} would lose it.`,
      );
    } else if (entry.binding.origin === "dawg") {
      add(
        "prefix",
        `${shown} starts the chord ${theirs} (${does}) in dawg’s file, so pressing it would wait for the chord, and this binding would never run.`,
      );
    } else {
      add(
        "prefix",
        `${shown} starts the chord ${theirs} (${does}) in Claude Code’s file; dawg’s file wins, so that chord would stop working.`,
      );
    }
  }

  if (context === "Global" && !isModified(first) && first.key !== "Escape") {
    add(
      "place",
      `Without ⌘, ⌃ or ⌥, ${show([first], os)} works only outside text fields, and there it no longer does what it does now, such as pressing a button.`,
    );
  }
  return out;
}

/** True when the conflicts leave nothing to choose: a reserved key. */
export function blocksSaving(conflicts: readonly Conflict[]): boolean {
  return conflicts.some((conflict) => conflict.kind === "reserved");
}

// ---------------------------------------------------------------------------------------------
// Recording a key press
// ---------------------------------------------------------------------------------------------

/** `KeyboardEvent.key` values that are modifiers on their own: no keystroke yet. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Shift",
  "Control",
  "Alt",
  "AltGraph",
  "Meta",
  "OS",
  "CapsLock",
  "Fn",
  "FnLock",
  "Hyper",
  "Super",
  "Symbol",
  "SymbolLock",
  "NumLock",
  "ScrollLock",
]);

/** Physical keys whose character ⇧ or ⌥ changes, by `KeyboardEvent.code`. */
const CODE_KEYS: Readonly<Record<string, string>> = {
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
};

function keyFromCode(code: string | undefined): string | null {
  if (!code) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return CODE_KEYS[code] ?? null;
}

export type RecordedKey =
  | { kind: "stroke"; stroke: KeystrokeInfo }
  /** A modifier on its own, or an IME at work: keep waiting. */
  | { kind: "wait" }
  /** A key the file has no name for. */
  | { kind: "unknown"; message: string };

/**
 * The keystroke a key press is, as the file writes it. A letter is the letter ("shift+k" for
 * ⇧K); a character ⇧ or ⌥ changes is its key's own ("shift+/" for ?, "alt+k" for ⌥K); named
 * keys take the file's names ("enter", "up", "f5").
 */
export function recordKey(press: KeyPress, os: PlatformOs): RecordedKey {
  if (MODIFIER_KEYS.has(press.key)) return { kind: "wait" };
  const mac = usesCommandKey(os);
  if (press.metaKey && !mac) {
    return { kind: "unknown", message: "The Windows key is not read here." };
  }
  const modifiers = {
    ctrl: press.ctrlKey,
    alt: press.altKey,
    shift: press.shiftKey,
    cmd: press.metaKey,
  };
  const named = FILE_KEYS[press.key];
  if (named !== undefined) return { kind: "stroke", stroke: { key: named, ...modifiers } };
  if (/^F([1-9]|1\d|2[0-4])$/.test(press.key)) {
    return { kind: "stroke", stroke: { key: press.key.toLowerCase(), ...modifiers } };
  }
  const chars = [...press.key];
  let key: string | null = null;
  if (chars.length === 1) {
    const char = press.key.toLowerCase();
    if (/^[a-z0-9]$/.test(char)) key = char;
    else if (press.shiftKey || press.altKey) key = keyFromCode(press.code) ?? char;
    else if (/^[\x21-\x7e]$/.test(char)) key = char;
    // Another script's letter: the key's place on a US keyboard, as the docs match Ctrl keys.
    else key = keyFromCode(press.code) ?? char;
  } else {
    // A dead key and the like: the key itself.
    key = keyFromCode(press.code);
  }
  if (key === null || key === " ") {
    return { kind: "unknown", message: "That key cannot be bound." };
  }
  // A bare + cannot be written: "+" joins a key to its modifiers.
  if (key === "+" && !modifiers.ctrl && !modifiers.alt && !modifiers.shift && !modifiers.cmd) {
    return { kind: "unknown", message: "+ needs a modifier to be bound." };
  }
  return { kind: "stroke", stroke: { key, ...modifiers } };
}
