/**
 * Phase 6, milestone 1: the dawgs on disk. What is refused, what a broken or newer record does to
 * the list (nothing), what several processes can do to each other (nothing), and what is left by
 * one that died (nothing).
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  chmod,
  cp,
  lstat,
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
import { fileURLToPath } from "node:url";
import { DAWG_ID_PATTERN, DAWG_LIMITS, SubagentColorSchema } from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replaceFiles } from "./files.ts";
import { MAX_RECORD_BYTES, toDawg } from "./record.ts";
import { DawgStore, type NewDawg } from "./store.ts";

const CHURN = fileURLToPath(new URL("./__fixtures__/churn.ts", import.meta.url));

let root: string;
let store: DawgStore;
const children: ChildProcess[] = [];

const REX: NewDawg = { name: "Rex", role: "Builder", description: "Builds things." };

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-dawgs-"));
  store = new DawgStore({ dataRoot: root });
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  await rm(root, { recursive: true, force: true });
});

/** Everything under a folder: each path with its kind, mode and content. */
async function snapshot(dir: string): Promise<string[]> {
  const names = (await readdir(dir, { recursive: true }).catch(() => [])).sort();
  return Promise.all(
    names.map(async (name) => {
      const info = await lstat(path.join(dir, name));
      const content = info.isFile() ? await readFile(path.join(dir, name), "utf8") : "";
      return `${name} ${info.mode.toString(8)} ${info.mtimeMs} ${content}`;
    }),
  );
}

const recordFile = (id: string) => path.join(store.dir, id, "dawg.json");
const readRaw = async (id: string) => JSON.parse(await readFile(recordFile(id), "utf8"));
async function changeRaw(id: string, change: Record<string, unknown>): Promise<void> {
  await writeFile(recordFile(id), JSON.stringify({ ...(await readRaw(id)), ...change }));
}
const names = async () => (await store.list()).dawgs.map(({ record }) => record.name);
const handles = async () => (await store.list()).dawgs.map(({ record }) => record.handle);

