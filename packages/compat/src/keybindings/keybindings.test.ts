/**
 * Keybindings: keystroke syntax, the file's format and its faults, dawg's file over Claude
 * Code's key by key, chords and unbinding, what the app and the terminal apply, and the report.
 */
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseKeybindingsText, readKeybindingsFile } from "./file.ts";
import { formatChord, parseKeys, parseKeystroke } from "./keys.ts";
import {
  createKeybindingsFile,
  KEYBINDINGS_TEMPLATE,
  keybindingsSources,
  loadKeybindings,
} from "./load.ts";
import { ChordMatcher, keystroke } from "./matcher.ts";
import { keybindingsReportItems } from "./report.ts";
import { appSupport, cliSupport } from "./support.ts";

let root: string;
let home: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dawg-keybindings-")));
  home = join(root, "home");
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
}

const dawg: CompatSource = { path: "/h/.dawg/keybindings.json", origin: "dawg", scope: "user" };

describe("keystrokes", () => {
  it("reads modifiers by every documented name, in any case", () => {
    expect(parseKeys("Control+Shift+K")).toMatchObject({ ok: true, text: "ctrl+shift+k" });
    expect(parseKeys("opt+p")).toMatchObject({ ok: true, text: "alt+p" });
    expect(parseKeys("meta+p")).toMatchObject({ ok: true, text: "alt+p" });
    expect(parseKeys("super+k")).toMatchObject({ ok: true, text: "cmd+k" });
    expect(parseKeys("esc")).toMatchObject({ ok: true, text: "escape" });
    expect(parseKeys("ctrl++")).toMatchObject({ ok: true, text: "ctrl++" });
  });

  it("reads chords as keystrokes separated by spaces", () => {
    const parsed = parseKeys("ctrl+k  ctrl+s");
    expect(parsed).toMatchObject({ ok: true, text: "ctrl+k ctrl+s" });
    if (parsed.ok) expect(formatChord(parsed.chord)).toBe("ctrl+k ctrl+s");
  });

  it("names a misspelled modifier, a missing key and an unknown key", () => {
    expect(parseKeystroke("ctl+k")).toMatchObject({ ok: false });
    expect(parseKeys("ctrl+ k")).toMatchObject({
      ok: false,
      message: expect.stringMatching(/space/),
    });
    expect(parseKeys("ctrl+banana")).toMatchObject({ ok: false });
  });
});

describe("a keybindings file", () => {
  it("reads blocks by context, unbinding with null", () => {
    const file = parseKeybindingsText(
      JSON.stringify({
        $schema: "x",
        bindings: [
          { context: "Chat", bindings: { "ctrl+e": "chat:externalEditor", "ctrl+s": null } },
          { context: "Global", bindings: { "ctrl+x ctrl+p": "dawg:palette.toggle" } },
        ],
      }),
      dawg,
    );
    expect(file.status).toBe("loaded");
    expect(file.bindings.map((b) => [b.context, b.keys, b.action])).toEqual([
      ["Chat", "ctrl+e", "chat:externalEditor"],
      ["Chat", "ctrl+s", null],
      ["Global", "ctrl+x ctrl+p", "dawg:palette.toggle"],
    ]);
  });

  it("skips each bad binding with a problem and keeps the rest", () => {
    const file = parseKeybindingsText(
      JSON.stringify({
        extra: true,
        bindings: [
          { context: "Nowhere", bindings: { "ctrl+a": "chat:submit" } },
          {
            context: "Chat",
            bindings: {
              "ctl+k": "chat:submit",
              "ctrl+y": "chat:sumbit",
              "ctrl+c": "chat:submit",
              "ctrl+u": 3,
              "ctrl+g": "command:compact",
              "Ctrl+G": "command:clear",
            },
          },
          "nonsense",
        ],
      }),
      dawg,
    );
    expect(file.status).toBe("partly-supported");
    expect(file.bindings.map((b) => [b.keys, b.action])).toEqual([["ctrl+g", "command:clear"]]);
    expect(file.problems.map((p) => p.message)).toEqual([
      "Ignored field: extra.",
      "“Nowhere” is not a context, so block 1 is skipped.",
      "“ctl” in “ctl+k” is not a modifier. The binding is skipped.",
      "“chat:sumbit” is not an action, so it is skipped and the key keeps what it did.",
      "Ctrl+C always interrupts and cannot be rebound, so it is skipped.",
      "Its action is not a name or null, so it is skipped.",
      "ctrl+g is bound twice in Chat; the later one is used.",
      "Block 3 is not an object, so it is skipped.",
    ]);
  });

  it("is invalid when it is not JSON or not the documented shape", () => {
    expect(parseKeybindingsText("{", dawg).status).toBe("invalid");
    expect(parseKeybindingsText("[]", dawg).status).toBe("invalid");
    expect(parseKeybindingsText('{"bindings": {}}', dawg).status).toBe("invalid");
    expect(parseKeybindingsText("", dawg).status).toBe("loaded");
  });
});

