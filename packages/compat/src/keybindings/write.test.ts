/**
 * The keybindings writer (round 8): dawg's own file only, changed in place and atomically, with
 * everything it does not touch kept, and never through a link out of `~/.dawg` or into Claude
 * Code's files.
 */
import { execFileSync } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsWriteError } from "../settings/write.ts";
import { MAX_KEYBINDINGS_BYTES } from "./file.ts";
import { loadKeybindings } from "./load.ts";
import { editKeybindingsFile, keybindingsWriteProblem } from "./write.ts";

let root: string;
let home: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "dawg-keybindings-write-")));
  home = join(root, "home");
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const dawgFile = () => join(home, ".dawg", "keybindings.json");
const claudeFile = () => join(home, ".claude", "keybindings.json");

async function put(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

async function json(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

/** Every file under a folder, with its bytes, to show nothing there changed. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    out[path] = await readFile(path, "utf8");
  }
  return out;
}

const edit = (edits: Parameters<typeof editKeybindingsFile>[0]["edits"]) =>
  editKeybindingsFile({ homeDir: home, edits });

describe("writing dawg's keybindings file", () => {
  it("makes the file when it is missing, readable as the reader reads it", async () => {
    const result = await edit([
      { context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" },
    ]);
    expect(result).toEqual({ path: dawgFile(), changed: true });
    expect(await json(dawgFile())).toEqual({
      $docs: "https://code.claude.com/docs/en/keybindings",
      bindings: [{ context: "Global", bindings: { "cmd+j": "dawg:palette.toggle" } }],
    });
    expect((await stat(dawgFile())).mode & 0o777).toBe(0o644);
    const loaded = await loadKeybindings({ homeDir: home });
    expect(loaded.bindings.map((b) => [b.context, b.keys, b.action])).toEqual([
      ["Global", "cmd+j", "dawg:palette.toggle"],
    ]);
  });

  it("keeps what it does not change: fields, other contexts, and entries it cannot read", async () => {
    // Written as text: `__proto__` in an object literal would not be an ordinary key.
    await put(
      dawgFile(),
      `{
        "$schema": "https://www.schemastore.org/claude-code-keybindings.json",
        "theirs": { "keep": [1, 2, 3] },
        "bindings": [
          "not a block",
          { "context": "Select", "bindings": { "ctrl+q": "select:cancel" } },
          {
            "context": "Global",
            "note": "kept",
            "bindings": {
              "ctl+k": "dawg:palette.toggle",
              "Cmd+J": "dawg:help.shortcuts",
              "ctrl+y": "chat:nothingLikeThis",
              "__proto__": "kept as a key"
            }
          },
          { "context": "Nowhere", "bindings": { "ctrl+z": "app:redraw" } }
        ]
      }`,
    );
    await edit([{ context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" }]);
    // Key order and all: the same text as the file with only the one value changed.
    const written = JSON.stringify(JSON.parse(await readFile(dawgFile(), "utf8")));
    expect(written).toBe(
      JSON.stringify(
        JSON.parse(`{
          "$schema": "https://www.schemastore.org/claude-code-keybindings.json",
          "theirs": { "keep": [1, 2, 3] },
          "bindings": [
            "not a block",
            { "context": "Select", "bindings": { "ctrl+q": "select:cancel" } },
            {
              "context": "Global",
              "note": "kept",
              "bindings": {
                "ctl+k": "dawg:palette.toggle",
                "Cmd+J": "dawg:palette.toggle",
                "ctrl+y": "chat:nothingLikeThis",
                "__proto__": "kept as a key"
              }
            },
            { "context": "Nowhere", "bindings": { "ctrl+z": "app:redraw" } }
          ]
        }`),
      ),
    );
    expect(written).toContain('"__proto__":"kept as a key"');
  });

  it("adds to the last block of a context, or a new block, and removes from every block", async () => {
    await put(dawgFile(), {
      bindings: [
        { context: "Global", bindings: { "cmd+j": "dawg:palette.toggle" } },
        { context: "Chat", bindings: { "ctrl+g": "command:compact" } },
        { context: "Global", bindings: { "cmd+j": "dawg:help.shortcuts" } },
      ],
    });
    await edit([
      { context: "Global", keys: "ctrl+k ctrl+s", action: "dawg:settings.open" },
      { context: "Chat", keys: "shift+tab", action: null },
      { context: "Global", keys: "cmd+j", remove: true },
    ]);
    expect(await json(dawgFile())).toEqual({
      bindings: [
        { context: "Global", bindings: {} },
        { context: "Chat", bindings: { "ctrl+g": "command:compact", "shift+tab": null } },
        { context: "Global", bindings: { "ctrl+k ctrl+s": "dawg:settings.open" } },
      ],
    });
  });

  it("writes nothing when nothing changes, and never makes a file only to remove", async () => {
    expect(await edit([{ context: "Global", keys: "cmd+j", remove: true }])).toEqual({
      path: dawgFile(),
      changed: false,
    });
    await expect(stat(dawgFile())).rejects.toThrow();
    await put(dawgFile(), { bindings: [{ context: "Global", bindings: { "cmd+j": null } }] });
    const before = await stat(dawgFile());
    expect((await edit([{ context: "Global", keys: "Cmd+J", action: null }])).changed).toBe(false);
    expect((await stat(dawgFile())).ino).toBe(before.ino);
  });

  it("replaces the file in one step and keeps its permission bits", async () => {
    await put(dawgFile(), { bindings: [] });
    await chmod(dawgFile(), 0o600);
    const before = await stat(dawgFile());
    await edit([{ context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" }]);
    const after = await stat(dawgFile());
    // A new file renamed over the old one: never half written, and no leftovers beside it.
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
    expect(await readdir(dirname(dawgFile()))).toEqual(["keybindings.json"]);
  });

  it("queues edits made at once, so none is lost", async () => {
    await Promise.all(
      ["1", "2", "3", "4"].map((digit) =>
        edit([{ context: "Global", keys: `cmd+${digit}`, action: "dawg:palette.toggle" }]),
      ),
    );
    const loaded = await loadKeybindings({ homeDir: home });
    expect(loaded.bindings.map((b) => b.keys).sort()).toEqual(["cmd+1", "cmd+2", "cmd+3", "cmd+4"]);
  });

  it("checks each change: contexts, keys, actions and reserved keys", async () => {
    const refused = async (change: Parameters<typeof edit>[0][number], pattern: RegExp) => {
      await expect(edit([change])).rejects.toThrow(pattern);
      await expect(edit([change])).rejects.toBeInstanceOf(SettingsWriteError);
    };
    await refused({ context: "Nowhere", keys: "cmd+j", action: null }, /not a keybindings context/);
    await refused({ context: "Global", keys: "ctl+j", action: null }, /not a modifier/);
    await refused({ context: "Global", keys: "cmd+j", action: "app:nothing" }, /not an action/);
    await refused(
      { context: "Global", keys: "ctrl+c", action: "dawg:help.shortcuts" },
      /cannot be rebound/,
    );
    await refused({ context: "Global", keys: "ctrl+k ctrl+d", action: null }, /cannot be rebound/);
    await expect(edit([])).rejects.toThrow(/no keybinding change/);
    await expect(stat(dawgFile())).rejects.toThrow();
  });
});

describe("what the writer refuses", () => {
  const change = [{ context: "Global", keys: "cmd+j", action: "dawg:palette.toggle" }] as const;

  it("a file that does not parse, saying so, and leaves it as it is", async () => {
    for (const [text, pattern] of [
      ["{", /is not valid JSON; fix it by hand first/],
      ["[1, 2]", /does not hold a JSON object/],
      ['{"bindings": {"context": "Global"}}', /"bindings" that is not a list/],
    ] as const) {
      await put(dawgFile(), text);
      await expect(edit([...change])).rejects.toThrow(pattern);
      expect(await readFile(dawgFile(), "utf8")).toBe(text);
      expect(await keybindingsWriteProblem(home)).toMatch(pattern);
    }
  });

  it("a link out of ~/.dawg, or onto another of dawg's files", async () => {
    const outside = join(root, "elsewhere.json");
    await put(outside, { bindings: [] });
    await mkdir(join(home, ".dawg"), { recursive: true });
    await symlink(outside, dawgFile());
    await expect(edit([...change])).rejects.toThrow(/is a link to .*elsewhere\.json/);
    expect(await json(outside)).toEqual({ bindings: [] });
    expect(await keybindingsWriteProblem(home)).toMatch(/not dawg's keybindings file/);

    await rm(dawgFile());
    await put(join(home, ".dawg", "settings.json"), { model: "kept" });
    await symlink(join(home, ".dawg", "settings.json"), dawgFile());
    await expect(edit([...change])).rejects.toThrow(/not dawg's keybindings file/);
    expect(await json(join(home, ".dawg", "settings.json"))).toEqual({ model: "kept" });
  });

  it("Claude Code's file, by a link, a hard link or a ~/.dawg that is ~/.claude", async () => {
    await put(claudeFile(), { bindings: [{ context: "Chat", bindings: { "ctrl+g": null } }] });
    const before = await snapshot(join(home, ".claude"));

    await mkdir(join(home, ".dawg"), { recursive: true });
    await symlink(claudeFile(), dawgFile());
    await expect(edit([...change])).rejects.toThrow(/\.claude/);

    await rm(dawgFile());
    await link(claudeFile(), dawgFile());
    await expect(edit([...change])).rejects.toThrow(/hard link/);
    expect(await keybindingsWriteProblem(home)).toMatch(/hard link/);

    await rm(join(home, ".dawg"), { recursive: true });
    await symlink(join(home, ".claude"), join(home, ".dawg"));
    await expect(edit([...change])).rejects.toThrow(/\.claude/);

    expect(await snapshot(join(home, ".claude"))).toEqual(before);
  });

  // Round 8 (review): the rename would put a plain file in the link's place.
  it("a link whose target is missing, and leaves the link as it is", async () => {
    await mkdir(join(home, ".dawg"), { recursive: true });
    for (const target of [join(root, "dotfiles", "keybindings.json"), "missing.json"]) {
      await rm(dawgFile(), { force: true });
      await symlink(target, dawgFile());
      await expect(edit([...change])).rejects.toThrow(/is a link to .*, which does not exist/);
      expect(await keybindingsWriteProblem(home)).toMatch(/which does not exist/);
      expect((await lstat(dawgFile())).isSymbolicLink()).toBe(true);
    }
  });

  // Round 8 (review): the reader drops a file over its limit, every binding with it.
  it("a change that would make the file larger than the reader reads", async () => {
    const big = JSON.stringify({ note: "x".repeat(MAX_KEYBINDINGS_BYTES - 60) }, null, 2);
    await put(dawgFile(), `${big}\n`);
    await expect(edit([...change])).rejects.toThrow(/larger than 512 KB/);
    expect(await readFile(dawgFile(), "utf8")).toBe(`${big}\n`);
    // Removing still works: it makes the file smaller.
    await expect(edit([{ context: "Global", keys: "cmd+j", remove: true }])).resolves.toEqual({
      path: dawgFile(),
      changed: false,
    });
  });

  it("anything but a regular file", async () => {
    await mkdir(join(home, ".dawg"), { recursive: true });
    execFileSync("mkfifo", [dawgFile()]);
    await expect(edit([...change])).rejects.toThrow(/not a regular file/);
    expect(await keybindingsWriteProblem(home)).toMatch(/not a regular file/);
  });

  it("but writes through a ~/.dawg that is a link to the person's own folder", async () => {
    const dotfiles = join(root, "dotfiles", "dawg");
    await mkdir(dotfiles, { recursive: true });
    await symlink(dotfiles, join(home, ".dawg"));
    expect(await keybindingsWriteProblem(home)).toBeNull();
    await edit([...change]);
    expect(await json(join(dotfiles, "keybindings.json"))).toMatchObject({
      bindings: [{ context: "Global", bindings: { "cmd+j": "dawg:palette.toggle" } }],
    });
  });

  it("has no problem with a missing or good file", async () => {
    expect(await keybindingsWriteProblem(home)).toBeNull();
    await put(dawgFile(), { bindings: [] });
    expect(await keybindingsWriteProblem(home)).toBeNull();
  });
});
