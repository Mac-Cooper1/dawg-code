/**
 * Phase 6, milestone 4: what the Dawgs tab added to the store: the roster's order, an image of the
 * person's own, a starting role's drawing, and the Trash. Files are read as another process may have
 * left them, and what the person chose never arrives with more in it than a picture.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { dawgNotTrashed, type RpcError, refusedDawgField } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Setup, setup } from "../host/__fixtures__/setup.ts";
import type { RuntimeError } from "../runtime/errors.ts";
import { png, pngChunk } from "./__fixtures__/pictures.ts";
import { checkedPicture } from "./png.ts";
import { DawgStore, type NewDawg, type TakenAway } from "./store.ts";
import { STARTING_ROLES } from "./words.ts";

const REX: NewDawg = { name: "Rex", role: "Builder", description: "Builds things." };

let root: string;
let store: DawgStore;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-tab-"));
  store = new DawgStore({ dataRoot: root });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const settingsFile = () => path.join(store.dir, "settings.json");
const ids = ["d-aaaaaaaa", "d-bbbbbbbb", "d-cccccccc"];

describe("the roster's order", () => {
  it("is empty until the person gives one, and looking writes nothing", async () => {
    expect(await store.settings()).toMatchObject({ settings: { order: [] }, problem: null });
    expect(await readdir(root)).toEqual([]);
  });

  it("is kept, private to the person, with each dawg once", async () => {
    await store.setSettings({ order: [...ids, "d-aaaaaaaa"] });
    expect((await new DawgStore({ dataRoot: root }).settings()).settings.order).toEqual(ids);
    expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({ v: 1, order: ids });
    expect((await stat(settingsFile())).mode & 0o777).toBe(0o600);
    expect(await readdir(store.dir)).toEqual(["settings.json"]);
  });

  it("keeps the hop limit beside it, and a bad one is as good as none (milestone 6)", async () => {
    await store.setSettings({ order: ids, hopsPerChain: 2 });
    expect(JSON.parse(await readFile(settingsFile(), "utf8"))).toEqual({
      v: 1,
      order: ids,
      hopsPerChain: 2,
    });
    expect((await store.settings()).settings).toEqual({ order: ids, hopsPerChain: 2 });
    // One out of range loses nothing else: the order still counts, and the hops are one.
    await writeFile(settingsFile(), JSON.stringify({ v: 1, order: ids, hopsPerChain: 9 }));
    expect(await store.settings()).toEqual(
      expect.objectContaining({ settings: { order: ids, hopsPerChain: 1 }, problem: null }),
    );
  });

  it("keeps what a newer dawg-code added beside it", async () => {
    await mkdir(store.dir);
    await writeFile(settingsFile(), JSON.stringify({ v: 1, order: [], pausedAll: true }));
    await store.setSettings({ order: ids });
    const raw = JSON.parse(await readFile(settingsFile(), "utf8"));
    expect(raw).toEqual({ v: 1, order: ids, pausedAll: true });
  });

  it.each([
    ["a newer version", JSON.stringify({ v: 2, order: ids })],
    ["no JSON", "{"],
    ["a list", "[]"],
    ["ids that are paths", JSON.stringify({ v: 1, order: ["../../etc"] })],
    ["more than it can be", JSON.stringify({ v: 1, order: [], x: "x".repeat(70_000) })],
  ])("is the default beside a file with %s, which is never written over", async (_, text) => {
    await mkdir(store.dir);
    await writeFile(settingsFile(), text);
    const read = await store.settings();
    // Milestone 6: the hop limit's default holds beside it too.
    expect(read.settings).toEqual({ order: [], hopsPerChain: 1 });
    expect(read.problem).toMatch(/order of your dawgs/);
    await expect(store.setSettings({ order: ids })).rejects.toThrow(read.problem ?? "");
    expect(await readFile(settingsFile(), "utf8")).toBe(text);
  });

  it("is not read through a link", async () => {
    await mkdir(store.dir);
    const elsewhere = path.join(root, "elsewhere.json");
    await writeFile(elsewhere, JSON.stringify({ v: 1, order: ids }));
    await symlink(elsewhere, settingsFile());
    expect((await store.settings()).settings.order).toEqual([]);
  });
});

/** 256 rows of `length` bytes, each starting with `filter` (the last with `last`). */
function rowsOf(length: number, filter = 0, last = filter): Buffer {
  const rows = Buffer.alloc(length * 256, 0x7f);
  for (let row = 0; row < 256; row++) rows[row * length] = row === 255 ? last : filter;
  return rows;
}

