/**
 * The contexts and actions the keybindings docs list (code.claude.com/docs/en/keybindings,
 * "Contexts" and "Available actions"), for checking a file. Two forms name no fixed action:
 * `command:<name>` runs the slash command `/<name>`, and dawg adds `dawg:<id>` for its own app's
 * actions (Settings → Shortcuts lists the ids).
 */

export const KEYBINDING_CONTEXTS: readonly string[] = [
  "Global",
  "Chat",
  "Autocomplete",
  "Settings",
  "Confirmation",
  "Tabs",
  // Added (round 8): documented since; a block for it was skipped as an unknown context.
  "PermissionPrompt",
  "Help",
  "Transcript",
  "HistorySearch",
  "Task",
  "ThemePicker",
  "Attachments",
  "Footer",
  "MessageSelector",
  "DiffDialog",
  "DiffPanel",
  "ModelPicker",
  "EffortSlider",
  "Select",
  "Plugin",
  "AbovePrompt",
  "AbovePromptInput",
  "AbovePromptSelect",
  "Pane",
  "PaneField",
  "Agents",
  "Scroll",
];

/** Every documented action, by namespace. */
const ACTIONS: Readonly<Record<string, readonly string[]>> = {
  app: [
    "interrupt",
    "exit",
    "redraw",
    "toggleTodos",
    "toggleTranscript",
    "toggleReplTab",
    "cycleDiffBase",
    "diffFileListUp",
    "diffFileListDown",
    "toggleDiffNoiseFilter",
    "toggleDiffPreSession",
  ],
  history: ["search", "previous", "next"],
  chat: [
    "cancel",
    "clearInput",
    "clearScreen",
    "killAgents",
    "cycleMode",
    "modelPicker",
    "fastMode",
    "thinkingToggle",
    "submit",
    "queueSubmit",
    "sendNow",
    "newline",
    "undo",
    "externalEditor",
    "stash",
    "imagePaste",
  ],
  autocomplete: ["accept", "dismiss", "previous", "next"],
  confirm: ["yes", "no", "previous", "next", "nextField", "previousField", "toggle", "cycleMode"],
  permission: ["toggleDebug"],
  permissionPrompt: ["reportUnwanted"],
  transcript: ["toggleShowAll", "exit"],
  historySearch: ["next", "accept", "cancel", "execute", "cycleScope"],
  task: ["background"],
  theme: ["toggleSyntaxHighlighting"],
  help: ["dismiss"],
  tabs: ["next", "previous"],
  attachments: ["next", "previous", "remove", "exit"],
  footer: ["next", "previous", "up", "down", "openSelected", "clearSelection", "close", "dismiss"],
  // Older names the docs say still work in the rewind list and the diff viewer.
  messageSelector: ["up", "down", "top", "bottom", "select"],
  diff: [
    "dismiss",
    "previousSource",
    "nextSource",
    "previousFile",
    "nextFile",
    "back",
    "viewDetails",
  ],
  modelPicker: ["decreaseEffort", "increaseEffort", "thisSessionOnly"],
  effortSlider: ["decreaseEffort", "increaseEffort", "toggleUltracode", "thisSessionOnly"],
  select: ["next", "previous", "pageUp", "pageDown", "first", "last", "accept", "cancel"],
  plugin: ["toggle", "install", "favorite"],
  abovePrompt: [
    "toggle",
    "focus",
    "next",
    "previous",
    "press",
    "leave",
    "highlightNext",
    "highlightPrevious",
  ],
  pane: [
    "scrollUp",
    "scrollDown",
    "pageUp",
    "pageDown",
    "top",
    "bottom",
    "grow",
    "shrink",
    "close",
    "next",
    "previous",
  ],
  settings: ["search", "retry", "fixUsage"],
  agents: ["switchView", "togglePin", "find", "rename", "previousGroup", "nextGroup"],
  voice: ["pushToTalk"],
  scroll: [
    "lineUp",
    "lineDown",
    "pageUp",
    "pageDown",
    "top",
    "bottom",
    "halfPageUp",
    "halfPageDown",
    "fullPageUp",
    "fullPageDown",
  ],
  selection: [
    "copy",
    "clear",
    "extendLeft",
    "extendRight",
    "extendUp",
    "extendDown",
    "extendLineStart",
    "extendLineEnd",
  ],
};

export const DOCUMENTED_ACTIONS: ReadonlySet<string> = new Set(
  Object.entries(ACTIONS).flatMap(([namespace, names]) =>
    names.map((name) => `${namespace}:${name}`),
  ),
);

/** `command:<name>`: runs `/<name>`. */
export function commandActionName(action: string): string | null {
  const match = /^command:([A-Za-z0-9][\w:.-]*)$/.exec(action);
  return match?.[1] ?? null;
}

/** `dawg:<id>`: one of dawg's own app actions, by its id ("dawg:palette.toggle"). */
export function dawgActionId(action: string): string | null {
  const match = /^dawg:([a-z][\w.-]*)$/.exec(action);
  return match?.[1] ?? null;
}

/** True for an action a file may name. */
export function isKnownAction(action: string): boolean {
  return (
    DOCUMENTED_ACTIONS.has(action) ||
    commandActionName(action) !== null ||
    dawgActionId(action) !== null
  );
}
