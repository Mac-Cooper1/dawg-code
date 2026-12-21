/**
 * What a killed dawg-code leaves of its sandbox, and that the next start clears up after it and
 * after nothing else (Phase 6, milestone 20). On a Mac, under the real sandbox runtime, with
 * processes these tests start themselves, in a temporary folder of their own. First what would be
 * ended is only listed, with live and dead processes side by side; only then is anything ended.
 *
 * No test ends a process it did not start: the folders looked at are the test's own, and what is
 * cleared is checked to be what was listed.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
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
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { defaultSandboxSettings } from "@dawg/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStateBag, createTestToolContext } from "../testing/context.ts";
import { createBashTool } from "../tools/bash/bash.ts";
import { swapRace } from "./__fixtures__/swap-race.ts";
import {
  clearLeftBehind,
  findLeftBehind,
  type Listed,
  listProcesses,
  OWNER_NOTE,
  settleFolders,
  writeNotes,
} from "./left-behind.ts";
import { SandboxHost } from "./runtime.ts";
import { SANDBOX_STATE_KEY, SessionSandbox } from "./session.ts";

const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const HOLD = fileURLToPath(new URL("./__fixtures__/hold-sandbox.ts", import.meta.url));
const COMMAND = 'log stream --predicate (eventMessage ENDSWITH "_abc123xyz_SBX") --style compact';
const BEGAN = "Sat Dec 19 10:00:00 2026";
/** No process has such an id. */
const NOBODY = 99_999_999;
const UID = process.getuid?.() ?? 0;

