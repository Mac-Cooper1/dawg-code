/**
 * Phase 6, milestone 16: `dawgs/host.lock`, the one host. Taken by one process at a time, with what
 * kind of process it is; taken over at once when its holder lets go (the lock file is watched, so no
 * look on a timer is needed), and at the next look when its holder died without letting go.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DawgHostSchema } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DawgHostLock } from "./host-lock.ts";

const LOCK_MODULE = fileURLToPath(new URL("../session/lock.ts", import.meta.url));

let root: string;
let dir: string;
const locks: DawgHostLock[] = [];
const children: ChildProcess[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-host-lock-"));
  dir = path.join(root, "dawgs");
});
afterEach(async () => {
  for (const lock of locks.splice(0)) await lock.release();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await rm(root, { recursive: true, force: true });
});

function lockFor(by: "app" | "terminal", checkMs = 60_000): DawgHostLock {
  const lock = new DawgHostLock({ dataRoot: root, dir, by, checkMs });
  locks.push(lock);
  return lock;
}

/** Another process that holds the host lock, as `dawg dawgs host` would, until it is told to go. */
async function holdElsewhere(): Promise<ChildProcess> {
  const source = [
    `import { acquireLock } from ${JSON.stringify(LOCK_MODULE)};`,
    `import { mkdirSync } from "node:fs";`,
    `mkdirSync(process.argv[1], { recursive: true });`,
    `const lock = await acquireLock(process.argv[1] + "/host.lock", "Host", "terminal");`,
    `console.log("held");`,
    `process.stdin.on("data", async () => { await lock.release(); console.log("let go"); });`,
    "setInterval(() => {}, 1 << 30);",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, dir], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  await said(child, "held");
  return child;
}

function said(child: ChildProcess, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let out = "";
    const listen = (chunk: Buffer) => {
      out += String(chunk);
      if (out.includes(line)) {
        child.stdout?.off("data", listen);
        resolve();
      }
    };
    child.stdout?.on("data", listen);
    child.once("exit", (code) => reject(new Error(`exited (${code}) before saying ${line}`)));
  });
}

/** Resolves when `follow` calls back. */
function taken(lock: DawgHostLock): Promise<void> {
  return new Promise((resolve) => lock.follow(resolve));
}

