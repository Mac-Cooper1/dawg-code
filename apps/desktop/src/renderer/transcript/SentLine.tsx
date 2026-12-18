/**
 * Phase 6, milestone 14: what the person sent to a dawg from this coding session, as the approved
 * mockup draws it (.rec with the inbox): a quiet line, with a link to the dawg. The window keeps
 * it (state/send-to-dawg.ts); the words are written out as they were sent.
 */
import { visibleText } from "@dawg/protocol";
import { memo } from "react";
import { NO_WAIT_WORDS } from "../dawgs/handoff-words.ts";
import type { SentItem } from "../state/types.ts";
import { Icon } from "../ui/index.ts";
import type { TranscriptEnv } from "./env.ts";
import styles from "./RecordLine.module.css";

export const SentLine = memo(function SentLine({
  item,
  env,
}: {
  item: SentItem;
  env: TranscriptEnv;
}) {
  const open = env.openDawg ?? null;
  return (
    <p className={styles.line} data-sent={item.dawgId}>
      <Icon name="inbox" size={14} />
      <span className={styles.text}>{NO_WAIT_WORDS.sent(item.name, visibleText(item.text))}</span>
      {open !== null && (
        <button type="button" className={styles.link} onClick={() => open(item.dawgId)}>
          {NO_WAIT_WORDS.open(item.name)}
        </button>
      )}
    </p>
  );
});
