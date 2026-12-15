import { useState } from "react";
import type { RememberedItem } from "../state/types.ts";
import type { TranscriptEnv } from "../transcript/env.ts";
import { Button, Icon } from "../ui/index.ts";
import styles from "./RememberedLine.module.css";
import { WORDS } from "./words.ts";

/**
 * Phase 6, milestone 5: what a dawg remembered in its chat, under the message whose calls made
 * the change (mockup .rem). Undo puts the note back; after that the line says "Forgotten", with
 * "Remember it" to undo the undo. The engine follows the chain, so both send the change's id.
 * A refusal is said under the line, in the engine's words.
 */
export function RememberedLine(props: { item: RememberedItem; env: TranscriptEnv }) {
  const { item, env } = props;
  const { change, dawgId } = item;
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const off = change.undone;
  const undo = env.undoMemory;
  const flip = async () => {
    if (undo === null || busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      setRefusal(await undo(dawgId, change.id));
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
          <span className={off ? styles.off : undefined}>{change.line}</span>
        </span>
        {undo !== null && change.cannotUndo === null && (
          <Button
            variant="ghost"
            size="sm"
            className={styles.button}
            disabled={busy}
            aria-label={off ? WORDS.rememberAgain(change.line) : WORDS.undoLine(change.line)}
            onClick={() => void flip()}
          >
            {off ? WORDS.rememberIt : WORDS.undo}
          </Button>
        )}
      </div>
      {change.cannotUndo !== null && <p className={styles.why}>{change.cannotUndo}</p>}
      {refusal !== null && (
        <p className={styles.refusal} role="alert">
          {refusal}
        </p>
      )}
    </div>
  );
}
