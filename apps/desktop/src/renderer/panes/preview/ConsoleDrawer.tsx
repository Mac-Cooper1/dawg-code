/**
 * The page's console under it: messages and page errors with their level, source and line, and
 * marks where the page changed. The person picks lines and sends them to the composer as a
 * fenced block; nothing reaches the agent unless they then send the message.
 */
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { describeConsoleEntry, type PreviewConsoleEntry } from "../../../shared/preview.ts";
import { Button } from "../../ui/index.ts";
import styles from "./Preview.module.css";

export interface ConsoleDrawerProps {
  entries: readonly PreviewConsoleEntry[];
  pageUrl: string | null;
  open: boolean;
  onToggle(): void;
  onClear(): void;
  /** The chosen lines, in order. */
  onSend(entries: PreviewConsoleEntry[]): void;
}

function counts(entries: readonly PreviewConsoleEntry[]) {
  let errors = 0;
  let warnings = 0;
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    if (entry.level === "error") errors += 1;
    else if (entry.level === "warning") warnings += 1;
  }
  return { errors, warnings };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function ConsoleDrawer(props: ConsoleDrawerProps) {
  const { entries } = props;
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [active, setActive] = useState<number | null>(null);
  const anchor = useRef<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const { errors, warnings } = counts(entries);

  // Lines that scrolled out of the kept window, or were cleared, are no longer chosen.
  useEffect(() => {
    const ids = new Set(entries.map((entry) => entry.id));
    setSelected((current) => {
      const kept = [...current].filter((id) => ids.has(id));
      return kept.length === current.size ? current : new Set(kept);
    });
    setActive((current) => (current !== null && ids.has(current) ? current : null));
  }, [entries]);

  // Follows new lines while the list is scrolled to its end.
  useEffect(() => {
    const element = list.current;
    if (element && atBottom.current && entries.length > 0) element.scrollTop = element.scrollHeight;
  }, [entries]);

  const order = useMemo(() => entries.map((entry) => entry.id), [entries]);

  const choose = (id: number, range: boolean) => {
    setActive(id);
    if (range && anchor.current !== null) {
      const from = order.indexOf(anchor.current);
      const to = order.indexOf(id);
      if (from !== -1 && to !== -1) {
        const [start, end] = from < to ? [from, to] : [to, from];
        setSelected(new Set(order.slice(start, end + 1)));
        return;
      }
    }
    anchor.current = id;
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (order.length === 0) return;
    const index = active === null ? -1 : order.indexOf(active);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const next =
        event.key === "ArrowDown" ? Math.min(order.length - 1, index + 1) : Math.max(0, index - 1);
      const id = order[next];
      if (id === undefined) return;
      event.preventDefault();
      setActive(id);
      if (event.shiftKey) choose(id, true);
      document.getElementById(`preview-console-${id}`)?.scrollIntoView({ block: "nearest" });
    } else if (event.key === " " && active !== null) {
      event.preventDefault();
      choose(active, false);
    } else if (event.key === "a" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      setSelected(new Set(order));
    } else if (event.key === "Escape" && selected.size > 0) {
      event.preventDefault();
      setSelected(new Set());
    }
  };

  const chosen = entries.filter((entry) => selected.has(entry.id));
  const summary =
    errors + warnings === 0
      ? plural(entries.filter((entry) => entry.kind === "message").length, "message", "messages")
      : [
          errors > 0 && plural(errors, "error", "errors"),
          warnings > 0 && plural(warnings, "warning", "warnings"),
        ]
          .filter(Boolean)
          .join(", ");

  return (
    <section
      className={styles.console}
      data-open={props.open ? "true" : undefined}
      aria-label="Console"
    >
      <div className={styles.consoleBar}>
        <button
          type="button"
          className={styles.consoleToggle}
          aria-expanded={props.open}
          onClick={props.onToggle}
        >
          <span aria-hidden="true">{props.open ? "▾" : "▸"}</span> Console
          <span
            className={styles.consoleCount}
            data-level={errors > 0 ? "error" : warnings > 0 ? "warning" : undefined}
          >
            {summary}
          </span>
        </button>
        <span className={styles.grow} />
        {props.open && (
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={chosen.length === 0}
              onClick={() => {
                props.onSend(chosen);
                setSelected(new Set());
              }}
            >
              {chosen.length > 1 ? `Send ${chosen.length} lines to agent` : "Send to agent"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={entries.length === 0}
              onClick={props.onClear}
            >
              Clear
            </Button>
          </>
        )}
      </div>
      {props.open && (
        <div
          ref={list}
          role="listbox"
          aria-label="Console lines"
          aria-multiselectable="true"
          aria-activedescendant={active === null ? undefined : `preview-console-${active}`}
          tabIndex={0}
          className={styles.consoleList}
          onKeyDown={onKeyDown}
          onScroll={(event) => {
            const element = event.currentTarget;
            atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
          }}
        >
          {entries.length === 0 && (
            <p className={styles.consoleEmpty}>Nothing yet. What the page logs shows here.</p>
          )}
          {entries.map((entry) => (
            // biome-ignore lint/a11y/useFocusableInteractive: the listbox holds focus and points at its lines (aria-activedescendant), taking the keys (arrows, Space, ⌘A)
            // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox takes the keys for its lines
            <div
              key={entry.id}
              id={`preview-console-${entry.id}`}
              role="option"
              aria-selected={selected.has(entry.id)}
              data-active={active === entry.id ? "true" : undefined}
              data-kind={entry.kind}
              data-level={entry.level}
              className={styles.consoleLine}
              onClick={(event) => choose(entry.id, event.shiftKey)}
            >
              {describeConsoleEntry(entry, props.pageUrl)}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
