/**
 * Phase 6, milestone 6: the first time one dawg hands work to a teammate, the person decides
 * (`PermissionRequest.dawgGrant`), as the approved mockup draws it: the sender's picture, an arrow,
 * the teammate's, "Let Rex hand work to Moose?", what Rex wrote, and that Moose works under its own
 * limits. Allow once (⏎), Always allow (⌘⏎), which keeps the grant in Rex's record and saves no
 * rule, or No… (esc), with a note for Rex. Only the person answers it: no rule, hook or mode does.
 */
import { type PermissionResponse, visibleText } from "@dawg/protocol";
import { useEffect, useId, useRef, useState } from "react";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { HANDOFF_WORDS } from "../dawgs/handoff-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import type { PermissionItem } from "../state/types.ts";
import type { TranscriptEnv } from "../transcript/env.ts";
import { Button } from "../ui/index.ts";
import styles from "./DecisionCard.module.css";
import { DecisionFrame, useFocusOnAppear } from "./DecisionFrame.tsx";
import grant from "./HandoffGrantCard.module.css";

type Ask = NonNullable<PermissionItem["request"]["dawgGrant"]>;

/** The two pictures with the arrow from one to the other, and the question. */
function Duo({ ask }: { ask: Ask }) {
  const from = useRosterDawg(ask.from.id, ask.from.name);
  const to = useRosterDawg(ask.to.id, ask.to.name);
  return (
    <div className={grant.duo}>
      {from !== null && <DawgPicture picture={from.picture} size={30} dawgId={from.id} />}
      <svg className={grant.arrow} viewBox="0 0 34 12" aria-hidden="true" focusable="false">
        <path d="M1 6h31M27 1.5L32 6l-5 4.5" />
      </svg>
      {to !== null && <DawgPicture picture={to.picture} size={30} dawgId={to.id} />}
      <p className={`${styles.title} ${grant.question}`}>
        {HANDOFF_WORDS.cardTitle(ask.from, ask.to)}
      </p>
    </div>
  );
}

export function HandoffGrantCard({
  item,
  ask,
  env,
  autoFocus,
}: {
  item: PermissionItem;
  ask: Ask;
  env: TranscriptEnv;
  autoFocus: boolean;
}) {
  const [mode, setMode] = useState<"main" | "no">("main");
  const [note, setNote] = useState("");
  const [sent, setSent] = useState(false);
  const allowRef = useRef<HTMLButtonElement>(null);
  const noRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const noteId = useId();
  useFocusOnAppear(allowRef, autoFocus);

  const respond = (response: PermissionResponse) => {
    if (sent) return;
    setSent(true);
    env.respondPermission(item.requestId, response);
  };
  const once = () => respond({ behavior: "allow", scope: "once" });
  // The grant is the answer: no rule goes with it.
  const always = () => respond({ behavior: "allow", scope: "always", rules: [] });
  const sayNo = () => {
    const message = note.trim();
    respond(message === "" ? { behavior: "deny" } : { behavior: "deny", message });
  };
  const switched = useRef(false);
  useEffect(() => {
    if (!switched.current) return;
    switched.current = false;
    (mode === "no" ? noteRef.current : noRef.current)?.focus();
  }, [mode]);
  const openNo = () => {
    switched.current = true;
    setMode("no");
  };
  const back = () => {
    switched.current = true;
    setMode("main");
  };
  const shortcuts =
    mode === "main"
      ? { primary: once, secondary: always, escape: openNo }
      : { primary: null, secondary: sayNo, escape: back };
  const title = HANDOFF_WORDS.cardTitle(ask.from, ask.to);

  return (
    <DecisionFrame
      icon="shield"
      heading="Permission needed"
      label={`Permission needed: ${title}`}
      shortcuts={sent ? null : shortcuts}
    >
      <Duo ask={ask} />
      {/* Review: what hides or reorders text is written out, whatever the engine sent. */}
      <p className={grant.task}>{visibleText(ask.message)}</p>
      <p className={styles.why}>{HANDOFF_WORDS.cardWhy(ask.from.name, ask.to.name)}</p>
      {mode === "main" ? (
        <div className={styles.stack}>
          <div className={styles.actions}>
            <Button
              ref={allowRef}
              variant="primary"
              kbd="⏎"
              aria-keyshortcuts="Enter"
              disabled={sent}
              onClick={once}
            >
              {HANDOFF_WORDS.allowOnce}
            </Button>
            <Button kbd="⌘⏎" aria-keyshortcuts="Meta+Enter" disabled={sent} onClick={always}>
              {HANDOFF_WORDS.always}
            </Button>
            <Button
              ref={noRef}
              variant="danger"
              kbd="esc"
              aria-keyshortcuts="Escape"
              disabled={sent}
              onClick={openNo}
            >
              {HANDOFF_WORDS.no}
            </Button>
          </div>
          <p className={styles.hint}>{HANDOFF_WORDS.cardHint(ask.from.name, ask.to.name)}</p>
        </div>
      ) : (
        <div className={styles.stack}>
          <label className={styles.fieldLabel} htmlFor={noteId}>
            {HANDOFF_WORDS.why(ask.from.name)}
          </label>
          <textarea
            ref={noteRef}
            id={noteId}
            className={styles.field}
            rows={2}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className={styles.actions}>
            <Button
              variant="danger"
              kbd="⌘⏎"
              aria-keyshortcuts="Meta+Enter"
              disabled={sent}
              onClick={sayNo}
            >
              {HANDOFF_WORDS.sayNo}
            </Button>
            <Button variant="ghost" kbd="esc" aria-keyshortcuts="Escape" onClick={back}>
              {HANDOFF_WORDS.noteBack}
            </Button>
          </div>
        </div>
      )}
    </DecisionFrame>
  );
}
