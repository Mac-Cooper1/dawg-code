/**
 * A dawg's Memory view, and undoing what a dawg remembered (Phase 6, milestone 5): what the window
 * knows of each dawg's notes, and the requests that read, write and undo them. The engine keeps the
 * notes and their changes; this keeps what was read, and what the person is typing.
 *
 * - Nothing is read until the Memory view shows: the listing, then the page it is on. A dawg's
 *   `dawg.memoryChanged` reads both again, but never touches what the person is typing.
 * - A write names the version it started from. A note changed since is not written over: the
 *   person is told, sees what it says now, and keeps what they wrote to copy from.
 * - An undo refused is said in the engine's words, by the change it was about.
 * - About you (`ABOUT.md`) is one page for every dawg, kept once.
 */
import {
  DAWG_MEMORY_INDEX,
  DAWG_MEMORY_LIMITS,
  type DawgMemoryChange,
  type DawgMemoryPage,
  type MethodName,
  type MethodParams,
  type MethodResult,
  type RosterEvent,
  visibleText,
} from "@dawg/protocol";
import { WORDS } from "../dawgs/words.ts";

// ---------------------------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------------------------

/** A page of the Memory view: a note, a day of the log, or About you. */
export type MemoryPage = DawgMemoryPage | { kind: "about" };

export const INDEX_PAGE: MemoryPage = { kind: "note", name: DAWG_MEMORY_INDEX };
export const ABOUT_PAGE: MemoryPage = { kind: "about" };

/** A page's text as the engine gave it. */
export interface MemoryText {
  /** Null: no such file yet, or it cannot be read (`problem`). */
  text: string | null;
  version: string;
  problem: string | null;
}

/** The person editing the page that shows. */
export interface MemoryEdit {
  key: string;
  text: string;
  /** The text they started from, as it is: saved unchanged, nothing is written. */
  opened: string;
  /** The version of the text they started from. */
  version: string;
  saving: boolean;
  /** Why it could not be saved, in the engine's words. */
  refusal: string | null;
}

export interface DawgMemory {
  listing: MethodResult<"dawg.memory"> | null;
  /** Why the listing could not be read. */
  problem: string | null;
  page: MemoryPage;
  /** Notes and days read, by `pageKey`. */
  texts: Readonly<Record<string, MemoryText>>;
  edit: MemoryEdit | null;
  /** A save found the page changed since it was opened: what the person wrote, to copy from. */
  stale: { key: string; draft: string } | null;
  /** Why an undo was refused, by the change it was about. */
  refusals: Readonly<Record<string, string>>;
  /** Changes being undone now. */
  undoing: readonly string[];
}

export interface MemoryState {
  dawgs: Readonly<Record<string, DawgMemory>>;
  /** `ABOUT.md`, once read. */
  about: MemoryText | null;
}

export const NO_MEMORY: MemoryState = { dawgs: {}, about: null };

export const NO_DAWG_MEMORY: DawgMemory = {
  listing: null,
  problem: null,
  page: INDEX_PAGE,
  texts: {},
  edit: null,
  stale: null,
  refusals: {},
  undoing: [],
};

/** Where a page's text is kept. */
export function pageKey(page: MemoryPage): string {
  if (page.kind === "about") return "about";
  return page.kind === "note" ? `note:${page.name}` : `day:${page.day}`;
}

export function samePage(a: MemoryPage, b: MemoryPage): boolean {
  return pageKey(a) === pageKey(b);
}

/** The text of a page, once read. */
export function pageText(
  memory: MemoryState,
  dawgId: string,
  page: MemoryPage,
): MemoryText | undefined {
  if (page.kind === "about") return memory.about ?? undefined;
  return memory.dawgs[dawgId]?.texts[pageKey(page)];
}

