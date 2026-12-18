/**
 * Phase 6, milestone 17, in the mock engine: a dawg's workspace from memory. A copy made here has
 * the branch it was copied on, the folder is granted for reading, and a branch is brought in as the
 * name the person was shown, or not at all.
 */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

describe("a dawg's workspace in the mock engine", () => {
  it("makes a copy, shows it, and brings a branch in only as it was shown", async () => {
    h = harness();
    const peer = await h.connect();
    const { dawg } = await peer.request("dawg.create", {
      name: "Moose",
      role: "Builder",
      description: "Builds.",
    });
    const empty = await peer.request("dawg.workspace", { dawgId: dawg.id });
    expect(empty.clones).toEqual([]);
    expect(empty.disk.bytes).toBe(0);

    const { clone } = await peer.request("dawg.clone.make", {
      dawgId: dawg.id,
      source: "/Users/me/code/tally",
    });
    expect(clone).toMatchObject({ name: "tally", source: "/Users/me/code/tally", current: "main" });
    const view = await peer.request("dawg.workspace", { dawgId: dawg.id });
    expect(view.folders).toEqual([{ path: "/Users/me/code/tally", access: "read", broken: null }]);
    expect(view.files.map((file) => file.name)).toEqual(["tally"]);

    const main = clone.branches[0];
    const read = await peer.request("dawg.clone.branch", {
      dawgId: dawg.id,
      clone: "tally",
      branch: "main",
    });
    expect(read.commits).toEqual([]);
    const refused = await peer.failure("dawg.clone.bring", {
      dawgId: dawg.id,
      clone: "tally",
      branch: "main",
      commit: main?.commit ?? "",
      as: "dawg/moose/other",
    });
    expect(refused.code).toBe(ErrorCodes.InvalidParams);
    const { brought } = await peer.request("dawg.clone.bring", {
      dawgId: dawg.id,
      clone: "tally",
      branch: "main",
      commit: main?.commit ?? "",
      as: "dawg/moose/main",
    });
    expect(brought).toMatchObject({ as: "dawg/moose/main", repository: "/Users/me/code/tally" });
    const after = await peer.request("dawg.workspace", { dawgId: dawg.id });
    expect(after.clones[0]?.branches[0]).toMatchObject({
      brought: { as: "dawg/moose/main" },
      bringAs: "dawg/moose/main-2",
    });
  });

  it("refuses a folder the dawg may change, and an unknown copy", async () => {
    h = harness();
    const peer = await h.connect();
    const { dawg } = await peer.request("dawg.create", {
      name: "Moose",
      role: "Builder",
      description: "Builds.",
    });
    await peer.request("dawg.grant", {
      dawgId: dawg.id,
      grant: { kind: "folder", path: "/Users/me/code/tally", write: true },
    });
    const made = await peer.failure("dawg.clone.make", {
      dawgId: dawg.id,
      source: "/Users/me/code/tally",
    });
    expect(made.message).toMatch(/may change/);
    const branch = await peer.failure("dawg.clone.branch", {
      dawgId: dawg.id,
      clone: "tally",
      branch: "main",
    });
    expect(branch.message).toMatch(/no copy named tally/);
  });
});
