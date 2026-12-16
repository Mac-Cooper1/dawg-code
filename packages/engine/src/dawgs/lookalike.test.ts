/**
 * Phase 6, milestone 9 (review): names a person would take for a teammate's. The table is kept by
 * hand (./lookalike.ts); these are the letters the second review found missing, and a few more.
 */
import { describe, expect, it } from "vitest";
import { foldedName, lookalikeOf } from "./lookalike.ts";

describe("a name like a teammate's", () => {
  it("is found through Armenian, small capitals, Cherokee and IPA letters", () => {
    const names = ["Moose", "Juniper"];
    for (const like of [
      "Moօse", // Armenian small oh
      "MOՕSE", // Armenian capital oh
      "Moᴏse", // small capital O
      "ᴍoose", // small capital M
      "Ꮇoose", // Cherokee LU, like M
      "ꮇoose", // its small letter
      "Mooʂe", // s with hook
      "Μoose", // Greek capital Mu
      "Мoose", // Cyrillic capital Em
      "Moose⠀", // a blank after it
    ]) {
      expect(lookalikeOf(like, names), like).toBe("Moose");
    }
    expect(lookalikeOf("Ꭻuniper", names)).toBe("Juniper");
  });

  it("is not every name with the same letters in another order or case", () => {
    expect(lookalikeOf("Mouse", ["Moose"])).toBeNull();
    expect(lookalikeOf("Loose", ["Moose"])).toBeNull();
    expect(foldedName("MOOSE")).toBe(foldedName("moose"));
  });
});
