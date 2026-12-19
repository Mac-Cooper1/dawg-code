/**
 * Phase 6, milestone 14: the turn a teammate's report woke, in the chat of the dawg that handed it
 * the work without waiting (mockup .rec with the inbox): "Biscuit's report came at 14:20, and Rex
 * was told." The turn's prompt is dawg-code's words, never the person's, so it is no message.
 */
import { memo } from "react";
import { useSpeaker } from "../app/speaker.tsx";
import { NO_WAIT_WORDS } from "../dawgs/handoff-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import type { UserMessageItem } from "../state/types.ts";
import { Icon } from "../ui/index.ts";
import styles from "./RecordLine.module.css";

export const WakeLine = memo(function WakeLine({ item }: { item: UserMessageItem }) {
  const sender = useSpeaker().name;
  const from = item.dawgWake;
  const teammate = useRosterDawg(from?.id ?? null, from?.name ?? "");
  const name = teammate?.name ?? from?.name ?? "";
  return (
    <p className={styles.line} data-wake={from?.id}>
      <Icon name="inbox" size={14} />
      <span className={styles.text}>{NO_WAIT_WORDS.woke(name, item.time ?? 0, sender)}</span>
    </p>
  );
});
