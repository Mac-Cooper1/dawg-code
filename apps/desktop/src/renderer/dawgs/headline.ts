/**
 * The sentence at the top of All dawgs (Phase 6, milestone 4): who needs the person, what went
 * wrong and who is at work, in that order. People read it many times a day, so it says only what
 * is worth knowing: while nobody needs anything and nobody works, one short line. Milestone 13:
 * who has a report to read is said under it (`subline`), as the approved design has it; a dawg
 * with one rests meanwhile.
 */
import type { Dawg, DawgState } from "@dawg/protocol";
import { REPORT_WORDS } from "./report-words.ts";
import { counted, listed } from "./words.ts";

/** A piece of the sentence. One with a dawg is its name, and opens it. */
export interface HeadlinePart {
  text: string;
  dawgId?: string;
  /** How the name is drawn: it waits for the person, or its work failed. */
  tone?: "need" | "failed";
}

type Member = Pick<Dawg, "id" | "name" | "state">;

/** Names up to this many are all said; with more, some are counted. */
const ALL_NAMED = 3;

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * "Scout and Olive need you." with each name a piece of its own. With many, the first two are named
 * and the others counted, so there is always one to click.
 */
function named(
  members: readonly Member[],
  tone: HeadlinePart["tone"],
  one: string,
  several: string,
): HeadlinePart[] {
  const shown = members.length <= ALL_NAMED ? members : members.slice(0, 2);
  const rest = members.length - shown.length;
  const parts: HeadlinePart[] = [];
  shown.forEach((member, index) => {
    if (index > 0) parts.push({ text: index === shown.length - 1 && rest === 0 ? " and " : ", " });
    parts.push({ text: member.name, dawgId: member.id, ...(tone === undefined ? {} : { tone }) });
  });
  if (rest > 0) parts.push({ text: ` and ${counted(rest)} more` });
  parts.push({ text: ` ${members.length === 1 ? one : several}. ` });
  return parts;
}

/** "Rex and Biscuit are working.", or "Four more are working." when names would be a list. */
function atWork(members: readonly Member[], team: number, others: boolean, doing: string) {
  if (members.length <= ALL_NAMED) {
    const names = listed(members.map(({ name }) => name));
    return `${names} ${members.length === 1 ? "is" : "are"} ${doing}. `;
  }
  if (members.length === team) return `Everyone is ${doing}. `;
  return `${capital(counted(members.length))}${others ? " more" : ""} are ${doing}. `;
}

/** The sentence for a team; nothing for nobody. Its pieces, joined, have single spaces. */
export function headline(team: readonly Member[]): HeadlinePart[] {
  const inState = (state: DawgState) => team.filter((dawg) => dawg.state === state);
  const [only] = team;
  if (only === undefined) return [];
  const parts: HeadlinePart[] = [];

  const need = inState("needs-you");
  if (need.length > ALL_NAMED && need.length === team.length) {
    parts.push({ text: "Everyone needs you. " });
  } else if (need.length > 0) {
    parts.push(...named(need, "need", "needs you", "need you"));
  }
  const failed = inState("failed");
  if (failed.length > 0) {
    parts.push(...named(failed, "failed", "could not finish", "could not finish"));
  }
  for (const [state, doing] of [
    ["working", "working"],
    ["waiting-for-model", "waiting for the model"],
  ] as const) {
    const members = inState(state);
    if (members.length === 0) continue;
    parts.push({ text: atWork(members, team.length, parts.length > 0, doing) });
  }

  // Nothing going on: who is paused, by name, then who rests. While others work, a paused dawg is
  // not news (the mockup's headline leaves Juniper out).
  if (parts.length === 0) {
    const paused = inState("paused");
    // Milestone 13: one with a report to read rests; the line under says it has one.
    const resting = team.filter(({ state }) => state !== "paused");
    if (paused.length === 0 || resting.length === 0) {
      const doing = resting.length === 0 ? "paused" : "resting";
      parts.push({ text: `${team.length === 1 ? only.name : "Everyone"} is ${doing}.` });
    } else {
      parts.push(...named(paused, undefined, "is paused", "are paused"));
      if (resting.length > ALL_NAMED) parts.push({ text: "The others are resting." });
      else parts.push(...named(resting, undefined, "is resting", "are resting"));
    }
  }
  const last = parts.at(-1);
  if (last !== undefined) last.text = last.text.trimEnd();
  return parts;
}

/** Milestone 13: the line under the headline: who has a report to read. Nothing for nobody. */
export function subline(team: readonly Member[]): HeadlinePart[] {
  const finished = team.filter((dawg) => dawg.state === "finished");
  if (finished.length === 0) return [];
  const parts = named(finished, undefined, REPORT_WORDS.hasReport, REPORT_WORDS.haveReports);
  const last = parts.at(-1);
  if (last !== undefined) last.text = last.text.trimEnd();
  return parts;
}
