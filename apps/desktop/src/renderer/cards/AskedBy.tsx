/**
 * Phase 6, milestone 8: "Asked by Scout", with its picture, on a question or a plan a group chat's
 * member raised there (milestone 7's `askedBy`), as a teammate's permission request has it.
 */
import type { DawgLabel } from "@dawg/protocol";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import { useAppStore } from "../state/store.ts";
import styles from "./DecisionCard.module.css";
import handoff from "./HandoffGrantCard.module.css";

/**
 * A dawg named by its id, or (milestone 8: a form an MCP server raised for a member, which names
 * it by name alone) by a name that one dawg on the roster has. `detail` follows, written out.
 */
export function AskedBy({
  dawg,
  detail,
}: {
  dawg: Omit<DawgLabel, "id"> & { id: string | null };
  detail?: string;
}) {
  const byName = useAppStore((state) => {
    if (dawg.id !== null) return null;
    const named = Object.values(state.dawgs.dawgs).filter(({ name }) => name === dawg.name);
    return named.length === 1 ? (named[0]?.id ?? null) : null;
  });
  const shown = useRosterDawg(dawg.id ?? byName, dawg.name);
  return (
    <p className={`${styles.agent} ${handoff.teammate}`}>
      {shown !== null && <DawgPicture picture={shown.picture} size={16} dawgId={shown.id} />}
      <span>{HANDOFF_WORDS.askedBy({ name: shown?.name ?? dawg.name, handle: dawg.handle })}</span>
      {detail !== undefined && detail !== "" && <span>· {detail}</span>}
    </p>
  );
}

/** The name a card raised for a member speaks with: the member's, before the chat's own. */
export function askerName(askedBy: DawgLabel | undefined, fallback: string): string {
  return askedBy?.name ?? fallback;
}
