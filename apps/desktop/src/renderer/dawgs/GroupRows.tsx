/**
 * Phase 6, milestone 8: the roster's group chats, in a section of their own above the dawgs, in
 * the order they were made: up to three members' pictures with the group chat's mark, its name,
 * and one line: who is in it, who speaks, "Paused", or "Needs you". A click opens it.
 */
import type { DawgGroup, UnreadableDawgGroup } from "@dawg/protocol";
import { type KeyboardEvent, useId, useState } from "react";
import { useActions } from "../state/store.ts";
import { Icon } from "../ui/index.ts";
import { GroupStack } from "./GroupPictures.tsx";
import { GROUP_WORDS } from "./group-words.ts";
import styles from "./Roster.module.css";

export type GroupEntry =
  | { kind: "group"; id: string; group: DawgGroup }
  | { kind: "unreadable"; id: string; group: UnreadableDawgGroup };

/** The rows of this list as focus moves between them. */
const GROUP_ROW = "data-group-row";

/** The line under a group chat's name: what it is doing, or who is in it. */
export function groupLine(group: DawgGroup, names: readonly string[]): string {
  switch (group.state) {
    case "working":
      return group.stateDetail ?? GROUP_WORDS.speakingPlain;
    case "needs-you":
      return group.stateDetail ?? GROUP_WORDS.needsYou;
    case "paused":
      return group.pause === null
        ? (group.stateDetail ?? GROUP_WORDS.pausedPlain)
        : GROUP_WORDS.paused(group.pause);
    case "resting":
      return group.readOnly ? GROUP_WORDS.readOnlyLine : names.join(", ");
  }
}

function toneOf(group: DawgGroup): "need" | "work" | undefined {
  if (group.state === "needs-you") return "need";
  return group.state === "working" ? "work" : undefined;
}

function moveBetweenRows(event: KeyboardEvent<HTMLButtonElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const list = event.currentTarget.closest("ul");
  const rows = [...(list?.querySelectorAll<HTMLButtonElement>(`button[${GROUP_ROW}]`) ?? [])];
  const index = rows.indexOf(event.currentTarget);
  const next = {
    ArrowDown: Math.min(rows.length - 1, index + 1),
    ArrowUp: Math.max(0, index - 1),
    Home: 0,
    End: rows.length - 1,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  rows[next]?.focus();
}

export function GroupRows(props: {
  entries: readonly GroupEntry[];
  /** Each member's name, by id, for the line of a group chat at rest. */
  names: Readonly<Record<string, string>>;
  openId: string | null;
}) {
  const { entries, names, openId } = props;
  const actions = useActions();
  const headingId = useId();
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const tabbableId =
    [focusedId, openId].find((id) => entries.some((one) => one.id === id)) ?? entries[0]?.id;
  if (entries.length === 0) return null;
  return (
    <>
      <h2 id={headingId} className={styles.heading}>
        {GROUP_WORDS.heading}
      </h2>
      <ul className={styles.rows} aria-labelledby={headingId}>
        {entries.map((entry) => {
          const current = entry.id === openId;
          const name = entry.group.name ?? GROUP_WORDS.unnamed;
          const group = entry.kind === "group" ? entry.group : null;
          const members = group?.members.flatMap((id) => names[id] ?? []) ?? [];
          const line = group === null ? GROUP_WORDS.unreadable : groupLine(group, members);
          return (
            <li key={entry.id}>
              <div className={styles.row} data-current={current ? "true" : undefined}>
                <button
                  type="button"
                  className={styles.button}
                  aria-label={`${name}, ${GROUP_WORDS.groupWord}, ${line}`}
                  aria-current={current ? "page" : undefined}
                  title={entry.kind === "unreadable" ? entry.group.message : undefined}
                  tabIndex={entry.id === tabbableId ? 0 : -1}
                  {...{ [GROUP_ROW]: entry.id }}
                  onClick={() =>
                    group === null ? actions.showAllDawgs() : actions.openGroup(entry.id)
                  }
                  onKeyDown={moveBetweenRows}
                  onFocus={() => setFocusedId(entry.id)}
                >
                  {group === null ? (
                    <span className={styles.broken} aria-hidden="true">
                      <Icon name="alert" />
                    </span>
                  ) : (
                    <GroupStack members={group.members} lead={group.lead} state={group.state} />
                  )}
                  <span className={styles.text}>
                    <span className={styles.name}>{name}</span>
                    <span
                      className={styles.line}
                      data-tone={group === null ? undefined : toneOf(group)}
                    >
                      {line}
                    </span>
                  </span>
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