/** The memory with one dawg's part changed. */
export function withDawg(
  memory: MemoryState,
  dawgId: string,
  change: (dawg: DawgMemory) => DawgMemory,
): MemoryState {
  const before = memory.dawgs[dawgId] ?? NO_DAWG_MEMORY;
  const after = change(before);
  return after === before ? memory : { ...memory, dawgs: { ...memory.dawgs, [dawgId]: after } };
}

/** A dawg is gone: what was read of its notes goes with it. */
export function withoutDawg(memory: MemoryState, dawgId: string): MemoryState {
  if (!(dawgId in memory.dawgs)) return memory;
  const { [dawgId]: _gone, ...dawgs } = memory.dawgs;
  return { ...memory, dawgs };
}

/** The listing with a change as the engine has it now, where it was. */
export function withChange(
  listing: MethodResult<"dawg.memory"> | null,
  change: DawgMemoryChange,
): MethodResult<"dawg.memory"> | null {
  if (listing === null) return null;
  const found = listing.changes.some(({ id }) => id === change.id);
  const changes = found
    ? listing.changes.map((one) => (one.id === change.id ? change : one))
    : [change, ...listing.changes];
  return { ...listing, changes };
}

// ---------------------------------------------------------------------------------------------
// Reading notes
// ---------------------------------------------------------------------------------------------

/** A note's name as the nav shows it: "release-notes.md" is "Release notes". */
export function noteTitle(name: string): string {
  const plain = name.replace(/\.md$/i, "").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (plain === "") return name;
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/** An emoji of the set Unicode recommends, which holds joiners and selectors of its own. */
// biome-ignore lint/complexity/useRegexLiterals: the literal needs a newer compiler target.
const EMOJI = new RegExp("\\p{RGI_Emoji}", "gv");

/**
 * Review: text of a note as the Memory view shows it. What hides or reorders text, which a dawg
 * still reads, is written out as cards write it (`visibleText`); an emoji stays whole, and a
 * Windows line ending is a line ending.
 */
export function shownText(text: string): string {
  const plain = text.replace(/\r\n/g, "\n");
  let shown = "";
  let at = 0;
  for (const match of plain.matchAll(EMOJI)) {
    shown += visibleText(plain.slice(at, match.index)) + match[0];
    at = match.index + match[0].length;
  }
  return shown + visibleText(plain.slice(at));
}

/** Every text in a value (a call's input, its display, its result) as `shownText` gives it. */
export function shownValue<T>(value: T): T {
  if (typeof value === "string") return shownText(value) as T;
  if (Array.isArray(value)) return value.map(shownValue) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, shownValue(inner)]),
    ) as T;
  }
  return value;
}

/** Whether a note holds anything `shownText` writes out. */
export function hidesText(text: string): boolean {
  return shownText(text) !== text.replace(/\r\n/g, "\n");
}

/** One block of a note as the view draws it. Never HTML: every part is text. */
export type NoteBlock =
  | { kind: "heading"; text: string }
  | { kind: "item"; text: string }
  | { kind: "paragraph"; text: string };

/**
 * A note's text as headings, list items and paragraphs, as the mockup draws them. Lines of a
 * paragraph are joined; a fenced block is kept as paragraphs of its lines.
 */
