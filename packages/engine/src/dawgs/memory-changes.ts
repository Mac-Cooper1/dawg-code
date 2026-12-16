/**
 * The changes to a dawg's memory, kept to show and to undo (Phase 6, milestone 5):
 *
 *   <id>/memory-changes/<time>-<change id>.json   one change: what, where it was made, digests
 *   <id>/memory-changes/<change id>.before         its notes' bytes before it, where kept
 *   <id>/memory-changes/notes.json                 the notes as dawg-code last knew them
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
 * A change holds one note, or (review) every note one look found changed when it found many, so
 * that a flood of notes is one change and pushes out no older one. It keeps at most
 * `DAWG_MEMORY_LIMITS.undoBytes` of text in all, or it cannot be undone.
 *
 * An undo is a change too, made by the person, naming the change it undid (`undoes`). A list shows
 * each change once, the undos of it folded in: undone when an odd number of them stands.
 *
 * `notes.json` (review) is what a look compares the folder with, kept on disk so that a change
 * made while no chat looked (a crash between a batch and its look, the person's editor, another
 * program) is found and kept the next time any chat looks, never taken silently.
 */
import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  DAWG_MEMORY_CHANGE_ID_PATTERN,
  DAWG_MEMORY_LIMITS,
  DawgGroupIdSchema,
  type DawgMemoryChange,
  DawgMemoryChangeIdSchema,
  DawgNoteNameSchema,
  SessionIdSchema,
} from "@dawg/protocol";
import { z } from "zod";
import { errorCode, readSmallFile, replaceFile, utf8 } from "./files.ts";
import type { NotesState } from "./memory-notes.ts";
import { MEMORY } from "./words.ts";

/** A record is small: lines, a title, and a name and two digests for each note. */
const MAX_RECORD_BYTES = 64 * 1024;
/** What notes.json holds: a stamp and a digest for at most `DAWG_MEMORY_LIMITS.notes`. */
const MAX_KNOWN_BYTES = 256 * 1024;
export const KNOWN_FILE = "notes.json";
const RECORD = /^(\d{13})-(c-[0-9a-z]{12})\.json$/;
const BEFORE = /^(c-[0-9a-z]{12})\.before$/;
/** The kept bytes of a change, in base64, with room for the list around them. */
const MAX_BEFORE_BYTES =
  Math.ceil(DAWG_MEMORY_LIMITS.undoBytes / 3) * 4 + 16 * DAWG_MEMORY_LIMITS.notes;
const BeforeSchema = z.array(
  z
    .string()
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .nullable(),
);

/** What a note was before a change, or is after it. */
const SideSchema = z.object({
  /** Its digest (./memory-notes.ts), or "none" when there was no note. */
  digest: z.string().min(1).max(256),
  /**
   * `kept`: its bytes are in `<id>.before` (only ever for the side before); `none`: there was
   * no note; `long`, `other`: a note too long to keep, or no text; `unknown`: a text whose bytes
   * were not known, as when it changed while no chat looked; `beyond` (the side after only, third
   * review): still there, pushed past the first notes, so there is nothing to undo.
   */
  state: z.enum(["kept", "none", "long", "other", "unknown", "beyond"]),
});
export type ChangeSide = z.infer<typeof SideSchema>;

const ItemSchema = z.object({ note: DawgNoteNameSchema, before: SideSchema, after: SideSchema });
export type ChangeItem = z.infer<typeof ItemSchema>;

