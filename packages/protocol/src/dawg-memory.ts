/**
 * A dawg's memory in the Dawgs tab (Phase 6, milestone 5): what the Memory view shows and edits,
 * the changes a chat made to it, and undoing them. Additive to protocol version 3, beside
 * dawgs.ts.
 *
 * - A dawg's memory folder holds `MEMORY.md` (the index every chat's prompt shows), topic files,
 *   and `log/<date>.md`, a log dawg-code writes and nobody edits. A note is a file directly in the
 *   folder, named by its name there.
 * - Each change a chat makes to a note, however it made it, is kept as a `DawgMemoryChange`, beside
 *   the memory folder where the dawg's own tools cannot reach it. So are the person's edits and
 *   undos. The last `DAWG_MEMORY_LIMITS.changes` are kept.
 * - Undoing a change puts the note back to the text before it, only while the note is still what
 *   that change left. Undoing it again undoes the undo. A change is shown once, with whether it is
 *   undone now; the undos themselves are not listed apart.
 * - A chat says what it remembered in its transcript: `memory.changed`, stored and replayed like
 *   `subagent.updated`, the latest per change `id` being its state.
 * - A connection that called `dawg.watch` hears `dawg.memoryChanged` when a dawg's notes or changes
 *   did, so an open Memory view follows a chat.
 * - `ABOUT.md`, beside the dawgs, is what the person says about themselves to every dawg. Only the
 *   person writes it (`dawg.setAbout`).
 *
 * A write names the version of the text the person started from (`version`, as a read gave it),
 * and a note that changed since is not written over: the answer has the text it has now.
 */
import { z } from "zod";
import { SessionIdSchema, TimestampSchema } from "./common.ts";
import { DawgGroupIdSchema } from "./dawg-group-fields.ts";
import { DawgIdSchema } from "./dawgs.ts";
import { hiddenCharacter } from "./visible-text.ts";

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

export const DAWG_MEMORY_LIMITS = {
  /** Changes kept for one dawg: the newest. */
  changes: 200,
  /** Text kept to undo one change, in bytes of UTF-8. A change of a longer note cannot be undone. */
  undoBytes: 64 * 1024,
  /** A note or a day of the log as the Memory view reads and writes it, in bytes of UTF-8. */
  noteBytes: 256 * 1024,
  /** `ABOUT.md`, as a chat reads it. */
  aboutBytes: 8 * 1024,
  /** Notes listed; any more are counted. */
  notes: 100,
  /** Days of the log listed, newest first. */
  days: 366,
  /** A note's name, in characters. */
  nameCharacters: 128,
  /** The line a change is shown as, in characters. */
  lineCharacters: 300,
} as const;

/** The index's name in the memory folder. */
export const DAWG_MEMORY_INDEX = "MEMORY.md";

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

/**
 * Whether a name can be a note's: one name in the folder (no `/`), not hidden (no leading `.`),
 * with nothing in it that hides or reorders text. Files with other names are counted, not shown.
 */
export function isDawgNoteName(name: string): boolean {
  return (
    name.length > 0 &&
    [...name].length <= DAWG_MEMORY_LIMITS.nameCharacters &&
    !name.startsWith(".") &&
    !/[/\\]/.test(name) &&
    name.trim() === name &&
    hiddenCharacter(name, { oneLine: true }) === null
  );
}

export const DawgNoteNameSchema = z
  .string()
  .min(1)
  .max(DAWG_MEMORY_LIMITS.nameCharacters * 2)
  .refine(isDawgNoteName, { message: "Not the name of a note" });

/** A day of the log, as its file is named: the local date. */
export const DawgMemoryDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** "c-" and twelve characters. */
export const DAWG_MEMORY_CHANGE_ID_PATTERN = /^c-[0-9a-z]{12}$/;
export const DawgMemoryChangeIdSchema = z.string().regex(DAWG_MEMORY_CHANGE_ID_PATTERN);

/** Tells one state of a text from another: a digest, or `none` for a note that is not there. */
export const DawgMemoryVersionSchema = z.string().min(1).max(128);

// ---------------------------------------------------------------------------------------------
// A change
// ---------------------------------------------------------------------------------------------

/**
 * One change to a note. `line` is the engine's words for it: the line added, changed or removed
 * when that is all that changed in the index, else the note's name ("release-notes.md changed").
 */
export const DawgMemoryChangeSchema = z.object({
  id: DawgMemoryChangeIdSchema,
  time: TimestampSchema,
  /** The note, by its name in the memory folder; the first of `notes` when there are several. */
  note: DawgNoteNameSchema,
  /**
   * Review: every note it changed, when it changed more than one. A look that finds many notes
   * changed at once keeps them as one change, undone together.
   */
  notes: z.array(DawgNoteNameSchema).max(DAWG_MEMORY_LIMITS.notes).optional(),
  kind: z.enum(["added", "changed", "removed"]),
  line: z.string().max(DAWG_MEMORY_LIMITS.lineCharacters * 4),
  /**
   * What `line` is: a line of the index, which `kind` says was added, changed or removed; or the
   * whole note named and what happened to it, in the engine's words.
   */
  about: z.enum(["line", "note"]),
  /** Third review: for a line of the index that was changed, the line before, in the same words. */
  was: z
    .string()
    .max(DAWG_MEMORY_LIMITS.lineCharacters * 4)
    .optional(),
  /**
   * Where it was made: a chat of the dawg, by its title then (null while it had none). Absent with
   * `person`. Later milestones add other places, each as a field of its own.
   */
  chat: z.object({ sessionId: SessionIdSchema, title: z.string().nullable() }).optional(),
  /**
   * Added (milestone 7): the chat was the dawg's session in a group chat, named here: the change
   * was made in a group chat. Only with `chat`.
   */
  group: z.object({ id: DawgGroupIdSchema, name: z.string() }).optional(),
  /** Made by the person: an edit in the Memory view. */
  person: z.boolean().optional(),
  /**
   * Review: made outside any chat dawg-code can name: by another program, the person's own
   * editor, or work started while two chats of the dawg were at work. Never true with `chat`.
   */
  outside: z.boolean().optional(),
  /** An undo of it stands now: the note was put back to its text before. */
  undone: z.boolean(),
  /**
   * Why it cannot be undone, or put back after an undo, in the engine's words: the text kept for
   * it was too long, or the note was no text. Null when `dawg.memory.undo` can try.
   */
  cannotUndo: z.string().nullable(),
  /**
   * Review: what an undo of it would leave as it is, in the engine's words: notes of a change of
   * several whose text was too long to keep. Absent when an undo puts back every note.
   */
  undoLeaves: z.string().nullable().optional(),
});
export type DawgMemoryChange = z.infer<typeof DawgMemoryChangeSchema>;

