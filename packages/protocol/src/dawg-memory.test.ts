/**
 * Phase 6, milestone 5: what can name a note of a dawg's memory, and a page of the Memory view.
 */
import { describe, expect, it } from "vitest";
import {
  DAWG_MEMORY_LIMITS,
  DawgMemoryChangeIdSchema,
  DawgMemoryPageSchema,
  isDawgNoteName,
} from "./dawg-memory.ts";

describe("a note's name", () => {
  it("is one name in the folder that shows what it is", () => {
    for (const name of ["MEMORY.md", "release-notes.md", "Tally", "café notes.md", "🐶.md"]) {
      expect(isDawgNoteName(name), name).toBe(true);
    }
    for (const name of [
      "",
      ".hidden",
      "..",
      "log/2026-12-15.md",
      "a\\b.md",
      " padded.md",
      "zero\u200bwidth.md",
      "right\u202eleft.md",
      "line\nbreak.md",
      "x".repeat(DAWG_MEMORY_LIMITS.nameCharacters + 1),
    ]) {
      expect(isDawgNoteName(name), JSON.stringify(name)).toBe(false);
    }
  });

  it("keeps a page to a note or a day of the log", () => {
    expect(DawgMemoryPageSchema.safeParse({ kind: "day", day: "2026-12-15" }).success).toBe(true);
    for (const page of [
      { kind: "day", day: "../dawg" },
      { kind: "note", name: "../dawg.json" },
      { kind: "file", name: "MEMORY.md" },
    ]) {
      expect(DawgMemoryPageSchema.safeParse(page).success, JSON.stringify(page)).toBe(false);
    }
    expect(DawgMemoryChangeIdSchema.safeParse("c-0a1b2c3d4e5f").success).toBe(true);
    expect(DawgMemoryChangeIdSchema.safeParse("c-../../x").success).toBe(false);
  });
});
