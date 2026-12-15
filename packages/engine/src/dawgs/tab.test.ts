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
import { type RpcError, refusedDawgField } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Setup, setup } from "../host/__fixtures__/setup.ts";
import { png, pngChunk } from "./__fixtures__/pictures.ts";
import { checkedPicture } from "./png.ts";
import { DawgStore, type NewDawg } from "./store.ts";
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
    expect(read.settings).toEqual({ order: [] });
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

describe("a picture of the person's own", () => {
  const text = (words: string) => pngChunk("tEXt", Buffer.from(`Comment\0${words}`, "latin1"));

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
  const given = (takeAway: (id: string) => Promise<void>) =>
    new DawgStore({ dataRoot: root, takeAway });

  it("gets the folder whole, and putting it back brings the dawg back", async () => {
    const inApp = given(async (id) => {
      await mkdir(trash(), { recursive: true });
      await rename(path.join(root, "dawgs", id), path.join(trash(), id));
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
    ["it says no", () => Promise.reject(new Error("no"))],
    ["it did nothing", () => Promise.resolve()],
  ])("leaves the dawg as it was when %s", async (_, takeAway) => {
    const inApp = given(takeAway);
    const { record } = await inApp.create(REX);
    await expect(inApp.delete(record.id)).rejects.toThrow(
      "Rex could not be moved to the Trash. Nothing was deleted.",
    );
    expect((await inApp.get(record.id)).record).toEqual(record);
  });

  it("is not asked for a link, which holds nothing to put back", async () => {
    const asked: string[] = [];
    const inApp = given(async (id) => {
      asked.push(id);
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
      settings: { order: [] },
      problem: null,
    });
    const order = [dawg.id];
    expect((await client.request("dawg.setSettings", { order })).settings).toEqual({ order });
    expect((await client.request("dawg.settings", {})).settings).toEqual({ order });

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
