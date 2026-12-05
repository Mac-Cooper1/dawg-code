/**
 * The window's keyboard shortcuts, run through the action registry (app/commands): ⌘K the
 * command palette, ⌘N new session, ⌘B the sidebar, ⌘, Settings, Esc stops a working session, and
 * the rest listed in commands/shortcuts.ts.
 *
 * The listener sits on `window` in the bubble phase, so anything that handles a key first (a Radix
 * menu or popover closing on Esc, the command menu, a rename field, a decision card, the code
 * editor) can call `preventDefault` or `stopPropagation` and the shortcut stays out of its way.
 * Keys an IME is composing with are left alone, and so is everything while a dialog or menu has
 * focus.
 *
 * The keybindings files (commands/keymap.ts) come first: their listener sits on `window` in the
 * capture phase, so a key the person bound does what they bound it to before any part of the
 * window sees it, and a key they unbound reaches no part of the window (its typing still types).
 */
import { useEffect } from "react";
import { type AppStoreApi, useAppStoreApi } from "../state/store.ts";
import { commandContext, findWindowCommand, isInOverlay } from "./commands/dispatch.ts";
import { KeymapMatcher, type KeymapResult, pressPlace } from "./commands/keymap.ts";
import { keymapOf } from "./commands/keymap-state.ts";
import { isComposing, isTypingTarget } from "./commands/keys.ts";
import { availability, commandById, currentSessionId } from "./commands/registry.ts";
import { usePlatformOs } from "./platform.tsx";

/** Esc with text selected in the transcript clears the selection instead of stopping dawg. */
function clearSelection(event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return false;
  }
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || isTypingTarget(document.activeElement)) return false;
  selection.removeAllRanges();
  return true;
}

function onKeyDown(event: KeyboardEvent, store: AppStoreApi, os: ReturnType<typeof usePlatformOs>) {
  if (event.defaultPrevented || isComposing(event) || isInOverlay(event.target)) return;
  if (clearSelection(event)) {
    event.preventDefault();
    return;
  }
  const command = findWindowCommand(event, event.target, store.getState(), os);
  if (!command?.run) return;
  event.preventDefault();
  command.run(commandContext(store, os));
}

/** Runs what a binding names. False when it cannot run now, so the key goes on as usual. */
function runBinding(
  result: Extract<KeymapResult, { kind: "match" }>,
  store: AppStoreApi,
  os: ReturnType<typeof usePlatformOs>,
): boolean {
  const target = result.entry.target;
  const state = store.getState();
  if (target.kind === "unbind") return true;
  if (target.kind === "command") {
    const sessionId = currentSessionId(state);
    if (sessionId === null) return false;
    void state.actions.submit(sessionId, `/${target.name}`);
    return true;
  }
  const command = commandById(target.id);
  if (!command?.run || availability(command, state) !== true) return false;
  command.run(commandContext(store, os));
  return true;
}

/** A key press the keybindings files decide, in the capture phase. */
function onBoundKey(
  event: KeyboardEvent,
  matcher: KeymapMatcher,
  store: AppStoreApi,
  os: ReturnType<typeof usePlatformOs>,
) {
  if (event.defaultPrevented || isComposing(event) || isInOverlay(event.target)) {
    matcher.reset();
    return;
  }
  const result = matcher.feed(event, pressPlace(event.target));
  if (result.kind === "none") return;
  if (result.kind === "match" && !runBinding(result, store, os)) return;
  // An unbound key still types; no part of the window sees it.
  if (result.kind !== "match" || result.entry.target.kind !== "unbind") event.preventDefault();
  event.stopPropagation();
}

export function useGlobalShortcuts(): void {
  const store = useAppStoreApi();
  const os = usePlatformOs();
  useEffect(() => {
    const matcher = new KeymapMatcher(() => keymapOf(store.getState(), os), os);
    const bound = (event: KeyboardEvent) => onBoundKey(event, matcher, store, os);
    const listener = (event: KeyboardEvent) => onKeyDown(event, store, os);
    window.addEventListener("keydown", bound, true);
    window.addEventListener("keydown", listener);
    return () => {
      window.removeEventListener("keydown", bound, true);
      window.removeEventListener("keydown", listener);
    };
  }, [store, os]);
}
