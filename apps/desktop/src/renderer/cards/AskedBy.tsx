/**
 * Phase 6, milestone 8: "Asked by Scout", with its picture, on a question or a plan a group chat's
 * member raised there (milestone 7's `askedBy`), as a teammate's permission request has it.
 */
import type { DawgLabel } from "@dawg/protocol";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import styles from "./DecisionCard.module.css";
import handoff from "./HandoffGrantCard.module.css";

export function AskedBy({ dawg }: { dawg: DawgLabel }) {
  const shown = useRosterDawg(dawg.id, dawg.name);
  return (
    <p className={`${styles.agent} ${handoff.teammate}`}>
      {shown !== null && <DawgPicture picture={shown.picture} size={16} dawgId={shown.id} />}
      <span>{HANDOFF_WORDS.askedBy({ name: shown?.name ?? dawg.name, handle: dawg.handle })}</span>
    </p>
  );
}

/** The name a card raised for a member speaks with: the member's, before the chat's own. */
export function askerName(askedBy: DawgLabel | undefined, fallback: string): string {
  return askedBy?.name ?? fallback;
}
