/**
 * Failing checks' logs attached to a session's message (state/pull-requests.ts), drawn in the
 * composer under its images: one chip each, naming the check and its length, with a remove
 * button. They go with the message when the person sends it, and not before.
 *
 * The engine takes out the keys and tokens it recognises, not every kind there is, so each chip
 * opens the log itself: the person can read what would be sent first.
 */
import type { SessionId } from "@dawg/protocol";
import { useId, useState } from "react";
import { type CheckLogAttachment, checkLogTitle } from "../state/pull-requests.ts";
import { useActions } from "../state/store.ts";
import { Icon } from "../ui/index.ts";
import styles from "./CheckLogAttachments.module.css";

export const CHECK_LOG_NOTE =
  "Keys and tokens dawg recognises were taken out; look before you send.";

export function CheckLogAttachments(props: {
  sessionId: SessionId;
  logs: readonly CheckLogAttachment[];
  disabled?: boolean;
}) {
  const actions = useActions();
  const [shown, setShown] = useState<string | null>(null);
  const previewId = useId();
  if (props.logs.length === 0) return null;
  const open = props.logs.find((log) => log.id === shown) ?? null;
  return (
    <>
      <ul className={styles.logs} aria-label="Attached CI logs">
        {props.logs.map((log) => {
          const title = checkLogTitle(log);
          const length =
            log.omittedLines > 0
              ? `last ${log.lines} of ${log.lines + log.omittedLines}+ lines`
              : `${log.lines} ${log.lines === 1 ? "line" : "lines"}`;
          const isOpen = open?.id === log.id;
          return (
            <li key={log.id} className={styles.log}>
              <button
                type="button"
                className={styles.open}
                aria-expanded={isOpen}
                aria-controls={isOpen ? previewId : undefined}
                aria-label={`${isOpen ? "Hide" : "Show"} the CI log of ${title}`}
                title={title}
                onClick={() => setShown(isOpen ? null : log.id)}
              >
                <Icon name="terminal" size={12} />
                <span className={styles.name}>{`CI log · ${title}`}</span>
                <span className={styles.length}>{length}</span>
              </button>
              <button
                type="button"
                className={styles.remove}
                aria-label={`Remove the CI log of ${title}`}
                disabled={props.disabled}
                onClick={() => {
                  if (isOpen) setShown(null);
                  actions.removeCheckLog(props.sessionId, log.id);
                }}
              >
                <Icon name="close" size={12} strokeWidth={2} />
              </button>
            </li>
          );
        })}
      </ul>
      {open !== null && (
        <section
          id={previewId}
          className={styles.preview}
          aria-label={`CI log of ${checkLogTitle(open)}`}
        >
          <p className={styles.note}>{CHECK_LOG_NOTE}</p>
          {/* Focusable, so the keyboard scrolls it. */}
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region needs focus. */}
          <pre className={styles.text} tabIndex={0}>
            {open.text}
          </pre>
        </section>
      )}
      {open === null && <p className={styles.hint}>{CHECK_LOG_NOTE}</p>}
    </>
  );
}
