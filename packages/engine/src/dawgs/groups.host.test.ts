/**
 * Phase 6, milestone 7: group chats over the protocol, against a real engine: made, opened as a
 * session, talked in, a member's ask answered there, refused what a group chat does not do, on the
 * roster, and deleted from every window.
 */
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import {
  type DawgGroup,
  ErrorCodes,
  type PermissionRequest,
  type RosterEvent,
  type RpcError,
} from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ask, type Setup, setup } from "../host/__fixtures__/setup.ts";

let s: Setup;
beforeEach(async () => {
  s = await setup({ engine: { autoMemory: true } });
});
afterEach(() => s.close());

const dawg = (name: string) => ({ name, role: "Helper", description: `${name} helps.` });
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It was not refused");
    },
    ({ code, message }: RpcError) => ({ code, message }),
  );

describe("a group chat over the protocol", () => {
  it("is made, opened as a session, talked in, and a member's ask is answered there", async () => {
    const one = await s.connect();
    const roster: RosterEvent[] = [];
    one.client.on("dawg.group.updated", (payload) =>
      roster.push({ event: "dawg.group.updated", payload }),
    );
    const watched = await one.client.request("dawg.watch", {});
    expect(watched.groups).toEqual({ groups: [], unreadable: [] });
    const ids: string[] = [];
    for (const name of ["Rex", "Scout", "Biscuit"]) {
      ids.push((await one.client.request("dawg.create", dawg(name))).dawg.id);
    }
    const { group } = await one.client.request("dawg.group.create", {
      name: "Release",
      members: ids,
    });
    expect(group).toMatchObject({
      name: "Release",
      members: ids,
      lead: ids[0],
      answers: "lead",
      limits: { rounds: 3, turns: 8 },
      state: "resting",
      readOnly: false,
    });
    await new Promise<void>((resolve) => {
      const look = setInterval(() => {
        if (roster.length === 0) return;
        clearInterval(look);
        resolve();
      }, 5);
    });
    expect((roster[0]?.payload as { group: DawgGroup } | undefined)?.group.id).toBe(group.id);

    const opened = await one.client.request("dawg.group.open", { groupId: group.id });
    const sessionId = opened.session.id;
    expect(sessionId).toBe(group.sessionId);
    expect(opened.session.group).toEqual({ id: group.id, pause: null });
    // A group chat is no coding session: the list never shows it.
    expect((await one.client.request("session.list", {})).sessions).toEqual([]);

    // Rex writes outside its home, which asks: the ask is raised in the group chat, as Rex's.
    const outside = path.join(s.root, "outside.txt");
    s.mock.addReplies(
      toolCall("Write", { file_path: outside, content: "x" }, { id: "w1" }),
      text("I left it."),
    );
    const { turnId } = await one.client.request("session.prompt", {
      sessionId,
      prompt: ask("Write the file."),
    });
    // The rounds run: nothing else may be sent meanwhile, and the person's message waits.
    const busy = await refusal(
      one.client.request("session.prompt", { sessionId, prompt: ask("Again.") }),
    );
    expect(busy.code).toBe(ErrorCodes.SessionBusy);
    const raised = await one.waitFor(
      (e) => e.event === "permission.requested" && e.payload.sessionId === sessionId,
    );
    const fields = (event: { payload: unknown }) => event.payload as Record<string, unknown>;
    const request = fields(raised).request as PermissionRequest;
    expect(request.askedBy).toEqual({ id: ids[0], name: "Rex", handle: "rex" });
    expect(fields(raised).turnId).toBe(turnId);
    const waiting = await one.waitFor(
      (e) => e.event === "session.status" && e.payload.status === "waiting",
    );
    expect(fields(waiting).waitingOn).toBe("permission");
    await one.client.request("permission.respond", {
      sessionId,
      requestId: request.requestId,
      response: { behavior: "deny", message: "Not there." },
    });
    const finished = await one.waitFor(
      (e) => e.event === "turn.finished" && e.payload.turnId === turnId,
    );
    expect(fields(finished).group).toEqual({ ended: "done", pause: null });
    expect(one.names(sessionId)).toEqual(
      expect.arrayContaining(["request.resolved", "message.started", "message.finished"]),
    );
    const started = one.events.find(
      (e) => e.event === "message.started" && e.payload.sessionId === sessionId,
    );
    const by = (started === undefined ? {} : fields(started)).dawg as {
      sessionId: string;
      name: string;
    };
    expect(by.name).toBe("Rex");
    // "Show work": the member session replays, with its refused call.
    const work = await one.client.request("session.replay", {
      sessionId: by.sessionId,
      afterSeq: 0,
    });
    const tool = work.events.find((e) => e.event === "tool.finished");
    expect(tool?.payload).toMatchObject({ toolCallId: "w1", outcome: "denied" });
    // And the group chat replays from its own log.
    const replayed = await one.client.request("session.replay", { sessionId, afterSeq: 0 });
    expect(replayed.events.map((e) => e.event)).toContain("message.finished");
    expect(one.problems).toEqual([]);
  });

  it("refuses what a group chat does not do, and Continue with nothing paused", async () => {
    const one = await s.connect();
    const ids: string[] = [];
    for (const name of ["Rex", "Scout"]) {
      ids.push((await one.client.request("dawg.create", dawg(name))).dawg.id);
    }
    const { group } = await one.client.request("dawg.group.create", {
      name: "Pair",
      members: ids,
    });
    // Not open here yet.
    expect(
      (await refusal(one.client.request("dawg.group.continue", { groupId: group.id }))).code,
    ).toBe(ErrorCodes.InvalidState);
    const { session } = await one.client.request("dawg.group.open", { groupId: group.id });
    const sessionId = session.id;
    for (const call of [
      one.client.request("session.setMode", { sessionId, mode: "acceptEdits" }),
      one.client.request("session.command", { sessionId, name: "compact", args: "" }),
      one.client.request("session.checkpoints", { sessionId }),
    ]) {
      const refused = await refusal(call);
      expect(refused.code).toBe(ErrorCodes.InvalidState);
      expect(refused.message).toContain("A group chat does not do that.");
    }
    expect(await one.client.request("schedules.hold", { sessionId, held: true })).toEqual({
      held: false,
    });
    const noTurn = await refusal(
      one.client.request("subagent.stop", { sessionId, agentId: "member-9" }),
    );
    expect(noTurn).toEqual({
      code: ErrorCodes.InvalidParams,
      message: "There is no member's turn member-9 in this group chat.",
    });
    const nothing = await refusal(one.client.request("dawg.group.continue", { groupId: group.id }));
    expect(nothing).toMatchObject({ code: ErrorCodes.InvalidState });
    expect(nothing.message).toContain("not paused at a limit");
    // Members: too few, twice, one that is not there, a lead who is none.
    const bad = [
      { name: "Solo", members: [ids[0]] },
      { name: "Twice", members: [ids[0], ids[0]] },
      { name: "Ghost", members: [ids[0], "d-zzzzzzzz"] },
      { name: "Lead", members: ids, lead: "d-zzzzzzzz" },
      { name: "", members: ids },
    ];
    for (const params of bad) {
      const refused = await refusal(
        one.client.request("dawg.group.create", params as { name: string; members: string[] }),
      );
      expect(refused.code).toBe(ErrorCodes.InvalidParams);
    }
    expect(one.problems).toEqual([]);
  });

  it("is deleted from every window that has it open", async () => {
    const one = await s.connect();
    const two = await s.connect();
    const ids: string[] = [];
    for (const name of ["Rex", "Scout"]) {
      ids.push((await one.client.request("dawg.create", dawg(name))).dawg.id);
    }
    const { group } = await one.client.request("dawg.group.create", { name: "Pair", members: ids });
    const { session } = await one.client.request("dawg.group.open", { groupId: group.id });
    await two.client.request("dawg.group.open", { groupId: group.id });
    await one.client.request("dawg.group.delete", { groupId: group.id });
    for (const c of [one, two]) {
      await c.waitFor((e) => e.event === "session.deleted" && e.payload.sessionId === session.id);
    }
    expect((await one.client.request("dawg.group.list", {})).groups).toEqual([]);
    const gone = await refusal(
      two.client.request("session.prompt", { sessionId: session.id, prompt: ask("Hi") }),
    );
    expect(gone.code).not.toBe(0);
    // The dawgs and their own chats are untouched.
    expect((await one.client.request("dawg.list", {})).dawgs).toHaveLength(2);
  });
});
