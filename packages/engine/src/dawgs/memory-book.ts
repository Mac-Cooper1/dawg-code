/**
 * A dawg's memory as the person sees and corrects it (Phase 6, milestone 5): the Memory view's
 * methods, the changes its chats make, and undo. One per engine, beside its chats (./chats.ts).
 *
 * - **A look never takes a change silently** (review). Every look compares the memory folder with
 *   what dawg-code last knew of it (`notes.json`, ./memory-changes.ts), whoever looks and why, and
 *   keeps every difference it finds. A chat looks after each batch of calls, at the start of each
 *   turn and at the end of one that did not finish (./role.ts); the Memory view looks when it
 *   lists the notes while no chat of the dawg is at work.
 * - **Where a change was made.** It is a chat's when that chat's own calls wrote the note, or when
 *   no other chat of the dawg is at work and the chat itself was (in a batch, or with work it left
 *   running). Otherwise it was made outside a chat. What a chat started that outlives its batch
 *   (a background command, a monitor, a background subagent) is the chat's while nothing else is
 *   at work. Differences found when an engine first looks at a dawg are from outside.
 * - **Many notes at once** are one change, so a flood of notes pushes out no older change: a look
 *   keeps at most three changes for each place, the index apart.
 * - The person's edits and undos are changes too, made by the person, and the folder is looked at
 *   first so that nothing else pending is taken for theirs.
 * - Undo puts back the bytes before a change only while every note is still what the change left,
 *   only when the change is as the person saw it, and is refused in words otherwise. The chat the
 *   change was made in hears of it at once when it is open here, and when it opens otherwise.
 * - Work on one dawg's memory goes one step after another in this process. Another process that
 *   looks writes `notes.json` too, and a look that finds it changed takes it as its start.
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
import { readSmallFile, readText, replaceFile, textOf } from "./files.ts";
import { CHANGES_DIR, isItself, LOG_DIR, MEMORY_DIR, madeFolder } from "./folders.ts";
import {
  type ChangeItem,
  type ChangeSide,
  ChangeStore,
  cannotUndo,
  chainOf,
  foldChanges,
  KNOWN_FILE,
  newChangeId,
  restorable,
  type StoredChange,
  shownChange,
} from "./memory-changes.ts";
import {
  type ChangeWords,
  compareNotes,
  describeChange,
  digestOfBytes,
  lookAtNote,
  lookAtNotes,
  NO_NOTE,
  type NoteChange,
  type NoteState,
  type NotesState,
  noteNames,
  noteOf,
  noteStamp,
  writeNote,
} from "./memory-notes.ts";
import { ABOUT_FILE } from "./role.ts";
import type { DawgRoster } from "./roster.ts";
import { DawgError } from "./store.ts";
import { CHAT, MEMORY } from "./words.ts";

/** ABOUT.md is read this far to tell its version; a chat reads its first 8 KB. */
const MAX_ABOUT_READ = 1024 * 1024;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/;
/** One look keeps at most this many changes of single notes for one place; more are one change. */
const SEPARATE = 3;

const refused = (message: string) => new DawgError("InvalidState", message);

/** Where in a chat a change was made, for its line. */
export interface ChatPlace {
  turnId: string | null;
  toolCallId: string | null;
}

/** What the book needs of a chat open here. */
export interface ChatLink {
  readonly dawgId: string;
  readonly sessionId: string;
  title(): string | null;
  /** Says a change made in this chat in its transcript, as it stands now. */
  tell(change: DawgMemoryChange, at: ChatPlace): void;
  /** A turn runs, or work it started runs in the background. */
  working(): boolean;
  /** Work it started in the background ran at some time since `time`, or still runs. */
  backgroundSince(time: number): boolean;
  /** Milestone 7: the group chat a member session speaks in; absent for a chat. */
  readonly group?: { id: string; name: string };
}

/** A chat's look at its dawg's notes. */
export interface ChatLook extends ChatPlace {
  link: ChatLink;
  /** The notes its own calls wrote, by name. */
  wrote: ReadonlySet<string>;
  /** At the start of a turn: nothing of the chat ran since its last look but what it left running. */
  between: boolean;
}