describe("a picture of the person's own", () => {
  const text = (words: string) => pngChunk("tEXt", Buffer.from(`Comment\0${words}`, "latin1"));

  it("takes RGB as well as RGBA, and every filter PNG has", () => {
    expect(checkedPicture(png({ color: 2, rows: rowsOf(1 + 256 * 3) }))).not.toBeNull();
    for (const filter of [0, 1, 2, 3, 4]) {
      expect(checkedPicture(png({ rows: rowsOf(1 + 256 * 4, filter) }))).not.toBeNull();
    }
  });

  it("leaves an animation's other frames behind", () => {
    const frames = png({
      before: [pngChunk("acTL", Buffer.alloc(8)), pngChunk("fcTL", Buffer.alloc(26))],
    });
    const kept = checkedPicture(frames);
    expect(kept?.equals(checkedPicture(png()) ?? Buffer.alloc(0))).toBe(true);
  });

  it("keeps the picture and nothing that came with it", () => {
    const plain = checkedPicture(png()) ?? Buffer.alloc(0);
    expect(plain.length).toBeGreaterThan(0);
    const more = png({
      before: [text("taken at home"), pngChunk("eXIf", Buffer.from("where it was"))],
      behind: Buffer.from("ride along"),
      after: Buffer.from("and after the end"),
    });
    expect(checkedPicture(more)?.equals(plain)).toBe(true);
    expect(checkedPicture(plain)?.equals(plain)).toBe(true);
  });

  it.each([
    ["nothing", Buffer.alloc(0)],
    ["an SVG", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")],
    ["a JPEG", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])],
    ["another size", png({ width: 64, height: 64 })],
    ["a huge size", png({ width: 65_535, height: 65_535, rows: Buffer.alloc(1) })],
    ["too few pixels", png({ rows: Buffer.alloc(1000) })],
    ["too many pixels", png({ rows: Buffer.alloc(3_000_000) })],
    ["interlacing", png({ interlace: 1 })],
    ["a depth no PNG has", png({ depth: 7 })],
    ["a palette that is missing", png({ color: 3 })],
    // Only what the window's canvas writes: 8-bit RGB or RGBA, no palette, every filter known.
    ["16 bits a channel", png({ depth: 16, rows: rowsOf(1 + 256 * 8) })],
    ["grey", png({ color: 0, rows: rowsOf(1 + 256) })],
    [
      "a palette image",
      png({ color: 3, rows: rowsOf(1 + 256), before: [pngChunk("PLTE", Buffer.alloc(3))] }),
    ],
    ["a palette in an RGBA image", png({ before: [pngChunk("PLTE", Buffer.alloc(3))] })],
    ["transparency it does not need", png({ before: [pngChunk("tRNS", Buffer.alloc(200))] })],
    ["a chunk it cannot be shown without", png({ before: [pngChunk("ZZZZ", Buffer.alloc(4))] })],
    ["a row's filter PNG does not have", png({ rows: rowsOf(1 + 256 * 4, 5) })],
    ["a last row's filter PNG does not have", png({ rows: rowsOf(1 + 256 * 4, 0, 0xee) })],
    ["a checksum that is wrong", Buffer.from(png()).fill(0, 30, 33)],
    ["no end", png().subarray(0, -12)],
    ["more than a picture can be", Buffer.concat([png(), Buffer.alloc(600_000)])],
  ])("refuses %s", (_, bytes) => {
    expect(checkedPicture(bytes)).toBeNull();
  });

  it("is kept beside the record, which names it, and goes when a drawing takes its place", async () => {
    const { record } = await store.create(REX);
    const first = await store.setPicture(record.id, png({ shade: 1 }));
    expect(first.record.picture).toMatchObject({ kind: "image" });
    const folder = path.join(store.dir, record.id);
    expect((await readdir(folder)).sort()).toEqual(["INSTRUCTIONS.md", "dawg.json", "picture.png"]);
    expect(await store.picture(record.id)).toEqual(
      await readFile(path.join(folder, "picture.png")),
    );

    const second = await store.setPicture(record.id, png({ shade: 2 }));
    expect(second.record.picture).not.toEqual(first.record.picture);
    const same = await store.setPicture(record.id, png({ shade: 2 }));
    expect(same.record).toEqual(second.record);

    const picture = { kind: "drawing", drawing: "husky", color: "cyan" } as const;
    const drawn = await store.update(record.id, { picture });
    expect(drawn.record.picture).toEqual(picture);
    expect((await readdir(folder)).sort()).toEqual(["INSTRUCTIONS.md", "dawg.json"]);
    expect(await store.picture(record.id)).toBeNull();
  });

  it("is checked again when it is read", async () => {
    const { record } = await store.create(REX);
    await store.setPicture(record.id, png());
    const file = path.join(store.dir, record.id, "picture.png");
    await writeFile(file, "<svg onload='alert(1)'/>");
    expect(await store.picture(record.id)).toBeNull();
    await rm(file);
    await symlink("/etc/hosts", file);
    expect(await store.picture(record.id)).toBeNull();
  });

  it("refuses what is no picture, and changes nothing", async () => {
    const { record } = await store.create(REX);
    const refused = store.setPicture(record.id, Buffer.from("GIF89a"));
    await expect(refused).rejects.toThrow("The picture cannot be used");
    expect((await store.get(record.id)).record).toEqual(record);
  });
});

