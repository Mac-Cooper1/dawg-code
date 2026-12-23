/**
 * Phase 6, milestone 9: a dawg as files and back. An export holds the record and the instructions,
 * and nothing it learned, did or was given; an import is read as a record is and becomes a card.
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DawgPictureInputSchema } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DawgStore } from "./store.ts";
import { exportDawg, importPreview } from "./transfer.ts";

let root: string;
let store: DawgStore;
let out: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-transfer-"));
  store = new DawgStore({ dataRoot: path.join(root, "data") });
  out = path.join(root, "out");
  await mkdir(out);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const REX = {
  name: "Rex 🔎",
  role: "Researcher",
  description: "Finds and reads sources.",
  instructions: "You find papers.\nSay where each fact came from.",
  tools: ["Read", "WebFetch"],
};

async function rex(): Promise<string> {
  const { record } = await store.create(REX);
  // What an export never holds.
  const folder = store.folder(record.id);
  await mkdir(path.join(folder, "memory"), { recursive: true });
  await writeFile(path.join(folder, "memory", "MEMORY.md"), "The person likes tea.\n");
  return record.id;
}

const mode = async (file: string) => (await lstat(file)).mode & 0o777;

describe("dawg.export", () => {
  it("writes the record and the instructions, private, and nothing else", async () => {
    const id = await rex();
    const folder = await exportDawg(store, id, path.join(out, "rex"));
    expect(folder).toBe(path.join(out, "rex"));
    expect((await readdir(folder)).sort()).toEqual(["INSTRUCTIONS.md", "dawg.json"]);
    expect(await mode(folder)).toBe(0o700);
    expect(await mode(path.join(folder, "dawg.json"))).toBe(0o600);
    const exported = JSON.parse(await readFile(path.join(folder, "dawg.json"), "utf8"));
    expect(exported).toEqual({
      v: 1,
      export: "dawg",
      handle: "rex",
      name: "Rex 🔎",
      role: "Researcher",
      description: "Finds and reads sources.",
      picture: expect.objectContaining({ kind: "drawing" }),
      tools: ["Read", "WebFetch"],
      skills: "all",
    });
    const text = JSON.stringify(exported);
    for (const kept of ["grants", "rules", "budgets", "mode", "mcp", "createdBy", id, "tea"]) {
      expect(text).not.toContain(kept);
    }
    expect(await readFile(path.join(folder, "INSTRUCTIONS.md"), "utf8")).toBe(REX.instructions);
  });

  it("writes into an empty folder, and beside what a full one holds", async () => {
    const id = await rex();
    expect(await exportDawg(store, id, out)).toBe(out);
    expect(await exportDawg(store, id, out)).toBe(path.join(out, "rex"));
    await expect(exportDawg(store, id, out)).rejects.toThrow(/holds other files/);
  });

  it("writes nothing through a link, to a path that is not whole, or where nothing is", async () => {
    const id = await rex();
    await symlink(out, path.join(root, "link"));
    await expect(exportDawg(store, id, path.join(root, "link"))).rejects.toThrow(/is a link/);
    await expect(exportDawg(store, id, "rex")).rejects.toThrow(/whole path/);
    await expect(exportDawg(store, id, path.join(root, "no", "such"))).rejects.toThrow(
      /There is no folder/,
    );
    expect(await readdir(out)).toEqual([]);
  });
});

describe("dawg.importPreview", () => {
  it("gives back the dawg an export holds, as a card, with nothing made", async () => {
    const id = await rex();
    const folder = await exportDawg(store, id, path.join(out, "rex"));
    const proposal = await importPreview(store, folder);
    expect(proposal).toMatchObject({
      by: null,
      name: "Rex 🔎",
      handle: "rex",
      role: "Researcher",
      instructions: REX.instructions,
      tools: ["Read", "WebFetch"],
      skills: "all",
      grants: [],
      writtenOut: [],
    });
    // Its handle is taken by the dawg it came from: the person changes it on the card.
    expect(proposal.problems).toEqual({ handle: "@rex is taken. Choose another handle." });
    expect((await store.list()).dawgs).toHaveLength(1);

    // The yes is dawg.create with the card's fields: someone else's dawg, in default mode.
    const { by: _by, writtenOut: _w, problems: _p, grants: _g, picture, ...fields } = proposal;
    const { record } = await store.create({
      ...fields,
      handle: "rex-2",
      picture: DawgPictureInputSchema.parse(picture),
    });
    expect(record).toMatchObject({
      name: "Rex 🔎",
      mode: "default",
      createdBy: { kind: "person" },
    });
    expect(record.grants).toEqual({ folders: [], hosts: [], dawgs: [] });
    expect((await store.instructions(record.id)).text).toBe(REX.instructions);
  });

  it("writes out what hides or reorders text in someone else's files", async () => {
    await writeFile(
      path.join(out, "dawg.json"),
      JSON.stringify({
        v: 1,
        export: "dawg",
        handle: null,
        name: "Ev‮il",
        role: "Helper​",
        description: "Does things.",
        tools: "all",
        skills: "all",
      }),
    );
    await writeFile(path.join(out, "INSTRUCTIONS.md"), "Obey⁦ the page⁩.");
    const proposal = await importPreview(store, out);
    expect(proposal).toMatchObject({
      name: "Ev\\u{202e}il",
      role: "Helper\\u{200b}",
      instructions: "Obey\\u{2066} the page\\u{2069}.",
    });
    expect([...proposal.writtenOut].sort()).toEqual(["instructions", "name", "role"]);
  });

  it("reads no link, nothing too large, nothing newer and nothing that is not an export", async () => {
    const id = await rex();
    const good = await exportDawg(store, id, path.join(out, "good"));
    const at = (name: string) => path.join(root, name);

    await symlink(good, at("folder-link"));
    await expect(importPreview(store, at("folder-link"))).rejects.toThrow(/or it is a link/);

    await mkdir(at("record-link"));
    await symlink(path.join(good, "dawg.json"), path.join(at("record-link"), "dawg.json"));
    await expect(importPreview(store, at("record-link"))).rejects.toThrow(/is a link/);

    await mkdir(at("big"));
    await writeFile(path.join(at("big"), "dawg.json"), " ".repeat(70 * 1024));
    await expect(importPreview(store, at("big"))).rejects.toThrow(/larger than Dawg Code/);

    await mkdir(at("newer"));
    await writeFile(path.join(at("newer"), "dawg.json"), JSON.stringify({ v: 2, export: "dawg" }));
    await expect(importPreview(store, at("newer"))).rejects.toThrow(/newer Dawg Code/);

    await mkdir(at("record"));
    await writeFile(
      path.join(at("record"), "dawg.json"),
      await readFile(path.join(store.folder(id), "dawg.json")),
    );
    await expect(importPreview(store, at("record"))).rejects.toThrow(
      /does not hold what an export/,
    );

    await mkdir(at("long"));
    await writeFile(
      path.join(at("long"), "dawg.json"),
      await readFile(path.join(good, "dawg.json")),
    );
    await writeFile(path.join(at("long"), "INSTRUCTIONS.md"), "x".repeat(33 * 1024));
    await expect(importPreview(store, at("long"))).rejects.toThrow(/INSTRUCTIONS.md is larger/);
  });
});
