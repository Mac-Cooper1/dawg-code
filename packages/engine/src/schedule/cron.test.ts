import { describe, expect, it } from "vitest";
import {
  CronError,
  describeCron,
  instantOf,
  namedZone,
  nextFire,
  parseCron,
  wallTime,
  type Zone,
} from "./cron.ts";

const UTC: Zone = { offsetMinutes: () => 0 };
const NEW_YORK = namedZone("America/New_York");

const at = (iso: string) => Date.parse(iso);
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

/** The next `n` fire times after `from`. */
function fires(expr: string, from: string, n: number, zone: Zone = UTC): (string | null)[] {
  const cron = parseCron(expr);
  const out: (string | null)[] = [];
  let t = at(from);
  for (let i = 0; i < n; i++) {
    const next = nextFire(cron, t, zone);
    out.push(iso(next));
    if (next === null) break;
    t = next;
  }
  return out;
}

describe("parsing", () => {
  it("reads wildcards, values, ranges, steps and lists", () => {
    expect(parseCron("*/15 * * * *").minute.values).toEqual([0, 15, 30, 45]);
    expect(parseCron("0 9 * * 1-5").dayOfWeek.values).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("1,15,30 * * * *").minute.values).toEqual([1, 15, 30]);
    expect(parseCron("0 0-12/4 * * *").hour.values).toEqual([0, 4, 8, 12]);
    expect(parseCron("5/20 * * * *").minute.values).toEqual([5, 25, 45]);
    expect(parseCron("  0   9  *  * *  ").source).toBe("0 9 * * *");
  });

  it("takes 0 and 7 for Sunday", () => {
    expect(parseCron("0 0 * * 7").dayOfWeek.values).toEqual([0]);
    expect(parseCron("0 0 * * 5-7").dayOfWeek.values).toEqual([0, 5, 6]);
    expect(parseCron("0 0 * * *").dayOfWeek.values).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("refuses what is not a five-field numeric expression, saying why", () => {
    const bad: [string, RegExp][] = [
      ["* * * *", /five fields/],
      ["* * * * * *", /five fields/],
      ["", /five fields/],
      ["0 9 * * MON", /not supported.*names/],
      ["0 9 * JAN *", /not supported/],
      ["0 9 L * *", /not supported/],
      ["0 9 ? * *", /not supported/],
      ["60 * * * *", /out of range/],
      ["0 24 * * *", /out of range/],
      ["0 0 0 * *", /out of range/],
      ["0 0 * 13 *", /out of range/],
      ["0 0 * * 8", /out of range/],
      ["5-1 * * * *", /backwards/],
      ["*/0 * * * *", /at least 1/],
      [",5 * * * *", /empty list item/],
      ["1-2-3 * * * *", /not a minute value/],
      ["-1 * * * *", /not a minute value/],
      [`${"1,".repeat(150)}1 * * * *`, /too long/],
    ];
    for (const [expr, message] of bad) {
      expect(() => parseCron(expr), expr).toThrow(CronError);
      expect(() => parseCron(expr), expr).toThrow(message);
    }
  });
});

describe("next fire times", () => {
  it("steps through simple schedules, always strictly later", () => {
    expect(fires("*/5 * * * *", "2026-12-06T10:02:30Z", 3)).toEqual([
      "2026-12-06T10:05:00.000Z",
      "2026-12-06T10:10:00.000Z",
      "2026-12-06T10:15:00.000Z",
    ]);
    // Exactly on a fire time: the next one, not the same.
    expect(fires("0 9 * * *", "2026-12-06T09:00:00Z", 2)).toEqual([
      "2026-12-07T09:00:00.000Z",
      "2026-12-08T09:00:00.000Z",
    ]);
    expect(fires("30 14 15 3 *", "2026-12-06T00:00:00Z", 1)).toEqual(["2027-03-15T14:30:00.000Z"]);
    expect(fires("0 9 * * 1-5", "2026-12-04T10:00:00Z", 2)).toEqual([
      // Friday the 4th after 9: Monday the 7th, then Tuesday.
      "2026-12-07T09:00:00.000Z",
      "2026-12-08T09:00:00.000Z",
    ]);
  });

  it("matches either day field when both are restricted (vixie cron)", () => {
    // The 13th, or any Friday. 7 Dec 2026 is a Monday; Friday is the 11th; the 13th a Sunday.
    expect(fires("0 0 13 * 5", "2026-12-07T12:00:00Z", 3)).toEqual([
      "2026-12-11T00:00:00.000Z",
      "2026-12-13T00:00:00.000Z",
      "2026-12-18T00:00:00.000Z",
    ]);
  });

  it("needs both day fields when one is written with a star (*, */2)", () => {
    // Odd days that are Mondays: 7 Dec 2026, then 21 Dec (14 Dec is even).
    expect(fires("0 0 */2 * 1", "2026-12-01T12:00:00Z", 2)).toEqual([
      "2026-12-07T00:00:00.000Z",
      "2026-12-21T00:00:00.000Z",
    ]);
    // Day of week alone restricted: only Sundays.
    expect(fires("0 0 * * 0", "2026-12-07T00:00:00Z", 1)).toEqual(["2026-12-13T00:00:00.000Z"]);
  });

  it("finds 29 February, and gives up on a date that never comes", () => {
    expect(fires("0 12 29 2 *", "2026-12-06T00:00:00Z", 1)).toEqual(["2028-02-29T12:00:00.000Z"]);
    expect(fires("0 0 31 2 *", "2026-12-06T00:00:00Z", 1)).toEqual([null]);
    expect(fires("0 0 31 4,6,9,11 *", "2026-12-06T00:00:00Z", 1)).toEqual([null]);
  });

  it("reads the expression in the zone given", () => {
    // 9am in New York in December is 14:00 UTC.
    expect(fires("0 9 * * *", "2026-12-06T15:00:00Z", 1, NEW_YORK)).toEqual([
      "2026-12-07T14:00:00.000Z",
    ]);
  });
});

describe("daylight saving changes", () => {
  it("fires a skipped wall time once, at the moment the clocks jump", () => {
    // 8 Mar 2026: New York jumps from 02:00 EST (07:00 UTC) to 03:00 EDT.
    expect(fires("30 2 * * *", "2026-03-07T17:00:00Z", 2, NEW_YORK)).toEqual([
      "2026-03-08T07:00:00.000Z",
      "2026-03-09T06:30:00.000Z",
    ]);
    // Every half hour across the gap: 02:00, 02:30 and 03:00 are one run, never two.
    expect(fires("*/30 * * * *", "2026-03-08T06:40:00Z", 3, NEW_YORK)).toEqual([
      "2026-03-08T07:00:00.000Z",
      "2026-03-08T07:30:00.000Z",
      "2026-03-08T08:00:00.000Z",
    ]);
  });

  it("fires a repeated wall time the first time only", () => {
    // 1 Nov 2026: New York goes back from 02:00 EDT (06:00 UTC) to 01:00 EST.
    expect(fires("30 1 * * *", "2026-10-31T16:00:00Z", 2, NEW_YORK)).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-02T06:30:00.000Z",
    ]);
    // Hourly: 01:00 happens twice but runs once, and 02:00 EST follows.
    expect(fires("0 * * * *", "2026-11-01T04:30:00Z", 2, NEW_YORK)).toEqual([
      "2026-11-01T05:00:00.000Z",
      "2026-11-01T07:00:00.000Z",
    ]);
  });

  it("turns wall times into instants both ways", () => {
    const wall = Date.UTC(2026, 11, 6, 9, 0);
    const instant = instantOf(wall, NEW_YORK);
    expect(iso(instant)).toBe("2026-12-06T14:00:00.000Z");
    expect(wallTime(instant, NEW_YORK)).toBe(wall);
    // In the gap: the jump.
    expect(iso(instantOf(Date.UTC(2026, 2, 8, 2, 15), NEW_YORK))).toBe("2026-03-08T07:00:00.000Z");
  });
});

