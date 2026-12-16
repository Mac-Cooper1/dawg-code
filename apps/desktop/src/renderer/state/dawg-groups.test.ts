/**
 * Phase 6, milestone 8: group chats in the state. The roster's group chats from `dawg.watch` and
 * their events; the form for a new one; a group chat's transcript (each member's message under
 * its name, its turns as lines, the rounds' end, Continue); the window remembering its page; and a
 * message while the rounds run, which stops them first and then goes, with nothing lost.
 */
import type { Dawg, DawgGroup, SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockTeam } from "../../mock-engine/dawg-team.ts";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import {
  applyLive,
  applyReplay,
  createStream,
  makeSubagent,
  makeSummary,
  openSession,
  T0,
} from "./__fixtures__/streams.ts";
import {
  applyGroupEvent,
  applyGroupList,
  clampRounds,
  emptyGroupForm,
  NO_GROUPS,
  updateParams,
  withLead,
  withMemberPicked,
} from "./dawg-groups.ts";
import { applyList, countNeedingPerson, NO_DAWGS, shownChat } from "./dawgs.ts";
import { type AppStoreApi, createAppStore } from "./store.ts";
import type {
  AssistantTextItem,
  MemberTurnItem,
  QuestionItem,
  RoundsEndItem,
  UserMessageItem,
} from "./types.ts";
import { applyWindowState, windowStateOf } from "./window-state.ts";

const REX = "d-rex00000";
const SCOUT = "d-scout000";
const BISCUIT = "d-biscuit0";

/** Scout as the mock engine's team has it. */
const scout = mockTeam("five", T0).dawgs.find(({ dawg }) => dawg.id === SCOUT)?.dawg as Dawg;

const release = (fields: Partial<DawgGroup> = {}): DawgGroup => ({
  id: "g-00000001",
  name: "Release 0.9",
  members: [REX, SCOUT, BISCUIT],
  lead: REX,
  answers: "lead",
  limits: { rounds: 3, turns: 8 },
  sessionId: "group-1",
  state: "resting",
  stateDetail: null,
  pause: null,
  readOnly: false,
  createdAt: T0,
  updatedAt: T0,
  ...fields,
});

describe("the roster's group chats", () => {
  it("takes the list whole, then events newer than it, and leaves the dawgs' own alone", () => {
    const listed = applyGroupList(
      NO_GROUPS,
      { groups: [release()], unreadable: [] },
      { "g-00000001": 2 },
    );
    expect(listed.made).toEqual(["g-00000001"]);
    const older = applyGroupEvent(listed, {
      event: "dawg.group.updated",
      payload: {
        groupId: "g-00000001",
        seq: 2,
        time: T0,
        group: release({ state: "working" }),
        unreadable: null,
      },
    });
    expect(older).toBe(listed);
    const paused = applyGroupEvent(listed, {
      event: "dawg.group.updated",
      payload: {
        groupId: "g-00000001",
        seq: 3,
        time: T0,
        group: release({ state: "paused", pause: { limit: "rounds", count: 3 } }),
        unreadable: null,
      },
    });
    expect(paused.groups["g-00000001"]?.state).toBe("paused");
    const gone = applyGroupEvent(paused, {
      event: "dawg.group.removed",
      payload: { groupId: "g-00000001", seq: 4, time: T0 },
    });
    expect(gone.made).toEqual([]);
    // An engine from before group chats sends none.
    expect(applyGroupList(listed, undefined, undefined).made).toEqual([]);
  });

  it("counts a group chat that needs the person on the switch", () => {
    const state = applyList(NO_DAWGS, {
      dawgs: [],
      unreadable: [],
      lastSeqs: {},
      groups: {
        groups: [
          release({ state: "needs-you", stateDetail: "Scout asks you" }),
          release({ id: "g-00000002", state: "paused" }),
        ],
        unreadable: [],
      },
      groupLastSeqs: {},
    });
    expect(countNeedingPerson(state)).toBe(1);
    // A dawg's ask in a group chat is one need, not two.
    const asking = applyList(NO_DAWGS, {
      dawgs: [{ ...scout, state: "needs-you", stateDetail: "run a command" }],
      unreadable: [],
      lastSeqs: {},
      groups: {
        groups: [release({ state: "needs-you", asking: { id: SCOUT, name: "Scout" } })],
        unreadable: [],
      },
      groupLastSeqs: {},
    });
    expect(countNeedingPerson(asking)).toBe(1);
  });
});

