/**
 * Round 7: the Tasks pane's workflow runs. A row per run: its name and description, how it is
 * going and how many agents it has started, Stop while it runs (after a confirmation), then each
 * phase with its counts and its agents (a disclosure the person can fold), the script's messages,
 * and its result or why it failed. An agent with a subagent of its own opens its transcript.
 */
import type { WorkflowAgent, WorkflowPhase, WorkflowRun } from "@dawg/protocol";
import { memo, useId, useState } from "react";
import { Button, ConfirmDialog, Icon } from "../../ui/index.ts";
import styles from "./Tasks.module.css";
import {
  agentDetail,
  agentStateText,
  countsText,
  oneLine,
  phaseTitle,
  runActive,
  runMeta,
} from "./workflows.ts";

type MarkState = WorkflowAgent["state"] | WorkflowRun["status"];

function StateMark({ state }: { state: MarkState }) {
  return (
    <span className={styles.mark} data-status={state} aria-hidden="true">
      {state === "running" && <span className={styles.spin} />}
      {(state === "queued" || state === "pending") && <Icon name="clock" size={14} />}
      {state === "completed" && <Icon name="check" size={14} />}
      {state === "failed" && <Icon name="alert" size={14} />}
      {state === "stopped" && <Icon name="stop" size={12} />}
    </span>
  );
}

function AgentItem({ agent, onOpen }: { agent: WorkflowAgent; onOpen(agentId: string): void }) {
  const label = oneLine(agent.label, 80);
  const detail = agentDetail(agent);
  const agentId = agent.agentId;
  return (
    <li className={styles.workflowAgent} aria-label={label} data-state={agent.state}>
      <StateMark state={agent.state} />
      <div className={styles.info}>
        <span className={styles.agentText} title={agent.label}>
          {label}
        </span>
        <span className={styles.meta} data-status={agent.state}>
          <span className={styles.status}>{agentStateText(agent)}</span>
          {agent.replayed && " · from the last run"}
          {detail !== null && ` · ${detail}`}
        </span>
      </div>
      {agentId !== null && (
        <div className={styles.actions}>
          <Button
            variant="ghost"
            size="sm"
            className={styles.actionButton}
            aria-label={`Open the transcript of ${label}`}
            onClick={() => onOpen(agentId)}
          >
            Open
          </Button>
        </div>
      )}
    </li>
  );
}

function PhaseBlock({
  phase,
  onOpenAgent,
}: {
  phase: WorkflowPhase;
  onOpenAgent(agentId: string): void;
}) {
  const [open, setOpen] = useState(true);
  const listId = useId();
  const title = phaseTitle(phase);
  const counts = countsText(phase.counts);
  const hasAgents = phase.agents.length > 0 || phase.hidden > 0;
  return (
    <div className={styles.phase}>
      <h4 className={styles.phaseHeading}>
        <button
          type="button"
          className={styles.phaseToggle}
          aria-expanded={hasAgents ? open : undefined}
          aria-controls={hasAgents && open ? listId : undefined}
          disabled={!hasAgents}
          onClick={() => setOpen((shown) => !shown)}
        >
          {hasAgents && <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />}
          <span className={styles.phaseName}>{title}</span>
          <span className={styles.phaseCounts}>{counts}</span>
        </button>
      </h4>
      {open && hasAgents && (
        <div id={listId}>
          {phase.agents.length > 0 && (
            <ul className={styles.workflowAgents} aria-label={`Agents in ${title}`}>
              {phase.agents.map((agent) => (
                <AgentItem key={agent.index} agent={agent} onOpen={onOpenAgent} />
              ))}
            </ul>
          )}
          {phase.hidden > 0 && (
            <p className={styles.phaseNote}>
              {phase.hidden === 1
                ? "1 more finished agent is not shown."
                : `${phase.hidden} more finished agents are not shown.`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

export interface WorkflowRowProps {
  run: WorkflowRun;
  onOpenAgent(agentId: string): void;
  onStop(runId: string): void;
}

/** One workflow run. */
export const WorkflowRow = memo(function WorkflowRow({
  run,
  onOpenAgent,
  onStop,
}: WorkflowRowProps) {
  const [confirming, setConfirming] = useState(false);
  const description = run.description.trim();
  const name = `Workflow ${run.name}`;
  return (
    <li className={styles.command} aria-label={name} data-run-id={run.runId}>
      <div className={styles.row}>
        <StateMark state={run.status} />
        <div className={styles.info}>
          <span className={styles.agentText} title={run.description}>
            <span className={styles.agentType}>{run.name}</span>
            {description !== "" && ` · ${description}`}
          </span>
          <span className={styles.meta} data-status={run.status}>
            <span className={styles.status}>{runMeta(run)}</span>
            {run.resumedFrom !== null && ` · resumes ${run.resumedFrom}`}
          </span>
        </div>
        {runActive(run) && (
          <div className={styles.actions}>
            <Button
              variant="danger"
              size="sm"
              className={styles.actionButton}
              aria-label={`Stop the workflow ${run.name}`}
              onClick={() => setConfirming(true)}
            >
              Stop
            </Button>
          </div>
        )}
      </div>
      <div className={styles.workflowBody}>
        {run.notes.length > 0 && (
          <ul className={styles.workflowNotes} aria-label={`Notes on ${run.name}`}>
            {run.notes.map((note, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole on each update
              <li key={index}>{note}</li>
            ))}
          </ul>
        )}
        {run.logs.length > 0 && (
          <ul className={styles.workflowLogs} aria-label={`Messages from ${run.name}`}>
            {run.logs.map((line, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole on each update
              <li key={index}>{line}</li>
            ))}
          </ul>
        )}
        {run.phases.map((phase, index) => (
          <PhaseBlock
            // biome-ignore lint/suspicious/noArrayIndexKey: phases only ever grow at the end
            key={index}
            phase={phase}
            onOpenAgent={onOpenAgent}
          />
        ))}
        {run.status === "completed" && run.result !== null && (
          <p className={styles.workflowResult}>
            <span className={styles.workflowResultLabel}>Result: </span>
            {oneLine(run.result, 400)}
          </p>
        )}
        {run.error !== null && (
          <p
            className={styles.workflowResult}
            data-tone={run.status === "failed" ? "error" : undefined}
          >
            {run.error}
          </p>
        )}
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Stop the workflow “${run.name}”?`}
        confirmLabel="Stop the workflow"
        destructive
        onConfirm={() => onStop(run.runId)}
      >
        <p>
          Its agents stop where they are and no more start. dawg sees that it was stopped, and what
          finished is kept, so the run can be resumed later.
        </p>
      </ConfirmDialog>
    </li>
  );
});
