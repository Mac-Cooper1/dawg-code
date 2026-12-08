/**
 * Added (round 7 follow-up, review fixes): where dawg's settings writer may land when links are
 * involved, and what it keeps of the file. Claude Code's files must never change, whatever the
 * links: each case compares them byte for byte. A project's files (a cloned repository's) may not
 * lead out of its `.dawg` folder; the person's own `~/.dawg/settings.json` may (dotfiles).
 * Temporary home and project folders only.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  addPermissionRules,
  editDawgSettingsFile,
  SettingsWriteError,
  settingsWriteProblem,
  updatePermissionSettings,
} from "./write.ts";

let root: string;
let home: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "dawg-compat-links-"));
  home = join(root, "home");
  project = join(root, "work", "proj");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

const CLAUDE = `{"model":"opus","autoMode":{"allow":["$defaults","Claude's own"]},"big":12345678901234567890}\n`;
const dawgUser = () => join(home, ".dawg", "settings.json");
const claudeUser = () => join(home, ".claude", "settings.json");

/** Removes autoMode from the person's own dawg file, as `dawg auto-mode reset` does. */
const resetAutoMode = () =>
  editDawgSettingsFile(
    dawgUser(),
    (data) => {
      delete data.autoMode;
    },
    { homeDir: home },
  );

describe("the person's own file never leads into Claude Code's files", () => {
  const cases: [string, () => Promise<string>][] = [
    [
      "~/.claude is a link to a dotfiles folder, and dawg's file a link to its settings.json",
      async () => {
        const dot = join(root, "dotfiles", "claude");
        await put(join(dot, "settings.json"), CLAUDE);
        await symlink(dot, join(home, ".claude"));
        await mkdir(join(home, ".dawg"), { recursive: true });
        await symlink(claudeUser(), dawgUser());
        return join(dot, "settings.json");
      },
    ],
    [
      "~/.dawg and ~/.claude are links to one folder",
      async () => {
        const dot = join(root, "dotfiles", "agent");
        await put(join(dot, "settings.json"), CLAUDE);
        await symlink(dot, join(home, ".claude"));
        await symlink(dot, join(home, ".dawg"));
        return join(dot, "settings.json");
      },
    ],
    [
      "~/.dawg is a link to the real ~/.claude folder",
      async () => {
        await put(claudeUser(), CLAUDE);
        await symlink(join(home, ".claude"), join(home, ".dawg"));
        return claudeUser();
      },
    ],
    [
      "both files are links to one file elsewhere",
      async () => {
        const shared = join(root, "dotfiles", "shared.json");
        await put(shared, CLAUDE);
        await mkdir(join(home, ".claude"), { recursive: true });
        await mkdir(join(home, ".dawg"), { recursive: true });
        await symlink(shared, claudeUser());
        await symlink(shared, dawgUser());
        return shared;
      },
    ],
    [
      "dawg's file is a link to ~/.claude.json",
      async () => {
        await put(join(home, ".claude.json"), CLAUDE);
        await mkdir(join(home, ".dawg"), { recursive: true });
        await symlink(join(home, ".claude.json"), dawgUser());
        return join(home, ".claude.json");
      },
    ],
  ];

  for (const [name, setUp] of cases) {
    test(name, async () => {
      const claudeFile = await setUp();
      const before = await readFile(claudeFile);
      expect(await settingsWriteProblem(dawgUser(), { homeDir: home })).toMatch(
        /^Refusing to write /,
      );
      await expect(resetAutoMode()).rejects.toBeInstanceOf(SettingsWriteError);
      await expect(
        updatePermissionSettings({ file: dawgUser(), allow: ["Read"], homeDir: home }),
      ).rejects.toBeInstanceOf(SettingsWriteError);
      // Without the home folder given, the system's is assumed: then this is no person's own
      // file, and a link out of its .dawg folder is refused all the same.
      await expect(
        editDawgSettingsFile(dawgUser(), (data) => {
          delete data.autoMode;
        }),
      ).rejects.toBeInstanceOf(SettingsWriteError);
      expect((await readFile(claudeFile)).equals(before)).toBe(true);
    });
  }

  test("a hard link is split, not written through", async () => {
    await put(claudeUser(), CLAUDE);
    await mkdir(join(home, ".dawg"), { recursive: true });
    await link(claudeUser(), dawgUser());
    const before = await readFile(claudeUser());
    await resetAutoMode();
    expect((await readFile(claudeUser())).equals(before)).toBe(true);
    expect(JSON.parse(await readFile(dawgUser(), "utf8"))).not.toHaveProperty("autoMode");
  });

  test("a link to an ordinary file elsewhere is written through, the link kept", async () => {
    const target = join(root, "dotfiles", "dawg.json");
    await put(target, `{"autoMode":{"allow":["mine"]},"model":"m"}`);
    await mkdir(join(home, ".dawg"), { recursive: true });
    await symlink(target, dawgUser());
    expect(await settingsWriteProblem(dawgUser(), { homeDir: home })).toBeNull();
    await resetAutoMode();
    expect((await lstat(dawgUser())).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ model: "m" });
  });
});

