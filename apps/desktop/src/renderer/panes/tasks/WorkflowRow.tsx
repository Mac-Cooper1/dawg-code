/**
 * Round 7: the Tasks pane's workflow runs. A row per run: its name and description, how it is
 * going and how many agents it has started, Stop while it runs (after a confirmation), then each
 * phase with its counts and its agents (a disclosure the person can fold), the script's messages,
 * and its result or why it failed. An agent with a subagent of its own opens its transcript.
 *
 * Round 8: Pause and Resume while it runs (one button, so focus stays on it as it turns into the
 * other), Restart on an agent at work, Save on any run whose script was kept (a dialog names it
 * and asks before replacing a file), the large-workflow warning, the tokens its agents used, and
 * which attempt an agent is on and why it started over.
 */
import type { WorkflowAgent, WorkflowPhase, WorkflowRun } from "@dawg/protocol";
import { memo, useId, useMemo, useRef, useState } from "react";
import { Button, ConfirmDialog, Icon } from "../../ui/index.ts";
import {
  SaveWorkflowDialog,
  type SaveWorkflowOptions,
  type SaveWorkflowResult,
} from "./SaveWorkflowDialog.tsx";
import styles from "./Tasks.module.css";
import {
  agentDetail,
  agentRestartable,
  agentStateText,
  attemptText,
  countsText,
  oneLine,
  phaseTitle,
  runActive,
  runMeta,
  runPaused,
  visibleRun,
} from "./workflows.ts";

type MarkState = WorkflowAgent["state"] | WorkflowRun["status"] | "paused";

function StateMark({ state }: { state: MarkState }) {
  return (
    <span className={styles.mark} data-status={state} aria-hidden="true">
      {state === "paused" && <Icon name="pause" size={12} />}
      {state === "running" && <span className={styles.spin} />}
      {(state === "queued" || state === "pending") && <Icon name="clock" size={14} />}
      {state === "completed" && <Icon name="check" size={14} />}
      {state === "failed" && <Icon name="alert" size={14} />}
      {state === "stopped" && <Icon name="stop" size={12} />}
    </span>
  );
}

function AgentItem({
  agent,
  restartable,
  onOpen,
  onRestart,
}: {
  agent: WorkflowAgent;
  restartable: boolean;
  onOpen(agentId: string): void;
  onRestart(index: number): void;
}) {
  const label = oneLine(agent.label, 80);
  const detail = agentDetail(agent);
  const attempt = attemptText(agent);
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
          {attempt !== null && ` · ${attempt}`}
          {detail !== null && ` · ${detail}`}
        </span>
      </div>
      {(agentId !== null || restartable) && (
        <div className={styles.actions}>
          {restartable && (
            <Button
              variant="ghost"
              size="sm"
              className={styles.actionButton}
              aria-label={`Restart ${label}`}
              title="Stop this agent and start it again on the same task"
              onClick={() => onRestart(agent.index)}
            >
              Restart
            </Button>
          )}
          {agentId !== null && (
            <Button
              variant="ghost"
              size="sm"
              className={styles.actionButton}
              aria-label={`Open the transcript of ${label}`}
              onClick={() => onOpen(agentId)}
            >
              Open
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

function PhaseBlock({
  run,
  phase,
  onOpenAgent,
  onRestartAgent,
}: {
  run: WorkflowRun;
  phase: WorkflowPhase;
  onOpenAgent(agentId: string): void;
  onRestartAgent(index: number): void;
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
                <AgentItem
                  key={agent.index}
                  agent={agent}
                  restartable={agentRestartable(run, agent)}
                  onOpen={onOpenAgent}
                  onRestart={onRestartAgent}
                />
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
  /** Round 8. */
  onPause(runId: string): void;
  onResume(runId: string): void;
  onRestartAgent(runId: string, index: number): void;
  onSave(runId: string, options: SaveWorkflowOptions): Promise<SaveWorkflowResult>;
}

/** One workflow run. */
export const WorkflowRow = memo(function WorkflowRow({
  run: given,
  onOpenAgent,
  onStop,
  onPause,
  onResume,
  onRestartAgent,
  onSave,
}: WorkflowRowProps) {
  // Review (round 8): every text in the run as the plan card writes it; ids are as they were.
  const run = useMemo(() => visibleRun(given), [given]);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  // Round 8: the dialogs have no Radix trigger, so they hand focus back to these themselves.
  const saveRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const description = run.description.trim();
  const name = `Workflow ${run.name}`;
  const paused = runPaused(run);
  const active = runActive(run);
  // Every run keeps its script; an engine that kept none would send no path.
  const savable = run.scriptPath !== "";
  const restart = (index: number) => onRestartAgent(run.runId, index);
  return (
    <li className={styles.command} aria-label={name} data-run-id={run.runId}>
      <div className={styles.row}>
        <StateMark state={paused ? "paused" : run.status} />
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
        {(active || savable) && (
          <div className={styles.actions}>
            {active && (
              <Button
                size="sm"
                className={styles.actionButton}
                aria-label={
                  paused ? `Resume the workflow ${run.name}` : `Pause the workflow ${run.name}`
                }
                title={
                  paused
                    ? "Start agents again and let the script go on"
                    : "Start no more agents; agents at work carry on"
                }
                onClick={() => (paused ? onResume(run.runId) : onPause(run.runId))}
              >
                {paused ? "Resume" : "Pause"}
              </Button>
            )}
            {savable && (
              <Button
                ref={saveRef}
                variant="ghost"
                size="sm"
                className={styles.actionButton}
                aria-label={`Save the workflow ${run.name}…`}
                aria-haspopup="dialog"
                title="Save its script as a workflow you can run again by name"
                onClick={() => setSaving(true)}
              >
                Save…
              </Button>
            )}
            {active && (
              <Button
                ref={stopRef}
                variant="danger"
                size="sm"
                className={styles.actionButton}
                aria-label={`Stop the workflow ${run.name}`}
                onClick={() => setConfirming(true)}
              >
                Stop
              </Button>
            )}
          </div>
        )}
      </div>
      <div className={styles.workflowBody}>
        {run.warning !== undefined && run.warning !== "" && (
          <p className={styles.workflowWarning} role="note">
            <Icon name="alert" size={14} />
            <span>{run.warning}</span>
          </p>
        )}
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
            run={run}
            phase={phase}
            onOpenAgent={onOpenAgent}
            onRestartAgent={restart}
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
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          // Stop goes once the run has stopped; Save stays.
          (stopRef.current ?? saveRef.current)?.focus();
        }}
      >
        <p>
          Its agents stop where they are and no more start. dawg sees that it was stopped, and what
          finished is kept, so the run can be resumed later.
        </p>
      </ConfirmDialog>
      {savable && (
        <SaveWorkflowDialog
          run={given}
          open={saving}
          onOpenChange={setSaving}
          onSave={(options) => onSave(run.runId, options)}
          returnFocus={() => saveRef.current?.focus()}
        />
      )}
    </li>
  );
});
