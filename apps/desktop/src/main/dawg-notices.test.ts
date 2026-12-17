/** Phase 6, milestone 13: the engine host's word about the dawgs reaches the notifications. */
import { describe, expect, it, vi } from "vitest";
import { dawgsForNotice, tellOfDawgs } from "./dawg-notices.ts";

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

describe("a new window for a notification clicked with none", () => {
  it("opens at the dawg, never at the group chat it last showed (merge with group chats)", () => {
    const saved = {
      shown: false,
      dawgId: null,
      page: "chat",
      chatId: null,
      groupId: "g-release0",
      runId: "r-000000000009",
      chatOwners: { "s-1": "d-rex00000" },
    };
    expect(dawgsForNotice(saved, "d-rex00000", "r-000000000001")).toEqual({
      shown: true,
      dawgId: "d-rex00000",
      page: "activity",
      chatId: null,
      groupId: null,
      runId: "r-000000000001",
      chatOwners: { "s-1": "d-rex00000" },
    });
    expect(dawgsForNotice(saved, "d-rex00000", null)).toEqual({
      shown: true,
      dawgId: "d-rex00000",
      page: "chat",
      chatId: null,
      groupId: null,
      chatOwners: { "s-1": "d-rex00000" },
    });
    expect(dawgsForNotice(undefined, "d-rex00000", null)).toMatchObject({
      dawgId: "d-rex00000",
      groupId: null,
      chatOwners: {},
    });
  });
});
