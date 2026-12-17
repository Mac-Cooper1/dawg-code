/** Phase 6, milestone 17: which branch a copy shows in the Workspace view. */
import type { DawgClone, DawgCloneBranch } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { NO_WORKSPACE, shownBranch } from "./dawg-workspace.ts";

function branch(name: string, commits: number, current = false): DawgCloneBranch {
  return {
    name,
    commit: "a".repeat(40),
    commits,
    current,
    bringAs: `dawg/moose/${name}`,
    why: null,
    brought: null,
  };
}

function copy(branches: DawgCloneBranch[]): DawgClone {
  return {
    name: "tally",
    folder: "/Users/me/.dawg/dawgs/d-11111111/home/tally",
    source: "/Users/me/code/tally",
    sourceBranch: "main",
    base: "a".repeat(40),
    madeAt: 0,
    problem: null,
    current: branches.find((b) => b.current)?.name ?? null,
    branches,
    uncommitted: 0,
    leftOut: [],
    leftOutMore: 0,
  };
}

describe("the branch a copy shows", () => {
  it("is the one it has out when that holds work, else the first that does", () => {
    expect(shownBranch(NO_WORKSPACE, copy([branch("main", 0, true)]))).toBe("main");
    expect(shownBranch(NO_WORKSPACE, copy([branch("fix", 1, true), branch("main", 0)]))).toBe(
      "fix",
    );
    // Work made since the copy was made shows, though the copy has main out again.
    expect(shownBranch(NO_WORKSPACE, copy([branch("fix", 2), branch("main", 0, true)]))).toBe(
      "fix",
    );
  });

  it("is the person's pick while that branch is there", () => {
    const state = { ...NO_WORKSPACE, picked: { tally: "main" } };
    expect(shownBranch(state, copy([branch("fix", 2, true), branch("main", 0)]))).toBe("main");
    expect(shownBranch(state, copy([branch("fix", 2, true)]))).toBe("fix");
  });
});
