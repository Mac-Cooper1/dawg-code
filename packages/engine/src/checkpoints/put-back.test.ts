/**
 * Review fix (round 8): the helper process that makes a restore's changes, pinned in each folder
 * it enters. A folder swapped for a link before it enters is refused; one swapped after it entered
 * no longer matters, since it works by bare names in the folder it is in. A saved copy is written
 * only when it has the hash it is named by. A helper killed part way leaves no temporary file,
 * and the restore says truly how many files it put back.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type DiskStep,
  PutBackFailed,
  type PutBackOptions,
  putBackAll,
  TEMP_NAME,
} from "./put-back.ts";
import { CheckpointStore } from "./store.ts";

let root: string;
let project: string;
let outside: string;
let blobs: string;

beforeEach(async () => {
  // Real paths throughout: the helper is given them, as a restore resolves them.
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-put-back-")));
  project = path.join(root, "project");
  outside = path.join(root, "outside");
  blobs = path.join(root, "blobs");
  await mkdir(path.join(project, "sub"), { recursive: true });
  await mkdir(outside);
  await mkdir(blobs);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const sub = () => path.join(project, "sub");
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** A saved copy, named by its hash as the store names them. */
async function saved(content: string): Promise<{ source: string; hash: string }> {
  const hash = hashOf(content);
  const source = path.join(blobs, hash);
  await writeFile(source, content);
  return { source, hash };
}

function write(
  base: string,
  name: string,
  copy: { source: string; hash: string },
  make: string[] = [],
): DiskStep {
  return { base, make, name, action: "write", ...copy, mode: 0o640 };
}

/** A named pipe nobody writes to unless a test does: the helper waits on it (`hold`). */
function pipe(name: string): string {
  const fifo = path.join(root, name);
  execFileSync("mkfifo", [fifo]);
  return fifo;
}

/** Every temporary file of dawg's under `dir`, at any depth. */
async function temps(dir: string): Promise<string[]> {
  const all = await readdir(dir, { recursive: true });
  return all.filter((name) => TEMP_NAME.test(path.basename(name)));
}

