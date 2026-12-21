/**
 * Removing a folder a command can write in (./remove-folder.ts): all of it goes and nothing else,
 * links are never followed, and something a command left running, swapping folders for links
 * meanwhile, does not lead the removal outside. (With a plain `rm` the races here fail.)
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultSandboxSettings } from "@dawg/compat";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createStateBag, createTestToolContext } from "../testing/context.ts";
import { createBashTool } from "../tools/bash/bash.ts";
import { type SwapRace, swapRace } from "./__fixtures__/swap-race.ts";
import { emptyFolder, removeFolder } from "./remove-folder.ts";
import { SandboxHost } from "./runtime.ts";
import { SANDBOX_STATE_KEY, SessionSandbox } from "./session.ts";

const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
/** Enough for a plain removal to fail nearly always: it loses files in over half of them. */
const ROUNDS = 8;

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-remove-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("removeFolder", () => {
  it("removes the folder with all in it, whatever the names, and nothing beside it", async () => {
    const names = [
      "plain",
      "-rf",
      'with "quotes" (and) parens',
      "line\nbreak",
      "näme",
      "$(touch x)",
    ];
    for (const name of names) {
      const folder = path.join(root, name);
      await mkdir(path.join(folder, "a", "b"), { recursive: true });
      await writeFile(path.join(folder, "a", "b", "-f"), "x");
      await writeFile(path.join(folder, "read-only"), "x");
      await chmod(path.join(folder, "read-only"), 0o400);
      await writeFile(path.join(root, "beside"), "kept");
      expect(await removeFolder(root, name), name).toBe(true);
      expect(await readdir(root), name).toEqual(["beside"]);
    }
    expect(await removeFolder(root, "never-there")).toBe(true);
    expect(await removeFolder(path.join(root, "no-parent"), "x")).toBe(true);
  });

  it("takes a path inside the parent, whose own links it follows, and no other", async () => {
    await mkdir(path.join(root, "real", "deep", "folder"), { recursive: true });
    await symlink(path.join(root, "real"), path.join(root, "link"));
    expect(await removeFolder(path.join(root, "link"), "deep/folder")).toBe(true);
    expect(await readdir(path.join(root, "real", "deep"))).toEqual([]);
    for (const name of ["", ".", "..", "deep/../..", root]) {
      await expect(removeFolder(path.join(root, "real"), name), name).rejects.toThrow("not inside");
    }
  });

  it("removes a link in the folder's place, and follows none", async () => {
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "file"), "kept");
    await symlink(outside, path.join(root, "link"));
    expect(await removeFolder(root, "link")).toBe(true);
    await mkdir(path.join(root, "folder"));
    await symlink(outside, path.join(root, "folder", "link"));
    expect(await removeFolder(root, "folder")).toBe(true);
    expect(await readFile(path.join(outside, "file"), "utf8")).toBe("kept");
  });

  it.skipIf(!onMac)("can empty the folder of all but one file", async () => {
    const folder = path.join(root, "folder");
    await mkdir(path.join(folder, "a", "note"), { recursive: true });
    await writeFile(path.join(folder, "a", "note", "x"), "x");
    await writeFile(path.join(folder, "note"), "kept");
    expect(await emptyFolder(root, "folder", "note")).toBe(true);
    expect(await readdir(folder)).toEqual(["note"]);
    expect(await readFile(path.join(folder, "note"), "utf8")).toBe("kept");
    expect(await emptyFolder(root, "folder", "other")).toBe(false);
  });

  it.skipIf(!onMac)("removes nothing where a link is on the way to it", async () => {
    const outside = path.join(root, "outside");
    await mkdir(path.join(outside, "folder"), { recursive: true });
    await writeFile(path.join(outside, "folder", "file"), "kept");
    await mkdir(path.join(root, "project"));
    await symlink(outside, path.join(root, "project", "link"));
    expect(await removeFolder(path.join(root, "project"), "link/folder")).toBe(false);
    expect(await readFile(path.join(outside, "folder", "file"), "utf8")).toBe("kept");
  });
});

