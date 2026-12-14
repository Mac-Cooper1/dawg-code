/** Round 9: the window's side of the agent's preview tools (preview-agent.ts). */
import type { EventPayload } from "@dawg/protocol";
import { describe, expect, it, vi } from "vitest";
import { toolVerb } from "../lib/tools.ts";
import { createFakeBridge } from "./__fixtures__/fake-bridge.ts";
import { makeSummary, openSession, PROJECT } from "./__fixtures__/streams.ts";
import { createPreviewRelay, previewActivity } from "./preview-agent.ts";
import { initialAppState } from "./store.ts";
import type { AppState } from "./types.ts";

const WORKTREE = `${PROJECT}/.dawg/worktrees/fix`;

function request(
  action: EventPayload<"preview.requested">["action"],
  sessionId = "s1",
): EventPayload<"preview.requested"> {
  return {
    sessionId,
    seq: 1,
    time: 1,
    requestId: "r1",
    toolCallId: "c1",
    channel: "ch",
    agent: null,
    action,
  };
}

function setup(layout: Partial<AppState["layout"]> = {}, cwd = PROJECT) {
  const bridge = createFakeBridge({ engine: { serve() {} } });
  const base = initialAppState("/Users/me");
  const state: AppState = {
    ...base,
    ...openSession(makeSummary("s1", { cwd })),
    layout: { ...base.layout, selectedSessionId: "s1", ...layout },
  };
  const showPreview = vi.fn();
  const act = createPreviewRelay({ bridge, getState: () => state, showPreview });
  return { bridge, act, showPreview };
}

describe("the preview relay", () => {
  it("acts on the session's own page, from its worktree", async () => {
    const { bridge, act } = setup({}, WORKTREE);
    const result = await act(request({ kind: "click", ref: "e2" }));
    expect(result.ok).toBe(true);
    expect(bridge.fakePreview.acted).toEqual([
      { sessionId: "s1", folder: WORKTREE, action: { kind: "click", ref: "e2" } },
    ]);
  });

  it("refuses a session the window does not know", async () => {
    const { bridge, act } = setup();
    expect(await act(request({ kind: "snapshot" }, "s9"))).toMatchObject({ ok: false });
    expect(bridge.fakePreview.acted).toEqual([]);
  });

  it("shows the Preview pane when the agent opens a page, unless the dock holds another pane", async () => {
    const closed = setup({ dockOpen: false });
    await closed.act(request({ kind: "navigate", url: "http://localhost:5173/" }));
    expect(closed.showPreview).toHaveBeenCalledTimes(1);
    await closed.act(request({ kind: "snapshot" }));
    expect(closed.showPreview).toHaveBeenCalledTimes(1);

    const files = setup({ dockOpen: true, dockPane: "files" });
    await files.act(request({ kind: "start", server: "web" }));
    expect(files.showPreview).not.toHaveBeenCalled();

    const other = setup({ selectedSessionId: "s2" });
    await other.act(request({ kind: "navigate", url: "http://localhost:5173/" }));
    expect(other.showPreview).not.toHaveBeenCalled();
  });

  it("answers in its own words when main could not act", async () => {
    const { bridge, act } = setup();
    vi.spyOn(bridge.fakePreview.api, "act").mockRejectedValueOnce(new Error("no window"));
    expect(await act(request({ kind: "snapshot" }))).toEqual({
      ok: false,
      note: "The preview could not do that: no window",
      content: null,
      image: null,
      page: null,
      cursor: null,
    });
  });
});

describe("what the preview tools say", () => {
  it("names the activity on the call's line, and the cards' verbs", () => {
    expect(previewActivity({ kind: "click", ref: "e3" })).toBe("Clicking e3 in the preview");
    expect(
      previewActivity({
        kind: "fill",
        fields: [
          { ref: "e1", value: "a" },
          { ref: "e2", value: true },
        ],
      }),
    ).toBe("Filling 2 fields in the preview");
    expect(previewActivity({ kind: "history", go: "reload" })).toBe("Reloading the preview");
    expect(toolVerb("PreviewSnapshot", "running")).toBe("Reading the preview");
    expect(toolVerb("PreviewClick", "success")).toBe("Clicked in the preview");
  });
});