describe("the host lock", () => {
  it("is held by one process at a time, which says what it is", async () => {
    const app = lockFor("app");
    expect(await app.take()).toEqual({ taken: true });
    expect(app.held).toBe(true);
    expect(await app.stillHeld()).toBe(true);
    expect(await app.describe(false)).toEqual({
      here: true,
      holder: null,
      problem: null,
      onBattery: false,
    });

    const child = await (async () => {
      await app.release();
      return holdElsewhere();
    })();
    const terminal = lockFor("app");
    const refused = await terminal.take();
    expect(refused).toMatchObject({
      taken: false,
      holder: { pid: child.pid, host: hostname(), by: "terminal" },
      problem: null,
    });
    expect(await terminal.describe(true)).toMatchObject({
      here: false,
      holder: { pid: child.pid, by: "terminal" },
      onBattery: true,
    });
  });

  it("is refused to a second taker in the same process", async () => {
    const one = lockFor("app");
    const two = lockFor("terminal");
    expect((await one.take()).taken).toBe(true);
    expect((await two.take()).taken).toBe(false);
  });

  it("is taken over as soon as its holder lets go, with no look on a timer", async () => {
    const child = await holdElsewhere();
    // A minute between looks: only the watched lock file can notice in time.
    const app = lockFor("app", 60_000);
    expect((await app.take()).taken).toBe(false);
    const now = taken(app);
    child.stdin?.write("go\n");
    await said(child, "let go");
    await now;
    expect(app.held).toBe(true);
    expect(await app.stillHeld()).toBe(true);
  });

  it("is taken over when its holder lets go just as the watch starts", async () => {
    const holder = lockFor("terminal");
    expect((await holder.take()).taken).toBe(true);
    // A minute between looks: only the look that follows the start of the watch can notice.
    const app = lockFor("app", 60_000);
    expect((await app.take()).taken).toBe(false);
    const now = taken(app);
    // Gone in the same turn as the watch started, which the system never tells of.
    unlinkSync(app.file);
    let late: ReturnType<typeof setTimeout> | undefined;
    const tooLate = new Promise<never>((_resolve, reject) => {
      late = setTimeout(() => reject(new Error("not taken over within 5 seconds")), 5_000);
    });
    await Promise.race([now, tooLate]).finally(() => clearTimeout(late));
    expect(app.held).toBe(true);
    expect(await app.stillHeld()).toBe(true);
  });

  it("is taken over at the next look when its holder died without letting go", async () => {
    const child = await holdElsewhere();
    const app = lockFor("app", 100);
    expect((await app.take()).taken).toBe(false);
    const now = taken(app);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    await now;
    expect(app.held).toBe(true);
  });

  it("is no longer this process's once someone removed it, and is taken again", async () => {
    const app = lockFor("app", 100);
    expect((await app.take()).taken).toBe(true);
    await unlink(app.file);
    expect(await app.stillHeld()).toBe(false);
    expect(app.held).toBe(false);
    await taken(app);
    expect(await app.stillHeld()).toBe(true);
  });

  it("stays this process's when the Mac's name changes, as it does with the network", async () => {
    const app = lockFor("app");
    expect((await app.take()).taken).toBe(true);
    const written = JSON.parse(await readFile(app.file, "utf8")) as Record<string, unknown>;
    await writeFile(app.file, JSON.stringify({ ...written, hostname: "renamed.local" }));
    expect(await app.stillHeld()).toBe(true);
    expect(await app.describe(false)).toEqual({
      here: true,
      holder: null,
      problem: null,
      onBattery: false,
    });
    // Another process's lock in its place is not.
    await writeFile(app.file, JSON.stringify({ ...written, token: "someone-else" }));
    expect(await app.stillHeld()).toBe(false);
  });

  it("stays this process's through a read that fails, and is let go at the end all the same", async () => {
    const app = lockFor("app");
    expect((await app.take()).taken).toBe(true);
    await chmod(app.file, 0);
    expect(await app.stillHeld()).toBe(true);
    await chmod(app.file, 0o600);
    expect(await app.stillHeld()).toBe(true);
    await app.release();
    expect(existsSync(app.file)).toBe(false);
  });

  it("is free after a crash, though other programs have the old process ids now", async () => {
    await mkdir(dir, { recursive: true });
    const left = (pid: number) =>
      writeFile(
        path.join(dir, "host.lock"),
        JSON.stringify({
          pid,
          hostname: hostname(),
          since: new Date().toISOString(),
          token: "left-by-a-crash",
          by: "app",
          boot: "00000000-0000-4000-8000-000000000000",
        }),
      );
    // Its parent lives, and the lock is another boot's.
    await left(process.ppid);
    const app = lockFor("app");
    expect(await app.holder()).toBeNull();
    expect(await app.take()).toEqual({ taken: true });
    await app.release();
    // And one whose process id is this very process's now.
    await left(process.pid);
    expect(await lockFor("app").take()).toEqual({ taken: true });
  });

  it("says when what is in its place is not a lock, and takes nothing", async () => {
    await mkdir(path.join(dir, "host.lock"), { recursive: true });
    const app = lockFor("app");
    const took = await app.take();
    expect(took).toMatchObject({ taken: false, holder: null });
    expect(took.taken === false && took.problem).toContain("is not a regular file");
    // And `dawg.settings` says so, for Settings: nothing else would tell why no run starts.
    const said = await app.describe(false);
    expect(said).toMatchObject({ here: false, holder: null });
    expect(said.problem).toContain("is not a regular file");
  });

  it("gives a client a process id it can read, whatever the file holds", async () => {
    await mkdir(dir, { recursive: true });
    // A lock of another Mac's, which is never taken for dead.
    const body = { pid: -1.5, hostname: "elsewhere", since: "now", token: "x" };
    await writeFile(path.join(dir, "host.lock"), JSON.stringify(body));
    const app = lockFor("app");
    await app.take();
    expect(DawgHostSchema.parse(await app.describe(false)).holder).toMatchObject({ pid: 0 });
  });

  it("names any other kind of holder as another process", async () => {
    await mkdir(dir, { recursive: true });
    // Taken since the machine started: an older lock is an earlier boot's, and nobody holds it.
    const since = new Date().toISOString();
    const body = { pid: process.ppid, hostname: hostname(), since, token: "x", by: "<script>" };
    await writeFile(path.join(dir, "host.lock"), JSON.stringify(body));
    const app = lockFor("app");
    expect(await app.holder()).toEqual({
      pid: process.ppid,
      host: hostname(),
      since,
      by: "other",
      lock: app.file,
    });
  });
});
