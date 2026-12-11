/**
 * Language servers on the compat side: a plugin's server configuration checked strictly, finding
 * the well-known servers a project's languages call for, and their report items.
 */
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  detectLanguageServers,
  extensionList,
  IgnoreDeadlineError,
  ignored,
  languageServerFromItemName,
  languageServerItemName,
  languageServerReportItems,
  parseGitignore,
  parseLspServerConfig,
  programDirs,
  programFinder,
  wildmatch,
} from "./index.ts";

let root: string;
let home: string;
let project: string;
let bin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-compat-lsp-"));
  home = join(root, "home");
  project = join(root, "proj");
  bin = join(root, "bin");
  await mkdir(home, { recursive: true });
  await mkdir(join(project, "src"), { recursive: true });
  await mkdir(bin, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function program(name: string, mode = 0o755): Promise<string> {
  const file = join(bin, name);
  await writeFile(file, "#!/bin/sh\nexit 0\n");
  await chmod(file, mode);
  return file;
}

describe("a plugin's server configuration", () => {
  test("takes the documented fields, with defaults", () => {
    const read = parseLspServerConfig("go", {
      command: "gopls",
      args: ["serve"],
      extensionToLanguage: { ".GO": "go" },
      env: { A: "1" },
      startupTimeout: 5000,
      maxRestarts: 0,
      restartOnCrash: false,
    });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.config).toMatchObject({
      command: "gopls",
      args: ["serve"],
      extensionToLanguage: { ".go": "go" },
      transport: "stdio",
      env: { A: "1" },
      startupTimeout: 5000,
      shutdownTimeout: null,
      requestTimeout: null,
      maxRestarts: 0,
      restartOnCrash: false,
      diagnostics: true,
      workspaceFolder: null,
    });
  });

  test("an unknown key, a wrong type or a missing part makes it invalid", () => {
    const bad = (value: unknown) => {
      const read = parseLspServerConfig("x", value);
      return read.ok ? null : read.problem;
    };
    expect(bad("gopls")).toContain("should be an object");
    expect(bad({ command: "gopls", extensionToLanguage: { ".go": "go" }, colour: 1 })).toContain(
      "unknown key colour",
    );
    expect(bad({ extensionToLanguage: { ".go": "go" } })).toContain("command is required");
    expect(bad({ command: "go pls", extensionToLanguage: { ".go": "go" } })).toContain(
      "put arguments in args",
    );
    expect(bad({ command: "gopls", extensionToLanguage: {} })).toContain("at least one");
    expect(bad({ command: "gopls", extensionToLanguage: { go: "go" } })).toContain("starting");
    expect(
      bad({ command: "gopls", args: "serve", extensionToLanguage: { ".go": "go" } }),
    ).toContain("list of strings");
    expect(
      bad({ command: "gopls", extensionToLanguage: { ".go": "go" }, transport: "pipe" }),
    ).toContain("transport");
    expect(
      bad({ command: "gopls", extensionToLanguage: { ".go": "go" }, startupTimeout: 0 }),
    ).toContain("startupTimeout");
    expect(
      bad({ command: "gopls", extensionToLanguage: { ".go": "go" }, env: { A: 1 } }),
    ).toContain("env");
    // An absolute path may hold spaces (macOS folders often do).
    expect(
      bad({ command: "/Applications/My Tools/gopls", extensionToLanguage: { ".go": "go" } }),
    ).toBeNull();
  });
});

