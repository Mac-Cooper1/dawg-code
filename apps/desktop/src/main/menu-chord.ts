/**
 * Chords in menu items (round 8). An Electron accelerator is one keystroke, and macOS's menus
 * show one key equivalent, so a chord the keybindings files give an action ("ctrl+k ctrl+s")
 * cannot be an item's accelerator. The closest native form: the chord goes after the item's
 * label in brackets, written as the menu writes keys ("Open Settings [⌃K ⌃S]"), as editors do
 * for chords in native menus. The menu does not run it: the window's own chord handling does
 * (renderer/app/commands/keymap.ts), so it keeps the documented 3 seconds between keys.
 */

/** macOS's menu glyphs for named keys; letters and punctuation stand for themselves. */
const MAC_KEYS: Readonly<Record<string, string>> = {
  Plus: "+",
  Space: "Space",
  Tab: "⇥",
  Backspace: "⌫",
  Delete: "⌦",
  Insert: "Insert",
  Return: "↩",
  Enter: "↩",
  Up: "↑",
  Down: "↓",
  Left: "←",
  Right: "→",
  Home: "↖",
  End: "↘",
  PageUp: "⇞",
  PageDown: "⇟",
  Escape: "⎋",
  Esc: "⎋",
};

/** Elsewhere: the key's own name, as Linux and Windows menus write it. */
const OTHER_KEYS: Readonly<Record<string, string>> = { Plus: "+", Return: "Enter", Esc: "Escape" };

/** One accelerator as the menu writes keys: "⌃⇧K" on macOS, "Ctrl+Shift+K" elsewhere. */
export function keystrokeLabel(accelerator: string, platform: string): string {
  const parts = accelerator.split("+");
  const key = parts.pop() ?? "";
  const has = (...names: string[]) => parts.some((part) => names.includes(part));
  const command =
    has("Command", "Cmd") || (platform === "darwin" && has("CommandOrControl", "CmdOrCtrl"));
  const control =
    has("Control", "Ctrl") || (platform !== "darwin" && has("CommandOrControl", "CmdOrCtrl"));
  const option = has("Alt", "Option");
  const shift = has("Shift");
  const superKey = has("Super", "Meta");
  if (platform === "darwin") {
    return [
      control ? "⌃" : "",
      option ? "⌥" : "",
      shift ? "⇧" : "",
      command || superKey ? "⌘" : "",
      MAC_KEYS[key] ?? key,
    ].join("");
  }
  return [
    control ? "Ctrl" : null,
    option ? "Alt" : null,
    shift ? "Shift" : null,
    superKey || command ? "Super" : null,
    OTHER_KEYS[key] ?? key,
  ]
    .filter(Boolean)
    .join("+");
}

/** The item's label with its chord after it: "Open Settings [⌃K ⌃S]". */
export function labelWithChord(
  label: string,
  chord: readonly string[] | undefined,
  platform: string | null,
): string {
  if (chord === undefined || chord.length < 2 || platform === null) return label;
  return `${label} [${chord.map((stroke) => keystrokeLabel(stroke, platform)).join(" ")}]`;
}
