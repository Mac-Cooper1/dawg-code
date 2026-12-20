/**
 * Dawgs' memory in the mock engine (Phase 6, milestone 5): the notes of each dawg, its log, the
 * changes made to them and undoing them, and About you, from memory, under the engine's rules:
 *
 * - a write names the version it started from, and a note changed since is not written over;
 * - each change keeps the text before it; undoing puts that back only while the note is still
 *   what the change left, and an undo of an undo puts the change back;
 * - the listing shows each change once, with whether it is undone now;
 * - a change made in a chat is told there (`memory.changed`), again when it is undone, and every
 *   watcher of the roster hears `dawg.memoryChanged`.
 *
 * The mockup's team starts with Rex's notes from the approved mockup. No Node APIs (the mock runs
 * in a browser tab too).
 */
import {
  DAWG_MEMORY_INDEX,
  DAWG_MEMORY_LIMITS,
  type DawgMemoryChange,
  ErrorCodes,
  isDawgNoteName,
  type MethodResult,
  type ParsedParams,
  RpcError,
} from "@dawg/protocol";
import type { MockTeamName } from "./dawg-team.ts";
import { earlierToday } from "./earlier-today.ts";
import { IDLE, WORKING } from "./generate.ts";
import { type Step, scaledDelay } from "./player.ts";
import type { MockSession } from "./session.ts";

/** A change as the mock keeps it: what the listing shows, and what undoing needs. */
interface KeptChange {
  id: string;
  time: number;
  note: string;
  kind: DawgMemoryChange["kind"];
  line: string;
  about: DawgMemoryChange["about"];
  chat?: { sessionId: string; title: string | null };
  person?: boolean;
  /** The note's text before and after; null where there was no note. */
  before: string | null;
  after: string | null;
  /** The change this one undid, and the change that undid this one. */
  undoes: string | null;
  undoneBy: string | null;
}

/** A change about to be made. */
interface Made {
  note: string;
  before: string | null;
  after: string | null;
  chat?: { sessionId: string; title: string | null };
  person?: boolean;
  undoes?: string;
  time?: number;
}

interface DawgNotes {
  notes: Map<string, string>;
  days: Map<string, string>;
  changes: KeptChange[];
}

export interface MockMemoryHost {
  now(): number;
  /** Throws as the engine does for a dawg there is none of. */
  check(dawgId: string): void;
  /** Tells the roster's watchers that a dawg's memory changed. */
  told(dawgId: string): void;
  /** Tells a chat what became of a change made in it, when it is open here. */
  tellChat(sessionId: string, dawgId: string, change: DawgMemoryChange): void;
}

