/**
 * Who speaks in a group chat (Phase 6, milestone 7; the spec's "Who speaks"), as data: no model, no
 * file, no clock. The engine's group chat (engine `dawgs/group-chat.ts`) asks it at each step and
 * does what it says, and the mock engine plays its scripted group chats by it.
 *
 * 1. The person's message names members with `@handle`, or every member with `@all`. With no name,
 *    the group chat's setting decides: the lead, or everyone.
 * 2. Those members speak one at a time, the lead first, then in the members' order.
 * 3. A member's message may name teammates: each one named speaks in the next round. After the
 *    first round, a member nobody named stays silent.
 * 4. The lead closes: if it spoke and a teammate spoke after it, it gets one more turn at the end,
 *    once: a pass, a stop, a failure or a pause at that turn does not bring it back.
 * 5. A member whose whole message is `pass` adds nothing, and names nobody.
 * 6. The rounds end when nobody is left, when a member names the person (`@you`), or at a limit,
 *    where they pause. Continue goes on from there under the same limits.
 *
 * `@` names count outside code only: in a fenced block or between backticks they are plain text.
 */
import type { DawgGroupPause } from "./dawg-group-fields.ts";
import type { DawgGroupAnswers, DawgGroupLimits } from "./dawg-groups.ts";
import { hiddenCharacter } from "./visible-text.ts";

/** The members of a group chat as the rounds see them. */
export interface RoundsGroup {
  /** In the order they speak after the lead. */
  members: readonly string[];
  lead: string | null;
  answers: DawgGroupAnswers;
  /** Each member's handle, lower case. */
  handles: ReadonlyMap<string, string>;
}

/** Where the rounds after one message stand. Kept as JSON while they pause. */
export interface RoundsState {
  /** The round now, counted from 1; 0 before the first. */
  round: number;
  /** Member turns taken. */
  turns: number;
  /** Still to speak in this round, in order. */
  current: string[];
  /** Named for the next round. */
  next: string[];
  /** The lead spoke in these rounds. */
  leadSpoke: boolean;
  /** A teammate spoke after the lead last did. */
  afterLead: boolean;
  /** This round is the lead's closing turn. */
  closing: boolean;
}

export type Step =
  | { kind: "speak"; id: string; round: number; closing: boolean }
  | { kind: "done" }
  | { kind: "pause"; pause: DawgGroupPause };

/** What a message names, outside code. Handles lower case. */
export interface Named {
  handles: Set<string>;
  all: boolean;
  you: boolean;
}

/** Fenced blocks (``` or ~~~, to their closing fence or the end) and spans between backticks. */
const CODE = /(^|\n)[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)|(`+)[\s\S]*?\3/g;

/**
 * An `@` with a handle's shape. Not part of an address or a path (`me@rex.dev`, `a/@b`), and not a
 * name that goes on as a domain does (`@rex.dev`); a full stop after it ends a sentence.
 */
const MENTION =
  /(^|[^\p{L}\p{M}\p{N}._%+\-/\\@])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,30}[A-Za-z0-9])?)(?![\p{L}\p{M}\p{N}_-]|\.[\p{L}\p{N}])/gu;

/** Review: what a rendered message does not show: an HTML comment, and a tag itself. */
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const TAG = /<\/?[A-Za-z][^<>]*>/g;

/**
 * Second look: what Markdown (with GFM, as the app renders it) does not show as text. A link's or an
 * image's destination and title, `[text](here "and here")`, the destination in `<>` or with
 * parentheses one deep; an image's text, which is its description; and a reference definition,
 * `[r]: here`, which shows nothing.
 */
const DESTINATION =
  /\]\((?:\s*(?:<[^>\n]*>|(?:[^()\s]|\([^()\s]*\))+))?(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g;
const IMAGE_TEXT = /!\[[^\]\n]*\]/g;
const DEFINITION =
  /^ {0,3}\[[^\]\n]+\]:[^\n]*(?:\n[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\))[ \t]*)?$/gm;

/**
 * Review: an indented code block, as Markdown reads one: lines that start with four spaces or a tab,
 * after a blank line or at the start, and the blank lines between them. One that goes on a line of
 * prose is that prose's, and shows.
 */
function blankIndentedCode(text: string): string {
  let inCode = false;
  let afterBlank = true;
  return text
    .split("\n")
    .map((line) => {
      const blank = line.trim() === "";
      if (!blank && /^( {4}|\t)/.test(line) && (inCode || afterBlank)) {
        inCode = true;
        afterBlank = false;
        return " ".repeat(line.length);
      }
      if (!blank) inCode = false;
      afterBlank = blank;
      return line;
    })
    .join("\n");
}

const blanked = (whole: string) => whole.replace(/[^\n]/g, " ");

/**
 * The names a message gives, in what it shows outside code: not in a fenced or indented code block,
 * a span between backticks, an HTML comment or a tag, a link's destination or title, an image or a
 * reference definition, nor one a character that does not show cuts short (`@sc` and a zero-width
 * space before `out`). A name ends where its handle does: a letter, a digit or a mark of any script
 * after it makes another word (`@scoutа`, with a Cyrillic a).
 */
export function namedIn(text: string): Named {
  const prose = blankIndentedCode(text.replace(CODE, blanked))
    .replace(COMMENT, blanked)
    .replace(DEFINITION, blanked)
    .replace(DESTINATION, (whole) => `]${blanked(whole.slice(1))}`)
    .replace(IMAGE_TEXT, blanked)
    .replace(TAG, blanked);
  const named: Named = { handles: new Set(), all: false, you: false };
  for (const match of prose.matchAll(MENTION)) {
    // One a character that does not show cuts short is not the name it looks like.
    const after = prose.charAt((match.index ?? 0) + match[0].length);
    if (after !== "" && hiddenCharacter(after) !== null) continue;
    const handle = (match[2] ?? "").toLowerCase();
    if (handle === "all") named.all = true;
    else if (handle === "you") named.you = true;
    else named.handles.add(handle);
  }
  return named;
}

/** A message that adds nothing: the word, alone, with any marks of emphasis or a full stop. */
export function isPass(text: string): boolean {
  return /^[\s"'*_`~.]*pass[\s"'*_`~.]*$/i.test(text);
}

