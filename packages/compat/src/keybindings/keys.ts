/**
 * Keystrokes as the keybindings file writes them (code.claude.com/docs/en/keybindings,
 * "Keystroke syntax"): modifiers joined to a key with `+` ("ctrl+shift+k"), and chords as
 * keystrokes separated by spaces ("ctrl+k ctrl+s"). Key names are read without regard to case,
 * so "K" is "k"; Shift and a letter is written "shift+k".
 */

export interface Keystroke {
  /** A lower-case character ("k", "/", "-") or a named key ("enter", "up", "pageup"). */
  key: string;
  ctrl: boolean;
  /** `alt`, `opt`, `option` or `meta`: the Option key on macOS. */
  alt: boolean;
  shift: boolean;
  /** `cmd`, `command`, `super` or `win`: the Command key on macOS. */
  cmd: boolean;
}

const MODIFIERS: Readonly<Record<string, "ctrl" | "alt" | "shift" | "cmd">> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  opt: "alt",
  option: "alt",
  meta: "alt",
  cmd: "cmd",
  command: "cmd",
  super: "cmd",
  win: "cmd",
};

/** The documented special keys, by every name they may be written with. */
const NAMED_KEYS: Readonly<Record<string, string>> = {
  escape: "escape",
  esc: "escape",
  enter: "enter",
  return: "enter",
  tab: "tab",
  space: "space",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  home: "home",
  end: "end",
  backspace: "backspace",
  delete: "delete",
  wheelup: "wheelup",
  wheeldown: "wheeldown",
};

/** Shortcuts that can never be rebound (docs, "Reserved shortcuts"), with why. */
export const RESERVED_KEYSTROKES: Readonly<Record<string, string>> = {
  "ctrl+c": "Ctrl+C always interrupts",
  "ctrl+d": "Ctrl+D always exits",
  "ctrl+m": "Ctrl+M always arrives as Enter",
  "ctrl+[": "Ctrl+[ always arrives as Escape",
  "ctrl+i": "Ctrl+I always arrives as Tab",
  "ctrl+h": "Ctrl+H always arrives as Backspace",
};

export type ParsedKeys =
  | { ok: true; chord: Keystroke[]; text: string }
  | { ok: false; message: string };

/** One keystroke ("ctrl+shift+k"), or why it is not one. */
export function parseKeystroke(
  raw: string,
): { ok: true; stroke: Keystroke } | { ok: false; message: string } {
  const text = raw.trim().toLowerCase();
  if (text === "") return { ok: false, message: "A keystroke is empty." };
  // "ctrl++" binds the + key itself.
  const parts = text.endsWith("++") ? [...text.slice(0, -2).split("+"), "+"] : text.split("+");
  const name = parts.pop() ?? "";
  if (name === "") {
    return {
      ok: false,
      message: `“${raw.trim()}” has no key after its last +; is there a space next to the +?`,
    };
  }
  const stroke: Keystroke = { key: "", ctrl: false, alt: false, shift: false, cmd: false };
  for (const part of parts) {
    const modifier = MODIFIERS[part];
    if (modifier === undefined) {
      return { ok: false, message: `“${part}” in “${raw.trim()}” is not a modifier.` };
    }
    stroke[modifier] = true;
  }
  const named = NAMED_KEYS[name];
  if (named !== undefined) stroke.key = named;
  else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(name)) stroke.key = name;
  else if ([...name].length === 1) stroke.key = name;
  else return { ok: false, message: `“${name}” in “${raw.trim()}” is not a key.` };
  return { ok: true, stroke };
}

/** A keystroke's canonical text: modifiers in the order ctrl, alt, shift, cmd, then the key. */
export function formatKeystroke(stroke: Keystroke): string {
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

export function formatChord(chord: readonly Keystroke[]): string {
  return chord.map(formatKeystroke).join(" ");
}

/** A binding's keys: one keystroke, or a chord of them separated by spaces. */
export function parseKeys(raw: string): ParsedKeys {
  const words = raw
    .trim()
    .split(/\s+/)
    .filter((word) => word !== "");
  if (words.length === 0) return { ok: false, message: "The keys are empty." };
  const chord: Keystroke[] = [];
  for (const word of words) {
    const parsed = parseKeystroke(word);
    if (!parsed.ok) return parsed;
    chord.push(parsed.stroke);
  }
  return { ok: true, chord, text: formatChord(chord) };
}

/** Why these keys cannot be bound, or null when they can. */
export function reservedReason(chord: readonly Keystroke[]): string | null {
  for (const stroke of chord) {
    const reason = RESERVED_KEYSTROKES[formatKeystroke(stroke)];
    if (reason !== undefined) return reason;
  }
  return null;
}

export function sameKeystroke(a: Keystroke, b: Keystroke): boolean {
  return formatKeystroke(a) === formatKeystroke(b);
}
