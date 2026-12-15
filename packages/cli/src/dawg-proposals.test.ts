/**
 * Phase 6, milestone 9: a dawg's proposal at a terminal. Shown whole and written out, never
 * answered "always", and never yes when dawg-code would refuse it as it stands.
 */
import type { DawgProposal, PermissionRequest } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import {
  isProposal,
  proposalAfter,
  proposalAnswer,
  proposalLines,
  proposalQuestion,
  refreshedProposal,
} from "./dawg-proposals.ts";

const proposal: DawgProposal = {
  by: { dawgId: "d-7k2m9x4q", name: "Rex" },
  name: "Pepper",
  handle: "pepper",
  role: "Tester",
  description: "Tries each build.",
  instructions: "You try things.‮",
  tools: ["Read", "Bash"],
  skills: "all",
  picture: { kind: "drawing", drawing: "terrier", color: "green" },
  grants: [{ kind: "folder", path: "/Users/me/code/tally", write: true, why: "To fix it" }],
  writtenOut: [],
  problems: {},
};
const request = (fields: Partial<PermissionRequest>): PermissionRequest => ({
  requestId: "r1",
  toolCallId: "c1",
  toolName: "DawgCreate",
  input: {},
  title: "Rex suggests a new dawg",
  reason: "",
  suggestions: [],
  onceOnly: true,
  ...fields,
});

describe("a proposal at a terminal", () => {
  it("is told by what it carries, never by the tool's name", () => {
    expect(isProposal(request({ dawg: proposal }))).toBe(true);
    expect(isProposal(request({}))).toBe(false);
    expect(proposalLines(request({}))).toBeNull();
  });

  it("shows every field, what it asks for, and nothing hidden", () => {
    const lines = proposalLines(request({ dawg: proposal })) ?? [];
    expect(lines.slice(0, 10)).toEqual([
      "Rex suggests a new dawg. Nothing is made unless you say yes.",
      "",
      "Name: Pepper",
      "Handle: @pepper",
      "Role: Tester",
      "What it does: Tries each build.",
      "Tools: Read, Bash",
      "Skills: all",
      "Picture: the terrier, green",
      "What it asks for (nothing is given unless you give it):",
    ]);
    expect(lines).toContain(
      "  Read and change files in the folder /Users/me/code/tally. To fix it",
    );
    expect(lines).toContain("You try things.\\u{202e}");
    expect(lines.join("\n")).not.toContain("‮");
  });

  it("is yes or not now, never always, and only not now when it cannot be made", () => {
    const asked = request({ dawg: proposal });
    expect(proposalQuestion(asked)).toBe(
      "Make Pepper? y = yes, n = not now (n <reason> to say why): ",
    );
    expect(proposalAnswer("y", asked)).toEqual({ behavior: "allow", scope: "once" });
    expect(proposalAnswer("a", asked)).toBeNull();
    expect(proposalAnswer("always", asked)).toBeNull();
    expect(proposalAnswer("n Ask Moose", asked)).toEqual({
      behavior: "deny",
      message: "Ask Moose",
    });
    expect(proposalAfter(asked, { behavior: "allow", scope: "once" })).toEqual([
      "Nothing it asked for was given from here. You can give it in the app, on the dawg's About page.",
    ]);

    const blocked = request({
      dawg: { ...proposal, problems: { handle: "@pepper is taken. Choose another handle." } },
    });
    expect(proposalLines(blocked)?.slice(-2)).toEqual([
      "Before it can be made:",
      "  Handle: @pepper is taken. Choose another handle.",
    ]);
    expect(proposalQuestion(blocked)).toMatch(/^It cannot be made as it stands/);
    expect(proposalAnswer("y", blocked)).toBeNull();
    expect(proposalAnswer("n", blocked)).toEqual({ behavior: "deny" });
  });

  it("shows a change with the text now and the text suggested", () => {
    const change = request({
      toolName: "DawgEdit",
      dawgEdit: {
        by: { dawgId: "d-7k2m9x4q", name: "Rex" },
        changes: {
          role: { now: "Researcher", suggested: "Lead" },
          instructions: { now: "You find papers.", suggested: "You lead." },
        },
        writtenOut: [],
        problems: {},
      },
    });
    expect(proposalLines(change)).toEqual([
      "Rex suggests a change to itself. Nothing changes unless you say yes.",
      "",
      "Role:",
      "  Now: Researcher",
      "  Suggested: Lead",
      "",
      "Instructions now:",
      "",
      "You find papers.",
      "",
      "Instructions suggested:",
      "",
      "You lead.",
      "",
    ]);
    expect(proposalQuestion(change)).toBe(
      "Change Rex? y = yes, n = not now (n <reason> to say why): ",
    );
    expect(proposalAfter(change, { behavior: "allow", scope: "once" })).toEqual([]);
    // Review: a yes says what text it was seen beside, and a refusal for a newer one shows that.
    expect(proposalAnswer("y", change)).toEqual({
      behavior: "allow",
      scope: "once",
      updatedInput: {
        role: "Lead",
        instructions: "You lead.",
        seen: { role: "Researcher", instructions: "You find papers." },
      },
    });
    const refreshed = refreshedProposal(change, {
      field: "instructions",
      now: "You find papers.\nNever email anyone.",
    });
    expect(refreshed?.dawgEdit?.changes.instructions?.now).toBe(
      "You find papers.\nNever email anyone.",
    );
    expect(proposalAnswer("y", refreshed as typeof change)).toMatchObject({
      updatedInput: { seen: { instructions: "You find papers.\nNever email anyone." } },
    });
    expect(refreshedProposal(change, { field: "mode", now: "auto" })).toBeNull();
  });

  it("says beside a grant that it cannot be given, and still lets the rest be made", () => {
    const asked = request({
      dawg: { ...proposal, problems: { "grants.0": "This path leads to /Users/me/Documents." } },
    });
    expect(proposalLines(asked)?.join("\n")).toContain(
      "    Cannot be given: This path leads to /Users/me/Documents.",
    );
    expect(proposalAnswer("y", asked)).toEqual({ behavior: "allow", scope: "once" });
  });
});
