/**
 * Reading and writing one small file of a dawg (Phase 6, milestone 1). Another process, an older
 * or newer dawg-code, or a command a model ran may have put anything at its path, so a read
 * follows no link, waits on nothing and stops at a limit, and says what it found instead.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";

export type FileProblem =
  | { kind: "missing" }
  | { kind: "link" }
  | { kind: "not-a-file" }
  | { kind: "too-large" }
  /** An error of the file system, by its code ("EACCES"). */
  | { kind: "unreadable"; code: string };

export type FileRead = { kind: "ok"; bytes: Buffer } | FileProblem;

export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown error";
}

/**
 * Whether the name on disk is the name asked for, letter by letter. A disk that ignores case gives
 * `DAWG.JSON` for `dawg.json`; dawg-code never writes such a name, and the sandbox's rules for the
 * names it does write need not match it, so a file or folder called that is not one of its own.
 */
export async function isNamedAsWritten(p: string): Promise<boolean> {
  return path.basename(await realpath(p)) === path.basename(p);
}

/** A regular file of at most `max` bytes, or why it is not that. Never throws. */
export async function readSmallFile(file: string, max: number): Promise<FileRead> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return { kind: "link" };
    if (!info.isFile()) return { kind: "not-a-file" };
    // No link followed, and a pipe swapped in since the lstat is not waited on.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await handle.stat();
    if (!opened.isFile()) return { kind: "not-a-file" };
    if (opened.size > max) return { kind: "too-large" };
    // One byte more than it has, to notice one that grows meanwhile.
    const buffer = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > opened.size) return { kind: "unreadable", code: "it changed while it was read" };
    if (!(await isNamedAsWritten(file))) return { kind: "missing" };
    return { kind: "ok", bytes: buffer.subarray(0, length) };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    if (code === "ELOOP") return { kind: "link" };
    return { kind: "unreadable", code };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The text of a regular file's first `max` bytes, and whether that is all of it (milestone 2).
 * Null when there is no such file, it is a link or it is not text.
 */
export async function readStart(
  file: string,
  max: number,
): Promise<{ text: string; whole: boolean } | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const most = Math.min(info.size, max);
    const buffer = Buffer.alloc(most + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const whole = length <= most;
    // With `stream`, a character the limit cut in two is left out.
    const bytes = buffer.subarray(0, Math.min(length, most));
    const text = new TextDecoder("utf-8").decode(bytes, { stream: !whole });
    return text.includes("\0") ? null : { text, whole };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Bytes as text, or null when they are not UTF-8. */
export function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** A new file, private to the person, on disk before this resolves. */
export async function writeNewFile(file: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const TEMPORARY =
  /^\.(?:dawg\.json|INSTRUCTIONS\.md|picture\.png|settings\.json|chat\.json)\.[0-9a-f]{12}\.tmp$/;

/**
 * Puts `content` at `file` in one step, so a reader sees the old file or the new one. The rename
 * replaces whatever is at the name, a link included, without following it.
 */
export async function replaceFile(file: string, content: string | Uint8Array): Promise<void> {
  await replaceFiles([[file, content]]);
}

/**
 * Review: several files replaced together. Every new content is written beside its file first, and
 * only then is each renamed into place, so a write that fails (a full disk, a folder where a file
 * should be) changes none of them. A folder at a name is refused before anything is written: a
 * rename could not replace it.
 */
export async function replaceFiles(
  files: readonly [file: string, content: string | Uint8Array][],
): Promise<void> {
  for (const [file] of files) {
    const info = await lstat(file).catch(() => null);
    if (info?.isDirectory() === true) {
      throw Object.assign(new Error(`${path.basename(file)} is a folder`), { code: "EISDIR" });
    }
  }
  const written: [temporary: string, file: string][] = [];
  try {
    for (const [file, content] of files) {
      const temporary = path.join(
        path.dirname(file),
        `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`,
      );
      await writeNewFile(temporary, content);
      written.push([temporary, file]);
    }
    for (const [temporary, file] of written) await rename(temporary, file);
  } catch (error) {
    for (const [temporary] of written) await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Removes what a `replaceFile` cut short by a crash left in a folder. */
export async function removeTemporaryFiles(folder: string): Promise<void> {
  const names = await readdir(folder).catch(() => []);
  for (const name of names) {
    if (TEMPORARY.test(name)) await rm(path.join(folder, name), { force: true }).catch(() => {});
  }
}
