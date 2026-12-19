import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { hostname, uptime } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type TempStore, tempStore } from "./__fixtures__/script.ts";
import { bootId } from "./boot.ts";
import type { SessionStoreError } from "./errors.ts";
import { acquireLock, isLocked } from "./lock.ts";
import { SessionStore } from "./store.ts";

const holdLockScript = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "__fixtures__",
  "hold-lock.ts",
);

const lockThreadScript = path.join(path.dirname(holdLockScript), "lock-thread.ts");

let t: TempStore;
const children: ChildProcess[] = [];

beforeEach(async () => {
  t = await tempStore();
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
  await t.cleanup();
});

/** Starts a separate process holding `lockFile`; resolves once it has the lock. */
async function holdInChild(lockFile: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [holdLockScript, lockFile], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on("data", (d) => {
      if (String(d).includes("locked")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`holder exited with ${code}: ${stderr}`)));
  });
  return child;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid as number;
  await new Promise((resolve) => child.once("exit", resolve));
  return pid;
}

describe("one writer per session", () => {
  it("refuses a second writer in the same process", async () => {
    const writer = await t.store.create({ cwd: t.project });
    await expect(t.store.open(t.project, writer.sessionId)).rejects.toMatchObject({
      code: "locked",
    });
    // A second store object in the same process is a second writer too.
    const other = new SessionStore({ root: t.store.root, durability: "none" });
    const error = await other.open(t.project, writer.sessionId).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "locked",
      holder: { pid: process.pid, hostname: hostname() },
    });
    expect((error as Error).message).toMatch(/already open in another process \(pid \d+/);
    await writer.close();
    const again = await other.open(t.project, writer.sessionId);
    await again.close();
  });

  it("refuses a writer while another process holds the session, and allows it after", async () => {
    const writer = await t.store.create({ cwd: t.project });
    const id = writer.sessionId;
    await writer.close();
    const { lock } = await t.store.paths(t.project, id);

    const child = await holdInChild(lock);
    const error = await t.store.open(t.project, id).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "locked", holder: { pid: child.pid }, lockFile: lock });
    await expect(t.store.rename(t.project, id, "x")).rejects.toMatchObject({ code: "locked" });
    await expect(t.store.delete(t.project, id)).rejects.toMatchObject({ code: "locked" });

    child.stdin?.end();
    await new Promise((resolve) => child.once("exit", resolve));
    const reopened = await t.store.open(t.project, id);
    await reopened.close();
  });

  it("takes over the lock of a process that died without releasing it", async () => {
    const writer = await t.store.create({ cwd: t.project });
    const id = writer.sessionId;
    await writer.close();
    const { lock } = await t.store.paths(t.project, id);

    const child = await holdInChild(lock);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    expect(JSON.parse(await readFile(lock, "utf8")).pid).toBe(child.pid);

    const reopened = await t.store.open(t.project, id);
    expect(JSON.parse(await readFile(lock, "utf8")).pid).toBe(process.pid);
    await reopened.close();
  });

  it("treats an unreadable lock file as stale", async () => {
    const lockFile = path.join(t.root, "x.lock");
    await writeFile(lockFile, "{garbage");
    const lock = await acquireLock(lockFile, "x");
    await lock.release();
  });

  // Added in review (round 8): a FIFO there once made the read block for good.
  it("refuses a lock path that is not a regular file, at once, and leaves it alone", async () => {
    const lockFile = path.join(t.root, "fifo.lock");
    execFileSync("mkfifo", [lockFile]);
    await expect(acquireLock(lockFile, "x")).rejects.toThrow(/is not a regular file/);
    expect((await stat(lockFile)).isFIFO()).toBe(true);
  });

  it("does not let two racing takeovers of a stale lock both win", async () => {
    const lockFile = path.join(t.root, "race.lock");
    const pid = await deadPid();
    await writeFile(
      lockFile,
      JSON.stringify({ pid, hostname: hostname(), since: new Date().toISOString(), token: "dead" }),
    );
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => acquireLock(lockFile, "race")),
    );
    const won = results.filter((r) => r.status === "fulfilled");
    expect(won).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "locked" });
    }
    if (won[0]?.status === "fulfilled") await won[0].value.release();
  });

  it("never treats a lock from another host as stale", async () => {
    const lockFile = path.join(t.root, "remote.lock");
    await writeFile(
      lockFile,
      JSON.stringify({
        pid: 1,
        hostname: "some-other-host",
        since: "2026-01-01T00:00:00.000Z",
        token: "t",
      }),
    );
    await expect(acquireLock(lockFile, "x")).rejects.toMatchObject({
      code: "locked",
      holder: { hostname: "some-other-host" },
    });
  });

  // Milestone 16's review: process ids begin again when the computer does.
  describe("after the computer started again", () => {
    const left = (lockFile: string, lock: object) =>
      writeFile(lockFile, JSON.stringify({ hostname: hostname(), token: "left", ...lock }));
    const booted = () => Date.now() - uptime() * 1000;

    it("takes a lock over whose process id another program has now", async () => {
      const lockFile = path.join(t.root, "boot.lock");
      // A live process, this test's parent, under a lock of another boot.
      const boot = "00000000-0000-4000-8000-000000000000";
      await left(lockFile, { pid: process.ppid, since: new Date().toISOString(), boot });
      expect(await isLocked(lockFile)).toBe(false);
      await (await acquireLock(lockFile, "x")).release();
      // One an older version wrote says only when: before this boot.
      const since = new Date(booted() - 3_600_000).toISOString();
      await left(lockFile, { pid: process.ppid, since });
      expect(await isLocked(lockFile)).toBe(false);
      await (await acquireLock(lockFile, "x")).release();
    });

    it("never takes a live holder's of this boot, an older version's neither", async () => {
      const lockFile = path.join(t.root, "live.lock");
      // Taken since this boot, with no boot named.
      await left(lockFile, { pid: process.ppid, since: new Date().toISOString() });
      expect(await isLocked(lockFile)).toBe(true);
      await expect(acquireLock(lockFile, "x")).rejects.toMatchObject({ code: "locked" });
      // Of this boot, though the clock was put forward since: the boot's id decides, not its time.
      const since = new Date(booted() - 86_400_000).toISOString();
      await left(lockFile, { pid: process.ppid, since, boot: bootId() ?? undefined });
      expect(await isLocked(lockFile)).toBe(bootId() !== null);
      // Nor another Mac's, whatever boot it names.
      await left(lockFile, { pid: 1, hostname: "elsewhere", since, boot: "0".repeat(32) });
      expect(await isLocked(lockFile)).toBe(true);
    });

    it("keeps the boot in the lock it takes, and tells nobody of it", async () => {
      const lockFile = path.join(t.root, "mine.lock");
      const lock = await acquireLock(lockFile, "x");
      const written = JSON.parse(await readFile(lockFile, "utf8")) as Record<string, unknown>;
      expect(written.boot ?? null).toBe(bootId());
      const error = await acquireLock(lockFile, "x").catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "locked", holder: { pid: process.pid } });
      expect(Object.keys((error as SessionStoreError).holder ?? {}).sort()).toEqual([
        "hostname",
        "pid",
        "since",
      ]);
      await lock.release();
    });
  });

  // Second look (milestone 16): the name follows the network, and the boot says it is this Mac.
  it.runIf(process.platform === "darwin")(
    "knows this Mac's lock by its boot, whatever the Mac was called then",
    async () => {
      const lockFile = path.join(t.root, "renamed.lock");
      const left = (pid: number) =>
        writeFile(
          lockFile,
          JSON.stringify({
            pid,
            hostname: "another-name.local",
            since: new Date().toISOString(),
            token: "left",
            boot: bootId()?.toUpperCase(),
          }),
        );
      // Its process lives: held, as under the Mac's name now.
      await left(process.ppid);
      expect(await isLocked(lockFile)).toBe(true);
      // Crashed, and the Mac renamed since: nobody's.
      await left(await deadPid());
      expect(await isLocked(lockFile)).toBe(false);
      await (await acquireLock(lockFile, "x")).release();
    },
  );

  it.skipIf(process.platform === "darwin")(
    "never judges another host's lock by a boot they share, as containers do",
    async () => {
      const lockFile = path.join(t.root, "container.lock");
      await writeFile(
        lockFile,
        JSON.stringify({
          pid: await deadPid(),
          hostname: "another-container",
          since: new Date().toISOString(),
          token: "theirs",
          boot: bootId() ?? undefined,
        }),
      );
      expect(await isLocked(lockFile)).toBe(true);
    },
  );

  it("refuses a lock another thread of its process holds (second look)", async () => {
    const lockFile = path.join(t.root, "threads.lock");
    const lock = await acquireLock(lockFile, "x");
    const inThread = async () => {
      const worker = new Worker(lockThreadScript, { workerData: lockFile });
      try {
        return await new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        });
      } finally {
        await worker.terminate();
      }
    };
    expect(await inThread()).toEqual({ held: true, take: "locked" });
    expect(await lock.stillOurs()).toBe(true);
    await lock.release();
    expect(await inThread()).toEqual({ held: false, take: "taken" });
    // The thread is gone with its lock still there, which is as old as this process at most.
    expect(await isLocked(lockFile)).toBe(true);
  });

  it("takes over a lock under its own process id from before it began", async () => {
    const lockFile = path.join(t.root, "self.lock");
    const since = new Date(Date.now() - process.uptime() * 1000 - 1000).toISOString();
    await writeFile(
      lockFile,
      JSON.stringify({ pid: process.pid, hostname: hostname(), since, token: "someone-before" }),
    );
    const lock = await acquireLock(lockFile, "x");
    expect(await isLocked(lockFile)).toBe(true);
    await lock.release();
    expect(await isLocked(lockFile)).toBe(false);
  });

  it("does not remove a lock it no longer owns", async () => {
    const lockFile = path.join(t.root, "own.lock");
    const lock = await acquireLock(lockFile, "x");
    const replacement = JSON.stringify({
      pid: process.pid,
      hostname: hostname(),
      since: "now",
      token: "other",
    });
    await writeFile(lockFile, replacement);
    await lock.release();
    expect(await readFile(lockFile, "utf8")).toBe(replacement);
  });
});
