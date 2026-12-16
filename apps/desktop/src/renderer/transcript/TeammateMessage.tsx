/**
 * Phase 6, milestone 6: the first message of a teammate's run, which nobody typed: the words of
 * the dawg that handed it the work. Drawn under that dawg's picture and name ("Rex asked"), never
 * as the person's message.
 */
import { visibleText } from "@dawg/protocol";
import { memo } from "react";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import { withInlineCode } from "../markdown/index.ts";
import type { UserMessageItem } from "../state/types.ts";
import styles from "./TeammateMessage.module.css";

export const TeammateMessage = memo(function TeammateMessage({
  item,
  from,
}: {
  item: UserMessageItem;
  from: NonNullable<UserMessageItem["fromDawg"]>;
}) {
  const dawg = useRosterDawg(from.id, from.name);
  const name = dawg?.name ?? from.name;
  return (
    <article className={styles.message} aria-label={HANDOFF_WORDS.messageFrom(name)}>
      <p className={styles.header}>
        {dawg !== null && <DawgPicture picture={dawg.picture} size={16} dawgId={dawg.id} />}
        <b className={styles.name}>{name}</b>
        <span>{HANDOFF_WORDS.askedLine}</span>
      </p>
      {/* Second look: what hides or reorders text is written out, as everywhere it is shown. */}
      {item.text !== "" && <p className={styles.text}>{withInlineCode(visibleText(item.text))}</p>}
    </article>
  );
});
