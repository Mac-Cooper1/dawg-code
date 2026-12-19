/** Phase 6, milestone 17 (review): bringing a branch in, the parts that need no repository. */
import { describe, expect, it } from "vitest";
import { clashes, said } from "./bring.ts";

describe("what git says as the person, for the person", () => {
  it("is written out: an error can quote a name the dawg chose", () => {
    const shown = said("error: invalid path 'invoice‮txt.exe'\nfatal: index-pack failed\n");
    expect(shown).not.toContain("‮");
    expect(shown).toContain("invoice");
    expect(shown).toContain("index-pack failed");
  });
});

describe("a new branch's name beside the person's", () => {
  it("clashes in any case, and as a folder on the way or a branch inside it", () => {
    expect(clashes("refs/heads/dawg/rex/fix", "refs/heads/dawg/rex/FIX")).toBe(true);
    expect(clashes("refs/heads/dawg/rex", "refs/heads/dawg/rex/x")).toBe(true);
    expect(clashes("refs/heads/DAWG/REX/x/y", "refs/heads/dawg/rex/x")).toBe(true);
    expect(clashes("refs/heads/dawg/rex/xy", "refs/heads/dawg/rex/x")).toBe(false);
    expect(clashes("refs/heads/main", "refs/heads/dawg/rex/main")).toBe(false);
  });
});