describe("the form for a new group chat", () => {
  it("leads with the first picked, takes six at most, and keeps the rounds in bounds", () => {
    let form = emptyGroupForm();
    for (const id of [SCOUT, REX, BISCUIT]) form = withMemberPicked(form, id);
    expect(form.members).toEqual([SCOUT, REX, BISCUIT]);
    form = withLead(form, BISCUIT);
    expect(form.members).toEqual([BISCUIT, SCOUT, REX]);
    form = withMemberPicked(form, SCOUT);
    expect(form.members).toEqual([BISCUIT, REX]);
    for (const id of ["d-a0000000", "d-b0000000", "d-c0000000", "d-d0000000", "d-e0000000"]) {
      form = withMemberPicked(form, id);
    }
    expect(form.members).toHaveLength(6);
    expect(clampRounds(0)).toBe(1);
    expect(clampRounds(40)).toBe(12);
  });

  it("sends one change of the menu as the engine takes it", () => {
    const group = release();
    expect(updateParams(group, { kind: "remove", dawgId: SCOUT })).toEqual({
      groupId: group.id,
      members: [REX, BISCUIT],
    });
    expect(updateParams(group, { kind: "add", dawgId: "d-moose000" })).toEqual({
      groupId: group.id,
      members: [REX, SCOUT, BISCUIT, "d-moose000"],
    });
    expect(updateParams(group, { kind: "rounds", rounds: 0 })).toEqual({
      groupId: group.id,
      limits: { rounds: 1 },
    });
  });
});

/** A member's turn as the engine tells it. */
function member(fields: Partial<SubagentInfo> & { name: string; id: string }): SubagentInfo {
  const { name, id, ...rest } = fields;
  return makeSubagent(rest.agentId ?? "member-1", {
    agentType: "dawg",
    toolCallId: null,
    member: { id, name, handle: name.toLowerCase(), round: 1, closing: false, passed: null },
    ...rest,
  });
}

