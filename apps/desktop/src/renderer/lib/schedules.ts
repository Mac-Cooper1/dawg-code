/**
 * How the app words scheduled prompts and loops, for the Tasks pane, the transcript, the sidebar's
 * line under a session and the notification when a scheduled run starts (round 6; round 8 moved
 * these here from panes/tasks so the store's selectors can use them too, and added durable tasks).
 */
import type { ScheduledTask, SchedulesState, TurnOrigin } from "@dawg/protocol";

/**
 * Review (round 8): a durable scheduled prompt as its permission card shows it: control
 * characters (C0 but tab, DEL, C1), direction-changing ones, and the ones that take no space or
 * look like nothing (zero-width, line and paragraph separators, word joiners, the byte order
 * mark, soft hyphen, variation selectors, Hangul fillers, tag characters) written out as
 * `\u{...}`, so nothing in it hides from the person.
 */
export function visiblePromptText(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are what it finds
    // biome-ignore lint/suspicious/noMisleadingCharacterClass: with u, each code point is matched alone
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u115f\u1160\u180e\u200b-\u200f\u2028-\u202f\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}]/gu,
    (c) => `\\u{${c.codePointAt(0)?.toString(16)}}`,
  );
}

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

/** "Scheduled prompt", "Loop" or "Self-paced loop"; "Durable …" for one kept for the folder. */
export function scheduleKind(task: ScheduledTask): string {
  if (task.loop === "fixed") return "Loop";
  if (task.loop === "self-paced") return "Self-paced loop";
  // Round 8: a durable task belongs to the folder, not this session, so its name says so first.
  if (task.durable === true) return task.recurring ? "Durable recurring prompt" : "Durable prompt";
  return task.recurring ? "Recurring prompt" : "Scheduled prompt";
}

export type ScheduleOrigin = Extract<TurnOrigin, { kind: "schedule" }>;

/** What started a scheduled turn: "Loop", "Self-paced loop", "Durable scheduled prompt"… */
export function originLabel(origin: ScheduleOrigin): string {
  if (origin.loop === "fixed") return "Loop";
  if (origin.loop === "self-paced") return "Self-paced loop";
  return origin.durable === true ? "Durable scheduled prompt" : "Scheduled prompt";
}

/** "ran once", "ran 3 times", or null before the first run. */
function ranText(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? "ran once" : `ran ${count} times`;
}

/**
 * The sidebar's line for an idle session with scheduled prompts or loops: the one due first, its
 * next run and how often it ran, "Loop · next run 14:05 · ran 3 times", with "and 2 more" when
 * there are others. Null with none, or while they are off (the Tasks pane says why).
 */
export function scheduledSubtitle(schedules: SchedulesState | null, now: number): string | null {
  const tasks = schedules?.tasks ?? [];
  if (schedules === null || !schedules.active || tasks.length === 0) return null;
  let first = tasks[0] as ScheduledTask;
  for (const task of tasks) if (task.nextFireAt < first.nextFireAt) first = task;
  const others = tasks.length - 1;
  const parts = [
    others > 0 ? `${scheduleKind(first)} and ${others} more` : scheduleKind(first),
    `next run ${clockText(first.nextFireAt, now)}`,
  ];
  const ran = ranText(first.fireCount);
  if (ran !== null) parts.push(ran);
  return parts.join(" · ");
}

/** The sidebar's line while a scheduled run works with no tool running: "Working: loop run". */
export function scheduledWorking(origin: ScheduleOrigin): string {
  if (origin.loop !== null) return "Working: loop run";
  return origin.durable === true
    ? "Working: durable scheduled prompt"
    : "Working: scheduled prompt";
}
