import { ContextMenu, DropdownMenu } from "radix-ui";
import { type KeyboardEvent, type MouseEvent, useEffect, useId, useRef, useState } from "react";
import menu from "../app/menu.module.css";
import { endSessionDrag, startSessionDrag } from "../app/session-drag.ts";
import type { SidebarRow } from "../state/types.ts";
import { focusMessageField, useFocusFallback } from "../ui/focus.ts";
import { ConfirmDialog, Icon, IconButton, type IconName } from "../ui/index.ts";
import { RenameField } from "./RenameField.tsx";
import styles from "./Sidebar.module.css";
import { StatusMark } from "./StatusMark.tsx";

type RowAction = "beside" | "rename" | "fork" | "unread" | "archive" | "delete";

const ROW_ACTIONS: readonly { id: RowAction; label: string; icon: IconName }[] = [
  // Round 6: split view. Offered when the list can open one (`onOpenBeside`).
  { id: "beside", label: "Open beside", icon: "split" },
  { id: "rename", label: "Rename", icon: "edit" },
  { id: "fork", label: "Fork", icon: "fork" },
  { id: "unread", label: "Mark as unread", icon: "unread" },
  { id: "archive", label: "Archive", icon: "archive" },
  { id: "delete", label: "Delete…", icon: "trash" },
];

/**
 * After a row with focus leaves the list (its session deleted or archived): the list's current
 * row, else the message field.
 */
function focusCurrentRow(): void {
  const current = document.querySelector<HTMLElement>("button[data-session-row][tabindex='0']");
  if (current) current.focus();
  else focusMessageField();
}

/** Marks of a session whose turn still runs (waiting on the model or on the person included). */
const RUNNING_MARKS: ReadonlySet<SidebarRow["mark"]> = new Set(["working", "queued", "needs-you"]);

export interface SessionRowProps {
  row: SidebarRow;
  onSelect(): void;
  onRename(title: string): void;
  onFork(): void;
  onMarkUnread(): void;
  onArchive(): void;
  /** Called once the person has confirmed. */
  onDelete(): void;
  /**
   * Round 6: opens the session beside the one that shows (split view): the menus' "Open beside",
   * ⌥-click, ⌥⏎, and dragging the row onto the main column.
   */
  onOpenBeside?(): void;
  /**
   * The sidebar's list keeps one row in the tab order (roving focus); arrows move between rows.
   * False takes this row and its "…" button out of the tab order. Default true.
   */
  tabbable?: boolean;
  /** Keys on the row: the sidebar moves focus between rows with the arrows. */
  onRowKeyDown?(event: KeyboardEvent<HTMLButtonElement>): void;
  /** The row's button took focus. */
  onRowFocus?(): void;
}

/**
 * The row's accessible name: title, status and time, as one sentence. Set explicitly so the parts
 * are separated (screen readers would otherwise run "WorkingFix the…" together). The subtitle
 * usually starts with the status ("Needs you: run a command"); then the status is not repeated.
 */
export function rowName(row: SidebarRow): string {
  const parts = [row.title];
  if (!row.subtitle?.startsWith(row.markLabel)) parts.push(row.markLabel);
  if (row.subtitle) parts.push(row.subtitle);
  if (row.worktree) parts.push("in a worktree");
  parts.push(row.timeLabel);
  return parts.join(", ");
}

/** The delete confirmation's text: what goes, that it is for good, and what stops. */
function DeleteText({ row }: { row: SidebarRow }) {
  return (
    <>
      <p>The session and its transcript are deleted for good. This cannot be undone.</p>
      {RUNNING_MARKS.has(row.mark) && <p>dawg is working in it: the running turn stops first.</p>}
    </>
  );
}

/**
 * One session in the sidebar: status mark, title, subtitle and time. Its actions are in a context
 * menu (right click) and behind a "…" button that shows on hover and focus. Delete asks first.
 */
