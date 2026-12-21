/**
 * Phase 6: a card a tool raised itself, brought back after a restart, is no permission that a
 * call of the same id takes: the first-handoff card, a dawg's proposal, (milestone 14, review) a
 * coding session's card for a Workflow's step to a dawg, whose id a model's call may give, and
 * (milestone 15) a job's card.
 */
import type { PendingRequest, PermissionRequest } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import { raisedByItsTool } from "./session.ts";

const base: PermissionRequest = {
  requestId: "q1",
  toolCallId: "wf-1-dawg-0",
  toolName: "Workflow",
  input: {},
  title: "A card",
  reason: "Why",
  suggestions: [],
};
const asked = (request: Partial<PermissionRequest>): PendingRequest =>
  ({ kind: "permission", turnId: "t1", request: { ...base, ...request } }) as PendingRequest;
const scout = { id: "d-scout001", name: "Scout", handle: "scout" };
const rex = { id: "d-rex00001", name: "Rex", handle: "rex" };

describe("a card brought back after a restart", () => {
  it("is its tool's own when it hands a step or work to a dawg, suggests one, or asks for a job", () => {
    expect(raisedByItsTool(asked({ dawgStep: { to: scout, message: "Find it." } }))).toBe(true);
    expect(raisedByItsTool(asked({ dawgGrant: { from: rex, to: scout, message: "Do it." } }))).toBe(
      true,
    );
    const dawgJob = {
      by: { dawgId: rex.id, name: rex.name },
      name: "Morning",
      cron: "0 9 * * *",
      schedule: "every day at 09:00",
      recurring: true,
      firstAt: 0,
      prompt: "Check it.",
      mode: "default" as const,
      writtenOut: [],
      replaces: null,
      problems: {},
    };
    expect(raisedByItsTool(asked({ toolName: "CronCreate", dawgJob }))).toBe(true);
    // A plain permission is the call's, as it always was.
    expect(raisedByItsTool(asked({ toolName: "Bash" }))).toBe(false);
    expect(raisedByItsTool(undefined)).toBe(false);
  });
});
