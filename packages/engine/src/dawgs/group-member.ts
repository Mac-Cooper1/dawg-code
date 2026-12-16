/**
 * A member of a group chat, as its own session sees it (Phase 6, milestone 7; the spec's "How it
 * is built"). Each member speaks in a member session of its own, in its folder: an ordinary
 * session of that dawg, opened by ./chats.ts (`openMember`). What reaches it is dawg-code's:
 *
 * - on its first turn, the group's note: the members with their roles and descriptions, the lead
 *   and the rules. A message, never part of its prompt's start, which stays the one its chats use;
 * - at each turn, the lines said since it last spoke, each labelled with who said it. The person's
 *   lines are the person's word. A teammate's are quoted line by line, with what hides or reorders
 *   text written out, and labelled as its words, never the person's: they can pass for neither a
 *   label of dawg-code's nor the person's line.
 *
 * Bounded: one line gives at most `LINE_CHARACTERS`, and the whole message at most
 * `MESSAGE_CHARACTERS`; the oldest lines are left out first, and the message says so.
 */
import { visibleText } from "@dawg/protocol";
import type { LoggedEvent } from "../runtime/event-log.ts";
import { GROUPS, type GroupMemberWords } from "./words.ts";

/** What a member session is given of its group chat (../runtime/session.ts, `RuntimeInit.member`). */
export interface DawgMemberLink {
  readonly group: { id: string; name: string };
  /** The group chat's events: its turns' prompts are the person's messages there. */
  personEvents(): readonly LoggedEvent[];
}

/** One line of a group chat: the person's, or a member's message. */
export interface GroupLine {
  /** Null: the person. */
  from: { id: string; name: string; handle: string } | null;
  text: string;
}

/** A dawg spoke in a group chat, for its chats' next turn (./chats.ts, `spoke`). */
export interface SpokeEntry {
  dawgId: string;
  group: string;
  time: number;
}

/** The most of one line a member is given. */
export const LINE_CHARACTERS = 16_000;
/** The most of the lines a member is given at once. */
export const MESSAGE_CHARACTERS = 64_000;

function clock(time: number): string {
  const at = new Date(time);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** For a chat's note: when, and in which group chat. */
export function spokeLine(entry: SpokeEntry): string {
  return GROUPS.spokeLine(clock(entry.time), entry.group);
}

/** Text quoted line by line, so nothing in it can pass for a label of dawg-code's. */
function quoted(text: string): string {
  return text
    .split(/\r\n?|\n|\u2028|\u2029|\u0085/)
    .map((line) => `> ${line}`)
    .join("\n");
}

function cut(text: string): string {
  if (text.length <= LINE_CHARACTERS) return text;
  const end = /[\uD800-\uDBFF]/.test(text.charAt(LINE_CHARACTERS - 1))
    ? LINE_CHARACTERS - 1
    : LINE_CHARACTERS;
  return `${text.slice(0, end)}\n${GROUPS.cut(text.length - end)}`;
}

/** One line as a member reads it. `members` are the ids of the members now. */
function shownLine(line: GroupLine, members: ReadonlySet<string>): string {
  if (line.from === null) return `${GROUPS.personSaid}\n${quoted(cut(line.text))}`;
  const label = members.has(line.from.id)
    ? GROUPS.teammateSaid(line.from.name, line.from.handle)
    : GROUPS.formerSaid(line.from.name);
  // A teammate's words with nothing hidden in them: they cannot reorder the labels around them.
  return `${label}\n${quoted(cut(visibleText(line.text)))}`;
}

/**
 * The message a member gets at its turn: the lines since it last spoke, newest last, within the
 * bound. `self` is the member's id; its own lines are left out, it wrote them.
 */
export function linesMessage(input: {
  group: string;
  lines: readonly GroupLine[];
  self: string;
  members: ReadonlySet<string>;
  /** It joined after the group chat began: these lines were before it, and are left out. */
  joined?: { before: number };
}): { text: string; teammates: boolean } {
  const theirs = input.lines.filter((line) => line.from?.id !== input.self);
  const shown: string[] = [];
  let size = 0;
  let left = 0;
  for (let i = theirs.length - 1; i >= 0; i -= 1) {
    const text = shownLine(theirs[i] as GroupLine, input.members);
    if (shown.length > 0 && size + text.length > MESSAGE_CHARACTERS) {
      left = i + 1;
      break;
    }
    shown.unshift(text);
    size += text.length + 2;
  }
  const kept = theirs.slice(left);
  const teammates = kept.some((line) => line.from !== null);
  const header =
    input.joined === undefined
      ? GROUPS.linesHeader(input.group)
      : GROUPS.joined(kept.length, input.joined.before + left);
  const parts = [
    header,
    ...(input.joined === undefined && left > 0 ? [GROUPS.linesLeftOut(left)] : []),
    ...(shown.length === 0 ? [GROUPS.nothingNew] : shown),
  ];
  return { text: parts.join("\n\n"), teammates };
}

/** dawg-code's note before a member's lines: the group's note on its first turn, then whose turn. */
export function memberNote(input: {
  group: string;
  first: boolean;
  closing: boolean;
  members: readonly GroupMemberWords[];
  everyone: boolean;
}): string {
  const turn = input.closing ? GROUPS.closing(input.group) : GROUPS.turn(input.group);
  if (!input.first) return turn;
  return `${GROUPS.note({ group: input.group, members: input.members, everyone: input.everyone })}\n\n${turn}`;
}
