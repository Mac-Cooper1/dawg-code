/**
 * Phase 6 (milestone 15's review): the cards only the person answers, which no program, callback,
 * hook, editor or piped line answers in their place.
 */
import { describe, expect, it } from "vitest";
import { onlyThePersonCard, PermissionModeSchema, type PermissionRequest } from "./common.ts";
import { DawgJobModeSchema } from "./dawg-job-ask.ts";

const plain: PermissionRequest = {
  requestId: "p1",
  toolCallId: "c1",
  toolName: "Write",
  input: {},
  title: "Write a file",
  reason: "No rule allows it",
  suggestions: [],
};
const by = { dawgId: "d-7k2m9x4q", name: "Rex" };
const label = { id: "d-7k2m9x4q", name: "Rex" };

describe("onlyThePersonCard", () => {
  it("is true for a dawg proposed or changed, a first handoff, and a job", () => {
    const cards: Partial<PermissionRequest>[] = [
      { dawg: { by } as never },
      { dawgEdit: { by, changes: {}, writtenOut: [], problems: {} } },
      { dawgGrant: { from: label, to: { ...label, id: "d-00000000" }, message: "x" } },
      {
        dawgJob: {
          by,
          name: "Morning",
          cron: "0 9 * * *",
          schedule: "every day at 09:00",
          recurring: true,
          firstAt: 0,
          prompt: "Check it.",
          mode: "default",
          writtenOut: [],
          replaces: null,
          problems: {},
        },
      },
    ];
    for (const card of cards) expect(onlyThePersonCard({ ...plain, ...card })).toBe(true);
  });

  it("is false for any other ask, a teammate's own included", () => {
    expect(onlyThePersonCard(plain)).toBe(false);
    expect(onlyThePersonCard({ ...plain, askedBy: label, onceOnly: true })).toBe(false);
  });
});

describe("a job card's mode", () => {
  it("is one of the permission modes, the same list", () => {
    expect(DawgJobModeSchema.options).toEqual(PermissionModeSchema.options);
  });
});
