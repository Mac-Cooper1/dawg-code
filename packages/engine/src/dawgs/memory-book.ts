/**
 * A dawg's memory as the person sees and corrects it (Phase 6, milestone 5): the Memory view's
 * methods, the changes its chats make, and undo. One per engine, beside its chats (./chats.ts).
 *
 * - A chat compares its dawg's notes around each batch of calls that may have written them
 *   (./role.ts) and gives what changed to `fromChat`, which keeps it (./memory-changes.ts), says it
 *   in the chat's transcript (`memory.changed`) and tells the roster's watchers.
 * - The person's edits and undos are changes too, made by the person. The chats open here are
 *   told what a note is now after one, so they never take the person's change for their own.
 * - Undo puts back the bytes before a change only while the note is still what the change left,
 *   and is refused in words otherwise. The chat the change was made in hears of it at once when it
 *   is open here, and when it opens again otherwise (`madeIn`).
 * - Work on one dawg's memory goes one step after another in this process. Another process may
 *   write meanwhile: a note is compared just before it is written over, and a change of the other's
 *   that slips between is written over as an editor would.
 */
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  DAWG_MEMORY_INDEX,
  DAWG_MEMORY_LIMITS,
  type DawgMemoryChange,
  type DawgMemoryPage,
  type MethodResult,
  visibleLine,
} from "@dawg/protocol";
import { readSmallFile, replaceFile, textOf } from "./files.ts";
import { CHANGES_DIR, isItself, LOG_DIR, MEMORY_DIR, madeFolder } from "./folders.ts";
import {
  type ChangeSide,
  ChangeStore,
  chainOf,
  foldChanges,
  newChangeId,
  type StoredChange,
  shownChange,
} from "./memory-changes.ts";
import {
  describeChange,
  digestOfBytes,
  lookAtNote,
  NO_NOTE,
  type NoteChange,
  type NoteState,
  noteNames,
} from "./memory-notes.ts";
import { ABOUT_FILE } from "./role.ts";
import type { DawgRoster } from "./roster.ts";
import { DawgError } from "./store.ts";
import { CHAT, MEMORY } from "./words.ts";

/** ABOUT.md is read this far to tell its version; a chat reads its first 8 KB. */
const MAX_ABOUT_READ = 1024 * 1024;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/;

const refused = (message: string) => new DawgError("InvalidState", message);

/** Where a chat's change was made, for its line. */
export interface ChatPlace {
  turnId: string | null;
  toolCallId: string | null;
}

/** What the book needs of a chat open here. */
export interface ChatLink {
  readonly dawgId: string;
  readonly sessionId: string;
  /** Says a change made in this chat in its transcript, as it stands now. */
  tell(change: DawgMemoryChange, at: ChatPlace): void;
  /** Another hand changed these notes (null: gone): what they are now, not this chat's doing. */
  took(notes: ReadonlyMap<string, NoteState | null>): void;
}

/** A chat's changes as it gives them. */
export interface ChatChanges extends ChatPlace {
  sessionId: string;
  title: string | null;
  changes: readonly NoteChange[];
}

function side(state: NoteState | null): ChangeSide {
  if (state === null) return { digest: NO_NOTE, state: "none" };
  if (state.kind === "text") return { digest: state.digest, state: "kept" };
  return { digest: state.digest, state: state.kind === "long" ? "long" : "other" };
}

/** A text kind of note whose bytes were not kept (longer than undo keeps) is said as long. */
function sideBefore(state: NoteState | null): ChangeSide {
  const before = side(state);
  return before.state === "kept" && state?.bytes === null ? { ...before, state: "long" } : before;
}

export class DawgMemoryBook {
  readonly #roster: DawgRoster;
  readonly #dataRoot: string;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #links = new Set<ChatLink>();
  readonly #queues = new Map<string, Promise<unknown>>();

  constructor(input: {
    roster: DawgRoster;
    dataRoot: string;
    now?: () => number;
    newId?: () => string;
  }) {
    this.#roster = input.roster;
    this.#dataRoot = input.dataRoot;
    this.#now = input.now ?? Date.now;
    this.#newId = input.newId ?? newChangeId;
  }

