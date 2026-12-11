/**
 * Keybindings in the terminal: readline's keys as keystrokes, dawg's file over Claude Code's,
 * chords, unbinding, `command:<name>`, the actions the line editor has, and reloading.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliKeybindings, cliKeystroke, type LineEditor, type ReadlineKey } from "./keybindings.ts";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "dawg-cli-keys-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function bindings(origin: "dawg" | "claude", value: unknown): Promise<void> {
  const file = path.join(home, `.${origin}`, "keybindings.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** A line editor that records what reaches it. */
function editor(): LineEditor & { got: string[]; closed: boolean } {
  const got: string[] = [];
  const fake = {
    got,
    closed: false,
    _ttyWrite: (sequence: string, key: ReadlineKey | undefined) => {
      got.push(`${key?.ctrl ? "ctrl+" : ""}${key?.name ?? sequence}`);
    },
    write: () => {},
    close: () => {
      fake.closed = true;
    },
  };
  return fake;
}

const press = (e: LineEditor, name: string, extra: ReadlineKey = {}) =>
  e._ttyWrite?.(extra.sequence ?? name, { name, ...extra });

describe("keys from readline", () => {
  it("become keystrokes", () => {
    expect(cliKeystroke({ name: "k", ctrl: true }, "\u000b")).toEqual({
      key: "k",
      ctrl: true,
      alt: false,
      shift: false,
      cmd: false,
    });
    expect(cliKeystroke({ name: "return" }, "\r")?.key).toBe("enter");
    expect(cliKeystroke({ name: "p", meta: true }, "\u001bp")?.alt).toBe(true);
    expect(cliKeystroke({ sequence: "/" }, "/")?.key).toBe("/");
    expect(cliKeystroke(undefined, "pasted text")).toBeNull();
  });
});