describe("a group chat's transcript", () => {
  it("puts each member's message under its name, and its turns as lines", () => {
    const s = createStream("group-1");
    s.emit("turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "What could trip people up?" }], mentions: [] },
      command: null,
    });
    s.emit("subagent.updated", {
      agent: member({ agentId: "member-1", name: "Rex", id: REX, activity: "Reading notes.md" }),
    });
    s.emit("subagent.updated", {
      agent: member({
        agentId: "member-1",
        name: "Rex",
        id: REX,
        status: "completed",
        toolUses: 2,
        result: "@scout, look.",
      }),
    });
    s.emit("message.started", {
      turnId: "t1",
      messageId: "m1",
      dawg: { id: REX, name: "Rex", handle: "rex", agentId: "member-1", sessionId: "rex-member" },
    });
    s.emit("message.finished", {
      turnId: "t1",
      messageId: "m1",
      text: "@scout, look.",
      reasoning: null,
      toolCalls: [],
    });
    s.emit("subagent.updated", {
      agent: member({
        agentId: "member-2",
        name: "Biscuit",
        id: BISCUIT,
        status: "completed",
        member: {
          id: BISCUIT,
          name: "Biscuit",
          handle: "biscuit",
          round: 2,
          closing: false,
          passed: "pass",
        },
      }),
    });
    s.emit("turn.finished", {
      turnId: "t1",
      stopReason: "completed",
      finalText: null,
      error: null,
      durationMs: 900,
      group: { ended: "limit", pause: { limit: "rounds", count: 3 } },
    });
    for (const slice of [
      applyLive(openSession(makeSummary("group-1")), s.events),
      // A replay, without deltas, rebuilds the same.
      applyReplay(openSession(makeSummary("group-1")), "group-1", s.events),
    ]) {
      const items = slice.transcripts["group-1"] ?? [];
      expect(items.map((item) => item.kind)).toEqual([
        "user",
        "member",
        "assistant",
        "member",
        "rounds",
      ]);
      const said = items[2] as AssistantTextItem;
      expect(said.member).toMatchObject({ id: REX, agentId: "member-1", toolUses: 2 });
      expect((items[3] as MemberTurnItem).agent.member.passed).toBe("pass");
      expect((items[4] as RoundsEndItem).end.pause).toEqual({ limit: "rounds", count: 3 });
      // Rounds that called no model have no summary line.
      expect(items.some((item) => item.kind === "turn-summary")).toBe(false);
    }
  });

  it("says who handed the decision to the person, and that Continue was the person's", () => {
    const s = createStream("group-1");
    s.emit("turn.started", {
      turnId: "t2",
      prompt: { content: [{ type: "text", text: "Continue" }], mentions: [] },
      command: null,
      group: { id: "g-00000001", name: "Release 0.9", continued: true },
    });
    s.emit("message.started", {
      turnId: "t2",
      messageId: "m2",
      dawg: { id: SCOUT, name: "Scout", handle: "scout", agentId: "member-3", sessionId: "x" },
    });
    s.emit("message.finished", {
      turnId: "t2",
      messageId: "m2",
      text: "@you, this one is yours.",
      reasoning: null,
      toolCalls: [],
    });
    s.emit("turn.finished", {
      turnId: "t2",
      stopReason: "completed",
      finalText: null,
      error: null,
      durationMs: 900,
      group: { ended: "you", pause: null },
    });
    const items = applyLive(openSession(makeSummary("group-1")), s.events).transcripts["group-1"];
    expect((items?.[0] as UserMessageItem | undefined)?.continued).toBe(true);
    expect(items?.at(-1)).toMatchObject({ kind: "rounds", by: "Scout" });
  });

  it("stops a member still at work when the rounds end, and keeps a member's question its own", () => {
    const s = createStream("group-1");
    s.emit("turn.started", {
      turnId: "t3",
      prompt: { content: [{ type: "text", text: "Go." }], mentions: [] },
      command: null,
    });
    s.emit("subagent.updated", {
      agent: member({ agentId: "member-4", name: "Scout", id: SCOUT, turnId: "t3" }),
    });
    s.emit("question.asked", {
      turnId: "t3",
      requestId: "q1",
      toolCallId: "c9",
      questions: [{ question: "Which date order?", header: "", options: [], multiSelect: false }],
      askedBy: { id: SCOUT, name: "Scout", handle: "scout" },
    });
    s.emit("turn.finished", {
      turnId: "t3",
      stopReason: "interrupted",
      finalText: null,
      error: null,
      durationMs: 900,
      group: { ended: "stopped", pause: null },
    });
    const items = applyLive(openSession(makeSummary("group-1")), s.events).transcripts["group-1"];
    const turn = items?.find((item) => item.kind === "member") as MemberTurnItem;
    expect(turn.agent.status).toBe("stopped");
    const question = items?.find((item) => item.kind === "question") as QuestionItem;
    expect(question.askedBy?.name).toBe("Scout");
    expect(items?.at(-1)?.kind).toBe("note");
  });

  it("draws a member session's turn as what was said in the group chat", () => {
    const s = createStream("rex-member");
    s.emit("turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "[What was said]" }], mentions: [] },
      command: null,
      group: { id: "g-00000001", name: "Release 0.9" },
    });
    const items = applyLive(openSession(makeSummary("rex-member")), s.events).transcripts[
      "rex-member"
    ];
    expect((items?.[0] as UserMessageItem | undefined)?.inGroup).toEqual({
      id: "g-00000001",
      name: "Release 0.9",
    });
  });
});