  get #store() {
    return this.#roster.store;
  }

  /** A chat open here, until the function it gives back is called. */
  attach(link: ChatLink): () => void {
    this.#links.add(link);
    return () => {
      this.#links.delete(link);
    };
  }

  #memoryDir(dawgId: string): string {
    return path.join(this.#store.folder(dawgId), MEMORY_DIR);
  }

  #changes(dawgId: string): ChangeStore {
    return new ChangeStore(path.join(this.#store.folder(dawgId), CHANGES_DIR));
  }

  #inTurn<T>(dawgId: string, work: () => Promise<T>): Promise<T> {
    const done = (this.#queues.get(dawgId) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => {});
    this.#queues.set(dawgId, settled);
    void settled.then(() => {
      if (this.#queues.get(dawgId) === settled) this.#queues.delete(dawgId);
    });
    return done;
  }

  /** The dawg's name, and its memory folder while that is its own; throws for no such dawg. */
  async #dawg(dawgId: string): Promise<{ name: string; memory: string | null }> {
    const { record } = await this.#store.get(dawgId);
    const memory = this.#memoryDir(dawgId);
    return { name: record.name, memory: isItself(this.#dataRoot, memory) ? memory : null };
  }

  // The Memory view ------------------------------------------------------------------------------

  /** `dawg.memory`. */
  async view(dawgId: string): Promise<MethodResult<"dawg.memory">> {
    const { name, memory } = await this.#dawg(dawgId);
    const changes = foldChanges(await this.#changes(dawgId).all())
      .slice(0, DAWG_MEMORY_LIMITS.changes)
      .map(shownChange);
    const empty = { index: null, notes: [], unlisted: 0, days: [], changes };
    if (memory === null) return { ...empty, problem: MEMORY.noFolder(name) };
    const { names, unlisted } = await noteNames(memory).catch(() => ({ names: [], unlisted: 0 }));
    const sized = await Promise.all(
      names.map(async (note) => {
        const info = await lstat(path.join(memory, note)).catch(() => null);
        return { name: note, bytes: info?.isFile() === true ? info.size : 0 };
      }),
    );
    return {
      index: sized.find((note) => note.name === DAWG_MEMORY_INDEX) ?? null,
      notes: sized.filter((note) => note.name !== DAWG_MEMORY_INDEX),
      unlisted,
      days: await this.#days(memory),
      changes,
      problem: null,
    };
  }

  async #days(memory: string): Promise<string[]> {
    const log = path.join(memory, LOG_DIR);
    const info = await lstat(log).catch(() => null);
    if (info?.isDirectory() !== true || !isItself(this.#dataRoot, log)) return [];
    const names = await readdir(log).catch(() => [] as string[]);
    const days = names.flatMap((name) => DAY_FILE.exec(name)?.[1] ?? []);
    return days.sort().reverse().slice(0, DAWG_MEMORY_LIMITS.days);
  }

  /** `dawg.memory.read`: a note, or a day of the log. */
  async read(dawgId: string, page: DawgMemoryPage): Promise<MethodResult<"dawg.memory.read">> {
    const { name, memory } = await this.#dawg(dawgId);
    if (memory === null) return { text: null, version: NO_NOTE, problem: MEMORY.noFolder(name) };
    if (page.kind === "note") return readNote(path.join(memory, page.name), page.name);
    const log = path.join(memory, LOG_DIR);
    if (!isItself(this.#dataRoot, log)) return { text: null, version: NO_NOTE, problem: null };
    return readNote(path.join(log, `${page.day}.md`), `${page.day}.md`);
  }

  /** `dawg.memory.write`: the person's edit of a note, a change by the person. */
  write(
    dawgId: string,
    note: string,
    text: string,
    version: string,
  ): Promise<MethodResult<"dawg.memory.write">> {
    return this.#inTurn(dawgId, async () => {
      const { name } = await this.#dawg(dawgId);
      const bytes = Buffer.from(text, "utf8");
      if (bytes.length > DAWG_MEMORY_LIMITS.noteBytes) throw refused(MEMORY.noteTooLong);
      const memory = this.#memoryDir(dawgId);
      if (!(await madeFolder(this.#dataRoot, memory).catch(() => false))) {
        throw refused(MEMORY.noFolder(name));
      }
      const file = path.join(memory, note);
      const now = await readNote(file, note);
      if (now.problem !== null) throw refused(now.problem);
      if (now.version !== version) {
        return { written: false, text: now.text, version: now.version, change: null };
      }
      if (now.text !== null && digestOfBytes(bytes) === now.version) {
        return { written: true, text, version: now.version, change: null };
      }
      const { names } = await noteNames(memory).catch(() => ({ names: [] as string[] }));
      if (now.text === null && names.length >= DAWG_MEMORY_LIMITS.notes) {
        throw refused(MEMORY.tooManyNotes);
      }
      const before = await lookAtNote(memory, note);
      await replaceFile(file, bytes);
      const after = await lookAtNote(memory, note);
      const change = await this.#keep(dawgId, { name: note, before, after }, { person: true });
      this.#tookNotes(dawgId, null, new Map([[note, after]]));
      await this.#roster.memoryChanged();
      return {
        written: true,
        text,
        version: after?.digest ?? NO_NOTE,
        change:
          change === null ? null : shownChange({ first: change, last: change, undone: false }),
      };
    });
  }

  /**
   * `dawg.memory.undo`: undoes the last of a change's chain of undos, so the change is undone, or
   * put back after an undo. The change may be named by any change of its chain.
   */
  undo(dawgId: string, changeId: string): Promise<MethodResult<"dawg.memory.undo">> {
    return this.#inTurn(dawgId, async () => {
      const { name } = await this.#dawg(dawgId);
      const store = this.#changes(dawgId);
      const chain = chainOf(await store.all(), changeId);
      if (chain === null) throw refused(MEMORY.noSuchChange);
      const { last } = chain;
      const why = shownChange(chain).cannotUndo;
      if (why !== null) throw refused(why);
      const memory = this.#memoryDir(dawgId);
      // A command may have taken the whole folder away: putting a note back makes it again.
      if (!(await madeFolder(this.#dataRoot, memory).catch(() => false))) {
        throw refused(MEMORY.noFolder(name));
      }
      const file = path.join(memory, last.note);
      const now = await lookAtNote(memory, last.note);
      if ((now?.digest ?? NO_NOTE) !== last.after.digest)
        throw refused(MEMORY.changedSince(last.note));
      if (last.before.state === "kept") {
        const bytes = await store.before(last.id);
        if (bytes === null) throw refused(MEMORY.notKept);
        await replaceFile(file, bytes);
      } else {
        await rm(file, { force: true });
      }
      const after = await lookAtNote(memory, last.note);
      const undo = await this.#keep(
        dawgId,
        { name: last.note, before: now, after },
        { person: true, undoes: last.id },
      );
      this.#tookNotes(dawgId, null, new Map([[last.note, after]]));
      const folded = chainOf(await store.all(), chain.first.id) ?? {
        ...chain,
        ...(undo === null ? {} : { last: undo }),
        undone: !chain.undone,
      };
      const shown = shownChange(folded);
      const { first } = folded;
      if (first.chat !== undefined) {
        const at = { turnId: first.turnId ?? null, toolCallId: first.toolCallId ?? null };
        for (const link of this.#links) {
          if (link.sessionId === first.chat.sessionId) link.tell(shown, at);
        }
      }
      await this.#roster.memoryChanged();
      return { change: shown };
    });
  }

  // From the chats -------------------------------------------------------------------------------

  /** What a chat changed in its dawg's memory: kept, said in the chat, and told. Never throws. */
  fromChat(dawgId: string, made: ChatChanges): Promise<void> {
    return this.#inTurn(dawgId, async () => {
      const notes = new Map<string, NoteState | null>();
      for (const change of made.changes) {
        notes.set(change.name, change.after);
        const kept = await this.#keep(dawgId, change, {
          chat: { sessionId: made.sessionId, title: made.title },
          turnId: made.turnId,
          toolCallId: made.toolCallId,
        }).catch(() => null);
        if (kept === null) continue;
        const shown = shownChange({ first: kept, last: kept, undone: false });
        for (const link of this.#links) {
          if (link.sessionId === made.sessionId) link.tell(shown, made);
        }
      }
      this.#tookNotes(dawgId, made.sessionId, notes);
      await this.#roster.memoryChanged();
    }).catch(() => {});
  }

  /** The changes made in one chat, as they stand, with where in the chat each was made. */
  async madeIn(
    dawgId: string,
    sessionId: string,
  ): Promise<{ change: DawgMemoryChange; at: ChatPlace }[]> {
    const folded = foldChanges(await this.#changes(dawgId).all());
    return folded
      .filter(({ first }) => first.chat?.sessionId === sessionId)
      .map((chain) => ({
        change: shownChange(chain),
        at: { turnId: chain.first.turnId ?? null, toolCallId: chain.first.toolCallId ?? null },
      }));
  }

  /** The other chats of the dawg open here learn what the notes are now. */
  #tookNotes(dawgId: string, except: string | null, notes: ReadonlyMap<string, NoteState | null>) {
    for (const link of this.#links) {
      if (link.dawgId === dawgId && link.sessionId !== except) link.took(notes);
    }
  }

  /** Keeps one change; null when there is nowhere to keep it. */
  async #keep(
    dawgId: string,
    change: NoteChange,
    where: Pick<StoredChange, "chat" | "person" | "turnId" | "toolCallId"> & {
      undoes?: string;
    },
  ): Promise<StoredChange | null> {
    const folder = path.join(this.#store.folder(dawgId), CHANGES_DIR);
    if (!(await madeFolder(this.#dataRoot, folder).catch(() => false))) return null;
    const words = describeChange(change);
    const { chat } = where;
    const stored: StoredChange = {
      v: 1,
      id: this.#newId(),
      time: this.#now(),
      note: change.name,
      ...words,
      ...(chat === undefined ? {} : { chat: { ...chat, title: titleOf(chat.title) } }),
      ...(where.person === true ? { person: true } : {}),
      ...(where.turnId === undefined ? {} : { turnId: where.turnId }),
      ...(where.toolCallId === undefined ? {} : { toolCallId: where.toolCallId }),
      undoes: where.undoes ?? null,
      before: sideBefore(change.before),
      after: side(change.after),
    };
    const kept = stored.before.state === "kept" ? (change.before?.bytes ?? null) : null;
    await new ChangeStore(folder).add(stored, kept);
    return stored;
  }

  // About you ------------------------------------------------------------------------------------

  #aboutFile(): string {
    return path.join(this.#store.dir, ABOUT_FILE);
  }

  /** `dawg.about`. */
  async about(): Promise<MethodResult<"dawg.about">> {
    if (!isItself(this.#dataRoot, this.#store.dir)) {
      return { text: null, version: NO_NOTE, problem: MEMORY.aboutNotText };
    }
    return readAbout(this.#aboutFile());
  }

  /** `dawg.setAbout`: written only over the version the person started from. */
  setAbout(text: string, version: string): Promise<MethodResult<"dawg.setAbout">> {
    return this.#inTurn("", async () => {
      const bytes = Buffer.from(text, "utf8");
      if (bytes.length > DAWG_MEMORY_LIMITS.aboutBytes) throw refused(MEMORY.aboutTooLong);
      const dir = this.#store.dir;
      const info = await lstat(dir).catch(() => null);
      if (info?.isDirectory() !== true || !isItself(this.#dataRoot, dir)) {
        throw refused(MEMORY.aboutNotText);
      }
      const now = await readAbout(this.#aboutFile());
      if (now.text === null && now.problem !== null) throw refused(now.problem);
      if (now.version !== version) return { written: false, text: now.text, version: now.version };
      await replaceFile(this.#aboutFile(), bytes);
      return { written: true, text, version: digestOfBytes(bytes) };
    });
  }
}

/** A note or a day as the view reads it, with its version. */
async function readNote(file: string, name: string): Promise<MethodResult<"dawg.memory.read">> {
  const read = await readSmallFile(file, DAWG_MEMORY_LIMITS.noteBytes);
  switch (read.kind) {
    case "missing":
      return { text: null, version: NO_NOTE, problem: null };
    case "too-large":
      return { text: null, version: NO_NOTE, problem: MEMORY.tooLarge(name) };
    case "ok": {
      const text = textOf(read.bytes);
      if (text !== null) return { text, version: digestOfBytes(read.bytes), problem: null };
      return { text: null, version: NO_NOTE, problem: MEMORY.notTextHere(name) };
    }
    default:
      return { text: null, version: NO_NOTE, problem: MEMORY.notTextHere(name) };
  }
}

/** ABOUT.md: its first 8 KB, as a chat reads it, and the version of the whole of it. */
async function readAbout(file: string): Promise<MethodResult<"dawg.about">> {
  const read = await readSmallFile(file, MAX_ABOUT_READ);
  if (read.kind === "missing") return { text: "", version: NO_NOTE, problem: null };
  if (read.kind !== "ok") return { text: null, version: NO_NOTE, problem: MEMORY.aboutNotText };
  const most = DAWG_MEMORY_LIMITS.aboutBytes;
  const cut = read.bytes.length > most;
  const text = textOf(read.bytes.subarray(0, most), cut);
  if (text === null) return { text: null, version: NO_NOTE, problem: MEMORY.aboutNotText };
  return { text, version: digestOfBytes(read.bytes), problem: cut ? CHAT.aboutCut : null };
}

function titleOf(title: string | null): string | null {
  return title === null ? null : visibleLine(title, 200);
}
