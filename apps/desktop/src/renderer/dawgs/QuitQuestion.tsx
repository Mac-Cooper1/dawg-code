/**
 * Phase 6, milestone 16, the approved design's `quit` state: quitting while a run works or a
 * message waits in an inbox asks first, naming what stops. Main asks it in a window
 * (shared/away.ts) and acts on the answer: Quit, "Keep them working in the menu bar" (only while
 * "Keep dawgs working after dawg-code quits" is off; it turns that on), or Cancel. Escape is
 * Cancel. "Quit completely", from the menu bar item, asks "Quit dawg-code completely?".
 *
 * Review: an answer main could not take ("Keep them working", which could not be saved) is said in
 * the question, which stays until one is taken.
 */
import { AlertDialog } from "radix-ui";
import { useEffect, useState } from "react";
import type { QuitAnswer, QuitAsk } from "../../shared/away.ts";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import type { DawgBridge } from "../../shared/bridge.ts";
import { getBridge } from "../bridge/index.ts";
import { Button } from "../ui/index.ts";
import ui from "../ui/ui.module.css";
import styles from "./Away.module.css";
import { DawgPicture } from "./DawgPicture.tsx";

export interface QuitQuestionProps {
  ask: QuitAsk;
  /** Why the last answer could not be taken. */
  problem?: string | null;
  onAnswer(answer: QuitAnswer): void;
}

export function QuitQuestion({ ask, problem = null, onAnswer }: QuitQuestionProps) {
  const title = ask.completely ? AWAY_WORDS.quitCompletelyTitle : AWAY_WORDS.quitTitle;
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onAnswer("cancel");
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={ui.dialogOverlay} />
        <AlertDialog.Content className={`${ui.dialog} ${styles.question}`}>
          <DawgPicture
            picture={{ kind: "drawing", drawing: "bulldog", color: "green" }}
            size={64}
            className={styles.appIcon}
          />
          <AlertDialog.Title asChild>
            <h2>{title}</h2>
          </AlertDialog.Title>
          <AlertDialog.Description>{AWAY_WORDS.quitText(ask)}</AlertDialog.Description>
          {problem !== null && (
            <p className={styles.problem} role="alert">
              {problem}
            </p>
          )}
          <div className={styles.answers}>
            <Button variant="destructive" onClick={() => onAnswer("quit")}>
              {AWAY_WORDS.quit}
            </Button>
            {ask.canKeep && (
              <Button onClick={() => onAnswer("keep")}>{AWAY_WORDS.keepWorking}</Button>
            )}
            <AlertDialog.Cancel asChild>
              <Button variant="ghost">{AWAY_WORDS.cancel}</Button>
            </AlertDialog.Cancel>
          </div>
          {ask.canKeep && <p className={styles.hint}>{AWAY_WORDS.keepHint}</p>}
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/**
 * The question as main asks it, over every view of the window: shown when main sends it, or when
 * the window opens while one waits for an answer, and gone once answered.
 */
export function QuitQuestionContainer() {
  const [ask, setAsk] = useState<QuitAsk | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    const away = getBridge().away as DawgBridge["away"] | undefined;
    // A preload left over from an older build has none: the window still works without it.
    if (!away) return;
    let live = true;
    const stop = away.onQuitAsk((asked) => {
      setProblem(null);
      setAsk(asked);
    });
    void away
      .pendingQuit()
      .then((waiting) => {
        if (live && waiting !== null) setAsk((shown) => shown ?? waiting);
      })
      .catch(() => {});
    return () => {
      live = false;
      stop();
    };
  }, []);
  // Main waits for this word: a page that cannot show the question must not keep dawg-code open.
  useEffect(() => {
    if (ask === null) return;
    void getBridge()
      .away.quitShown()
      .catch(() => {});
  }, [ask]);
  if (ask === null) return null;
  return (
    <QuitQuestion
      ask={ask}
      problem={problem}
      onAnswer={(answer) => {
        setProblem(null);
        void getBridge()
          .away.answerQuit(answer)
          .catch(() => null)
          .then((refused) => {
            setProblem(refused);
            if (refused === null) setAsk(null);
          });
      }}
    />
  );
}
