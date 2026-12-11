/**
 * Changing bindings from Settings → Shortcuts: the keys an action has and where they come from,
 * the changes to dawg's file that change, add, remove and reset them, the conflicts shown
 * before saving, and the keystroke a key press records.
 */
import { describe, expect, it } from "vitest";
import type {
  AppKeybinding,
  KeybindingOrigin,
  KeybindingsState,
  KeystrokeInfo,
} from "../../../shared/keybindings.ts";
import { buildKeymap } from "./keymap.ts";
import {
  actionKeys,
  actionTarget,
  blocksSaving,
  changeEdits,
  commandTarget,
  keyConflicts,
  lossNote,
  recordKey,
  removeEdits,
  removeWarning,
  resetEdits,
} from "./keymap-edit.ts";
import type { KeyPress } from "./keys.ts";
import { commandById } from "./registry.ts";
import type { Command } from "./types.ts";

function stroke(text: string): KeystrokeInfo {
  const parts = text.split("+");
  const key = parts.pop() ?? "";
  return {
    key,
    ctrl: parts.includes("ctrl"),
    alt: parts.includes("alt"),
    shift: parts.includes("shift"),
    cmd: parts.includes("cmd"),
  };
}

function binding(
  context: string,
  keys: string,
  action: string | null,
  origin: KeybindingOrigin = "dawg",
): AppKeybinding {
  const target: AppKeybinding["target"] =
    action === null
      ? { kind: "unbind" }
      : action.startsWith("dawg:")
        ? { kind: "action", id: action.slice(5) }
        : action.startsWith("command:")
          ? { kind: "command", name: action.slice(8) }
          : action === "app:interrupt"
            ? { kind: "action", id: "session.stop" }
            : null;
  return {
    context,
    keys,
    chord: keys.split(" ").map(stroke),
    action,
    origin,
    path: origin === "dawg" ? "/home/you/.dawg/keybindings.json" : "/home/you/.claude/k.json",
    target,
    reason: target === null ? "not in the app" : null,
  };
}

function state(bindings: AppKeybinding[], overridden: AppKeybinding[] = []): KeybindingsState {
  return { files: [], bindings, overridden, problems: [] };
}

const known = (id: string) => commandById(id)?.run !== undefined;
const command = (id: string) => commandById(id) as Command;
const titleOf = (id: string) => commandById(id)?.title;

function setup(bindings: AppKeybinding[] = [], overridden: AppKeybinding[] = []) {
  const files = state(bindings, overridden);
  return { files, keymap: buildKeymap(files, "darwin", known) };
}

function conflicts(id: string, keys: string, bindings: AppKeybinding[] = [], context = "Global") {
  const { files, keymap } = setup(bindings);
  return keyConflicts({
    target: actionTarget(command(id)),
    chord: keys.split(" ").map(stroke),
    context: context as "Global" | "Chat",
    keymap,
    state: files,
    os: "darwin",
    titleOf,
  });
}

function press(key: string, mods: Partial<Omit<KeyPress, "key">> = {}): KeyPress {
  return { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods };
}

describe("what the page binds", () => {
  it("names documented actions as the docs do, and the rest dawg:<id>", () => {
    expect(actionTarget(command("session.stop"))).toMatchObject({
      action: "app:interrupt",
      context: "Global",
    });
    expect(actionTarget(command("pane.tasks")).action).toBe("app:toggleTodos");
    expect(actionTarget(command("mode.cycle"))).toMatchObject({
      action: "chat:cycleMode",
      context: "Chat",
    });
    expect(actionTarget(command("palette.toggle")).action).toBe("dawg:palette.toggle");
    expect(commandTarget("compact")).toEqual({
      action: "command:compact",
      context: "Global",
      command: null,
      name: "compact",
    });
  });
});