describe("the window and a group chat", () => {
  it("remembers a group chat's page, and opens it again", () => {
    const store = createAppStore({ bridge: createFakeBridge({ engine: new FakeEngine() }) });
    const state = store.getState();
    const place = { kind: "group", groupId: "g-00000001", sessionId: "group-1" } as const;
    const layout = { ...state.layout, view: "dawgs" as const, back: "dawgs" as const };
    const saved = windowStateOf({
      layout: { ...layout, dawgs: { place, search: "" } },
      ui: state.ui,
    });
    expect(saved.dawgs).toMatchObject({ shown: true, dawgId: null, groupId: "g-00000001" });
    const restored = applyWindowState({ layout: state.layout, ui: state.ui }, saved);
    expect(restored.layout.dawgs.place).toEqual({ ...place, sessionId: null });
    // Its conversation shows, as a chat does, once it is open.
    expect(shownChat({ dawgs: { place, search: "" } })).toBe("group-1");
    store.getState().actions.stop();
  });
});

describe("a dawg that waits on the person in a group chat", () => {
  it("is answered there from its row, and its own views stay its own", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const group = engine.addGroup({
      id: "g-00000001",
      members: [REX, SCOUT, BISCUIT],
      state: "needs-you",
      stateDetail: "Scout asks you",
      asking: { id: SCOUT, name: "Scout" },
    });
    const bridge = createFakeBridge({ engine });
    const store = createAppStore({ bridge });
    try {
      await store.getState().actions.start();
      await vi.waitFor(() => expect(store.getState().dawgs.groups.made).toEqual([group.id]));
      store.getState().actions.openDawg(SCOUT);
      expect(store.getState().layout.dawgs.place).toMatchObject({
        kind: "group",
        groupId: group.id,
      });
      // About, asked for by name, is Scout's; so is a dawg the group chat does not wait on.
      store.getState().actions.openDawg(SCOUT, "about");
      expect(store.getState().layout.dawgs.place).toMatchObject({ kind: "dawg", dawgId: SCOUT });
      store.getState().actions.openDawg(REX);
      expect(store.getState().layout.dawgs.place).toMatchObject({ kind: "dawg", dawgId: REX });
    } finally {
      store.getState().actions.stop();
      bridge.close();
    }
  });
});

