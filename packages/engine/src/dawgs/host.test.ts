/**
 * Phase 6, milestone 1: dawgs over the protocol, against a real engine: made, changed, listed and
 * deleted; errors a person can read; and events only for a connection that asked.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ErrorCodes,
  type MethodResult,
  ROSTER_EVENT_NAMES,
  type RosterEvent,
  type RpcError,
} from "@dawg/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Connection, type Setup, setup } from "../host/__fixtures__/setup.ts";
import { STARTING_ROLES } from "./words.ts";

/** Milestone 7: the roster's events about group chats carry a `groupId` in its place. */
const dawgIdOf = (payload: object): string => (payload as { dawgId?: string }).dawgId ?? "";

const CHURN = fileURLToPath(new URL("./__fixtures__/churn.ts", import.meta.url));
/** Waits for what is checked, long enough for a slow machine. */
const soon = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });

const REX = { name: "Rex", role: "Builder", description: "Builds things." };

let s: Setup;
beforeEach(async () => {
  s = await setup();
});
afterEach(async () => {
  await s.close();
});

/** A connection that keeps the roster's events, whether it watches or not. */
async function connect(): Promise<Connection & { roster: RosterEvent[] }> {
  const c = await s.connect();
  const roster: RosterEvent[] = [];
  for (const event of ROSTER_EVENT_NAMES) {
    c.client.on(event, (payload) => roster.push({ event, payload } as RosterEvent));
  }
  return { ...c, roster };
}

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("It was not refused");
    },
    ({ code, message }: RpcError) => ({ code, message }),
  );

describe("dawg.*", () => {
  it("makes one from a role, a starting role and a copy, and gives each whole", async () => {
    const { client } = await connect();
    const { roles } = await client.request("dawg.startingRoles", {});
    expect(roles).toEqual(STARTING_ROLES);

    const { dawg: rex } = await client.request("dawg.create", { ...REX, instructions: "Build." });
    expect(rex).toMatchObject({ handle: "rex", state: "resting", mode: "default", tools: "all" });
    const { dawg: scout } = await client.request("dawg.create", {
      name: "Scout",
      from: { kind: "startingRole", id: "researcher" },
    });
    expect(scout).toMatchObject({ role: "Researcher", handle: "scout" });
    const { dawg: copy } = await client.request("dawg.create", {
      name: "Rex",
      from: { kind: "dawg", dawgId: rex.id },
      tools: ["Read", "Write", "Edit"],
    });
    expect(copy).toMatchObject({ handle: "rex-2", tools: ["Read", "Write", "Edit"] });

    expect(await client.request("dawg.get", { dawgId: copy.id })).toEqual({
      dawg: copy,
      instructions: "Build.",
      instructionsProblem: null,
      // Milestone 3: a copy takes no grants. Milestone 12: nor limits of its own.
      grants: { folders: [], hosts: [], mcp: [], dawgs: [] },
      budgets: {},
    });
    expect(await client.request("dawg.list", {})).toEqual({
      dawgs: [rex, scout, copy],
      unreadable: [],
    });
  });

  it("changes, instructs and deletes one", async () => {
    const { client } = await connect();
    const { dawg } = await client.request("dawg.create", REX);
    const { dawg: changed } = await client.request("dawg.update", {
      dawgId: dawg.id,
      handle: "max",
      mode: "acceptEdits",
      paused: true,
    });
    expect(changed).toMatchObject({ handle: "max", mode: "acceptEdits", state: "paused" });
    await client.request("dawg.setInstructions", { dawgId: dawg.id, instructions: "Build." });
    expect((await client.request("dawg.get", { dawgId: dawg.id })).instructions).toBe("Build.");
    expect(await client.request("dawg.delete", { dawgId: dawg.id })).toEqual({});
    expect(await client.request("dawg.list", {})).toEqual({ dawgs: [], unreadable: [] });
  });

  it("refuses in words a person can read", async () => {
    const { client } = await connect();
    const { dawg } = await client.request("dawg.create", REX);
    const hidden = { ...REX, name: `R${String.fromCodePoint(0x200b)}ex` };
    expect(await refusal(client.request("dawg.create", hidden))).toEqual({
      code: ErrorCodes.InvalidParams,
      message:
        "The name has a zero-width space (U+200B) after “R”. It hides or reorders text, so take it out.",
    });
    expect(await refusal(client.request("dawg.create", { ...REX, handle: "rex" }))).toEqual({
      code: ErrorCodes.InvalidParams,
      message: "@rex is taken. Choose another handle.",
    });
    expect(await refusal(client.request("dawg.get", { dawgId: "d-00000000" }))).toEqual({
      code: ErrorCodes.InvalidParams,
      message: "There is no dawg with the id d-00000000.",
    });
    const bypass = client.request("dawg.update", {
      dawgId: dawg.id,
      mode: "bypassPermissions" as never,
    });
    expect((await refusal(bypass)).code).toBe(ErrorCodes.InvalidParams);
  });
});