describe("making a dawg", () => {
  it("writes the whole record with its defaults, private to the person", async () => {
    const { record } = await store.create({ ...REX, name: "  Rex  " });
    expect(record.id).toMatch(DAWG_ID_PATTERN);
    expect(await readRaw(record.id)).toEqual({
      v: 1,
      id: record.id,
      handle: "rex",
      name: "Rex",
      role: "Builder",
      description: "Builds things.",
      picture: { kind: "drawing", drawing: "mark", color: "blue" },
      mode: "default",
      tools: "all",
      skills: "all",
      mcp: [],
      grants: { folders: [], hosts: [], dawgs: [] },
      rules: { allow: [], ask: [], deny: [] },
      budgets: {},
      model: null,
      effort: null,
      paused: false,
      createdBy: { kind: "person" },
      createdAt: record.createdAt,
      updatedAt: record.createdAt,
    });
    // The record and the instructions, and nothing a later milestone makes.
    expect((await readdir(path.join(store.dir, record.id))).sort()).toEqual([
      "INSTRUCTIONS.md",
      "dawg.json",
    ]);
    expect(await readdir(store.dir)).toEqual([record.id]);
    for (const [file, mode] of [
      [store.dir, 0o700],
      [path.join(store.dir, record.id), 0o700],
      [recordFile(record.id), 0o600],
      [path.join(store.dir, record.id, "INSTRUCTIONS.md"), 0o600],
    ] as const) {
      expect((await stat(file)).mode & 0o777).toBe(mode);
    }
  });

  it("takes role, description, instructions and tools from a starting role", async () => {
    const { record } = await store.create({
      name: "Scout",
      from: { kind: "startingRole", id: "researcher" },
      description: "Finds papers on batteries.",
    });
    expect(record.role).toBe("Researcher");
    // What is given wins.
    expect(record.description).toBe("Finds papers on batteries.");
    expect(record.tools).toContain("WebSearch");
    expect(record.tools).not.toContain("Bash");
    expect((await store.instructions(record.id)).text).toMatch(/^You find things out/);
    await expect(
      store.create({ name: "X", from: { kind: "startingRole", id: "wizard" } }),
    ).rejects.toThrow("There is no starting role “wizard”");
  });

  it("copies role, description, instructions, tools and skills, and nothing else", async () => {
    const { record: rex } = await store.create({
      ...REX,
      instructions: "Build small.",
      tools: ["Read", "Write", "Edit"],
      skills: ["deploy"],
      effort: "high",
      model: "qwen",
      picture: { kind: "drawing", drawing: "mark", color: "pink" },
    });
    await store.update(rex.id, { mode: "acceptEdits", paused: true });
    await changeRaw(rex.id, {
      mcp: ["github"],
      grants: { hosts: ["example.com"], folders: [{ path: "/x", access: "write" }], dawgs: "all" },
      rules: { allow: ["Bash(ls)"], ask: [], deny: [] },
      budgets: { runsPerDay: 5 },
      later: "a newer version's field",
    });
    await mkdir(path.join(store.dir, rex.id, "memory"));
    await writeFile(path.join(store.dir, rex.id, "memory", "MEMORY.md"), "secret");

    const { record: copy } = await store.create({
      name: "Rex",
      from: { kind: "dawg", dawgId: rex.id },
    });
    const raw = await readRaw(copy.id);
    expect(raw).toMatchObject({
      handle: "rex-2",
      role: "Builder",
      description: "Builds things.",
      tools: ["Read", "Write", "Edit"],
      skills: ["deploy"],
      mode: "default",
      paused: false,
      mcp: [],
      grants: { folders: [], hosts: [], dawgs: [] },
      rules: { allow: [], ask: [], deny: [] },
      budgets: {},
      model: null,
      effort: null,
      createdBy: { kind: "person" },
    });
    expect(raw.picture.color).not.toBe("pink");
    expect(raw).not.toHaveProperty("later");
    expect((await store.instructions(copy.id)).text).toBe("Build small.");
    expect((await readdir(path.join(store.dir, copy.id))).sort()).toEqual([
      "INSTRUCTIONS.md",
      "dawg.json",
    ]);
  });

  it("keeps an emoji in a name, and makes the handle from the rest", async () => {
    const name = `Rex ${String.fromCodePoint(0x1f415, 0x200d, 0x1f9ba)}`;
    const { record } = await store.create({ ...REX, name });
    expect((await store.get(record.id)).record).toMatchObject({ name, handle: "rex" });
    expect((await store.list()).unreadable).toEqual([]);
    // A joiner that joins no emoji is refused, and the emoji before it shown whole.
    const loose = `${name}${String.fromCodePoint(0x200d)}x`;
    await expect(store.update(record.id, { name: loose })).rejects.toThrow(
      `The name has a zero-width joiner (U+200D) after “${name}”.`,
    );
  });

  it("gives the colour fewest dawgs have", async () => {
    const colours: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const { record } = await store.create(REX);
      if (record.picture.kind === "drawing") colours.push(record.picture.color);
    }
    expect([...colours].sort()).toEqual([...SubagentColorSchema.options].sort());
    const { dawgs } = await store.list();
    await store.delete(dawgs[3]?.record.id ?? "");
    expect((await store.create(REX)).record.picture).toMatchObject({ color: colours[3] });
  });

  it("keeps the order they were made in, within one millisecond too", async () => {
    let next = 0;
    // Ids that sort the other way round, and a clock that stands still, then goes back.
    const ids = ["d-cccccccc", "d-bbbbbbbb", "d-aaaaaaaa"];
    const times = [1000, 1000, 400];
    store = new DawgStore({
      dataRoot: root,
      now: () => times[next] ?? 0,
      newId: () => ids[next++] ?? "",
    });
    for (const name of ["One", "Two", "Three"]) await store.create({ ...REX, name });
    expect(await names()).toEqual(["One", "Two", "Three"]);
  });

  it("stops at 24, counting those it cannot read", async () => {
    for (let i = 0; i < DAWG_LIMITS.dawgs - 1; i += 1) await store.create(REX);
    const { dawgs } = await store.list();
    await writeFile(recordFile(dawgs[0]?.record.id ?? ""), "{");
    await mkdir(path.join(store.dir, "d-00000000"));
    await expect(store.create(REX)).rejects.toThrow("There are 24 dawgs, the most Dawg Code keeps");
    await store.delete("d-00000000");
    await store.create(REX);
    expect(new Set(await handles()).size).toBe(DAWG_LIMITS.dawgs - 1);
  });
});

