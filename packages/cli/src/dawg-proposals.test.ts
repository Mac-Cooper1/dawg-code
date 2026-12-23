/**
 * Phase 6, milestone 9: a dawg's proposal at a terminal. Shown whole and written out, never
 * answered "always", and never yes when dawg-code would refuse it as it stands.
 */
import {
  type DawgProposal,
  ErrorCodes,
  type PermissionRequest,
  type PermissionResponse,
  RpcError,
} from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import {
  isProposal,
  proposalAfter,
  proposalAnswer,
  proposalLines,
  proposalQuestion,
  refreshedProposal,
  respondToCard,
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

describe("a card asked again after a refusal (second review)", () => {
  const change = request({
    toolName: "DawgEdit",
    dawgEdit: {
      by: { dawgId: "d-7k2m9x4q", name: "Rex" },
      changes: { instructions: { now: "You find papers.", suggested: "You lead." } },
      writtenOut: [],
      problems: {},
    },
  });
  const stale = () =>
    new RpcError(ErrorCodes.InvalidParams, "The instructions changed since this was suggested.", {
      field: "instructions",
      now: "You find papers.\nNever email anyone.",
    });

  it("asks again after a yes refused at a field, showing its text now", async () => {
    const shown: PermissionRequest[] = [];
    const said: string[] = [];
    const sent: PermissionResponse[] = [];
    await respondToCard(
      change,
      async (card) => {
        shown.push(card);
        return proposalAnswer("y", card) as PermissionResponse;
      },
      async (response) => {
        sent.push(response);
        if (sent.length === 1) throw stale();
      },
      (line) => said.push(line),
    );
    expect(sent).toHaveLength(2);
    expect(said).toEqual(["The instructions changed since this was suggested."]);
    expect(shown[1]?.dawgEdit?.changes.instructions?.now).toBe(
      "You find papers.\nNever email anyone.",
    );
  });

  it("stops once the input has ended, however often the engine refuses", async () => {
    // As the chat answers when its input has ended: a yes was typed, and then nothing more.
    const typed = ["y"];
    let sent = 0;
    const answered = respondToCard(
      change,
      async (card) => {
        const line = typed.shift();
        return line === undefined
          ? { behavior: "deny", message: "No answer: the input ended." }
          : (proposalAnswer(line, card) as PermissionResponse);
      },
      async () => {
        sent += 1;
        // Without the fix, this goes round for ever: stop it here so the test fails instead.
        if (sent > 5) throw new Error("It went round and round.");
        throw stale();
      },
      () => {},
    );
    await expect(answered).rejects.toThrow("changed since");
    expect(sent).toBe(2);
  });

  it("never asks again after a refusal with nothing to mend", async () => {
    const made = request({ dawg: proposal });
    let sent = 0;
    const answered = respondToCard(
      made,
      async () => ({ behavior: "allow", scope: "once" }),
      async () => {
        sent += 1;
        if (sent > 5) throw new Error("It went round and round.");
        throw new RpcError(ErrorCodes.InvalidParams, "There are 24 dawgs.");
      },
      () => {},
    );
    await expect(answered).rejects.toThrow("There are 24 dawgs.");
    expect(sent).toBe(1);
  });
});

describe("a job a dawg asks for (milestone 15)", () => {
  const job = request({
    toolName: "CronCreate",
    dawgJob: {
      by: { dawgId: "d-7k2m9x4q", name: "Rex" },
      name: "Weekly check",
      cron: "0 9 * * 1",
      schedule: "every Monday at 09:00",
      recurring: true,
      firstAt: 1_700_000_000_000,
      prompt: "Check the dependencies.\nSay which ones matter \\u{202e}.",
      mode: "default",
      writtenOut: ["prompt"],
      replaces: null,
      problems: {},
    },
  });

  it("is shown whole, the prompt line by line, and answered yes or no, never always", () => {
    expect(isProposal(job)).toBe(true);
    const lines = proposalLines(job) ?? [];
    expect(lines[0]).toBe(
      "Rex asks to make a job. Nothing is made unless you say yes, and every run follows this prompt.",
    );
    expect(lines).toContain("Name: Weekly check");
    expect(lines).toContain("Schedule: every Monday at 09:00 (0 9 * * 1)");
    // Review: the mode its runs work in.
    expect(lines).toContain("Mode: default");
    expect(lines).toContain("Check the dependencies.");
    expect(lines.some((line) => line.startsWith("Characters that hide"))).toBe(true);
    expect(proposalQuestion(job)).toContain("Make the job Weekly check?");
    expect(proposalAnswer("y", job)).toEqual({ behavior: "allow", scope: "once" });
    expect(proposalAnswer("n not weekly", job)).toEqual({
      behavior: "deny",
      message: "not weekly",
    });
    expect(proposalAnswer("always", job)).toBeNull();
  });

  it("says when a change makes its mode stricter (review)", () => {
    const ask = job.dawgJob as NonNullable<PermissionRequest["dawgJob"]>;
    const change = request({
      ...job,
      dawgJob: {
        ...ask,
        replaces: {
          jobId: "0a1b2c3d",
          name: "Weekly check",
          schedule: ask.schedule,
          prompt: "x",
          mode: "acceptEdits",
        },
      },
    });
    const lines = proposalLines(change) ?? [];
    expect(lines[0]).toBe(
      "Rex asks to change the job Weekly check. Nothing changes unless you say yes.",
    );
    expect(lines).toContain("Mode: default (now acceptEdits: this makes it stricter)");
  });

  it("says why none can be made while the jobs file cannot be read (review)", () => {
    const ask = job.dawgJob as NonNullable<PermissionRequest["dawgJob"]>;
    const unread = request({ ...job, dawgJob: { ...ask, problems: { jobs: "It is not used." } } });
    expect(proposalLines(unread)).toContain("  Jobs file: It is not used.");
    expect(proposalAnswer("y", unread)).toBeNull();
  });

  it.each([
    [
      "a folder",
      { kind: "folder", path: "/Users/me/notes", own: false } as const,
      "when something changes in ~/notes",
      ["Folder: /Users/me/notes"],
      "while Dawg Code is closed is not seen",
    ],
    [
      "a command",
      { kind: "command", command: "tail -F a.log |\n  grep FAIL" } as const,
      "when a line comes from a command",
      ["Command:", "tail -F a.log |", "  grep FAIL"],
      "Your yes keeps this command running, in Rex's sandbox",
    ],
    [
      "a pull request",
      { kind: "pull-request", host: "github.com", owner: "me", name: "tally", number: 12 } as const,
      "when the checks change on me/tally #12",
      ["Repository: github.com/me/tally", "Pull request: 12"],
      "at no other repository or pull request",
    ],
  ])(
    "that starts on %s is shown with it written out (milestone 18)",
    (_w, trigger, schedule, shown, why) => {
      const ask = job.dawgJob as NonNullable<PermissionRequest["dawgJob"]>;
      const dawgJob = { ...ask, cron: "", firstAt: 0, schedule, trigger };
      const lines = proposalLines(request({ ...job, dawgJob })) ?? [];
      expect(lines).toContain(`Runs: ${schedule}`);
      for (const line of shown) expect(lines).toContain(line);
      expect(lines.some((line) => line.includes(why))).toBe(true);
      expect(lines.some((line) => line.startsWith("Schedule:"))).toBe(false);
      // No room for another: only no is taken.
      const full = request({
        ...job,
        dawgJob: { ...dawgJob, problems: { trigger: "Rex has 5." } },
      });
      expect(proposalLines(full)).toContain("  What starts it: Rex has 5.");
      expect(proposalAnswer("y", full)).toBeNull();
    },
  );

  it("cannot be made as it stands with a name Dawg Code refuses", () => {
    const blocked = request({
      ...job,
      dawgJob: {
        ...(job.dawgJob as NonNullable<PermissionRequest["dawgJob"]>),
        problems: { name: "Give the job a name." },
      },
    });
    expect(proposalLines(blocked)).toContain("Before it can be made:");
    expect(proposalAnswer("y", blocked)).toBeNull();
  });
});
