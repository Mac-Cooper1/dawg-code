/**
 * Five-field cron expressions for scheduled prompts, as Claude Code's scheduled-tasks page
 * documents them: `minute hour day-of-month month day-of-week`, in local time.
 *
 * - Each field takes `*`, a number, a range `1-5`, a step `*\/15` or `1-30/5`, and comma lists.
 *   Names (`MON`, `JAN`) and the extended `L`, `W` and `?` are refused, as documented.
 * - Day of week runs 0 to 7; 0 and 7 are both Sunday.
 * - Day of month and day of week follow vixie cron: when both are restricted a day matches if
 *   either does. A field written starting with `*` (`*`, `*\/2`) counts as unrestricted there.
 *
 * Times are wall-clock times in a zone (`Zone`), normally the machine's. Across a daylight
 * saving change (not documented; decided here, as vixie cron does in spirit):
 * - a wall time the clocks skip (02:30 when they jump from 02:00 to 03:00) fires once, at the
 *   moment of the jump;
 * - a wall time that happens twice (01:30 when they fall back) fires the first time only.
 */

const MINUTE = 60_000;
const DAY = 86_400_000;

/** How far ahead a next time is looked for: far enough for 29 February. */
const SEARCH_YEARS = 8;

/** The longest expression read; anything longer is refused rather than parsed. */
const MAX_EXPRESSION_CHARS = 200;

export class CronError extends Error {
  override name = "CronError";
}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
}

const FIELDS: readonly FieldSpec[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
];

interface Field {
  /** `allowed[v]` for each value the field takes. */
  readonly allowed: readonly boolean[];
  /** The values, ascending. */
  readonly values: readonly number[];
  /** Written starting with `*`: unrestricted for the day-of-month and day-of-week rule. */
  readonly star: boolean;
}

export interface Cron {
  /** The expression with single spaces between fields. */
  readonly source: string;
  readonly minute: Field;
  readonly hour: Field;
  readonly dayOfMonth: Field;
  readonly month: Field;
  /** 0 to 6; a 7 written in the expression is kept as 0. */
  readonly dayOfWeek: Field;
}

/** Reads an expression. Throws `CronError`, with a message for the model, when it is not one. */
export function parseCron(text: string): Cron {
  if (text.length > MAX_EXPRESSION_CHARS) {
    throw new CronError("The cron expression is too long.");
  }
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === "") {
    throw new CronError(
      `A cron expression has five fields (minute hour day-of-month month day-of-week); "${text.trim()}" has ${parts[0] === "" ? 0 : parts.length}.`,
    );
  }
  const fields = parts.map((part, i) => parseField(part, FIELDS[i] as FieldSpec));
  const [minute, hour, dayOfMonth, month, rawDow] = fields as [Field, Field, Field, Field, Field];
  // Sunday is 0 and 7: keep one of them.
  const dowAllowed = rawDow.allowed.slice(0, 7);
  if (rawDow.allowed[7] === true) dowAllowed[0] = true;
  const dayOfWeek: Field = {
    allowed: dowAllowed,
    values: valuesOf(dowAllowed),
    star: rawDow.star,
  };
  return { source: parts.join(" "), minute, hour, dayOfMonth, month, dayOfWeek };
}

function parseField(text: string, spec: FieldSpec): Field {
  const allowed: boolean[] = new Array(spec.max + 1).fill(false);
  for (const item of text.split(",")) {
    if (item === "") throw new CronError(`The ${spec.name} field has an empty list item.`);
    const [range, stepText, extra] = item.split("/");
    if (extra !== undefined || range === undefined || range === "") {
      throw new CronError(`"${item}" is not a ${spec.name} value.`);
    }
    let step = 1;
    if (stepText !== undefined) {
      step = number(stepText, spec, "step");
      if (step < 1) throw new CronError(`A step in the ${spec.name} field must be at least 1.`);
    }
    let from: number;
    let to: number;
    if (range === "*") {
      from = spec.min;
      to = spec.max === 7 ? 6 : spec.max;
    } else {
      const [a, b, more] = range.split("-");
      if (more !== undefined || a === undefined || a === "" || b === "") {
        throw new CronError(`"${item}" is not a ${spec.name} value.`);
      }
      from = number(a, spec, "value");
      // "5/15" means from 5 to the end, as most crons read it.
      to = b === undefined ? (stepText === undefined ? from : spec.max) : number(b, spec, "value");
      for (const v of [from, to]) {
        if (v < spec.min || v > spec.max) {
          throw new CronError(
            `${v} is out of range for the ${spec.name} field (${spec.min} to ${spec.max}).`,
          );
        }
      }
      if (from > to) {
        throw new CronError(`The range "${range}" in the ${spec.name} field runs backwards.`);
      }
    }
    for (let v = from; v <= to; v += step) allowed[v] = true;
  }
  return { allowed, values: valuesOf(allowed), star: text.startsWith("*") };
}

