import { ContextMenu, DropdownMenu } from "radix-ui";
import { type DragEvent, type KeyboardEvent, useRef, useState } from "react";
import menu from "../app/menu.module.css";
import { run } from "../app/run.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { useFocusFallback } from "../ui/focus.ts";
import { Icon, IconButton, type IconName } from "../ui/index.ts";
import { DawgPicture } from "./DawgPicture.tsx";
import { DeleteDawg } from "./DeleteDawg.tsx";
import { nextShort } from "./job-schedule.ts";
import { JOB_WORDS } from "./job-words.ts";
import styles from "./Roster.module.css";
import { REPORT_WORDS } from "./report-words.ts";
import { entryName, nextJobAt, type RosterEntry, readOut, stateLine, toneOf } from "./select.ts";
import { WORDS } from "./words.ts";

/** The roster's rows as focus moves between them: the one Tab reaches, then the arrows. */
export const ROW_ATTRIBUTE = "data-dawg-row";

/** After a row leaves with focus in it: the row Tab reaches now, else All dawgs. */
function focusAnotherRow(): void {
  const row = document.querySelector<HTMLElement>(`button[${ROW_ATTRIBUTE}][tabindex='0']`);
  (row ?? document.querySelector<HTMLElement>("button[data-all-dawgs]"))?.focus();
}

interface RowAction {
  id: string;
  label: string;
  icon: IconName;
  disabled?: boolean;
  danger?: boolean;
  run(): void;
}

export interface RosterRowProps {
  entry: RosterEntry;
  current: boolean;
  /** One row is in the tab order; the arrows move between the rows. */
  tabbable: boolean;
  /** Its place in the roster, from 0, and how many there are. Null while a search hides some. */
  place: { index: number; of: number } | null;
  /** Where a row being dragged over this one would land. */
  drop: "before" | "after" | null;
  dragging: boolean;
  /** A row is being dragged: this one can be dropped on. Nothing else dragged over it can. */
  accepts: boolean;
  onKeyDown(event: KeyboardEvent<HTMLButtonElement>): void;
  onFocus(): void;
  onMove(step: -1 | 1): void;
  onDragStart(): void;
  onDragOver(edge: "before" | "after"): void;
  onDrop(): void;
  onDragEnd(): void;
}