/** A note as the view lists it. */
export const DawgNoteInfoSchema = z.object({
  name: DawgNoteNameSchema,
  bytes: z.number().int().nonnegative(),
});
export type DawgNoteInfo = z.infer<typeof DawgNoteInfoSchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

/** What the Memory view lists of one dawg. */
export const DawgMemoryMethod = {
  params: z.object({ dawgId: DawgIdSchema }),
  result: z.object({
    /** `MEMORY.md`; null while there is none. */
    index: DawgNoteInfoSchema.nullable(),
    /** The topic files, by name. */
    notes: z.array(DawgNoteInfoSchema).max(DAWG_MEMORY_LIMITS.notes),
    /** Files in the folder that are not listed: past the limit, or with names that cannot be. */
    unlisted: z.number().int().nonnegative(),
    /** The days of the log, newest first. */
    days: z.array(DawgMemoryDaySchema).max(DAWG_MEMORY_LIMITS.days),
    /** Its changes, newest first, undos folded into the changes they undid. */
    changes: z.array(DawgMemoryChangeSchema).max(DAWG_MEMORY_LIMITS.changes),
    /** For a person: why the memory folder cannot be used. Null when it can. */
    problem: z.string().nullable(),
  }),
};

/** A page of the Memory view: a note, or a day of the log. */
export const DawgMemoryPageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("note"), name: DawgNoteNameSchema }),
  z.object({ kind: z.literal("day"), day: DawgMemoryDaySchema }),
]);
export type DawgMemoryPage = z.infer<typeof DawgMemoryPageSchema>;

const TextReadSchema = z.object({
  /** Null when there is no such file yet, or it cannot be read (`problem` says why). */
  text: z.string().nullable(),
  version: DawgMemoryVersionSchema,
  /** For a person: why it cannot be read or written here. Null when it can. */
  problem: z.string().nullable(),
});

export const DawgMemoryReadMethod = {
  params: z.object({ dawgId: DawgIdSchema, page: DawgMemoryPageSchema }),
  result: TextReadSchema,
};

/**
 * Writes a note as the person's change. Not when it changed since `version`: then `written` is
 * false and `text` and `version` are what it is now. The log cannot be written.
 */
export const DawgMemoryWriteMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    name: DawgNoteNameSchema,
    text: z.string().max(DAWG_MEMORY_LIMITS.noteBytes),
    version: DawgMemoryVersionSchema,
  }),
  result: z.object({
    written: z.boolean(),
    text: z.string().nullable(),
    version: DawgMemoryVersionSchema,
    /** The change it made; null when nothing was written, or the text was the same. */
    change: DawgMemoryChangeSchema.nullable(),
  }),
};

/**
 * Undoes a change, or puts back what an undo of it took away. Refused in words (`InvalidState`)
 * when the note is no longer what the change left, or when the change is no longer in the state
 * the person saw (`undone`), so two clicks or two windows never put back what one undid.
 */
export const DawgMemoryUndoMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    changeId: DawgMemoryChangeIdSchema,
    /** The change as the person saw it: false to undo it, true to put it back. */
    undone: z.boolean(),
  }),
  result: z.object({ change: DawgMemoryChangeSchema }),
};

/** `ABOUT.md`: what the person says about themselves to every dawg. */
export const DawgAboutMethod = { params: z.object({}), result: TextReadSchema };

/** Writes `ABOUT.md`, as `dawg.memory.write` writes a note. */
export const DawgSetAboutMethod = {
  params: z.object({
    text: z.string().max(DAWG_MEMORY_LIMITS.aboutBytes),
    version: DawgMemoryVersionSchema,
  }),
  result: z.object({
    written: z.boolean(),
    text: z.string().nullable(),
    version: DawgMemoryVersionSchema,
  }),
};

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

/**
 * A chat's dawg remembered something in this chat, or a change made here was undone or put back.
 * Stored and replayed; the latest event for a change's `id` is its state. The common fields are
 * written out here rather than taken from events.ts, which imports this file.
 */
export const MemoryChangedEventSchema = z.object({
  sessionId: SessionIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
  /** The turn that made it, or null for a change told when the chat opened. */
  turnId: z.string().min(1).nullable(),
  /** The call that made it, when one call alone did. */
  toolCallId: z.string().min(1).nullable(),
  dawgId: DawgIdSchema,
  change: DawgMemoryChangeSchema,
});

/** A roster event (`dawg.watch`): a dawg's notes or its changes changed. `dawg.memory` has them. */
export const DawgMemoryChangedEventSchema = z.object({
  dawgId: DawgIdSchema,
  seq: z.number().int().positive(),
  time: TimestampSchema,
});