describe("what is refused", () => {
  it.each([
    [{ name: " " }, "Give the dawg a name."],
    [{ name: "a".repeat(65) }, "The name has 65 characters. The most is 64."],
    [{ role: "a".repeat(49) }, "The role has 49 characters. The most is 48."],
    [{ description: "a".repeat(201) }, "The description has 201 characters. The most is 200."],
    [{ role: "" }, "The role is empty."],
    [
      { name: "Re\u200bx" },
      "The name has a zero-width space (U+200B) after “Re”. It hides or reorders text, so take it out.",
    ],
    [
      { role: "\u202eredliuB" },
      "The role has a mark that changes the direction of text (U+202E) at its start. It hides or reorders text, so take it out.",
    ],
    [
      { description: "Builds\nthings" },
      "The description has a line break (U+000A) after “Builds”. Write it on one line.",
    ],
    [
      { description: `${"word ".repeat(10)}\u{e0041}x` },
      "The description has a character that does not show (U+E0041) after “…word word word word ”. It hides or reorders text, so take it out.",
    ],
    [{ name: `x${"\u0301".repeat(9)}` }, "The name has too many marks on one letter, after “x”."],
    [{ handle: "Rex!" }, "“Rex!” cannot be a handle."],
    [{ handle: "-rex" }, "“-rex” cannot be a handle."],
    [{ handle: "re\u200bx" }, "“re\\u{200b}x” cannot be a handle."],
    [{ handle: "a".repeat(33) }, "cannot be a handle. Use at most 32"],
    [{ handle: "@all" }, "@all means something else. Choose another handle."],
    [{ handle: "YOU" }, "@you means something else. Choose another handle."],
    [{ instructions: "a".repeat(32 * 1024 + 1) }, "The instructions are 33 KB. The most is 32 KB."],
    // Bytes, not characters: 11,000 of these are 33,000 bytes.
    [{ instructions: "€".repeat(11_000) }, "The instructions are 33 KB."],
    [{ instructions: "a\u0000b" }, "The instructions are not plain text."],
    [{ instructions: "a\ud800b" }, "The instructions are not plain text."],
    [{ tools: ["Read", " "] }, "The list of tools has a name that is empty"],
    [{ skills: ["de\u00adploy"] }, "The list of skills has a name that is empty"],
    [{ effort: "hi\u001bgh" }, "The effort is empty, too long or holds"],
    [{ model: "q\u202ewen" }, "The model's name is empty, too long or holds"],
    [{ tools: Array.from({ length: 201 }, (_, i) => `T${i}`) }, "more than 200 names"],
  ])("%j", async (change, words) => {
    await expect(store.create({ ...REX, ...change })).rejects.toThrow(words);
    // Refused before anything is written.
    expect(await readdir(root)).toEqual([]);
    const { record } = await store.create(REX);
    const before = await snapshot(store.dir);
    if ("instructions" in change) {
      await expect(store.setInstructions(record.id, String(change.instructions))).rejects.toThrow(
        words,
      );
    } else {
      await expect(store.update(record.id, change)).rejects.toThrow(words);
    }
    expect(await snapshot(store.dir)).toEqual(before);
  });

  it("a dawg with no role or description, unless something supplies them", async () => {
    await expect(store.create({ name: "Rex" })).rejects.toThrow("Say what Rex is for");
    await expect(store.create({ name: "Rex", role: "Builder" })).rejects.toThrow(
      "Say what Rex does and when to ask it",
    );
  });

  it("a handle that is taken, in any case, by a dawg that cannot be read too", async () => {
    const { record: rex } = await store.create(REX);
    const { record: scout } = await store.create({ ...REX, name: "Scout" });
    await expect(store.create({ ...REX, handle: "REX" })).rejects.toThrow("@rex is taken.");
    await expect(store.update(scout.id, { handle: "@Rex" })).rejects.toThrow("@rex is taken.");
    // Its own handle is not taken from it.
    await store.update(rex.id, { handle: "rex", role: "Reviewer" });
    await changeRaw(rex.id, { v: 2 });
    await expect(store.create({ ...REX, handle: "rex" })).rejects.toThrow("@rex is taken.");
    expect((await store.create(REX)).record.handle).toBe("rex-2");
  });
});

