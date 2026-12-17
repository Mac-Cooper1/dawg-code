/**
 * Dawgs (Phase 6, milestone 1): long-lived helpers, each with a name, a handle, a role, its own
 * instructions and its own folder under the data root (docs/specs/phase-6-dawgs.md). Additive to
 * protocol version 3: eight methods and two events, all new. Milestone 2 adds its chats: two
 * methods, and `dawg` on a session's summary.
 *
 * - The methods change records on disk, which other processes change too (`dawg dawgs` in a
 *   terminal while the app is open). `dawg.watch` answers with the list, then sends this
 *   connection `dawg.updated` and `dawg.removed` until it closes, whoever made the change.
 * - These are the first events with no session. They carry a `dawgId` in place of a `sessionId`
 *   (events.ts, `isSessionEvent`), and a connection that never called `dawg.watch` gets none.
 * - A record this engine cannot read (made by a newer dawg-code, or broken) is still in the list,
 *   under `unreadable`: it can be deleted, and nothing else.
 *
 * The limits and the handle's rules are here, not in the engine, so the app's form and the command
 * line count as the engine does. What a person reads about them is the engine's (dawgs/words.ts).
 */
import { z } from "zod";
import {
  EffortSchema,
  PermissionModeSchema,
  SessionIdSchema,
  SessionSummarySchema,
  TimestampSchema,
} from "./common.ts";
import { DawgRunBudgetsChangeSchema, DawgRunBudgetsSchema } from "./dawg-budgets.ts";
import { DawgGroupListResultSchema } from "./dawg-groups.ts";
import { DawgHandoffGrantSchema } from "./dawg-handoffs.ts";
import { SubagentColorSchema } from "./subagents.ts";
import { hiddenCharacter } from "./visible-text.ts";

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** Every limit on a dawg's record, for the engine, the command line and the app alike. */
export const DAWG_LIMITS = {
  /** Dawgs in one data root, those that cannot be read included. */
  dawgs: 24,
  /** Characters as a person counts them (`checkDawgLine`). */
  nameCharacters: 64,
  roleCharacters: 48,
  descriptionCharacters: 200,
  /** A handle is plain ASCII, so these are bytes too. */
  handleCharacters: 32,
  /** `INSTRUCTIONS.md`, in bytes of UTF-8. */
  instructionsBytes: 32 * 1024,
  /** Entries in a list of tools or of skills, and the length of one name in it. */
  listEntries: 200,
  listEntryCharacters: 200,
} as const;

// ---------------------------------------------------------------------------------------------
// A dawg
// ---------------------------------------------------------------------------------------------

/** "d-" and eight characters. The name of the dawg's folder, never used again. */
export const DAWG_ID_PATTERN = /^d-[0-9a-z]{8}$/;
export const DawgIdSchema = z.string().regex(DAWG_ID_PATTERN);

/** How a dawg is addressed, without the "@". `dawgHandleProblem` has the words no one may take. */
export const DAWG_HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** Handles that mean something else in a message: everyone in a group chat, and the person. */
export const RESERVED_DAWG_HANDLES: readonly string[] = ["all", "you"];

/**
 * A dawg's permission mode. Never `bypassPermissions`: a dawg works on text from outside with
 * nobody watching.
 */
export const DawgModeSchema = PermissionModeSchema.exclude(["bypassPermissions"]);
export type DawgMode = z.infer<typeof DawgModeSchema>;

/**
 * The drawings that come with dawg-code: `mark`, the app's own (shown as the bulldog), and since
 * milestone 4 one head for each of these breeds.
 */
export const DAWG_DRAWINGS = [
  "mark",
  "bulldog",
  "hound",
  "shepherd",
  "terrier",
  "poodle",
  "spaniel",
  "husky",
  "dachshund",
] as const;
export type DawgDrawing = (typeof DAWG_DRAWINGS)[number];

/**
 * A drawing in one of the eight subagent colours. `drawing` is a name rather than an enum, so a
 * newer engine can send one more: a client shows a name it does not know as `mark`.
 */
export const DawgDrawingSchema = z.object({
  kind: z.literal("drawing"),
  drawing: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/),
  color: SubagentColorSchema,
});

/** `image`: a picture the person chose, kept in the dawg's folder (`dawg.picture`, dawg-tab.ts). */
export const DawgPictureSchema = z.discriminatedUnion("kind", [
  DawgDrawingSchema,
  z.object({
    kind: z.literal("image"),
    /** Added (milestone 4): tells one image from another, so a client knows when to ask again. */
    id: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .optional(),
  }),
]);
export type DawgPicture = z.infer<typeof DawgPictureSchema>;

