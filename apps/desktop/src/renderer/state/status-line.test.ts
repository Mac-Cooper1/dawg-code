/**
 * The status line in the store (round 5): a snapshot's, then each `statusLine.updated`, reaching
 * the composer's view model; none when the engine sends none.
 */
import type { StatusLine } from "@dawg/protocol";
import { describe, expect, it } from "vitest";
import {
  applyLive,
  createStream,
  HOME,
  makeSummary,
  openSession,
  T0,
} from "./__fixtures__/streams.ts";
import { selectComposer } from "./selectors.ts";
import { initialAppState } from "./store.ts";
import type { AppActions, AppStore, EngineSlice } from "./types.ts";

const LINE: StatusLine = {
  command: "~/.dawg/statusline.sh",
  source: { path: `${HOME}/.dawg/settings.json`, origin: "dawg", scope: "user" },
  padding: 0,
  lines: ["\u001b[32mmain\u001b[0m · 12%"],
  problem: null,
  needsApproval: false,
  updatedAt: T0,
};

function store(slice: EngineSlice): AppStore {
  return {
    ...initialAppState(HOME),
    ...slice,
    resolvedTheme: "dark",
    actions: {} as AppActions,
  };
}

describe("the status line", () => {
  it("starts with the snapshot's and follows statusLine.updated", () => {
    const opened = openSession(makeSummary("s1"), { statusLine: LINE });
    expect(opened.sessions.s1?.statusLine).toEqual(LINE);
    expect(selectComposer(store(opened), "s1")?.statusLine).toEqual(LINE);

    const stream = createStream("s1");
    const waiting = {
      ...LINE,
      lines: [],
      problem: "It waits for your approval.",
      needsApproval: true,
    };
    stream.emit("statusLine.updated", { statusLine: waiting });
    stream.emit("statusLine.updated", { statusLine: null });
    const [first, second] = stream.events;
    if (!first || !second) throw new Error("no events");
    const updated = applyLive(opened, [first]);
    expect(selectComposer(store(updated), "s1")?.statusLine?.needsApproval).toBe(true);
    expect(applyLive(updated, [second]).sessions.s1?.statusLine).toBeNull();
  });

  it("is none for an engine that sends none", () => {
    const opened = openSession(makeSummary("s1"));
    expect(opened.sessions.s1?.statusLine).toBeNull();
    expect(selectComposer(store(opened), "s1")?.statusLine).toBeNull();
  });
});
