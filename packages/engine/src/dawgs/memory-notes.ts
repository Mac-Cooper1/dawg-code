/**
 * The notes in a dawg's memory folder as dawg-code compares them (Phase 6, milestone 5): what is
 * there, what changed between two looks, and the one line a person reads for each change.
 *
 * A note is a file directly in the folder whose name can be shown (`isDawgNoteName`): `MEMORY.md`
 * and the topic files. The log's folder, other folders and hidden files are not notes.
 *
 * A look is bounded, since a command may have filled the folder: the first notes by name (the
 * index first), a time and a number of bytes. What is not looked at in time keeps the state it had,
 * so a slow look never takes a note for removed. A note whose file has the same stamp as before
 * (its inode, size and times) is not read again.
 *
 * Only text up to `DAWG_MEMORY_LIMITS.undoBytes` is kept, as it is on disk, so an undo puts back
 * the very bytes. A longer note is compared by its digest, and its changes cannot be undone.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  DAWG_MEMORY_INDEX,
  DAWG_MEMORY_LIMITS,
  type DawgMemoryChange,
  isDawgNoteName,
  visibleLine,
} from "@dawg/protocol";
import { errorCode, textOf } from "./files.ts";
import { MEMORY } from "./words.ts";

/** One look reads for at most this long. */
const LOOK_MS = 2_000;
/** And at most this much. */
const LOOK_BYTES = 8 * 1024 * 1024;

/** What one note is at one look. */
export interface NoteState {
  /** As `lstat` saw it: what it is, its inode, size and times. */
  stamp: string;
  /**
   * `text`: a regular file of at most `noteBytes` that reads as text; `long`: a longer regular
   * file; `other`: anything else there (a link, a folder, a file that is no text).
   */
  kind: "text" | "long" | "other";
  /** Tells one content from another. */
  digest: string;
  /** Its bytes, when it is text of at most `undoBytes`: what an undo puts back. */
  bytes: Buffer | null;
}

/** The notes of a folder by name. A note that is not there has no entry. */
export type NotesState = ReadonlyMap<string, NoteState>;

/** The digest of some bytes, as versions and changes give it. */
export function digestOfBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The version of a note that is not there. */
export const NO_NOTE = "none";

/**
 * The names of the notes in a folder, the index first, at most `DAWG_MEMORY_LIMITS.notes`. A
 * folder that is not there has none; one that cannot be read throws, so that a look never takes
 * every note for gone.
 */
export async function noteNames(folder: string): Promise<{ names: string[]; unlisted: number }> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });
  const names: string[] = [];
  let unlisted = 0;
  for (const entry of entries) {
    // A folder (the log among them) holds no note; a hidden file is an editor's or a tool's.
    if (entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (isDawgNoteName(entry.name)) names.push(entry.name);
    else unlisted += 1;
  }
  names.sort((a, b) =>
    a === DAWG_MEMORY_INDEX ? -1 : b === DAWG_MEMORY_INDEX ? 1 : a < b ? -1 : a > b ? 1 : 0,
  );
  const most = DAWG_MEMORY_LIMITS.notes;
  return { names: names.slice(0, most), unlisted: unlisted + Math.max(0, names.length - most) };
}

