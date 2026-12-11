/**
 * The keybindings files in the window: keys as window shortcuts, which bindings apply and why
 * not, an action's keys after the files (a default key taken or unbound, a key added), and key
 * presses matched one chord at a time, by context, with typing left alone.
 */
import { describe, expect, it } from "vitest";
import type {
  AppKeybinding,
  KeybindingsState,
  KeystrokeInfo,
} from "../../../shared/keybindings.ts";
import {
  buildKeymap,
  CHORD_TIMEOUT_MS,
  chatKeyTaken,
  effectiveKeys,
  KeymapMatcher,
  type PressPlace,
  pressUnbound,
  strokeShortcut,
} from "./keymap.ts";
import type { KeyPress } from "./keys.ts";
import { commandById } from "./registry.ts";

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
  target: AppKeybinding["target"],
  reason: string | null = null,
): AppKeybinding {
  return {
    context,
    keys,
    chord: keys.split(" ").map(stroke),
    action: target?.kind === "action" ? `dawg:${target.id}` : null,
    origin: "dawg",
    path: "/Users/you/.dawg/keybindings.json",
    target,
    reason,
  };
}

function state(...bindings: AppKeybinding[]): KeybindingsState {
  return { files: [], bindings, overridden: [], problems: [] };
}

const known = (id: string) => commandById(id)?.run !== undefined;

function press(key: string, mods: Partial<Omit<KeyPress, "key">> = {}): KeyPress {
  return { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods };
}

const ANYWHERE: PressPlace = { chat: false, typing: false, terminal: false };
const IN_CHAT: PressPlace = { chat: true, typing: true, terminal: false };
const IN_FIELD: PressPlace = { chat: false, typing: true, terminal: false };

describe("keys from the file", () => {
  it("become window shortcuts, Command as ⌘ on a Mac only", () => {
    expect(strokeShortcut(stroke("cmd+shift+k"), "darwin")).toEqual({
      key: "k",
      mod: true,
      shift: true,
    });
    expect(strokeShortcut(stroke("ctrl+escape"), "darwin")).toEqual({ key: "Escape", ctrl: true });
    expect(strokeShortcut(stroke("space"), "darwin")).toEqual({ key: " " });
    expect(strokeShortcut(stroke("cmd+k"), "linux")).toBeNull();
    expect(strokeShortcut(stroke("wheelup"), "darwin")).toBeNull();
  });
});

describe("the keymap", () => {
  it("applies what the app can run and says why it skips the rest", () => {
    const keymap = buildKeymap(
      state(
        binding("Global", "cmd+j", { kind: "action", id: "palette.toggle" }),
        binding("Global", "cmd+u", { kind: "action", id: "no.such.action" }),
        binding("Select", "ctrl+q", null, "The app has no Select context."),
        binding("Chat", "ctrl+g", { kind: "command", name: "compact" }),
      ),
      "darwin",
      known,
    );
    expect(keymap.entries.map((entry) => entry.binding.keys)).toEqual(["ctrl+g", "cmd+j"]);
    expect(keymap.skipped.map((entry) => entry.reason)).toEqual([
      "No app action is called “no.such.action”.",
      "The app has no Select context.",
    ]);
  });

  it("gives an action its bound keys and drops a default key a binding took", () => {
    const palette = commandById("palette.toggle");
    const stop = commandById("session.stop");
    if (!palette || !stop) throw new Error("missing actions");
    const keymap = buildKeymap(
      state(
        binding("Global", "cmd+j", { kind: "action", id: "palette.toggle" }),
        binding("Global", "escape", { kind: "unbind" }),
        binding("Global", "cmd+k cmd+s", { kind: "command", name: "compact" }),
      ),
      "darwin",
      known,
    );
    expect(effectiveKeys(palette, keymap)).toEqual([{ key: "j", mod: true }]);
    expect(effectiveKeys(stop, keymap)).toEqual([]);
    expect(effectiveKeys(stop, buildKeymap(state(), "darwin", known))).toEqual([{ key: "Escape" }]);
  });
});

