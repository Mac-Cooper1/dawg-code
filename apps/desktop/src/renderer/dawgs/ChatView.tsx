import type { Dawg } from "@dawg/protocol";
import { useMemo } from "react";
import { SessionArea } from "../app/SessionArea.tsx";
import { SpeakerContext } from "../app/speaker.tsx";
import { useActions, useAppStore } from "../state/store.ts";
import type { PendingRef } from "../state/types.ts";
import { Button, Spinner } from "../ui/index.ts";
import styles from "./DawgPage.module.css";
import { DawgPicture } from "./DawgPicture.tsx";
import { WORDS } from "./words.ts";

/**
 * A chat with a dawg: the session area as it is for a coding session, with the dawg named where
 * that says "dawg", and its mode in the page's head instead of the composer.
 */
export function ChatView(props: { dawg: Dawg; chatId: string | null }) {
  const { dawg, chatId } = props;
  const { id, name, picture } = dawg;
  const problem = useAppStore((state) => state.dawgs.chatProblems[id]);
  const isOpen = useAppStore((state) => chatId !== null && state.sessions[chatId] !== undefined);
  const isMain = useAppStore((state) => state.dawgs.mainChats[id] === chatId);
  const actions = useActions();
  // Milestone 9: a proposal waits, which a message turns down as "not now".
  const proposing = useAppStore((state) =>
    (chatId === null ? [] : (state.transcripts[chatId] ?? [])).some(
      (item) =>
        item.kind === "permission" &&
        item.state === "pending" &&
        (item.request.dawg !== undefined || item.request.dawgEdit !== undefined),
    ),
  );
  const speaker = useMemo(() => ({ name, app: "Dawg Code" }), [name]);
  const words = useMemo(
    () => ({
      label: WORDS.messageTo(name),
      placeholder: (answering: PendingRef["kind"] | null) =>
        answering === null
          ? WORDS.message(name)
          : answering === "permission" && proposing
            ? WORDS.waitingProposal(name)
            : WORDS.waiting[answering](name),
    }),
    [name, proposing],
  );

  if (problem !== undefined) {
    return (
      <div className={styles.away}>
        <p role="alert">{problem.gone ? WORDS.chatGone : WORDS.chatNotOpened(name)}</p>
        {problem.message !== null && <p className={styles.quiet}>{problem.message}</p>}
        <Button onClick={() => actions.openDawg(id)}>
          {problem.gone ? WORDS.openMain : WORDS.again}
        </Button>
      </div>
    );
  }
  if (chatId === null || !isOpen) {
    return (
      <div className={`${styles.away} ${styles.quiet}`}>
        <p role="status">
          <Spinner size={12} /> {WORDS.openingChat}
        </p>
      </div>
    );
  }
  return (
    <SpeakerContext.Provider value={speaker}>
      <SessionArea
        key={chatId}
        sessionId={chatId}
        words={words}
        empty={
          <div className={styles.ready}>
            <DawgPicture picture={picture} size={84} dawgId={id} />
            <h3 className={styles.readyTitle}>
              {isMain ? WORDS.ready(name) : WORDS.readyOther(name)}
            </h3>
            <p className={styles.readyText}>
              {isMain ? WORDS.readyText(name) : WORDS.readyOtherText}
            </p>
          </div>
        }
      />
    </SpeakerContext.Provider>
  );
}
