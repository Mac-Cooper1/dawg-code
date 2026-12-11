/**
 * Round 6: the Tasks pane's scheduled prompts and loops: each with its schedule, its next run
 * and Cancel (after a confirmation), and a line that says they run only while dawg is open.
 */
import type { ScheduledTask, SchedulesState } from "@dawg/protocol";
import { memo, useId, useState } from "react";
import { Button, ConfirmDialog, Icon } from "../../ui/index.ts";
import {
  cancelEffect,
  cancelLabel,
  durableWhere,
  promptLine,
  scheduleKind,
  scheduleMeta,
} from "./schedules.ts";
import styles from "./Tasks.module.css";

export interface ScheduleRowProps {
  task: ScheduledTask;
  now: number;
  onCancel(id: string): void;
}

export const ScheduleRow = memo(function ScheduleRow({ task, now, onCancel }: ScheduleRowProps) {
  const [confirming, setConfirming] = useState(false);
  const prompt = promptLine(task);
  const kind = scheduleKind(task);
  const where = durableWhere(task);
  return (
    <li className={styles.command} aria-label={`${kind}: ${prompt}`} data-schedule-id={task.id}>
      <div className={styles.row}>
        <span className={styles.mark} aria-hidden="true">
          <Icon name="clock" size={14} />
        </span>
        <div className={styles.info}>
          <span className={styles.agentText} title={task.prompt}>
            <span className={styles.agentType}>{kind}</span> · {prompt}
          </span>
          <span className={styles.meta}>
            {scheduleMeta(task, now)}
            {task.reason !== null && ` · ${task.reason}`}
            {where !== null && ` · ${where}`}
          </span>
        </div>
        <div className={styles.actions}>
          <Button
            variant="danger"
            size="sm"
            className={styles.actionButton}
            aria-label={`Cancel ${kind.toLowerCase()} ${task.id}: ${prompt}`}
            onClick={() => setConfirming(true)}
          >
            Cancel
          </Button>
        </div>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Cancel “${promptLine(task, 60)}”?`}
        confirmLabel={cancelLabel(task)}
        cancelLabel="Keep it"
        destructive
        onConfirm={() => onCancel(task.id)}
      >
        <p>{cancelEffect(task)}</p>
      </ConfirmDialog>
    </li>
  );
});

/** The section: nothing when the session has none. */
export function SchedulesSection(props: {
  schedules: SchedulesState | null;
  now: number;
  onCancel(id: string): void;
}) {
  const headingId = useId();
  const noteId = useId();
  const tasks = props.schedules?.tasks ?? [];
  if (tasks.length === 0) return null;
  const note =
    props.schedules?.inactiveReason ??
    "They run only while dawg is open and this session is between turns, never as a backlog.";
  // Round 8: durable tasks outlive the session, but they still need dawg running to fire.
  const durableNote = tasks.some((task) => task.durable === true)
    ? "Durable prompts are kept for this folder across restarts, outside the repository. They also run only while dawg is open with a session of this folder, in the permission mode each was made in or a stricter one; one missed while dawg was closed runs once when a session of this folder opens."
    : null;
  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <h3 id={headingId} className={styles.heading}>
        Scheduled prompts and loops
      </h3>
      <p id={noteId} className={styles.muted}>
        {note}
        {durableNote !== null && ` ${durableNote}`}
      </p>
      <ul className={styles.card} aria-labelledby={headingId} aria-describedby={noteId}>
        {tasks.map((task) => (
          <ScheduleRow key={task.id} task={task} now={props.now} onCancel={props.onCancel} />
        ))}
      </ul>
    </section>
  );
}
