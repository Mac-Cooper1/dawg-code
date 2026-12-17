/**
 * Phase 6, milestone 6: one handoff in the Tasks pane: the teammate's picture and name, what it
 * was asked, what it is doing or how it ended, Open (its run, live while it works) and, while it
 * works, Stop.
 */
import type { SubagentInfo } from "@dawg/protocol";
import { memo, useState } from "react";
import { DawgPicture } from "../../dawgs/DawgPicture.tsx";
import { HANDOFF_WORDS } from "../../dawgs/handoff-words.ts";
import { useRosterDawg } from "../../dawgs/roster-dawg.ts";
import { agentActive } from "../../lib/agents.ts";
import { formatDuration } from "../../lib/format.ts";
import { Button, ConfirmDialog } from "../../ui/index.ts";
import styles from "./Tasks.module.css";

/** How a handoff is doing, in a line. */
export function handoffStatus(agent: SubagentInfo): string {
  switch (agent.status) {
    case "queued":
      return (
        agent.activity ??
        (agent.queuePosition === null ? HANDOFF_WORDS.inLine : HANDOFF_WORDS.waitingForModel)
      );
    case "running":
      return [HANDOFF_WORDS.workingNow, agent.activity].filter(Boolean).join(" · ");
    case "completed":
      return agent.endedAt === null
        ? HANDOFF_WORDS.done
        : HANDOFF_WORDS.doneIn(formatDuration(agent.endedAt - agent.startedAt));
    case "failed":
      return HANDOFF_WORDS.failed(agent.error?.message ?? "");
    case "stopped":
      return HANDOFF_WORDS.stopped;
  }
}

export interface HandoffTaskRowProps {
  agent: SubagentInfo & { dawg: NonNullable<SubagentInfo["dawg"]> };
  onOpen(agentId: string): void;
  onStop(agentId: string): void;
}

export const HandoffTaskRow = memo(function HandoffTaskRow({
  agent,
  onOpen,
  onStop,
}: HandoffTaskRowProps) {
  const [confirming, setConfirming] = useState(false);
  const label = agent.dawg;
  const teammate = useRosterDawg(label.id, label.name);
  const name = teammate?.name ?? label.name;
  const working = agentActive(agent);
  const status = handoffStatus(agent);
  return (
    <li className={styles.command} aria-label={HANDOFF_WORDS.rowLabel(name, status)}>
      <div className={styles.row}>
        {teammate !== null && (
          <DawgPicture
            picture={teammate.picture}
            size={24}
            state={working ? "working" : agent.status === "failed" ? "failed" : "resting"}
            dawgId={teammate.id}
          />
        )}
        <div className={styles.info}>
          <span className={styles.agentText} title={label.asked}>
            <span className={styles.agentType}>{name}</span>
            {agent.description.trim() !== "" && ` · ${agent.description.trim()}`}
          </span>
          <span className={styles.meta} data-status={agent.status}>
            <span className={styles.status}>{status}</span>
          </span>
        </div>
        <div className={styles.actions}>
          <Button
            variant="ghost"
            size="sm"
            className={styles.actionButton}
            aria-label={HANDOFF_WORDS.showWorkOf(name)}
            onClick={() => onOpen(agent.agentId)}
          >
            {HANDOFF_WORDS.open}
          </Button>
          {working && (
            <Button
              variant="danger"
              size="sm"
              className={styles.actionButton}
              aria-label={HANDOFF_WORDS.stopTitle(name)}
              onClick={() => setConfirming(true)}
            >
              {HANDOFF_WORDS.stop}
            </Button>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={HANDOFF_WORDS.stopTitle(name)}
        confirmLabel={HANDOFF_WORDS.stopConfirm}
        destructive
        onConfirm={() => onStop(agent.agentId)}
      >
        <p>{HANDOFF_WORDS.stopText(name, label.from.name)}</p>
      </ConfirmDialog>
    </li>
  );
});