describe("in words", () => {
  const words = (expr: string, recurring = true, next: number | null = null) =>
    describeCron(parseCron(expr), recurring, next, UTC);

  it("names common schedules and falls back to the expression", () => {
    expect(words("* * * * *")).toBe("every minute");
    expect(words("*/5 * * * *")).toBe("every 5 minutes");
    expect(words("0 * * * *")).toBe("every hour");
    expect(words("7 * * * *")).toBe("every hour at :07");
    expect(words("0 */2 * * *")).toBe("every 2 hours");
    expect(words("0 9 * * *")).toBe("every day at 09:00");
    expect(words("0 9 * * 1-5")).toBe("weekdays at 09:00");
    expect(words("0 10 * * 6,0")).toBe("weekends at 10:00");
    expect(words("15 8 * * 1")).toBe("every Monday at 08:15");
    expect(words("0 8 */3 * *")).toBe("every 3 days at 08:00");
    expect(words("0 8 1 * *")).toBe("monthly on day 1 at 08:00");
    expect(words("30 14 15 3 *")).toBe("every year on 15 Mar at 14:30");
    expect(words("7,37 * * * *")).toBe("cron 7,37 * * * *");
    expect(words("30 14 15 3 *", false, at("2027-03-15T14:30:00Z"))).toBe(
      "once at 14:30 on 15 Mar",
    );
  });
});
