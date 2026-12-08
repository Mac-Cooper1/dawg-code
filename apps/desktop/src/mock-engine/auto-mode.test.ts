/**
 * Round 7 in the mock engine: a prompt in auto mode plays one call auto mode's safety check lets
 * through, with its reason on `tool.finished`, and one it sends to the person, with what it said
 * on the permission request. Answering ends the turn.
 */
import { afterEach, describe, expect, it } from "vitest";
import { AUTO_ALLOWED, AUTO_ASKED } from "./auto-mode.ts";
import { checkConformance } from "./conformance.ts";
import { all, type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

describe("the scripted auto mode turn", () => {
  it("runs a call the check allows and asks about one it sends to the person", async () => {
    h = harness();
    const peer = await h.connect();
    const snapshot = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
    const id = snapshot.session.id;
    await peer.request("session.setMode", { sessionId: id, mode: "auto" });
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: { content: [{ type: "text", text: "Make sure the tests run in CI" }] },
    });
    await h.runAll();
    const events = peer.of(id);
    const finished = all(events, "tool.finished").map((event) => event.payload);
    expect(finished.map((tool) => [tool.toolName, tool.outcome, tool.autoMode])).toEqual([
      ["Bash", "success", AUTO_ALLOWED],
    ]);
    const asked = all(events, "permission.requested")[0]?.payload.request;
    expect(asked).toMatchObject({ toolName: "Write", autoMode: AUTO_ASKED });
    expect(asked?.reason).toContain(AUTO_ASKED.reason);
    // dawg's own reason comes first, as the engine words it.
    expect(asked?.reason).toMatch(
      /^It changes \.github\/workflows\/test\.yml, continuous-integration/,
    );

    await peer.request("permission.respond", {
      sessionId: id,
      requestId: asked?.requestId ?? "",
      response: { behavior: "allow", scope: "once" },
    });
    await h.runAll();
    const after = peer.of(id);
    expect(all(after, "turn.finished")[0]?.payload.stopReason).toBe("completed");
    expect(checkConformance(after, { requireClosed: true })).toEqual([]);
    expect(peer.problems).toEqual([]);
  });

  it("leaves prompts in other modes to the usual turns", async () => {
    h = harness();
    const peer = await h.connect();
    const snapshot = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
    const id = snapshot.session.id;
    await peer.request("session.prompt", {
      sessionId: id,
      prompt: { content: [{ type: "text", text: "Make sure the tests run in CI" }] },
    });
    await h.runAll();
    const autoMarks = all(peer.of(id), "tool.finished").filter((e) => e.payload.autoMode);
    expect(autoMarks).toEqual([]);
  });
});