describe("a message while the rounds run", () => {
  const harnesses: { store: AppStoreApi; bridge: FakeBridge }[] = [];
  afterEach(() => {
    for (const { store, bridge } of harnesses.splice(0)) {
      store.getState().actions.stop();
      bridge.close();
    }
  });

  it("stops the rounds first, then goes, and is never lost meanwhile", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const group = engine.addGroup({ id: "g-00000001", members: [REX, SCOUT, BISCUIT] });
    const bridge = createFakeBridge({ engine });
    const store = createAppStore({ bridge });
    harnesses.push({ store, bridge });
    await store.getState().actions.start();
    await vi.waitFor(() => expect(store.getState().dawgs.groups.made).toEqual([group.id]));
    store.getState().actions.openGroup(group.id);
    await vi.waitFor(() => expect(store.getState().sessions[group.sessionId]?.loaded).toBe(true));
    engine.emit(group.sessionId, "session.status", {
      status: "working",
      waitingOn: null,
      message: null,
    });
    engine.emit(group.sessionId, "turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "First" }], mentions: [] },
      command: null,
    });
    await vi.waitFor(() =>
      expect(store.getState().sessions[group.sessionId]?.activeTurnId).toBe("t1"),
    );
    const prompts = () => engine.callsOf("session.prompt").length;
    const before = prompts();

    await store.getState().actions.submit(group.sessionId, "Actually, start with the dates.");
    // Stopped first; the message waits in line, and nothing was sent yet.
    expect(engine.callsOf("session.interrupt")).toEqual([{ sessionId: group.sessionId }]);
    expect(prompts()).toBe(before);
    expect(store.getState().ui.queues[group.sessionId]?.map((one) => one.text)).toEqual([
      "Actually, start with the dates.",
    ]);

    engine.emit(group.sessionId, "turn.finished", {
      turnId: "t1",
      stopReason: "interrupted",
      finalText: null,
      error: null,
      durationMs: 300,
      group: { ended: "stopped", pause: null },
    });
    engine.emit(group.sessionId, "session.status", {
      status: "idle",
      waitingOn: null,
      message: null,
    });
    await vi.waitFor(() => expect(prompts()).toBe(before + 1));
    expect(engine.callsOf("session.prompt").at(-1)).toMatchObject({
      sessionId: group.sessionId,
      prompt: { content: [{ type: "text", text: "Actually, start with the dates." }] },
    });
    await vi.waitFor(() => expect(store.getState().ui.queues[group.sessionId] ?? []).toEqual([]));
  });

  it("holds what is in line when the person presses Stop themselves", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const group = engine.addGroup({ id: "g-00000001", members: [REX, SCOUT] });
    const bridge = createFakeBridge({ engine });
    const store = createAppStore({ bridge });
    harnesses.push({ store, bridge });
    await store.getState().actions.start();
    await vi.waitFor(() => expect(store.getState().dawgs.groups.made).toEqual([group.id]));
    store.getState().actions.openGroup(group.id);
    await vi.waitFor(() => expect(store.getState().sessions[group.sessionId]?.loaded).toBe(true));
    engine.emit(group.sessionId, "turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "First" }], mentions: [] },
      command: null,
    });
    await vi.waitFor(() =>
      expect(store.getState().sessions[group.sessionId]?.activeTurnId).toBe("t1"),
    );
    // A message waits in line (its rounds being stopped), then the person presses Stop too.
    await store.getState().actions.submit(group.sessionId, "Actually, the dates.");
    expect(store.getState().ui.queues[group.sessionId]).toHaveLength(1);
    await store.getState().actions.interrupt(group.sessionId);
    engine.emit(group.sessionId, "turn.finished", {
      turnId: "t1",
      stopReason: "interrupted",
      finalText: null,
      error: null,
      durationMs: 300,
      group: { ended: "stopped", pause: null },
    });
    await vi.waitFor(() =>
      expect(store.getState().sessions[group.sessionId]?.activeTurnId).toBeNull(),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(engine.callsOf("session.prompt")).toEqual([]);
    expect(store.getState().ui.queues[group.sessionId]?.map((one) => one.state)).toEqual(["held"]);
  });

  // Review: a second message typed meanwhile goes with the first, not after its rounds.
  it("sends every message typed while the rounds stopped as one", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const group = engine.addGroup({ id: "g-00000001", members: [REX, SCOUT, BISCUIT] });
    const bridge = createFakeBridge({ engine });
    const store = createAppStore({ bridge });
    harnesses.push({ store, bridge });
    await store.getState().actions.start();
    await vi.waitFor(() => expect(store.getState().dawgs.groups.made).toEqual([group.id]));
    store.getState().actions.openGroup(group.id);
    await vi.waitFor(() => expect(store.getState().sessions[group.sessionId]?.loaded).toBe(true));
    engine.emit(group.sessionId, "turn.started", {
      turnId: "t1",
      prompt: { content: [{ type: "text", text: "First" }], mentions: [] },
      command: null,
    });
    await vi.waitFor(() =>
      expect(store.getState().sessions[group.sessionId]?.activeTurnId).toBe("t1"),
    );
    await store.getState().actions.submit(group.sessionId, "Start with the dates.");
    await store.getState().actions.submit(group.sessionId, "And skip the changelog.");
    engine.emit(group.sessionId, "turn.finished", {
      turnId: "t1",
      stopReason: "interrupted",
      finalText: null,
      error: null,
      durationMs: 300,
      group: { ended: "stopped", pause: null },
    });
    await vi.waitFor(() => expect(engine.callsOf("session.prompt")).toHaveLength(1));
    expect(engine.callsOf("session.prompt")[0]).toMatchObject({
      prompt: {
        content: [{ type: "text", text: "Start with the dates.\n\nAnd skip the changelog." }],
      },
    });
    await vi.waitFor(() => expect(store.getState().ui.queues[group.sessionId] ?? []).toEqual([]));
  });
});
