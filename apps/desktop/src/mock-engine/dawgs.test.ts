/**
 * Phase 6, milestone 1, in the mock engine: the eight methods answer and both events arrive, from
 * memory, by the engine's rules. That its starting roles are the engine's is engine-host/mock-dawgs.test.ts's
 * to check, which can read the engine.
 */
import { DAWG_LIMITS, ErrorCodes, isSessionEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { MOCK_STARTING_ROLES } from "./dawgs.ts";
import { flush, type Harness, harness, type Peer } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const REX = { name: "Rex", role: "Builder", description: "Builds things." };
const rosterOf = (peer: Peer) => peer.events.filter((event) => !isSessionEvent(event));

describe("dawgs in the mock engine", () => {
  it("has none to start with, and six starting roles", async () => {
    h = harness();
    const peer = await h.connect();
    expect(await peer.request("dawg.list", {})).toEqual({ dawgs: [], unreadable: [] });
    const { roles } = await peer.request("dawg.startingRoles", {});
    expect(roles).toEqual(MOCK_STARTING_ROLES);
    expect(roles).toHaveLength(6);
  });

  it("makes, copies, changes, instructs and deletes one", async () => {
    h = harness();
    const peer = await h.connect();
    const { dawg: rex } = await peer.request("dawg.create", { ...REX, instructions: "Build." });
    expect(rex).toMatchObject({ handle: "rex", mode: "default", state: "resting", tools: "all" });
    const { dawg: copy } = await peer.request("dawg.create", {
      name: "Rex",
      from: { kind: "dawg", dawgId: rex.id },
    });
    expect(copy).toMatchObject({ handle: "rex-2", role: "Builder" });
    expect(copy.picture).not.toEqual(rex.picture);
    const { dawg: scout } = await peer.request("dawg.create", {
      name: "Scout",
      from: { kind: "startingRole", id: "reviewer" },
    });
    expect(scout.tools).toContain("Bash");
    const { dawg } = await peer.request("dawg.update", {
      dawgId: rex.id,
      paused: true,
      name: "Max",
    });
    expect(dawg).toMatchObject({ name: "Max", handle: "rex", state: "paused", paused: true });
    await peer.request("dawg.setInstructions", { dawgId: copy.id, instructions: "Build well." });
    expect(await peer.request("dawg.get", { dawgId: copy.id })).toMatchObject({
      dawg: { id: copy.id },
      instructions: "Build well.",
      instructionsProblem: null,
    });
    await peer.request("dawg.delete", { dawgId: rex.id });
    const { dawgs } = await peer.request("dawg.list", {});
    expect(dawgs.map(({ handle }) => handle)).toEqual(["rex-2", "scout"]);
    expect(peer.problems).toEqual([]);
  });

  it("refuses what the engine refuses", async () => {
    h = harness();
    const peer = await h.connect();
    await peer.request("dawg.create", REX);
    const hidden = `R${String.fromCodePoint(0x200b)}ex`;
    for (const [params, words] of [
      [{ ...REX, name: " " }, "The name is empty."],
      [{ ...REX, role: "a".repeat(49) }, "The role has 49 characters. The most is 48."],
      [{ ...REX, name: hidden }, "hides or reorders text"],
      [{ ...REX, handle: "Rex" }, "@rex is taken."],
      [{ ...REX, handle: "all" }, "cannot be a handle"],
      [{ name: "Max" }, "Say what Max is for"],
    ] as const) {
      const error = await peer.failure("dawg.create", params);
      expect(error.code).toBe(ErrorCodes.InvalidParams);
      expect(error.message).toContain(words);
    }
    const missing = await peer.failure("dawg.get", { dawgId: "d-00000000" });
    expect(missing.message).toContain("There is no dawg");
    for (let i = 1; i < DAWG_LIMITS.dawgs; i += 1) await peer.request("dawg.create", REX);
    expect((await peer.failure("dawg.create", REX)).message).toContain("There are 24 dawgs");
  });

  it("sends events to the connections that watch, and to no other", async () => {
    h = harness();
    const watcher = await h.connect();
    const other = await h.connect();
    expect(await watcher.request("dawg.watch", {})).toEqual({
      dawgs: [],
      unreadable: [],
      lastSeqs: {},
      // Milestone 7: and the group chats.
      groups: { groups: [], unreadable: [] },
      groupLastSeqs: {},
    });
    const { dawg } = await other.request("dawg.create", REX);
    await other.request("dawg.delete", { dawgId: dawg.id });
    await flush();
    expect(rosterOf(watcher)).toMatchObject([
      { event: "dawg.updated", payload: { dawgId: dawg.id, seq: 1, dawg, unreadable: null } },
      { event: "dawg.removed", payload: { dawgId: dawg.id, seq: 2 } },
    ]);
    expect(rosterOf(other)).toEqual([]);
    expect(watcher.problems).toEqual([]);
    watcher.close();
    await other.request("dawg.create", REX);
    await flush();
    expect(rosterOf(watcher)).toHaveLength(2);
  });
});