/** A picture as a client sets it: one of the drawings this version has. */
export const DawgPictureInputSchema = DawgDrawingSchema.extend({ drawing: z.enum(DAWG_DRAWINGS) });
export type DawgPictureInput = z.infer<typeof DawgPictureInputSchema>;

/** Every tool or skill a session has, or only the ones named. It only ever takes away. */
export const DawgListSchema = z.union([z.literal("all"), z.array(z.string())]);
export type DawgList = z.infer<typeof DawgListSchema>;

/**
 * What a dawg is doing. Every state the roster will show is named now, since one added later
 * would break older clients. The last three come with work nobody watches (milestone 12).
 *
 * - working: a chat with it is at work;
 * - needs-you: a chat waits on the person;
 * - finished: work nobody watched has ended, and its report has not been read;
 * - failed: the same, ended by an error;
 * - waiting-for-model: it has work, and the model is busy with someone else's.
 */
export const DawgStateSchema = z.enum([
  "resting",
  "working",
  "needs-you",
  "paused",
  "waiting-for-model",
  "finished",
  "failed",
]);
export type DawgState = z.infer<typeof DawgStateSchema>;

/** One dawg, as the list, the events and `dawg.get` give it. Its instructions are `dawg.get`'s. */
export const DawgSchema = z.object({
  id: DawgIdSchema,
  /** "rex": unique, lower case, without the "@". */
  handle: z.string(),
  name: z.string(),
  /** What it is for, in a few words: "Researcher". Free text: it gives no power. */
  role: z.string(),
  /** One or two sentences on what it does and when to ask it. */
  description: z.string(),
  picture: DawgPictureSchema,
  state: DawgStateSchema,
  /**
   * One line about the state, for a person: what it is doing ("Reading notes.md"), or what it
   * needs, worded to follow "Needs you: " ("run a command").
   */
  stateDetail: z.string().nullable(),
  /**
   * Its mode, and that of every chat with it. `session.setMode` on a chat changes this, so it
   * reaches the dawg's other open chats (as `session.updated`) and those opened later. Only a chat
   * that planned by itself is in plan mode alone, until its plan is answered.
   */
  mode: DawgModeSchema,
  tools: DawgListSchema,
  skills: DawgListSchema,
  /** Null: the main model, as for every dawg unless the person chose another. */
  model: z.string().nullable(),
  /** Null: the model's default. */
  effort: EffortSchema.nullable(),
  /** True: nothing starts by itself, and no teammate can hand it work. */
  paused: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /**
   * Added (milestone 15, dawg-jobs.ts): when the first of its jobs that is not paused is due next,
   * as this engine last read them. Absent when it has none, or from an older engine.
   */
  nextJobAt: TimestampSchema.optional(),
});
export type Dawg = z.infer<typeof DawgSchema>;

/** A dawg's folder whose record this engine cannot use. Nothing in it is changed. */
export const UnreadableDawgSchema = z.object({
  id: DawgIdSchema,
  /** newer: made by a newer dawg-code. broken: not a record dawg-code wrote, or damaged. */
  problem: z.enum(["newer", "broken"]),
  /** For a person, in full: what is wrong, and what can be done. */
  message: z.string(),
  /** Its name and handle where they can still be told, for a person to know it by. */
  name: z.string().nullable(),
  handle: z.string().nullable(),
});
export type UnreadableDawg = z.infer<typeof UnreadableDawgSchema>;

/** Every dawg, in the order they were made, and the folders that cannot be read. */
export const DawgListResultSchema = z.object({
  dawgs: z.array(DawgSchema),
  unreadable: z.array(UnreadableDawgSchema),
});
export type DawgListResult = z.infer<typeof DawgListResultSchema>;

/** A role that comes with dawg-code: a start for a new dawg, which keeps no link to it. */
export const DawgStartingRoleSchema = z.object({
  /** "researcher": what `from` and `--from` take. */
  id: z.string().min(1),
  role: z.string(),
  description: z.string(),
  instructions: z.string(),
  tools: DawgListSchema,
  /** Added (milestone 4): its drawing, and the colour it has while no dawg has that one. */
  picture: DawgDrawingSchema.optional(),
  /** Added (milestone 4): names to suggest, the first that is free. */
  names: z.array(z.string()).optional(),
});
export type DawgStartingRole = z.infer<typeof DawgStartingRoleSchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

