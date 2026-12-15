/** Phase 6, milestone 4: main moves a deleted dawg's folder to the Trash, and nothing else. */
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDawgTrash } from "./dawg-trash.ts";

const ID = "d-7k2m9x4q";

let dataRoot: string;
let trashed: string[];
let logged: string[];

beforeEach(async () => {
  dataRoot = await mkdtemp(path.join(tmpdir(), "dawg-trash-"));
  trashed = [];
  logged = [];
  await mkdir(path.join(dataRoot, "dawgs", ID), { recursive: true });
  await writeFile(path.join(dataRoot, "dawgs", ID, "dawg.json"), "{}");
});
afterEach(() => rm(dataRoot, { recursive: true, force: true }));

function answer(message: unknown, options: { env?: Record<string, string>; fails?: boolean } = {}) {
  return createDawgTrash({
    dataRoot,
    env: options.env ?? {},
    trashItem: async (file) => {
      if (options.fails) throw new Error("no Trash on this disk");
      trashed.push(file);
    },
    log: (line) => logged.push(line),
  })(message);
}

describe("a deleted dawg's folder", () => {
  it("goes to the Trash whole, under its own name", async () => {
    expect(await answer({ type: "dawg-trash", requestId: "trash-1", dawgId: ID })).toEqual({
      type: "dawg-trashed",
      requestId: "trash-1",
      ok: true,
    });
    expect(trashed).toEqual([path.join(dataRoot, "dawgs", ID)]);
  });

  it("is named by an id, which can be no other place", async () => {
    for (const dawgId of ["../../etc", "d-7k2m9x4q/..", "rex", "", "D-7K2M9X4Q"]) {
      expect(await answer({ type: "dawg-trash", requestId: "t", dawgId })).toBeNull();
    }
    // A link in the folder's place is not followed to what it leads to.
    await symlink(tmpdir(), path.join(dataRoot, "dawgs", "d-00000000"));
    const linked = { type: "dawg-trash", requestId: "t", dawgId: "d-00000000" };
    expect(await answer(linked)).toMatchObject({ ok: false });
    expect(trashed).toEqual([]);
  });

  it("says no when the folder is gone or cannot be moved, and leaves it", async () => {
    const gone = { type: "dawg-trash", requestId: "t", dawgId: "d-gone0000" };
    expect(await answer(gone)).toMatchObject({ ok: false });
    const stuck = { type: "dawg-trash", requestId: "t", dawgId: ID };
    expect(await answer(stuck, { fails: true })).toMatchObject({ ok: false });
    expect(await readFile(path.join(dataRoot, "dawgs", ID, "dawg.json"), "utf8")).toBe("{}");
    expect(logged.join("\n")).toContain("no Trash on this disk");
  });

  it("never reaches the person's Trash from a test", async () => {
    const message = { type: "dawg-trash", requestId: "t", dawgId: ID };
    const env = { DAWG_TEST_SERVER_URL: "http://127.0.0.1:1" };
    expect(await answer(message, { env })).toMatchObject({ ok: true });
    expect(trashed).toEqual([]);
    expect(await readFile(path.join(dataRoot, "trash", ID, "dawg.json"), "utf8")).toBe("{}");
  });

  it("reaches the person's Trash with the real engine named, and a test's folder with the mock", async () => {
    const message = { type: "dawg-trash", requestId: "t", dawgId: ID };
    expect(await answer(message, { env: { DAWG_ENGINE: "real" } })).toMatchObject({ ok: true });
    expect(trashed).toEqual([path.join(dataRoot, "dawgs", ID)]);
    // The person's Trash took it here; the mock engine's tests keep theirs in the data root.
    await mkdir(path.join(dataRoot, "dawgs", ID), { recursive: true });
    trashed = [];
    expect(await answer(message, { env: { DAWG_ENGINE: "mock" } })).toMatchObject({ ok: true });
    expect(trashed).toEqual([]);
  });

  it("leaves every other message to whom it is for", async () => {
    expect(await answer({ type: "model-request", requestId: "1", modelId: null })).toBeNull();
    expect(await answer("nonsense")).toBeNull();
  });
});
