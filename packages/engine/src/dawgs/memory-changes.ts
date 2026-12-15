/**
 * The changes to a dawg's memory, kept to show and to undo (Phase 6, milestone 5):
 *
 *   <id>/memory-changes/<time>-<change id>.json   one change: what, where it was made, digests
 *   <id>/memory-changes/<change id>.before         the note's bytes before it, when they were kept
 *
 * The folder is beside the memory folder, not in it, so the dawg's own tools cannot forge, hide or
 * undo a change: it is a protected place to every session (../permissions/dawgs.ts) and closed to
 * sandboxed commands (../sandbox/dawgs.ts), and milestone 3's confinement leaves a dawg only its
 * home and its memory.
 *
 * One file per change, written whole and renamed into place, so two processes that record at once
 * both keep theirs, with no lock. The newest `DAWG_MEMORY_LIMITS.changes` are kept: each record
 * removes the oldest beyond that. Files here are read bounded, checked against a schema and never
 * through a link, as everything under the data root is.
 *
 * An undo is a change too, made by the person, naming the change it undid (`undoes`). A list shows
 * each change once, the undos of it folded in: undone when an odd number of them stands.
 */
import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  DAWG_MEMORY_CHANGE_ID_PATTERN,
  DAWG_MEMORY_LIMITS,
  type DawgMemoryChange,
  DawgMemoryChangeIdSchema,
  DawgNoteNameSchema,
  SessionIdSchema,
} from "@dawg/protocol";
import { z } from "zod";
import { errorCode, readSmallFile, replaceFile, utf8 } from "./files.ts";
import { MEMORY } from "./words.ts";

/** A record is small: one line, a title and digests. */
const MAX_RECORD_BYTES = 16 * 1024;
const RECORD = /^(\d{13})-(c-[0-9a-z]{12})\.json$/;
const BEFORE = /^(c-[0-9a-z]{12})\.before$/;

/** What the note was before a change, or is after it. */
const SideSchema = z.object({
  /** Its digest (./memory-notes.ts), or "none" when there was no note. */
  digest: z.string().min(1).max(256),
  /**
   * `kept`: its bytes are in `<id>.before` (only ever for the side before); `none`: there was no
   * note; `long`, `other`: a note too long to keep, or no text.
   */
  state: z.enum(["kept", "none", "long", "other"]),
});
export type ChangeSide = z.infer<typeof SideSchema>;

const StoredChangeSchema = z.object({
  v: z.literal(1),
  id: DawgMemoryChangeIdSchema,
  time: z.number().int().nonnegative(),
  note: DawgNoteNameSchema,
  kind: z.enum(["added", "changed", "removed"]),
  line: z.string().max(DAWG_MEMORY_LIMITS.lineCharacters * 4),
  about: z.enum(["line", "note"]),
  chat: z.object({ sessionId: SessionIdSchema, title: z.string().max(1024).nullable() }).optional(),
  person: z.boolean().optional(),
  /** The turn and the call that made it, for the chat's line. */
  turnId: z.string().max(256).nullable().optional(),
  toolCallId: z.string().max(256).nullable().optional(),
  /** The change this one undid. */
  undoes: DawgMemoryChangeIdSchema.nullable(),
  before: SideSchema,
  after: SideSchema,
});
export type StoredChange = z.infer<typeof StoredChangeSchema>;

/** A change as it is listed: the first of a chain of undos, with the last of it. */
export interface FoldedChange {
  first: StoredChange;
  /** The latest undo of it, or of that undo, and so on; `first` when none. */
  last: StoredChange;
  undone: boolean;
}

export function newChangeId(): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(12);
  let id = "c-";
  for (const byte of bytes) id += alphabet[byte % alphabet.length];
  return id;
}

/** Why a change, as its last undo leaves it, cannot be undone; null when it can be tried. */
export function cannotUndo(change: StoredChange): string | null {
  switch (change.before.state) {
    case "kept":
    case "none":
      return null;
    case "long":
      return MEMORY.tooBigToKeep(change.note);
    case "other":
      return MEMORY.notText(change.note);
  }
}

/** A folded change as the protocol gives it. */
export function shownChange({ first, last, undone }: FoldedChange): DawgMemoryChange {
  return {
    id: first.id,
    time: first.time,
    note: first.note,
    kind: first.kind,
    line: first.line,
    about: first.about,
    ...(first.chat === undefined ? {} : { chat: first.chat }),
    ...(first.person === true ? { person: true } : {}),
    undone,
    cannotUndo: cannotUndo(last),
  };
}

