import { useMemo, useState } from "react";
import { shownText, shownValue } from "../state/dawg-memory.ts";
import type { RememberedItem, ToolCallItem } from "../state/types.ts";
import type { TranscriptEnv } from "../transcript/env.ts";
import { ToolCard } from "../transcript/ToolCard.tsx";
import { Button, Icon } from "../ui/index.ts";
import styles from "./RememberedLine.module.css";
import { WORDS } from "./words.ts";

/**
 * Phase 6, milestone 5: what a dawg remembered in its chat, under the message whose calls made
 * the change (mockup .rem). Undo puts the note back; after that the line says "Forgotten", with
 * "Remember it" to undo the undo. Both send the change's id and the state the person saw, so a
 * second click is refused rather than taken back. A refusal is said under the line, in the
 * engine's words.
 *
 * Review: when the dawg's own Write or Edit of the note made the change, that call's card is not
 * drawn apart (`call`): the line stands for it, and "Show the change" opens it here.
 */
export function RememberedLine(props: {
  item: RememberedItem;
  env: TranscriptEnv;
  call?: ToolCallItem | null;
  open?: boolean;
}) {
  const { item, env, call = null, open = false } = props;
  const { change, dawgId } = item;
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const off = change.undone;
  const undo = env.undoMemory;
  // Written out as cards write model text, though the engine has already: nothing hides here.
  const line = shownText(change.line);
  // Review: the call opened here shows what it wrote with nothing hidden either.
  const shownCall = useMemo(
    () =>
      call === null
        ? null
        : {
            ...call,
            input: shownValue(call.input),
            display: shownValue(call.display),
            content: shownValue(call.content),
          },
    [call],
  );
  const flip = async () => {
    if (undo === null || busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      setRefusal(await undo(dawgId, change.id, change.undone));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.remembered}>
      <div className={styles.line} data-undone={off ? "true" : undefined}>
        <Icon name="book" size={14} />
        <span className={styles.text}>
          {off ? (
            <span className={styles.word}>{WORDS.forgotten}</span>
          ) : (
            <b className={styles.word}>{WORDS.remembered}</b>
          )}{" "}
          <span className={off ? styles.off : undefined}>{line}</span>
        </span>
        {call !== null && (
          <Button
            variant="ghost"
            size="sm"
            className={styles.button}
            aria-expanded={open}
            aria-label={open ? WORDS.hideChangeOf(line) : WORDS.showChangeOf(line)}
            onClick={() => env.setItemOpen(call.id, !open)}
          >
            {open ? WORDS.hideChange : WORDS.showChange}
          </Button>
        )}
        {undo !== null && change.cannotUndo === null && (
          <Button
            variant="ghost"
            size="sm"
            className={styles.button}
            disabled={busy}
            aria-label={off ? WORDS.rememberAgain(line) : WORDS.undoLine(line)}
            onClick={() => void flip()}
          >
            {off ? WORDS.rememberIt : WORDS.undo}
          </Button>
        )}
      </div>
      {change.cannotUndo !== null && <p className={styles.why}>{change.cannotUndo}</p>}
      {change.undoLeaves != null && <p className={styles.why}>{change.undoLeaves}</p>}
      {refusal !== null && (
        <p className={styles.refusal} role="alert">
          {refusal}
        </p>
      )}
      {shownCall !== null && open && (
        <div className={styles.call}>
          <ToolCard item={shownCall} open env={env} />
        </div>
      )}
    </div>
  );
}