describe("a starting role's drawing", () => {
  it("comes with the dawg, in its colour until another dawg has it", async () => {
    const from = { kind: "startingRole", id: "planner" } as const;
    const { record: hazel } = await store.create({ name: "Hazel", from });
    expect(hazel.picture).toEqual({ kind: "drawing", drawing: "poodle", color: "pink" });
    const { record: otis } = await store.create({ name: "Otis", from });
    expect(otis.picture).toEqual({ kind: "drawing", drawing: "poodle", color: "blue" });
    // One of the person's own roles has the app's mark, as before.
    const { record: rex } = await store.create(REX);
    expect(rex.picture).toEqual({ kind: "drawing", drawing: "mark", color: "green" });
  });

  it("gives each role a drawing, a colour and names of its own", () => {
    const pictures = STARTING_ROLES.map(({ picture }) => picture);
    expect(new Set(pictures.map((picture) => picture?.drawing)).size).toBe(STARTING_ROLES.length);
    expect(new Set(pictures.map((picture) => picture?.color)).size).toBe(STARTING_ROLES.length);
    const names = STARTING_ROLES.flatMap((role) => role.names ?? []);
    expect(names).toHaveLength(STARTING_ROLES.length * 3);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("the Trash", () => {
  const trash = () => path.join(root, "trash");
  const given = (takeAway: (id: string) => Promise<TakenAway>) =>
    new DawgStore({ dataRoot: root, takeAway, lateLookMs: 1000 });
  const intoTrash = async (id: string) => {
    await mkdir(trash(), { recursive: true });
    await rename(path.join(root, "dawgs", id), path.join(trash(), id));
  };

  it("gets the folder whole, and putting it back brings the dawg back", async () => {
    const inApp = given(async (id) => {
      await intoTrash(id);
      return "taken";
    });
    const { record } = await inApp.create(REX);
    const notes = path.join(inApp.folder(record.id), "home", "notes.md");
    await mkdir(path.dirname(notes));
    await writeFile(notes, "Kept.");
    await inApp.delete(record.id);
    expect((await inApp.list()).dawgs).toEqual([]);
    expect(await readdir(trash())).toEqual([record.id]);

    await rename(path.join(trash(), record.id), path.join(root, "dawgs", record.id));
    expect((await inApp.get(record.id)).record).toEqual(record);
    expect(await readFile(notes, "utf8")).toBe("Kept.");
  });

  it.each([
    ["it fails", () => Promise.reject(new Error("no"))],
    ["it says no", () => Promise.resolve<TakenAway>("refused")],
    ["it says yes but did nothing", () => Promise.resolve<TakenAway>("taken")],
  ])("leaves the dawg as it was when %s, and says the Trash could not take it", async (_, take) => {
    const inApp = given(take);
    const { record } = await inApp.create(REX);
    const refusal = await inApp.delete(record.id).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      message: "The Trash could not take Rex, so nothing was deleted.",
    });
    expect(dawgNotTrashed((refusal as RuntimeError).data)).toBe(true);
    expect((await inApp.get(record.id)).record).toEqual(record);
  });

  it("deletes for good when asked to, as the command line does, without the Trash", async () => {
    const asked: string[] = [];
    const inApp = given(async (id) => {
      asked.push(id);
      return "refused";
    });
    const { record } = await inApp.create(REX);
    await inApp.delete(record.id, { forGood: true });
    expect(asked).toEqual([]);
    expect((await inApp.list()).dawgs).toEqual([]);
    expect(
      (await readdir(path.join(root, "dawgs"))).filter((name) => name.startsWith("d-")),
    ).toEqual([]);
  });

  it("looks again when the answer came late, and says it went once it has", async () => {
    const inApp = given(async (id) => {
      setTimeout(() => void intoTrash(id), 300);
      return "late";
    });
    const { record } = await inApp.create(REX);
    await inApp.delete(record.id);
    expect(await readdir(trash())).toEqual([record.id]);
  });

  it("says it cannot tell when the answer came late and the folder stayed", async () => {
    const inApp = given(async () => "late");
    const { record } = await inApp.create(REX);
    const refusal = await inApp.delete(record.id).catch((error: unknown) => error);
    expect(refusal).toMatchObject({
      message:
        "dawg-code could not tell whether the Trash took Rex: its folder is still in its place. Look in the Trash, then try again.",
    });
    // Not offered for good: it may yet arrive in the Trash.
    expect(dawgNotTrashed((refusal as RuntimeError).data)).toBe(false);
    expect((await inApp.get(record.id)).record).toEqual(record);
  });

  it("is not asked for a link, which holds nothing to put back", async () => {
    const asked: string[] = [];
    const inApp = given(async (id) => {
      asked.push(id);
      return "taken";
    });
    await inApp.create(REX);
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, "kept"), "");
    await symlink(elsewhere, path.join(root, "dawgs", "d-00000000"));
    await inApp.delete("d-00000000");
    expect(asked).toEqual([]);
    expect(await readdir(elsewhere)).toEqual(["kept"]);
    expect((await inApp.list()).unreadable).toEqual([]);
  });
});

