/**
 * Review (2026-12-16): the file tools and the shell check find a protected name in every spelling
 * the Mac's disk takes for it, and the disk does take them: `.mcp.jſon` is `.mcp.json` on APFS.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bash, edit, PROJECT, reasonType } from "./__fixtures__/helpers.ts";
import { diskFolded } from "./fold.ts";
import { protectedKind } from "./paths.ts";

/**
 * Every code point APFS took for one or more ASCII letters on a Mac running macOS 15.7, by trying
 * all of them against files named by the letters and runs of letters protected names use
 * (2026-12-16), with what it took them for. Capital letters aside.
 */
const DISK_TAKES: readonly (readonly [string, string])[] = [
  ["\u00df", "ss"],
  ["\u017f", "s"],
  ["\u1e9e", "ss"],
  ["\u212a", "k"],
  ["\ufb00", "ff"],
  ["\ufb01", "fi"],
  ["\ufb02", "fl"],
  ["\ufb03", "ffi"],
  ["\ufb04", "ffl"],
  ["\ufb05", "st"],
  ["\ufb06", "st"],
];

/** The first occurrence of `plain` in `name` spelled as `alias`. */
const spell = (name: string, plain: string, alias: string) => name.replace(plain, alias);

describe("names as the disk compares them", () => {
  it("fold every spelling the disk takes for the same letters", () => {
    for (const [alias, plain] of DISK_TAKES) {
      expect(diskFolded(`x${alias}y`), alias).toBe(`x${plain}y`);
    }
    expect(diskFolded(".CLAUDE/SETTINGS.JSON")).toBe(".claude/settings.json");
    // The two ways of writing an accent are one name.
    expect(diskFolded("caf\u00e9")).toBe(diskFolded("cafe\u0301"));
  });

  it("keep apart names the disk keeps apart", () => {
    expect(diskFolded("settings.json")).not.toBe(diskFolded("setting.json"));
    expect(diskFolded("\u0131")).not.toBe("i"); // dotless i
    expect(diskFolded("\uff43")).not.toBe("c"); // fullwidth c
  });
});

describe("protected names in another spelling", () => {
  const spellings: [string, string][] = [
    [".mcp.json", spell(".mcp.json", "s", "\u017f")],
    [".vscode/tasks.json", spell(".vscode/tasks.json", "s", "\u017f")],
    [".bashrc", spell(".bashrc", "s", "\u017f")],
    [".gitconfig", spell(".gitconfig", "fi", "\ufb01")],
    [".profile", spell(".profile", "fi", "\ufb01")],
    [".gitmodules", spell(".gitmodules", "s", "\u017f")],
    [".husky/pre-commit", spell(".husky/pre-commit", "s", "\u017f")],
    [".pgpass", spell(".pgpass", "ss", "\u00df")],
    [".pgpass", spell(".pgpass", "ss", "\u1e9e")],
    [".claude.json", spell(".claude.json", "s", "\u017f")],
    ["Library/LaunchAgents/x.plist", spell("Library/LaunchAgents/x.plist", "s/", "\u017f/")],
    ["Library/StartupItems/x", spell("Library/StartupItems/x", "St", "\ufb06")],
    [".config/systemd/user/x", spell(".config/systemd/user/x", "st", "\ufb05")],
    [".config/fish/config.fish", spell(".config/fish/config.fish", "fi", "\ufb01")],
    [".ssh/authorized_keys", spell(".ssh/authorized_keys", "ss", "\u00df")],
    [".git-credentials", spell(".git-credentials", "s", "\u017f")],
  ];

  it("are the paths the file tools always ask about", () => {
    for (const [plain, other] of spellings) {
      const kind = protectedKind(`/p/${plain}`);
      expect(kind, plain).not.toBeNull();
      expect(protectedKind(`/p/${other}`), other).toBe(kind);
    }
  });

  it("ask in acceptEdits and under an allow rule, for an edit and a command alike", () => {
    for (const [, other] of spellings.slice(0, 6)) {
      const file = `${PROJECT}/${other}`;
      const d = edit([file], { mode: "acceptEdits", allow: ["Edit", "Write"] });
      expect(d.behavior, other).toBe("ask");
      expect(reasonType(d), other).toMatch(/^protected:/);
      expect(bash(`echo x > '${other}'`, { mode: "acceptEdits", allow: ["Bash"] }).behavior).toBe(
        "ask",
      );
    }
  });

  it("leave the names that only look alike to a person", () => {
    for (const name of [
      "src/Claude.ts",
      "docs/SETTINGS.JSON.md",
      ".claude-notes/x.md",
      ".vscode-test/x.json",
      "notes.mcp.json",
      ".bashrc.d.md",
    ]) {
      expect(protectedKind(`/p/${name}`), name).toBeNull();
      expect(edit([`${PROJECT}/${name}`], { mode: "acceptEdits" }).behavior, name).toBe("allow");
    }
  });
});

// The table above is what this Mac's disk does; on another disk it is checked again.
const onMac = process.platform === "darwin";

describe.skipIf(!onMac)("the disk itself", () => {
  let dir: string;
  let ignoresCase = false;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "dawg-fold-"));
    writeFileSync(path.join(dir, "x"), "");
    ignoresCase = existsSync(path.join(dir, "X"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("takes each spelling of the table for its letters, where it ignores case", () => {
    if (!ignoresCase) return;
    for (const [alias, plain] of DISK_TAKES) {
      const file = path.join(dir, `0${plain}0`);
      writeFileSync(file, "");
      expect(existsSync(path.join(dir, `0${alias}0`)), alias).toBe(true);
      rmSync(file);
    }
  });
});
