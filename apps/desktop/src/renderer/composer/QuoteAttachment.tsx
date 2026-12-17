/**
 * Phase 6, milestone 13 (second look): a run's report attached to a dawg's chat to go on from,
 * drawn in the composer as a block of its own above the message field, with a way to take it
 * off. It goes with the message as an attached part: the report's words, never the person's. Only
 * what they type in the field is theirs.
 */

import type { SessionId } from "@dawg/protocol";
import { visibleText } from "@dawg/protocol";
import { REPORT_WORDS } from "../dawgs/report-words.ts";
import { useActions } from "../state/store.ts";
import type { AttachedQuote } from "../state/types.ts";
import { Icon } from "../ui/index.ts";
import styles from "./QuoteAttachment.module.css";

export function QuoteAttachment(props: {
  sessionId: SessionId;
  quote: AttachedQuote;
  disabled?: boolean;
}) {
  const actions = useActions();
  return (
    <section className={styles.quote} aria-label={props.quote.label}>
      <p className={styles.head}>
        <Icon name="book" size={12} />
        <span className={styles.label}>{props.quote.label}</span>
        <button
          type="button"
          className={styles.remove}
          aria-label={REPORT_WORDS.quoteRemove}
          disabled={props.disabled}
          onClick={() => actions.attachQuote(props.sessionId, null)}
        >
          <Icon name="close" size={12} />
        </button>
      </p>
      <p className={styles.text}>{visibleText(props.quote.text)}</p>
      <p className={styles.note}>{REPORT_WORDS.quoteGoes}</p>
    </section>
  );
}
