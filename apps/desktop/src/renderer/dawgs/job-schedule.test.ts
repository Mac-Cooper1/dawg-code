/**
 * Phase 6, milestone 15: a job's schedule as the editor reads and writes it, and its times as the
 * Jobs view and the roster say them, in local time.
 */
import { describe, expect, it } from "vitest";
import {
  atPhrase,
  capitalised,
  cronOf,
  dayAndTime,
  fiveFields,
  jobName,
  nextPhrase,
  nextShort,
  onDay,
  parseTime,
  whenText,
} from "./job-schedule.ts";

/** Wednesday 16 December 2026, 16:45, local time. */
const NOW = new Date(2026, 11, 16, 16, 45).getTime();
const at = (day: number, hour: number, minute: number, month = 11, year = 2026) =>
  new Date(year, month, day, hour, minute).getTime();

describe("a job's schedule in the editor", () => {
  it("reads a day and a time, and nothing else", () => {
    expect(dayAndTime("0 9 * * 1")).toEqual({ day: 1, hour: 9, minute: 0 });
    expect(dayAndTime("30 7 * * *")).toEqual({ day: "day", hour: 7, minute: 30 });
    expect(dayAndTime("0 16 * * 7")).toEqual({ day: 0, hour: 16, minute: 0 });
    for (const other of ["0 */2 * * *", "0 9 * * 1-5", "0 9 1 * *", "60 9 * * 1", "0 24 * * *"]) {
      expect(dayAndTime(other)).toBeNull();
    }
  });

  it("writes a day and a time as a cron, and reads the time as a person types it", () => {
    expect(cronOf({ day: 2, hour: 10, minute: 30 })).toBe("30 10 * * 2");
    expect(cronOf({ day: "day", hour: 7, minute: 5 })).toBe("5 7 * * *");
    expect(parseTime("9:00")).toEqual({ hour: 9, minute: 0 });
    expect(parseTime(" 17.30 ")).toEqual({ hour: 17, minute: 30 });
    expect(parseTime("1730")).toEqual({ hour: 17, minute: 30 });
    expect(parseTime("8")).toEqual({ hour: 8, minute: 0 });
    for (const wrong of ["25:00", "9:60", "nine", "", "9:5"]) expect(parseTime(wrong)).toBeNull();
    expect(fiveFields("  15  */3 * * 1 ")).toBe("15 */3 * * 1");
    expect(fiveFields("15 */3 * *")).toBeNull();
  });
});

describe("a job's times in words", () => {
  it("says the day only when it is not today", () => {
    expect(whenText(at(16, 9, 0), NOW)).toBe("Today, 09:00");
    expect(whenText(at(17, 7, 30), NOW)).toBe("Tomorrow, 07:30");
    expect(whenText(at(15, 16, 0), NOW)).toBe("Yesterday, 16:00");
    expect(whenText(at(21, 9, 0), NOW)).toBe("Monday 21 December, 09:00");
    expect(whenText(at(4, 9, 0, 0, 2027), NOW)).toBe("Monday 4 January 2027, 09:00");
    expect(nextShort(at(16, 18, 0), NOW)).toBe("18:00");
    expect(nextShort(at(17, 7, 30), NOW)).toBe("tomorrow at 07:30");
    expect(nextShort(at(21, 9, 0), NOW)).toBe("Monday at 09:00");
    expect(nextShort(at(30, 9, 0), NOW)).toBe("Wednesday 30 December at 09:00");
    expect(nextPhrase(at(16, 18, 0), NOW)).toBe("at 18:00");
    expect(nextPhrase(at(17, 7, 30), NOW)).toBe("tomorrow at 07:30");
    expect(nextPhrase(at(21, 9, 0), NOW)).toBe("on Monday at 09:00");
    expect(atPhrase(at(16, 8, 41), NOW)).toBe("at 08:41");
    expect(atPhrase(at(14, 8, 41), NOW)).toBe("on Monday 14 December at 08:41");
    expect(onDay(at(16, 8, 0), NOW)).toBe("today");
    expect(onDay(at(27, 9, 0, 10), NOW)).toBe("on Friday 27 November");
  });

  it("begins a line with the schedule, and writes out what hides text in a name", () => {
    expect(capitalised("every Monday at 09:00")).toBe("Every Monday at 09:00");
    expect(capitalised("")).toBe("");
    expect(jobName("Weekly\u200b check\nnow")).toBe("Weekly\\u{200b} check\\u{a}now");
  });
});