describe("an action's keys", () => {
  it("are its default keys when the files say nothing", () => {
    const { keymap } = setup();
    expect(actionKeys(actionTarget(command("palette.toggle")), keymap, "darwin")).toEqual([
      expect.objectContaining({ keys: "cmd+k", from: "default", fixed: false }),
    ]);
  });

  it("list the files' keys first, drop an unbound default and put chords last", () => {
    const { keymap } = setup([
      binding("Global", "ctrl+k ctrl+p", "dawg:palette.toggle"),
      binding("Global", "cmd+p", "dawg:palette.toggle"),
      binding("Global", "cmd+k", null),
    ]);
    const keys = actionKeys(actionTarget(command("palette.toggle")), keymap, "darwin");
    expect(keys.map((key) => [key.keys, key.from])).toEqual([
      ["cmd+p", "dawg"],
      ["ctrl+k ctrl+p", "dawg"],
    ]);
  });

  it("keep a default another binding took off the list", () => {
    const { keymap } = setup([binding("Global", "cmd+k", "dawg:settings.open")]);
    expect(actionKeys(actionTarget(command("palette.toggle")), keymap, "darwin")).toEqual([]);
  });

  it("mark keys another part of the window handles as fixed, with where they work", () => {
    const { keymap } = setup();
    const [back] = actionKeys(actionTarget(command("settings.back")), keymap, "darwin");
    expect(back).toMatchObject({ keys: "escape", fixed: true, from: "default" });
    expect(back?.where).toMatch(/Settings/);
  });
});