describe("changing a dawg", () => {
  it("changes the fields given, and only those", async () => {
    let now = 1000;
    store = new DawgStore({ dataRoot: root, now: () => now });
    const { record } = await store.create({ ...REX, instructions: "Build small." });
    const before = await readRaw(record.id);
    now = 2000;
    const changed = await store.update(record.id, { name: "Max", mode: "plan", effort: "high" });
    expect(await readRaw(record.id)).toEqual({
      ...before,
      name: "Max",
      mode: "plan",
      effort: "high",
      updatedAt: 2000,
    });
    // A new name leaves the handle: it is how others address the dawg.
    expect(toDawg(changed)).toMatchObject({ name: "Max", handle: "rex", state: "resting" });
    expect(toDawg(await store.update(record.id, { paused: true })).state).toBe("paused");
    await store.update(record.id, { effort: null });
    expect((await readRaw(record.id)).effort).toBeNull();
    expect((await store.instructions(record.id)).text).toBe("Build small.");
  });

  it("writes nothing when nothing changes", async () => {
    const { record } = await store.create({ ...REX, instructions: "Build small." });
    const before = await snapshot(store.dir);
    await store.update(record.id, {});
    await store.update(record.id, { name: "Rex", tools: "all", paused: false });
    await store.setInstructions(record.id, "Build small.");
    expect((await snapshot(store.dir)).slice(1)).toEqual(before.slice(1));
  });

  it("keeps every field it does not know, at every level", async () => {
    const { record } = await store.create(REX);
    const raw = {
      ...(await readRaw(record.id)),
      later: { deep: [1, { two: 2 }] },
      picture: { kind: "drawing", drawing: "mark", color: "blue", hat: "bowler" },
      grants: { folders: [{ path: "/x", access: "read", until: 5 }], hosts: [], dawgs: [], usb: 1 },
      budgets: { runsPerDay: 5, naps: 2 },
      createdBy: { kind: "person", where: "the tab" },
    };
    // Text, so a key JSON allows and JavaScript treats as special is there too.
    const text = JSON.stringify(raw).replace(/\}$/, ',"__proto__":{"paused":true}}');
    await writeFile(recordFile(record.id), text);
    await store.update(record.id, {
      name: "Max",
      picture: { kind: "drawing", drawing: "mark", color: "green" },
    });
    await store.setInstructions(record.id, "Build small.");
    const after = await readFile(recordFile(record.id), "utf8");
    const { updatedAt, ...rest } = JSON.parse(after);
    const { updatedAt: _before, ...expected } = JSON.parse(text);
    expect(rest).toEqual({ ...expected, name: "Max", picture: { ...raw.picture, color: "green" } });
    expect(after).toContain('"__proto__"');
    expect(updatedAt).toBeGreaterThanOrEqual(_before);
    expect((await store.get(record.id)).record.paused).toBe(false);
  });

  it("replaces the instructions whole, and a link in their place, not what it leads to", async () => {
    const { record } = await store.create(REX);
    const file = path.join(store.dir, record.id, "INSTRUCTIONS.md");
    const elsewhere = path.join(root, "elsewhere.md");
    await writeFile(elsewhere, "mine");
    await rm(file);
    await symlink(elsewhere, file);
    expect(await store.instructions(record.id)).toEqual({
      text: "",
      problem: "The instructions cannot be used: its INSTRUCTIONS.md is a link to somewhere else.",
    });
    await expect(
      store.create({ name: "Copy", from: { kind: "dawg", dawgId: record.id } }),
    ).rejects.toThrow("Rex cannot be copied.");
    await store.setInstructions(record.id, "Build small.\n");
    expect(await readFile(elsewhere, "utf8")).toBe("mine");
    expect((await lstat(file)).isFile()).toBe(true);
    expect((await store.instructions(record.id)).text).toBe("Build small.\n");
    await writeFile(file, Buffer.from([0xff, 0xfe, 0x00]));
    expect((await store.instructions(record.id)).problem).toBe(
      "The instructions are not plain text.",
    );
  });
});

