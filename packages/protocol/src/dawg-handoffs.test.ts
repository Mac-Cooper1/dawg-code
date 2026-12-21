import { describe, expect, it } from "vitest";
import { dawgEditProposal, dawgProposal } from "./__fixtures__/samples.ts";
import {
  onlyThePersonCard,
  PermissionRequestSchema,
  PermissionResponseSchema,
  personOnlyRefusal,
} from "./common.ts";
import { DawgGrantSchema } from "./dawg-grants.ts";
import { askedText, DAWG_CHAIN_LIMITS, DawgRunSchema } from "./dawg-handoffs.ts";
import { DawgSettingsSchema } from "./dawg-tab.ts";
import { DawgGrantsSchema } from "./dawgs.ts";
import { TurnStartedEventSchema } from "./events.ts";
import { SubagentInfoSchema } from "./subagents.ts";
import { WorkflowAgentSchema } from "./workflows.ts";

const rex = { id: "d-rex00001", name: "Rex" };
const scout = { id: "d-scout001", name: "Scout" };

const info = {
  agentId: "handoff-1",
  sessionId: "run-1",
  agentType: "dawg",
  description: "Find every change",
  toolCallId: "c1",
  turnId: "t1",
  fork: false,
  background: false,
  status: "running",
  queuePosition: null,
  worktree: null,
  startedAt: 1,
  endedAt: null,
  toolUses: 0,
  activity: null,
  result: null,
  error: null,
};

