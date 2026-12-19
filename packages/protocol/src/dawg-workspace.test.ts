import { describe, expect, it } from "vitest";
import { BRANCH_NAME_PATTERN, CloneNameSchema } from "./dawg-workspace.ts";

describe("the names a copy's branch may have to be brought", () => {
  it("are git's own, in plain characters", () => {
    for (const name of [
      "main",
      "csv-date-order",
      "fix/dates",
      "v1.2",
      "a_b",
      "x/y/z",
      "release-0.9",
    ]) {
      expect(name).toMatch(BRANCH_NAME_PATTERN);
    }
  });

  it("never read as an option, a path out, a revision or a lock", () => {
    for (const name of [
      "-x",
      "--upload-pack=touch",
      ".hidden",
      "/abs",
      "a/../b",
      "a..b",
      "a//b",
      "a/",
      "a.",
      "a.lock",
      "a.lock/b",
      "a/.b",
      "a./b",
      "a@{1}",
      "a b",
      "a:b",
      "a~1",
      "a^",
      "a*",
      "a?",
      "a[b",
      "a\\b",
      "a\u0000b",
      "a\nb",
      "café",
      "a‮b",
      "",
      "x".repeat(201),
    ]) {
      expect(name).not.toMatch(BRANCH_NAME_PATTERN);
    }
  });
});

describe("a copy's folder name", () => {
  it("is one plain name in the home", () => {
    expect(CloneNameSchema.safeParse("tally").success).toBe(true);
    expect(CloneNameSchema.safeParse("tally-2").success).toBe(true);
    for (const name of ["..", ".git", "a/b", "-x", "", "x".repeat(65)]) {
      expect(CloneNameSchema.safeParse(name).success).toBe(false);
    }
  });
});
