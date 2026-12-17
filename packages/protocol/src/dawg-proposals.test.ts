/**
 * Phase 6, milestone 9: a proposed dawg's text as every card shows it, and the answers' shapes.
 */
import { describe, expect, it } from "vitest";
import {
  DawgEditAnswerSchema,
  DawgProposalAnswerSchema,
  DawgProposalSchema,
  hiddenDawgCharacter,
  visibleDawgText,
} from "./dawg-proposals.ts";

/** The direction marks and zero-width characters of visible-text.test.ts. */
const HIDDEN = [0x200e, 0x202e, 0x2066, 0x61c, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff];

describe("visibleDawgText", () => {
  it("writes out each direction mark and zero-width character", () => {
    for (const cp of HIDDEN) {
      const hidden = String.fromCodePoint(cp);
      expect(visibleDawgText(`Pep${hidden}per`)).toBe(`Pep\\u{${cp.toString(16)}}per`);
    }
    // An override that would show "Pepper" backwards is shown as what it is.
    expect(visibleDawgText("‮repp‬Pe")).toBe("\\u{202e}repp\\u{202c}Pe");
  });

  it("keeps an emoji whole, though its parts would be written out alone", () => {
    const coder = "\u{1f9d1}‍\u{1f4bb}";
    expect(visibleDawgText(`Pepper ${coder}`)).toBe(`Pepper ${coder}`);
    expect(visibleDawgText(`a‍ b ${coder}`)).toBe(`a\\u{200d} b ${coder}`);
    expect(visibleDawgText("❤️ heart")).toBe("❤️ heart");
  });

  it("keeps tabs and line breaks in instructions, and writes them out in a line", () => {
    expect(visibleDawgText("one\n\ttwo")).toBe("one\n\ttwo");
    expect(visibleDawgText("one\n\ttwo", { oneLine: true })).toBe("one\\u{a}\\u{9}two");
  });

  it("writes out what looks blank: the Braille blank anywhere, and odd spaces in a line", () => {
    expect(visibleDawgText("Moose\u2800")).toBe("Moose\\u{2800}");
    expect(visibleDawgText("Moose\u2800", { oneLine: true })).toBe("Moose\\u{2800}");
    expect(visibleDawgText("Moo\u00a0se\u3000", { oneLine: true })).toBe("Moo\\u{a0}se\\u{3000}");
    // A plain space stays, and so do odd ones in instructions, which are text.
    expect(visibleDawgText("Mo ose", { oneLine: true })).toBe("Mo ose");
    expect(visibleDawgText("Moo\u00a0se")).toBe("Moo\u00a0se");
    expect(hiddenDawgCharacter("Moose\u2800")).toEqual({ character: "\u2800", index: 5 });
    expect(hiddenDawgCharacter("Mo\u00a0ose", { oneLine: true })).toEqual({
      character: "\u00a0",
      index: 2,
    });
    expect(hiddenDawgCharacter("Mo ose", { oneLine: true })).toBeNull();
  });

  it("is the same when written out twice", () => {
    const once = visibleDawgText("a​b‮c");
    expect(visibleDawgText(once)).toBe(once);
  });
});

describe("the answers", () => {
  const proposal = {
    by: null,
    name: "Pepper",
    handle: "pepper",
    role: "Tester",
    description: "Tries things.",
    instructions: "",
    tools: "all" as const,
    skills: "all" as const,
    picture: { kind: "drawing" as const, drawing: "terrier", color: "green" as const },
    grants: [],
    writtenOut: [],
    problems: {},
  };

  it("takes the fields a card sends back, and nothing more", () => {
    expect(DawgProposalSchema.safeParse(proposal).success).toBe(true);
    const { by: _by, writtenOut: _w, problems: _p, ...answer } = proposal;
    expect(DawgProposalAnswerSchema.safeParse(answer).success).toBe(true);
    expect(DawgProposalAnswerSchema.safeParse({ ...answer, mode: "auto" }).success).toBe(false);
    expect(DawgProposalAnswerSchema.safeParse({ ...answer, mcp: ["linear"] }).success).toBe(false);
    expect(DawgEditAnswerSchema.safeParse({ role: "Lead" }).success).toBe(true);
    expect(DawgEditAnswerSchema.safeParse({ tools: "all" }).success).toBe(false);
    expect(DawgEditAnswerSchema.safeParse({ role: "Lead", seen: { role: "Lead" } }).success).toBe(
      true,
    );
    expect(DawgEditAnswerSchema.safeParse({ seen: { mode: "auto" } }).success).toBe(false);
  });
});
