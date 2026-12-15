import { run } from "../app/run.ts";
import { nameOf } from "../state/dawgs.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { ConfirmDialog } from "../ui/index.ts";
import { WORDS } from "./words.ts";

/**
 * Asks once more when the Trash could not take a dawg (Phase 6, milestone 4): deleting it for good
 * removes it as the command line does, and nothing can put it back.
 */
export function DeleteForGood() {
  const dawgId = useAppStore((state) => state.dawgs.forGood);
  const name = useAppStore((state) =>
    state.dawgs.forGood === null ? null : nameOf(state.dawgs, state.dawgs.forGood),
  );
  const actions = useActions();
  const shown = name ?? WORDS.unnamed;
  return (
    <ConfirmDialog
      open={dawgId !== null}
      onOpenChange={(open) => {
        if (!open) actions.keepDawg();
      }}
      title={WORDS.forGoodTitle(shown)}
      confirmLabel={WORDS.forGoodConfirm}
      destructive
      onConfirm={() => {
        if (dawgId !== null) run(actions.deleteDawg(dawgId, { forGood: true }));
      }}
    >
      <p>{WORDS.forGoodText(shown)}</p>
      <p>{WORDS.forGoodGoes}</p>
    </ConfirmDialog>
  );
}