export function noteBlocks(text: string): NoteBlock[] {
  const blocks: NoteBlock[] = [];
  text = shownText(text);
  let paragraph: string[] = [];
  const end = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || /^(```|~~~)/.test(line)) {
      end();
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading !== null) {
      end();
      blocks.push({ kind: "heading", text: (heading[1] ?? "").replace(/\s+#+$/, "") });
      continue;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item !== null) {
      end();
      blocks.push({ kind: "item", text: item[1] ?? "" });
      continue;
    }
    paragraph.push(line);
  }
  end();
  return blocks;
}

/** One entry of a day of the log: dawg-code writes each as `# HH:MM <title>` and the summary. */
export interface LogEntry {
  time: string | null;
  title: string | null;
  body: NoteBlock[];
}

/** A day of the log as its entries. Text before the first heading is an entry with no time. */
export function logEntries(text: string): LogEntry[] {
  const entries: { time: string | null; title: string | null; lines: string[] }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const heading = /^#\s+(\d{1,2}:\d{2})\s*(.*)$/.exec(line.trim());
    if (heading !== null) {
      const title = heading[2]?.trim();
      entries.push({ time: heading[1] ?? null, title: title ? shownText(title) : null, lines: [] });
      continue;
    }
    if (entries.length === 0) {
      if (line.trim() === "") continue;
      entries.push({ time: null, title: null, lines: [] });
    }
    entries.at(-1)?.lines.push(line);
  }
  return entries.map(({ time, title, lines }) => ({
    time,
    title,
    body: noteBlocks(lines.join("\n")),
  }));
}

/** Text with its `code` spans apart, for drawing them as code. */
export function codeSpans(text: string): { text: string; code: boolean }[] {
  const parts: { text: string; code: boolean }[] = [];
  const pattern = /`([^`]+)`/g;
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > at) parts.push({ text: text.slice(at, match.index), code: false });
    parts.push({ text: match[1] ?? "", code: true });
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), code: false });
  return parts;
}

/** The local date of a time, as the log's days are named. */
export function localDay(time: number): string {
  const at = new Date(time);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/**
 * The lines of the index a change still standing added or changed today: they are new today.
 * The engine says a line as it is, less its list mark and date, so it is found in the item.
 */
export function newToday(changes: readonly DawgMemoryChange[], now: number): string[] {
  const today = localDay(now);
  return changes.flatMap((change) =>
    change.note === DAWG_MEMORY_INDEX &&
    change.kind !== "removed" &&
    !change.undone &&
    localDay(change.time) === today &&
    change.line !== DAWG_MEMORY_INDEX
      ? [change.line]
      : [],
  );
}

// ---------------------------------------------------------------------------------------------
// The runtime
// ---------------------------------------------------------------------------------------------

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

export interface MemoryDeps {
  get(): MemoryState;
  set(memory: MemoryState): void;
  request: Request;
  sentence(error: unknown): string;
  /** The dawg whose Memory view shows, or null. */
  shown(): string | null;
}

export interface MemoryActions {
  /** Turns the Memory view to a page. Reading it is `follow`'s. */
  openMemoryPage(dawgId: string, page: MemoryPage): void;
  /** Starts editing the page that shows, from its text. */
  editMemory(dawgId: string): void;
  changeMemoryDraft(dawgId: string, text: string): void;
  cancelMemoryEdit(dawgId: string): void;
  /** Writes the page being edited, as the person's change. Not over one changed since. */
  saveMemory(dawgId: string): Promise<void>;
  /** Reads a dawg's notes again after they could not be read. */
  readDawgMemory(dawgId: string): Promise<void>;
  /**
   * Undoes a change, or puts back what its undo took away. Resolves with the engine's words when
   * it refused, else null.
   */
  /** `undone`: the change as the person saw it, so a second click never puts it back. */
  undoDawgMemory(dawgId: string, changeId: string, undone: boolean): Promise<string | null>;
}

export interface MemoryRuntime {
  actions: MemoryActions;
  /** The Memory view shows this dawg: reads what it has not read. */
  follow(dawgId: string): void;
  heard(event: RosterEvent): void;
  /** The engine is back: everything is read again when it shows. */
  reconnected(): void;
}

export function createMemoryRuntime(deps: MemoryDeps): MemoryRuntime {
  const { get, set, request, sentence } = deps;
  const reading = new Set<string>();
  /** Reads asked for while the same read ran: news it may have missed, so it runs once more. */
  const again = new Set<string>();
  const change = (next: (memory: MemoryState) => MemoryState) => {
    const before = get();
    const after = next(before);
    if (after !== before) set(after);
  };
  const changeDawg = (dawgId: string, next: (dawg: DawgMemory) => DawgMemory) =>
    change((memory) => withDawg(memory, dawgId, next));
  /**
   * Each read once at a time; `key` names it among the others. One asked for on news while it
   * runs is not dropped (review): the answer on its way may be from before the news, so it runs
   * again after.
   */
  const once = async (key: string, work: () => Promise<void>, news = false) => {
    if (reading.has(key)) {
      if (news) again.add(key);
      return;
    }
    reading.add(key);
    try {
      do {
        again.delete(key);
        await work();
      } while (again.has(key));
    } finally {
      reading.delete(key);
    }
  };

  function readListing(dawgId: string, news = false): Promise<void> {
    return once(
      `listing:${dawgId}`,
      async () => {
        try {
          const listing = await request("dawg.memory", { dawgId });
          changeDawg(dawgId, (dawg) => ({ ...dawg, listing, problem: null }));
        } catch (error) {
          changeDawg(dawgId, (dawg) => ({ ...dawg, problem: sentence(error) }));
        }
      },
      news,
    );
  }

  function readPage(dawgId: string, page: MemoryPage, news = false): Promise<void> {
    const key = pageKey(page);
    return once(
      `${dawgId}/${key}`,
      async () => {
        let read: MemoryText;
        try {
          read =
            page.kind === "about"
              ? await request("dawg.about", {})
              : await request("dawg.memory.read", { dawgId, page });
        } catch (error) {
          read = { text: null, version: "none", problem: sentence(error) };
        }
        if (page.kind === "about") {
          change((memory) => ({ ...memory, about: read }));
          return;
        }
        changeDawg(dawgId, (dawg) => ({ ...dawg, texts: { ...dawg.texts, [key]: read } }));
      },
      news,
    );
  }

  /** What shows of a dawg's Memory view, read again: after a change, here or elsewhere. */
  function readAgain(dawgId: string): void {
    const dawg = get().dawgs[dawgId];
    if (dawg === undefined) return;
    void readListing(dawgId, true);
    void readPage(dawgId, dawg.page, true);
  }

  const actions: MemoryActions = {
    openMemoryPage(dawgId, page) {
      changeDawg(dawgId, (dawg) =>
        samePage(dawg.page, page) ? dawg : { ...dawg, page, edit: null, stale: null },
      );
    },
    editMemory(dawgId) {
      const memory = get();
      const dawg = memory.dawgs[dawgId] ?? NO_DAWG_MEMORY;
      const read = pageText(memory, dawgId, dawg.page);
      // Review: a page with its text and a word about it (About you past 8 KB) can be shortened.
      if (dawg.page.kind === "day" || read === undefined) return;
      if (read.text === null && read.problem !== null) return;
      changeDawg(dawgId, (now) => ({
        ...now,
        stale: null,
        edit: {
          key: pageKey(now.page),
          // Review: the text as it is, hidden characters and all, so Save never writes escapes
          // into the person's own words. The page says it holds some.
          text: read.text ?? "",
          opened: read.text ?? "",
          version: read.version,
          saving: false,
          refusal: null,
        },
      }));
    },
    changeMemoryDraft(dawgId, text) {
      changeDawg(dawgId, (dawg) =>
        dawg.edit === null ? dawg : { ...dawg, edit: { ...dawg.edit, text, refusal: null } },
      );
    },
    cancelMemoryEdit(dawgId) {
      changeDawg(dawgId, (dawg) => ({ ...dawg, edit: null }));
    },
    async saveMemory(dawgId) {
      const dawg = get().dawgs[dawgId];
      const edit = dawg?.edit;
      if (dawg === undefined || edit == null || edit.saving) return;
      const { page } = dawg;
      if (page.kind === "day" || pageKey(page) !== edit.key) return;
      // Review: nothing changed, nothing written.
      if (edit.text === edit.opened) {
        changeDawg(dawgId, (now) => ({ ...now, edit: null }));
        return;
      }
      // Said here, in words, before the engine would refuse it for its length.
      const most =
        page.kind === "about" ? DAWG_MEMORY_LIMITS.aboutBytes : DAWG_MEMORY_LIMITS.noteBytes;
      if (new TextEncoder().encode(edit.text).length > most) {
        const refusal = page.kind === "about" ? WORDS.aboutTooLong : WORDS.noteTooLong;
        changeDawg(dawgId, (now) =>
          now.edit === null ? now : { ...now, edit: { ...now.edit, refusal } },
        );
        return;
      }
      changeDawg(dawgId, (now) =>
        now.edit === null ? now : { ...now, edit: { ...now.edit, saving: true, refusal: null } },
      );
      let answer: { written: boolean; text: string | null; version: string };
      try {
        answer =
          page.kind === "about"
            ? await request("dawg.setAbout", { text: edit.text, version: edit.version })
            : await request("dawg.memory.write", {
                dawgId,
                name: page.name,
                text: edit.text,
                version: edit.version,
              });
      } catch (error) {
        changeDawg(dawgId, (now) =>
          now.edit === null
            ? now
            : { ...now, edit: { ...now.edit, saving: false, refusal: sentence(error) } },
        );
        return;
      }
      const read: MemoryText = { text: answer.text, version: answer.version, problem: null };
      if (page.kind === "about") change((memory) => ({ ...memory, about: read }));
      changeDawg(dawgId, (now) => ({
        ...now,
        texts: page.kind === "about" ? now.texts : { ...now.texts, [edit.key]: read },
        edit: null,
        // Changed since it was opened: what they wrote stays, to copy from.
        stale: answer.written ? null : { key: edit.key, draft: edit.text },
      }));
      if (answer.written && page.kind !== "about") void readListing(dawgId);
    },
    readDawgMemory: (dawgId) => readListing(dawgId),
    async undoDawgMemory(dawgId, changeId, undone) {
      changeDawg(dawgId, (dawg) => ({
        ...dawg,
        undoing: [...dawg.undoing, changeId],
        refusals: withoutKey(dawg.refusals, changeId),
      }));
      try {
        const { change: now } = await request("dawg.memory.undo", { dawgId, changeId, undone });
        changeDawg(dawgId, (dawg) => ({ ...dawg, listing: withChange(dawg.listing, now) }));
        // What the note says now, if the view shows it.
        readAgain(dawgId);
        return null;
      } catch (error) {
        const words = sentence(error);
        changeDawg(dawgId, (dawg) => ({
          ...dawg,
          refusals: { ...dawg.refusals, [changeId]: words },
        }));
        return words;
      } finally {
        changeDawg(dawgId, (dawg) => ({
          ...dawg,
          undoing: dawg.undoing.filter((id) => id !== changeId),
        }));
      }
    },
  };

  return {
    actions,
    follow(dawgId) {
      const memory = get();
      // Shown for the first time: on its index. Kept from then on, so its changes are followed.
      if (!(dawgId in memory.dawgs)) {
        set({ ...memory, dawgs: { ...memory.dawgs, [dawgId]: NO_DAWG_MEMORY } });
      }
      const now = get().dawgs[dawgId] ?? NO_DAWG_MEMORY;
      if (now.listing === null && now.problem === null) void readListing(dawgId);
      if (pageText(get(), dawgId, now.page) === undefined) void readPage(dawgId, now.page);
    },
    heard(event) {
      if (event.event !== "dawg.memoryChanged") return;
      const { dawgId } = event.payload;
      // Only a view that was read is read again; the others are read when they show.
      if (!(dawgId in get().dawgs)) return;
      if (deps.shown() === dawgId) {
        readAgain(dawgId);
        return;
      }
      changeDawg(dawgId, (dawg) => ({ ...dawg, listing: null, problem: null, texts: {} }));
    },
    reconnected() {
      change((memory) => ({
        about: null,
        dawgs: Object.fromEntries(
          Object.entries(memory.dawgs).map(([id, dawg]) => [
            id,
            { ...dawg, listing: null, problem: null, texts: {} },
          ]),
        ),
      }));
    },
  };
}

function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _gone, ...rest } = record;
  return rest;
}