/** Tells one text from another, as the engine's digests do; "none" for no file. */
export function mockVersion(text: string | null): string {
  if (text === null) return "none";
  let hash = 0xcbf29ce484222325n;
  for (const character of text) {
    hash = ((hash ^ BigInt(character.codePointAt(0) ?? 0)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

function localDay(time: number): string {
  const at = new Date(time);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** A line of the index as a person reads it: no list mark. */
function plainLine(line: string): string {
  return line
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .slice(0, DAWG_MEMORY_LIMITS.lineCharacters);
}

/** What a change did, in one line, as the engine says it. */
export function changeLine(
  note: string,
  before: string | null,
  after: string | null,
): Pick<DawgMemoryChange, "kind" | "line" | "about"> {
  if (note === DAWG_MEMORY_INDEX) {
    const old = (before ?? "").split("\n").filter((line) => line.trim() !== "");
    const now = (after ?? "").split("\n").filter((line) => line.trim() !== "");
    const added = now.filter((line) => !old.includes(line));
    const removed = old.filter((line) => !now.includes(line));
    if (added.length === 1 && removed.length === 0) {
      return { kind: "added", line: plainLine(added[0] ?? ""), about: "line" };
    }
    if (added.length === 0 && removed.length === 1) {
      return { kind: "removed", line: plainLine(removed[0] ?? ""), about: "line" };
    }
    if (added.length === 1 && removed.length === 1) {
      return { kind: "changed", line: plainLine(added[0] ?? ""), about: "line" };
    }
  }
  if (before === null) return { kind: "added", line: `${note} is new`, about: "note" };
  if (after === null) return { kind: "removed", line: `${note} was removed`, about: "note" };
  return { kind: "changed", line: `${note} changed`, about: "note" };
}

const REX_INDEX = `# You
- You ship on Fridays, before noon. A date moves only if you say so.
- You read on your phone first thing, so the answer goes in the first line.

# How we work
- Scout finds, Biscuit writes, Juniper reads last.
- Biscuit needs the list of changes, not the code.
- Ask you before anything goes out with your name on it.
`;

const REX_NOTES: [string, string][] = [
  [
    "release-notes.md",
    `# Shape
- One page. What people asked for comes first.
- Each line says what changed, then what it means for the reader.
- No version numbers inside the text.

# Left out on purpose
- Anything only a builder would notice.
`,
  ],
  [
    "tally.md",
    `# What it is
- An app that splits a bill fairly, down to the cent.
- The code is in \`~/code/tally\`. You gave me leave to read it, not to change it.

# Words we use
- “Receipt”, not “bill”, once it is saved.
- “Split”, not “share”.
`,
  ],
];

const PAST = "- You want release notes in the past tense.";

export class MockDawgMemory {
  readonly #host: MockMemoryHost;
  readonly #dawgs = new Map<string, DawgNotes>();
  #about: string | null = null;
  #made = 0;

  constructor(host: MockMemoryHost, team: MockTeamName | null = null) {
    this.#host = host;
    if (team !== null) this.#seed();
  }

  /** `dawg.memory`. */
  view(dawgId: string): MethodResult<"dawg.memory"> {
    const mine = this.#of(dawgId);
    const index = mine.notes.get(DAWG_MEMORY_INDEX);
    const names = [...mine.notes.keys()].filter((name) => name !== DAWG_MEMORY_INDEX).sort();
    const listed = names.filter(isDawgNoteName).slice(0, DAWG_MEMORY_LIMITS.notes);
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    return {
      index: index === undefined ? null : { name: DAWG_MEMORY_INDEX, bytes: bytes(index) },
      notes: listed.map((name) => ({ name, bytes: bytes(mine.notes.get(name) ?? "") })),
      unlisted: names.length - listed.length,
      days: [...mine.days.keys()].sort().reverse().slice(0, DAWG_MEMORY_LIMITS.days),
      changes: mine.changes
        .filter((change) => change.undoes === null)
        .reverse()
        .slice(0, DAWG_MEMORY_LIMITS.changes)
        .map((change) => this.#shown(mine, change)),
      problem: null,
    };
  }

  /** `dawg.memory.read`. */
  read({ dawgId, page }: ParsedParams<"dawg.memory.read">): MethodResult<"dawg.memory.read"> {
    const mine = this.#of(dawgId);
    const text = page.kind === "note" ? mine.notes.get(page.name) : mine.days.get(page.day);
    return { text: text ?? null, version: mockVersion(text ?? null), problem: null };
  }

  /** `dawg.memory.write`: the person's change. */
  write(params: ParsedParams<"dawg.memory.write">): MethodResult<"dawg.memory.write"> {
    const { dawgId, name, text, version } = params;
    const mine = this.#of(dawgId);
    const before = mine.notes.get(name) ?? null;
    if (mockVersion(before) !== version) {
      return { written: false, text: before, version: mockVersion(before), change: null };
    }
    if (new TextEncoder().encode(text).length > DAWG_MEMORY_LIMITS.noteBytes) {
      throw new RpcError(ErrorCodes.InvalidParams, `${name} would be over 256 KB.`);
    }
    if (before === text) return { written: true, text, version, change: null };
    const change = this.#change(dawgId, mine, { note: name, before, after: text, person: true });
    return {
      written: true,
      text,
      version: mockVersion(text),
      change: this.#shown(mine, change),
    };
  }

  /**
   * `dawg.memory.undo`: undoes the last of the change's chain, which puts it back when that was
   * an undo. Refused when the note is no longer what that left.
   */
  undo({
    dawgId,
    changeId,
    undone,
  }: ParsedParams<"dawg.memory.undo">): MethodResult<"dawg.memory.undo"> {
    const mine = this.#of(dawgId);
    const first = mine.changes.find((change) => change.id === changeId);
    if (first === undefined) {
      throw new RpcError(ErrorCodes.InvalidParams, "That change is no longer kept.");
    }
    // As the engine: a request made on an older view (a second click, another window) is refused.
    if (this.#shown(mine, first).undone !== undone) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        undone
          ? "This was put back already, so nothing changed. Look at it in Memory."
          : "This was undone already, so nothing changed. Look at it in Memory.",
      );
    }
    let last = first;
    for (;;) {
      const next = mine.changes.find((change) => change.id === last.undoneBy);
      if (next === undefined) break;
      last = next;
    }
    const now = mine.notes.get(last.note) ?? null;
    if (now !== last.after) {
      throw new RpcError(
        ErrorCodes.InvalidState,
        `${last.note} has changed since, so this was not undone. Change it in Memory instead.`,
      );
    }
    const undo = this.#change(dawgId, mine, {
      note: last.note,
      before: last.after,
      after: last.before,
      person: true,
      undoes: last.id,
    });
    last.undoneBy = undo.id;
    let original = first;
    while (original.undoes !== null) {
      const earlier = mine.changes.find((change) => change.id === original.undoes);
      if (earlier === undefined) break;
      original = earlier;
    }
    const shown = this.#shown(mine, original);
    if (original.chat !== undefined) this.#host.tellChat(original.chat.sessionId, dawgId, shown);
    return { change: shown };
  }

  /** `dawg.about`. */
  about(): MethodResult<"dawg.about"> {
    return { text: this.#about ?? "", version: mockVersion(this.#about), problem: null };
  }

  /** `dawg.setAbout`. */
  setAbout({ text, version }: ParsedParams<"dawg.setAbout">): MethodResult<"dawg.setAbout"> {
    if (mockVersion(this.#about) !== version) {
      return { written: false, text: this.#about ?? "", version: mockVersion(this.#about) };
    }
    this.#about = text;
    return { written: true, text, version: mockVersion(text) };
  }

  /**
   * A chat remembered a line: it is added to the index, as the dawg's Write would. Gives the
   * change as the chat tells it.
   */
  remember(
    dawgId: string,
    chat: { sessionId: string; title: string | null },
    line: string,
  ): DawgMemoryChange {
    const mine = this.#of(dawgId);
    const before = mine.notes.get(DAWG_MEMORY_INDEX) ?? null;
    const after = `${before ?? ""}${before === null || before.endsWith("\n") ? "" : "\n"}- ${line}\n`;
    const change = this.#change(dawgId, mine, { note: DAWG_MEMORY_INDEX, before, after, chat });
    return this.#shown(mine, change);
  }

  forget(dawgId: string): void {
    this.#dawgs.delete(dawgId);
  }

  // ---------------------------------------------------------------------------------------------

  #of(dawgId: string): DawgNotes {
    this.#host.check(dawgId);
    let mine = this.#dawgs.get(dawgId);
    if (mine === undefined) {
      mine = { notes: new Map(), days: new Map(), changes: [] };
      this.#dawgs.set(dawgId, mine);
    }
    return mine;
  }

  #change(dawgId: string, mine: DawgNotes, made: Made): KeptChange {
    const change = this.#record(mine, made);
    this.#host.told(dawgId);
    return change;
  }

  /** Puts a change in the note and keeps it. */
  #record(mine: DawgNotes, made: Made): KeptChange {
    if (made.after === null) mine.notes.delete(made.note);
    else mine.notes.set(made.note, made.after);
    this.#made += 1;
    const change: KeptChange = {
      id: `c-${this.#made.toString(36).padStart(12, "0")}`,
      time: made.time ?? this.#host.now(),
      note: made.note,
      ...changeLine(made.note, made.before, made.after),
      ...(made.chat === undefined ? {} : { chat: made.chat }),
      ...(made.person === true ? { person: true } : {}),
      before: made.before,
      after: made.after,
      undoes: made.undoes ?? null,
      undoneBy: null,
    };
    mine.changes.push(change);
    // The last 200, as the engine keeps them.
    if (mine.changes.length > DAWG_MEMORY_LIMITS.changes) mine.changes.shift();
    return change;
  }

  /** A change as the listing shows it: undone while its chain ends in an undo. */
  #shown(mine: DawgNotes, change: KeptChange): DawgMemoryChange {
    let undone = false;
    let at = change;
    for (;;) {
      const next = mine.changes.find((one) => one.id === at.undoneBy);
      if (next === undefined) break;
      undone = !undone;
      at = next;
    }
    const { id, time, note, kind, line, about, chat, person } = change;
    return {
      id,
      time,
      note,
      kind,
      line,
      about,
      ...(chat === undefined ? {} : { chat }),
      ...(person === true ? { person } : {}),
      undone,
      cannotUndo: null,
    };
  }

  /** Rex's notes from the mockup, for the mockup's team. */
  #seed(): void {
    const now = this.#host.now();
    const rex: DawgNotes = { notes: new Map(), days: new Map(), changes: [] };
    this.#dawgs.set("d-rex00000", rex);
    const days = (n: number) => now - n * 86_400_000;
    const add = (made: Made) => this.#record(rex, made);
    for (const [name, text] of REX_NOTES) rex.notes.set(name, text);
    const withoutJuniper = REX_INDEX.replace(
      "- Scout finds, Biscuit writes, Juniper reads last.\n",
      "- Juniper reads first, then Scout finds and Biscuit writes.\n",
    );
    rex.notes.set(DAWG_MEMORY_INDEX, withoutJuniper);
    add({
      note: DAWG_MEMORY_INDEX,
      before: withoutJuniper,
      after: REX_INDEX,
      chat: { sessionId: "chat-release", title: "Release 0.9" },
      time: days(3),
    });
    const withPast = REX_INDEX.replace("# You\n", `# You\n${PAST}\n`);
    add({
      note: DAWG_MEMORY_INDEX,
      before: REX_INDEX,
      after: withPast,
      chat: { sessionId: "chat-rex-main", title: "Notes for 0.9" },
      time: earlierToday(now, 5 * 60_000),
    });
    rex.days.set(
      localDay(now),
      "# 10:41 Notes for 0.9\n\nYou asked for the notes for 0.9, ready for Friday.\n\n# 10:43 Notes for 0.9\n\nHanded Biscuit the writing.\n",
    );
    rex.days.set(
      localDay(days(4)),
      "# 14:20 Planning 0.9\n\nPlanned 0.9 with you: notes on Thursday, release on Friday 18 December.\n",
    );
    this.#about = `# Me
- I make Tally, an app that splits a bill. I work on it alone, mostly in the evenings.
- I know the code well. Tax rules I do not, so explain those.

# How to write to me
- Plain and short. If something went wrong, say that first.
- Dates day first, prices in euros.
`;
  }
}

// ---------------------------------------------------------------------------------------------
// A chat that remembers
// ---------------------------------------------------------------------------------------------

const REMEMBER = /\bremember\b[\s:,-]*(?:that\s+)?(.+)$/is;

/** What a prompt to a dawg asks it to remember, as one line; null when it asks nothing. */
export function toRemember(text: string): string | null {
  const found = REMEMBER.exec(text.trim());
  const what =
    found?.[1]
      ?.split("\n")[0]
      ?.trim()
      .replace(/[.!?]+$/, "") ?? "";
  if (what === "") return null;
  return `${what.charAt(0).toUpperCase()}${what.slice(1)}.`;
}

/**
 * The turn of a dawg's chat told to remember something: a Write of its index, the line under it
 * that says so, and a short reply. As the engine tells it, the change follows the call's result.
 */
export function rememberTurn(
  session: MockSession,
  speed: number,
  text: string,
  memory: MockDawgMemory,
): { turnId: string; steps: Step[] } {
  const dawgId = session.settings.dawg?.id ?? "";
  const line = toRemember(text) ?? text.trim();
  session.emit("session.status", { ...WORKING, message: "Working" });
  const turnId = session.ids.fresh("turn");
  session.emit("turn.started", {
    turnId,
    prompt: { content: [{ type: "text", text }], mentions: [] },
    command: null,
  });
  const messageId = session.ids.fresh("message");
  const callId = session.ids.fresh("call");
  const file = "../memory/MEMORY.md";
  const closing = "Noted. It is in my notes now, and I will use it from here on.";
  const closingId = session.ids.fresh("message");
  return {
    turnId,
    steps: [
      {
        delay: scaledDelay(500, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId });
          session.emit("message.finished", {
            turnId,
            messageId,
            text: "",
            reasoning: null,
            toolCalls: [{ toolCallId: callId, toolName: "Write" }],
          });
          session.emit("tool.started", {
            turnId,
            messageId,
            toolCallId: callId,
            toolName: "Write",
            input: { file_path: file, content: `- ${line}\n` },
          });
        },
      },
      {
        delay: scaledDelay(300, speed),
        run: () => {
          session.emit("tool.finished", {
            turnId,
            toolCallId: callId,
            toolName: "Write",
            outcome: "success",
            content: [{ type: "text", text: "The file MEMORY.md has been written." }],
            display: null,
            durationMs: 12,
          });
          const change = memory.remember(
            dawgId,
            { sessionId: session.id, title: session.settings.title ?? session.pendingTitle },
            line,
          );
          session.emit("memory.changed", { turnId, toolCallId: callId, dawgId, change });
        },
      },
      {
        delay: scaledDelay(400, speed),
        run: () => {
          session.emit("message.started", { turnId, messageId: closingId });
          session.emit("message.delta", { turnId, messageId: closingId, text: closing });
          session.emit("message.finished", {
            turnId,
            messageId: closingId,
            text: closing,
            reasoning: null,
            toolCalls: [],
          });
        },
      },
      {
        delay: scaledDelay(40, speed),
        run: () => {
          const now = session.now();
          session.emit("turn.finished", {
            turnId,
            stopReason: "completed",
            finalText: closing,
            error: null,
            durationMs: Math.max(0, now - (session.state.turn?.startedAt ?? now)),
          });
          session.emit("session.status", IDLE);
        },
      },
    ],
  };
}
