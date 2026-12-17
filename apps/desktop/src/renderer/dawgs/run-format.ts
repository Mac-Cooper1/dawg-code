/**
 * Times, lengths and counts in the Activity view (Phase 6, milestone 13), in the window's local
 * time, as the mockup writes them: "Today", "Friday 11 December", "09:00", "6 min", "412K".
 */
import { type DawgRunInfo, visibleDawgText } from "@dawg/protocol";
import { REPORT_WORDS } from "./report-words.ts";

function startOfDay(time: number): number {
  const at = new Date(time);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

/** "Today", "Yesterday", or "Friday 11 December". */
export function dayOf(time: number, now: number): string {
  const today = startOfDay(now);
  const day = startOfDay(time);
  if (day === today) return REPORT_WORDS.today;
  // The day before today, whatever its length.
  if (day === startOfDay(today - 1)) return REPORT_WORDS.yesterday;
  const at = new Date(time);
  const weekday = at.toLocaleDateString("en-GB", { weekday: "long" });
  const date = at.toLocaleDateString("en-GB", { day: "numeric", month: "long" });
  return `${weekday} ${date}`;
}

/** "09:00". */
export function timeOf(time: number): string {
  const at = new Date(time);
  return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

/** "6 min", "under a minute", "1 h 20 min". */
export function minutesOf(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

/** "980", "412K", "1.2M". */
export function countOf(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${Math.round(count / 1000)}K`;
  const millions = count / 1_000_000;
  return `${millions >= 10 ? Math.round(millions) : Math.round(millions * 10) / 10}M`;
}

/** When a run counts as having happened, for its day and its time in the list. */
export function whenOf(run: DawgRunInfo): number {
  return run.startedAt ?? run.sentAt;
}

/** The longest title, in characters as a person counts them. */
const TITLE_GRAPHEMES = 200;

/**
 * The first line of what it was asked, for its title; review: cut whole characters at a time.
 * Milestone 15: a job's run is called by its job's name.
 */
export function titleOf(run: DawgRunInfo): string {
  // Milestone 15: the job's name, as the person approved it.
  if (run.run.job !== undefined) return visibleDawgText(run.run.job.name, { oneLine: true });
  const first = run.asked.split("\n").find((line) => line.trim() !== "") ?? run.asked;
  const line = first.trim();
  const segments = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(line)];
  if (segments.length <= TITLE_GRAPHEMES) return line;
  return `${segments
    .slice(0, TITLE_GRAPHEMES - 1)
    .map(({ segment }) => segment)
    .join("")}…`;
}
