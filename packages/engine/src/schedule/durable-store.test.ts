/**
 * The store of durable tasks read defensively: anything but the file dawg writes is reported as
 * broken and none of it trusted; writes are atomic, private and serialised by the lock.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type DurableRecord, DurableTaskStore, MAX_STORE_FILE_BYTES } from "./durable-store.ts";

let root: string;
let store: DurableTaskStore;
const folder = "/Users/me/tally";

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-durable-store-"));
  store = new DurableTaskStore(root);
  await mkdir(store.dir, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const record = (over: Partial<DurableRecord> = {}): DurableRecord => ({
  id: "a1b2c3d4",
  cron: "0 9 * * *",
  prompt: "summarise CI",
  recurring: true,
  createdAt: 1,
  sessionId: "session-1",
  slot: 2,
  nextFireAt: 3,
  lastFiredAt: null,
  fireCount: 0,
  expiresAt: 4,
  humanSchedule: "every day at 09:00",
  ...over,
});

const write = (data: unknown) =>
  writeFile(store.fileFor(folder), typeof data === "string" ? data : JSON.stringify(data));

describe("DurableTaskStore", () => {
  it("writes a private file atomically, reads it back, and removes it once empty", async () => {
    await store.update(folder, (tasks) => ({ tasks: [...(tasks ?? []), record()], result: null }));
    expect((await stat(store.fileFor(folder))).mode & 0o777).toBe(0o600);
    expect(await store.read(folder)).toEqual({ kind: "ok", tasks: [record()] });
    // No temporary or lock file is left behind.
    expect(await readdir(store.dir)).toEqual([path.basename(store.fileFor(folder))]);
    await store.update(folder, () => ({ tasks: [], result: null }));
    expect(await store.read(folder)).toEqual({ kind: "missing" });
  });

  it("serialises writers through the lock", async () => {
    // On a busy machine the queue can outlast a writer's wait, whose error says to try again.
    const add = async (id: string): Promise<void> => {
      for (;;) {
        try {
          return await store.update(folder, (tasks) => ({
            tasks: [...(tasks ?? []), record({ id })],
            result: undefined,
          }));
        } catch (error) {
          if (!String(error).includes("is busy in another process")) throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: 8 }, (_, i) => add(`0000000${i}`)));
    const read = await store.read(folder);
    expect(read.kind === "ok" ? read.tasks.map((t) => t.id).sort() : read).toHaveLength(8);
  });

  it.each([
    ["not JSON", "{", "it is not valid JSON"],
    [
      "a field dawg never writes",
      { version: 1, folder, tasks: [{ ...record(), allow: ["Bash"] }] },
      "it does not hold what dawg writes there",
    ],
    [
      "a missing field",
      { version: 1, folder, tasks: [{ ...record(), sessionId: undefined }] },
      "it does not hold what dawg writes there",
    ],
    [
      "another folder",
      { version: 1, folder: "/elsewhere", tasks: [record()] },
      "it names another folder",
    ],
    [
      "a cron dawg cannot read",
      { version: 1, folder, tasks: [record({ cron: "0 9 * * MON" })] },
      "has a schedule dawg cannot read",
    ],
    [
      "two tasks with one id",
      { version: 1, folder, tasks: [record(), record()] },
      "two of its tasks share an id",
    ],
    [
      "a one-shot with a limit",
      { version: 1, folder, tasks: [record({ recurring: false })] },
      "a limit that does not match its kind",
    ],
    [
      "too many tasks",
      {
        version: 1,
        folder,
        tasks: Array.from({ length: 51 }, (_, i) => record({ id: `${i}`.padStart(8, "0") })),
      },
      "it does not hold what dawg writes there",
    ],
    [
      "a bad id",
      { version: 1, folder, tasks: [record({ id: "../../x" })] },
      "it does not hold what dawg writes there",
    ],
  ])("reports %s as broken", async (_name, data, reason) => {
    await write(data);
    const read = await store.read(folder);
    expect(read.kind).toBe("broken");
    expect(read.kind === "broken" ? read.reason : "").toContain(reason);
  });

  it("does not follow a link, or read a file larger than dawg writes", async () => {
    const target = path.join(root, "elsewhere.json");
    await writeFile(target, JSON.stringify({ version: 1, folder, tasks: [record()] }));
    await symlink(target, store.fileFor(folder));
    expect(await store.read(folder)).toMatchObject({
      kind: "broken",
      reason: expect.stringContaining("it is not a regular file"),
    });
    await rm(store.fileFor(folder));
    await writeFile(store.fileFor(folder), "");
    await truncate(store.fileFor(folder), MAX_STORE_FILE_BYTES + 1);
    expect(await store.read(folder)).toMatchObject({
      kind: "broken",
      reason: expect.stringContaining("larger than dawg ever writes"),
    });
  });

  it("never writes over a file it moved aside before (milestone 15, review)", async () => {
    const base = path.basename(store.fileFor(folder));
    for (const text of ["{ first", "{ second"]) {
      await write(text);
      await store.update(folder, () => ({ tasks: [record()], result: null }));
    }
    const names = await readdir(store.dir);
    const first = path.join(store.dir, base.replace(".json", ".broken.json"));
    const second = path.join(store.dir, base.replace(".json", ".broken-2.json"));
    expect(names).toEqual(expect.arrayContaining([path.basename(first), path.basename(second)]));
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(first, "utf8")).toBe("{ first");
    expect(await readFile(second, "utf8")).toBe("{ second");
  });

  it("moves a broken file aside before writing new tasks, and replaces a link without following it", async () => {
    await write("{");
    await store.update(folder, (tasks, broken) => {
      expect(tasks).toBeNull();
      expect(broken).toContain("not valid JSON");
      return { tasks: [record()], result: null };
    });
    expect(await store.read(folder)).toEqual({ kind: "ok", tasks: [record()] });
    expect(await readdir(store.dir)).toContain(
      path.basename(store.fileFor(folder)).replace(".json", ".broken.json"),
    );

    const victim = path.join(root, "victim.txt");
    await writeFile(victim, "keep me");
    await rm(store.fileFor(folder));
    await symlink(victim, store.fileFor(folder));
    await store.update(folder, () => ({ tasks: [record()], result: null }));
    expect((await stat(victim)).size).toBe("keep me".length);
    expect(await store.read(folder)).toEqual({ kind: "ok", tasks: [record()] });
  });

  it("counts other folders' tasks for the cap, broken files as none", async () => {
    await store.update("/a", () => ({
      tasks: [record(), record({ id: "00000001" })],
      result: null,
    }));
    await store.update("/b", () => ({ tasks: [record()], result: null }));
    await writeFile(store.fileFor("/c"), "{");
    expect(await store.countOthers("/a")).toBe(1);
    expect(await store.countOthers("/z")).toBe(3);
  });

  // Review (round 8): a FIFO at the lock path once hung every later write for good.
  it("refuses a lock path that is not a regular file, at once and without touching it", async () => {
    const lock = `${store.fileFor(folder)}.lock`;
    execFileSync("mkfifo", [lock]);
    const started = Date.now();
    await expect(store.update(folder, () => ({ tasks: [record()], result: null }))).rejects.toThrow(
      /is not a regular file/,
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await stat(lock)).isFIFO()).toBe(true);
    expect(await store.read(folder)).toEqual({ kind: "missing" });

    await rm(lock);
    const victim = path.join(root, "victim.txt");
    await writeFile(victim, "keep me");
    await symlink(victim, lock);
    await expect(store.update(folder, () => ({ tasks: [record()], result: null }))).rejects.toThrow(
      /is not a regular file/,
    );
    expect((await stat(victim)).size).toBe("keep me".length);
  });

  it("keeps the mode a task was made in and the folder's identity, and refuses a bad identity", async () => {
    await store.update(folder, () => ({
      tasks: [record({ mode: "acceptEdits", folderId: "16777232:4242" })],
      result: null,
    }));
    expect(await store.read(folder)).toEqual({
      kind: "ok",
      tasks: [record({ mode: "acceptEdits", folderId: "16777232:4242" })],
    });
    await write({ version: 1, folder, tasks: [record({ folderId: "../../etc" })] });
    expect((await store.read(folder)).kind).toBe("broken");
  });
});