/**
 * What a new dawg starts from. A copy takes the other dawg's role, description, instructions,
 * tools and skills, and nothing else.
 */
export const DawgFromSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("startingRole"), id: z.string().min(1) }),
  z.object({ kind: z.literal("dawg"), dawgId: DawgIdSchema }),
]);
export type DawgFrom = z.infer<typeof DawgFromSchema>;

export const DawgListMethod = { params: z.object({}), result: DawgListResultSchema };

/**
 * Answers as `dawg.list`, and from then on this connection gets the roster's events. Nothing that
 * happens after the list was read is missed, and the events come after the answer. Asking again
 * gives a fresh list, and no event twice.
 */
export const DawgWatchMethod = {
  params: z.object({}),
  result: DawgListResultSchema.extend({
    /**
     * The `seq` of the last event of each dawg that the list already holds; a dawg with no event
     * yet is left out. For a client that may handle an event before this answer: one numbered no
     * higher is older than the list.
     */
    lastSeqs: z.record(DawgIdSchema, z.number().int().positive()),
    /**
     * Added (milestone 7): the group chats, as `dawg.group.list` gives them, and the `seq` of the
     * last event of each that the list already holds. Absent from an older engine.
     */
    groups: DawgGroupListResultSchema.optional(),
    groupLastSeqs: z.record(z.string(), z.number().int().positive()).optional(),
  }),
};

const DawgIdParamsSchema = z.object({ dawgId: DawgIdSchema });
const DawgResultSchema = z.object({ dawg: DawgSchema });

/**
 * Added (milestone 3): what a dawg may touch beside its own folder, as only the person grants it
 * (`dawg.grant`, dawg-grants.ts). A folder is kept by its real path.
 */
export const DawgGrantsSchema = z.object({
  folders: z.array(
    z.object({
      path: z.string(),
      access: z.enum(["read", "write"]),
      /** For a person: why it grants nothing now (gone, or a link). Null while it works. */
      broken: z.string().nullable(),
    }),
  ),
  /** Hosts its commands may reach, and WebFetch without asking: `example.com`, `*.example.com`. */
  hosts: z.array(z.string()),
  /** The person's MCP servers it may use, by name. They run outside the sandbox, as the person. */
  mcp: z.array(z.string()),
  /**
   * Added (milestone 6): the teammates it may hand work to, by id, or every one. Absent from an
   * older engine.
   */
  dawgs: DawgHandoffGrantSchema.optional(),
});
export type DawgGrants = z.infer<typeof DawgGrantsSchema>;

export const DawgGetMethod = {
  params: DawgIdParamsSchema,
  result: z.object({
    dawg: DawgSchema,
    /** `INSTRUCTIONS.md`. Empty when there are none, or when they cannot be read. */
    instructions: z.string(),
    /** For a person: why the instructions cannot be read. Null when nothing is wrong. */
    instructionsProblem: z.string().nullable(),
    /** Added (milestone 3): its grants. Absent from an older engine. */
    grants: DawgGrantsSchema.optional(),
    /**
     * Added (milestone 12): the limits on its runs it has of its own; one left out is the Dawgs
     * settings' default. Absent from an older engine.
     */
    budgets: DawgRunBudgetsSchema.optional(),
  }),
};

/**
 * Makes a dawg. `role` and `description` are required unless `from` supplies them; what is given
 * here wins over what `from` supplies. It starts in `default` mode, with no grants.
 */
export const DawgCreateMethod = {
  params: z.object({
    name: z.string(),
    role: z.string().optional(),
    description: z.string().optional(),
    from: DawgFromSchema.optional(),
    /** Made from the name when absent. One given must be free. */
    handle: z.string().optional(),
    instructions: z.string().optional(),
    /**
     * Absent: the starting role's drawing, in its colour while no dawg has that one; else the
     * drawing `mark`, in the colour fewest dawgs have.
     */
    picture: DawgPictureInputSchema.optional(),
    tools: DawgListSchema.optional(),
    skills: DawgListSchema.optional(),
    effort: EffortSchema.nullable().optional(),
    model: z.string().min(1).nullable().optional(),
  }),
  result: DawgResultSchema,
};

/** Changes the fields given and leaves the others as they are. */
export const DawgUpdateMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    name: z.string().optional(),
    handle: z.string().optional(),
    role: z.string().optional(),
    description: z.string().optional(),
    picture: DawgPictureInputSchema.optional(),
    tools: DawgListSchema.optional(),
    skills: DawgListSchema.optional(),
    effort: EffortSchema.nullable().optional(),
    model: z.string().min(1).nullable().optional(),
    mode: DawgModeSchema.optional(),
    paused: z.boolean().optional(),
    /** Added (milestone 12): limits of its own on its runs; null puts one back to the default. */
    budgets: DawgRunBudgetsChangeSchema.optional(),
  }),
  result: DawgResultSchema,
};