describe("the bindings at the prompt", () => {
  it("apply dawg's file over Claude Code's, chords and unbinding included", async () => {
    await bindings("claude", {
      bindings: [
        { context: "Chat", bindings: { "ctrl+p": "history:previous", "ctrl+g": "chat:submit" } },
      ],
    });
    await bindings("dawg", {
      bindings: [
        {
          context: "Chat",
          bindings: {
            "ctrl+g": null,
            "ctrl+x ctrl+k": "command:compact",
            "ctrl+n": "history:next",
          },
        },
      ],
    });
    const ran: string[] = [];
    const notices: string[] = [];
    const keys = new CliKeybindings({
      homeDir: home,
      runCommand: (name) => ran.push(name),
      notice: (text) => notices.push(text),
      watch: () => ({ close: () => {} }),
    });
    const e = editor();
    await keys.attach(e);
    press(e, "a");
    press(e, "p", { ctrl: true });
    press(e, "g", { ctrl: true });
    press(e, "n", { ctrl: true });
    press(e, "x", { ctrl: true });
    press(e, "k", { ctrl: true });
    // The null takes ⌃G from Claude Code's binding; the editor gets the key as usual.
    expect(e.got).toEqual(["a", "up", "ctrl+g", "down", "ctrl+e", "ctrl+u"]);
    expect(ran).toEqual(["compact"]);
    expect(notices).toEqual([]);
    keys.close();
  });

  // Round 8 (review): a null takes a key only from the action it was bound to.
  it("keeps an unbound Esc the editor's, and takes an unbound Return from submitting", async () => {
    await bindings("dawg", {
      bindings: [
        { context: "Global", bindings: { escape: null } },
        { context: "Chat", bindings: { enter: null, up: null } },
      ],
    });
    const keys = new CliKeybindings({
      homeDir: home,
      runCommand: () => {},
      notice: () => {},
      watch: () => ({ close: () => {} }),
    });
    const e = editor();
    await keys.attach(e);
    press(e, "escape", { sequence: "\u001b" });
    press(e, "return", { sequence: "\r" });
    press(e, "up", { sequence: "\u001b[A" });
    press(e, "b");
    expect(e.got).toEqual(["escape", "b"]);
    keys.close();
  });

  it("gives a reclaimed chord prefix its own key at once, over Claude Code's chord", async () => {
    await bindings("claude", {
      bindings: [{ context: "Chat", bindings: { "ctrl+x ctrl+j": "command:compact" } }],
    });
    // The docs' example: unbind the ctrl+x chords, then bind ctrl+x alone.
    await bindings("dawg", {
      bindings: [
        {
          context: "Chat",
          bindings: { "ctrl+x ctrl+k": null, "ctrl+x ctrl+e": null, "ctrl+x": "chat:submit" },
        },
      ],
    });
    const ran: string[] = [];
    const notices: string[] = [];
    const keys = new CliKeybindings({
      homeDir: home,
      runCommand: (name) => ran.push(name),
      notice: (text) => notices.push(text),
      watch: () => ({ close: () => {} }),
    });
    const e = editor();
    await keys.attach(e);
    press(e, "x", { ctrl: true });
    expect(e.got).toEqual(["return"]);
    press(e, "j", { ctrl: true });
    expect(e.got).toEqual(["return", "ctrl+j"]);
    expect(ran).toEqual([]);
    expect(notices).toEqual([
      "Keybindings (.claude/keybindings.json): ctrl+x ctrl+j: ctrl+x ctrl+j is shadowed in Chat by ctrl+x in dawg's file, which wins.",
    ]);
    keys.close();
  });

  it("names a binding the terminal cannot apply, and a broken file", async () => {
    await bindings("dawg", {
      bindings: [
        { context: "Chat", bindings: { "ctrl+t": "app:toggleTodos", "cmd+k": "command:clear" } },
      ],
    });
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "keybindings.json"), "{");
    const notices: string[] = [];
    const keys = new CliKeybindings({
      homeDir: home,
      runCommand: () => {},
      notice: (text) => notices.push(text),
      watch: () => ({ close: () => {} }),
    });
    await keys.attach(editor());
    expect(notices).toEqual([
      expect.stringMatching(
        /^Keybindings \(\.claude\/keybindings\.json\): The file is not valid JSON/,
      ),
      "Keybindings: ctrl+t: dawg's terminal has no app:toggleTodos.",
      "Keybindings: cmd+k: Terminals do not send the Command key.",
    ]);
    keys.close();
  });

  it("reloads when either file changes", async () => {
    await bindings("dawg", {
      bindings: [{ context: "Chat", bindings: { "ctrl+g": "command:a" } }],
    });
    const ran: string[] = [];
    const changed: (() => void)[] = [];
    const keys = new CliKeybindings({
      homeDir: home,
      runCommand: (name) => ran.push(name),
      notice: () => {},
      watch: (_dir, onChange) => {
        changed.push(onChange);
        return { close: () => {} };
      },
    });
    const e = editor();
    await keys.attach(e);
    expect(changed).toHaveLength(2);
    press(e, "g", { ctrl: true });
    await bindings("dawg", {
      bindings: [{ context: "Chat", bindings: { "ctrl+g": "command:b" } }],
    });
    await keys.reload();
    press(e, "g", { ctrl: true });
    expect(ran).toEqual(["a", "b"]);
    keys.close();
  });

  it("exits on app:exit and leaves the editor as it was when closed", async () => {
    await bindings("dawg", {
      bindings: [{ context: "Global", bindings: { "ctrl+q": "app:exit" } }],
    });
    const keys = new CliKeybindings({
      homeDir: home,
      runCommand: () => {},
      notice: () => {},
      watch: () => ({ close: () => {} }),
    });
    const e = editor();
    const original = e._ttyWrite;
    await keys.attach(e);
    press(e, "q", { ctrl: true });
    expect(e.closed).toBe(true);
    keys.close();
    expect(e._ttyWrite).toBe(original);
  });
});