/** The changes of one dawg. Reading takes no lock; nothing here is trusted to be whole. */
export class ChangeStore {
  readonly folder: string;

  constructor(folder: string) {
    this.folder = folder;
  }

  /**
   * Keeps a change, with the note's bytes before it when it has them. The folder must have been
   * made, and be what it claims to be, by the caller.
   */
  async add(change: StoredChange, before: Buffer | null): Promise<void> {
    if (before !== null) await replaceFile(path.join(this.folder, `${change.id}.before`), before);
    const name = `${String(change.time).padStart(13, "0")}-${change.id}.json`;
    await replaceFile(path.join(this.folder, name), `${JSON.stringify(change)}\n`);
    await this.#trim().catch(() => {});
  }

  /** Every change kept, oldest first. One that cannot be read is left out. */
  async all(): Promise<StoredChange[]> {
    const names = await this.#names();
    const changes: StoredChange[] = [];
    for (const name of names) {
      const read = await readSmallFile(path.join(this.folder, name), MAX_RECORD_BYTES);
      if (read.kind !== "ok") continue;
      try {
        const parsed = StoredChangeSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
        // The name and the record must agree, or one could pass for another.
        if (parsed.success && name.includes(parsed.data.id)) changes.push(parsed.data);
      } catch {
        // Not JSON: not a change.
      }
    }
    return changes;
  }

  /** The bytes kept from before a change; null when there are none to read. */
  async before(id: string): Promise<Buffer | null> {
    if (!DAWG_MEMORY_CHANGE_ID_PATTERN.test(id)) return null;
    const read = await readSmallFile(
      path.join(this.folder, `${id}.before`),
      DAWG_MEMORY_LIMITS.undoBytes,
    );
    return read.kind === "ok" ? read.bytes : null;
  }

  /** The record files, oldest first. */
  async #names(): Promise<string[]> {
    const names = await readdir(this.folder).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return [] as string[];
      throw error;
    });
    return names.filter((name) => RECORD.test(name)).sort();
  }

  /** Removes the oldest changes past the limit, and kept bytes no change names. */
  async #trim(): Promise<void> {
    const names = await this.#names();
    const old = names.slice(0, Math.max(0, names.length - DAWG_MEMORY_LIMITS.changes));
    for (const name of old) await rm(path.join(this.folder, name), { force: true });
    const kept = new Set(names.slice(old.length).map((name) => RECORD.exec(name)?.[2]));
    for (const name of await readdir(this.folder).catch(() => [] as string[])) {
      const id = BEFORE.exec(name)?.[1];
      if (id !== undefined && !kept.has(id)) {
        await rm(path.join(this.folder, name), { force: true });
      }
    }
  }
}

/**
 * The changes folded: each that undoes no change kept, with its chain of undos, newest first. An
 * undo whose change is no longer kept stands on its own.
 */
export function foldChanges(changes: readonly StoredChange[]): FoldedChange[] {
  const byId = new Map(changes.map((change) => [change.id, change]));
  const undoneBy = new Map<string, StoredChange>();
  for (const change of changes) {
    if (change.undoes === null || !byId.has(change.undoes)) continue;
    // Two undos of one change (two processes at once): the later counts.
    const other = undoneBy.get(change.undoes);
    if (other === undefined || other.time <= change.time) undoneBy.set(change.undoes, change);
  }
  const folded: FoldedChange[] = [];
  for (const first of changes) {
    if (first.undoes !== null && byId.has(first.undoes)) continue;
    let last = first;
    let length = 1;
    const seen = new Set([first.id]);
    for (let next = undoneBy.get(last.id); next !== undefined; next = undoneBy.get(last.id)) {
      if (seen.has(next.id)) break;
      seen.add(next.id);
      last = next;
      length += 1;
    }
    folded.push({ first, last, undone: length % 2 === 0 });
  }
  return folded.sort((a, b) => b.first.time - a.first.time || (a.first.id < b.first.id ? 1 : -1));
}

/** The folded change a change of any chain belongs to; null when none is kept. */
export function chainOf(changes: readonly StoredChange[], id: string): FoldedChange | null {
  const byId = new Map(changes.map((change) => [change.id, change]));
  let first = byId.get(id);
  const seen = new Set<string>();
  while (first?.undoes != null && byId.has(first.undoes) && !seen.has(first.id)) {
    seen.add(first.id);
    first = byId.get(first.undoes);
  }
  if (first === undefined) return null;
  return foldChanges(changes).find((folded) => folded.first.id === first.id) ?? null;
}