describe("dawg's file over Claude Code's", () => {
  it("wins key by key, unbinding included, and keeps Claude Code's other keys", async () => {
    const [own, theirs] = keybindingsSources(home) as [CompatSource, CompatSource];
    await put(theirs.path, {
      bindings: [
        {
          context: "Chat",
          bindings: { "ctrl+e": "chat:externalEditor", "ctrl+g": "command:compact" },
        },
      ],
    });
    await put(own.path, { bindings: [{ context: "Chat", bindings: { "ctrl+e": null } }] });
    const resolved = await loadKeybindings({ homeDir: home });
    expect(resolved.bindings.map((b) => [b.keys, b.action, b.source.origin])).toEqual([
      ["ctrl+e", null, "dawg"],
      ["ctrl+g", "command:compact", "claude"],
    ]);
    expect(resolved.overridden.map((b) => b.keys)).toEqual(["ctrl+e"]);
  });

  it("reports a single key that a chord in the same context starts", async () => {
    await put(keybindingsSources(home)[0]?.path as string, {
      bindings: [
        {
          context: "Chat",
          bindings: { "ctrl+x": "chat:newline", "ctrl+x ctrl+k": "command:clear" },
        },
      ],
    });
    const resolved = await loadKeybindings({ homeDir: home });
    expect(resolved.problems.map((p) => p.message)).toEqual([
      "ctrl+x starts the chord ctrl+x ctrl+k in Chat, so it waits for the chord instead.",
    ]);
  });

  it("lets a single key in dawg's file shadow a chord of Claude Code's that it starts", async () => {
    const [own, theirs] = keybindingsSources(home) as [CompatSource, CompatSource];
    await put(theirs.path, {
      bindings: [
        {
          context: "Chat",
          bindings: { "ctrl+x ctrl+k": "command:compact", "ctrl+y": "command:a" },
        },
        { context: "Global", bindings: { "ctrl+x ctrl+k": "command:clear" } },
      ],
    });
    await put(own.path, { bindings: [{ context: "Chat", bindings: { "ctrl+x": "chat:submit" } }] });
    const resolved = await loadKeybindings({ homeDir: home });
    expect(resolved.bindings.map((b) => [b.context, b.keys, b.source.origin])).toEqual([
      ["Chat", "ctrl+x", "dawg"],
      ["Chat", "ctrl+y", "claude"],
      // Another context is another key.
      ["Global", "ctrl+x ctrl+k", "claude"],
    ]);
    expect(resolved.overridden.map((b) => [b.context, b.keys])).toEqual([
      ["Chat", "ctrl+x ctrl+k"],
    ]);
    expect(resolved.problems.map((p) => [p.source.origin, p.message])).toEqual([
      ["claude", "ctrl+x ctrl+k is shadowed in Chat by ctrl+x in dawg's file, which wins."],
    ]);
  });

  it("lets a chord in dawg's file shadow Claude Code's single key, and an unbinding neither", async () => {
    const [own, theirs] = keybindingsSources(home) as [CompatSource, CompatSource];
    await put(theirs.path, {
      bindings: [
        { context: "Chat", bindings: { "ctrl+x": "chat:submit", "ctrl+q ctrl+w": "command:b" } },
      ],
    });
    await put(own.path, {
      bindings: [
        { context: "Chat", bindings: { "ctrl+x ctrl+k": "command:compact", "ctrl+q": null } },
      ],
    });
    const resolved = await loadKeybindings({ homeDir: home });
    expect(resolved.overridden.map((b) => b.keys)).toEqual(["ctrl+x"]);
    expect(resolved.problems.map((p) => p.message)).toEqual([
      "ctrl+x is shadowed in Chat by ctrl+x ctrl+k in dawg's file, which wins.",
    ]);
    expect(resolved.bindings.map((b) => b.keys)).toEqual([
      "ctrl+x ctrl+k",
      "ctrl+q",
      "ctrl+q ctrl+w",
    ]);
  });

  it("reloads by reading the files again", async () => {
    const path = keybindingsSources(home)[0]?.path as string;
    await put(path, { bindings: [{ context: "Chat", bindings: { "ctrl+g": "command:a" } }] });
    expect((await loadKeybindings({ homeDir: home })).bindings[0]?.action).toBe("command:a");
    await put(path, { bindings: [{ context: "Chat", bindings: { "ctrl+g": "command:b" } }] });
    expect((await loadKeybindings({ homeDir: home })).bindings[0]?.action).toBe("command:b");
  });
});