describe("finding a dawg", () => {
  it("takes a handle with or without its @, in any case, and an id, with its @ too", async () => {
    const { record } = await store.create(REX);
    for (const text of ["rex", "@rex", " @REX ", record.id, `@${record.id}`]) {
      expect(await store.find(text)).toMatchObject({ kind: "ok", dawg: { record } });
    }
    await expect(store.find("max")).rejects.toThrow("There is no dawg @max.");
    await expect(store.get("d-00000000")).rejects.toThrow(
      "There is no dawg with the id d-00000000.",
    );
    for (const id of ["..", "../..", "groups", "d-REXREXRE", ""]) {
      await expect(store.get(id)).rejects.toThrow("There is no dawg with the id");
      await expect(store.delete(id)).rejects.toThrow("There is no dawg with the id");
      await expect(store.instructions(id)).rejects.toThrow("There is no dawg with the id");
    }
  });

  it("chooses neither of two that share a handle", async () => {
    const { record: rex } = await store.create(REX);
    const { record: max } = await store.create({ ...REX, name: "Max" });
    await changeRaw(max.id, { handle: "rex" });
    const ids = [rex.id, max.id].join(", ");
    await expect(store.find("rex")).rejects.toThrow(
      `2 dawgs have the handle @rex. Use an id: ${ids}.`,
    );
    await store.update(max.id, { handle: "max" });
    expect(await store.find("rex")).toMatchObject({ kind: "ok", dawg: { record: { id: rex.id } } });
  });
});

