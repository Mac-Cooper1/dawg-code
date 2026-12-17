import { run } from "../app/run.ts";
import { useActions, useAppStore } from "../state/store.ts";
import { ConfirmDialog } from "../ui/index.ts";
import { WORDS } from "./words.ts";

/** Asks before a dawg goes to the Trash, saying what goes with it. */
export function DeleteDawg(props: {
  dawgId: string;
  name: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** Where focus goes when the dawg stays. */
  onCloseAutoFocus?(event: Event): void;
}) {
  const { dawgId, name } = props;
  const working = useAppStore((state) => state.dawgs.dawgs[dawgId]?.state === "working");
  const actions = useActions();
  return (
    <ConfirmDialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={WORDS.deleteTitle(name)}
      confirmLabel={WORDS.deleteConfirm}
      destructive
      onConfirm={() => run(actions.deleteDawg(dawgId))}
      {...(props.onCloseAutoFocus ? { onCloseAutoFocus: props.onCloseAutoFocus } : {})}
    >
      <p>{WORDS.deleteText}</p>
      {working && <p>{WORDS.deleteWorking(name)}</p>}
    </ConfirmDialog>
  );
}
