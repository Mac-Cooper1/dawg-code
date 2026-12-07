/** Round 6: how the Tasks pane words a scheduled prompt or loop. */
import type { ScheduledTask } from "@dawg/protocol";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const two = (n: number) => String(n).padStart(2, "0");

/** "14:05" later today, "14:05 on 7 Dec" another day, in local time. */
export function clockText(instant: number, now: number): string {
  const at = new Date(instant);
  const today = new Date(now);
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`;
  const sameDay =
    at.getFullYear() === today.getFullYear() &&
    at.getMonth() === today.getMonth() &&
    at.getDate() === today.getDate();
  return sameDay ? time : `${time} on ${at.getDate()} ${MONTHS[at.getMonth()]}`;
}

/** "Scheduled prompt", "Loop" or "Self-paced loop". */
export function scheduleKind(task: ScheduledTask): string {
  if (task.loop === "fixed") return "Loop";
  if (task.loop === "self-paced") return "Self-paced loop";
  return task.recurring ? "Recurring prompt" : "Scheduled prompt";
}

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

/** What cancelling one is called: its button's label in the dialog. */
export function cancelLabel(task: ScheduledTask): string {
  return task.loop === null ? "Cancel the scheduled prompt" : "Cancel the loop";
}
