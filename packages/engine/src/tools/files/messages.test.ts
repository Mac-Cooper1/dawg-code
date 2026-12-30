import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cannotMakeFoldersMessage } from "./messages.ts";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A project with a notes/ folder, and the error the system gives with `code`. */
async function setup(): Promise<{
  cwd: string;
  folders: { cwd: string; workingDirectories: string[] };
}> {
  const cwd = path.join(await realpath(await mkdtemp(path.join(tmpdir(), "dawg-folders-"))), "app");
  made.push(path.dirname(cwd));
  await mkdir(path.join(cwd, "notes"), { recursive: true });
  return { cwd, folders: { cwd, workingDirectories: [cwd] } };
}

const failure = (code: string) => Object.assign(new Error(`${code}: mkdir`), { code });

describe("cannotMakeFoldersMessage", () => {
  // A folder at the root of the disk that no machine has. Nothing is made: the function only
  // puts the answer into words.
  const root = "/dawg-no-such-root";

  it("says which folder is missing, and where a file under a made-up folder was meant to go", async () => {
    const { cwd, folders } = await setup();
    const file = `${root}/notes/a.txt`;
    expect(await cannotMakeFoldersMessage(failure("ENOENT"), file, file, folders, "Write")).toBe(
      [
        `Cannot create ${file}: the directory ${root} does not exist and could not be made.`,
        `Call Write again with file_path "${cwd}/notes/a.txt".`,
      ].join("\n"),
    );
    const top = `${root}/a.txt`;
    expect(await cannotMakeFoldersMessage(failure("ENOENT"), top, top, folders, "Write")).toBe(
      [
        `Cannot create ${top}: the directory ${root} does not exist and could not be made.`,
        `The working directory is ${cwd}.`,
      ].join("\n"),
    );
  });

  it("names the first folder that is missing, not the last", async () => {
    const { cwd, folders } = await setup();
    const file = path.join(cwd, "notes/a/b/c.txt");
    expect(
      await cannotMakeFoldersMessage(failure("ENOENT"), file, "notes/a/b/c.txt", folders, "Write"),
    ).toBe(
      `Cannot create ${file}: the directory ${cwd}/notes/a does not exist and could not be made.`,
    );
  });

  it("keeps the usual words for a folder that may not be written to, and adds the same guess", async () => {
    const { cwd, folders } = await setup();
    const file = `${root}/notes/a.txt`;
    expect(await cannotMakeFoldersMessage(failure("EACCES"), file, file, folders, "Write")).toBe(
      `Permission denied: cannot write ${file}.\nCall Write again with file_path "${cwd}/notes/a.txt".`,
    );
    expect(await cannotMakeFoldersMessage(failure("EROFS"), file, file, folders, "Write")).toBe(
      `Cannot write ${file}: the file system is read-only.\nCall Write again with file_path "${cwd}/notes/a.txt".`,
    );
    // A real folder elsewhere, and a path in the working directory: no guess.
    const real = "/tmp/dawg-no-such-folder/notes/a.txt";
    expect(await cannotMakeFoldersMessage(failure("EPERM"), real, real, folders, "Write")).toBe(
      `Permission denied: cannot write ${real}.`,
    );
    const inside = path.join(cwd, "locked/a.txt");
    expect(
      await cannotMakeFoldersMessage(failure("EACCES"), inside, "locked/a.txt", folders, "Write"),
    ).toBe(`Permission denied: cannot write ${inside}.`);
  });

  it("says that part of the path is a file, as before", async () => {
    const { cwd, folders } = await setup();
    const file = path.join(cwd, "notes/a.txt/b.txt");
    for (const code of ["EEXIST", "ENOTDIR"]) {
      expect(
        await cannotMakeFoldersMessage(failure(code), file, "notes/a.txt/b.txt", folders, "Write"),
      ).toBe(`Cannot create ${file}: part of its directory path is a file, not a directory.`);
    }
  });

  it("leaves every other failure to the caller", async () => {
    const { cwd, folders } = await setup();
    const file = path.join(cwd, "a.txt");
    expect(
      await cannotMakeFoldersMessage(failure("ENOSPC"), file, "a.txt", folders, "Write"),
    ).toBeNull();
    expect(
      await cannotMakeFoldersMessage(new Error("odd"), file, "a.txt", folders, "Write"),
    ).toBeNull();
  });
});