describe("chords", () => {
  const k = keystroke("k", { ctrl: true });
  const s = keystroke("s", { ctrl: true });
  const g = keystroke("g", { ctrl: true });

  it("waits for the rest of a chord, then matches it", () => {
    const matcher = new ChordMatcher([
      { chord: [k, s], value: "save" },
      { chord: [g], value: "go" },
    ]);
    expect(matcher.feed(k)).toEqual({ kind: "pending", keys: "ctrl+k" });
    expect(matcher.feed(s)).toEqual({ kind: "match", value: "save", keys: "ctrl+k ctrl+s" });
    expect(matcher.feed(g)).toEqual({ kind: "match", value: "go", keys: "ctrl+g" });
  });

  it("drops a chord after 3 seconds, or when another key breaks it", () => {
    let now = 0;
    const matcher = new ChordMatcher([{ chord: [k, s], value: "save" }], { now: () => now });
    matcher.feed(k);
    now = 3001;
    expect(matcher.feed(s)).toEqual({ kind: "none", dropped: "ctrl+k" });
    matcher.feed(k);
    expect(matcher.feed(g)).toEqual({ kind: "broken", dropped: "ctrl+k" });
    expect(matcher.pending).toBe(false);
  });

  it("matches an unbinding as its null", () => {
    const matcher = new ChordMatcher<string | null>([{ chord: [s], value: null }]);
    expect(matcher.feed(s)).toEqual({ kind: "match", value: null, keys: "ctrl+s" });
  });

  it("leaves an unbound chord's first key free (the docs' reclaiming of ctrl+x)", () => {
    const x = keystroke("x", { ctrl: true });
    const e = keystroke("e", { ctrl: true });
    const matcher = new ChordMatcher<string | null>([
      { chord: [x, k], value: null },
      { chord: [x, e], value: null },
      { chord: [x], value: "chat:submit" },
    ]);
    expect(matcher.feed(x)).toEqual({ kind: "match", value: "chat:submit", keys: "ctrl+x" });
    expect(matcher.pending).toBe(false);
    // With no key of its own, the first key does what it did before.
    const bare = new ChordMatcher<string | null>([{ chord: [x, k], value: null }]);
    expect(bare.feed(x)).toEqual({ kind: "none", dropped: null });
    // A chord still bound keeps its prefix waiting.
    const mixed = new ChordMatcher<string | null>([
      { chord: [x, k], value: null },
      { chord: [x, e], value: "edit" },
    ]);
    expect(mixed.feed(x)).toEqual({ kind: "pending", keys: "ctrl+x" });
  });
});