const StoredChangeSchema = z.object({
  v: z.literal(1),
  id: DawgMemoryChangeIdSchema,
  time: z.number().int().nonnegative(),
  kind: z.enum(["added", "changed", "removed"]),
  line: z.string().max(DAWG_MEMORY_LIMITS.lineCharacters * 4),
  about: z.enum(["line", "note"]),
  was: z
    .string()
    .max(DAWG_MEMORY_LIMITS.lineCharacters * 4)
    .optional(),
  chat: z.object({ sessionId: SessionIdSchema, title: z.string().max(1024).nullable() }).optional(),
  /** Milestone 7: the chat was a member session, in this group chat. */
  group: z.object({ id: DawgGroupIdSchema, name: z.string().max(1024) }).optional(),
  person: z.boolean().optional(),
  outside: z.boolean().optional(),
  /** The turn and the call that made it, for the chat's line. */
  turnId: z.string().max(256).nullable().optional(),
  toolCallId: z.string().max(256).nullable().optional(),
  /** The change this one undid. */
  undoes: DawgMemoryChangeIdSchema.nullable(),
  items: z.array(ItemSchema).min(1).max(DAWG_MEMORY_LIMITS.notes),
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

/** Whether an undo can put a note of a change back: its text was kept, or it was not there. */
export function restorable(item: ChangeItem): boolean {
  if (item.after.state === "beyond") return false;
  return item.before.state === "kept" || item.before.state === "none";
}

/**
 * Why a change, as its last undo leaves it, cannot be undone; null when it can be tried. Review: a
 * change of several notes can be undone while one of them can be put back.
 */
export function cannotUndo(change: StoredChange): string | null {
  const { items } = change;
  if (items.some(restorable)) return null;
  const [blocked] = items;
  if (blocked === undefined) return MEMORY.notKept;
  if (items.every(({ after }) => after.state === "beyond")) return MEMORY.stillThere(items.length);
  if (items.length > 1) return MEMORY.noneKept(items.length);
  if (blocked.before.state === "unknown") return MEMORY.notKept;
  return blocked.before.state === "long"
    ? MEMORY.tooBigToKeep(blocked.note)
    : MEMORY.notText(blocked.note);
}

/** Review: what an undo of a change leaves as it is, in words; null when it puts back every note. */
export function undoLeaves(change: StoredChange): string | null {
  const left = change.items.filter((item) => !restorable(item)).map(({ note }) => note);
  if (left.length === 0 || left.length === change.items.length) return null;
  return MEMORY.undoLeaves(left);
}

/** A folded change as the protocol gives it. */
export function shownChange({ first, last, undone }: FoldedChange): DawgMemoryChange {
  const notes = first.items.map(({ note }) => note);
  return {
    id: first.id,
    time: first.time,
    note: notes[0] as string,
    ...(notes.length > 1 ? { notes } : {}),
    kind: first.kind,
    line: first.line,
    about: first.about,
    ...(first.was === undefined ? {} : { was: first.was }),
    ...(first.chat === undefined ? {} : { chat: first.chat }),
    ...(first.group === undefined ? {} : { group: first.group }),
    ...(first.person === true ? { person: true } : {}),
    ...(first.outside === true ? { outside: true } : {}),
    undone,
    cannotUndo: cannotUndo(last),
    ...(undoLeaves(last) === null ? {} : { undoLeaves: undoLeaves(last) }),
  };
}

/** What notes.json keeps of a note: enough to compare, nothing to undo with. */
const KnownNoteSchema = z.object({
  stamp: z.string().max(256),
  kind: z.enum(["text", "long", "other"]),
  digest: z.string().min(1).max(256),
});
const KnownSchema = z.object({
  v: z.literal(1),
  notes: z.record(DawgNoteNameSchema, KnownNoteSchema),
  /** Third review: notes pushed past the first ones, as they were then; the newest kept. */
  beyond: z.record(DawgNoteNameSchema, KnownNoteSchema).optional(),
});

/** What is known of a dawg's notes: the first ones, and those pushed past them. */
export interface KnownNotes {
  notes: NotesState;
  beyond: NotesState;
}

/** The changes of one dawg. Reading takes no lock; nothing here is trusted to be whole. */
export class ChangeStore {
  readonly folder: string;

  constructor(folder: string) {
    this.folder = folder;
  }

  /**
   * Keeps a change, with each note's bytes before it where they are kept (null otherwise). The
   * folder must have been made, and be what it claims to be, by the caller.
   */
  async add(change: StoredChange, before: readonly (Buffer | null)[]): Promise<void> {
    // Review: a record is checked as it would be read, so none is written that reads as nothing.
    StoredChangeSchema.parse(change);
    // One file for every note of the change, so a change of many notes is saved at once.
    if (before.some((bytes) => bytes !== null)) {
      const kept = before.map((bytes) => (bytes === null ? null : bytes.toString("base64")));
      await replaceFile(path.join(this.folder, `${change.id}.before`), JSON.stringify(kept));
    }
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

  /** The bytes kept of a change's n-th note before it; null when there are none to read. */
  async before(id: string, n: number): Promise<Buffer | null> {
    if (!DAWG_MEMORY_CHANGE_ID_PATTERN.test(id)) return null;
    const read = await readSmallFile(path.join(this.folder, `${id}.before`), MAX_BEFORE_BYTES);
    if (read.kind !== "ok") return null;
    try {
      const parsed = BeforeSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
      const kept = parsed.success ? parsed.data[n] : null;
      return kept == null ? null : Buffer.from(kept, "base64");
    } catch {
      return null;
    }
  }

  /** The notes as last known, with no bytes; null when there is no such file, or a broken one. */
  async known(): Promise<KnownNotes | null> {
    const read = await readSmallFile(path.join(this.folder, KNOWN_FILE), MAX_KNOWN_BYTES);
    if (read.kind !== "ok") return null;
    try {
      const parsed = KnownSchema.safeParse(JSON.parse(utf8(read.bytes) ?? ""));
      if (!parsed.success) return null;
      const states = (notes: Record<string, z.infer<typeof KnownNoteSchema>> = {}) =>
        new Map(Object.entries(notes).map(([name, note]) => [name, { ...note, bytes: null }]));
      return { notes: states(parsed.data.notes), beyond: states(parsed.data.beyond) };
    } catch {
      return null;
    }
  }

  /** Keeps what is known of the notes, for the next look in any process. */
  async keepKnown({ notes, beyond }: KnownNotes): Promise<void> {
    const plain = (states: NotesState) =>
      Object.fromEntries(
        [...states].map(([name, { stamp, kind, digest }]) => [name, { stamp, kind, digest }]),
      );
    await replaceFile(
      path.join(this.folder, KNOWN_FILE),
      `${JSON.stringify({ v: 1, notes: plain(notes), beyond: plain(beyond) })}\n`,
    );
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
    if (old.length === 0) return;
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
