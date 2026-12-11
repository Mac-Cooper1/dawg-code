/**
 * The window's keymap from the store: `state.keybindings`, built once per change and platform,
 * with `dawg:` ids checked against the action registry.
 */
import type { KeybindingsState } from "../../../shared/keybindings.ts";
import type { AppStore } from "../../state/types.ts";
import type { PlatformOs } from "../platform.tsx";
import { buildKeymap, EMPTY_KEYMAP, effectiveKeys, type Keymap } from "./keymap.ts";
import { actionKeys, actionTarget } from "./keymap-edit.ts";
import type { Shortcut } from "./keys.ts";
import { commandById } from "./registry.ts";
import type { Command } from "./types.ts";

const built = new WeakMap<KeybindingsState, Partial<Record<PlatformOs, Keymap>>>();

/** True for an app action a binding can run: one in the registry that does something. */
export function isBindableAction(id: string): boolean {
  return commandById(id)?.run !== undefined;
}

export function keymapFor(keybindings: KeybindingsState | null, os: PlatformOs): Keymap {
  if (keybindings === null) return EMPTY_KEYMAP;
  const byOs = built.get(keybindings) ?? {};
  const known = byOs[os];
  if (known) return known;
  const keymap = buildKeymap(keybindings, os, isBindableAction);
  built.set(keybindings, { ...byOs, [os]: keymap });
  return keymap;
}

export function keymapOf(state: Pick<AppStore, "keybindings">, os: PlatformOs): Keymap {
  return keymapFor(state.keybindings ?? null, os);
}

/** An action's keys as the window runs them: the keybindings files' and its own. */
export function commandKeys(
  command: Command,
  state: Pick<AppStore, "keybindings">,
  os: PlatformOs,
): readonly Shortcut[] {
  const keymap = keymapOf(state, os);
  return keymap === EMPTY_KEYMAP ? (command.shortcut?.keys ?? []) : effectiveKeys(command, keymap);
}

/**
 * Round 8: the keys the palette shows beside an action, after the keybindings files: its first
 * single key, or else its first chord. Null for none.
 */
export function commandHint(
  command: Command,
  state: Pick<AppStore, "keybindings">,
  os: PlatformOs,
): { shortcut: Shortcut } | { chord: Shortcut[] } | null {
  const keymap = keymapOf(state, os);
  if (keymap === EMPTY_KEYMAP) {
    const first = command.shortcut?.keys[0];
    return first ? { shortcut: first } : null;
  }
  const keys = actionKeys(actionTarget(command), keymap, os);
  const single = keys.find((key) => key.chord.length === 1);
  if (single) return { shortcut: single.chord[0] as Shortcut };
  const chord = keys[0];
  return chord ? { chord: chord.chord } : null;
}

/**
 * Round 8: an action's first Global chord, for its menu item when it has no single key there:
 * Electron's accelerators hold one keystroke, so main shows the chord after the label.
 */
export function commandChord(
  command: Command,
  state: Pick<AppStore, "keybindings">,
  os: PlatformOs,
): Shortcut[] | null {
  const entry = keymapOf(state, os).entries.find(
    (candidate) =>
      candidate.binding.context === "Global" &&
      candidate.target.kind === "action" &&
      candidate.target.id === command.id &&
      candidate.chord.length > 1,
  );
  return entry ? entry.chord : null;
}