/** Replaces the whole text. Empty text leaves the dawg with none. */
export const DawgSetInstructionsMethod = {
  params: z.object({ dawgId: DawgIdSchema, instructions: z.string() }),
  result: DawgResultSchema,
};

/**
 * Deletes a dawg's whole folder, for good, or to the Trash where the engine was given one to use
 * (the app's was). Works on one that cannot be read, too.
 */
export const DawgDeleteMethod = {
  params: DawgIdParamsSchema.extend({
    /**
     * Added (milestone 4): removes the folder as the command line does, where the engine would
     * move it to the Trash. For after the Trash could not take it (`dawgNotTrashed`).
     */
    forGood: z.boolean().optional(),
  }),
  result: z.object({}),
};

export const DawgStartingRolesMethod = {
  params: z.object({}),
  result: z.object({ roles: z.array(DawgStartingRoleSchema) }),
};

// ---------------------------------------------------------------------------------------------
// Chats (milestone 2)
// ---------------------------------------------------------------------------------------------

/**
 * Which chat with a dawg. A chat is a session that belongs to a dawg, so once it is open every
 * `session.*` method works on it. Its main chat is made the first time it is opened, and again
 * when its file is gone.
 */
export const DawgChatChoiceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("main") }),
  /** Another chat beside the main one. */
  z.object({ kind: z.literal("new") }),
  /** One that `dawg.chats` listed. */
  z.object({ kind: z.literal("saved"), sessionId: SessionIdSchema }),
]);
export type DawgChatChoice = z.infer<typeof DawgChatChoiceSchema>;

/**
 * Opens a chat on this connection and answers as `session.resume` does. `session.resume` with a
 * chat's id opens the same chat as the same dawg's; `session.create` never makes one, and
 * `session.fork` of one makes another chat of its dawg. What `/clear` or a rewind of the main chat
 * opens is the main chat from then on.
 */
export const DawgOpenChatParamsSchema = z.object({
  dawgId: DawgIdSchema,
  /** Absent: the main chat. */
  chat: DawgChatChoiceSchema.optional(),
});

/**
 * A dawg's chats, newest activity first. `dawg.main` marks the main one; it is missing until it
 * was opened once. A `title` is the chat's own, or the start of its first message while it has
 * none, and null only when nothing has been said in it.
 */
export const DawgChatsMethod = {
  params: z.object({
    dawgId: DawgIdSchema,
    /** Archived ones too (the main chat always is). Default false. */
    includeArchived: z.boolean().optional(),
  }),
  result: z.object({ chats: z.array(SessionSummarySchema) }),
};

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

/** Fields every event about a dawg carries, in place of a session's (events.ts). */
export const DawgEventBaseSchema = z.object({
  dawgId: DawgIdSchema,
  /** Grows by one per event of this dawg while the engine runs. Not kept across restarts. */
  seq: z.number().int().positive(),
  time: TimestampSchema,
});

/**
 * A dawg was made, or anything about it changed, its instructions included (`dawg.get` has them).
 * Exactly one of `dawg` and `unreadable` is set: what the dawg is now.
 */
export const DawgUpdatedEventSchema = DawgEventBaseSchema.extend({
  dawg: DawgSchema.nullable(),
  unreadable: UnreadableDawgSchema.nullable(),
});

/** A dawg's folder is gone. */
export const DawgRemovedEventSchema = DawgEventBaseSchema.extend({});

// ---------------------------------------------------------------------------------------------
// The rules of a line and a handle, shared by every client. Not messages.
// ---------------------------------------------------------------------------------------------

/** What is wrong with a name, a role or a description. Data: the words are the engine's. */
export type DawgLineProblem =
  | { kind: "empty" }
  | { kind: "too-long"; characters: number; max: number }
  /** `before`: the line up to the character, which hides nothing itself. */
  | { kind: "hidden"; character: string; before: string }
  /** More marks on one letter than any script uses, which draw over the lines around. */
  | { kind: "marks"; before: string }
  /**
   * Review: one character, as a person counts, built from more parts than any script or emoji
   * needs (`MAX_CHARACTER_PARTS`), so that a line of a few characters could be endless.
   */
  | { kind: "dense"; before: string };