describe("handoffs in the protocol", () => {
  it("marks a run's turn with why it started and who sent it", () => {
    const turn = {
      sessionId: "run-1",
      seq: 1,
      time: 1,
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "Find every change" }] },
      command: null,
      dawgRun: { cause: "handoff", from: { ...rex, sessionId: "chat-1" } },
    };
    expect(TurnStartedEventSchema.parse(turn).dawgRun?.from?.name).toBe("Rex");
    // A cause that is not one of the four is no run's.
    expect(DawgRunSchema.safeParse({ cause: "whim", from: null }).success).toBe(false);
    // A turn without it is as before.
    const { dawgRun: _run, ...plain } = turn;
    expect(TurnStartedEventSchema.parse(plain).dawgRun).toBeUndefined();
  });

  it("lists a handoff among the session's subagents, with the teammate", () => {
    const parsed = SubagentInfoSchema.parse({
      ...info,
      dawg: { ...scout, handle: "scout", from: rex, asked: "Find every change" },
    });
    expect(parsed.dawg?.handle).toBe("scout");
    expect(
      SubagentInfoSchema.safeParse({ ...info, dawg: { ...scout, handle: "scout" } }).success,
    ).toBe(false);
  });

  it("labels a teammate's ask and the first-handoff card", () => {
    const request = {
      requestId: "r1",
      toolCallId: "c1",
      toolName: "DawgSend",
      input: { to: "scout", message: "Find every change" },
      title: "Let Rex hand work to Scout?",
      reason: "Scout works in its own folder.",
      suggestions: [],
      dawgGrant: { from: rex, to: scout, message: "Find every change" },
    };
    expect(PermissionRequestSchema.parse(request).dawgGrant?.to.id).toBe(scout.id);
    expect(PermissionRequestSchema.parse({ ...request, askedBy: scout }).askedBy?.name).toBe(
      "Scout",
    );
    expect(
      PermissionRequestSchema.safeParse({ ...request, dawgGrant: { from: rex, to: "scout" } })
        .success,
    ).toBe(false);
  });

  // Milestone 9's `dawg` is a dawg proposed; the teammate who asks is `askedBy`. A teammate's
  // proposal, raised in the chat that started its chain, carries both.
  it("keeps a proposal and the teammate who asks apart, side by side", () => {
    const request = {
      requestId: "r2",
      toolCallId: "c2",
      toolName: "DawgCreate",
      input: { name: "Pepper", role: "Tester", description: "Uses each build." },
      title: "Scout suggests a new dawg",
      reason: "Only you can make a dawg.",
      suggestions: [],
      onceOnly: true,
    };
    const both = PermissionRequestSchema.parse({ ...request, dawg: dawgProposal, askedBy: scout });
    expect(both.dawg).toEqual(dawgProposal);
    expect(both.askedBy).toEqual(scout);
    const edit = PermissionRequestSchema.parse({
      ...request,
      dawgEdit: dawgEditProposal,
      askedBy: scout,
    });
    expect(edit.dawgEdit).toEqual(dawgEditProposal);
    expect(edit.askedBy).toEqual(scout);
    expect(edit.dawg).toBeUndefined();
    // Neither passes for the other: a label is no proposal, and a proposal no label.
    expect(PermissionRequestSchema.safeParse({ ...request, dawg: scout }).success).toBe(false);
    expect(PermissionRequestSchema.safeParse({ ...request, askedBy: dawgProposal }).success).toBe(
      false,
    );
  });

  it("grants a handoff to one dawg or every one, and shows it", () => {
    expect(DawgGrantSchema.parse({ kind: "dawg", dawgId: scout.id }).kind).toBe("dawg");
    expect(DawgGrantSchema.parse({ kind: "dawg", dawgId: "all" }).kind).toBe("dawg");
    expect(DawgGrantSchema.safeParse({ kind: "dawg", dawgId: "scout" }).success).toBe(false);
    const grants = { folders: [], hosts: [], mcp: [] };
    expect(DawgGrantsSchema.parse({ ...grants, dawgs: [scout.id] }).dawgs).toEqual([scout.id]);
    expect(DawgGrantsSchema.parse({ ...grants, dawgs: "all" }).dawgs).toBe("all");
    expect(DawgGrantsSchema.parse(grants).dawgs).toBeUndefined();
  });

  it("keeps the hop limit between one and four", () => {
    expect(DawgSettingsSchema.parse({ order: [], hopsPerChain: 4 }).hopsPerChain).toBe(4);
    expect(DawgSettingsSchema.safeParse({ order: [], hopsPerChain: 5 }).success).toBe(false);
    expect(DawgSettingsSchema.safeParse({ order: [], hopsPerChain: 0 }).success).toBe(false);
    expect(DawgSettingsSchema.parse({ order: [] }).hopsPerChain).toBeUndefined();
  });

  it("writes out what hides or reorders text in what was asked (review)", () => {
    expect(askedText("Pay\u202e Rex")).toBe("Pay\\u{202e} Rex");
    expect(askedText("a\u200bb")).not.toContain("\u200b");
  });

  it("cuts what was asked without splitting a character", () => {
    const max = DAWG_CHAIN_LIMITS.askedCharacters;
    expect(askedText("  short  ")).toBe("short");
    const long = `${"a".repeat(max - 1)}😀tail`;
    const cut = askedText(long);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut).toBe(`${"a".repeat(max - 1)}…`);
    expect(askedText("b".repeat(max + 5))).toHaveLength(max + 1);
  });
});

describe("handoffs that do not wait (milestone 14)", () => {
  it("lists one as a background row with its run's id, and where it is in the inbox", () => {
    const row = {
      ...info,
      sessionId: "r-0123456789ab",
      background: true,
      status: "queued",
      dawg: {
        ...scout,
        handle: "scout",
        from: rex,
        asked: "Find two pages",
        runId: "r-0123456789ab",
        ahead: 1,
      },
    };
    const parsed = SubagentInfoSchema.parse(row);
    expect(parsed.dawg).toMatchObject({ runId: "r-0123456789ab", ahead: 1 });
    // An older row is as it was; a run's id is a run's.
    expect(SubagentInfoSchema.parse(info).dawg).toBeUndefined();
    const bad = { ...row, dawg: { ...row.dawg, runId: "../run" } };
    expect(SubagentInfoSchema.safeParse(bad).success).toBe(false);
    expect(SubagentInfoSchema.safeParse({ ...row, dawg: { ...row.dawg, ahead: -1 } }).success).toBe(
      false,
    );
  });

  it("marks the turn a report woke with whose report it is", () => {
    const turn = {
      sessionId: "chat-1",
      seq: 9,
      time: 1,
      turnId: "t2",
      prompt: { content: [{ type: "text", text: "Scout (@scout) ended the work you handed it." }] },
      command: null,
      wake: true,
      dawgWake: { ...scout, handle: "scout" },
    };
    expect(TurnStartedEventSchema.parse(turn).dawgWake?.name).toBe("Scout");
    const { dawgWake: _wake, ...plain } = turn;
    expect(TurnStartedEventSchema.parse(plain).dawgWake).toBeUndefined();
  });

  it("names the dawg a Workflow's step was handed to", () => {
    const agent = {
      index: 0,
      label: "Scout finds the date",
      phase: null,
      state: "completed",
      agentId: null,
      sessionId: "run-1",
      queuePosition: null,
      replayed: false,
      activity: null,
      result: "2 March",
      error: null,
      startedAt: 1,
      endedAt: 2,
      dawg: { ...scout, handle: "scout" },
    };
    expect(WorkflowAgentSchema.parse(agent).dawg?.id).toBe(scout.id);
    const { dawg: _dawg, ...plain } = agent;
    expect(WorkflowAgentSchema.parse(plain).dawg).toBeUndefined();
  });
});