type BigStats = Awaited<ReturnType<typeof lstat>> & {
  mode: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

function stampOfStats(info: BigStats): string {
  const kind = Number(info.mode) & constants.S_IFMT;
  return `${kind}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

async function stampOf(file: string): Promise<string | null> {
  try {
    return stampOfStats((await lstat(file, { bigint: true })) as BigStats);
  } catch {
    return null;
  }
}

/**
 * Review: writes a note whole, private to the person, and gives the stamp of what was written,
 * taken from the file's own handle before it is renamed into place. Null when what is at the name
 * afterwards is another file: someone wrote between, and the stamp is not this write's.
 */
export async function writeNote(file: string, bytes: Uint8Array): Promise<string | null> {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let stamp: string;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    stamp = stampOfStats((await handle.stat({ bigint: true })) as unknown as BigStats);
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  const now = await stampOf(file);
  const inode = (one: string) => one.split(":").slice(0, 2).join(":");
  return now !== null && inode(now) === inode(stamp) ? stamp : null;
}

/** One note as it is now; null when it is not there. Never throws. */
export async function lookAtNote(folder: string, name: string): Promise<NoteState | null> {
  const file = path.join(folder, name);
  const stamp = await stampOf(file);
  if (stamp === null) return null;
  return (await read(file, stamp)).state;
}

/** The state of some bytes written as a note, as a read of them would give it. */
export function noteOf(bytes: Uint8Array, stamp: string): NoteState {
  if (bytes.length > DAWG_MEMORY_LIMITS.noteBytes) {
    const start = bytes.subarray(0, DAWG_MEMORY_LIMITS.noteBytes);
    return { stamp, kind: "long", digest: `long:${digestOfBytes(start)}`, bytes: null };
  }
  if (textOf(bytes) === null) {
    return { stamp, kind: "other", digest: `binary:${digestOfBytes(bytes)}`, bytes: null };
  }
  const kept = bytes.length <= DAWG_MEMORY_LIMITS.undoBytes ? Buffer.from(bytes) : null;
  return { stamp, kind: "text", digest: digestOfBytes(bytes), bytes: kept };
}

/** The stamp of a file now; null when nothing is there. */
export async function noteStamp(folder: string, name: string): Promise<string | null> {
  return stampOf(path.join(folder, name));
}

/** A note's state, and the bytes actually read to learn it (a sparse file reads little). */
async function read(file: string, stamp: string): Promise<{ state: NoteState; read: number }> {
  const other = { stamp, kind: "other" as const, digest: `other:${stamp}`, bytes: null };
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // No link followed, and nothing that is no file waited on.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile()) return { state: other, read: 0 };
    const most = DAWG_MEMORY_LIMITS.noteBytes;
    const buffer = Buffer.alloc(Math.min(info.size, most) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const bytes = buffer.subarray(0, length);
    if (length > most) {
      const start = bytes.subarray(0, most);
      const state = {
        stamp,
        kind: "long" as const,
        digest: `long:${digestOfBytes(start)}`,
        bytes: null,
      };
      return { state, read: length };
    }
    return { state: noteOf(bytes, stamp), read: length };
  } catch {
    return { state: other, read: 0 };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The size in a stamp. */
function sizeOf(stamp: string): number {
  return Number(stamp.split(":")[2] ?? 0);
}

/**
 * Whether what is known of a note can stand for it while its stamp is the same: a text short
 * enough to keep must have its bytes, so that a change of it can be undone.
 */
function whole(state: NoteState): boolean {
  return (
    state.kind !== "text" ||
    state.bytes !== null ||
    sizeOf(state.stamp) > DAWG_MEMORY_LIMITS.undoBytes
  );
}

/**
 * The notes of a folder now. What `previous` holds of a note whose stamp is the same is taken as
 * it is. A look stops at a bound of time or of bytes actually read: what it did not reach keeps
 * its state from `previous`, so the next look finds what changed there, and nothing is taken for
 * gone or new before it is looked at.
 */
export async function lookAtNotes(
  folder: string,
  previous: NotesState = new Map(),
  options: { now?: () => number } = {},
): Promise<NotesState> {
  const now = options.now ?? Date.now;
  const until = now() + LOOK_MS;
  const notes = new Map<string, NoteState>();
  const { names } = await noteNames(folder);
  let bytes = 0;
  let stopped = false;
  for (const name of names) {
    const before = previous.get(name);
    if (stopped || now() > until || bytes > LOOK_BYTES) {
      stopped = true;
      if (before !== undefined) notes.set(name, before);
      continue;
    }
    const file = path.join(folder, name);
    const stamp = await stampOf(file);
    if (stamp === null) continue;
    if (before?.stamp === stamp && whole(before)) {
      notes.set(name, before);
      continue;
    }
    const { state, read: count } = await read(file, stamp);
    bytes += count;
    notes.set(name, state);
  }
  // Review: what is known is the first notes by name, and no more. A note that is not among them
  // now is gone from what dawg-code keeps, deleted or pushed past the limit (`beyond`), so it is
  // never carried on, and what is known stays as small as the limit.
  return notes;
}

/** A note that is not what it was. */
export interface NoteChange {
  name: string;
  /** Null: it was not there. */
  before: NoteState | null;
  /** Null: it is gone. */
  after: NoteState | null;
  /** Review: gone only from the first notes by name, pushed past the limit; still on disk. */
  beyond?: boolean;
}

/** What differs between two looks, by name. */
export function compareNotes(before: NotesState, after: NotesState): NoteChange[] {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: NoteChange[] = [];
  for (const name of names) {
    const was = before.get(name) ?? null;
    const is = after.get(name) ?? null;
    if (was?.digest === is?.digest) continue;
    changes.push({ name, before: was, after: is });
  }
  return changes;
}

/** How a change is said to a person. */
export type ChangeWords = Pick<DawgMemoryChange, "kind" | "line" | "about" | "was">;

/** A list mark, and a date such as the dawg is told to put with each line. */
const MARK = /^(?:[-*+]|\d{1,3}[.)])\s+/;
const DATE = /^\(?\d{4}-\d{2}-\d{2}\)?\s*(?:[:–—-]\s*)?/;
const TRAILING_DATE = /\s*[([]\d{4}-\d{2}-\d{2}[)\]]\.?$/;

/** A line of the index as a person reads it: no list mark, no date, written out. */
export function indexLine(line: string): string {
  const plain = line.trim().replace(MARK, "").replace(DATE, "").replace(TRAILING_DATE, "").trim();
  return visibleLine(plain === "" ? line : plain, DAWG_MEMORY_LIMITS.lineCharacters);
}

/**
 * The lines that say something: every line with text, headings too (review). A heading added with
 * one fact is two things said, so the line names the note rather than hide the heading.
 */
function saying(lines: readonly string[]): string[] {
  return lines.filter((line) => line.trim() !== "");
}

function linesOf(bytes: Buffer | null): string[] | null {
  if (bytes === null) return null;
  const text = textOf(bytes);
  if (text === null) return null;
  const normal = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return normal === "" ? [] : normal.split("\n");
}

/**
 * The one line a person reads for a change: the line of the index that was added, changed or
 * removed when that is all that changed there, else the note named with what happened to it.
 */
export function describeChange(change: NoteChange): ChangeWords {
  const { name, before, after } = change;
  if (change.beyond === true)
    return { kind: "removed", line: MEMORY.noteBeyond(name), about: "note" };
  const whole: ChangeWords =
    before === null
      ? { kind: "added", line: MEMORY.noteAdded(name), about: "note" }
      : after === null
        ? { kind: "removed", line: MEMORY.noteRemoved(name), about: "note" }
        : { kind: "changed", line: MEMORY.noteChanged(name), about: "note" };
  if (name !== DAWG_MEMORY_INDEX) return whole;
  const was = before === null ? [] : linesOf(before.bytes);
  const is = after === null ? [] : linesOf(after.bytes);
  if (was === null || is === null) return whole;
  // What lies between the lines both share at the start and at the end.
  let start = 0;
  while (start < was.length && start < is.length && was[start] === is[start]) start += 1;
  let end = 0;
  while (
    end < was.length - start &&
    end < is.length - start &&
    was[was.length - 1 - end] === is[is.length - 1 - end]
  ) {
    end += 1;
  }
  const removed = saying(was.slice(start, was.length - end));
  const added = saying(is.slice(start, is.length - end));
  const [one] = added;
  const [gone] = removed;
  if (added.length === 1 && removed.length === 0 && one !== undefined) {
    return { kind: "added", line: indexLine(one), about: "line" };
  }
  if (added.length === 0 && removed.length === 1 && gone !== undefined) {
    return { kind: "removed", line: indexLine(gone), about: "line" };
  }
  if (added.length === 1 && removed.length === 1 && one !== undefined && gone !== undefined) {
    return { kind: "changed", line: indexLine(one), about: "line", was: indexLine(gone) };
  }
  return whole;
}