describe("matching key presses", () => {
  const keymap = buildKeymap(
    state(
      binding("Global", "ctrl+k ctrl+s", { kind: "action", id: "settings.open" }),
      binding("Global", "ctrl+x", { kind: "action", id: "palette.toggle" }),
      binding("Global", "?", { kind: "action", id: "help.shortcuts" }),
      binding("Chat", "ctrl+x", { kind: "command", name: "clear" }),
      binding("Global", "escape", { kind: "unbind" }),
    ),
    "darwin",
    known,
  );

  it("waits for the rest of a chord, then runs it", () => {
    const matcher = new KeymapMatcher(() => keymap, "darwin");
    expect(matcher.feed(press("k", { ctrlKey: true }), ANYWHERE)).toEqual({ kind: "pending" });
    // A modifier pressed on its own keeps the chord waiting.
    expect(matcher.feed(press("Control", { ctrlKey: true }), ANYWHERE)).toEqual({
      kind: "pending",
    });
    const result = matcher.feed(press("s", { ctrlKey: true }), ANYWHERE);
    expect(result.kind === "match" && result.entry.target).toEqual({
      kind: "action",
      id: "settings.open",
    });
    expect(matcher.pending).toBe(false);
  });

  it("drops a chord after three seconds, and counts a key that breaks one on its own", () => {
    let now = 0;
    const matcher = new KeymapMatcher(
      () => keymap,
      "darwin",
      () => now,
    );
    matcher.feed(press("k", { ctrlKey: true }), ANYWHERE);
    now = CHORD_TIMEOUT_MS + 1;
    expect(matcher.feed(press("s", { ctrlKey: true }), ANYWHERE)).toEqual({ kind: "none" });
    matcher.feed(press("k", { ctrlKey: true }), ANYWHERE);
    const broken = matcher.feed(press("x", { ctrlKey: true }), ANYWHERE);
    expect(broken.kind === "match" && broken.entry.binding.context).toBe("Global");
  });

  it("prefers the message field's binding there, and leaves plain keys to typing", () => {
    const matcher = new KeymapMatcher(() => keymap, "darwin");
    const inChat = matcher.feed(press("x", { ctrlKey: true }), IN_CHAT);
    expect(inChat.kind === "match" && inChat.entry.target).toEqual({
      kind: "command",
      name: "clear",
    });
    expect(matcher.feed(press("?", { shiftKey: true }), IN_FIELD)).toEqual({ kind: "none" });
    const help = matcher.feed(press("?", { shiftKey: true }), ANYWHERE);
    expect(help.kind === "match" && help.entry.target).toEqual({
      kind: "action",
      id: "help.shortcuts",
    });
  });

  // Round 8 (review): a null takes the key only from the action it was bound to.
  it("does not match an unbound key, so the press goes on to the window's other handlers", () => {
    const matcher = new KeymapMatcher(() => keymap, "darwin");
    expect(matcher.feed(press("Escape"), ANYWHERE)).toEqual({ kind: "none" });
    expect(matcher.pending).toBe(false);
  });

  it("knows which keys a message-field binding takes, and which press a null decides", () => {
    expect(chatKeyTaken(keymap, { key: "x", ctrl: true })).toBe(true);
    expect(chatKeyTaken(keymap, { key: "Tab", shift: true })).toBe(false);
    expect(pressUnbound(keymap, press("Escape"), ANYWHERE, "darwin")).toBe(true);
    expect(pressUnbound(keymap, press("x", { ctrlKey: true }), IN_CHAT, "darwin")).toBe(false);
  });

  it("leaves an unbound chord's first key free (the docs' reclaiming of ⌃X)", () => {
    const reclaimed = buildKeymap(
      state(
        binding("Global", "ctrl+x ctrl+k", { kind: "unbind" }),
        binding("Global", "ctrl+x ctrl+e", { kind: "unbind" }),
        binding("Global", "ctrl+x", { kind: "action", id: "palette.toggle" }),
        binding("Global", "ctrl+j ctrl+k", { kind: "unbind" }),
      ),
      "darwin",
      known,
    );
    const matcher = new KeymapMatcher(() => reclaimed, "darwin");
    const result = matcher.feed(press("x", { ctrlKey: true }), ANYWHERE);
    expect(result.kind === "match" && result.entry.target).toEqual({
      kind: "action",
      id: "palette.toggle",
    });
    expect(matcher.pending).toBe(false);
    // With no key of its own, the first key is the window's again.
    expect(matcher.feed(press("j", { ctrlKey: true }), ANYWHERE)).toEqual({ kind: "none" });
    expect(matcher.pending).toBe(false);
  });

  it("leaves ⌃-keys in the terminal to the shell", () => {
    const matcher = new KeymapMatcher(() => keymap, "darwin");
    expect(
      matcher.feed(press("x", { ctrlKey: true }), { chat: false, typing: true, terminal: true }),
    ).toEqual({ kind: "none" });
  });
});