/** Members in the order they speak: the lead first, then the members' order. */
export function inOrder(ids: Iterable<string>, group: RoundsGroup): string[] {
  const wanted = new Set(ids);
  const order = group.lead === null ? group.members : [group.lead, ...group.members];
  return [...new Set(order)].filter((id) => wanted.has(id) && group.members.includes(id));
}

/** The members a message names, by their handles; `@all` names every one but `except`. */
function membersNamed(named: Named, group: RoundsGroup, except: string | null): string[] {
  const ids = group.members.filter(
    (id) => id !== except && (named.all || named.handles.has(group.handles.get(id) ?? "")),
  );
  return inOrder(ids, group);
}

/** Where the rounds after the person's message start. */
export function startRounds(message: string, group: RoundsGroup): RoundsState {
  const named = membersNamed(namedIn(message), group, null);
  const first =
    named.length > 0
      ? named
      : group.answers === "everyone"
        ? inOrder(group.members, group)
        : inOrder(group.lead === null ? [] : [group.lead], group);
  return {
    round: 0,
    turns: 0,
    current: [],
    next: first,
    leadSpoke: false,
    afterLead: false,
    closing: false,
  };
}

/**
 * What happens next, and the state to go on from. A member that is no longer one is passed over
 * without a word: the person removed it.
 */
export function nextStep(
  state: RoundsState,
  group: RoundsGroup,
  limits: DawgGroupLimits,
): { step: Step; state: RoundsState } {
  let now: RoundsState = {
    ...state,
    current: state.current.filter((id) => group.members.includes(id)),
    next: state.next.filter((id) => group.members.includes(id)),
  };
  if (now.current.length === 0) {
    let coming = inOrder(now.next, group);
    let closing = false;
    if (coming.length === 0 && now.leadSpoke && now.afterLead && group.lead !== null) {
      coming = [group.lead];
      closing = true;
    }
    if (coming.length === 0) return { step: { kind: "done" }, state: now };
    if (now.round >= limits.rounds) {
      return { step: { kind: "pause", pause: { limit: "rounds", count: now.round } }, state: now };
    }
    // The closing is owed once: however the lead's closing turn goes (it speaks, passes, is
    // stopped, fails or is passed over), it is not owed again unless teammates speak after it.
    now = {
      ...now,
      round: now.round + 1,
      current: coming,
      next: [],
      closing,
      ...(closing ? { afterLead: false } : {}),
    };
  }
  if (now.turns >= limits.turns) {
    return { step: { kind: "pause", pause: { limit: "turns", count: now.turns } }, state: now };
  }
  const [id, ...rest] = now.current;
  return {
    step: { kind: "speak", id: id as string, round: now.round, closing: now.closing },
    state: { ...now, current: rest },
  };
}

/**
 * After a member's turn. `said` is its message, or null for a pass or a member passed over; a pass
 * counts as a turn, a member passed over does not (`took`).
 */
export function afterTurn(
  state: RoundsState,
  group: RoundsGroup,
  id: string,
  said: string | null,
  took: boolean,
): { state: RoundsState; you: boolean } {
  const turns = state.turns + (took ? 1 : 0);
  if (said === null) return { state: { ...state, turns }, you: false };
  const named = namedIn(said);
  const lead = id === group.lead;
  const next = inOrder([...state.next, ...membersNamed(named, group, id)], group);
  return {
    state: {
      ...state,
      turns,
      next,
      leadSpoke: state.leadSpoke || lead,
      afterLead: lead ? false : state.leadSpoke || state.afterLead,
    },
    you: named.you,
  };
}

/**
 * Continue: the same limits apply again from where the rounds paused. A round cut short at the
 * turns limit is the first of the new ones.
 */
export function continued(state: RoundsState): RoundsState {
  return { ...state, round: state.current.length > 0 ? 1 : 0, turns: 0 };
}