describe("over the protocol", () => {
  let s: Setup;
  beforeEach(async () => {
    s = await setup();
  });
  afterEach(() => s.close());

  const refusal = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: RpcError) => ({ message: error.message, field: refusedDawgField(error.data) }),
    );

  it("keeps the order, and gives a picture back as it was kept", async () => {
    const { client } = await s.connect();
    const { dawg } = await client.request("dawg.create", REX);
    expect(await client.request("dawg.settings", {})).toEqual({
      settings: { order: [], hopsPerChain: 1 },
      problem: null,
      // Milestone 16: no runner works in this engine, and no other process hosts.
      host: { here: false, holder: null, problem: null, onBattery: false },
    });
    const order = [dawg.id];
    expect((await client.request("dawg.setSettings", { order })).settings).toEqual({
      order,
      hopsPerChain: 1,
    });
    // Milestone 6: the hop limit, kept beside the order, within one to four.
    expect((await client.request("dawg.setSettings", { hopsPerChain: 3 })).settings).toEqual({
      order,
      hopsPerChain: 3,
    });
    expect((await client.request("dawg.settings", {})).settings).toEqual({
      order,
      hopsPerChain: 3,
    });
    await expect(client.request("dawg.setSettings", { hopsPerChain: 5 })).rejects.toThrow();

    const dawgId = dawg.id;
    expect(await client.request("dawg.picture", { dawgId })).toEqual({ image: null });
    const image = png({ after: Buffer.from("more") }).toString("base64");
    const set = await client.request("dawg.setPicture", { dawgId, image });
    expect(set.dawg.picture).toEqual({
      kind: "image",
      id: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    const back = await client.request("dawg.picture", { dawgId });
    expect(back.image).toBe(checkedPicture(png())?.toString("base64"));
  });

  it("says which field a refusal is about", async () => {
    const { client } = await s.connect();
    const { dawg } = await client.request("dawg.create", REX);
    const make = (change: object) => refusal(client.request("dawg.create", { ...REX, ...change }));
    expect(await make({ name: "Re​x" })).toMatchObject({ field: "name" });
    expect(await make({ role: "" })).toMatchObject({ field: "role" });
    expect(await make({ description: "x".repeat(300) })).toMatchObject({ field: "description" });
    expect(await make({ handle: "rex" })).toEqual({
      field: "handle",
      message: "@rex is taken. Choose another handle.",
    });
    expect(await make({ instructions: "x".repeat(40_000) })).toMatchObject({
      field: "instructions",
    });
    expect(await make({ skills: ["a‮b"] })).toMatchObject({ field: "skills" });
    const image = Buffer.from("no picture").toString("base64");
    const picture = refusal(client.request("dawg.setPicture", { dawgId: dawg.id, image }));
    expect(await picture).toMatchObject({ field: "picture" });
    // One about the dawgs as a whole is about no field.
    const gone = refusal(client.request("dawg.delete", { dawgId: "d-00000000" }));
    expect(await gone).toMatchObject({ field: null });
  });
});

describe("a delete the Trash cannot take, over the protocol", () => {
  it("says so in its data, and deletes for good when asked", async () => {
    const s = await setup({ engine: { takeDawgAway: async () => "refused" } });
    try {
      const { client } = await s.connect();
      const { dawg } = await client.request("dawg.create", REX);
      const said = await client
        .request("dawg.delete", { dawgId: dawg.id })
        .catch((error: RpcError) => error);
      expect(dawgNotTrashed((said as RpcError).data)).toBe(true);
      expect((await client.request("dawg.list", {})).dawgs).toHaveLength(1);
      await client.request("dawg.delete", { dawgId: dawg.id, forGood: true });
      expect((await client.request("dawg.list", {})).dawgs).toEqual([]);
    } finally {
      await s.close();
    }
  });
});