describe("a record that cannot be used", () => {
  const cases: [string, string | ((raw: Record<string, unknown>) => unknown), string][] = [
    ["made by a newer Dawg Code", (raw) => ({ ...raw, v: 2, name: "Rex", mode: 7 }), "newer"],
    ["not JSON", "{", "its dawg.json is not valid JSON"],
    ["empty", "", "its dawg.json is not valid JSON"],
    ["not an object", "[1]", "its dawg.json does not hold what Dawg Code writes there"],
    ["with no version", ({ v: _v, ...raw }) => raw, "writes there (v)"],
    ["of version 1.5", (raw) => ({ ...raw, v: 1.5 }), "writes there (v)"],
    ["of another dawg", (raw) => ({ ...raw, id: "d-00000000" }), "belongs to another dawg"],
    ["with a hidden character", (raw) => ({ ...raw, name: "R\u202eex" }), "writes there (name)"],
    ["with a capital handle", (raw) => ({ ...raw, handle: "Rex" }), "writes there (handle)"],
    ["with the handle all", (raw) => ({ ...raw, handle: "all" }), "writes there (handle)"],
    ["that bypasses", (raw) => ({ ...raw, mode: "bypassPermissions" }), "writes there (mode)"],
    ["with a rule that is no text", (raw) => ({ ...raw, rules: { allow: [1] } }), "there (rules)"],
    ["too large", " ".repeat(MAX_RECORD_BYTES + 1), "is larger than Dawg Code ever writes"],
    ["nested without end", "[".repeat(200_000), "its dawg.json is not valid JSON"],
  ];

  it.each(cases)("%s is listed as that, and left alone", async (_what, change, words) => {
    const { record } = await store.create(REX);
    const { record: max } = await store.create({ ...REX, name: "Max" });
    const text =
      typeof change === "string" ? change : JSON.stringify(change(await readRaw(record.id)));
    await writeFile(recordFile(record.id), text);
    const before = await snapshot(path.join(store.dir, record.id));

    const { dawgs, unreadable } = await store.list();
    expect(dawgs.map((dawg) => dawg.record.id)).toEqual([max.id]);
    expect(unreadable).toHaveLength(1);
    const [bad] = unreadable;
    expect(bad).toMatchObject({ id: record.id, problem: words === "newer" ? "newer" : "broken" });
    expect(bad?.message).toContain(
      words === "newer" ? "Rex was made by a newer Dawg Code. Update Dawg Code to use it." : words,
    );

    for (const attempt of [
      () => store.get(record.id),
      () => store.update(record.id, { name: "New" }),
      () => store.setInstructions(record.id, "New"),
      () => store.create({ name: "Copy", from: { kind: "dawg", dawgId: record.id } }),
    ]) {
      await expect(attempt()).rejects.toThrow(bad?.message);
    }
    // Changes to others leave it as it is, and the person can still delete it.
    await store.update(max.id, { role: "Reviewer" });
    expect(await snapshot(path.join(store.dir, record.id))).toEqual(before);
    await store.delete(record.id);
    expect(await store.list()).toMatchObject({
      dawgs: [{ record: { id: max.id } }],
      unreadable: [],
    });
  });

  it("too deep to write again is read, and a change to it refused", async () => {
    const { record } = await store.create(REX);
    const text = JSON.stringify(await readRaw(record.id));
    const depth = 60_000;
    const deep = `${text.slice(0, -1)},"later":${"[".repeat(depth)}${"]".repeat(depth)}}`;
    await writeFile(recordFile(record.id), deep);
    expect(await names()).toEqual(["Rex"]);
    await expect(store.update(record.id, { role: "Cook" })).rejects.toThrow(
      "Rex's dawg.json would be larger than Dawg Code can read.",
    );
    expect(await readFile(recordFile(record.id), "utf8")).toBe(deep);
  });

  it("is never read, or removed, through a link", async () => {
    const { record } = await store.create(REX);
    const elsewhere = path.join(root, "elsewhere");
    await rename(path.join(store.dir, record.id), elsewhere);
    await symlink(elsewhere, path.join(store.dir, record.id));
    // Its file a link, another's a pipe nothing writes to, and another a plain file.
    await cp(elsewhere, path.join(store.dir, "d-11111111"), { recursive: true });
    await rm(recordFile("d-11111111"));
    await symlink(path.join(elsewhere, "dawg.json"), recordFile("d-11111111"));
    await mkdir(path.join(store.dir, "d-22222222"));
    execFileSync("mkfifo", [recordFile("d-22222222")]);
    await writeFile(path.join(store.dir, "d-33333333"), "x");
    await mkdir(path.join(store.dir, "d-44444444"));
    // Names that are not ids are not dawgs.
    await mkdir(path.join(store.dir, "groups"));
    await mkdir(path.join(store.dir, "D-55555555"));

    const { dawgs, unreadable } = await store.list();
    expect(dawgs).toEqual([]);
    const why = Object.fromEntries(unreadable.map(({ id, message }) => [id, message]));
    expect(why[record.id]).toContain("its folder is a link to somewhere else");
    expect(why["d-11111111"]).toContain("its dawg.json is a link to somewhere else");
    expect(why["d-22222222"]).toContain("its dawg.json is not a regular file");
    expect(why["d-33333333"]).toContain("there is something else where its folder should be");
    expect(why["d-44444444"]).toContain("its dawg.json is missing");
    expect(unreadable).toHaveLength(5);

    const kept = await snapshot(elsewhere);
    for (const { id } of unreadable) await store.delete(id);
    expect((await store.list()).unreadable).toEqual([]);
    expect(await snapshot(elsewhere)).toEqual(kept);
  });

  it("cannot be the dawgs folder itself", async () => {
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, store.dir);
    const words = "The dawgs folder in Dawg Code's data folder is a link, is not a folder";
    await expect(store.list()).rejects.toThrow(words);
    await expect(store.create(REX)).rejects.toThrow(words);
    expect(await readdir(elsewhere)).toEqual([]);
  });
});

