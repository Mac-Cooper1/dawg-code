/** Round 9: the mock engine's sessions have no preview tools, so no preview request waits. */
import { ErrorCodes } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, HOME, harness } from "./test-support.ts";

let h: Harness;
afterEach(() => h?.engine.dispose());

describe("the preview in the mock engine", () => {
  it("names no preview channel, and answers every preview response as unknown", async () => {
    h = harness();
    const peer = await h.connect();
    const { session } = await peer.request("session.create", { cwd: `${HOME}/code/tally` });
    const error = await peer.failure("preview.respond", {
      sessionId: session.id,
      requestId: "r1",
      result: { ok: true, note: "Done.", content: null, image: null, page: null, cursor: null },
    });
    expect(error.code).toBe(ErrorCodes.RequestNotFound);
  });
});
