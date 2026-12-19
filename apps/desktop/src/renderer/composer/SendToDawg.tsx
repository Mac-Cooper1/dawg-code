/**
 * Phase 6, milestone 14: "Send to a dawg…" in a coding session, as the approved mockup draws it
 * (.sendx, .sendp): a small button beside Send opens a list of the dawgs, each with its picture,
 * role and state, and what the chosen one will get. The composer's words go to it as a message
 * that does not wait (`dawg.send`): it works on them alone, in its own folder, and the session
 * goes on. Nothing else of the session goes with them.
 *
 * Keyboard: the button opens it (or the palette's "Send to a dawg…"); ↑ and ↓ choose a dawg, Home
 * and End the first and last; Enter sends to the one chosen; Tab reaches Send and Cancel; Esc
 * closes it and gives focus back to the button.
 */
import type { Dawg, SessionId } from "@dawg/protocol";
import { Popover } from "radix-ui";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import menu from "../app/menu.module.css";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { NO_WAIT_WORDS } from "../dawgs/handoff-words.ts";
import { selectRoster } from "../dawgs/select.ts";
import { STATE_NAMES } from "../dawgs/words.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { Button, Icon } from "../ui/index.ts";
import composer from "./Composer.module.css";
import styles from "./SendToDawg.module.css";

/** What a dawg's row says of its state: nothing while it rests. */
export function sendState(dawg: Pick<Dawg, "state" | "stateDetail">): string {
  if (dawg.state === "resting") {
    return dawg.stateDetail?.startsWith("At today") === true ? NO_WAIT_WORDS.atDayLimit : "";
  }
  if (dawg.state === "finished") return "";
  return STATE_NAMES[dawg.state];
}

export function SendToDawg(props: {
  sessionId: SessionId;
  /** The composer's words, as they are now. */
  draft: string;
  disabled?: boolean;
  /** Sent: the composer is emptied. */
  onSent(): void;
}) {
  const { sessionId, draft } = props;
  const actions = useActions();
  const open = useAppStore((state) => state.ui.sendToDawg === sessionId);
  const last = useAppStore((state) => state.ui.sentToLast ?? null);
  const entries = useAppStore(selectRoster);
  const dawgs = useMemo(
    () => entries.flatMap((entry) => (entry.kind === "dawg" ? [entry.dawg] : [])),
    [entries],
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const listId = useId();
  const optionId = (id: string) => `${listId}-${id}`;
  const options = useRef(new Map<string, HTMLButtonElement>());
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = useRef({
    getBoundingClientRect: () =>
      (
        trigger.current?.closest("[data-composer-box]") ?? trigger.current
      )?.getBoundingClientRect() ?? new DOMRect(),
  });
  const target =
    dawgs.find((dawg) => dawg.id === chosen) ??
    dawgs.find((dawg) => dawg.id === last) ??
    dawgs[0] ??
    null;
  const words = draft.trim();

  // Each time it opens: the dawg chosen last, and no refusal from before.
  useEffect(() => {
    if (!open) return;
    setChosen(null);
    setProblem(null);
  }, [open]);

  const focusOption = (id: string) => options.current.get(id)?.focus();

  const send = async () => {
    if (target === null || words === "" || sending) return;
    setSending(true);
    setProblem(null);
    const refused = await actions.sendToDawg(sessionId, target.id, words);
    setSending(false);
    if (refused !== null) {
      setProblem(refused);
      return;
    }
    props.onSent();
  };

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (dawgs.length === 0 || target === null) return;
    const at = dawgs.findIndex((dawg) => dawg.id === target.id);
    const go = (index: number) => {
      const next = dawgs[Math.min(Math.max(index, 0), dawgs.length - 1)];
      if (next === undefined) return;
      event.preventDefault();
      setChosen(next.id);
      focusOption(next.id);
    };
    if (event.key === "ArrowDown") go(at + 1);
    else if (event.key === "ArrowUp") go(at - 1);
    else if (event.key === "Home") go(0);
    else if (event.key === "End") go(dawgs.length - 1);
    else if (event.key === "Enter") {
      event.preventDefault();
      void send();
    }
  };

  const paused = target?.state === "paused";
  const says =
    target === null
      ? NO_WAIT_WORDS.noDawgs
      : paused
        ? NO_WAIT_WORDS.paused(target.name)
        : NO_WAIT_WORDS.says(target.name);

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => actions.openSendToDawg(next ? sessionId : null)}
    >
      {/* It stands over the composer's box, edge to edge, as the mockup draws it. */}
      <Popover.Anchor virtualRef={anchor} />
      <Popover.Trigger asChild disabled={props.disabled}>
        <button
          ref={trigger}
          type="button"
          className={
            open
              ? `${composer.iconButton} ${styles.more} ${styles.on}`
              : `${composer.iconButton} ${styles.more}`
          }
          aria-label={NO_WAIT_WORDS.more}
          title={NO_WAIT_WORDS.more}
        >
          <Icon name="chevron-down" size={12} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className={`${menu.content} ${styles.pop}`}
          side="top"
          align="end"
          sideOffset={8}
          role="dialog"
          aria-label={NO_WAIT_WORDS.heading}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (target !== null) focusOption(target.id);
          }}
        >
          <div className={menu.label}>{NO_WAIT_WORDS.heading}</div>
          {dawgs.length > 0 && (
            <div
              role="listbox"
              aria-label={NO_WAIT_WORDS.which}
              tabIndex={-1}
              className={styles.list}
              onKeyDown={onListKey}
            >
              {dawgs.map((dawg) => {
                const on = dawg.id === target?.id;
                const state = sendState(dawg);
                return (
                  <button
                    key={dawg.id}
                    ref={(node) => {
                      if (node === null) options.current.delete(dawg.id);
                      else options.current.set(dawg.id, node);
                    }}
                    id={optionId(dawg.id)}
                    type="button"
                    role="option"
                    aria-selected={on}
                    tabIndex={on ? 0 : -1}
                    className={`${menu.item} ${styles.option}`}
                    data-highlighted={on ? "" : undefined}
                    onClick={() => {
                      setChosen(dawg.id);
                      focusOption(dawg.id);
                    }}
                  >
                    <DawgPicture
                      picture={dawg.picture}
                      size={24}
                      state={dawg.state === "paused" ? "paused" : "resting"}
                      dawgId={dawg.id}
                    />
                    <span className={styles.who}>
                      <b>{dawg.name}</b>
                      <small>{dawg.role}</small>
                    </span>
                    {state !== "" && <span className={styles.state}>{state}</span>}
                  </button>
                );
              })}
            </div>
          )}
          <div className={styles.rule} />
          <p className={styles.says}>
            {words === "" && target !== null ? NO_WAIT_WORDS.nothingToSend : says}
          </p>
          {problem !== null && (
            <p className={styles.problem} role="alert">
              {problem}
            </p>
          )}
          <div className={styles.actions}>
            <Button
              variant="primary"
              size="sm"
              disabled={target === null || words === "" || sending}
              onClick={() => void send()}
            >
              {target === null ? NO_WAIT_WORDS.sendNone : NO_WAIT_WORDS.send(target.name)}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => actions.openSendToDawg(null)}>
              {NO_WAIT_WORDS.cancel}
            </Button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
