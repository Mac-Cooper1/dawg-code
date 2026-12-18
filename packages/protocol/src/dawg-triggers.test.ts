/** Phase 6, milestone 18: what a trigger may name, its words, and how an older client reads one. */
import { describe, expect, it } from "vitest";
import { DawgRunCauseSchema } from "./dawg-handoffs.ts";
import { DawgJobAskSchema } from "./dawg-job-ask.ts";
import { DawgJobSchema } from "./dawg-jobs.ts";
import { DAWG_TRIGGER_LIMITS, DawgTriggerSchema, dawgTriggerWords } from "./dawg-triggers.ts";

const pull = {
  kind: "pull-request",
  host: "github.com",
  owner: "me",
  name: "tally",
  number: 12,
} as const;

describe("a trigger", () => {
  it("is a folder, a command or a pull request", () => {
    for (const event of [
      { kind: "folder", path: "/Users/me/notes", own: false },
      { kind: "command", command: "tail -F build.log" },
      pull,
      { ...pull, host: "gitlab.com", owner: "group/sub" },
    ]) {
      expect(DawgTriggerSchema.parse(event)).toEqual(event);
    }
    expect(DawgTriggerSchema.safeParse({ kind: "webhook", port: 80 }).success).toBe(false);
  });

  it.each([
    ["a name a program could take for an option", { ...pull, name: "--web" }],
    ["an owner that is one", { ...pull, owner: "-R" }],
    ["a part of an owner that is one", { ...pull, owner: "me/-x" }],
    ["a path up", { ...pull, owner: ".." }],
    ["a name that is a path", { ...pull, name: "tally/../x" }],
    ["a host with a path", { ...pull, host: "github.com/me" }],
    ["a host with a port", { ...pull, host: "github.com:443" }],
    ["a host in capitals", { ...pull, host: "GitHub.com" }],
    ["a number that is none", { ...pull, number: 0 }],
    ["an empty command", { kind: "command", command: "" }],
    [
      "a command that is too long",
      { kind: "command", command: "x".repeat(DAWG_TRIGGER_LIMITS.commandCharacters + 1) },
    ],
  ])("is refused with %s", (_why, event) => {
    expect(DawgTriggerSchema.safeParse(event).success).toBe(false);
  });

  it("is said in words, where a schedule stands", () => {
    const folder = { kind: "folder", path: "/Users/me/notes", own: false } as const;
    expect(dawgTriggerWords(folder, "~/notes")).toBe("when something changes in ~/notes");
    expect(dawgTriggerWords(folder)).toBe("when something changes in /Users/me/notes");
    expect(dawgTriggerWords({ kind: "command", command: "x" })).toBe(
      "when a line comes from a command",
    );
    expect(dawgTriggerWords(pull)).toBe("when the checks change on me/tally #12");
    expect(dawgTriggerWords({ ...pull, host: "gitlab.com" })).toBe(
      "when the checks change on gitlab.com/me/tally #12",
    );
  });
});

describe("the protocol's additions", () => {
  it("are optional fields: a job by time has none", () => {
    expect(DawgJobAskSchema.shape.trigger.safeParse(undefined).success).toBe(true);
    expect(DawgJobSchema.shape.trigger.safeParse(undefined).success).toBe(true);
    // Named since milestone 6, so sending it now is no new value.
    expect(DawgRunCauseSchema.options).toContain("trigger");
  });
});