describe("several processes", () => {
  const run = (...args: string[]) => {
    const child = spawn(process.execPath, [CHURN, root, ...args], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    return child;
  };
  const ended = (child: ChildProcess) =>
    new Promise<number | null>((resolve) => child.once("exit", resolve));

  it("make dawgs at once: each whole, each with a handle of its own", async () => {
    const codes = await Promise.all(
      Array.from({ length: 4 }, () => ended(run("make", "5"))).concat(
        Promise.all(Array.from({ length: 3 }, () => store.create(REX))).then(() => 0),
      ),
    );
    expect(codes).toEqual([0, 0, 0, 0, 0]);
    const { dawgs, unreadable } = await store.list();
    expect(unreadable).toEqual([]);
    expect(dawgs).toHaveLength(23);
    expect(new Set(dawgs.map(({ record }) => record.handle)).size).toBe(23);
    expect(new Set(dawgs.map(({ record }) => record.createdAt)).size).toBe(23);
  });

  it("killed at any moment leave no half of a dawg, and the next write clears up", async () => {
    for (let kill = 0; kill < 6; kill += 1) {
      const child = run("forever");
      const exit = ended(child);
      // After its first round, at a moment that differs each time.
      await new Promise((resolve) => child.stdout?.once("data", resolve));
      for (let looks = 0; looks < kill * 3; looks += 1) {
        expect((await store.list()).unreadable).toEqual([]);
      }
      child.kill("SIGKILL");
      await exit;
      expect((await store.list()).unreadable).toEqual([]);
    }
    const { record } = await store.create(REX);
    const { dawgs, unreadable } = await store.list();
    expect(unreadable).toEqual([]);
    for (const dawg of dawgs) {
      if (dawg.record.id === record.id) continue;
      await store.setInstructions(dawg.record.id, "z");
      expect((await readdir(path.join(store.dir, dawg.record.id))).sort()).toEqual([
        "INSTRUCTIONS.md",
        "dawg.json",
      ]);
      await store.delete(dawg.record.id);
    }
    const left = (await readdir(store.dir)).filter((name) => !name.startsWith("dawgs.lock."));
    expect(left).toEqual([record.id]);
  }, 60_000);

  it("leave folders half made or half deleted, which the next write removes", async () => {
    const { record } = await store.create(REX);
    const kept = path.join(root, "kept");
    await mkdir(kept);
    await writeFile(path.join(kept, "file"), "mine");
    await cp(path.join(store.dir, record.id), path.join(store.dir, ".new-0123456789ab"), {
      recursive: true,
    });
    await mkdir(path.join(store.dir, ".gone-0123456789ab"));
    await symlink(kept, path.join(store.dir, ".gone-0123456789ab", "link"));
    await symlink(kept, path.join(store.dir, ".gone-ba9876543210"));
    expect(await names()).toEqual(["Rex"]);
    await store.update(record.id, { role: "Reviewer" });
    expect(await readdir(store.dir)).toEqual([record.id]);
    expect(await readdir(kept)).toEqual(["file"]);
  });

  it("read nothing half written while others make, change and delete (review)", async () => {
    // Two that make, change and delete dawgs as fast as they can, and reads all the while.
    const workers = [run("forever"), run("forever")];
    let rounds = 0;
    for (const worker of workers) {
      worker.stdout?.on("data", (chunk: Buffer) => {
        rounds += chunk.toString().split("\n").length - 1;
      });
    }
    let reads = 0;
    while (rounds < 60) {
      const { unreadable } = await store.list();
      expect(unreadable).toEqual([]);
      reads += 1;
    }
    for (const worker of workers) worker.kill("SIGKILL");
    expect(reads).toBeGreaterThan(60);
  }, 120_000);

  it("say so when the wait for another's write runs out (review)", async () => {
    const { record } = await store.create(REX);
    const before = await snapshot(store.dir);
    // A lock another live process holds: the one that started this test.
    await writeFile(
      path.join(store.dir, "dawgs.lock"),
      JSON.stringify({
        pid: process.ppid,
        hostname: (await import("node:os")).hostname(),
        since: new Date().toISOString(),
        token: "another",
      }),
    );
    const impatient = new DawgStore({ dataRoot: root, lockWaitMs: 50 });
    await expect(impatient.create({ ...REX, name: "Max" })).rejects.toThrow(
      "Another Dawg Code is changing the dawgs. Try again.",
    );
    await expect(impatient.update(record.id, { role: "Cook" })).rejects.toThrow(
      "Another Dawg Code is changing the dawgs.",
    );
    expect((await snapshot(store.dir)).filter((line) => !line.startsWith("dawgs.lock"))).toEqual(
      before,
    );
  });

  it("read nothing half written, and change nothing by reading", async () => {
    // Not even the folders: the first look at a data root that is not there leaves none.
    const nowhere = new DawgStore({ dataRoot: path.join(root, "not", "there") });
    expect(await nowhere.list()).toEqual({ dawgs: [], unreadable: [] });
    expect(await nowhere.stamps()).toEqual(new Map());
    await expect(nowhere.find("rex")).rejects.toThrow();
    await expect(nowhere.update("d-00000000", { name: "x" })).rejects.toThrow();
    await expect(nowhere.delete("d-00000000")).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);

    const { record } = await store.create(REX);
    const before = await snapshot(root);
    await store.list();
    await store.get(record.id);
    await store.find("rex");
    await store.instructions(record.id);
    await store.stamps();
    expect(await snapshot(root)).toEqual(before);
  });

  it("wait for each other, and say so when the wait is too long", async () => {
    await store.create(REX);
    const lock = path.join(store.dir, "dawgs.lock");
    await writeFile(
      lock,
      JSON.stringify({
        pid: process.ppid,
        hostname: (await import("node:os")).hostname(),
        since: new Date().toISOString(),
        token: "another",
      }),
    );
    const waiting = store.create(REX);
    await rm(lock);
    expect((await waiting).record.handle).toBe("rex-2");
    await mkdir(lock);
    await expect(store.create(REX)).rejects.toThrow(
      "The dawgs cannot be changed: dawgs/dawgs.lock",
    );
  });
});

