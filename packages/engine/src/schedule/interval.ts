/**
 * `/loop`'s arguments, as the scheduled-tasks page documents them: an interval leading the prompt
 * as a bare token (`5m`) or trailing it as a clause (`every 2 hours`), in seconds, minutes, hours
 * or days. Both are optional.
 *
 * An interval becomes a cron expression. Seconds round up to a minute (cron's smallest step). An
 * interval with no clean cron step (7m, 90m) is rounded to the nearest one that has, and the
 * person is told; on a tie the longer one wins, as the cheaper choice. Hour steps keep the
 * current minute and day steps the current time of day, so the first run is a whole interval
 * away rather than at an arbitrary mark (not documented; decided here).
 */

const MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12];
/** Cron has no clean step longer than a week. */
const DAY_STEPS = [1, 2, 3, 4, 5, 6, 7];

export interface LoopArguments {
  /** Null for a self-paced loop. */
  interval: Interval | null;
  /** Null for the default loop prompt (loop.md or the built-in one). */
  prompt: string | null;
}

export interface Interval {
  /** As typed: "5m", "every 2 hours". */
  text: string;
  /** The interval asked for, in minutes (seconds rounded up). */
  minutes: number;
}

const UNIT = /^(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i;

function unitMinutes(count: number, unit: string): number {
  const u = unit.toLowerCase()[0];
  if (u === "s") return Math.max(1, Math.ceil(count / 60));
  if (u === "m") return count;
  if (u === "h") return count * 60;
  return count * 1440;
}

/** Reads `/loop`'s argument text. */
export function parseLoopArguments(args: string): LoopArguments {
  const text = args.trim();
  if (text === "") return { interval: null, prompt: null };
  // A leading bare token: "5m", "30s", "2h", "1d".
  const lead = /^(\d{1,6})\s?([a-z]+)(?:\s+|$)/i.exec(text);
  if (lead !== null && UNIT.test(lead[2] as string)) {
    const minutes = unitMinutes(Number(lead[1]), lead[2] as string);
    const rest = text.slice(lead[0].length).trim();
    if (minutes > 0) {
      return {
        interval: { text: `${lead[1]}${lead[2]}`, minutes },
        prompt: rest === "" ? null : rest,
      };
    }
  }
  // A trailing clause: "... every 2 hours", "... every minute".
  const trail = /(?:^|[\s,;])every\s+(?:(\d{1,6})\s*)?([a-z]+)\s*[.!]?$/i.exec(text);
  if (trail !== null && UNIT.test(trail[2] as string)) {
    const count = trail[1] === undefined ? 1 : Number(trail[1]);
    const minutes = unitMinutes(count, trail[2] as string);
    const rest = text
      .slice(0, trail.index)
      .replace(/[\s,;]+$/, "")
      .trim();
    if (minutes > 0) {
      return {
        interval: { text: trail[0].trim().replace(/^[,;]\s*/, ""), minutes },
        prompt: rest === "" ? null : rest,
      };
    }
  }
  return { interval: null, prompt: text };
}

export interface IntervalCron {
  cron: string;
  /** The minutes the cron expression really runs every. */
  minutes: number;
  /** Set when the interval was rounded: what the person should be told. */
  rounded: string | null;
}

function nearest(value: number, steps: readonly number[]): number {
  let best = steps[0] as number;
  for (const step of steps) {
    const d = Math.abs(step - value);
    const bestD = Math.abs(best - value);
    if (d < bestD || (d === bestD && step > best)) best = step;
  }
  return best;
}

function plural(n: number, unit: string): string {
  return n === 1 ? `1 ${unit}` : `${n} ${unit}s`;
}

/** Words for a number of minutes: "5 minutes", "2 hours", "1 day". */
export function minutesText(minutes: number): string {
  if (minutes % 1440 === 0) return plural(minutes / 1440, "day");
  if (minutes % 60 === 0) return plural(minutes / 60, "hour");
  return plural(minutes, "minute");
}

/**
 * The cron expression for an interval. `now` gives the minute an hour step keeps and the time
 * of day a day step keeps, in local time (the expression is read in local time too).
 */
export function intervalToCron(minutes: number, now: Date): IntervalCron {
  // Every candidate clean interval, in minutes, in one list to round against.
  const candidates = [
    ...MINUTE_STEPS,
    ...HOUR_STEPS.map((h) => h * 60),
    ...DAY_STEPS.map((d) => d * 1440),
  ];
  const chosen = candidates.includes(minutes) ? minutes : nearest(minutes, candidates);
  const rounded =
    chosen === minutes
      ? null
      : `${minutesText(minutes)} is not a step cron can repeat on evenly, so the loop runs every ${minutesText(chosen)} instead.`;
  const m = now.getMinutes();
  const h = now.getHours();
  let cron: string;
  if (chosen < 60) cron = chosen === 1 ? "* * * * *" : `*/${chosen} * * * *`;
  else if (chosen < 1440) {
    const hours = chosen / 60;
    cron = hours === 1 ? `${m} * * * *` : `${m} */${hours} * * *`;
  } else {
    const days = chosen / 1440;
    if (days === 1) cron = `${m} ${h} * * *`;
    else if (days === 7) cron = `${m} ${h} * * ${now.getDay()}`;
    else cron = `${m} ${h} */${days} * *`;
  }
  return { cron, minutes: chosen, rounded };
}