function number(text: string, spec: FieldSpec, what: string): number {
  if (!/^\d{1,4}$/.test(text)) {
    // Names and the extended characters land here with a message that says so.
    if (/[A-Za-z?#]/.test(text)) {
      throw new CronError(
        `"${text}" is not supported in the ${spec.name} field: use numbers (names such as MON or JAN, and L, W, ? and #, are not supported).`,
      );
    }
    throw new CronError(`"${text}" is not a ${spec.name} ${what}.`);
  }
  return Number(text);
}

function valuesOf(allowed: readonly boolean[]): number[] {
  const out: number[] = [];
  allowed.forEach((on, v) => {
    if (on) out.push(v);
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Zones
// ---------------------------------------------------------------------------------------------

/** A time zone: how far local wall-clock time is ahead of UTC at an instant, in minutes. */
export interface Zone {
  offsetMinutes(instant: number): number;
}

/** The machine's own zone, which is what the docs mean by local time. */
export const LOCAL_ZONE: Zone = {
  offsetMinutes: (instant) => -new Date(instant).getTimezoneOffset(),
};

/** A named IANA zone ("America/New_York"), read through Intl. For tests and for the app. */
export function namedZone(timeZone: string): Zone {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  return {
    offsetMinutes(instant) {
      const parts: Record<string, number> = {};
      for (const p of format.formatToParts(new Date(instant))) {
        if (p.type !== "literal") parts[p.type] = Number(p.value);
      }
      const wall = Date.UTC(
        parts.year ?? 1970,
        (parts.month ?? 1) - 1,
        parts.day ?? 1,
        parts.hour ?? 0,
        parts.minute ?? 0,
        parts.second ?? 0,
      );
      const whole = Math.floor(instant / 1000) * 1000;
      return Math.round((wall - whole) / MINUTE);
    },
  };
}

/** The wall-clock time at `instant`, as milliseconds whose UTC fields read as local ones. */
export function wallTime(instant: number, zone: Zone): number {
  return instant + zone.offsetMinutes(instant) * MINUTE;
}

/**
 * The first instant at which the clock in `zone` shows `wall`. A wall time that happens twice
 * gives the first; one the clocks skip gives the moment of the jump.
 */
export function instantOf(wall: number, zone: Zone): number {
  const early = zone.offsetMinutes(wall - DAY);
  const late = zone.offsetMinutes(wall + DAY);
  const found: number[] = [];
  for (const offset of early === late ? [early] : [early, late]) {
    const t = wall - offset * MINUTE;
    if (zone.offsetMinutes(t) === offset) found.push(t);
  }
  if (found.length > 0) return Math.min(...found);
  // In a gap: the jump happened between a day before and the instant the old offset gives.
  let lo = wall - early * MINUTE - DAY;
  let hi = wall - early * MINUTE;
  if (zone.offsetMinutes(hi) === early) return hi;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (zone.offsetMinutes(mid) === early) lo = mid;
    else hi = mid;
  }
  return hi;
}

// ---------------------------------------------------------------------------------------------
// Next times
// ---------------------------------------------------------------------------------------------

function dayMatches(cron: Cron, date: Date): boolean {
  const dom = cron.dayOfMonth.allowed[date.getUTCDate()] === true;
  const dow = cron.dayOfWeek.allowed[date.getUTCDay()] === true;
  if (cron.dayOfMonth.star || cron.dayOfWeek.star) return dom && dow;
  return dom || dow;
}

/** The first wall time at or after `wall` (whole minutes) the fields match; null if none soon. */
function nextWallMatch(cron: Cron, wall: number): number | null {
  let t = Math.ceil(wall / MINUTE) * MINUTE;
  const limit = Date.UTC(new Date(t).getUTCFullYear() + SEARCH_YEARS, 0, 1);
  while (t < limit) {
    const d = new Date(t);
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth();
    const day = d.getUTCDate();
    if (cron.month.allowed[mo + 1] !== true) {
      t = Date.UTC(y, mo + 1, 1);
      continue;
    }
    if (!dayMatches(cron, d)) {
      t = Date.UTC(y, mo, day + 1);
      continue;
    }
    const h = d.getUTCHours();
    if (cron.hour.allowed[h] !== true) {
      const nextHour = cron.hour.values.find((v) => v > h);
      t = nextHour === undefined ? Date.UTC(y, mo, day + 1) : Date.UTC(y, mo, day, nextHour);
      continue;
    }
    const m = d.getUTCMinutes();
    if (cron.minute.allowed[m] !== true) {
      const nextMinute = cron.minute.values.find((v) => v > m);
      t =
        nextMinute === undefined
          ? Date.UTC(y, mo, day, h + 1)
          : Date.UTC(y, mo, day, h, nextMinute);
      continue;
    }
    return t;
  }
  return null;
}

/**
 * The first instant strictly after `after` at which `cron` fires in `zone`, or null when it does
 * not within the next few years (`0 0 31 2 *`).
 */
export function nextFire(cron: Cron, after: number, zone: Zone = LOCAL_ZONE): number | null {
  let wall = Math.floor(wallTime(after, zone) / MINUTE) * MINUTE + MINUTE;
  // Each round moves on at least a minute; a few rounds settle a daylight saving change.
  for (let round = 0; round < 10_000; round++) {
    const match = nextWallMatch(cron, wall);
    if (match === null) return null;
    const instant = instantOf(match, zone);
    if (instant > after) return instant;
    wall = match + MINUTE;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// For people
// ---------------------------------------------------------------------------------------------

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function two(n: number): string {
  return n.toString().padStart(2, "0");
}

/** "14:05" */
export function clockText(hour: number, minute: number): string {
  return `${two(hour)}:${two(minute)}`;
}

/** "15:00 on 6 Dec" for an instant, in `zone`. */
export function dateTimeText(instant: number, zone: Zone = LOCAL_ZONE): string {
  const d = new Date(wallTime(instant, zone));
  return `${clockText(d.getUTCHours(), d.getUTCMinutes())} on ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]}`;
}

/** A field that is `*` or `*\/n` over its whole range: its step, else null. */
function everyStep(field: Field, min: number, max: number): number | null {
  if (!field.star) return null;
  const values = field.values;
  if (values[0] !== min) return null;
  const step = values.length > 1 ? (values[1] as number) - min : max - min + 1;
  for (let i = 0; i < values.length; i++) if (values[i] !== min + i * step) return null;
  if ((values.at(-1) as number) + step <= max) return null;
  return step;
}

function single(field: Field): number | null {
  return field.values.length === 1 ? (field.values[0] as number) : null;
}

/**
 * The schedule in words: "every 5 minutes", "every day at 09:00", "weekdays at 09:00". A
 * one-shot task reads "once at 15:00 on 6 Dec" from its next time. Falls back to the expression.
 */
export function describeCron(
  cron: Cron,
  recurring: boolean,
  next: number | null,
  zone: Zone = LOCAL_ZONE,
): string {
  if (!recurring)
    return next === null ? `once (${cron.source})` : `once at ${dateTimeText(next, zone)}`;
  const minuteStep = everyStep(cron.minute, 0, 59);
  const hourStep = everyStep(cron.hour, 0, 23);
  const domStep = everyStep(cron.dayOfMonth, 1, 31);
  const anyMonth = everyStep(cron.month, 1, 12) === 1;
  const anyDow = cron.dayOfWeek.star && cron.dayOfWeek.values.length === 7;
  const minute = single(cron.minute);
  const hour = single(cron.hour);
  const month = single(cron.month);
  const dom = single(cron.dayOfMonth);
  if (month !== null && dom !== null && minute !== null && hour !== null && anyDow) {
    return `every year on ${dom} ${MONTH_NAMES[month - 1]} at ${clockText(hour, minute)}`;
  }
  if (!anyMonth) return `cron ${cron.source}`;
  if (domStep === 1 && anyDow) {
    if (minuteStep !== null && hourStep === 1) {
      return minuteStep === 1 ? "every minute" : `every ${minuteStep} minutes`;
    }
    if (minute !== null && hourStep === 1) {
      return minute === 0 ? "every hour" : `every hour at :${two(minute)}`;
    }
    if (minute !== null && hourStep !== null) {
      return `every ${hourStep} hours${minute === 0 ? "" : ` at :${two(minute)}`}`;
    }
    if (minute !== null && hour !== null) return `every day at ${clockText(hour, minute)}`;
  }
  if (minute !== null && hour !== null) {
    const at = clockText(hour, minute);
    if (domStep === 1 && !cron.dayOfWeek.star) {
      const days = cron.dayOfWeek.values;
      if (days.join(",") === "1,2,3,4,5") return `weekdays at ${at}`;
      if (days.join(",") === "0,6") return `weekends at ${at}`;
      if (days.length === 1) return `every ${DAY_NAMES[days[0] as number]} at ${at}`;
    }
    if (domStep !== null && domStep > 1 && anyDow) return `every ${domStep} days at ${at}`;
    if (dom !== null && anyDow) return `monthly on day ${dom} at ${at}`;
  }
  return `cron ${cron.source}`;
}
