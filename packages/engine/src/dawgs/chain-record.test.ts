/**
 * Phase 6, milestone 14 (second look): a chain's record on disk, which every handoff in the chain
 * reads and changes under its lock, kept private, read as the records are, and bounded.
 */
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DawgChainRecords, newChainId } from "./chain-record.ts";

const REX = "d-7k2m9x4q";
const SCOUT = "d-scout001";
const DAY = 24 * 60 * 60_000;

let root: string;
let now: number;
let records: DawgChainRecords;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-chains-"));
  await mkdir(path.join(root, "dawgs"), { mode: 0o700 });
  now = Date.now();
  records = new DawgChainRecords({
    dataRoot: root,
    dawgsDir: path.join(root, "dawgs"),
    now: () => now,
  });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const state = { hops: 2, most: 8, handoffs: 1, dawgs: [REX, SCOUT], runs: ["s-1"] };
const put = (id: string, next: typeof state | null = state) =>
  records.change(id, () => ({ next, result: null }));

describe("a chain's record", () => {
  it("is kept private, read back, changed one at a time, and goes when asked", async () => {
    const id = newChainId();
    await put(id);
    const file = path.join(records.dir, `${id}.json`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(records.dir)).mode & 0o777).toBe(0o700);
    expect(await records.read(id)).toMatchObject({ id, ...state });
    // Changes made side by side each see the one before.
    await Promise.all(
      [2, 3, 4].map((n) =>
        records.change(id, (kept) => ({
          next:
            kept === null
              ? null
              : { ...kept, handoffs: kept.handoffs + 1, runs: [...kept.runs, `s-${n}`] },
          result: null,
        })),
      ),
    );
    expect(await records.read(id)).toMatchObject({
      handoffs: 4,
      runs: ["s-1", "s-2", "s-3", "s-4"],
    });
    await put(id, null);
    expect(await readdir(records.dir)).toEqual([]);
  });

  it("is none where its file is a link, too large, not a record, or another chain's", async () => {
    const [linked, large, other, named] = [newChainId(), newChainId(), newChainId(), newChainId()];
    await put(other);
    await symlink(
      path.join(records.dir, `${other}.json`),
      path.join(records.dir, `${linked}.json`),
    );
    await writeFile(path.join(records.dir, `${large}.json`), " ".repeat(300 * 1024));
    await writeFile(
      path.join(records.dir, `${named}.json`),
      JSON.stringify({ v: 1, id: other, ...state, updatedAt: now }),
    );
    expect(await records.read(linked)).toBeNull();
    expect(await records.read(large)).toBeNull();
    expect(await records.read(named)).toBeNull();
    expect(await records.read("../dawgs")).toBeNull();
    await expect(put("../outside")).rejects.toThrow();
  });

  it("leaves no older record than 30 days behind it", async () => {
    const old = newChainId();
    await put(old);
    now += 31 * DAY;
    const fresh = newChainId();
    await put(fresh);
    expect(await readdir(records.dir)).toEqual([`${fresh}.json`]);
  });
});
