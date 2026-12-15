/**
 * Times and days as the Memory view says them (Phase 6, milestone 5): "Today, 10:41",
 * "Friday, 16:08", "Fri 11 December". Local time, in the words of words.ts.
 */
import type { DawgMemoryChange } from "@dawg/protocol";
import { localDay } from "../state/dawg-memory.ts";
import { WORDS } from "./words.ts";

const DAY = 86_400_000;
const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long" });
const shortDay = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "long",
});
const longAgo = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "long",
  year: "numeric",
});
const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });
const dayMonthYear = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
});

function startOfDay(time: number): number {
  const at = new Date(time);
  at.setHours(0, 0, 0, 0);
  return at.getTime();
}

/** Calendar days between two times, whatever the clocks did in between. */
function daysBetween(earlier: number, later: number): number {
  return Math.round((startOfDay(later) - startOfDay(earlier)) / DAY);
}

/** When a change was made: "Today, 10:41", "Yesterday, 16:08", "Friday, 16:08", "9 December, 11:52". */
export function changeTime(time: number, now: number): string {
  const ago = daysBetween(time, now);
  const at = clock.format(time);
  if (ago <= 0) return `${WORDS.today}, ${at}`;
  if (ago === 1) return `${WORDS.yesterday}, ${at}`;
  if (ago < 7) return `${weekday.format(time)}, ${at}`;
  const sameYear = new Date(time).getFullYear() === new Date(now).getFullYear();
  return `${(sameYear ? dayMonth : dayMonthYear).format(time)}, ${at}`;
}

/** A day of the log in the nav: "Today", "Yesterday", "Fri 11 December". */
export function dayName(day: string, now: number): string {
  const [year, month, date] = day.split("-").map(Number);
  const time = new Date(year ?? 1970, (month ?? 1) - 1, date ?? 1).getTime();
  if (Number.isNaN(time)) return day;
  if (day === localDay(now)) return WORDS.today;
  if (daysBetween(time, now) === 1) return WORDS.yesterday;
  const sameYear = new Date(time).getFullYear() === new Date(now).getFullYear();
  return (sameYear ? shortDay : longAgo).format(time);
}

/** Where a change was made, for the person. */
export function changePlace(change: DawgMemoryChange, mainChat: string | undefined): string {
  if (change.chat !== undefined) {
    return change.chat.sessionId === mainChat ? WORDS.inMainChat : WORDS.inChat(change.chat.title);
  }
  if (change.outside === true) return WORDS.outsideChat;
  return change.person === true ? WORDS.byYou : WORDS.elsewhere;
}
