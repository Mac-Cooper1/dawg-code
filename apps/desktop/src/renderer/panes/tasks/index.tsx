/**
 * The Tasks pane: dawg's task list, its background commands and its background agents, live. A
 * background command's output can be read (and followed while it runs), and a running one
 * stopped after a confirmation. An agent's transcript opens in place of the session's, and a
 * queued or running agent can be stopped the same way.
 *
 * Round 6: the session's scheduled prompts and loops, each with its next run and Cancel; a
 * monitor (a background command whose lines reach the model) says when it stops.
 *
 * Round 7: the session's workflow runs, each with its phases and agents, and Stop.
 *
 * Round 8: a run's Pause and Resume, an agent's Restart, and saving a run's script.
 *
 * Phase 6, milestone 6: in a dawg's chat, the work it handed to teammates, each with Open and Stop.
 */
import type { SubagentInfo, TaskItem } from "@dawg/protocol";
import { useCallback, useEffect, useId, useState } from "react";
import { run } from "../../app/run.ts";
import { HANDOFF_WORDS } from "../../dawgs/handoff-words.ts";
import { selectTasksPane } from "../../state/selectors.ts";
import { useActions, useAppStore } from "../../state/store.ts";
import { Icon } from "../../ui/index.ts";
import { PaneEmpty } from "../PaneEmpty.tsx";
import type { PaneProps } from "../types.ts";
import { AgentRow } from "./AgentRow.tsx";
import { BackgroundRow } from "./BackgroundRow.tsx";
import { HandoffTaskRow } from "./HandoffTaskRow.tsx";
import type { SaveWorkflowOptions } from "./SaveWorkflowDialog.tsx";
import { SchedulesSection } from "./ScheduleRow.tsx";
import styles from "./Tasks.module.css";
import { WorkflowRow } from "./WorkflowRow.tsx";

/** Phase 6, milestone 6: a handoff to a teammate, which the pane lists apart. */
function isHandoff(
  agent: SubagentInfo,
): agent is SubagentInfo & { dawg: NonNullable<SubagentInfo["dawg"]> } {
  return agent.dawg !== undefined;
}

const STATUS_LABEL: Record<TaskItem["status"], string> = {
  completed: "Done: ",
  in_progress: "In progress: ",
  pending: "To do: ",
};