describe("dawg.watch", () => {
  it("sends events to the connections that asked, and to no other", async () => {
    const watcher = await connect();
    const listed = await connect();
    const { dawg: rex } = await listed.client.request("dawg.create", REX);
    await listed.client.request("dawg.list", {});
    const answer = await watcher.client.request("dawg.watch", {});
    expect(answer).toEqual({
      dawgs: [rex],
      unreadable: [],
      lastSeqs: {},
      // Milestone 7: and the group chats.
      groups: { groups: [], unreadable: [] },
      groupLastSeqs: {},
    });

    const { dawg } = await listed.client.request("dawg.update", { dawgId: rex.id, name: "Max" });
    await listed.client.request("dawg.delete", { dawgId: rex.id });
    const last = () => watcher.roster.at(-1);
    await soon(() => expect(last()).toMatchObject({ event: "dawg.removed" }));
    expect(watcher.roster[0]).toEqual({
      event: "dawg.updated",
      payload: { dawgId: rex.id, seq: 1, time: expect.any(Number), dawg, unreadable: null },
    });
    expect(listed.roster).toEqual([]);
    for (const c of [watcher, listed]) {
      expect(c.problems).toEqual([]);
      // Nor does either get them as a session's.
      expect(c.events).toEqual([]);
    }
  });

  it("tells of what a terminal does while the app is open", async () => {
    const { client, roster } = await connect();
    await client.request("dawg.watch", {});
    const child = spawn(process.execPath, [CHURN, s.storeRoot, "make", "1"], { stdio: "inherit" });
    expect(await new Promise((resolve) => child.once("exit", resolve))).toBe(0);
    await soon(() => expect(roster.length).toBeGreaterThan(0));
    expect(roster[0]).toMatchObject({ payload: { dawg: { name: "Rex", handle: "rex" } } });
  });

  it("asked again, gives a fresh list, after which come only later events, each once", async () => {
    const { client, roster } = await connect();
    const writer = await connect();
    const answers: { at: number; answer: MethodResult<"dawg.watch"> }[] = [];
    let writing = true;
    const work = (async () => {
      for (let i = 0; i < 10; i += 1) {
        const { dawg } = await writer.client.request("dawg.create", { ...REX, name: `Rex ${i}` });
        await writer.client.request("dawg.update", { dawgId: dawg.id, role: "Reviewer" });
      }
      writing = false;
    })();
    while (writing) {
      const answer = await client.request("dawg.watch", {});
      answers.push({ at: roster.length, answer });
    }
    await work;
    const { dawgs } = await client.request("dawg.list", {});
    const lastOf = (id: string) => roster.filter((e) => dawgIdOf(e.payload) === id).at(-1);
    await soon(() =>
      expect(dawgs.map((dawg) => lastOf(dawg.id)?.payload)).toMatchObject(
        dawgs.map((dawg) => ({ dawg })),
      ),
    );
    expect(answers.length).toBeGreaterThan(1);
    const last = new Map<string, number>();
    for (const [index, { payload }] of roster.entries()) {
      // Numbered one after another, so none came twice and none was left out.
      const before = last.get(dawgIdOf(payload));
      if (before !== undefined) expect(payload.seq).toBe(before + 1);
      last.set(dawgIdOf(payload), payload.seq);
      for (const { at, answer } of answers) {
        if (index >= at)
          expect(payload.seq).toBeGreaterThan(answer.lastSeqs[dawgIdOf(payload)] ?? 0);
      }
    }
  });

  it("ends with the connection", async () => {
    const one = await connect();
    const two = await connect();
    await one.client.request("dawg.watch", {});
    await one.client.request("dawg.watch", {});
    await two.client.request("dawg.watch", {});
    one.client.close();
    await one.host.done;
    expect(s.engine.dawgs.watching).toBe(true);
    two.client.close();
    await two.host.done;
    expect(s.engine.dawgs.watching).toBe(false);
  });
});