let root: string;
/** Every process a test started, and every helper seen to be one of theirs. */
const started = new Set<ChildProcess>();
const helpers = new Map<number, string>();

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-left-")));
});
afterEach(async () => {
  for (const child of started) child.kill("SIGKILL");
  started.clear();
  // Only helpers of processes this test started, and only while they are still those.
  for (const one of (await listProcesses()) ?? []) {
    if (helpers.get(one.pid) === `${one.began} ${one.command}`) process.kill(one.pid, "SIGTERM");
  }
  helpers.clear();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const folderNamed = async (name: string) => {
  const folder = path.join(root, name);
  await mkdir(folder, { mode: 0o700 });
  return folder;
};
const noteIn = (folder: string, change: object = {}) =>
  writeFile(
    path.join(folder, OWNER_NOTE),
    JSON.stringify({
      v: 1,
      folder,
      owner: { pid: NOBODY, began: BEGAN },
      helpers: [{ pid: 4242, began: BEGAN, command: COMMAND }],
      ...change,
    }),
  );
const listing = (...processes: Partial<Listed>[]) =>
  vi.fn(async () =>
    processes.map((one) => ({
      pid: 4242,
      parent: 1,
      uid: UID,
      began: BEGAN,
      command: COMMAND,
      ...one,
    })),
  );

describe("what is chosen", () => {
  it("is the folder of a process that is gone, with its helper while it runs", async () => {
    const folder = await folderNamed("dawg-sandbox-abc123");
    await noteIn(folder);
    const helper = { pid: 4242, began: BEGAN, command: COMMAND };
    expect(await findLeftBehind([root], listing({}))).toEqual([{ folder, helpers: [helper] }]);
    expect(await findLeftBehind([root], listing())).toEqual([{ folder, helpers: [] }]);
    // The helper's id, and the owner's, given to others since: after a restart of the Mac.
    const later = { began: "Sun Dec 20 10:00:00 2026", command: "vim notes", parent: 700 };
    const others = listing(later, { ...later, pid: NOBODY });
    expect(await findLeftBehind([root], others)).toEqual([{ folder, helpers: [] }]);
  });

  it("is nothing of a live process, nor a helper that is not wholly as written", async () => {
    await noteIn(await folderNamed("dawg-sandbox-abc123"));
    const alive = { pid: NOBODY, parent: 700, command: "dawg-code" };
    expect(await findLeftBehind([root], listing({}, alive))).toEqual([]);
    for (const other of [
      { parent: 812 },
      { uid: UID + 1 },
      { command: `${COMMAND} --color none` },
      { command: COMMAND.replace("abc123xyz", "zzz") },
    ]) {
      expect(await findLeftBehind([root], listing(other)), JSON.stringify(other)).toEqual([]);
    }
    // The system could not be asked.
    expect(await findLeftBehind([root], async () => null)).toEqual([]);
  });

  it("is never another kind of process, whatever a note says", async () => {
    const folder = await folderNamed("dawg-sandbox-abc123");
    for (const command of ["/Applications/Mail.app/Contents/MacOS/Mail", "log stream"]) {
      await noteIn(folder, { helpers: [{ pid: 4242, began: BEGAN, command }] });
      expect(await findLeftBehind([root], listing({ command }))).toEqual([]);
    }
  });

  it("is no folder without a note of its own that this version can read", async () => {
    const list = listing();
    await folderNamed("dawg-sandbox-nonote");
    await noteIn(await folderNamed("dawg-sandbox-newer1"), { v: 2 });
    await noteIn(await folderNamed("dawg-sandbox-copied"), { folder: "/elsewhere" });
    await writeFile(path.join(await folderNamed("dawg-sandbox-broken"), OWNER_NOTE), "{");
    await noteIn(await folderNamed("dawg-sandbox-huge11"), { more: "x".repeat(9000) });
    const open = await folderNamed("dawg-sandbox-open11");
    await noteIn(open);
    await chmod(open, 0o755);
    await noteIn(await folderNamed("somebody-elses-1"));
    // Links: the folder, and the note.
    const real = await folderNamed("real");
    await noteIn(real, { folder: path.join(root, "dawg-sandbox-linked") });
    await symlink(real, path.join(root, "dawg-sandbox-linked"));
    const note = await folderNamed("dawg-sandbox-lnknot");
    const aside = path.join(root, "aside.json");
    await noteIn(note);
    await writeFile(aside, await readFile(path.join(note, OWNER_NOTE)));
    await rm(path.join(note, OWNER_NOTE));
    await symlink(aside, path.join(note, OWNER_NOTE));
    expect(await findLeftBehind([root], list)).toEqual([]);
    // Nothing to choose among: the system is not even asked.
    expect(list).not.toHaveBeenCalled();
  });
});

describe("a note", () => {
  it("is not written once the sandbox has stopped, nor through a link", async () => {
    const folder = await folderNamed("dawg-sandbox-abc123");
    const me = listing({ pid: process.pid, parent: 700, command: "node" });
    await writeNotes([folder], () => false, me);
    expect(await readdir(folder)).toEqual([]);
    const aside = path.join(root, "aside");
    await symlink(aside, path.join(folder, OWNER_NOTE));
    await writeNotes([folder], () => true, me);
    expect(existsSync(aside)).toBe(false);
  });
});

describe("a start", () => {
  it("writes its notes and clears only on a Mac: elsewhere a live process can look gone", async () => {
    const mine = await folderNamed("dawg-sandbox-mine11");
    const gone = await folderNamed("dawg-sandbox-abc123");
    await noteIn(gone, { helpers: [] });
    const list = listing({ pid: process.pid, parent: 700, command: "node" });
    const start = { folders: [mine], places: [root], isOpen: () => true, list };
    await settleFolders({ ...start, platform: "linux" });
    expect(list).not.toHaveBeenCalled();
    expect(await readdir(mine)).toEqual([]);
    expect(existsSync(gone)).toBe(true);
    // The clearing itself needs a Mac's own sandbox.
    if (!onMac) return;
    await settleFolders({ ...start, platform: "darwin" });
    expect(await readdir(mine)).toEqual([OWNER_NOTE]);
    expect(existsSync(gone)).toBe(false);
  });
});

describe("with many folders of an older dawg-code's, which have no note", () => {
  it("still finds each that has one", async () => {
    for (let i = 0; i < 300; i += 1) {
      await folderNamed(`dawg-sandbox-a${String(i).padStart(5, "0")}`);
    }
    for (const name of ["dawg-sandbox-zzzzz1", "dawg-sandbox-zzzzz2"]) {
      await noteIn(await folderNamed(name), { helpers: [] });
    }
    expect((await findLeftBehind([root], listing())).map(({ folder }) => folder).sort()).toEqual([
      path.join(root, "dawg-sandbox-zzzzz1"),
      path.join(root, "dawg-sandbox-zzzzz2"),
    ]);
  });
});

describe.skipIf(!onMac)("a command that outlived a killed dawg-code, on a Mac", () => {
  it("cannot lead the removal outside its folder, which a later start finishes", {
    timeout: 90_000,
  }, async () => {
    const race = swapRace(root);
    for (let round = 0; round < 8; round += 1) {
      const folder = await folderNamed(`dawg-sandbox-race0${round}`);
      await noteIn(folder, { helpers: [] });
      const note = path.join(folder, OWNER_NOTE);
      const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "${folder}") (literal "/dev/null"))(deny file-write* (literal "${note}"))`;
      const left = spawn(
        "/usr/bin/sandbox-exec",
        ["-p", profile, "/bin/sh", "-c", race.line(`"${folder}"`, round)],
        { stdio: "ignore" },
      );
      await new Promise((resolve) => left.once("close", resolve));
      expect(existsSync(path.join(folder, "ready"))).toBe(true);
      const found = await findLeftBehind([root], listing());
      expect(found.map((one) => one.folder)).toContain(folder);
      await clearLeftBehind(found);
      expect(race.lost(), `round ${round}`).toBe(0);
      // What was left of it, if anything, still has its note.
      if (existsSync(folder)) expect(existsSync(note)).toBe(true);
    }
    // Once nothing writes there any more, all of it goes.
    await vi.waitFor(async () => {
      await clearLeftBehind(await findLeftBehind([root], listing()));
      expect((await readdir(root)).filter((name) => name.startsWith("dawg-"))).toEqual([]);
    }, 20_000);
    expect(race.lost()).toBe(0);
  });

  it("keeps the note until the rest is gone", async () => {
    const folder = await folderNamed("dawg-sandbox-abc123");
    await noteIn(folder, { helpers: [] });
    const held = path.join(folder, "held");
    await mkdir(held);
    await writeFile(path.join(held, "file"), "");
    await writeFile(path.join(folder, "other"), "");
    // Something in it cannot go now.
    await chmod(held, 0o500);
    await clearLeftBehind(await findLeftBehind([root], listing()));
    expect((await readdir(folder)).sort()).toEqual([OWNER_NOTE, "held"]);
    await chmod(held, 0o700);
    await clearLeftBehind(await findLeftBehind([root], listing()));
    expect(existsSync(folder)).toBe(false);
  });
});

interface WrittenNote {
  owner: { pid: number };
  helpers: { pid: number; began: string; command: string }[];
}

/** A process that has started the sandbox, with its folder and its helper once both are noted. */
async function holder(temp: string) {
  const child = spawn(process.execPath, [HOLD], {
    env: { ...process.env, TMPDIR: temp },
    stdio: ["pipe", "pipe", "inherit"],
  });
  started.add(child);
  const folder = await new Promise<string>((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`It ended (${code})`)));
    createInterface({ input: child.stdout }).once("line", resolve);
  });
  child.removeAllListeners("exit");
  const note = await vi.waitFor(
    async () => JSON.parse(await readFile(path.join(folder, OWNER_NOTE), "utf8")) as WrittenNote,
    15_000,
  );
  for (const one of note.helpers) helpers.set(one.pid, `${one.began} ${one.command}`);
  return { child, folder, note, helper: note.helpers[0]?.pid as number };
}

const kill = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
const runs = async (pid: number) => ((await listProcesses([pid])) ?? []).length > 0;

describe.skipIf(!onMac)("a sandbox that starts while another stops, on a Mac", () => {
  it("has a temp folder and a helper of its own", { timeout: 60_000 }, async () => {
    vi.stubEnv("TMPDIR", root);
    const [first, second, third] = [new SandboxHost(), new SandboxHost(), new SandboxHost()];
    await first.start();
    const before = first.tempDir as string;
    const closing = first.close();
    await second.start();
    await closing;
    const now = second.tempDir as string;
    expect(now).not.toBe(before);
    expect(existsSync(now)).toBe(true);
    expect(existsSync(before)).toBe(false);
    // Again, with the new one given up before it has started.
    const stops = [second.close(), third.start(), third.close()];
    await Promise.allSettled(stops);
    expect(third.tempDir).toBeNull();
    expect((await readdir(root)).filter((name) => name.startsWith("dawg-"))).toEqual([]);
    const fourth = new SandboxHost();
    await fourth.start();
    expect(existsSync(fourth.tempDir as string)).toBe(true);
    await fourth.close();
  });
});

describe.skipIf(!onMac)("after a Force Quit, on a Mac", () => {
  it("lists only the killed process's, and the next start clears only that", {
    timeout: 120_000,
  }, async () => {
    const [killed, alive, quit] = await Promise.all([holder(root), holder(root), holder(root)]);
    for (const { child, note, helper } of [killed, alive, quit]) {
      expect(note.owner.pid).toBe(child.pid);
      expect(note.helpers).toHaveLength(1);
      expect(await runs(helper)).toBe(true);
    }
    // While they all live, there is nothing to clear.
    expect(await findLeftBehind([root])).toEqual([]);

    // One ends as it should and leaves nothing; one is killed and leaves both.
    quit.child.stdin?.end();
    await vi.waitFor(() => expect(existsSync(quit.folder)).toBe(false), 15_000);
    await vi.waitFor(async () => expect(await runs(quit.helper)).toBe(false), 15_000);
    await kill(killed.child);
    expect(existsSync(killed.folder)).toBe(true);
    expect(await runs(killed.helper)).toBe(true);

    // What would be ended, only listed.
    const found = await findLeftBehind([root]);
    expect(found.map(({ folder }) => folder)).toEqual([killed.folder]);
    expect(found[0]?.helpers.map(({ pid }) => pid)).toEqual([killed.helper]);
    expect(await runs(killed.helper)).toBe(true);
    expect(await runs(alive.helper)).toBe(true);

    // Two more start at once: they clear it, and neither the live one nor each other.
    const next = await Promise.all([holder(root), holder(root)]);
    await vi.waitFor(() => expect(existsSync(killed.folder)).toBe(false), 20_000);
    expect(await runs(killed.helper)).toBe(false);
    for (const one of [alive, ...next]) {
      expect(await runs(one.helper)).toBe(true);
      expect(existsSync(path.join(one.folder, OWNER_NOTE))).toBe(true);
      expect(one.child.exitCode).toBeNull();
    }
    expect(await findLeftBehind([root])).toEqual([]);
  });

  it("clears the short folder of a socket too", { timeout: 60_000 }, async () => {
    const deep = path.join(root, "t").padEnd(150, "t");
    await mkdir(deep);
    const killed = await holder(deep);
    const socket = await vi.waitFor(async () => {
      for (const name of await readdir("/private/tmp")) {
        if (!name.startsWith("dawg-socket-")) continue;
        const folder = path.join("/private/tmp", name);
        const note = await readFile(path.join(folder, OWNER_NOTE), "utf8").catch(() => "{}");
        if (JSON.parse(note).owner?.pid === killed.child.pid) return folder;
      }
      throw new Error("not yet");
    }, 15_000);
    await kill(killed.child);
    const found = await findLeftBehind([deep, "/tmp"]);
    const own = found.filter(({ folder }) => [killed.folder, socket].includes(folder));
    expect(own.map(({ folder }) => folder).sort()).toEqual([killed.folder, socket].sort());
    await clearLeftBehind(own);
    expect(existsSync(socket)).toBe(false);
    expect(existsSync(killed.folder)).toBe(false);
    expect(await runs(killed.helper)).toBe(false);
  });

  it("leaves a helper that is not as its note says, and its folder", {
    timeout: 60_000,
  }, async () => {
    const killed = await holder(root);
    await kill(killed.child);
    const file = path.join(killed.folder, OWNER_NOTE);
    const note = JSON.parse(await readFile(file, "utf8")) as WrittenNote;
    const [helper] = note.helpers;
    if (helper !== undefined) {
      helper.command = helper.command.replace(/_\w+_SBX/, "_zzzzzzzzz_SBX");
    }
    await writeFile(file, JSON.stringify(note));
    expect(await findLeftBehind([root])).toEqual([]);
    // A folder beside it that is cleared says that the next start has looked at both.
    const other = await folderNamed("dawg-sandbox-abc123");
    await noteIn(other, { helpers: [] });
    await holder(root);
    await vi.waitFor(() => expect(existsSync(other)).toBe(false), 20_000);
    expect(await runs(killed.helper)).toBe(true);
    expect(existsSync(killed.folder)).toBe(true);
  });

  it("is written where a sandboxed command cannot change it, nor move its folder", {
    timeout: 60_000,
  }, async () => {
    vi.stubEnv("TMPDIR", root);
    const project = await folderNamed("project");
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
      // From the first command on, whether the note is there or not.
      expect(await run(`echo '{}' > "$TMPDIR/${OWNER_NOTE}"`)).toMatch(/not permitted/i);
      const folder = host.tempDir as string;
      await vi.waitFor(() => expect(existsSync(path.join(folder, OWNER_NOTE))).toBe(true), 15_000);
      const note = await readFile(path.join(folder, OWNER_NOTE), "utf8");
      for (const command of [
        `echo '{}' > "$TMPDIR/${OWNER_NOTE}"`,
        `rm -f "$TMPDIR/${OWNER_NOTE}"`,
        `mv "$TMPDIR/${OWNER_NOTE}" mine`,
        `mv "$TMPDIR" moved`,
      ]) {
        expect(await run(command), command).toMatch(/not permitted/i);
      }
      expect(await readFile(path.join(folder, OWNER_NOTE), "utf8")).toBe(note);
      // The folder is its TMPDIR all the same.
      expect(await run('echo temp > "$TMPDIR/t" && cat "$TMPDIR/t"')).toContain("temp");
    } finally {
      await test.cleanup();
      await host.close();
    }
    expect((await readdir(root)).filter((name) => name.startsWith("dawg-"))).toEqual([]);
  });
});