/** The time, ticking each second while `active`, for "Running for 12 s". */
function useClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function TaskList({ tasks }: { tasks: readonly TaskItem[] }) {
  const headingId = useId();
  const done = tasks.filter((task) => task.status === "completed").length;
  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <h3 id={headingId} className={styles.heading}>
        Task list · {done} of {tasks.length} done
      </h3>
      <ul className={styles.taskList}>
        {tasks.map((task, index) => {
          const text =
            task.status === "in_progress" ? (task.activeForm ?? task.content) : task.content;
          return (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is replaced whole on each update
              key={index}
              className={styles.task}
              data-status={task.status}
            >
              <span className={styles.box} aria-hidden="true">
                {task.status === "completed" && <Icon name="check" size={12} strokeWidth={2.2} />}
              </span>
              <span className={styles.taskText}>
                <span className="vh">{STATUS_LABEL[task.status]}</span>
                {text}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function TasksPane({ sessionId }: PaneProps) {
  const view = useAppStore((state) => selectTasksPane(state, sessionId));
  const actions = useActions();
  const headingId = useId();
  const agentsHeadingId = useId();
  const handoffsHeadingId = useId();
  const workflowsHeadingId = useId();
  const background = view?.background ?? [];
  const listed = view?.agents ?? [];
  const agents = listed.filter((agent) => agent.dawg === undefined);
  const handoffs = listed.filter(isHandoff);
  const schedules = view?.schedules ?? null;
  const scheduled = schedules?.tasks ?? [];
  const workflows = view?.workflows ?? [];
  const now = useClock(
    scheduled.length > 0 || background.some((task) => task.status === "running"),
  );
  const onStop = useCallback(
    (taskId: string) => run(actions.stopBackground(sessionId, taskId)),
    [actions, sessionId],
  );
  const onOpenAgent = useCallback(
    (agentId: string) => actions.openSubagent(sessionId, agentId),
    [actions, sessionId],
  );
  const onStopAgent = useCallback(
    (agentId: string) => run(actions.stopSubagent(sessionId, agentId)),
    [actions, sessionId],
  );
  const onCancelSchedule = useCallback(
    (id: string) => run(actions.cancelSchedule(sessionId, id)),
    [actions, sessionId],
  );
  const onStopWorkflow = useCallback(
    (runId: string) => run(actions.cancelWorkflow(sessionId, runId)),
    [actions, sessionId],
  );
  const onPauseWorkflow = useCallback(
    (runId: string) => run(actions.pauseWorkflow(sessionId, runId)),
    [actions, sessionId],
  );
  const onResumeWorkflow = useCallback(
    (runId: string) => run(actions.resumeWorkflow(sessionId, runId)),
    [actions, sessionId],
  );
  const onRestartWorkflowAgent = useCallback(
    (runId: string, index: number) => run(actions.restartWorkflowAgent(sessionId, runId, index)),
    [actions, sessionId],
  );
  const onSaveWorkflow = useCallback(
    (runId: string, options: SaveWorkflowOptions) =>
      actions.saveWorkflow(sessionId, runId, options),
    [actions, sessionId],
  );

  if (
    !view ||
    (view.tasks.length === 0 &&
      background.length === 0 &&
      agents.length === 0 &&
      handoffs.length === 0 &&
      scheduled.length === 0 &&
      workflows.length === 0)
  ) {
    return (
      <PaneEmpty pane="tasks" title="No tasks yet">
        When dawg works through a list of steps, or leaves a command or an agent running in the
        background, it shows here.
      </PaneEmpty>
    );
  }

  return (
    <div className={styles.pane}>
      {view.tasks.length > 0 && <TaskList tasks={view.tasks} />}
      <SchedulesSection schedules={schedules} now={now} onCancel={onCancelSchedule} />
      <section className={styles.section} aria-labelledby={headingId}>
        <h3 id={headingId} className={styles.heading}>
          Background commands
        </h3>
        {background.length === 0 ? (
          <p className={styles.muted}>Nothing is running in the background.</p>
        ) : (
          <ul className={styles.card} aria-labelledby={headingId}>
            {background.map((task) => (
              <BackgroundRow
                key={task.taskId}
                sessionId={sessionId}
                task={task}
                now={now}
                read={actions.readBackgroundOutput}
                onStop={onStop}
              />
            ))}
          </ul>
        )}
      </section>
      {workflows.length > 0 && (
        <section className={styles.section} aria-labelledby={workflowsHeadingId}>
          <h3 id={workflowsHeadingId} className={styles.heading}>
            Workflows
          </h3>
          <ul className={styles.card} aria-labelledby={workflowsHeadingId}>
            {workflows.map((workflow) => (
              <WorkflowRow
                key={workflow.runId}
                run={workflow}
                onOpenAgent={onOpenAgent}
                onStop={onStopWorkflow}
                onPause={onPauseWorkflow}
                onResume={onResumeWorkflow}
                onRestartAgent={onRestartWorkflowAgent}
                onSave={onSaveWorkflow}
              />
            ))}
          </ul>
        </section>
      )}
      {handoffs.length > 0 && (
        <section className={styles.section} aria-labelledby={handoffsHeadingId}>
          <h3 id={handoffsHeadingId} className={styles.heading}>
            {HANDOFF_WORDS.tasksHeading}
          </h3>
          <ul className={styles.card} aria-labelledby={handoffsHeadingId}>
            {handoffs.map((agent) => (
              <HandoffTaskRow
                key={agent.agentId}
                agent={agent}
                onOpen={onOpenAgent}
                onStop={onStopAgent}
              />
            ))}
          </ul>
        </section>
      )}
      {agents.length > 0 && (
        <section className={styles.section} aria-labelledby={agentsHeadingId}>
          <h3 id={agentsHeadingId} className={styles.heading}>
            Background agents
          </h3>
          <ul className={styles.card} aria-labelledby={agentsHeadingId}>
            {agents.map((agent) => (
              <AgentRow
                key={agent.agentId}
                agent={agent}
                onOpen={onOpenAgent}
                onStop={onStopAgent}
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
