/**
 * Phase 6, milestone 14 (second look): a Workflow of this coding session hands a step to a dawg,
 * with no yes for it yet (`PermissionRequest.dawgStep`). Only the person answers it, in plain
 * words: "Allow this step" (⏎) lets the dawg do this one; "Allow for this session" (⌘⏎) lets the
 * session's workflows hand it steps until the session closes, and saves no rule; "Say no" (esc).
 * The dawg's picture and the question come from the engine's title; the step's words are written
 * out, whatever the engine sent.
 */
import { type PermissionResponse, visibleText } from "@dawg/protocol";
import { useRef, useState } from "react";
import { DawgPicture } from "../dawgs/DawgPicture.tsx";
import { NO_WAIT_WORDS } from "../dawgs/handoff-words.ts";
import { useRosterDawg } from "../dawgs/roster-dawg.ts";
import type { PermissionItem } from "../state/types.ts";
import type { TranscriptEnv } from "../transcript/env.ts";
import { Button } from "../ui/index.ts";
import styles from "./DecisionCard.module.css";
import { DecisionFrame, useFocusOnAppear } from "./DecisionFrame.tsx";
import grant from "./HandoffGrantCard.module.css";

type Ask = NonNullable<PermissionItem["request"]["dawgStep"]>;

export function WorkflowStepCard({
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
  const [sent, setSent] = useState(false);
  const allowRef = useRef<HTMLButtonElement>(null);
  useFocusOnAppear(allowRef, autoFocus);
  const to = useRosterDawg(ask.to.id, ask.to.name);
  const name = to?.name ?? ask.to.name;

  const respond = (response: PermissionResponse) => {
    if (sent) return;
    setSent(true);
    env.respondPermission(item.requestId, response);
  };
  const thisStep = () => respond({ behavior: "allow", scope: "once" });
  // The session's yes for this dawg is the answer: no rule goes with it.
  const session = () => respond({ behavior: "allow", scope: "always", rules: [] });
  const sayNo = () => respond({ behavior: "deny" });
  const title = visibleText(item.request.title);

  return (
    <DecisionFrame
      icon="shield"
      heading={NO_WAIT_WORDS.stepHeading}
      label={`${NO_WAIT_WORDS.stepHeading}: ${title}`}
      shortcuts={sent ? null : { primary: thisStep, secondary: session, escape: sayNo }}
    >
      <div className={grant.duo}>
        {to !== null && <DawgPicture picture={to.picture} size={30} dawgId={to.id} />}
        <p className={`${styles.title} ${grant.question}`}>{title}</p>
      </div>
      <p className={grant.task}>{visibleText(ask.message)}</p>
      <p className={styles.why}>{visibleText(item.request.reason)}</p>
      <div className={styles.stack}>
        <div className={styles.actions}>
          <Button
            ref={allowRef}
            variant="primary"
            kbd="⏎"
            aria-keyshortcuts="Enter"
            disabled={sent}
            onClick={thisStep}
          >
            {NO_WAIT_WORDS.stepAllowOne}
          </Button>
          <Button kbd="⌘⏎" aria-keyshortcuts="Meta+Enter" disabled={sent} onClick={session}>
            {NO_WAIT_WORDS.stepAllowSession}
          </Button>
          <Button
            variant="danger"
            kbd="esc"
            aria-keyshortcuts="Escape"
            disabled={sent}
            onClick={sayNo}
          >
            {NO_WAIT_WORDS.stepNo}
          </Button>
        </div>
        <p className={styles.hint}>{NO_WAIT_WORDS.stepHint(name)}</p>
      </div>
    </DecisionFrame>
  );
}