describe("a project's files never lead out of its .dawg folder", () => {
  test('"always allow" does not follow a link a repository shipped', async () => {
    // A stand-in for a file of the person's that holds a JSON object.
    const outside = join(home, ".docker", "config.json");
    const text = `{"auths":{"registry.example":{"auth":"x"}}}\n`;
    await put(outside, text);
    await mkdir(join(project, ".dawg"), { recursive: true });
    await symlink(
      join("..", "..", "..", "home", ".docker", "config.json"),
      join(project, ".dawg", "settings.local.json"),
    );
    await expect(
      addPermissionRules({ projectDir: project, list: "allow", rules: ["Bash(npm test)"] }),
    ).rejects.toThrow(/outside the project's \.dawg folder/);
    expect(await readFile(outside, "utf8")).toBe(text);
  });

  test("nor a .dawg folder that is a link elsewhere, for any of its files", async () => {
    const elsewhere = join(root, "elsewhere");
    await put(join(elsewhere, "settings.json"), "{}\n");
    await symlink(elsewhere, join(project, ".dawg"));
    for (const file of ["settings.json", "settings.local.json"]) {
      const path = join(project, ".dawg", file);
      expect(await settingsWriteProblem(path, { homeDir: home })).toMatch(/outside the project/);
      await expect(
        editDawgSettingsFile(
          path,
          (data) => {
            data.x = 1;
          },
          { homeDir: home },
        ),
      ).rejects.toBeInstanceOf(SettingsWriteError);
    }
    await expect(
      addPermissionRules({ projectDir: project, list: "allow", rules: ["Read"] }),
    ).rejects.toBeInstanceOf(SettingsWriteError);
    expect(await readFile(join(elsewhere, "settings.json"), "utf8")).toBe("{}\n");
  });

  test("a link that stays inside the project's .dawg folder is fine", async () => {
    await put(join(project, ".dawg", "mine.json"), "{}\n");
    await symlink("mine.json", join(project, ".dawg", "settings.local.json"));
    await addPermissionRules({ projectDir: project, list: "allow", rules: ["Read"] });
    expect(JSON.parse(await readFile(join(project, ".dawg", "mine.json"), "utf8"))).toEqual({
      permissions: { allow: ["Read"] },
    });
  });
});

describe("what a write keeps", () => {
  test("the file's permission bits, whatever the umask", async () => {
    await put(dawgUser(), `{"autoMode":{"allow":["x"]}}`);
    await chmod(dawgUser(), 0o666);
    const umask = process.umask(0o022);
    try {
      await resetAutoMode();
    } finally {
      process.umask(umask);
    }
    expect((await stat(dawgUser())).mode & 0o777).toBe(0o666);
  });

  test("another program's write between the read and the replace", async () => {
    await put(dawgUser(), `{"autoMode":{"allow":["x"]}}`);
    let runs = 0;
    const result = await editDawgSettingsFile(
      dawgUser(),
      (data) => {
        runs += 1;
        // The first time, another program (the app) writes the file meanwhile.
        if (runs === 1) writeFileSync(dawgUser(), `{"autoMode":{"allow":["x"]},"app":1}`);
        delete data.autoMode;
      },
      { homeDir: home },
    );
    expect(result.changed).toBe(true);
    expect(runs).toBe(2);
    expect(JSON.parse(await readFile(dawgUser(), "utf8"))).toEqual({ app: 1 });
  });

  test("gives up, leaving the file alone, when it keeps changing", async () => {
    await put(dawgUser(), `{"n":0}`);
    let runs = 0;
    await expect(
      editDawgSettingsFile(
        dawgUser(),
        (data) => {
          runs += 1;
          writeFileSync(dawgUser(), `{"n":${runs}}`);
          data.mine = true;
        },
        { homeDir: home },
      ),
    ).rejects.toThrow(/kept changing while dawg was writing it/);
    expect(runs).toBe(3);
    expect(JSON.parse(await readFile(dawgUser(), "utf8"))).toEqual({ n: 3 });
  });

  test("another taking the lock too long is refused, and a lock left behind is taken over", async () => {
    await put(dawgUser(), "{}\n");
    const lock = `${dawgUser()}.lock`;
    await writeFile(lock, "1");
    const set = (value: number) =>
      editDawgSettingsFile(
        dawgUser(),
        (data) => {
          data.n = value;
        },
        { homeDir: home },
      );
    await expect(set(1)).rejects.toThrow(/is being changed by another program/);
    expect(await readFile(dawgUser(), "utf8")).toBe("{}\n");
    // A writer that stopped in the middle left it: after a while it no longer counts.
    const old = new Date(Date.now() - 60_000);
    const { utimes } = await import("node:fs/promises");
    await utimes(lock, old, old);
    await set(2);
    expect(JSON.parse(await readFile(dawgUser(), "utf8"))).toEqual({ n: 2 });
    await expect(stat(lock)).rejects.toThrow();
  });

  test("two programs writing the file at once lose none of each other's writes", async () => {
    await put(dawgUser(), "{}\n");
    const writeTs = join(dirname(fileURLToPath(import.meta.url)), "write.ts");
    // Each program counts the writes that went through; one may be refused after three tries
    // when the other keeps winning, but none may be lost.
    const program = (key: string) => `
      const { editDawgSettingsFile } = await import(${JSON.stringify(writeTs)});
      let ok = 0;
      for (let i = 0; i < 60; i++) {
        try {
          await editDawgSettingsFile(${JSON.stringify(dawgUser())}, (d) => { d[${JSON.stringify(key)}] = (d[${JSON.stringify(key)}] ?? 0) + 1; }, { homeDir: ${JSON.stringify(home)} });
          ok += 1;
        } catch (error) {
          if (error.name !== "SettingsWriteError") throw error;
        }
      }
      process.stdout.write(String(ok));`;
    const run = (key: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", program(key)], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => {
          out += c;
        });
        child.stderr.on("data", (c) => {
          err += c;
        });
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve(Number(out)) : reject(new Error(`exit ${code}: ${err}`)),
        );
      });
    const [a, b] = await Promise.all([run("a"), run("b")]);
    expect(a + b).toBeGreaterThan(0);
    const data = JSON.parse(await readFile(dawgUser(), "utf8"));
    expect({ a: data.a ?? 0, b: data.b ?? 0 }).toEqual({ a, b });
  }, 60_000);
});