describe("what dawg applies", () => {
  const binding = (context: string, keys: string, action: string | null) => {
    const parsed = parseKeys(keys);
    if (!parsed.ok) throw new Error(parsed.message);
    return { context, keys: parsed.text, chord: parsed.chord, action, source: dawg };
  };

  it("applies the app's actions in the app and the terminal's in the terminal", () => {
    expect(appSupport(binding("Global", "cmd+j", "dawg:palette.toggle")).applied).toBe(true);
    expect(appSupport(binding("Chat", "ctrl+t", "app:toggleTodos")).applied).toBe(true);
    expect(appSupport(binding("Chat", "ctrl+p", "history:previous"))).toEqual({
      applied: false,
      reason: "The app has no history:previous.",
    });
    expect(cliSupport(binding("Chat", "ctrl+p", "history:previous")).applied).toBe(true);
    expect(cliSupport(binding("Global", "cmd+j", "command:compact")).applied).toBe(false);
    expect(cliSupport(binding("Select", "ctrl+q", "select:cancel"))).toEqual({
      applied: false,
      reason: "dawg's terminal has no Select context.",
    });
  });
});

describe("the file /keybindings makes", () => {
  it("creates dawg's file once and never touches Claude Code's", async () => {
    const created = await createKeybindingsFile(home);
    expect(created).toEqual({ path: join(home, ".dawg", "keybindings.json"), created: true });
    expect(await readFile(created.path, "utf8")).toBe(KEYBINDINGS_TEMPLATE);
    expect(parseKeybindingsText(KEYBINDINGS_TEMPLATE, dawg).status).toBe("loaded");
    await writeFile(created.path, "{}");
    expect((await createKeybindingsFile(home)).created).toBe(false);
    expect(await readFile(created.path, "utf8")).toBe("{}");
  });
});

describe("the report", () => {
  it("lists each file with its bindings, problems and what dawg lacks", async () => {
    await put(join(home, ".claude", "keybindings.json"), {
      bindings: [{ context: "Chat", bindings: { "ctrl+e": "chat:externalEditor", "ctrl+g": "x" } }],
    });
    await put(join(home, ".dawg", "keybindings.json"), "{");
    const items = await keybindingsReportItems({ homeDir: home, projectDir: null });
    expect(items.map((i) => [i.source.origin, i.status])).toEqual([
      ["dawg", "invalid"],
      ["claude", "partly-supported"],
    ]);
    expect(items[1]?.notes).toEqual([
      "1 binding in effect.",
      "ctrl+g in Chat: “x” is not an action, so it is skipped and the key keeps what it did.",
      "ctrl+e in Chat: The app has no chat:externalEditor.",
    ]);
  });
});

describe("reading the file", () => {
  it("refuses a FIFO or a huge file without waiting on it or reading it", async () => {
    const fifo = join(root, "fifo");
    execFileSync("mkfifo", [fifo]);
    const linked = join(home, ".dawg", "keybindings.json");
    await mkdir(dirname(linked), { recursive: true });
    await symlink(fifo, linked);
    const pipe = await readKeybindingsFile({ path: linked, origin: "dawg", scope: "user" });
    expect([pipe.status, pipe.problems[0]?.message]).toEqual([
      "invalid",
      "It is not a regular file.",
    ]);
    const big = join(home, ".claude", "keybindings.json");
    await put(big, "");
    await truncate(big, 400 * 1024 * 1024);
    const huge = await readKeybindingsFile({ path: big, origin: "claude", scope: "user" });
    expect([huge.status, huge.problems[0]?.message]).toEqual(["invalid", "The file is too large."]);
  });
});
