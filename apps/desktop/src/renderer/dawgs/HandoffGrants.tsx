/**
 * About's "May hand work to" (Phase 6, milestone 6): the teammates a dawg hands work to without
 * the person's yes, or every one. It is the person's grant, kept in the dawg's record, and changes
 * at once, as the mode does. The first handoff to a teammate not chosen here asks on the spot
 * (cards/HandoffGrantCard.tsx), and "Always allow" there shows up here.
 */
import type { Dawg, DawgHandoffGrant } from "@dawg/protocol";
import { useEffect, useMemo, useState } from "react";
import { useActions, useAppStore } from "../state/store.ts";
import { DawgPicture } from "./DawgPicture.tsx";
import { ChipGroup, ToggleChip } from "./Fields.tsx";
import { HANDOFF_WORDS } from "./handoff-words.ts";

export function HandoffGrants(props: { dawg: Dawg }) {
  const { dawg } = props;
  const actions = useActions();
  const roster = useAppStore((state) => state.dawgs);
  const [given, setGiven] = useState<DawgHandoffGrant | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read again when the record changes: a card's "Always allow" in a chat changes it too.
  const stamp = dawg.updatedAt;
  useEffect(() => {
    let live = true;
    void stamp;
    void actions.readHandoffGrant(dawg.id).then((read) => {
      if (!live) return;
      if ("error" in read) setProblem(read.error);
      else setGiven(read.dawgs);
    });
    return () => {
      live = false;
    };
  }, [actions, dawg.id, stamp]);
  const mates = useMemo(
    () =>
      roster.made.flatMap((id) => {
        const mate = roster.dawgs[id];
        return mate === undefined || id === dawg.id ? [] : [mate];
      }),
    [roster, dawg.id],
  );
  const set = async (to: string, on: boolean) => {
    if (busy) return;
    setBusy(true);
    const changed = await actions.setHandoffGrant(dawg.id, to, on);
    setBusy(false);
    if ("error" in changed) setProblem(changed.error);
    else {
      setProblem(null);
      setGiven(changed.dawgs);
    }
  };
  const every = given === "all";
  return (
    <ChipGroup
      label={HANDOFF_WORDS.mayHandTo}
      problem={problem}
      empty={mates.length === 0 ? HANDOFF_WORDS.noTeammates : HANDOFF_WORDS.handTip(dawg.name)}
    >
      {given !== null && mates.length > 0 && (
        <ToggleChip
          name={HANDOFF_WORDS.everyDawg}
          on={every}
          onToggle={(on) => void set("all", on)}
        />
      )}
      {given !== null &&
        mates.map((mate) => (
          <ToggleChip
            key={mate.id}
            name={mate.name}
            on={every || given.includes(mate.id)}
            {...(every ? { fixed: HANDOFF_WORDS.everyOneChosen } : {})}
            before={<DawgPicture picture={mate.picture} size={16} dawgId={mate.id} />}
            onToggle={(on) => void set(mate.id, on)}
          />
        ))}
    </ChipGroup>
  );
}
