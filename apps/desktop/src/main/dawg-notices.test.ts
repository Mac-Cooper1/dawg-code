/** Phase 6, milestone 13: the engine host's word about the dawgs reaches the notifications. */
import { describe, expect, it, vi } from "vitest";
import { tellOfDawgs } from "./dawg-notices.ts";

describe("the engine host's word about the dawgs", () => {
  it("shows a notice and sets the count; anything else, or what does not parse, is let be", () => {
    const service = { showDawg: vi.fn(async () => true), setDawgCount: vi.fn() };
    const notice = {
      dawgId: "d-rex00000",
      runId: null,
      reason: "needs-you",
      title: "Rex needs you",
      body: "Rex waits for you.",
    };
    tellOfDawgs(service, { type: "dawg-notice", ...notice });
    tellOfDawgs(service, { type: "dawg-attention", count: 3 });
    tellOfDawgs(service, { type: "model-request", requestId: "1", modelId: null });
    tellOfDawgs(service, { type: "dawg-notice", ...notice, dawgId: "../../etc" });
    tellOfDawgs(service, { type: "dawg-notice", ...notice, title: "x".repeat(301) });
    expect(service.showDawg.mock.calls).toEqual([[notice]]);
    expect(service.setDawgCount.mock.calls).toEqual([[3]]);
  });
});
