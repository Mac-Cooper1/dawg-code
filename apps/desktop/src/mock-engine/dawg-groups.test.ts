/**
 * Phase 6, milestone 7, in the mock engine: a scripted group chat of three for the tab's page
 * (milestone 8). The lead answers a message with no name and names a teammate, who answers, and the
 * lead closes; a paused chat goes on after Continue; the roster hears of it.
 */
import type { EngineEvent, MessageDawg, SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness, type Peer } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const say = (text: string) => ({ content: [{ type: "text" as const, text }], mentions: [] });

async function start(limits?: { rounds?: number; turns?: number }) {
  h = harness();
  const peer = await h.connect();
  await peer.request("dawg.watch", {});
  const ids: string[] = [];
  for (const name of ["Rex", "Scout", "Biscuit"]) {
    const { dawg } = await peer.request("dawg.create", {
      name,
      role: "Helper",
      description: `${name} helps.`,
    });
    ids.push(dawg.id);
  }
  const { group } = await peer.request("dawg.group.create", {
    name: "Release",
    members: ids,
    ...(limits === undefined ? {} : { limits }),
  });
  const opened = await peer.request("dawg.group.open", { groupId: group.id });
  return { peer, ids, group, sessionId: opened.session.id };
}

/** Who said what in the group chat, in order. */
function said(peer: Peer, sessionId: string): string[] {
  const by = new Map<string, MessageDawg | undefined>();
  const out: string[] = [];
  for (const event of peer.of(sessionId)) {
    if (event.event === "message.started") by.set(event.payload.messageId, event.payload.dawg);
    if (event.event === "message.finished") {
      out.push(`${by.get(event.payload.messageId)?.handle}: ${event.payload.text}`);
    }
  }
  return out;
}

function members(peer: Peer, sessionId: string): SubagentInfo[] {
  const latest = new Map<string, SubagentInfo>();
  for (const event of peer.of(sessionId)) {
    if (event.event === "subagent.updated")
      latest.set(event.payload.agent.agentId, event.payload.agent);
  }
  return [...latest.values()];
}

const ends = (peer: Peer, sessionId: string) =>
  peer
    .of(sessionId)
    .flatMap((event: EngineEvent) =>
      event.event === "turn.finished" ? [event.payload.group] : [],
    );

describe("group chats in the mock engine", () => {
  it("plays the lead, a named teammate and the lead closing, under each member's name", async () => {
    const { peer, sessionId, group } = await start();
    expect((await peer.request("dawg.group.list", {})).groups).toMatchObject([
      { id: group.id, name: "Release", state: "resting" },
    ]);
    await peer.request("session.prompt", { sessionId, prompt: say("How is the release?") });
    await h.runAll();
    expect(said(peer, sessionId)).toEqual([
      "rex: @scout, could you look at this?",
      "scout: Scout here: I looked at it, and it is right.",
      "rex: Bringing it together: we looked at it, and it is ready.",
    ]);
    expect(members(peer, sessionId).map((m) => [m.member?.handle, m.member?.closing])).toEqual([
      ["rex", false],
      ["scout", false],
      ["rex", true],
    ]);
    expect(ends(peer, sessionId)).toEqual([{ ended: "done", pause: null }]);
    // Never a coding session.
    const listed = (await peer.request("session.list", {})).sessions.map((session) => session.id);
    expect(listed).not.toContain(sessionId);
    expect(peer.problems).toEqual([]);
  });

  it("pauses at a limit, tells the roster, and goes on after Continue", async () => {
    const { peer, sessionId, group } = await start({ rounds: 2 });
    await peer.request("session.prompt", { sessionId, prompt: say("Go.") });
    await h.runAll();
    expect(ends(peer, sessionId)).toEqual([
      { ended: "limit", pause: { limit: "rounds", count: 2 } },
    ]);
    const told = peer.events.flatMap((event) =>
      event.event === "dawg.group.updated" ? [event.payload.group?.state] : [],
    );
    expect(told.at(-1)).toBe("paused");
    expect((await peer.request("dawg.group.open", { groupId: group.id })).session.group).toEqual({
      id: group.id,
      pause: { limit: "rounds", count: 2 },
    });
    const { turnId } = await peer.request("dawg.group.continue", { groupId: group.id });
    await h.runAll();
    const continued = peer
      .of(sessionId)
      .find((event) => event.event === "turn.started" && event.payload.turnId === turnId);
    expect(continued?.payload).toMatchObject({ group: { continued: true } });
    expect(said(peer, sessionId).at(-1)).toBe(
      "rex: Bringing it together: we looked at it, and it is ready.",
    );
    expect((await peer.failure("dawg.group.continue", { groupId: group.id })).message).toContain(
      "not paused",
    );
  });

  it("passes over a paused member, and adds no message for a pass", async () => {
    const { peer, sessionId, ids } = await start();
    await peer.request("dawg.update", { dawgId: ids[2] as string, paused: true });
    await peer.request("session.prompt", {
      sessionId,
      prompt: say("@all, pass if nothing to add"),
    });
    await h.runAll();
    expect(members(peer, sessionId).map((m) => [m.member?.handle, m.member?.passed])).toEqual([
      ["rex", null],
      ["scout", "pass"],
      ["biscuit", "paused"],
    ]);
    expect(said(peer, sessionId).map((line) => line.split(":")[0])).toEqual(["rex"]);
  });

  it("hands the decision to the person, and refuses a bad group chat", async () => {
    const { peer, sessionId, ids } = await start();
    await peer.request("session.prompt", { sessionId, prompt: say("Please decide for me.") });
    await h.runAll();
    expect(ends(peer, sessionId)).toEqual([{ ended: "you", pause: null }]);
    const one = await peer.failure("dawg.group.create", {
      name: "Solo",
      members: [ids[0] as string],
    });
    expect(one.message).toContain("at least 2");
  });
});
