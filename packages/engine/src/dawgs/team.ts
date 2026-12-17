/**
 * A dawg's teammates (Phase 6, milestone 6; the spec's "What a dawg is", the prompt): every other
 * dawg's handle, name, role and description, and whether this one may hand it work. Never another
 * dawg's instructions, memory, home or grants.
 *
 * In the prompt they come after the dawg's own instructions and `ABOUT.md`, and before its memory.
 * The start of a chat's prompt is kept (./role.ts), so a change to the team reaches a chat only at
 * a new chat, a run or a compaction. `DawgList` gives the team as it is now, with each one's state.
 */
import type { Dawg } from "@dawg/protocol";
import type { DawgRecord } from "./record.ts";
import { TEAM } from "./words.ts";

/** The tools a dawg hands work with; offered only in a dawg's chats and runs. */
export const DAWG_LIST = "DawgList";
export const DAWG_SEND = "DawgSend";

/** A teammate as the prompt and `DawgList` show it: what the person wrote, nothing else. */
export interface Teammate {
  id: string;
  handle: string;
  name: string;
  role: string;
  description: string;
  paused: boolean;
}

export function teammateOf(record: DawgRecord): Teammate {
  const { id, handle, name, role, description, paused } = record;
  return { id, handle, name, role, description, paused };
}

/** Whether a dawg's grant lets it hand work to this one, without asking the person. */
export function mayHandTo(sender: DawgRecord, teammateId: string): boolean {
  const { dawgs } = sender.grants;
  return dawgs === "all" || dawgs.includes(teammateId);
}

/** Whether a dawg has the tool that hands work over, after its list of tools. */
export function canHandOff(record: DawgRecord): boolean {
  return record.tools === "all" || record.tools.includes(DAWG_SEND);
}

/**
 * The teammates' part of a dawg's prompt, or "" when it has none. In the order the dawgs were
 * made, so the bytes are the same for every chat and run made at one time.
 */
export function teamText(self: DawgRecord, others: readonly DawgRecord[]): string {
  const team = others.filter((other) => other.id !== self.id);
  if (team.length === 0) return "";
  const sends = canHandOff(self);
  const rows = team.map(({ id, handle, name, role, description }) =>
    TEAM.row(handle, name, role, description, sends ? mayHandTo(self, id) : null),
  );
  return [
    TEAM.heading,
    "",
    TEAM.intro,
    "",
    ...rows,
    "",
    sends ? TEAM.howToSend : TEAM.cannotSend,
    TEAM.teammatesWords,
  ].join("\n");
}

/** `DawgList`'s answer: the team as it is now. */
export function teamList(self: DawgRecord, team: readonly Dawg[]): string {
  const others = team.filter((dawg) => dawg.id !== self.id);
  if (others.length === 0) return "You have no teammates.";
  const sends = canHandOff(self);
  return others
    .map((dawg) => {
      const may = !sends
        ? "you cannot hand it work"
        : mayHandTo(self, dawg.id)
          ? "you may hand it work"
          : "the person is asked first";
      // Review: the state alone. Its line can name what a model chose (a file, a call), which is
      // no text for a teammate's prompt.
      const state = dawg.state === "resting" ? "free" : dawg.state.replace("-", " ");
      return `@${dawg.handle}: ${dawg.name}, ${dawg.role}. ${dawg.description} Now ${state}; ${may}.`;
    })
    .join("\n");
}