describe("round 9: .gitignore rules", () => {
  test("names anywhere, paths from the file's folder, folders only, and taking back", () => {
    const rules = [
      parseGitignore("/p", "# c\n*.log\n/build\ndocs/*.md\ncache/\n!keep.log\n\\#hash\n"),
      parseGitignore("/p/sub", "local.txt\n"),
    ];
    expect(ignored(rules, "/p/a/b/x.log", false)).toBe(true);
    expect(ignored(rules, "/p/a/keep.log", false)).toBe(false);
    expect(ignored(rules, "/p/build", true)).toBe(true);
    expect(ignored(rules, "/p/a/build", true)).toBe(false);
    expect(ignored(rules, "/p/docs/r.md", false)).toBe(true);
    expect(ignored(rules, "/p/x/docs/r.md", false)).toBe(false);
    expect(ignored(rules, "/p/x/cache", true)).toBe(true);
    expect(ignored(rules, "/p/x/cache", false)).toBe(false);
    expect(ignored(rules, "/p/#hash", false)).toBe(true);
    expect(ignored(rules, "/p/sub/local.txt", false)).toBe(true);
    expect(ignored(rules, "/p/local.txt", false)).toBe(false);
    // A cloned project's file: overlong patterns, and ones git cannot use, are left out.
    const wild = [parseGitignore("/p", `${"a".repeat(300)}\n[abc\n**/**/**/**/x\n`)];
    expect(wild[0]?.rules).toHaveLength(1);
    expect(ignored(wild, "/p/a/b/x", false)).toBe(true);
  });

  test("git's wildcards: *, ?, [...], ** between slashes, and escapes", () => {
    expect(wildmatch("*.log", "a.log")).toBe(true);
    expect(wildmatch("*.log", "a/b.log")).toBe(false);
    expect(wildmatch("a?c", "abc")).toBe(true);
    expect(wildmatch("a?c", "a/c")).toBe(false);
    expect(wildmatch("[a-c]x", "bx")).toBe(true);
    expect(wildmatch("[!a-c]x", "bx")).toBe(false);
    expect(wildmatch("[^a-c]x", "dx")).toBe(true);
    expect(wildmatch("[]]x", "]x")).toBe(true);
    expect(wildmatch("[[:digit:]]x", "7x")).toBe(true);
    expect(wildmatch("[[:bogus:]]x", "7x")).toBe(false);
    expect(wildmatch("a[/]b", "a/b")).toBe(false);
    expect(wildmatch("\\*x", "*x")).toBe(true);
    expect(wildmatch("\\*x", "ax")).toBe(false);
    expect(wildmatch("**/foo", "foo")).toBe(true);
    expect(wildmatch("**/foo", "a/b/foo")).toBe(true);
    expect(wildmatch("a/**/b", "a/b")).toBe(true);
    expect(wildmatch("a/**/b", "a/x/y/b")).toBe(true);
    expect(wildmatch("a/**/b", "ax/b")).toBe(false);
    expect(wildmatch("abc/**", "abc/x/y")).toBe(true);
    expect(wildmatch("abc/**", "abc")).toBe(false);
    // `**` that is not a whole part is a plain `*`.
    expect(wildmatch("a**b", "axxb")).toBe(true);
    expect(wildmatch("a**b", "ax/b")).toBe(false);
    expect(wildmatch("café*", "café.txt")).toBe(true);
    expect(wildmatch("[abc", "a")).toBe(false);
    // Trailing spaces go unless escaped.
    expect(ignored([parseGitignore("/p", "x.txt   \n")], "/p/x.txt", false)).toBe(true);
    expect(ignored([parseGitignore("/p", "y\\ \n")], "/p/y ", false)).toBe(true);
  });

  test("review: matching takes time in line with the name, whatever the pattern", () => {
    // Backtracking matchers take seconds at 45 characters and hours at 120 for this pattern.
    const file = parseGitignore("/p", `${"*a".repeat(9)}b\n${"*a".repeat(100)}\n`);
    expect(file.rules).toHaveLength(2);
    const started = performance.now();
    expect(ignored([file], `/p/${"a".repeat(120)}`, false)).toBe(true);
    expect(ignored([file], `/p/${"a".repeat(99)}`, false)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  test("review: a deadline stops matching between rules", () => {
    const file = parseGitignore("/p", Array.from({ length: 200 }, (_, i) => `n${i}`).join("\n"));
    expect(() => ignored([file], "/p/x", false, Date.now() - 1)).toThrow(IgnoreDeadlineError);
    expect(ignored([file], "/p/n199", false)).toBe(true);
  });
});

describe("finding programs", () => {
  test("PATH first, then the usual install folders; relative folders are ignored", () => {
    const dirs = programDirs(home, `/a/bin:relative/bin::${bin}`);
    expect(dirs[0]).toBe("/a/bin");
    expect(dirs[1]).toBe(bin);
    expect(dirs).toContain("/opt/homebrew/bin");
    expect(dirs).toContain(join(home, ".cargo", "bin"));
    expect(dirs.some((d) => d.startsWith("relative"))).toBe(false);
  });

  test("only executable regular files count; a path must be absolute", async () => {
    const gopls = await program("gopls");
    // Made-up names, so programs installed on this Mac cannot answer.
    await program("dawg-test-not-executable", 0o644);
    await mkdir(join(bin, "dawg-test-folder"));
    const find = programFinder({ homeDir: home, path: bin });
    expect(await find("gopls")).toBe(gopls);
    expect(await find("dawg-test-not-executable")).toBeNull();
    expect(await find("dawg-test-folder")).toBeNull();
    expect(await find(gopls)).toBe(gopls);
    expect(await find("bin/gopls")).toBeNull();
    expect(await find("")).toBeNull();
  });
});

describe("the project's language servers", () => {
  test("a marker file or a source file at the root or in src/ shows the language", async () => {
    await writeFile(join(project, "go.mod"), "module x\n");
    await writeFile(join(project, "src", "main.py"), "print(1)\n");
    await writeFile(join(project, "notes.txt"), "");
    const gopls = await program("gopls");
    // Only the fake program: a server installed on this Mac must not change the answer.
    const find = async (name: string) => (name === "gopls" ? gopls : null);
    const found = await detectLanguageServers({ projectDir: project, homeDir: home, find });
    expect(found.map((f) => [f.server.name, f.command, f.evidence])).toEqual([
      ["pyright-langserver", null, join(project, "src", "main.py")],
      ["gopls", gopls, join(project, "go.mod")],
    ]);
  });

  test("report items: installed ones run with consent, missing ones say how to install", async () => {
    await writeFile(join(project, "go.mod"), "module x\n");
    await writeFile(join(project, "Cargo.toml"), "[package]\n");
    const gopls = await program("gopls");
    const find = async (name: string) => (name === "gopls" ? gopls : null);
    const items = await languageServerReportItems(
      { projectDir: project, homeDir: home } as Parameters<typeof languageServerReportItems>[0],
      find,
    );
    const go = items.find((i) => i.name === "Language server: gopls");
    expect(go).toMatchObject({
      kind: "other",
      status: "loaded",
      source: { path: gopls, origin: "dawg", scope: "project" },
      languageServer: { server: "gopls", state: "ready", extensions: [".go"] },
    });
    expect(go?.languageServer?.command).toBe(`${gopls} serve`);
    const rust = items.find((i) => i.name === "Language server: rust-analyzer");
    expect(rust).toMatchObject({
      status: "not-supported",
      languageServer: { state: "not-installed" },
    });
    expect(rust?.notes.join(" ")).toContain("rustup component add rust-analyzer");
    expect(
      await languageServerReportItems(
        { projectDir: null, homeDir: home } as unknown as Parameters<
          typeof languageServerReportItems
        >[0],
        find,
      ),
    ).toEqual([]);
  });

  test("round 9: files anywhere in the project count, nearest first", async () => {
    const deep = join(project, "services", "api", "internal");
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "server.go"), "package x\n");
    await mkdir(join(project, "tools"), { recursive: true });
    await writeFile(join(project, "tools", "go.mod"), "module t\n");
    const found = await detectLanguageServers({
      projectDir: project,
      homeDir: home,
      find: async () => null,
    });
    // tools/ is nearer than services/api/internal, and a marker counts before other files.
    expect(found.map((f) => [f.server.name, f.evidence])).toEqual([
      ["gopls", join(project, "tools", "go.mod")],
    ]);
  });

  test("round 9: dependencies, builds, hidden folders and ignored files are not searched", async () => {
    const put = async (relative: string) => {
      const file = join(project, relative);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "");
    };
    await put("node_modules/pkg/index.rs");
    await put("vendor/lib.rb");
    await put("target/debug/build.c");
    await put(".venv/lib/site.py");
    await put("generated/schema.go");
    await put("app/out.swift");
    await put("app/keep.lua");
    await writeFile(join(project, ".gitignore"), "# built\ngenerated/\n*.swift\n");
    await writeFile(join(project, "app", ".gitignore"), "*.lua\n!keep.lua\n");
    const found = await detectLanguageServers({
      projectDir: project,
      homeDir: home,
      find: async () => null,
    });
    expect(found.map((f) => f.server.name)).toEqual(["lua-language-server"]);
  });

  test("review: a cloned .gitignore cannot make detection slow", async () => {
    await writeFile(join(project, ".gitignore"), `${"*a".repeat(9)}b\n`);
    await writeFile(join(project, "a".repeat(120)), "");
    await writeFile(join(project, "main.go"), "package main\n");
    const started = performance.now();
    const found = await detectLanguageServers({
      projectDir: project,
      homeDir: home,
      find: async () => null,
    });
    expect(found.map((f) => f.server.name)).toEqual(["gopls"]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("review: a .gitignore is read only as a file of its own, and only its start", async () => {
    await writeFile(join(project, "main.go"), "package main\n");
    // A link, here to rules outside the project, is not read.
    await writeFile(join(root, "elsewhere"), "*.go\n");
    await symlink(join(root, "elsewhere"), join(project, ".gitignore"));
    const go = () =>
      detectLanguageServers({ projectDir: project, homeDir: home, find: async () => null });
    expect((await go()).map((f) => f.server.name)).toEqual(["gopls"]);
    // A huge one (sparse, so it takes no room) is read only as far as its first rules.
    await rm(join(project, ".gitignore"));
    await writeFile(join(project, ".gitignore"), "*.go\n");
    await truncate(join(project, ".gitignore"), 600 * 1024 * 1024);
    const started = performance.now();
    expect(await go()).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("round 9: the search stops at its depth, entries and time", async () => {
    let dir = project;
    for (let i = 0; i < 5; i++) dir = join(dir, `d${i}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "x.py"), "");
    const go = (limits: object) =>
      detectLanguageServers({ projectDir: project, homeDir: home, find: async () => null, limits });
    expect((await go({})).map((f) => f.server.name)).toEqual(["pyright-langserver"]);
    expect(await go({ maxDepth: 4 })).toEqual([]);
    expect(await go({ maxEntries: 2 })).toEqual([]);
    expect(await go({ maxMs: -1 })).toEqual([]);
  });

  test("names and lists", () => {
    expect(languageServerItemName("gopls")).toBe("Language server: gopls");
    expect(languageServerFromItemName("Language server: gopls")).toBe("gopls");
    expect(languageServerFromItemName("Sandbox: x")).toBeNull();
    expect(extensionList([".ts"])).toBe(".ts");
    expect(extensionList([".ts", ".tsx", ".js"])).toBe(".ts, .tsx and .js");
  });
});