describe("the helper that puts files back", () => {
  it("writes and deletes by name in each folder, with the mode exactly, leaving no temporary file", async () => {
    await writeFile(path.join(sub(), "b.txt"), "new b\n");
    await writeFile(path.join(sub(), "c.txt"), "new c\n");
    const results = await putBackAll([
      write(sub(), "b.txt", await saved("old b\n")),
      { base: sub(), make: [], name: "c.txt", action: "delete" },
      { base: sub(), make: [], name: "gone.txt", action: "delete" },
    ]);
    expect(results).toEqual([{ done: true }, { done: true }, { done: true }]);
    expect(await readFile(path.join(sub(), "b.txt"), "utf8")).toBe("old b\n");
    expect((await stat(path.join(sub(), "b.txt"))).mode & 0o777).toBe(0o640);
    expect(await readdir(sub())).toEqual(["b.txt"]);
  });

  it("refuses a folder swapped for a link before it enters, writing and deleting nothing there", async () => {
    await writeFile(path.join(outside, "b.txt"), "outside b\n");
    await writeFile(path.join(outside, "c.txt"), "outside c\n");
    const copy = await saved("old b\n");
    await rename(sub(), path.join(project, "sub.moved"));
    await symlink(outside, sub());
    const results = await putBackAll([
      write(sub(), "b.txt", copy),
      { base: sub(), make: [], name: "c.txt", action: "delete" },
    ]);
    expect(results).toEqual([
      { skipped: expect.stringContaining("symbolic link took the place of its folder") },
      { skipped: expect.stringContaining("symbolic link took the place of its folder") },
    ]);
    expect((await readdir(outside)).sort()).toEqual(["b.txt", "c.txt"]);
    expect(await readFile(path.join(outside, "b.txt"), "utf8")).toBe("outside b\n");
  });

  it("keeps every write in the folder it entered when the folder is swapped afterwards", async () => {
    await writeFile(path.join(sub(), "b.txt"), "new b\n");
    await writeFile(path.join(outside, "b.txt"), "outside b\n");
    // The helper waits on the pipe once it is in the folder.
    const hold = pipe("entered.fifo");
    const running = putBackAll([write(sub(), "b.txt", await saved("old b\n"))], {
      hold: { point: "entered", step: 0, path: hold },
    });
    const writer = await open(hold, "w"); // opens once the helper reads it: it is in the folder
    await rename(sub(), path.join(project, "sub.moved"));
    await symlink(outside, sub());
    await writer.close();
    expect(await running).toEqual([{ done: true }]);
    expect(await readFile(path.join(project, "sub.moved", "b.txt"), "utf8")).toBe("old b\n");
    expect(await readdir(outside)).toEqual(["b.txt"]);
    expect(await readFile(path.join(outside, "b.txt"), "utf8")).toBe("outside b\n");
  });

  it("makes a missing chain of folders one at a time, and refuses one that is a link", async () => {
    const copy = await saved("made\n");
    await symlink(outside, path.join(project, "evil"));
    const results = await putBackAll([
      write(project, "a.txt", copy, ["x", "y"]),
      write(project, "a.txt", copy, ["evil", "z"]),
    ]);
    expect(results[0]).toEqual({ done: true });
    expect(results[1]).toEqual({
      skipped: expect.stringContaining("symbolic link took the place of its folder"),
    });
    expect(await readFile(path.join(project, "x", "y", "a.txt"), "utf8")).toBe("made\n");
    expect(await readdir(outside)).toEqual([]);
  });

  it("refuses a link or a file at a name in the way, and anything but a plain file to delete", async () => {
    await symlink(path.join(outside, "target.txt"), path.join(sub(), "b.txt"));
    await mkdir(path.join(sub(), "d"));
    const results = await putBackAll([
      write(sub(), "b.txt", await saved("old b\n")),
      { base: sub(), make: [], name: "d", action: "delete" },
    ]);
    expect(results).toEqual([
      { skipped: expect.stringContaining("got in its way") },
      { skipped: "it is not a regular file now" },
    ]);
    expect(await readdir(outside)).toEqual([]);
  });

  it("writes a saved copy only when it has its hash: a link, another file or a hard link is skipped", async () => {
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) {
      await writeFile(path.join(sub(), name), `new ${name}\n`);
    }
    await writeFile(path.join(outside, "secret.txt"), "not the saved copy\n");
    const a = await saved("old a\n");
    const b = await saved("old b\n");
    const c = await saved("old c\n");
    const d = await saved("old d\n");
    // b's copy: a link to another file; c's: another plain file; d's: a hard link to one.
    await unlink(b.source);
    await symlink(path.join(outside, "secret.txt"), b.source);
    await writeFile(c.source, "something else\n");
    await unlink(d.source);
    await link(path.join(outside, "secret.txt"), d.source);
    const results = await putBackAll([
      write(sub(), "a.txt", a),
      write(sub(), "b.txt", b),
      write(sub(), "c.txt", c),
      write(sub(), "d.txt", d),
    ]);
    const changed = { skipped: expect.stringContaining("its saved copy was changed or replaced") };
    expect(results).toEqual([{ done: true }, changed, changed, changed]);
    expect(await readFile(path.join(sub(), "a.txt"), "utf8")).toBe("old a\n");
    for (const name of ["b.txt", "c.txt", "d.txt"]) {
      expect(await readFile(path.join(sub(), name), "utf8")).toBe(`new ${name}\n`);
    }
    expect(await temps(root)).toEqual([]);
  });

  it("fails with a sentence, writing nothing, when it cannot start or takes too long", async () => {
    await writeFile(path.join(sub(), "b.txt"), "new b\n");
    const steps = [write(sub(), "b.txt", await saved("old b\n"))];
    await expect(putBackAll(steps, { execPath: path.join(root, "no-such-node") })).rejects.toThrow(
      /^The process that puts files back failed: it could not be started/,
    );
    const stuck = putBackAll(steps, {
      timeoutMs: 1_000,
      hold: { point: "entered", step: 0, path: pipe("never.fifo") },
    });
    await expect(stuck).rejects.toBeInstanceOf(PutBackFailed);
    await expect(stuck).rejects.toThrow(/took longer than 1 s and was stopped/);
    expect(await readFile(path.join(sub(), "b.txt"), "utf8")).toBe("new b\n");
    expect(await readdir(sub())).toEqual(["b.txt"]);
  });

  it("removes the temporary file of a helper killed while writing it, in its pinned folder", async () => {
    await writeFile(path.join(sub(), "b.txt"), "new b\n");
    const failed = await putBackAll([write(sub(), "b.txt", await saved("old b\n"))], {
      timeoutMs: 1_000,
      hold: { point: "written", step: 0, path: pipe("written.fifo") },
    }).then(
      () => null,
      (error: unknown) => error as PutBackFailed,
    );
    expect(failed).toBeInstanceOf(PutBackFailed);
    if (failed === null) return;
    expect(failed.partial).toEqual([undefined]);
    expect(failed.uncertain).toBe(false);
    expect(failed.leftIn).toBeNull();
    expect(await readdir(sub())).toEqual(["b.txt"]);
    expect(await readFile(path.join(sub(), "b.txt"), "utf8")).toBe("new b\n");
  });
});

