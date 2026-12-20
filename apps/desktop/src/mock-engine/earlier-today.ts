/**
 * Times of the mockup's "today": so many milliseconds before now, but never before this day began.
 * Just after midnight the ones that would fall yesterday are drawn closer together, in their
 * order, so a team's lists by day read the same at any hour.
 */

/** How far back today's entries go in the teams. */
const LONGEST_MS = 9 * 60 * 60_000;

export function earlierToday(now: number, ms: number): number {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const since = now - start.getTime();
  return since >= LONGEST_MS ? now - ms : now - Math.floor((ms * since) / LONGEST_MS);
}
