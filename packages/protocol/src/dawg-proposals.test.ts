/**
 * Phase 6, milestone 9: a proposed dawg's text as every card shows it, and the answers' shapes.
 */
import { describe, expect, it } from "vitest";
import {
  DawgEditAnswerSchema,
  DawgProposalAnswerSchema,
  DawgProposalSchema,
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
  });
});
