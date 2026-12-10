/**
 * Round 8: auto mode's rules in the mock engine (auto-mode-rules.ts), through the protocol as a
 * window sees them: the lists with each rule's source, the problems, a project's `autoMode` named
 * as not used, and the review when asked for.
 */
import { AutoModeCritiqueResultSchema, AutoModeInspectResultSchema } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

const TALLY = `${HOME}/code/tally`;

describe("auto mode's rules", () => {
  it("answers with the lists, their sources and the project's unused autoMode", async () => {
    h = harness();
    const peer = await h.connect();
    const result = await peer.request("autoMode.inspect", { projectDir: TALLY });
    expect(AutoModeInspectResultSchema.safeParse(result).success).toBe(true);
    expect(result.lists.allow.defaults).toBe("spliced");
    expect(result.lists.allow.rules[0]).toMatchObject({
      from: "own",
      path: `${HOME}/.dawg/settings.json`,
    });
    expect(result.lists.soft_deny.defaults).toBe("kept");
    expect(result.files.map((f) => f.origin)).toEqual(["dawg", "claude"]);
    expect(result.ignored).toEqual([
      { path: `${TALLY}/.claude/settings.json`, reason: expect.stringMatching(/a project cannot/) },
    ]);
    // Without a project, no project file is named.
    expect((await peer.request("autoMode.inspect", { projectDir: null })).ignored).toEqual([]);
  });

  it("reviews the person's entries when asked", async () => {
    h = harness();
    const peer = await h.connect();
    const review = await peer.request("autoMode.critique", {});
    expect(AutoModeCritiqueResultSchema.safeParse(review).success).toBe(true);
    expect(review).toMatchObject({ kind: "reviewed", sent: 2 });
  });
});