describe.skipIf(!onMac)("with something a command left running, on a Mac", () => {
  it("stays in the folder", { timeout: 60_000 }, async () => {
    const race = swapRace(root);
    for (let round = 0; round < ROUNDS; round += 1) {
      const folder = path.join(root, `folder${round}`);
      await mkdir(folder);
      const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "${folder}") (literal "/dev/null"))`;
      const left = spawn(
        "/usr/bin/sandbox-exec",
        ["-p", profile, "/bin/sh", "-c", race.line(`"${folder}"`, round)],
        { stdio: "ignore" },
      );
      await new Promise((resolve) => left.once("close", resolve));
      expect(existsSync(path.join(folder, "ready"))).toBe(true);
      await removeFolder(root, `folder${round}`);
      expect(race.lost(), `round ${round}`).toBe(0);
    }
  });

  it("a command's own scratch folder is tidied up in it, and its result is kept", {
    timeout: 60_000,
  }, async () => {
    const race: SwapRace = swapRace(root);
    const project = path.join(root, "project");
    await mkdir(project);
    const host = new SandboxHost();
    const state = createStateBag();
    state.get(
      SANDBOX_STATE_KEY,
      () =>
        new SessionSandbox({
          host,
          settings: () => ({ ...defaultSandboxSettings(), enabled: true }),
          rules: () => ({ allow: [], deny: [] }),
          homeDir: path.join(root, "home"),
        }),
    );
    const test = await createTestToolContext({ cwd: project, state });
    try {
      const run = async (command: string) => {
        const out = await createBashTool({ killGraceMs: 300 }).execute({ command }, test.ctx);
        return out.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
      };
      // The command cannot touch the files itself.
      expect(await run(`rm -f "${race.outside}/file0"`)).toMatch(/not permitted/i);
      for (let round = 0; round < ROUNDS; round += 1) {
        // The newest is this command's: where the shell says which folder it ended in.
        const own = '"$(ls -dt "$TMPDIR"/dawg-shell-* | head -1)"';
        const said = await run(`S=${own}\n${race.line('"$S"', round)}\necho "its result"`);
        expect(said).toContain("its result");
        expect(race.lost(), `round ${round}`).toBe(0);
      }
      const temp = host.tempDir as string;
      // Nothing of an ordinary command stays.
      await run("echo plain");
      const before = new Set(await readdir(temp));
      await run("echo plain");
      expect((await readdir(temp)).filter((name) => !before.has(name))).toEqual([]);
    } finally {
      await test.cleanup();
      await host.close();
    }
  });
});

/**
 * Recursive removals that are plain, and why each may be: nothing a sandboxed command, or a program
 * git starts for dawg-code, can write in the folder while it goes. A new one belongs in
 * `removeFolder`, or here with its reason.
 */
const PLAIN: Readonly<Record<string, string>> = {
  "sandbox/runtime.ts": "`rmSync`, which opens each folder from the one it is in",
  "sandbox/socket-folder.ts": "`rmSync`, which opens each folder from the one it is in",
  "sandbox/own-git.ts": "dawg-code's own `bin`, closed to what git starts",
  "tools/bash/bash.ts": "a command with no sandbox, which has the person's rights anyway",
  "dawgs/store.ts": "renamed out of its commands' reach first, or never had any",
  "dawgs/group-store.ts": "in the data folder's `dawgs`, closed to every sandboxed command",
  "dawgs/trigger-running.ts": "its own file there, closed to every sandboxed command too",
  "dawgs/bring.ts": "a bundle dawg-code wrote itself",
  "session/store.ts": "in the data folder",
  "plugins/manager.ts": "in the data folder",
  "plugins/fetch-archives.ts": "in the data folder",
  "plugins/bin.ts": "in the data folder",
  "tools/ripgrep/install.ts": "in the data folder",
  "testing/context.ts": "tests",
};

describe("every other recursive removal", () => {
  it("is in a file that says why it may be plain", async () => {
    const src = fileURLToPath(new URL("..", import.meta.url));
    const found = new Set<string>();
    for (const entry of await readdir(src, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts"))
        continue;
      const file = path.join(entry.parentPath, entry.name);
      const name = path.relative(src, file);
      if (name.includes("__fixtures__")) continue;
      const text = await readFile(file, "utf8");
      if (/\b(?:rm|rmSync|rmdir)\([^;]*?recursive: true/s.test(text)) found.add(name);
    }
    expect([...found].sort()).toEqual(Object.keys(PLAIN).sort());
    expect((await lstat(path.join(src, "sandbox", "remove-folder.ts"))).isFile()).toBe(true);
  });
});
