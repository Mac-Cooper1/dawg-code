/**
 * Phase 6, milestone 8: a group chat's members as pictures (mockup .stk30, .stack). On the roster,
 * up to three small heads in the room of one, with the group chat's state as a mark at the corner;
 * in its page's head and when it is ready, a row of them, the lead first. Decoration: the control
 * or heading around them says who is in it, and how it is, in words.
 */
import type { DawgGroupState } from "@dawg/protocol";
import { useAppStore } from "../state/store.ts";
import marks from "./DawgPicture.module.css";
import { DawgPicture, type PictureSize } from "./DawgPicture.tsx";
import styles from "./GroupPictures.module.css";
import { rosterDawg } from "./roster-dawg.ts";

/** The members to draw, the lead first, as the roster has them. */
function useMembers(members: readonly string[], lead: string | null) {
  const dawgs = useAppStore((state) => state.dawgs.dawgs);
  const order = lead === null ? members : [lead, ...members.filter((id) => id !== lead)];
  return order.flatMap((id) => {
    const dawg = dawgs[id];
    return dawg === undefined ? [] : [rosterDawg(dawg, id, dawg.name)];
  });
}

const MARKS: Readonly<Record<DawgGroupState, string | undefined>> = {
  resting: undefined,
  working: marks.working,
  "needs-you": marks["needs-you"],
  paused: marks.paused,
};

/** Three heads in a 30 px square, and the state's mark. */
export function GroupStack(props: {
  members: readonly string[];
  lead: string | null;
  state: DawgGroupState;
}) {
  const shown = useMembers(props.members, props.lead).slice(0, 3);
  const mark = MARKS[props.state];
  return (
    <span className={styles.stack} aria-hidden="true">
      {shown.map((dawg, index) => (
        <DawgPicture
          key={dawg.id}
          picture={dawg.picture}
          size={16}
          dawgId={dawg.id}
          className={styles[`at${index}`]}
        />
      ))}
      {mark !== undefined && (
        <span className={`${marks.mark} ${mark} ${styles.mark}`} data-mark={props.state} />
      )}
    </span>
  );
}

/** Every member in a row, the lead first. */
export function GroupRow(props: {
  members: readonly string[];
  lead: string | null;
  size: PictureSize;
}) {
  const shown = useMembers(props.members, props.lead);
  return (
    <span className={styles.row} data-size={props.size} aria-hidden="true">
      {shown.map((dawg) => (
        <DawgPicture
          key={dawg.id}
          picture={dawg.picture}
          size={props.size}
          dawgId={dawg.id}
          className={styles.overlap}
        />
      ))}
    </span>
  );
}