export function SessionRow(props: SessionRowProps) {
  const { row } = props;
  const tabbable = props.tabbable ?? true;
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const rowButton = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const besideId = useId();
  useFocusFallback(rowRef, focusCurrentRow);
  // Rename and the delete dialog start once their menu has closed. While a menu is open it traps
  // focus, so a field that mounted earlier would lose focus to it; and the closing menu must not
  // hand focus back to its trigger. When the edit ends from the keyboard, focus returns to the row.
  const afterMenu = useRef<"rename" | "delete" | null>(null);
  const focusRowAfterEdit = useRef(false);

  useEffect(() => {
    if (!editing && focusRowAfterEdit.current) {
      focusRowAfterEdit.current = false;
      rowButton.current?.focus();
    }
  }, [editing]);

  const perform = (action: RowAction) => {
    if (action === "beside") props.onOpenBeside?.();
    else if (action === "rename" || action === "delete") afterMenu.current = action;
    else if (action === "fork") props.onFork();
    else if (action === "unread") props.onMarkUnread();
    else props.onArchive();
  };

  /** Called by either menu once it has closed, just before it would focus its trigger again. */
  const onCloseAutoFocus = (event: Event) => {
    const next = afterMenu.current;
    if (next === null) return;
    afterMenu.current = null;
    event.preventDefault();
    if (next === "rename") setEditing(true);
    else setConfirmingDelete(true);
  };

  const openBeside = props.onOpenBeside;
  const actions = ROW_ACTIONS.filter((action) => action.id !== "beside" || openBeside);
  // The session already showing (the focused side's, in a split view) has nothing to open beside.
  const disabled = (action: RowAction) => action === "beside" && row.selected;
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (event.altKey && openBeside && !row.selected) openBeside();
    else props.onSelect();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const plainAlt = event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey;
    if (event.key === "Enter" && plainAlt && openBeside) {
      event.preventDefault();
      if (!row.selected) openBeside();
      return;
    }
    props.onRowKeyDown?.(event);
  };

  const finishRename = (title: string | null, restoreFocus: boolean) => {
    focusRowAfterEdit.current = restoreFocus;
    setEditing(false);
    if (title !== null) props.onRename(title);
  };

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild disabled={editing}>
        <div ref={rowRef} className={styles.row} data-editing={editing ? "true" : undefined}>
          {editing ? (
            <span className={styles.rowButton}>
              <StatusMark mark={row.mark} label={row.markLabel} />
              <RenameField title={row.title} onDone={finishRename} />
            </span>
          ) : (
            <button
              ref={rowButton}
              type="button"
              className={styles.rowButton}
              aria-label={rowName(row)}
              aria-current={row.selected ? "true" : undefined}
              // Round 9: the split view's other side; the selected row is the side with focus.
              aria-describedby={row.shownBeside ? besideId : undefined}
              data-beside={row.shownBeside ? "true" : undefined}
              data-session-row={row.sessionId}
              tabIndex={tabbable ? 0 : -1}
              onClick={onClick}
              onKeyDown={onKeyDown}
              onFocus={props.onRowFocus}
              draggable={openBeside !== undefined}
              onDragStart={(event) => startSessionDrag(event, row.sessionId)}
              onDragEnd={endSessionDrag}
            >
              <StatusMark mark={row.mark} label={row.markLabel} />
              <span className={styles.rowText}>
                <span className={styles.rowTitle}>
                  {row.title}
                  {row.worktree && <Icon name="branch" size={12} className={styles.worktreeIcon} />}
                </span>
                {row.subtitle && <span className={styles.rowSubtitle}>{row.subtitle}</span>}
              </span>
              <span className={styles.rowTime}>{row.timeLabel}</span>
            </button>
          )}
          {row.shownBeside && (
            <span id={besideId} hidden>
              Shown beside
            </span>
          )}
          {!editing && (
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <IconButton
                  icon="more"
                  size="sm"
                  label={`Actions for ${row.title}`}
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
                  {actions.map((action) => (
                    <DropdownMenu.Item
                      key={action.id}
                      className={itemClass(action.id)}
                      disabled={disabled(action.id)}
                      onSelect={() => perform(action.id)}
                    >
                      <Icon name={action.icon} size={14} className={menu.icon} />
                      {action.label}
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          )}
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className={`${menu.content} ${menu.narrow}`}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {actions.map((action) => (
            <ContextMenu.Item
              key={action.id}
              className={itemClass(action.id)}
              disabled={disabled(action.id)}
              onSelect={() => perform(action.id)}
            >
              <Icon name={action.icon} size={14} className={menu.icon} />
              {action.label}
            </ContextMenu.Item>
          ))}
        </ContextMenu.Content>
      </ContextMenu.Portal>
      <ConfirmDialog
        open={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title={`Delete “${row.title}”?`}
        confirmLabel="Delete"
        destructive
        onConfirm={props.onDelete}
        onCloseAutoFocus={(event) => {
          // Back to the row, which stays until the engine has deleted the session.
          event.preventDefault();
          rowButton.current?.focus();
        }}
      >
        <DeleteText row={row} />
      </ConfirmDialog>
    </ContextMenu.Root>
  );
}

function itemClass(action: RowAction): string {
  const base = `${menu.item} ${menu.simple}`;
  return action === "delete" ? `${base} ${menu.danger}` : base;
}
