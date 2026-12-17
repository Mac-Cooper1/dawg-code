/**
 * Phase 6, milestone 13: the first message of a run sent from elsewhere (`dawg.send`: the command
 * line, a program, a coding session), which nobody typed in a chat. Drawn where the person's would
 * be, plainly not theirs: a dashed bubble that says where it came from.
 */
import { visibleText } from "@dawg/protocol";
import { memo } from "react";
import { REPORT_WORDS } from "../dawgs/report-words.ts";
import { withInlineCode } from "../markdown/index.ts";
import type { UserMessageItem } from "../state/types.ts";
import { Icon } from "../ui/index.ts";
import styles from "./SentMessage.module.css";

export const SentMessage = memo(function SentMessage({ item }: { item: UserMessageItem }) {
  return (
    <article
      className={styles.message}
      aria-label={REPORT_WORDS.sentFirstBy(item.sentFrom ?? "send")}
    >
      <p className={styles.header}>
        <Icon name={item.sentFrom === "send" ? "send" : "clock"} size={12} />
        <span>{REPORT_WORDS.sentBy(item.sentFrom ?? "send")}</span>
      </p>
      {item.text !== "" && <p className={styles.text}>{withInlineCode(visibleText(item.text))}</p>}
    </article>
  );
});
