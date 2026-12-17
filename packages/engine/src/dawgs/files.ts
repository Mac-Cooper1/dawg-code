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

/** What `readText` found: the start of a file as text, or why there is none. */
export type TextRead =
  | { kind: "text"; text: string; whole: boolean }
  /** No file there, or a folder on the way is none. */
  | { kind: "missing" }
  /** Something is there that is not a text file this can read: a link, no file, no permission. */
  | { kind: "unreadable" };

/**
 * The text of a regular file's first `max` bytes, and whether that is all of it (milestone 2).
 * Read as an editor would, as `textOf` says, so a stray byte loses nothing else.
 */
export async function readText(file: string, max: number): Promise<TextRead> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return { kind: "unreadable" };
    const most = Math.min(info.size, max);
    const buffer = Buffer.alloc(most + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const whole = length <= most;
    const text = textOf(buffer.subarray(0, Math.min(length, most)), whole);
    return text === null ? { kind: "unreadable" } : { kind: "text", text, whole };
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "unreadable" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The start of a regular file as text (`readText`); null when there is none to read. */
export async function readStart(
  file: string,
  max: number,
): Promise<{ text: string; whole: boolean } | null> {
  const read = await readText(file, max);
  return read.kind === "text" ? { text: read.text, whole: read.whole } : null;
}

/**
 * Bytes as text: UTF-16 as such, with its byte order mark or without, and anything else as UTF-8,
 * where a byte that is none becomes U+FFFD and a NUL is dropped. `cut` when the bytes stop before
 * the file does: a character cut in two is left out. Null when they are mostly not text.
 */
export function textOf(bytes: Uint8Array, cut = false): string | null {
  const text = new TextDecoder(encodingOf(bytes)).decode(bytes, { stream: cut });
  let odd = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 0xfffd || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) odd++;
  }
  return odd * 10 > text.length ? null : text.replaceAll("\0", "");
}

/** UTF-16 text has a NUL in most of its first pairs of bytes, always on the same side. */
function encodingOf(bytes: Uint8Array): "utf-8" | "utf-16le" | "utf-16be" {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const pairs = Math.floor(Math.min(bytes.length, 4096) / 2);
  let first = 0;
  let second = 0;
  for (let pair = 0; pair < pairs; pair++) {
    if (bytes[2 * pair] === 0) first++;
    if (bytes[2 * pair + 1] === 0) second++;
  }
  if (second * 2 > pairs && first * 10 <= second) return "utf-16le";
  if (first * 2 > pairs && second * 10 <= first) return "utf-16be";
  return "utf-8";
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
  /^\.(?:dawg\.json|INSTRUCTIONS\.md|picture\.png|settings\.json|chat\.json|activity-read\.json|clones\.json)\.[0-9a-f]{12}\.tmp$/;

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
