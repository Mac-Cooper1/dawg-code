/**
 * Language servers on the compat side: a plugin's server configuration checked strictly, finding
 * the well-known servers a project's languages call for, and their report items.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  detectLanguageServers,
  extensionList,
  languageServerFromItemName,
  languageServerItemName,
  languageServerReportItems,
  parseLspServerConfig,
  programDirs,
  programFinder,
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

  test("names and lists", () => {
    expect(languageServerItemName("gopls")).toBe("Language server: gopls");
    expect(languageServerFromItemName("Language server: gopls")).toBe("gopls");
    expect(languageServerFromItemName("Sandbox: x")).toBeNull();
    expect(extensionList([".ts"])).toBe(".ts");
    expect(extensionList([".ts", ".tsx", ".js"])).toBe(".ts, .tsx and .js");
  });
});
