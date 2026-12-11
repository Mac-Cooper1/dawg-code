/**
 * Round 8: the file tools through a session's file access (an editor's buffers), and without one
 * (the disk, as before). The access here is a map of paths to the text an editor would hold.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointStore } from "../../checkpoints/store.ts";
import { type FileAccess, FileAccessError } from "../../contracts/client-access.ts";
import type { ToolContext, ToolOutput } from "../../contracts/index.ts";
import { createStateBag, createTestToolContext } from "../../testing/context.ts";
import { editTool } from "../edit/edit.ts";
import { notebookEditTool } from "../notebook/notebook-edit.ts";
import { readTool } from "../read/read.ts";
import { writeTool } from "../write/write.ts";
import { readWholeFile, writeWholeFile } from "./access.ts";

let dir: string;
let cleanup: () => Promise<void>;
let base: ToolContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "dawg-client-files-"));
  const test = await createTestToolContext({ cwd: dir });
  base = { ...test.ctx, workingDirectories: [dir], state: createStateBag() };
  cleanup = test.cleanup;
});
afterEach(async () => {
  await cleanup();
  await rm(dir, { recursive: true, force: true });
});

const text = (out: ToolOutput) =>
  out.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");

/** An editor's buffers: what it holds for each path; others it leaves to the disk. */
function buffers(held: Record<string, string>) {
  const reads: string[] = [];
  const writes: { path: string; text: string }[] = [];
  const access: FileAccess = {
    async readText(file) {
      reads.push(file);
      return held[file] ?? null;
    },
    async writeText(file, content) {
      if (file.endsWith(".ipynb")) return false;
      writes.push({ path: file, text: content });
      held[file] = content;
      return true;
    },
  };
  return { access, reads, writes, held };
}

describe("without a file access", () => {
  it("reads and writes the disk, as before", async () => {
    const file = path.join(dir, "a.txt");
    await writeFile(file, "on disk\n");
    expect((await readWholeFile(base, file)).toString("utf8")).toBe("on disk\n");
    await writeWholeFile(base, file, Buffer.from("written\n"));
    expect(await readFile(file, "utf8")).toBe("written\n");
    const out = await readTool.execute({ file_path: "a.txt" }, base);
    expect(text(out)).toContain("written");
    const edited = await editTool.execute(
      { file_path: "a.txt", old_string: "written", new_string: "edited" },
      base,
    );
    expect(edited.isError).toBeFalsy();
    expect(await readFile(file, "utf8")).toBe("edited\n");
  });
});