/** Who made a change. */
type Place =
  | { kind: "chat"; link: ChatLink; at: ChatPlace }
  | { kind: "person"; undoes?: string }
  | { kind: "outside" };

const OUTSIDE: Place = { kind: "outside" };

/** What this engine knows of one dawg's notes. */
interface Known {
  notes: NotesState;
  /** Third review: notes pushed past the first ones, as they were then, the newest last. */
  beyond: NotesState;
  /** The stamp of `notes.json` as this engine last wrote or read it. */
  file: string | null;
}

function side(state: NoteState | null): ChangeSide {
  if (state === null) return { digest: NO_NOTE, state: "none" };
  if (state.kind === "text") return { digest: state.digest, state: "kept" };
  return { digest: state.digest, state: state.kind === "long" ? "long" : "other" };
}

function sameNotes(a: NotesState, b: NotesState): boolean {
  if (a.size !== b.size) return false;
  for (const [name, note] of a) {
    const other = b.get(name);
    if (other?.digest !== note.digest || other.stamp !== note.stamp) return false;
  }
  return true;
}

export class DawgMemoryBook {
  readonly #roster: DawgRoster;
  readonly #dataRoot: string;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #links = new Set<ChatLink>();
  /** When each chat last looked. */
  readonly #looked = new Map<ChatLink, number>();
  readonly #known = new Map<string, Known>();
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
    // Work it started before it opened here is no work of this opening's.
    this.#looked.set(link, this.#now());
    return () => {
      this.#links.delete(link);
      this.#looked.delete(link);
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

  /** Whether a chat of the dawg other than `except` is at work here. */
  #othersWorking(dawgId: string, except: ChatLink | null): boolean {
    for (const link of this.#links) {
      if (link.dawgId === dawgId && link !== except && link.working()) return true;
    }
    return false;
  }

