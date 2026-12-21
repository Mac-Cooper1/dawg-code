import { describe, expect, it } from "vitest";
import { earlierToday } from "./earlier-today.ts";

const at = (hour: number, minute: number) => new Date(2026, 11, 20, hour, minute).getTime();
const MINUTE = 60_000;

describe("earlier today", () => {
  it("is just before now once the day is long enough", () => {
    expect(earlierToday(at(15, 0), 100 * MINUTE)).toBe(at(13, 20));
  });

  it("stays today, and in order, just after midnight", () => {
    const now = at(0, 5);
    const times = [480, 160, 100, 30, 9, 2].map((minutes) => earlierToday(now, minutes * MINUTE));
    expect(times.every((time) => time >= at(0, 0) && time <= now)).toBe(true);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
    expect(new Set(times).size).toBe(times.length);
  });
});