describe("through a file access", () => {
  it("reads the editor's unsaved text, not the disk", async () => {
    const file = path.join(dir, "a.txt");
    await writeFile(file, "saved\n");
    const editor = buffers({ [file]: "unsaved one\nunsaved two\n" });
    const ctx = { ...base, files: editor.access };
    const out = await readTool.execute({ file_path: "a.txt", offset: 2 }, ctx);
    expect(text(out)).toContain("unsaved two");
    expect(text(out)).not.toContain("saved\n");
    expect(editor.reads).toEqual([file]);
  });

  it("edits the editor's text and writes it back there, leaving the disk alone", async () => {
    const file = path.join(dir, "a.txt");
    await writeFile(file, "saved\n");
    const editor = buffers({ [file]: "let x = 1;\n" });
    const ctx = { ...base, files: editor.access };
    await readTool.execute({ file_path: file }, ctx);
    const out = await editTool.execute(
      { file_path: file, old_string: "x = 1", new_string: "x = 2" },
      ctx,
    );
    expect(out.isError).toBeFalsy();
    expect(editor.writes).toEqual([{ path: file, text: "let x = 2;\n" }]);
    expect(await readFile(file, "utf8")).toBe("saved\n");
    // A second edit needs no new read: what was written is what the editor holds.
    const again = await editTool.execute(
      { file_path: file, old_string: "x = 2", new_string: "x = 3" },
      ctx,
    );
    expect(again.isError).toBeFalsy();
    expect(editor.held[file]).toBe("let x = 3;\n");
  });

  it("sees a change made in the editor since the last read as a change", async () => {
    const file = path.join(dir, "a.txt");
    await writeFile(file, "one\n");
    const editor = buffers({ [file]: "one\n" });
    const ctx = { ...base, files: editor.access };
    await readTool.execute({ file_path: file }, ctx);
    editor.held[file] = "one, typed in the editor\n";
    const out = await editTool.execute(
      { file_path: file, old_string: "one", new_string: "two" },
      ctx,
    );
    expect(out.isError).toBe(true);
    expect(text(out)).toContain("has changed");
  });

  it("creates a new file through the editor, and keeps a byte order mark the editor holds", async () => {
    const editor = buffers({});
    const ctx = { ...base, files: editor.access };
    const created = await writeTool.execute({ file_path: "new.txt", content: "fresh\n" }, ctx);
    expect(created.isError).toBeFalsy();
    expect(editor.writes).toEqual([{ path: path.join(dir, "new.txt"), text: "fresh\n" }]);

    const bom = path.join(dir, "bom.txt");
    await writeFile(bom, "﻿old\n");
    editor.held[bom] = "﻿old\n";
    await readTool.execute({ file_path: bom }, ctx);
    await editTool.execute({ file_path: bom, old_string: "old", new_string: "new" }, ctx);
    expect(editor.held[bom]).toBe("﻿new\n");
  });

  it("leaves a file the access does not serve to the disk", async () => {
    const file = path.join(dir, "b.txt");
    await writeFile(file, "disk\n");
    const editor = buffers({});
    const ctx = {
      ...base,
      files: { ...editor.access, writeText: async () => false } satisfies FileAccess,
    };
    await readTool.execute({ file_path: file }, ctx);
    const out = await editTool.execute(
      { file_path: file, old_string: "disk", new_string: "still disk" },
      ctx,
    );
    expect(out.isError).toBeFalsy();
    expect(await readFile(file, "utf8")).toBe("still disk\n");
  });

  it("never asks it for an image, and keeps a notebook it declines on the disk", async () => {
    const png = path.join(dir, "dot.png");
    // A 1x1 PNG.
    await writeFile(
      png,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const editor = buffers({});
    const ctx = { ...base, files: editor.access, vision: true };
    const image = await readTool.execute({ file_path: png }, ctx);
    expect(image.content.some((p) => p.type === "image")).toBe(true);
    expect(editor.reads).toEqual([]);

    const notebook = path.join(dir, "n.ipynb");
    const cells = [{ id: "c1", cell_type: "markdown", metadata: {}, source: ["# Title"] }];
    await writeFile(
      notebook,
      `${JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1)}\n`,
    );
    await readTool.execute({ file_path: notebook }, ctx);
    const out = await notebookEditTool.execute(
      { notebook_path: notebook, cell_id: "c1", new_source: "# New title" },
      ctx,
    );
    expect(out.isError).toBeFalsy();
    expect(await readFile(notebook, "utf8")).toContain("# New title");
    expect(editor.writes).toEqual([]);
  });

  it("turns the access's failure into the call's error, in its own words", async () => {
    const file = path.join(dir, "a.txt");
    await writeFile(file, "x\n");
    const ctx = {
      ...base,
      files: {
        readText: async () => {
          throw new FileAccessError("The editor could not read a.txt: it went away.");
        },
        writeText: async () => true,
      } satisfies FileAccess,
    };
    const out = await readTool.execute({ file_path: file }, ctx);
    expect(out.isError).toBe(true);
    expect(text(out)).toBe("The editor could not read a.txt: it went away.");
  });
});

describe("checkpoints through a file access", () => {
  it("save what the editor holds before a change, and put it back through the editor", async () => {
    const project = path.join(dir, "project");
    await mkdir(project);
    const file = path.join(project, "a.txt");
    await writeFile(file, "saved on disk\n");
    const editor = buffers({ [file]: "unsaved before\n" });
    const store = await CheckpointStore.open({
      dir: path.join(dir, "history"),
      sessionId: "s1",
    });
    store.setFileAccess(editor.access);
    await store.open("turn-1");
    await store.beforeChange("turn-1", [file]);
    editor.held[file] = "changed by the model\n";
    await store.afterChange([file]);

    const plan = await store.plan("turn-1");
    expect(plan).toMatchObject([{ path: file, action: "write", changedOutside: false }]);
    const done = await store.restore("turn-1", { overwrite: false });
    expect(done).toMatchObject({ outcome: "done", restored: [file] });
    expect(editor.held[file]).toBe("unsaved before\n");
    expect(await readFile(file, "utf8")).toBe("saved on disk\n");
  });

  it("fall back to the disk when the access fails, as without one", async () => {
    const file = path.join(dir, "a.txt");
    await writeFile(file, "disk\n");
    const store = await CheckpointStore.open({ dir: path.join(dir, "history"), sessionId: "s1" });
    store.setFileAccess({
      readText: async () => {
        throw new FileAccessError("gone");
      },
      writeText: async () => false,
    });
    await store.open("turn-1");
    await store.beforeChange("turn-1", [file]);
    await writeFile(file, "changed\n");
    await store.afterChange([file]);
    await store.restore("turn-1", { overwrite: false });
    expect(await readFile(file, "utf8")).toBe("disk\n");
  });
});

describe("checkpoints through a file access (round 8 review)", () => {
  it("keep the disk's exact bytes unless the editor holds other text, and restore them exactly", async () => {
    const latin = path.join(dir, "menu.txt");
    const clean = path.join(dir, "clean.txt");
    const original = Buffer.from("caf\xe9 = coffee\n", "latin1");
    await writeFile(latin, original);
    await writeFile(clean, "same in both\r\n");
    // An editor that decodes everything as UTF-8 (losing the Latin-1 byte) and holds the clean
    // file as it is on the disk.
    const writes: string[] = [];
    const access: FileAccess = {
      readText: async (file) => (await readFile(file)).toString("utf8"),
      writeText: async (file) => {
        writes.push(file);
        return true;
      },
    };
    const store = await CheckpointStore.open({ dir: path.join(dir, "history"), sessionId: "s1" });
    store.setFileAccess(access);
    await store.open("turn-1");
    await store.beforeChange("turn-1", [latin, clean]);
    await writeFile(latin, "tea\n");
    await writeFile(clean, "changed\n");
    await store.afterChange([latin, clean]);
    // With the editor: its text is the disk's, so the bytes go back to the disk.
    expect(await store.restore("turn-1", { overwrite: true })).toMatchObject({
      restored: [latin, clean],
    });
    expect(writes).toEqual([]);
    expect(await readFile(latin)).toEqual(original);
    expect(await readFile(clean, "utf8")).toBe("same in both\r\n");

    // Later, without the editor (the app, dawg --resume): the same exact bytes.
    await writeFile(latin, "tea\n");
    const later = await CheckpointStore.open({ dir: path.join(dir, "history"), sessionId: "s1" });
    await later.restore("turn-1", { overwrite: true });
    expect(await readFile(latin)).toEqual(original);
  });

  it("stop waiting on an editor that does not answer when the turn is interrupted", async () => {
    const file = path.join(dir, "a.txt");
    await writeFile(file, "disk\n");
    // The restore has no turn to interrupt it: it waits the (shortened) limit once.
    const store = await CheckpointStore.open({
      dir: path.join(dir, "history"),
      sessionId: "s1",
      accessReadMs: 300,
    });
    store.setFileAccess({
      readText: () => new Promise<string | null>(() => {}),
      writeText: async () => false,
    });
    await store.open("turn-1");
    const stop = new AbortController();
    const started = Date.now();
    const saving = store.beforeChange("turn-1", [file], null, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await saving;
    await store.afterChange([file], { signal: stop.signal });
    expect(Date.now() - started).toBeLessThan(1_000);
    await writeFile(file, "changed\n");
    const done = await store.restore("turn-1", { overwrite: true });
    expect(done.restored).toEqual([file]);
    expect(await readFile(file, "utf8")).toBe("disk\n");
  });
});

describe("checkpoints through a file access (round 8 re-check)", () => {
  it("keep a file's CRLF line ends and byte order mark when the editor shows it without them", async () => {
    const crlf = path.join(dir, "win.txt");
    const bom = path.join(dir, "bom.txt");
    const crlfBytes = Buffer.from("one\r\ntwo\r\n");
    const bomBytes = Buffer.from("\uFEFFfirst\nsecond\n");
    await writeFile(crlf, crlfBytes);
    await writeFile(bom, bomBytes);
    // An editor that holds LF line ends and drops the byte order mark, and has nothing unsaved.
    const writes: string[] = [];
    const access: FileAccess = {
      readText: async (file) =>
        (await readFile(file, "utf8")).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"),
      writeText: async (file) => {
        writes.push(file);
        return true;
      },
    };
    const history = path.join(dir, "history");
    const store = await CheckpointStore.open({ dir: history, sessionId: "s1" });
    store.setFileAccess(access);
    await store.open("turn-1");
    await store.beforeChange("turn-1", [crlf, bom]);
    // The edits, saved by the editor in each file's own form.
    await writeFile(crlf, "one\r\nTWO\r\n");
    await writeFile(bom, "\uFEFFfirst\nSECOND\n");
    await store.afterChange([crlf, bom]);
    await store.idle();

    // Later, without the editor: nothing counts as changed outside, and the bytes come back.
    const later = await CheckpointStore.open({ dir: history, sessionId: "s1" });
    expect((await later.plan("turn-1")).map((s) => s.changedOutside)).toEqual([false, false]);
    expect(await later.restore("turn-1", { overwrite: false })).toMatchObject({
      outcome: "done",
      restored: [crlf, bom],
    });
    expect(await readFile(crlf)).toEqual(crlfBytes);
    expect(await readFile(bom)).toEqual(bomBytes);

    // With the editor: the same, and its buffers (nothing unsaved) are not written.
    await writeFile(crlf, "one\r\nTWO\r\n");
    await writeFile(bom, "\uFEFFfirst\nSECOND\n");
    const withEditor = await CheckpointStore.open({ dir: history, sessionId: "s1" });
    withEditor.setFileAccess(access);
    expect(await withEditor.restore("turn-1", { overwrite: true })).toMatchObject({
      restored: [crlf, bom],
    });
    expect(await readFile(crlf)).toEqual(crlfBytes);
    expect(await readFile(bom)).toEqual(bomBytes);
    expect(writes).toEqual([]);
  });

  it("wait for an editor that is slow to answer, keep its unsaved text and put it back", async () => {
    const file = path.join(dir, "notes.txt");
    await writeFile(file, "saved\n");
    const editor = buffers({ [file]: "saved\nthe person's unsaved line\n" });
    // Longer than the 3 s the checkpoints used to wait, far shorter than the tools' limit.
    let delay = 3_500;
    const slow: FileAccess = {
      readText: async (f) => {
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = 0;
        return editor.access.readText(f);
      },
      writeText: (f, t) => editor.access.writeText(f, t),
    };
    const history = path.join(dir, "history");
    const store = await CheckpointStore.open({ dir: history, sessionId: "s1" });
    store.setFileAccess(slow);
    await store.open("turn-1");
    await store.beforeChange("turn-1", [file]);
    editor.held[file] = "saved\nthe person's unsaved line\nthe model's edit\n";
    await store.afterChange([file]);
    await store.idle();

    // From the history on disk, as a later rewind reads it.
    const later = await CheckpointStore.open({ dir: history, sessionId: "s1" });
    later.setFileAccess(slow);
    expect(await later.restore("turn-1", { overwrite: false })).toMatchObject({
      outcome: "done",
      restored: [file],
    });
    expect(editor.held[file]).toBe("saved\nthe person's unsaved line\n");
    expect(await readFile(file, "utf8")).toBe("saved\n");
  });

  it("leave alone the buffer of an editor whose text could not be read before, and say so", async () => {
    const file = path.join(dir, "notes.txt");
    await writeFile(file, "saved\n");
    const editor = buffers({ [file]: "saved\nthe person's unsaved line\n" });
    let answering = false;
    const store = await CheckpointStore.open({
      dir: path.join(dir, "history"),
      sessionId: "s1",
      accessReadMs: 200,
    });
    store.setFileAccess({
      readText: (f) => (answering ? editor.access.readText(f) : new Promise(() => {})),
      writeText: (f, t) => editor.access.writeText(f, t),
    });
    await store.open("turn-1");
    await store.beforeChange("turn-1", [file]);
    // It answers again by the time the model's edit lands in its buffer.
    await new Promise((resolve) => setTimeout(resolve, 250));
    answering = true;
    editor.held[file] = "saved\nthe person's unsaved line\nthe model's edit\n";
    await store.afterChange([file]);

    const done = await store.restore("turn-1", { overwrite: false });
    expect(done).toMatchObject({ outcome: "done", restored: [] });
    expect(done.skipped).toEqual([
      { path: file, reason: expect.stringContaining("its buffer was left as it is") },
    ]);
    expect(editor.writes).toEqual([]);
    expect(editor.held[file]).toBe("saved\nthe person's unsaved line\nthe model's edit\n");
    expect(await readFile(file, "utf8")).toBe("saved\n");
  });

  it("wait once, not for every file, on an editor that stopped answering", async () => {
    const files = ["a.txt", "b.txt", "c.txt"].map((name) => path.join(dir, name));
    for (const file of files) await writeFile(file, "before\n");
    const store = await CheckpointStore.open({
      dir: path.join(dir, "history"),
      sessionId: "s1",
      accessReadMs: 1_000,
    });
    await store.open("turn-1");
    for (const file of files) await store.beforeChange("turn-1", [file]);
    for (const file of files) await writeFile(file, "after\n");
    await store.afterChange(files);
    let asked = 0;
    store.setFileAccess({
      readText: () => {
        asked++;
        return new Promise(() => {});
      },
      writeText: async () => false,
    });
    expect(await store.plan("turn-1")).toHaveLength(3);
    expect(asked).toBe(1);
  });
});
