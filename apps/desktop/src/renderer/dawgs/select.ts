/**
 * What the Dawgs tab shows, from the state (Phase 6, milestone 4). Memoised as the sessions'
 * selectors are (state/selectors.ts), so a chat's streamed words re-render nothing here.
 */
import type { Dawg, DawgState, SessionSummary, UnreadableDawg } from "@dawg/protocol";
import { type DawgsState, rosterOrder, shownChat } from "../state/dawgs.ts";
import { createKeyedMemo, stable } from "../state/memo.ts";
import { selectSessionTitleBar } from "../state/selectors.ts";
import type { AppStore, TitleBarView } from "../state/types.ts";
import type { GroupEntry } from "./GroupRows.tsx";
import { nextPhrase } from "./job-schedule.ts";
import { JOB_WORDS } from "./job-words.ts";
import { STATE_NAMES, WORDS } from "./words.ts";

/** One line of the roster: a dawg, or a folder that cannot be read. */
export type RosterEntry =
  | { kind: "dawg"; id: string; dawg: Dawg }
  | { kind: "unreadable"; id: string; dawg: UnreadableDawg };

const rosterMemo = createKeyedMemo<readonly RosterEntry[]>(2);

/**
 * Milestone 13: a dawg under "Pause all": nothing of it starts by itself, so it shows paused, but
 * for what waits on the person (an ask stays open) and a chat the person has at work.
 */
export function underPauseAll(dawg: Dawg, pauseAll: boolean | null): Dawg {
  if (pauseAll !== true || dawg.state === "needs-you" || dawg.state === "working") return dawg;
  return dawg.state === "paused" ? dawg : { ...dawg, state: "paused", stateDetail: null };
}

const pausedMemo = new WeakMap<Dawg, Dawg>();

/** Every dawg in the person's order; under "Pause all", shown paused (`underPauseAll`). */
export function selectRoster(state: Pick<AppStore, "dawgs">): readonly RosterEntry[] {
  const { dawgs, unreadable, made, order } = state.dawgs;
  const { pauseAll } = state.dawgs.activity;
  const shown = (dawg: Dawg) => {
    if (pauseAll !== true) return dawg;
    let paused = pausedMemo.get(dawg);
    if (paused === undefined) {
      paused = underPauseAll(dawg, pauseAll);
      pausedMemo.set(dawg, paused);
    }
    return paused;
  };
  return rosterMemo.get("roster", [dawgs, unreadable, made, order, pauseAll], () =>
    rosterOrder({ made, order }).flatMap((id): RosterEntry[] => {
      const found = dawgs[id];
      const dawg = found === undefined ? undefined : shown(found);
      if (dawg !== undefined) return [{ kind: "dawg", id, dawg }];
      const broken = unreadable[id];
      return broken === undefined ? [] : [{ kind: "unreadable", id, dawg: broken }];
    }),
  );
}

const groupsMemo = createKeyedMemo<readonly GroupEntry[]>(2);

/** Milestone 8: every group chat, in the order they were made. */
export function selectGroupEntries(state: Pick<AppStore, "dawgs">): readonly GroupEntry[] {
  const { groups, unreadable, made } = state.dawgs.groups;
  return groupsMemo.get("groups", [groups, unreadable, made], () =>
    made.flatMap((id): GroupEntry[] => {
      const group = groups[id];
      if (group !== undefined) return [{ kind: "group", id, group }];
      const broken = unreadable[id];
      return broken === undefined ? [] : [{ kind: "unreadable", id, group: broken }];
    }),
  );
}

const namesMemo = createKeyedMemo<Readonly<Record<string, string>>>(2);

/** Milestone 8: each dawg's name by its id, for what names the members of a group chat. */
export function selectNames(state: Pick<AppStore, "dawgs">): Readonly<Record<string, string>> {
  const { dawgs } = state.dawgs;
  return namesMemo.get("names", [dawgs], () =>
    Object.fromEntries(Object.values(dawgs).map(({ id, name }) => [id, name])),
  );
}

