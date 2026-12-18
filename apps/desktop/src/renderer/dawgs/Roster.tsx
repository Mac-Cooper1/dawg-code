import { type KeyboardEvent, useId, useRef, useState } from "react";
import { run } from "../app/run.ts";
import frame from "../sidebar/Sidebar.module.css";
import { SidebarFooter } from "../sidebar/SidebarFooter.tsx";
import { movedTo } from "../state/dawgs.ts";
import { selectModelFooter } from "../state/selectors.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { useFocusFallback } from "../ui/focus.ts";
import { Icon } from "../ui/index.ts";
import { GroupRows } from "./GroupRows.tsx";
import { ROSTER_SEARCH_ID } from "./ids.ts";
import { NewMenu } from "./NewMenu.tsx";
import styles from "./Roster.module.css";
import { ROW_ATTRIBUTE, RosterRow } from "./RosterRow.tsx";
import { REPORT_WORDS } from "./report-words.ts";
import { SideSwitch } from "./SideSwitch.tsx";
import {
  entryName,
  matching,
  matchingGroups,
  selectGroupEntries,
  selectNames,
  selectRoster,
} from "./select.ts";
import { WORDS } from "./words.ts";

/** ↑ and ↓ move between the rows, Home and End go to the first and last. */
function moveBetweenRows(event: KeyboardEvent<HTMLButtonElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const list = event.currentTarget.closest("ul");
  const rows = [...(list?.querySelectorAll<HTMLButtonElement>(`button[${ROW_ATTRIBUTE}]`) ?? [])];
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

/**
 * The sidebar on the Dawgs side: every dawg, always, in the person's order. A row never moves
 * because of what its dawg is doing; its mark and the count on the switch say that.
 */
export function Roster() {
  const entries = useAppStore(selectRoster);
  const search = useAppStore((state) => state.layout.dawgs.search);
  const place = useAppStore((state) => state.layout.dawgs.place);
  const ready = useAppStore((state) => state.dawgs.phase === "ready");
  const footer = useAppStore(selectModelFooter);
  const width = useAppStore((state) => state.layout.sidebarWidth);
  // Milestone 13: "Pause all" is on; review: or the Dawgs settings cannot be read, and nothing runs.
  const pausedAll = useAppStore((state) => state.dawgs.activity.pauseAll === true);
  const settingsProblem = useAppStore((state) => state.dawgs.activity.settingsProblem);
  const actions = useActions();
  const headingId = useId();
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; edge: "before" | "after" } | null>(null);
  const [said, setSaid] = useState("");
  // Hidden with focus inside (⌘B): focus goes to the message field, or to the page.
  const ref = useRef<HTMLElement>(null);
  useFocusFallback(ref);

  const shown = matching(entries, search);
  const groups = useAppStore(selectGroupEntries);
  const shownGroups = matchingGroups(groups, search);
  const names = useAppStore(selectNames);
  const order = entries.map(({ id }) => id);
  const openId = place.kind === "dawg" ? place.dawgId : null;
  const tabbableId =
    [focusedId, openId].find((id) => shown.some((one) => one.id === id)) ?? shown[0]?.id;
  // With some of them hidden, a place in the list would not be the place it looks like.
  const whole = shown.length === entries.length;

  const move = (id: string, to: number) => {
    const entry = entries.find((one) => one.id === id);
    if (entry === undefined || order[to] === id) return;
    const at = movedTo(order, id, to).indexOf(id);
    setSaid(WORDS.moved(entryName(entry), at + 1, order.length));
    run(actions.moveDawg(id, to));
  };
  const endDrag = () => {
    setDragged(null);
    setDrop(null);
  };
  const onDrop = () => {
    if (dragged !== null && drop !== null && drop.id !== dragged) {
      const others = order.filter((id) => id !== dragged);
      move(dragged, others.indexOf(drop.id) + (drop.edge === "after" ? 1 : 0));
    }
    endDrag();
  };

  return (
    <nav ref={ref} className={frame.sidebar} style={{ width }} aria-label={WORDS.sidebar}>
      <div className={frame.top}>
        <SideSwitch />
        {/* Milestone 8: a new dawg, or a new group chat. */}
        <NewMenu />
        <div className={frame.search}>
          <Icon name="search" size={14} />
          <input
            id={ROSTER_SEARCH_ID}
            type="search"
            className={frame.searchInput}
            placeholder={WORDS.search}
            aria-label={WORDS.search}
            autoComplete="off"
            spellCheck={false}
            value={search}
            onChange={(event) => actions.searchDawgs(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || search === "") return;
              // Esc clears the search first; it must not also stop the chat that shows.
              event.preventDefault();
              event.stopPropagation();
              actions.searchDawgs("");
            }}
          />
        </div>
      </div>
      <div className={frame.list}>
        {settingsProblem !== null && (
          <div className={styles.pausedAll} role="status" title={settingsProblem}>
            <Icon name="alert" size={14} />
            <span className={styles.pausedAllText}>{REPORT_WORDS.settingsProblemShort}</span>
            <button
              type="button"
              className={styles.resumeAll}
              onClick={() => {
                actions.setSettingsPage("dawgs");
                actions.setView("settings");
              }}
            >
              {REPORT_WORDS.dawgsSettings}
            </button>
          </div>
        )}
        {pausedAll && settingsProblem === null && (
          <div className={styles.pausedAll} role="status">
            <Icon name="pause" size={14} />
            <span className={styles.pausedAllText}>{REPORT_WORDS.allPaused}</span>
            <button
              type="button"
              className={styles.resumeAll}
              onClick={() => run(actions.setPauseAll(false))}
            >
              {WORDS.resume}
            </button>
          </div>
        )}
        <button
          type="button"
          className={styles.all}
          aria-current={place.kind === "all" ? "page" : undefined}
          data-all-dawgs=""
          onClick={() => actions.showAllDawgs()}
        >
          <Icon name="grid" />
          {WORDS.all}
        </button>
        {/* Milestone 8: the group chats, above the dawgs. */}
        <GroupRows
          entries={shownGroups}
          names={names}
          openId={place.kind === "group" ? place.groupId : null}
        />
        {shown.length > 0 && (
          <>
            <h2 id={headingId} className={styles.heading}>
              {WORDS.tab}
            </h2>
            <ul className={styles.rows} aria-labelledby={headingId}>
              {shown.map((entry, index) => (
                <li key={entry.id}>
                  <RosterRow
                    entry={entry}
                    current={entry.id === openId}
                    tabbable={entry.id === tabbableId}
                    place={whole ? { index, of: order.length } : null}
                    drop={
                      drop !== null &&
                      drop.id === entry.id &&
                      dragged !== null &&
                      dragged !== drop.id
                        ? drop.edge
                        : null
                    }
                    dragging={dragged === entry.id}
                    accepts={dragged !== null}
                    onKeyDown={moveBetweenRows}
                    onFocus={() => setFocusedId(entry.id)}
                    onMove={(step) => move(entry.id, index + step)}
                    onDragStart={() => setDragged(entry.id)}
                    onDragOver={(edge) => {
                      if (drop?.id !== entry.id || drop.edge !== edge)
                        setDrop({ id: entry.id, edge });
                    }}
                    onDrop={onDrop}
                    onDragEnd={endDrag}
                  />
                </li>
              ))}
            </ul>
          </>
        )}
        {ready && shown.length === 0 && shownGroups.length === 0 && (
          <p className={frame.emptyList}>{entries.length === 0 ? WORDS.none : WORDS.noMatch}</p>
        )}
      </div>
      <div className="vh" role="status" aria-live="polite">
        {said}
      </div>
      <SidebarFooter
        footer={footer}
        onOpenModelSettings={() => {
          actions.setSettingsPage("models");
          actions.setView("settings");
        }}
      />
    </nav>
  );
}