/** A dawg in the sidebar: its picture and state, its name, and one line under it. */
export function RosterRow(props: RosterRowProps) {
  const { entry, place, tabbable } = props;
  const { id } = entry;
  const name = entryName(entry);
  const actions = useActions();
  const [deleting, setDeleting] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useFocusFallback(row, focusAnotherRow);
  // The question opens once the menu has closed: an open menu would take the focus back from it.
  const askAfterMenu = useRef(false);

  const dawg = entry.kind === "dawg" ? entry.dawg : null;
  // Milestone 13: its notifications are off (Settings' `mutedDawgs`).
  const muted = useAppStore((state) => state.settings.mutedDawgs.includes(id));
  const remove: RowAction = {
    id: "delete",
    label: WORDS.delete,
    icon: "trash",
    danger: true,
    run: () => {
      askAfterMenu.current = true;
    },
  };
  // One that cannot be read can only be deleted.
  const menuActions: readonly RowAction[] =
    dawg === null
      ? [remove]
      : [
          { id: "edit", label: WORDS.edit, icon: "edit", run: () => actions.openDawg(id, "about") },
          {
            id: "copy",
            label: WORDS.copy,
            icon: "copy",
            run: () => run(actions.newDawg({ kind: "dawg", dawgId: id })),
          },
          // Milestone 9: its record and instructions, as a folder.
          {
            id: "export",
            label: WORDS.export,
            icon: "download",
            run: () => run(actions.exportDawg(id)),
          },
          {
            id: "pause",
            label: dawg.paused ? WORDS.resume : WORDS.pause,
            icon: dawg.paused ? "play" : "pause",
            run: () => run(actions.setDawgPaused(id, !dawg.paused)),
          },
          // Milestone 13: its notifications, on or off.
          {
            id: "mute",
            label: muted ? REPORT_WORDS.unmute : REPORT_WORDS.mute,
            icon: muted ? "bell" : "bell-off",
            run: () => run(actions.setDawgMuted(id, !muted)),
          },
          {
            id: "up",
            label: WORDS.up,
            icon: "up",
            disabled: place === null || place.index === 0,
            run: () => props.onMove(-1),
          },
          {
            id: "down",
            label: WORDS.down,
            icon: "chevron-down",
            disabled: place === null || place.index === place.of - 1,
            run: () => props.onMove(1),
          },
          remove,
        ];
  const onCloseAutoFocus = (event: Event) => {
    if (!askAfterMenu.current) return;
    askAfterMenu.current = false;
    event.preventDefault();
    setDeleting(true);
  };
  const edgeOf = (event: DragEvent<HTMLElement>): "before" | "after" => {
    const box = event.currentTarget.getBoundingClientRect();
    return event.clientY < box.top + box.height / 2 ? "before" : "after";
  };

  // Milestone 15: a resting dawg says when it runs a job next, in place of its role.
  const next = dawg === null ? null : nextJobAt(dawg);
  const line =
    dawg === null
      ? WORDS.unreadable
      : (stateLine(dawg) ??
        (next === null ? dawg.role : JOB_WORDS.nextShort(nextShort(next, Date.now()))));
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        {/* Dragging is a pointer's way to what the menu's Move up and Move down do. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: see above */}
        <div
          ref={row}
          className={styles.row}
          data-current={props.current ? "true" : undefined}
          data-drop={props.drop ?? undefined}
          data-dragging={props.dragging ? "true" : undefined}
          onDragOver={(event) => {
            if (!props.accepts) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            props.onDragOver(edgeOf(event));
          }}
          onDrop={(event) => {
            if (!props.accepts) return;
            event.preventDefault();
            props.onDrop();
          }}
        >
          <button
            ref={button}
            type="button"
            className={styles.button}
            aria-label={
              entry.kind === "dawg"
                ? `${readOut(entry.dawg)}${muted ? `, ${REPORT_WORDS.muted}` : ""}`
                : `${name}, ${entry.dawg.message}`
            }
            aria-current={props.current ? "page" : undefined}
            title={entry.kind === "unreadable" ? entry.dawg.message : undefined}
            tabIndex={tabbable ? 0 : -1}
            {...{ [ROW_ATTRIBUTE]: id }}
            onClick={() => (dawg === null ? actions.showAllDawgs() : actions.openDawg(id))}
            onKeyDown={props.onKeyDown}
            onFocus={props.onFocus}
            draggable={place !== null}
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", name);
              props.onDragStart();
            }}
            onDragEnd={props.onDragEnd}
          >
            {dawg === null ? (
              <span className={styles.broken} aria-hidden="true">
                <Icon name="alert" />
              </span>
            ) : (
              <DawgPicture picture={dawg.picture} size={30} state={dawg.state} dawgId={id} />
            )}
            <span className={styles.text}>
              <span className={styles.nameRow}>
                <span className={styles.name}>{name}</span>
                {muted && (
                  <span className={styles.muted} title={REPORT_WORDS.muted}>
                    <Icon name="bell-off" size={12} />
                  </span>
                )}
              </span>
              <span
                className={styles.line}
                data-tone={dawg === null ? undefined : toneOf(dawg.state)}
              >
                {line}
              </span>
            </span>
          </button>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <IconButton
                icon="more"
                size="sm"
                label={WORDS.more(name)}
                className={styles.more}
                tabIndex={tabbable ? 0 : -1}
              />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content
                className={`${menu.content} ${menu.narrow}`}
                align="end"
                sideOffset={4}
                onCloseAutoFocus={onCloseAutoFocus}
              >
                {menuActions.map((action) => (
                  <DropdownMenu.Item
                    key={action.id}
                    className={itemClass(action)}
                    disabled={action.disabled ?? false}
                    onSelect={action.run}
                  >
                    <Icon name={action.icon} size={14} className={menu.icon} />
                    {action.label}
                  </DropdownMenu.Item>
                ))}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className={`${menu.content} ${menu.narrow}`}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {menuActions.map((action) => (
            <ContextMenu.Item
              key={action.id}
              className={itemClass(action)}
              disabled={action.disabled ?? false}
              onSelect={action.run}
            >
              <Icon name={action.icon} size={14} className={menu.icon} />
              {action.label}
            </ContextMenu.Item>
          ))}
        </ContextMenu.Content>
      </ContextMenu.Portal>
      <DeleteDawg
        dawgId={id}
        name={name}
        open={deleting}
        onOpenChange={setDeleting}
        onCloseAutoFocus={(event) => {
          // Back to the row, which stays until the engine has put the dawg away.
          event.preventDefault();
          button.current?.focus();
        }}
      />
    </ContextMenu.Root>
  );
}

function itemClass(action: RowAction): string {
  return [menu.item, menu.simple, action.danger === true && menu.danger].filter(Boolean).join(" ");
}
