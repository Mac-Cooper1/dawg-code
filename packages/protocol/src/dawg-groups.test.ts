/**
 * Group chats in the protocol (Phase 6, milestone 7): the record, its limits and the fields they
 * add to existing shapes, each optional, so an older client reads them as before.
 */
import { describe, expect, it } from "vitest";
import { dawgGroup, summary } from "./__fixtures__/samples.ts";
import { SessionSummarySchema } from "./common.ts";
import { DAWG_GROUP_ID_PATTERN } from "./dawg-group-fields.ts";
import { DAWG_GROUP_LIMITS, DawgGroupSchema, DawgGroupUpdateMethod } from "./dawg-groups.ts";
import { DAWG_ID_PATTERN, DawgWatchMethod } from "./dawgs.ts";
import {
  MessageStartedEventSchema,
  PlanProposedEventSchema,
  QuestionAskedEventSchema,
  TurnFinishedEventSchema,
  TurnStartedEventSchema,
} from "./events.ts";
import { methods } from "./methods.ts";
import { SubagentInfoSchema } from "./subagents.ts";

const base = { sessionId: "s-group", seq: 4, time: 1 };
const rex = { id: "d-rex00001", name: "Rex", handle: "rex" };

describe("a group chat's record", () => {
  it("has an id no dawg can have, and the other way round", () => {
    expect(DAWG_GROUP_ID_PATTERN.test("g-4h8k2m0p")).toBe(true);
    expect(DAWG_ID_PATTERN.test("g-4h8k2m0p")).toBe(false);
    expect(DAWG_GROUP_ID_PATTERN.test("d-4h8k2m0p")).toBe(false);
    for (const groupId of ["", "groups", "g-../../x", "g-ABCDEFGH", "g-abcdefgh/x"]) {
      expect(methods["dawg.group.open"].params.safeParse({ groupId }).success).toBe(false);
    }
  });

  it("starts from the spec's limits, which the person may change within bounds", () => {
    expect(DAWG_GROUP_LIMITS).toMatchObject({ members: 6, minMembers: 2, rounds: 3, turns: 8 });
    const update = DawgGroupUpdateMethod.params;
    expect(update.safeParse({ groupId: dawgGroup.id, limits: { rounds: 1 } }).success).toBe(true);
    for (const limits of [
      { rounds: 0 },
      { turns: 0 },
      { rounds: 13 },
      { turns: 49 },
      { turns: 1.5 },
    ]) {
      expect(update.safeParse({ groupId: dawgGroup.id, limits }).success).toBe(false);
    }
    expect(DawgGroupSchema.safeParse({ ...dawgGroup, lead: null, members: [] }).success).toBe(true);
  });

  it("is listed with the roster when a newer engine answers dawg.watch, and not before", () => {
    const answer = { dawgs: [], unreadable: [], lastSeqs: {} };
    expect(DawgWatchMethod.result.parse(answer)).toEqual(answer);
    const withGroups = {
      ...answer,
      groups: { groups: [dawgGroup], unreadable: [] },
      groupLastSeqs: { [dawgGroup.id]: 2 },
    };
    expect(DawgWatchMethod.result.parse(withGroups)).toEqual(withGroups);
  });
});

describe("the fields a group chat adds", () => {
  it("names the member whose message it is, and where its work is", () => {
    const started = { ...base, turnId: "turn-3", messageId: "m1" };
    expect(MessageStartedEventSchema.parse(started)).toEqual(started);
    const dawg = { ...rex, agentId: "member-1", sessionId: "s-rex-member" };
    expect(MessageStartedEventSchema.parse({ ...started, dawg }).dawg).toEqual(dawg);
    expect(MessageStartedEventSchema.safeParse({ ...started, dawg: { ...rex } }).success).toBe(
      false,
    );
  });

  it("marks a member's turn and a turn the person continued", () => {
    const turn = {
      ...base,
      turnId: "turn-3",
      prompt: { content: [{ type: "text", text: "The person:\n> Ship it?" }] },
      command: null,
    };
    const group = { id: dawgGroup.id, name: "Release" };
    expect(TurnStartedEventSchema.parse({ ...turn, group }).group).toEqual(group);
    const continued = { ...group, continued: true };
    expect(TurnStartedEventSchema.parse({ ...turn, group: continued }).group).toEqual(continued);
    expect(TurnStartedEventSchema.safeParse({ ...turn, group: { id: rex.id } }).success).toBe(
      false,
    );
  });

  it("says how the rounds ended and where they paused", () => {
    const finished = {
      ...base,
      turnId: "turn-3",
      stopReason: "completed",
      finalText: null,
      error: null,
      durationMs: 10,
    };
    const paused = { ended: "limit", pause: { limit: "turns", count: 8 } };
    expect(TurnFinishedEventSchema.parse({ ...finished, group: paused }).group).toEqual(paused);
    expect(
      TurnFinishedEventSchema.safeParse({ ...finished, group: { ended: "tired", pause: null } })
        .success,
    ).toBe(false);
  });

  it("shows a member's turn as a child of the group chat, a pass included", () => {
    const info = {
      agentId: "member-2",
      sessionId: "s-scout-member",
      agentType: "dawg",
      description: "Scout in Release",
      toolCallId: null,
      turnId: "turn-3",
      fork: false,
      background: false,
      status: "completed",
      queuePosition: null,
      worktree: null,
      startedAt: 1,
      endedAt: 2,
      toolUses: 0,
      activity: null,
      result: null,
      error: null,
      member: { id: "d-scout001", name: "Scout", handle: "scout", round: 2, closing: false },
    };
    expect(
      SubagentInfoSchema.parse({ ...info, member: { ...info.member, passed: "pass" } }),
    ).toMatchObject({ member: { passed: "pass" } });
    expect(SubagentInfoSchema.safeParse(info).success).toBe(false);
    expect(
      SubagentInfoSchema.safeParse({ ...info, member: { ...info.member, passed: "bored" } })
        .success,
    ).toBe(false);
  });

  it("labels a member's question and plan in the group chat", () => {
    const question = {
      ...base,
      turnId: "turn-3",
      requestId: "q1",
      toolCallId: "c2",
      questions: [{ question: "Which day?", header: "Day", options: [], multiSelect: false }],
    };
    expect(QuestionAskedEventSchema.parse({ ...question, askedBy: rex }).askedBy).toEqual(rex);
    const plan = {
      ...base,
      turnId: "turn-3",
      requestId: "p1",
      toolCallId: "c3",
      plan: "1. Ship",
      planPath: null,
    };
    expect(PlanProposedEventSchema.parse({ ...plan, askedBy: rex }).askedBy).toEqual(rex);
  });

  it("marks the group chat's own session, paused or not", () => {
    const group = { id: dawgGroup.id, pause: null };
    expect(SessionSummarySchema.parse({ ...summary, group }).group).toEqual(group);
    expect(SessionSummarySchema.parse(summary).group).toBeUndefined();
  });
});
