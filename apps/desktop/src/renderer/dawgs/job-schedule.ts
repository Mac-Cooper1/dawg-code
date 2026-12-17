/**
 * A job's schedule and times as the Jobs view and the roster say them (Phase 6, milestone 15), in
 * the window's local time: the editor's day and time read from a cron and written back as one,
 * and "Today, 09:00", "Tomorrow, 07:30", "Monday 21 December, 09:00".
 *
 * A cron that is not one day (or every day) at one time is the engine's to read: the editor offers
 * its five fields as they are.
 */
import { visibleDawgText } from "@dawg/protocol";
import { REPORT_WORDS } from "./report-words.ts";
import { timeOf } from "./run-format.ts";

/** A job's name as it is shown: written out, on one line. */
export function jobName(name: string): string {
  return visibleDawgText(name, { oneLine: true });
}

/** Every day, or one day of the week as cron counts them: 0 is Sunday. */
export type JobDay = "day" | 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface DayAndTime {
  day: JobDay;
  hour: number;
  minute: number;
}

/** The editor's days, as the approved design lists them: every day, then Monday to Sunday. */
export const EDITOR_DAYS: readonly { day: JobDay; short: string; long: string }[] = [
  { day: "day", short: "Every day", long: "Every day" },
  { day: 1, short: "Mon", long: "Monday" },
  { day: 2, short: "Tue", long: "Tuesday" },
  { day: 3, short: "Wed", long: "Wednesday" },
  { day: 4, short: "Thu", long: "Thursday" },
  { day: 5, short: "Fri", long: "Friday" },
  { day: 6, short: "Sat", long: "Saturday" },
  { day: 0, short: "Sun", long: "Sunday" },
];

/** The day and time of a cron that is one of them (`M H * * *` or `M H * * D`), or null. */
export function dayAndTime(cron: string): DayAndTime | null {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7])$/.exec(cron.trim().replace(/\s+/g, " "));
  if (match === null) return null;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  if (minute > 59 || hour > 23) return null;
  const dow = match[3] as string;
  const day = dow === "*" ? "day" : ((Number(dow) % 7) as JobDay);
  return { day, hour, minute };
}

/** The cron of a day and a time. */
export function cronOf({ day, hour, minute }: DayAndTime): string {
  return `${minute} ${hour} * * ${day === "day" ? "*" : day}`;
}

/** "09:00". */
export function clockText(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** A time as the person types it ("9:00", "09.30", "1730"), or null. */
export function parseTime(text: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2})(?:[:.h]?(\d{2}))?$/.exec(text.trim());
  if (match === null) return null;
  const hour = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/** Five fields, as the engine reads them; null when there are not five. */
export function fiveFields(text: string): string | null {
  const fields = text.trim().split(/\s+/);
  return fields.length === 5 && fields.every((field) => field !== "") ? fields.join(" ") : null;
}

/** A schedule in dawg-code's words, as a line begins: "Every Monday at 09:00". */
export function capitalised(words: string): string {
  return words === "" ? words : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

function startOfDay(time: number): number {
  const at = new Date(time);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

/** How many days `time` is after `now`'s day: 0 today, 1 tomorrow, -1 yesterday. */
function daysFrom(time: number, now: number): number {
  return Math.round((startOfDay(time) - startOfDay(now)) / 86_400_000);
}

/** "Friday 11 December", with the year when it is another year's. */
export function dateText(time: number, now: number): string {
  const at = new Date(time);
  const weekday = at.toLocaleDateString("en-GB", { weekday: "long" });
  const date = at.toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  const year = at.getFullYear() === new Date(now).getFullYear() ? "" : ` ${at.getFullYear()}`;
  return `${weekday} ${date}${year}`;
}

/** "Today, 09:00", "Tomorrow, 07:30", "Yesterday, 16:00", "Monday 21 December, 09:00". */
export function whenText(time: number, now: number): string {
  const days = daysFrom(time, now);
  const day =
    days === 0
      ? REPORT_WORDS.today
      : days === 1
        ? "Tomorrow"
        : days === -1
          ? REPORT_WORDS.yesterday
          : dateText(time, now);
  return `${day}, ${timeOf(time)}`;
}

/** When something is due, as the roster says it after "Next:": "07:30", "tomorrow at 07:30". */
export function nextShort(time: number, now: number): string {
  const days = daysFrom(time, now);
  if (days <= 0) return timeOf(time);
  if (days === 1) return `tomorrow at ${timeOf(time)}`;
  if (days < 7) return `${weekdayOf(time)} at ${timeOf(time)}`;
  return `${dateText(time, now)} at ${timeOf(time)}`;
}

/** When something is due, as it ends a sentence: "at 07:30", "tomorrow at 07:30". */
export function nextPhrase(time: number, now: number): string {
  const days = daysFrom(time, now);
  if (days <= 0) return `at ${timeOf(time)}`;
  if (days === 1) return `tomorrow at ${timeOf(time)}`;
  if (days < 7) return `on ${weekdayOf(time)} at ${timeOf(time)}`;
  return `on ${dateText(time, now)} at ${timeOf(time)}`;
}

/** "at 08:41" today, else "on Friday 11 December at 08:41". */
export function atPhrase(time: number, now: number): string {
  return daysFrom(time, now) === 0
    ? `at ${timeOf(time)}`
    : `on ${dateText(time, now)} at ${timeOf(time)}`;
}

/** "today", else "on Friday 27 November". */
export function onDay(time: number, now: number): string {
  return daysFrom(time, now) === 0 ? "today" : `on ${dateText(time, now)}`;
}

function weekdayOf(time: number): string {
  return new Date(time).toLocaleDateString("en-GB", { weekday: "long" });
}