  /**
   * Review: who a look made by no chat (the Memory view, the person's edit or undo) credits with
   * what it finds: the one chat of the dawg whose background work ran since its last look, while
   * no other is at work; otherwise nobody it can name. A chat credited so has looked.
   */
  #idle(dawgId: string): (note: string) => Place {
    const now = this.#now();
    const mine = [...this.#links].filter((link) => link.dawgId === dawgId);
    const ran = mine.filter((link) => link.backgroundSince(this.#looked.get(link) ?? now));
    const [link] = ran;
    if (ran.length !== 1 || link === undefined || this.#othersWorking(dawgId, link)) {
      return () => OUTSIDE;
    }
    this.#looked.set(link, now);
    const place: Place = { kind: "chat", link, at: { turnId: null, toolCallId: null } };
    return () => place;
  }

  // Looking --------------------------------------------------------------------------------------

  /** A chat's look: what changed since the last look is kept, as the chat's or from outside. */
  look(dawgId: string, look: ChatLook): Promise<void> {
    return this.#inTurn(dawgId, async () => {
      const since = this.#looked.get(look.link) ?? this.#now();
      this.#looked.set(look.link, this.#now());
      const chat: Place = { kind: "chat", link: look.link, at: look };
      const others = this.#othersWorking(dawgId, look.link);
      await this.#look(dawgId, (name) => {
        if (look.wrote.has(name)) return chat;
        if (others) return OUTSIDE;
        if (look.between && !look.link.backgroundSince(since)) return OUTSIDE;
        return chat;
      });
    });
  }

  /**
   * Compares the notes with what is known of them, and keeps each difference where `placeOf`
   * says it was made. Differences with what another process or an earlier run knew last are from
   * outside. Gives the notes as they are now; null when the folder cannot be used.
   */
  async #look(dawgId: string, placeOf: (note: string) => Place): Promise<NotesState | null> {
    const memory = this.#memoryDir(dawgId);
    if (!isItself(this.#dataRoot, memory)) return null;
    const store = this.#changes(dawgId);
    const ours = this.#known.get(dawgId);
    const file = await noteStamp(store.folder, KNOWN_FILE);
    let start: NotesState;
    let beyond: NotesState = ours?.beyond ?? new Map();
    let fresh = false;
    if (ours !== undefined && ours.file === file) {
      start = ours.notes;
    } else {
      const saved = await store.known();
      if (saved === null) {
        start = ours?.notes ?? (await lookAtNotes(memory));
      } else {
        // What another process (or an earlier run) knew; the bytes this one has where they agree.
        const agreed = (states: NotesState, mine: NotesState | undefined) =>
          new Map(
            [...states].map(([name, note]) => {
              const kept = mine?.get(name);
              return [name, kept?.digest === note.digest ? kept : note];
            }),
          );
        start = agreed(saved.notes, ours?.notes);
        beyond = agreed(saved.beyond, ours?.beyond);
        fresh = ours === undefined;
      }
    }
    const now = await lookAtNotes(memory, start);
    const next = new Map(beyond);
    /** The changes kept, read once and only when a note came back that nothing here remembers. */
    const records: { all?: Promise<StoredChange[]> } = {};
    const changes: NoteChange[] = [];
    for (const change of compareNotes(start, now)) {
      const { name, before, after } = change;
      // Review: one no longer among the first notes but still there was pushed past them. What
      // it was then is kept (third review), so a rewrite while it was there is seen as a change.
      if (after === null && before !== null && (await noteStamp(memory, name)) !== null) {
        next.delete(name);
        next.set(name, before);
        changes.push({ ...change, beyond: true });
        continue;
      }
      const was =
        before === null ? (next.get(name) ?? (await pushedOut(store, name, records))) : undefined;
      if (was !== undefined) {
        next.delete(name);
        // Back among the first notes: a change only when it is not what it was.
        if (after?.digest !== was.digest) changes.push({ name, before: was, after });
        continue;
      }
      changes.push(change);
    }
    // The newest that were pushed past the first notes, as many as there can be first.
    while (next.size > DAWG_MEMORY_LIMITS.notes) next.delete(next.keys().next().value as string);
    await this.#record(dawgId, changes, fresh ? () => OUTSIDE : placeOf);
    await this.#keepKnown(dawgId, now, file, next);
    if (changes.length > 0) await this.#roster.memoryChanged();
    return now;
  }

  /** Keeps what is known of the notes, here and on disk for the next look anywhere. */
  async #keepKnown(
    dawgId: string,
    notes: NotesState,
    file: string | null,
    beyond: NotesState = this.#known.get(dawgId)?.beyond ?? new Map(),
  ): Promise<void> {
    const ours = this.#known.get(dawgId);
    let stamp = file;
    if (
      ours === undefined ||
      !sameNotes(ours.notes, notes) ||
      !sameNotes(ours.beyond, beyond) ||
      ours.file !== file
    ) {
      const store = this.#changes(dawgId);
      if (await madeFolder(this.#dataRoot, store.folder).catch(() => false)) {
        await store.keepKnown({ notes, beyond }).catch(() => {});
        stamp = await noteStamp(store.folder, KNOWN_FILE);
      }
    }
    this.#known.set(dawgId, { notes, beyond, file: stamp });
  }

  /**
   * Keeps changes: for each place, single notes while there are at most `SEPARATE` of them, else
   * the index alone and every other note as one change. Each kept change made in a chat is said
   * there.
   */
  async #record(dawgId: string, changes: readonly NoteChange[], placeOf: (note: string) => Place) {
    const byPlace = new Map<string, { place: Place; changes: NoteChange[] }>();
    for (const change of changes) {
      const place = placeOf(change.name);
      const key = place.kind === "chat" ? `chat:${place.link.sessionId}` : place.kind;
      const group = byPlace.get(key) ?? { place, changes: [] };
      group.changes.push(change);
      byPlace.set(key, group);
    }
    for (const { place, changes: all } of byPlace.values()) {
      // Notes pushed past the first ones are a change of their own, which has nothing to undo.
      const some = all.filter(({ beyond }) => beyond !== true);
      const pushed = all.filter(({ beyond }) => beyond === true);
      const groups = [
        ...(some.length <= SEPARATE
          ? some.map((one) => [one])
          : [
              ...some.filter(({ name }) => name === DAWG_MEMORY_INDEX).map((one) => [one]),
              ...chunks(
                some.filter(({ name }) => name !== DAWG_MEMORY_INDEX),
                DAWG_MEMORY_LIMITS.notes,
              ),
            ]),
        ...chunks(pushed, DAWG_MEMORY_LIMITS.notes),
      ];
      for (const group of groups) {
        const kept = await this.#keep(dawgId, group, place).catch(() => null);
        if (kept === null || place.kind !== "chat") continue;
        const { turnId, toolCallId } = place.at;
        place.link.tell(shownChange({ first: kept, last: kept, undone: false }), {
          turnId,
          toolCallId,
        });
      }
    }
  }

  /** Keeps one change of one note or several; null when there is nowhere to keep it. */
  async #keep(dawgId: string, changes: readonly NoteChange[], place: Place) {
    const folder = path.join(this.#store.folder(dawgId), CHANGES_DIR);
    if (changes.length === 0 || !(await madeFolder(this.#dataRoot, folder).catch(() => false))) {
      return null;
    }
    // At most `undoBytes` kept in all, the shortest texts first (review), so that one long note
    // does not leave a short one with nothing to undo with.
    let room = DAWG_MEMORY_LIMITS.undoBytes;
    const fits = new Set<number>();
    const order = changes
      .map((change, n) => ({ n, size: change.before?.bytes?.length ?? Number.POSITIVE_INFINITY }))
      .sort((a, b) => a.size - b.size);
    for (const { n, size } of order) {
      if (size > room) break;
      fits.add(n);
      room -= size;
    }
    const before: (Buffer | null)[] = [];
    const items: ChangeItem[] = changes.map(({ name, before: was, after, beyond }, n) => {
      let sideBefore = side(was);
      const bytes = was?.bytes ?? null;
      if (sideBefore.state === "kept") {
        // A text seen by its stamp alone (since a restart) was never read: its bytes are unknown.
        const size = Number(was?.stamp.split(":")[2] ?? 0);
        if (bytes === null && size <= DAWG_MEMORY_LIMITS.undoBytes) {
          sideBefore = { ...sideBefore, state: "unknown" };
        } else if (bytes === null || !fits.has(n)) {
          sideBefore = { ...sideBefore, state: "long" };
        }
      }
      before.push(sideBefore.state === "kept" ? bytes : null);
      const sideAfter: ChangeSide =
        beyond === true ? { digest: NO_NOTE, state: "beyond" } : side(after);
      return { note: name, before: sideBefore, after: sideAfter };
    });
    const [one] = changes;
    const words: ChangeWords =
      changes.length === 1 && one !== undefined ? describeChange(one) : manyWords(changes);
    const stored: StoredChange = {
      v: 1,
      id: this.#newId(),
      time: this.#now(),
      ...words,
      ...(place.kind === "chat"
        ? {
            chat: { sessionId: place.link.sessionId, title: titleOf(place.link.title()) },
            ...(place.link.group === undefined
              ? {}
              : {
                  group: { id: place.link.group.id, name: visibleLine(place.link.group.name, 200) },
                }),
            turnId: place.at.turnId,
            toolCallId: place.at.toolCallId,
          }
        : {}),
      ...(place.kind === "person" ? { person: true } : {}),
      ...(place.kind === "outside" ? { outside: true } : {}),
      undoes: place.kind === "person" ? (place.undoes ?? null) : null,
      items,
    };
    await new ChangeStore(folder).add(stored, before);
    return stored;
  }

  // The Memory view ------------------------------------------------------------------------------

  /** `dawg.memory`. Looks first while no chat of the dawg is at work. */
  async view(dawgId: string): Promise<MethodResult<"dawg.memory">> {
    const { name, memory } = await this.#dawg(dawgId);
    if (memory !== null && !this.#othersWorking(dawgId, null)) {
      await this.#inTurn(dawgId, () => this.#look(dawgId, this.#idle(dawgId))).catch(() => null);
    }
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
      // Whatever else changed is kept first, so that none of it is taken for the person's.
      const known = await this.#look(dawgId, this.#idle(dawgId)).catch(() => null);
      if (known === null) throw refused(MEMORY.noFolder(name));
      // What was written, as written, with the stamp of the very file: no read after it can take
      // another's change for this one. Another's write that slipped between is left for a look.
      const stamp = await writeNote(file, bytes);
      const after = noteOf(bytes, stamp ?? "");
      const before = known.get(note) ?? null;
      const change = await this.#keep(dawgId, [{ name: note, before, after }], { kind: "person" });
      if (stamp !== null) {
        await this.#keepKnown(
          dawgId,
          new Map([...known, [note, after]]),
          this.#known.get(dawgId)?.file ?? null,
        );
      }
      await this.#roster.memoryChanged();
      return {
        written: true,
        text,
        version: after.digest,
        change:
          change === null ? null : shownChange({ first: change, last: change, undone: false }),
      };
    });
  }

  /**
   * `dawg.memory.undo`: undoes the last of a change's chain of undos, so the change is undone, or
   * put back after an undo. The change may be named by any change of its chain. `undone` is the
   * state the person saw: a request made on an older view is refused.
   */
  undo(
    dawgId: string,
    changeId: string,
    undone: boolean,
  ): Promise<MethodResult<"dawg.memory.undo">> {
    return this.#inTurn(dawgId, async () => {
      const { name } = await this.#dawg(dawgId);
      const store = this.#changes(dawgId);
      const memory = this.#memoryDir(dawgId);
      // A command may have taken the whole folder away: putting a note back makes it again.
      if (!(await madeFolder(this.#dataRoot, memory).catch(() => false))) {
        throw refused(MEMORY.noFolder(name));
      }
      const known = await this.#look(dawgId, this.#idle(dawgId)).catch(() => null);
      if (known === null) throw refused(MEMORY.noFolder(name));
      const chain = chainOf(await store.all(), changeId);
      if (chain === null) throw refused(MEMORY.noSuchChange);
      if (chain.undone !== undone) {
        throw refused(chain.undone ? MEMORY.alreadyUndone : MEMORY.alreadyBack);
      }
      const { last } = chain;
      const why = cannotUndo(last);
      if (why !== null) throw refused(why);
      // Every note it puts back must still be what the change left, as it is on disk (one past
      // the first notes is not known), and every kept text what it was. The others stay.
      const back: { note: string; bytes: Buffer | null }[] = [];
      for (const [n, item] of last.items.entries()) {
        if (!restorable(item)) continue;
        const now = await lookAtNote(memory, item.note);
        if ((now?.digest ?? NO_NOTE) !== item.after.digest) {
          throw refused(MEMORY.changedSince(item.note));
        }
        if (item.before.state === "none") {
          back.push({ note: item.note, bytes: null });
          continue;
        }
        const bytes = await store.before(last.id, n);
        if (bytes === null || digestOfBytes(bytes) !== item.before.digest) {
          throw refused(MEMORY.notKept);
        }
        back.push({ note: item.note, bytes });
      }
      const next = new Map(known);
      const changes: NoteChange[] = [];
      for (const { note, bytes } of back) {
        const file = path.join(memory, note);
        const was = (await lookAtNote(memory, note)) ?? null;
        let stamp: string | null = "";
        if (bytes === null) await rm(file, { force: true });
        else stamp = await writeNote(file, bytes);
        const after = bytes === null ? null : noteOf(bytes, stamp ?? "");
        changes.push({ name: note, before: was, after });
        if (after === null) next.delete(note);
        else if (stamp !== null && next.has(note)) next.set(note, after);
        else if (stamp !== null && (await noteNames(memory)).names.includes(note)) {
          next.set(note, after);
        }
      }
      await this.#keep(dawgId, changes, { kind: "person", undoes: last.id });
      await this.#keepKnown(dawgId, next, this.#known.get(dawgId)?.file ?? null);
      const folded = chainOf(await store.all(), chain.first.id) ?? { ...chain, undone: !undone };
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
      // Review: the same text is written over nothing.
      if (digestOfBytes(bytes) === now.version) return { written: true, text, version };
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

/**
 * ABOUT.md: its first 8 KB, as a chat reads it, and the version of the whole of it. One longer
 * than that is still given, with a word that only its start is used, so the person can shorten it.
 */
async function readAbout(file: string): Promise<MethodResult<"dawg.about">> {
  const most = DAWG_MEMORY_LIMITS.aboutBytes;
  const read = await readSmallFile(file, MAX_ABOUT_READ);
  if (read.kind === "missing") return { text: "", version: NO_NOTE, problem: null };
  if (read.kind === "too-large") {
    // Too long to tell its version by its bytes: by its stamp, and its start as a chat reads it.
    const start = await readText(file, most);
    const stamp = await noteStamp(path.dirname(file), path.basename(file));
    if (start.kind !== "text" || stamp === null) {
      return { text: null, version: NO_NOTE, problem: MEMORY.aboutNotText };
    }
    return { text: start.text, version: `stamp:${stamp}`, problem: CHAT.aboutCut };
  }
  if (read.kind !== "ok") return { text: null, version: NO_NOTE, problem: MEMORY.aboutNotText };
  const cut = read.bytes.length > most;
  const text = textOf(read.bytes.subarray(0, most), cut);
  if (text === null) return { text: null, version: NO_NOTE, problem: MEMORY.aboutNotText };
  return { text, version: digestOfBytes(read.bytes), problem: cut ? CHAT.aboutCut : null };
}

function titleOf(title: string | null): string | null {
  return title === null ? null : visibleLine(title, 200);
}

/** A list in runs of at most `size`. */
function chunks<T>(list: readonly T[], size: number): T[][] {
  const runs: T[][] = [];
  for (let at = 0; at < list.length; at += size) runs.push(list.slice(at, at + size));
  return runs;
}

/** Third review: a change of many notes in words that say what happened to them. */
function manyWords(changes: readonly NoteChange[]): ChangeWords {
  const count = changes.length;
  if (changes.every(({ beyond }) => beyond === true)) {
    return { kind: "removed", line: MEMORY.notesBeyond(count), about: "note" };
  }
  if (changes.every(({ before }) => before === null)) {
    return { kind: "added", line: MEMORY.notesNew(count), about: "note" };
  }
  if (changes.every(({ after }) => after === null)) {
    return { kind: "removed", line: MEMORY.notesRemoved(count), about: "note" };
  }
  return { kind: "changed", line: MEMORY.notesChanged(count), about: "note" };
}

/**
 * Last review: what a note was when it was last pushed past the first notes, from the newest kept
 * change that says so, for one that comes back when what is remembered of such notes no longer
 * holds it. Its text before is the bytes that change kept, when they are what its digest says.
 * Undefined when no kept change pushed it out.
 */
async function pushedOut(
  store: ChangeStore,
  name: string,
  records: { all?: Promise<StoredChange[]> },
): Promise<NoteState | undefined> {
  records.all ??= store.all().catch(() => []);
  const all = await records.all;
  for (let at = all.length - 1; at >= 0; at -= 1) {
    const change = all[at] as StoredChange;
    const n = change.items.findIndex((item) => item.note === name && item.after.state === "beyond");
    if (n === -1) continue;
    const { before } = change.items[n] as ChangeItem;
    if (before.state === "none") return undefined;
    const bytes = before.state === "kept" ? await store.before(change.id, n) : null;
    const kept = bytes !== null && digestOfBytes(bytes) === before.digest ? bytes : null;
    const kind = before.state === "long" ? "long" : before.state === "other" ? "other" : "text";
    // No stamp: it was not looked at here. A text whose bytes are lost cannot be undone.
    return { stamp: "", kind, digest: before.digest, bytes: kept };
  }
  return undefined;
}