/** Milestone 8: the group chats whose name holds what was typed. */
export function matchingGroups(
  entries: readonly GroupEntry[],
  search: string,
): readonly GroupEntry[] {
  const query = search.trim().toLowerCase();
  if (query === "") return entries;
  return entries.filter((entry) => (entry.group.name ?? "").toLowerCase().includes(query));
}

/** Those whose name or role holds what was typed. */
export function matching(entries: readonly RosterEntry[], search: string): readonly RosterEntry[] {
  const query = search.trim().toLowerCase();
  if (query === "") return entries;
  return entries.filter((entry) => {
    const role = entry.kind === "dawg" ? entry.dawg.role : "";
    return `${entryName(entry)} ${role}`.toLowerCase().includes(query);
  });
}

export function entryName(entry: RosterEntry): string {
  return entry.dawg.name ?? WORDS.unnamed;
}

/** Why it waits or what it does, in the words under its name. Null while it rests. */
export function stateLine(dawg: Pick<Dawg, "state" | "stateDetail">): string | null {
  const { state, stateDetail } = dawg;
  if (state === "resting") return null;
  if (state === "needs-you") return WORDS.needs(stateDetail);
  return (state === "paused" ? null : stateDetail) ?? STATE_NAMES[state];
}

/**
 * Milestone 15: when a resting dawg with nothing else to say runs a job next, for its row, its
 * card and its header; null otherwise.
 */
export function nextJobAt(dawg: Pick<Dawg, "state" | "stateDetail" | "nextJobAt">): number | null {
  if (dawg.state !== "resting" || dawg.stateDetail !== null) return null;
  return dawg.nextJobAt ?? null;
}

/** How a line about a state is coloured. */
export function toneOf(state: DawgState): "need" | "failed" | "work" | undefined {
  if (state === "needs-you") return "need";
  if (state === "failed") return "failed";
  return state === "working" ? "work" : undefined;
}

/** A dawg read out: "Scout, Researcher, Needs you: open a new site". */
export function readOut(dawg: Dawg, now = Date.now()): string {
  const state = STATE_NAMES[dawg.state];
  const line = stateLine(dawg);
  const said =
    line === null || line === state ? state : line.startsWith(state) ? line : `${state}: ${line}`;
  // Milestone 15: and when it runs a job next.
  const next = nextJobAt(dawg);
  const when = next === null ? [] : [JOB_WORDS.nextRun(nextPhrase(next, now))];
  return [dawg.name, dawg.role, said, ...when].join(", ");
}

const titleMemo = createKeyedMemo<TitleBarView>(2);

/** The title bar on the Dawgs side: the tab's name, and the panes' buttons while a chat shows. */
export function selectDawgsTitleBar(state: AppStore): TitleBarView {
  const chat = selectSessionTitleBar(state, shownChat(state.layout));
  return titleMemo.get("title", [chat], (previous) =>
    stable(previous, {
      ...chat,
      title: WORDS.tab,
      projectName: null,
      worktreeLabel: null,
      worktreeTitle: null,
      agentName: null,
    }),
  );
}

export interface ChatRow {
  id: string;
  name: string;
  main: boolean;
}

/** A dawg's chats for the menu: the main one first, then the others by their latest activity. */
export function chatRows(
  dawgs: Pick<DawgsState, "chats" | "mainChats">,
  dawgId: string,
): readonly ChatRow[] {
  const listed: readonly SessionSummary[] = dawgs.chats[dawgId] ?? [];
  const main = dawgs.mainChats[dawgId];
  const isMain = (chat: SessionSummary) =>
    main === undefined ? chat.dawg?.main === true : chat.id === main;
  const others = listed.filter((chat) => !isMain(chat) && !chat.archived);
  return [
    { id: main ?? "main", name: WORDS.mainChat, main: true },
    ...others.map(({ id, title }) => ({ id, name: title ?? WORDS.untitledChat, main: false })),
  ];
}
