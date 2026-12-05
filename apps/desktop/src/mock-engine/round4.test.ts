/**
 * Round 4 in the mock engine, through the protocol as a window sees it: importing Claude Code's
 * memory for tally (memory.ts), and the client secret `linear` takes at sign-in (mcp.ts).
 */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const TALLY = `${HOME}/code/tally`;
const ITEM = "Claude Code's auto memory for this project";

describe("importing Claude Code's memory", () => {
  it("shows the plan, imports exactly it once, and the report follows", async () => {
    h = harness();
    const peer = await h.connect();
    const before = await peer.request("project.inspect", { projectDir: TALLY });
    expect(before.items.find((item) => item.name === ITEM)).toMatchObject({
      kind: "other",
      status: "not-supported",
    });
    const plan = await peer.request("memory.importPreview", { projectDir: TALLY });
    expect(plan.files.map((file) => [file.name, file.action])).toEqual([
      ["MEMORY.md", "merge"],
      ["deploys.md", "keep-both"],
      ["testing.md", "copy"],
    ]);
    expect(plan.indexLines).toHaveLength(2);
    const stale = await peer.failure("memory.import", { projectDir: TALLY, hash: "old" });
    expect(stale.code).toBe(ErrorCodes.InvalidState);
    const done = await peer.request("memory.import", {
      projectDir: TALLY,
      hash: plan.hash as string,
    });
    expect(done).toEqual({ copied: 2, renamed: 1, indexLines: 2, path: plan.to });

    const after = await peer.request("memory.importPreview", { projectDir: TALLY });
    expect(after.hash).toBeNull();
    expect(after.importedAt).not.toBeNull();
    const report = await peer.request("project.inspect", { projectDir: TALLY });
    expect(report.items.find((item) => item.name === ITEM)?.status).toBe("loaded");
    const again = await peer.failure("memory.import", { projectDir: TALLY, hash: "x" });
    expect(again.message).toBe("There is nothing of Claude Code's memory to import.");
  });

  it("has nothing for a project Claude Code keeps no memory for", async () => {
    h = harness();
    const peer = await h.connect();
    const plan = await peer.request("memory.importPreview", {
      projectDir: `${HOME}/code/notes-cli`,
    });
    expect(plan).toMatchObject({ from: null, hash: null, files: [] });
    const report = await peer.request("project.inspect", { projectDir: `${HOME}/code/notes-cli` });
    expect(report.items.some((item) => item.name === ITEM)).toBe(false);
  });
});

describe("a client secret at sign-in", () => {
  it("is taken for linear's client registered in advance, and forgotten at sign-out", async () => {
    h = harness();
    const peer = await h.connect();
    await peer.request("mcp.import", { hash: "sha256:mock-import" });
    const linear = async () =>
      (await peer.request("mcp.list", { projectDir: null })).servers.find(
        (s) => s.name === "linear",
      );
    expect((await linear())?.signIn).toEqual({
      status: "signed-out",
      problem: null,
      clientId: "dawg-desktop-4821",
      clientSecretSaved: false,
    });
    await peer.request("mcp.signIn", {
      projectDir: null,
      name: "linear",
      clientSecret: "s3cret-value",
    });
    await linear(); // The browser "comes back" on this listing.
    expect((await linear())?.signIn).toMatchObject({
      status: "signed-in",
      clientSecretSaved: true,
    });
    await peer.request("mcp.signOut", { projectDir: null, name: "linear" });
    expect((await linear())?.signIn).toMatchObject({ clientSecretSaved: false });
  });

  it("is refused for a server that registers dawg itself", async () => {
    h = harness();
    const peer = await h.connect();
    const refused = await peer.failure("mcp.signIn", {
      projectDir: TALLY,
      name: "docs",
      clientSecret: "nope",
    });
    expect(refused.code).toBe(ErrorCodes.InvalidParams);
    expect(refused.message).toContain("no client registered in advance");
  });
});
