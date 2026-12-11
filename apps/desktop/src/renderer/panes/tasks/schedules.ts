/** Round 6: how the Tasks pane words a scheduled prompt or loop (round 8: durable tasks too). */
import type { ScheduledTask } from "@dawg/protocol";
import { MODE_INFO } from "../../lib/modes.ts";
import { clockText } from "../../lib/schedules.ts";

// Round 8: the words the sidebar and notifications share live in lib/schedules.ts.
export { clockText, scheduleKind } from "../../lib/schedules.ts";

/** The prompt on one line, for the row and its dialog. */
export function promptLine(task: ScheduledTask, max = 80): string {
  const line = task.prompt.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** "every 5 minutes · next run 14:05 · ran 3 times · ends 5 Jan". */
export function scheduleMeta(task: ScheduledTask, now: number): string {
  const parts = [task.humanSchedule];
  parts.push(`next run ${clockText(task.nextFireAt, now)}`);
  if (task.fireCount > 0) {
    parts.push(task.fireCount === 1 ? "ran once" : `ran ${task.fireCount} times`);
  }
  // A recurring task's last run is at its expiry (30 days after it was made).
  if (task.recurring && task.loop !== "self-paced" && task.expiresAt !== null) {
    parts.push(`ends ${clockText(task.expiresAt, now)}`);
  }
  return parts.join(" · ");
}

/**
 * Review (round 8): where a durable prompt runs: in sessions in the mode it was made in or a
 * stricter one ("runs in Ask first mode or stricter"), or not at all when another folder now
 * stands at its path. Null for a session's own.
 */
export function durableWhere(task: ScheduledTask): string | null {
  if (task.durable !== true) return null;
  if (task.otherFolder === true) {
    return "made for another folder that was at this path, so it does not run: cancel it";
  }
  const mode = task.madeInMode ?? "default";
  const label = MODE_INFO[mode].label;
  return mode === "plan" ? `runs in ${label} mode only` : `runs in ${label} mode or stricter`;
}

/** What the confirmation says cancelling does: a durable task stops in every session of the folder. */
export function cancelEffect(task: ScheduledTask): string {
  return task.durable === true
    ? "It will not run again, in this session or any other session of this folder. A run that has already started finishes."
    : "It will not run again. A run that has already started finishes.";
}

/** What cancelling one is called: its button's label in the dialog. */
export function cancelLabel(task: ScheduledTask): string {
  return task.loop === null ? "Cancel the scheduled prompt" : "Cancel the loop";
}