describe("a coding session's Workflow step to a dawg (milestone 14, review)", () => {
  it("asks on a card of its own, and its run says it was a workflow's", () => {
    const request = {
      requestId: "q1",
      toolCallId: "wf-1-dawg-0",
      toolName: "Workflow",
      input: { dawg: "scout", message: "Find the date." },
      title: "Let this session's workflow hand work to Scout (@scout)?",
      reason: "A workflow the model wrote here hands a step to Scout.",
      suggestions: [],
      dawgStep: { to: { ...scout, handle: "scout" }, message: "Find the date." },
    };
    expect(PermissionRequestSchema.parse(request).dawgStep?.to.name).toBe("Scout");
    const run = { cause: "send", from: null, workflow: { sessionId: "s-coding" } };
    expect(DawgRunSchema.parse(run).workflow?.sessionId).toBe("s-coding");
    // The person's own "Send to a dawg…" is as it was: no new cause.
    expect(DawgRunSchema.parse({ cause: "send", from: null }).workflow).toBeUndefined();
    expect(DawgRunSchema.safeParse({ ...run, workflow: { sessionId: "" } }).success).toBe(false);
  });
});

describe("a card only the person answers (onlyThePersonCard)", () => {
  it("is a proposal, a change suggested, a first handoff or a Workflow's step to a dawg", () => {
    const base = PermissionRequestSchema.parse({
      requestId: "q1",
      toolCallId: "c1",
      toolName: "Bash",
      input: {},
      title: "Run a command",
      reason: "No rule allows it.",
      suggestions: [],
    });
    expect(onlyThePersonCard(base)).toBe(false);
    const step = { to: { ...scout, handle: "scout" }, message: "Find the date." };
    expect(onlyThePersonCard({ ...base, dawgStep: step })).toBe(true);
    const grant = { from: scout, to: scout, message: "Check it." };
    expect(onlyThePersonCard({ ...base, dawgGrant: grant })).toBe(true);
    expect(onlyThePersonCard({ ...base, dawg: dawgProposal })).toBe(true);
    expect(onlyThePersonCard({ ...base, dawgEdit: dawgEditProposal })).toBe(true);
    // A teammate's ordinary ask is none: a program may allow it, once.
    expect(onlyThePersonCard({ ...base, askedBy: scout })).toBe(false);
    // Where it is refused, it says where the person can answer: a coding session's, in that one.
    expect(personOnlyRefusal({ ...base, dawgGrant: grant })).toBe(
      "Only the person can answer this, in the dawg-code app or with `dawg dawgs chat` at a terminal.",
    );
    expect(personOnlyRefusal({ ...base, dawgStep: step })).toBe(
      "Only the person can answer this, in the dawg-code app or with `dawg` at a terminal.",
    );
    const no = { behavior: "deny", message: "Not here.", unasked: true };
    expect(PermissionResponseSchema.parse(no)).toEqual(no);
  });
});