/** The most code points in one character: an emoji family or a stacked script needs fewer. */
export const MAX_CHARACTER_PARTS = 16;

/** What shows nothing on its own: white space, the blank Braille pattern, marks with no base. */
const BLANK = /[\p{White_Space}\u2800\p{M}]/gu;

/** More than any script stacks on one letter. */
const MARKS = /\p{M}{9,}/u;

/**
 * An emoji of the set Unicode recommends, whole. Many hold a variation selector or a joiner, which
 * are part of that one picture there and hide text anywhere else. Built from text: the compiler's
 * target is older than the `v` flag, which every runtime here has.
 */
// biome-ignore lint/complexity/useRegexLiterals: the literal needs a newer compiler target.
const EMOJI = new RegExp("\\p{RGI_Emoji}", "gv");

/**
 * The first hidden character of a line, none of an emoji's own counted. Each emoji is covered by as
 * many plain characters, so the places in the line stay what they are.
 */
function hiddenInLine(line: string): { character: string; index: number } | null {
  const covered = line.replace(EMOJI, (emoji) => "_".repeat(emoji.length));
  return hiddenCharacter(covered, { oneLine: true });
}

let graphemes: Intl.Segmenter | null = null;

/** Characters as a person counts them: an accented letter, a flag or any emoji is one. */
export function countCharacters(text: string): number {
  graphemes ??= new Intl.Segmenter("en", { granularity: "grapheme" });
  let count = 0;
  for (const _ of graphemes.segment(text)) count += 1;
  return count;
}

/** A one-line field, trimmed, or what is wrong with it. */
export function checkDawgLine(
  text: string,
  max: number,
): { ok: true; line: string } | { ok: false; problem: DawgLineProblem } {
  const line = text.trim();
  // Review: a line of nothing that shows is as good as an empty one.
  if (line.replace(BLANK, "") === "") return { ok: false, problem: { kind: "empty" } };
  // Far over in any script: not worth counting by the character.
  if (line.length > max * 32) {
    return { ok: false, problem: { kind: "too-long", characters: line.length, max } };
  }
  const hidden = hiddenInLine(line);
  if (hidden !== null) {
    const { character, index } = hidden;
    return { ok: false, problem: { kind: "hidden", character, before: line.slice(0, index) } };
  }
  const marks = MARKS.exec(line);
  if (marks !== null) {
    return { ok: false, problem: { kind: "marks", before: line.slice(0, marks.index) } };
  }
  graphemes ??= new Intl.Segmenter("en", { granularity: "grapheme" });
  let characters = 0;
  for (const { segment, index } of graphemes.segment(line)) {
    characters += 1;
    if (segment.length > MAX_CHARACTER_PARTS && [...segment].length > MAX_CHARACTER_PARTS) {
      return { ok: false, problem: { kind: "dense", before: line.slice(0, index) } };
    }
  }
  if (characters > max) return { ok: false, problem: { kind: "too-long", characters, max } };
  return { ok: true, line };
}

/** A handle as it is stored, from one as a person writes it: "@Rex" is "rex". */
export function writtenDawgHandle(text: string): string {
  return text
    .trim()
    .replace(/^@/, "")
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** What is wrong with a handle (as `writtenDawgHandle` gives it), or null. */
export function dawgHandleProblem(handle: string): "form" | "reserved" | null {
  if (!DAWG_HANDLE_PATTERN.test(handle)) return "form";
  // Review: nor one shaped like an id, which `@` would make another dawg's.
  if (DAWG_ID_PATTERN.test(handle)) return "reserved";
  return RESERVED_DAWG_HANDLES.includes(handle) ? "reserved" : null;
}

/**
 * The handle a name gives: accents and emoji dropped, everything else that is not a letter or a
 * digit a single hyphen, cut to fit, "dawg" when nothing is left, then "-2", "-3" and so on while taken.
 */
export function dawgHandleFromName(name: string, taken: ReadonlySet<string>): string {
  const max = DAWG_LIMITS.handleCharacters;
  const cut = (text: string, length: number) => text.slice(0, length).replace(/-+$/, "");
  const plain = name
    // First: some, such as the key "1", would leave a letter or a digit behind.
    .replace(EMOJI, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "");
  const base = cut(plain, max) || "dawg";
  const free = (handle: string) => dawgHandleProblem(handle) === null && !taken.has(handle);
  if (free(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const handle = `${cut(base, max - suffix.length)}${suffix}`;
    if (free(handle)) return handle;
  }
}
