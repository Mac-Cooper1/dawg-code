/**
 * Phase 6, milestone 3, in the mock engine: `dawg.grant`, `dawg.revoke` and the grants on
 * `dawg.get`, from memory, refusing what the engine refuses where the words alone can tell.
 */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

describe("grants in the mock engine", () => {
  it("starts a dawg with none, gives and takes them back, and lists them on dawg.get", async () => {
    h = harness();
    const peer = await h.connect();
    const { dawg } = await peer.request("dawg.create", {
      name: "Rex",
      role: "Researcher",
      description: "Finds.",
    });
    const dawgId = dawg.id;
    expect((await peer.request("dawg.get", { dawgId })).grants).toEqual({
      folders: [],
      hosts: [],
      mcp: [],
      dawgs: [],
    });
    const folder = { kind: "folder" as const, path: "/Users/me/papers" };
    await peer.request("dawg.grant", { dawgId, grant: folder });
    await peer.request("dawg.grant", { dawgId, grant: { ...folder, write: true } });
    await peer.request("dawg.grant", { dawgId, grant: { kind: "host", host: "ArXiv.org" } });
    const { grants } = await peer.request("dawg.grant", {
      dawgId,
      grant: { kind: "mcp", server: "zotero" },
    });
    expect(grants).toEqual({
      folders: [{ path: "/Users/me/papers", access: "write", broken: null }],
      hosts: ["arxiv.org"],
      mcp: ["zotero"],
      dawgs: [],
    });
    await peer.request("dawg.revoke", { dawgId, grant: { ...folder, write: true } });
    await peer.request("dawg.revoke", { dawgId, grant: { kind: "host", host: "arxiv.org" } });
    expect((await peer.request("dawg.get", { dawgId })).grants).toEqual({
      folders: [{ path: "/Users/me/papers", access: "read", broken: null }],
      hosts: [],
      mcp: ["zotero"],
      dawgs: [],
    });
    // Milestone 6: a handoff, to one teammate or to every one, given and taken back.
    const { dawg: scout } = await peer.request("dawg.create", {
      name: "Scout",
      role: "Researcher",
      description: "Finds.",
    });
    const handoff = { kind: "dawg" as const, dawgId: scout.id };
    expect((await peer.request("dawg.grant", { dawgId, grant: handoff })).grants.dawgs).toEqual([
      scout.id,
    ]);
    expect(
      (await peer.request("dawg.grant", { dawgId, grant: { kind: "dawg", dawgId: "all" } })).grants
        .dawgs,
    ).toBe("all");
    expect(
      (await peer.request("dawg.revoke", { dawgId, grant: { kind: "dawg", dawgId: "all" } })).grants
        .dawgs,
    ).toEqual([]);
  });

  it("refuses a whole home folder, a place of credentials, an address and a private name", async () => {
    h = harness();
    const peer = await h.connect();
    const { dawg } = await peer.request("dawg.create", {
      name: "Rex",
      role: "Researcher",
      description: "Finds.",
    });
    for (const grant of [
      { kind: "folder" as const, path: "/Users/me" },
      { kind: "folder" as const, path: "/Users/me/.ssh" },
      { kind: "folder" as const, path: "/" },
      { kind: "host" as const, host: "127.0.0.1" },
      { kind: "host" as const, host: "printer.local" },
    ]) {
      const failure = await peer.failure("dawg.grant", { dawgId: dawg.id, grant });
      expect(failure.code, JSON.stringify(grant)).toBe(ErrorCodes.InvalidParams);
    }
    const missing = await peer.failure("dawg.grant", {
      dawgId: "d-00000000",
      grant: { kind: "host", host: "arxiv.org" },
    });
    expect(missing.code).not.toBe(0);
  });
});