describe("changes to dawg's file", () => {
  const palette = actionTarget(command("palette.toggle"));

  it("change gives the new key and unbinds the default", () => {
    const { files, keymap } = setup();
    const current = actionKeys(palette, keymap, "darwin");
    expect(changeEdits(palette, current, "cmd+p", "Global", false, files)).toEqual([
      { context: "Global", keys: "cmd+p", action: "dawg:palette.toggle" },
      { context: "Global", keys: "cmd+k", action: null },
    ]);
  });

  it("add keeps the keys it has", () => {
    const { files, keymap } = setup();
    const current = actionKeys(palette, keymap, "darwin");
    expect(changeEdits(palette, current, "cmd+p", "Global", true, files)).toEqual([
      { context: "Global", keys: "cmd+p", action: "dawg:palette.toggle" },
    ]);
  });

  it("change drops dawg's own entries, and unbinds one Claude Code's file has under it", () => {
    const mine = binding("Global", "cmd+p", "dawg:palette.toggle");
    const theirs = binding("Global", "cmd+p", "dawg:palette.toggle", "claude");
    const solo = binding("Global", "cmd+o", "dawg:palette.toggle");
    const { files, keymap } = setup([mine, solo, binding("Global", "cmd+k", null)], [theirs]);
    const current = actionKeys(palette, keymap, "darwin");
    expect(changeEdits(palette, current, "cmd+j", "Global", false, files)).toEqual([
      { context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" },
      { context: "Global", keys: "cmd+p", action: null },
      { context: "Global", keys: "cmd+o", remove: true },
    ]);
  });

  it("remove leaves fixed keys alone", () => {
    const back = actionTarget(command("settings.back"));
    const { files, keymap } = setup();
    expect(removeEdits(back, actionKeys(back, keymap, "darwin"), files)).toEqual([]);
    const current = actionKeys(palette, setup().keymap, "darwin");
    expect(removeEdits(palette, current, files)).toEqual([
      { context: "Global", keys: "cmd+k", action: null },
    ]);
  });

  it("reset drops what dawg's file says about the action, and nothing else", () => {
    const { files } = setup(
      [
        binding("Global", "cmd+p", "dawg:palette.toggle"),
        binding("Global", "cmd+k", null),
        binding("Global", "cmd+u", null),
        binding("Global", "cmd+y", null),
        binding("Global", "cmd+j", "dawg:settings.open"),
        binding("Global", "cmd+i", "dawg:palette.toggle", "claude"),
      ],
      [binding("Global", "cmd+y", "dawg:palette.toggle", "claude")],
    );
    expect(resetEdits(palette, files, "darwin")).toEqual([
      { context: "Global", keys: "cmd+p", remove: true },
      { context: "Global", keys: "cmd+k", remove: true },
      { context: "Global", keys: "cmd+y", remove: true },
    ]);
    expect(resetEdits(palette, setup().files, "darwin")).toEqual([]);
  });

  it("the message field's mode key goes in the Chat context", () => {
    const mode = actionTarget(command("mode.cycle"));
    const { files, keymap } = setup();
    const current = actionKeys(mode, keymap, "darwin");
    expect(current).toEqual([expect.objectContaining({ keys: "shift+tab", context: "Chat" })]);
    expect(changeEdits(mode, current, "alt+m", "Chat", false, files)).toEqual([
      { context: "Chat", keys: "alt+m", action: "chat:cycleMode" },
      { context: "Chat", keys: "shift+tab", action: null },
    ]);
  });
});

describe("conflicts before saving", () => {
  it("refuse a reserved key outright", () => {
    const found = conflicts("palette.toggle", "ctrl+c");
    expect(found).toEqual([expect.objectContaining({ kind: "reserved" })]);
    expect(blocksSaving(found)).toBe(true);
    expect(blocksSaving(conflicts("palette.toggle", "ctrl+k ctrl+d"))).toBe(true);
  });

  it("name the action whose own key it is", () => {
    const found = conflicts("palette.toggle", "cmd+n");
    expect(found).toContainEqual({
      kind: "taken",
      message: expect.stringContaining("“New session…”"),
    });
    expect(blocksSaving(found)).toBe(false);
  });

  it("name another binding in the files with the same key, and which file", () => {
    const found = conflicts("palette.toggle", "cmd+p", [
      binding("Global", "cmd+p", "dawg:settings.open"),
    ]);
    expect(found).toContainEqual({
      kind: "taken",
      message: expect.stringMatching(/“Open Settings” \(dawg’s file\)/),
    });
  });

  it("say what macOS and the menus do with a key", () => {
    expect(conflicts("palette.toggle", "cmd+q")).toContainEqual({
      kind: "system",
      message: expect.stringContaining("quits dawg-code"),
    });
    expect(conflicts("mode.cycle", "ctrl+a", [], "Chat")).toContainEqual({
      kind: "system",
      message: expect.stringContaining("start of the line"),
    });
  });

  it("warn both ways about a key and a chord that starts with it", () => {
    const chord = binding("Global", "ctrl+k ctrl+s", "dawg:settings.open");
    expect(conflicts("palette.toggle", "ctrl+k", [chord])).toContainEqual({
      kind: "prefix",
      message: expect.stringContaining("would wait for the chord"),
    });
    const single = binding("Global", "ctrl+j", "dawg:settings.open");
    expect(conflicts("palette.toggle", "ctrl+j ctrl+x", [single])).toContainEqual({
      kind: "prefix",
      message: expect.stringContaining("as the start of this chord"),
    });
    // A default key as the start of a chord.
    expect(conflicts("settings.open", "cmd+k cmd+s")).toContainEqual({
      kind: "prefix",
      message: expect.stringContaining("“Show the command palette”"),
    });
  });

  it("say a key without modifiers works only outside text fields", () => {
    expect(conflicts("palette.toggle", "j")).toContainEqual({
      kind: "place",
      message: expect.stringContaining("outside text fields"),
    });
    expect(conflicts("palette.toggle", "cmd+j")).toEqual([]);
  });
});

// Round 8 (review): bindings that took keys the person counts on, with no warning.
describe("keys the message field and Stop count on", () => {
  const compact = (keys: string) => {
    const { files, keymap } = setup();
    return keyConflicts({
      target: commandTarget("compact"),
      chord: keys.split(" ").map(stroke),
      context: "Chat",
      keymap,
      state: files,
      os: "darwin",
      titleOf,
    });
  };

  it("refuse the message field's editing keys without ⌘, ⌃ or ⌥", () => {
    for (const keys of ["enter", "shift+enter", "backspace", "delete", "tab", "shift+tab"]) {
      expect(blocksSaving(compact(keys)), keys).toBe(true);
    }
    expect(compact("enter")).toEqual([
      { kind: "reserved", message: expect.stringContaining("Return sends the message") },
    ]);
    expect(blocksSaving(compact("ctrl+enter"))).toBe(false);
    expect(blocksSaving(compact("alt+backspace"))).toBe(false);
    // Cycle mode's own ⇧Tab can be given back to it.
    expect(blocksSaving(conflicts("mode.cycle", "shift+tab", [], "Chat"))).toBe(false);
  });

  it("ask before a character, a space or a cursor key stops working in the message field", () => {
    for (const keys of ["g", "space", "shift+a", "?"]) {
      const found = compact(keys);
      expect(found, keys).toContainEqual({
        kind: "place",
        message: expect.stringContaining("would no longer type it there"),
      });
      expect(blocksSaving(found)).toBe(false);
    }
    expect(compact("up")).toContainEqual({
      kind: "place",
      message: expect.stringContaining("moves the cursor"),
    });
    expect(compact("ctrl+g")).toEqual([]);
    // Outside the message field a plain key keeps its own warning.
    expect(conflicts("palette.toggle", "g")).toContainEqual({
      kind: "place",
      message: expect.stringContaining("outside text fields"),
    });
  });

  it("say that Esc will no longer stop a running turn when Stop loses it", () => {
    const stop = actionTarget(command("session.stop"));
    const { files, keymap } = setup();
    const current = actionKeys(stop, keymap, "darwin");
    const changed = changeEdits(stop, current, "cmd+.", "Global", false, files);
    expect(changed).toContainEqual({ context: "Global", keys: "escape", action: null });
    expect(lossNote(stop, changed)).toMatch(/Esc will no longer stop a running turn/);
    expect(lossNote(stop, changeEdits(stop, current, "cmd+.", "Global", true, files))).toBeNull();
    expect(removeWarning(stop, current, files)).toMatch(/Esc will no longer stop a running turn/);
  });

  it("ask before Remove leaves an action with no keys, and not when it keeps one", () => {
    const palette = actionTarget(command("palette.toggle"));
    const { files, keymap } = setup();
    expect(removeWarning(palette, actionKeys(palette, keymap, "darwin"), files)).toBe(
      "“Show the command palette” will have no shortcut. It stays in the command palette.",
    );
    const back = actionTarget(command("settings.back"));
    expect(removeWarning(back, actionKeys(back, keymap, "darwin"), files)).toBeNull();
    expect(removeWarning(commandTarget("compact"), [], files)).toBeNull();
  });
});

describe("recording a key press", () => {
  it("waits through modifiers", () => {
    expect(recordKey(press("Shift", { shiftKey: true }), "darwin")).toEqual({ kind: "wait" });
    expect(recordKey(press("Meta", { metaKey: true }), "darwin")).toEqual({ kind: "wait" });
  });

  it("writes letters, digits and named keys as the file does", () => {
    expect(
      recordKey(press("K", { metaKey: true, shiftKey: true, code: "KeyK" }), "darwin"),
    ).toEqual({ kind: "stroke", stroke: stroke("shift+cmd+k") });
    expect(recordKey(press("Enter", { ctrlKey: true }), "darwin")).toEqual({
      kind: "stroke",
      stroke: stroke("ctrl+enter"),
    });
    expect(recordKey(press(" ", { altKey: true, code: "Space" }), "darwin")).toEqual({
      kind: "stroke",
      stroke: stroke("alt+space"),
    });
    expect(recordKey(press("F5"), "darwin")).toEqual({ kind: "stroke", stroke: stroke("f5") });
    expect(recordKey(press("ArrowUp", { ctrlKey: true }), "darwin")).toEqual({
      kind: "stroke",
      stroke: stroke("ctrl+up"),
    });
  });

  it("takes the key's own character when ⇧ or ⌥ changes it", () => {
    expect(recordKey(press("?", { shiftKey: true, code: "Slash" }), "darwin")).toEqual({
      kind: "stroke",
      stroke: stroke("shift+/"),
    });
    expect(recordKey(press("˚", { altKey: true, code: "KeyK" }), "darwin")).toEqual({
      kind: "stroke",
      stroke: stroke("alt+k"),
    });
    expect(recordKey(press("л", { ctrlKey: true, code: "KeyK" }), "darwin")).toEqual({
      kind: "stroke",
      stroke: stroke("ctrl+k"),
    });
  });

  it("refuses keys the file cannot write", () => {
    expect(recordKey(press("k", { metaKey: true, code: "KeyK" }), "linux")).toMatchObject({
      kind: "unknown",
    });
    expect(recordKey(press("+", { code: "NumpadAdd" }), "darwin")).toMatchObject({
      kind: "unknown",
    });
    expect(recordKey(press("Unidentified"), "darwin")).toMatchObject({ kind: "unknown" });
  });
});
