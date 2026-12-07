/**
 * When a scheduled prompt really runs, as the scheduled-tasks page's "Jitter" section documents:
 *
 * - A recurring task runs late by up to half the gap to its next run, and by at most 30 minutes.
 *   The share of that allowance is fixed per task (from its id), so evenly spaced runs are late
 *   by the same amount every time.
 * - Except `*\/5 * * * *` (what `/loop 5m` makes), which is not delayed: each run starts 4
 *   minutes 45 seconds after the previous one, inside a five-minute prompt cache.
 * - A one-shot task (and a self-paced loop's wakeup, shown as one) planned for :00 or :30 runs
 *   up to 90 seconds early; at any other minute it runs on time.
 */
import { type Cron, LOCAL_ZONE, nextFire, wallTime, type Zone } from "./cron.ts";

export const MAX_RECURRING_DELAY_MS = 30 * 60_000;
export const ONE_SHOT_MAX_LEAD_MS = 90_000;
/** `*\/5 * * * *`: the time from one run to the next. */
export const FIVE_MINUTE_RUN_GAP_MS = 4 * 60_000 + 45_000;
/** `*\/5 * * * *`: how much sooner than the five-minute mark each run starts. */
export const FIVE_MINUTE_LEAD_MS = 15_000;

/** A number in [0, 1) that stays the same for a task id (FNV-1a). */
export function taskFraction(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 0x1_0000_0000;
}

/** The one schedule that is never delayed. */
export function isEveryFiveMinutes(cron: Cron): boolean {
  return cron.source === "*/5 * * * *";
}

/** How late a recurring run planned for `slot` starts. */
export function recurringDelay(
  cron: Cron,
  slot: number,
  id: string,
  zone: Zone = LOCAL_ZONE,
): number {
  const next = nextFire(cron, slot, zone);
  if (next === null) return 0;
  const allowance = Math.min((next - slot) / 2, MAX_RECURRING_DELAY_MS);
  return Math.floor(taskFraction(id) * allowance);
}

/** How early a one-shot run planned for `slot` starts: only on the hour or the half hour. */
export function oneShotLead(slot: number, id: string, zone: Zone = LOCAL_ZONE): number {
  const minute = new Date(wallTime(slot, zone)).getUTCMinutes();
  if (minute !== 0 && minute !== 30) return 0;
  return Math.floor(taskFraction(`${id}:lead`) * ONE_SHOT_MAX_LEAD_MS);
}
