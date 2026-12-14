/**
 * Phase 6, milestone 2, in the mock engine: a chat with a dawg can be opened and talked in, and
 * keeps to the engine's rules: one main chat, one mode for the dawg and its chats, its state on the
 * roster, and no chat in `session.list`.
 */
import { ErrorCodes, isSessionEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { first, flush, type Harness, harness, type Peer } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const REX = { name: "Rex", role: "Builder", description: "Builds things." };
const say = (text: string) => ({ content: [{ type: "text" as const, text }], mentions: [] });
const roster = (peer: Peer) =>
  peer.events.flatMap((event) =>
    event.event === "dawg.updated"
      ? [[event.payload.dawg?.state, event.payload.dawg?.stateDetail]]
      : [],
  );

async function start() {
  h = harness();
  const peer = await h.connect();
  const { dawg } = await peer.request("dawg.create", REX);
  const open = (chat?: { kind: "main" | "new" } | { kind: "saved"; sessionId: string }) =>
    peer.request("dawg.openChat", { dawgId: dawg.id, ...(chat === undefined ? {} : { chat }) });
  return { peer, dawgId: dawg.id, open };
}

describe("chats in the mock engine", () => {
  it("opens the main chat, the same one each time, and talks in it", async () => {
    const { peer, dawgId, open } = await start();
    expect(await peer.request("dawg.chats", { dawgId })).toEqual({ chats: [] });
    const main = await open();
    expect(main.session).toMatchObject({
      title: null,
      dawg: { id: dawgId, main: true },
      mode: "default",
      cwd: `/Users/tester/.dawg/dawgs/${dawgId}/home`,
    });
    await peer.request("session.prompt", {
      sessionId: main.session.id,
      prompt: say("Sort my notes"),
    });
    await h.runAll();
    expect(first(peer.of(main.session.id), "turn.finished").payload.stopReason).toBe("completed");
    // Another window is in the same conversation.
    const other = await h.connect();
    expect((await other.request("dawg.openChat", { dawgId })).session.id).toBe(main.session.id);
    expect((await open({ kind: "main" })).session.id).toBe(main.session.id);
    const { chats } = await peer.request("dawg.chats", { dawgId });
    expect(chats).toMatchObject([
      { id: main.session.id, title: "Sort my notes", dawg: { main: true } },
    ]);
    expect(peer.problems).toEqual([]);
  });

  it("keeps other chats beside it, lists none as sessions, and opens one by its id", async () => {
    const { peer, dawgId, open } = await start();
    const { dawg: scout } = await peer.request("dawg.create", { ...REX, name: "Scout" });
    const sessions = async () =>
      (await peer.request("session.list", { includeArchived: true })).sessions
        .map(({ id }) => id)
        .sort();
    const before = await sessions();
    const main = await open();
    const other = await open({ kind: "new" });
    expect(other.session.dawg).toEqual({ id: dawgId, main: false });
    expect(other.session.id).not.toBe(main.session.id);
    await h.advance(1_000);
    await peer.request("session.prompt", { sessionId: main.session.id, prompt: say("Hello") });
    await h.runAll();
    const ids = async (id: string) =>
      (await peer.request("dawg.chats", { dawgId: id })).chats.map((chat) => chat.id);
    expect(await ids(dawgId)).toEqual([main.session.id, other.session.id]);
    expect(await ids(scout.id)).toEqual([]);
    expect(await sessions()).toEqual(before);
    const home = main.session.cwd;
    expect((await peer.request("session.list", { projectDir: home })).sessions).toEqual([]);

    const saved = { kind: "saved" as const, sessionId: other.session.id };
    expect((await open(saved)).session.id).toBe(other.session.id);
    expect((await peer.failure("dawg.openChat", { dawgId: scout.id, chat: saved })).code).toBe(
      ErrorCodes.SessionNotFound,
    );
    const resumed = await peer.request("session.resume", { sessionId: other.session.id });
    expect(resumed.session.dawg).toEqual({ id: dawgId, main: false });
  });

  it("goes on as the main chat after /clear and a rewind, and a fork is another chat", async () => {
    const { peer, dawgId, open } = await start();
    const { session } = await open();
    await peer.request("session.prompt", { sessionId: session.id, prompt: say("First") });
    await h.runAll();
    const fork = await peer.request("session.fork", { sessionId: session.id });
    expect(fork.session.dawg).toEqual({ id: dawgId, main: false });
    const { checkpoints } = await peer.request("session.checkpoints", { sessionId: session.id });
    const rewound = await peer.request("session.rewind", {
      sessionId: session.id,
      checkpointId: checkpoints[0]?.id ?? "",
      action: "conversation",
    });
    expect(rewound.session?.session.dawg).toEqual({ id: dawgId, main: true });
    const now = rewound.session?.session.id ?? "";
    expect((await open()).session.id).toBe(now);
    const cleared = await peer.request("session.command", { sessionId: now, name: "clear" });
    expect(cleared.openedSession?.session.dawg).toEqual({ id: dawgId, main: true });
    expect((await open()).session.id).toBe(cleared.openedSession?.session.id);
    const { chats } = await peer.request("dawg.chats", { dawgId });
    expect(chats).toHaveLength(4);
    expect(chats.filter((chat) => chat.dawg?.main)).toHaveLength(1);
  });

  it("has one mode for the dawg and all its chats, whoever changes it", async () => {
    const { peer, dawgId, open } = await start();
    const one = (await open()).session.id;
    const two = (await open({ kind: "new" })).session.id;
    const modes = async () => [
      (await peer.request("dawg.get", { dawgId })).dawg.mode,
      ...(await peer.request("dawg.chats", { dawgId })).chats.map((chat) => chat.mode),
    ];
    await peer.request("session.setMode", { sessionId: one, mode: "acceptEdits" });
    expect(await modes()).toEqual(["acceptEdits", "acceptEdits", "acceptEdits"]);
    await flush();
    expect(first(peer.of(two), "session.updated").payload).toMatchObject({
      mode: "acceptEdits",
      changed: ["mode"],
    });
    await peer.request("dawg.update", { dawgId, mode: "dontAsk" });
    expect(await modes()).toEqual(["dontAsk", "dontAsk", "dontAsk"]);
    const refused = await peer.failure("session.setMode", {
      sessionId: one,
      mode: "bypassPermissions",
    });
    expect(refused.message).toContain("never");
    expect(await modes()).toEqual(["dontAsk", "dontAsk", "dontAsk"]);
  });

  it("shows on the roster what its dawg does and needs, then rests", async () => {
    const { peer, dawgId, open } = await start();
    await peer.request("dawg.watch", {});
    const { session } = await open();
    await peer.request("session.prompt", {
      sessionId: session.id,
      prompt: say("Show me the MCP form"),
    });
    await h.runAll();
    expect(roster(peer)[0]).toEqual(["working", "Working"]);
    expect(roster(peer).at(-1)).toEqual(["needs-you", "fill in a form"]);
    const shown = roster(peer).map((state) => JSON.stringify(state));
    for (const [i, state] of shown.entries()) expect(state).not.toBe(shown[i - 1]);
    await peer.request("session.interrupt", { sessionId: session.id });
    await h.runAll();
    expect(roster(peer).at(-1)).toEqual(["resting", null]);
    expect((await peer.request("dawg.get", { dawgId })).dawg.state).toBe("resting");
  });

  it("goes with its dawg", async () => {
    const { peer, dawgId, open } = await start();
    const { session } = await open();
    await peer.request("dawg.delete", { dawgId });
    await flush();
    expect(peer.of(session.id).at(-1)?.event).toBe("session.deleted");
    const gone = await peer.failure("session.resume", { sessionId: session.id });
    expect(gone.code).toBe(ErrorCodes.SessionNotFound);
    expect((await peer.failure("dawg.openChat", { dawgId })).message).toContain("no dawg");
    expect(peer.events.filter((event) => !isSessionEvent(event))).toEqual([]);
  });
});
