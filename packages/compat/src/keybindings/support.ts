/**
 * Which documented actions dawg has, in the app and in the command-line tool's interactive mode.
 * A binding to an action one of them lacks is reported there, not dropped without a word.
 */
import { commandActionName, dawgActionId } from "./catalog.ts";
import type { KeyBinding } from "./file.ts";

/** Documented actions the app does, by the id of the app action that does it. */
export const APP_ACTION_COMMANDS: Readonly<Record<string, string>> = {
  "app:interrupt": "session.stop",
  "chat:cycleMode": "mode.cycle",
  "app:toggleTodos": "pane.tasks",
};

/** The contexts whose bindings the app applies: it has no terminal dialogs or menus of its own. */
export const APP_CONTEXTS: readonly string[] = ["Global", "Chat"];

/** Documented actions the command-line tool's line editor does. */
export const CLI_ACTIONS: ReadonlySet<string> = new Set([
  "chat:submit",
  "chat:cancel",
  "chat:clearInput",
  "chat:clearScreen",
  "app:redraw",
  "app:exit",
  "history:previous",
  "history:next",
]);

/** The contexts whose bindings the command-line tool applies. */
export const CLI_CONTEXTS: readonly string[] = ["Global", "Chat"];

export type BindingSupport = { applied: true } | { applied: false; reason: string };

/** Whether the app applies a binding, and why not when it does not. */
export function appSupport(binding: KeyBinding): BindingSupport {
  if (!APP_CONTEXTS.includes(binding.context)) {
    return { applied: false, reason: `The app has no ${binding.context} context.` };
  }
  if (binding.action === null) return { applied: true };
  if (dawgActionId(binding.action) !== null || commandActionName(binding.action) !== null) {
    return { applied: true };
  }
  if (APP_ACTION_COMMANDS[binding.action] !== undefined) return { applied: true };
  return { applied: false, reason: `The app has no ${binding.action}.` };
}

/** Whether the command-line tool applies a binding, and why not when it does not. */
export function cliSupport(binding: KeyBinding): BindingSupport {
  if (!CLI_CONTEXTS.includes(binding.context)) {
    return { applied: false, reason: `dawg's terminal has no ${binding.context} context.` };
  }
  if (binding.chord.some((stroke) => stroke.cmd)) {
    return { applied: false, reason: "Terminals do not send the Command key." };
  }
  if (binding.action === null) return { applied: true };
  if (commandActionName(binding.action) !== null) return { applied: true };
  if (dawgActionId(binding.action) !== null) {
    return { applied: false, reason: "dawg: actions are the app's." };
  }
  if (CLI_ACTIONS.has(binding.action)) return { applied: true };
  return { applied: false, reason: `dawg's terminal has no ${binding.action}.` };
}