describe("a restore whose helper fails", () => {
  async function storeWith(files: string[], putBack: PutBackOptions) {
    const store = await CheckpointStore.open({
      dir: path.join(root, "history"),
      sessionId: "s1",
      putBack,
    });
    store.setRoots(() => [project]);
    await store.open("turn-1");
    await store.beforeChange("turn-1", files);
    for (const file of files) await writeFile(file, "new\n");
    await store.afterChange(files, { local: true });
    return store;
  }

  async function oldOnes(files: string[]): Promise<number> {
    const texts = await Promise.all(files.map((file) => readFile(file, "utf8")));
    return texts.filter((text) => text.startsWith("old")).length;
  }

  it("rejects with a sentence and changes nothing, the editor's buffers included", async () => {
    const file = path.join(sub(), "b.txt");
    await writeFile(file, "old b\n");
    const writes: string[] = [];
    const store = await CheckpointStore.open({
      dir: path.join(root, "history"),
      sessionId: "s1",
      putBack: { execPath: path.join(root, "no-such-node") },
    });
    store.setRoots(() => [project]);
    await store.open("turn-1");
    await store.beforeChange("turn-1", [file]);
    await writeFile(file, "new b\n");
    await store.afterChange([file]);
    store.setFileAccess({
      readText: async () => "new b\nand unsaved\n",
      writeText: async (f) => {
        writes.push(f);
        return true;
      },
    });
    await expect(store.restore("turn-1", { overwrite: true })).rejects.toThrow(
      "The process that puts files back failed: it could not be started",
    );
    await expect(store.restore("turn-1", { overwrite: true })).rejects.toThrow(
      /No file was changed\.$/,
    );
    expect(await readFile(file, "utf8")).toBe("new b\n");
    expect(writes).toEqual([]);
  });

  it("killed while writing a file part way: no temporary file is left, the count is true, a retry finishes", async () => {
    const files = Array.from({ length: 12 }, (_, i) => path.join(sub(), `f${i}.txt`));
    for (const file of files) await writeFile(file, "old\n".repeat(2000));
    const store = await storeWith(files, {
      timeoutMs: 1_500,
      hold: { point: "written", step: 5, path: pipe("written.fifo") },
    });
    const message = await store.restore("turn-1", { overwrite: false }).then(
      () => "finished",
      (error: Error) => error.message,
    );
    expect(message).toMatch(/took longer than 2 s and was stopped\. 5 of the files were put back/);
    expect(await oldOnes(files)).toBe(5);
    expect(await temps(root)).toEqual([]);
    const again = await CheckpointStore.open({ dir: path.join(root, "history"), sessionId: "s1" });
    again.setRoots(() => [project]);
    const outcome = await again.restore("turn-1", { overwrite: false });
    expect(outcome).toMatchObject({ outcome: "done", skipped: [] });
    expect(await oldOnes(files)).toBe(files.length);
    expect(await temps(root)).toEqual([]);
  });

  it("killed after a file was put back but before it said so: the clean-up counts it", async () => {
    const files = Array.from({ length: 12 }, (_, i) => path.join(sub(), `f${i}.txt`));
    for (const file of files) await writeFile(file, "old\n".repeat(2000));
    const store = await storeWith(files, {
      timeoutMs: 1_500,
      hold: { point: "placed", step: 5, path: pipe("placed.fifo") },
    });
    const message = await store.restore("turn-1", { overwrite: false }).then(
      () => "finished",
      (error: Error) => error.message,
    );
    expect(message).toMatch(/6 of the files were put back before it did\.$/);
    expect(await oldOnes(files)).toBe(6);
    expect(await temps(root)).toEqual([]);
    const again = await CheckpointStore.open({ dir: path.join(root, "history"), sessionId: "s1" });
    again.setRoots(() => [project]);
    await expect(again.restore("turn-1", { overwrite: false })).resolves.toMatchObject({
      outcome: "done",
    });
    expect(await oldOnes(files)).toBe(files.length);
  });

  it("skips a file whose saved copy no longer has its hash, and puts back the rest", async () => {
    const files = ["a.txt", "b.txt", "c.txt"].map((name) => path.join(sub(), name));
    for (const file of files) await writeFile(file, `old ${path.basename(file)}\n`);
    const store = await storeWith(files, {});
    await writeFile(path.join(outside, "secret.txt"), "not the saved copy\n");
    // b's copy becomes a link to another file; c's a hard link to one.
    const copyOf = (file: string) =>
      path.join(root, "history", "blobs", hashOf(`old ${path.basename(file)}\n`));
    await unlink(copyOf(files[1] as string));
    await symlink(path.join(outside, "secret.txt"), copyOf(files[1] as string));
    await unlink(copyOf(files[2] as string));
    await link(path.join(outside, "secret.txt"), copyOf(files[2] as string));
    const outcome = await store.restore("turn-1", { overwrite: false });
    expect(outcome.restored).toEqual([files[0]]);
    expect(outcome.skipped).toEqual([
      { path: files[1], reason: expect.stringContaining("its saved copy was changed or replaced") },
      { path: files[2], reason: expect.stringContaining("its saved copy was changed or replaced") },
    ]);
    expect(await readFile(files[0] as string, "utf8")).toBe("old a.txt\n");
    expect(await readFile(files[1] as string, "utf8")).toBe("new\n");
    expect(await readFile(files[2] as string, "utf8")).toBe("new\n");
  });
});
