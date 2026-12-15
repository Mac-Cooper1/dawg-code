/**
 * Phase 6, milestone 2: a dawg's memory on disk, which a command, another chat or another process
 * may have changed into anything: read bounded and without following a link, and the log that a
 * shortened chat's summary goes to.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isHome, isItself, madeFolder } from "./folders.ts";
import { digestOf, logSummary, readIndex } from "./memory.ts";

let root: string;
let memory: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dawg-memory-"));
  memory = path.join(root, "dawgs", "d-00000001", "memory");
  await mkdir(path.dirname(memory), { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

const indexFile = () => path.join(memory, "MEMORY.md");
const NONE = digestOf("");

describe("reading the index", () => {
  it("takes its first 200 lines, and tells every state of it from another", async () => {
    await mkdir(memory);
    expect(await readIndex(memory)).toMatchObject({ index: { exists: false }, digest: NONE });
    await writeFile(indexFile(), "");
    expect((await readIndex(memory)).digest).toBe(NONE);
    const lines = Array.from({ length: 230 }, (_, i) => `- fact ${i + 1}`).join("\n");
    await writeFile(indexFile(), lines);
    const { index, digest } = await readIndex(memory);
    expect(index).toMatchObject({ loadedLines: 200, totalLines: 230, truncated: true });
    // A change past what is loaded is a change too.
    await writeFile(indexFile(), `${lines}\n- one more`);
    expect((await readIndex(memory)).digest).not.toBe(digest);
  });

  it("follows no link, and stops at a limit", async () => {
    await mkdir(memory);
    const secret = path.join(root, "secret.md");
    await writeFile(secret, "- a secret\n");
    await symlink(secret, indexFile());
    const linked = await readIndex(memory);
    expect(linked).toMatchObject({ index: { text: "" }, unreadable: true });
    expect(linked.digest).not.toBe(NONE);
    await rm(indexFile());
    await mkdir(indexFile());
    expect(await readIndex(memory)).toMatchObject({ unreadable: true, digest: linked.digest });
    await rm(indexFile(), { recursive: true });
    await writeFile(indexFile(), Buffer.alloc(3 * 1024 * 1024, "a line of text\n"));
    const { index } = await readIndex(memory);
    expect(index.loadedLines).toBe(200);
    expect(index.totalLines).toBeLessThan(80_000);
  });

  it("loses nothing to a stray byte or to UTF-16, and tells what is no text from what is not there", async () => {
    await mkdir(memory);
    const lines = Array.from({ length: 300 }, (_, i) => `- fact ${i}`).join("\n");
    await writeFile(
      indexFile(),
      Buffer.concat([Buffer.from(`${lines}\n`), Buffer.from([0, 10, 0xff])]),
    );
    const stray = await readIndex(memory);
    expect(stray).toMatchObject({
      unreadable: false,
      index: { loadedLines: 200, truncated: true },
    });
    expect(stray.index.text.startsWith("- fact 0\n- fact 1\n")).toBe(true);
    for (const encoding of ["utf16le", "utf16be", "bom"]) {
      const le = Buffer.from("- Ada likes tea\n- She is in Leeds\n", "utf16le");
      const bytes =
        encoding === "utf16le" ? le : encoding === "utf16be" ? Buffer.from(le).swap16() : le;
      await writeFile(
        indexFile(),
        encoding === "bom" ? Buffer.concat([Buffer.from([0xff, 0xfe]), le]) : bytes,
      );
      expect((await readIndex(memory)).index.text, encoding).toBe(
        "- Ada likes tea\n- She is in Leeds",
      );
    }
    // A picture saved over it is not text; a missing file is.
    await writeFile(
      indexFile(),
      Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) % 256)),
    );
    expect(await readIndex(memory)).toMatchObject({ unreadable: true, index: { text: "" } });
    await rm(indexFile());
    expect(await readIndex(memory)).toMatchObject({ unreadable: false, digest: NONE });
  });
});

describe("the log", () => {
  const time = new Date(2026, 11, 14, 9, 5).getTime();

  it("has a file a day, with one entry for each chat that was shortened", async () => {
    await logSummary(root, memory, { title: "Batteries", summary: " ## Goal\nFind one.\n", time });
    await logSummary(root, memory, { title: null, summary: "More.", time: time + 60_000 });
    await logSummary(root, memory, { title: "a\nb", summary: "x", time: time + 86_400_000 });
    const log = path.join(memory, "log");
    expect((await readdir(log)).sort()).toEqual(["2026-12-14.md", "2026-12-15.md"]);
    expect(await readFile(path.join(log, "2026-12-14.md"), "utf8")).toBe(
      "# 09:05 Batteries\n\n## Goal\nFind one.\n\n# 09:06 Untitled chat\n\nMore.\n\n",
    );
    expect(await readFile(path.join(log, "2026-12-15.md"), "utf8")).toMatch(/^# 09:05 a b\n/);
    expect((await stat(path.join(log, "2026-12-14.md"))).mode & 0o777).toBe(0o600);
    expect((await stat(log)).mode & 0o777).toBe(0o700);
  });

  it("loses no entry of chats that end at once", async () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({
      title: `Chat ${i}`,
      summary: "x",
      time,
    }));
    await Promise.all(entries.map((entry) => logSummary(root, memory, entry)));
    const text = await readFile(path.join(memory, "log", "2026-12-14.md"), "utf8");
    for (const { title } of entries) expect(text).toContain(`# 09:05 ${title}\n\nx\n\n`);
  });

  it("writes through no link, whatever it stands for", async () => {
    const entry = { title: "x", summary: "x", time };
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, memory);
    await expect(logSummary(root, memory, entry)).rejects.toThrow();
    await rm(memory);
    await mkdir(path.join(memory, "log"), { recursive: true });
    await symlink(path.join(elsewhere, "x.md"), path.join(memory, "log", "2026-12-14.md"));
    await expect(logSummary(root, memory, entry)).rejects.toThrow();
    expect(await readdir(elsewhere)).toEqual([]);
  });
});

describe("a dawg's folders", () => {
  it("are told from a link at any step below the data root", async () => {
    const dawg = path.dirname(memory);
    expect(await madeFolder(root, memory)).toBe(true);
    expect(await madeFolder(root, memory)).toBe(true);
    const aside = path.join(root, "aside");
    await mkdir(path.join(aside, "memory"), { recursive: true });
    await rm(dawg, { recursive: true });
    await symlink(aside, dawg);
    expect(isItself(root, memory)).toBe(false);
    expect(await madeFolder(root, memory)).toBe(false);
    // A link above the data root is the person's own.
    const linked = path.join(root, "linked");
    await symlink(root, linked);
    await rm(dawg);
    await mkdir(memory, { recursive: true });
    expect(isItself(linked, path.join(linked, "dawgs", "d-00000001", "memory"))).toBe(true);
  });

  it("are not made for a dawg that is gone, nor over a file", async () => {
    await rm(path.dirname(memory), { recursive: true });
    await expect(madeFolder(root, memory)).rejects.toThrow("ENOENT");
    await mkdir(path.dirname(memory));
    await writeFile(memory, "x");
    expect(await madeFolder(root, memory)).toBe(false);
  });

  it("know a home from a folder that is none", () => {
    const at = (...rest: string[]) => isHome(root, path.join(root, "dawgs", ...rest));
    expect(at("d-00000001", "home")).toBe(true);
    expect(at("d-00000001", "home", "repo")).toBe(false);
    expect(at("d-00000001")).toBe(false);
    expect(at("notes", "home")).toBe(false);
    expect(isHome(root, "/Users/ada/code")).toBe(false);
  });
});