describe("changing two files at once (review)", () => {
  it("writes both before either takes the other's place", async () => {
    const folder = path.join(root, "pair");
    await mkdir(folder);
    await writeFile(path.join(folder, "a"), "old a");
    // The second cannot be written: its folder is not there.
    await expect(
      replaceFiles([
        [path.join(folder, "a"), "new a"],
        [path.join(folder, "missing", "b"), "new b"],
      ]),
    ).rejects.toThrow();
    expect(await readFile(path.join(folder, "a"), "utf8")).toBe("old a");
    expect(await readdir(folder)).toEqual(["a"]);
  });

  it("refuses instructions with a folder in their place, and leaves the record as it was", async () => {
    const { record } = await store.create({ ...REX, instructions: "Build." });
    const file = path.join(store.dir, record.id, "INSTRUCTIONS.md");
    await rm(file);
    await mkdir(file);
    const before = await readFile(recordFile(record.id), "utf8");
    await expect(
      store.update(record.id, { name: "Max", instructions: "Build well." }),
    ).rejects.toThrow(
      "The instructions cannot be used: its INSTRUCTIONS.md is not a regular file.",
    );
    expect(await readFile(recordFile(record.id), "utf8")).toBe(before);
    expect((await readdir(path.join(store.dir, record.id))).sort()).toEqual([
      "INSTRUCTIONS.md",
      "dawg.json",
    ]);
  });
});

describe("deleting", () => {
  it("removes the whole folder, whatever is in it", async () => {
    const { record } = await store.create(REX);
    await store.create({ ...REX, name: "Max" });
    const home = path.join(store.dir, record.id, "home", "deep");
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, "file"), "x");
    await chmod(path.join(home, "file"), 0o400);
    await store.delete(record.id);
    expect(await names()).toEqual(["Max"]);
    expect(await readdir(store.dir)).toHaveLength(1);
    await expect(store.delete(record.id)).rejects.toThrow("There is no dawg with the id");
  });
});
