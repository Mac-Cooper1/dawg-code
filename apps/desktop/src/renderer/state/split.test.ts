import { afterEach, describe, expect, it, vi } from "vitest";
import { WindowStateSchema } from "../../shared/bridge.ts";
import { createFakeBridge, type FakeBridge } from "./__fixtures__/fake-bridge.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { fullTurn } from "./__fixtures__/scenarios.ts";
import { createStream } from "./__fixtures__/streams.ts";
import {
  closeSide,
  focusSide,
  openBeside,
  pruneSplit,
  restoreSplit,
  SPLIT_RATIO,
  type SplitLayout,
  savedSplitOf,
  selectInLayout,
  setRatio,
  swapSides,
  visibleSessionIds,
} from "./split.ts";
import { type AppStoreApi, createAppStore, initialAppState } from "./store.ts";
import type { Layout } from "./types.ts";
import { applyWindowState, windowStateOf } from "./window-state.ts";

const BASE: Layout = initialAppState("/Users/you").layout;

function single(id: string | null): Layout {
  return { ...BASE, selectedSessionId: id, split: null };
}

function split(left: string, right: string, focused: "left" | "right" = "left"): Layout {
  const layout: SplitLayout = { left, right, focused, ratio: SPLIT_RATIO.default };
  return { ...BASE, split: layout, selectedSessionId: layout[focused] };
}

/** The invariant: while split, the selection is the focused side's session. */
function checked(layout: Layout): Layout {
  if (layout.split) {
    expect(layout.selectedSessionId).toBe(layout.split[layout.split.focused]);
    expect(layout.split.left).not.toBe(layout.split.right);
  }
  return layout;
}

describe("opening a session beside another", () => {
  it("puts it on the right of the one that shows, with focus", () => {
    const layout = checked(openBeside(single("a"), "b"));
    expect(layout.split).toEqual({ left: "a", right: "b", focused: "right", ratio: 0.5 });
    expect(layout.selectedSessionId).toBe("b");
    expect(visibleSessionIds(layout)).toEqual(["a", "b"]);
  });

  it("puts it on the side asked for", () => {
    const layout = checked(openBeside(single("a"), "b", "left"));
    expect(layout.split).toMatchObject({ left: "b", right: "a", focused: "left" });
  });

  it("just selects it when nothing shows, and does nothing beside itself", () => {
    expect(openBeside(single(null), "b")).toMatchObject({ split: null, selectedSessionId: "b" });
    const same = single("a");
    expect(openBeside(same, "a")).toBe(same);
  });

  it("replaces the side without focus in a split window", () => {
    const layout = checked(openBeside(split("a", "b", "left"), "c"));
    expect(layout.split).toMatchObject({ left: "a", right: "c", focused: "right" });
  });

  it("moves a session that already shows to the side asked for, swapping", () => {
    const layout = checked(openBeside(split("a", "b", "left"), "a", "right"));
    expect(layout.split).toMatchObject({ left: "b", right: "a", focused: "right" });
    const focusOnly = checked(openBeside(split("a", "b", "left"), "b", "right"));
    expect(focusOnly.split).toMatchObject({ left: "a", right: "b", focused: "right" });
  });
});

describe("a split window", () => {
  it("closes a side: the other becomes the only session", () => {
    expect(closeSide(split("a", "b", "right"))).toMatchObject({
      split: null,
      selectedSessionId: "a",
    });
    expect(closeSide(split("a", "b", "right"), "left")).toMatchObject({
      split: null,
      selectedSessionId: "b",
    });
    const one = single("a");
    expect(closeSide(one)).toBe(one);
  });

  it("swaps the sides, focus staying with its session and the divider mirrored", () => {
    const layout = checked(swapSides(setRatio(split("a", "b", "left"), 0.3)));
    expect(layout.split).toEqual({ left: "b", right: "a", focused: "right", ratio: 0.7 });
  });

  it("moves focus between the sides", () => {
    const layout = checked(focusSide(split("a", "b", "left"), "right"));
    expect(layout.selectedSessionId).toBe("b");
    expect(focusSide(layout, "right")).toBe(layout);
  });

  it("keeps the divider within its limits", () => {
    expect(setRatio(split("a", "b"), 0.1).split?.ratio).toBe(SPLIT_RATIO.min);
    expect(setRatio(split("a", "b"), 0.9).split?.ratio).toBe(SPLIT_RATIO.max);
    expect(setRatio(split("a", "b"), Number.NaN).split?.ratio).toBe(SPLIT_RATIO.default);
  });

  it("selects within the split: a side's session takes focus, another replaces the focused one", () => {
    expect(checked(selectInLayout(split("a", "b", "left"), "b")).split?.focused).toBe("right");
    const replaced = checked(selectInLayout(split("a", "b", "left"), "c"));
    expect(replaced.split).toMatchObject({ left: "c", right: "b", focused: "left" });
    expect(selectInLayout(split("a", "b"), null)).toMatchObject({
      split: null,
      selectedSessionId: null,
    });
    expect(selectInLayout(single("a"), "c")).toMatchObject({ split: null, selectedSessionId: "c" });
  });

  it("closes the side of a session that is gone", () => {
    const layout = split("a", "b", "left");
    expect(pruneSplit(layout, () => true)).toBe(layout);
    expect(pruneSplit(layout, (id) => id !== "a")).toMatchObject({
      split: null,
      selectedSessionId: "b",
    });
    expect(pruneSplit(layout, (id) => id !== "b")).toMatchObject({
      split: null,
      selectedSessionId: "a",
    });
    expect(pruneSplit(layout, () => false).split).toBeNull();
  });
});

describe("remembering the split", () => {
  it("saves and restores the sessions, the focused side and the divider", () => {
    const layout = setRatio(split("a", "b", "right"), 0.62);
    const saved = WindowStateSchema.parse(
      windowStateOf({ layout, ui: initialAppState("/Users/you").ui }),
    );
    expect(saved.split).toEqual({ left: "a", right: "b", focused: "right", ratio: 0.62 });
    const restored = applyWindowState(initialAppState("/Users/you"), saved).layout;
    expect(restored.split).toEqual(layout.split);
    expect(restored.selectedSessionId).toBe("b");
  });

  it("shows a selection saved by itself since, as main saves a notification's session", () => {
    const saved = WindowStateSchema.parse({
      selectedSessionId: "a",
      split: { left: "a", right: "b", focused: "right", ratio: 0.5 },
    });
    expect(applyWindowState(initialAppState("/Users/you"), saved).layout).toMatchObject({
      split: { left: "a", right: "b", focused: "left" },
      selectedSessionId: "a",
    });
    const other = WindowStateSchema.parse({ ...saved, selectedSessionId: "c" });
    expect(applyWindowState(initialAppState("/Users/you"), other).layout).toMatchObject({
      split: { left: "a", right: "c", focused: "right" },
      selectedSessionId: "c",
    });
  });

  it("loads window state saved before split view, and refuses one it cannot show", () => {
    expect(WindowStateSchema.parse({ selectedSessionId: "a" }).split).toBeNull();
    expect(
      windowStateOf({ layout: single("a"), ui: initialAppState("/Users/you").ui }).split,
    ).toBeNull();
    expect(restoreSplit({ left: "a", right: "a", focused: "left", ratio: 0.5 })).toBeNull();
    expect(savedSplitOf(null)).toBeNull();
    // Out of bounds, the field falls back to its default as the file loads in main.
    expect(
      WindowStateSchema.shape.split.safeParse({
        left: "a",
        right: "b",
        focused: "left",
        ratio: 0.9,
      }).success,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// In the store, against the fake engine
// ---------------------------------------------------------------------------------------------

interface Harness {
  engine: FakeEngine;
  bridge: FakeBridge;
  store: AppStoreApi;
}

const harnesses: Harness[] = [];

afterEach(() => {
  for (const { store, bridge } of harnesses.splice(0)) {
    store.getState().actions.stop();
    bridge.close();
  }
});

function withHistory(engine: FakeEngine, id: string, lastActivityAt: number): void {
  engine.addSession(id, { title: id.toUpperCase(), lastActivityAt });
  const stream = createStream(id);
  fullTurn(stream);
  engine.emitAll(id, stream.events);
}

async function launch(
  engine: FakeEngine,
  windowState: Parameters<typeof createFakeBridge>[0]["windowState"] = {},
): Promise<Harness> {
  const bridge = createFakeBridge({ engine, windowState });
  const store = createAppStore({ bridge });
  const harness = { engine, bridge, store };
  harnesses.push(harness);
  await store.getState().actions.start();
  return harness;
}

function engineWith(...ids: string[]): FakeEngine {
  const engine = new FakeEngine();
  ids.forEach((id, index) => {
    withHistory(engine, id, Date.now() - index * 1000);
  });
  return engine;
}

describe("split view in the store", () => {
  it("comes back after a restart with both sessions open, the focused side selected", async () => {
    const engine = engineWith("a", "b", "c");
    const harness = await launch(engine, {
      selectedSessionId: "b",
      split: { left: "a", right: "b", focused: "right", ratio: 0.4 },
    });
    const state = harness.store.getState();
    expect(state.layout.split).toEqual({ left: "a", right: "b", focused: "right", ratio: 0.4 });
    expect(state.layout.selectedSessionId).toBe("b");
    await vi.waitFor(() => {
      expect(harness.store.getState().sessions.a?.loaded).toBe(true);
      expect(harness.store.getState().sessions.b?.loaded).toBe(true);
    });
    // Both sides are on screen: both sessions count as seen.
    const after = harness.store.getState();
    expect(after.ui.seenSeq.a).toBe(engine.session("a").summary.lastSeq);
    expect(after.ui.seenSeq.b).toBe(engine.session("b").summary.lastSeq);
  });

  it("drops a saved side whose session has gone", async () => {
    const harness = await launch(engineWith("a", "c"), {
      selectedSessionId: "gone",
      split: { left: "a", right: "gone", focused: "right", ratio: 0.5 },
    });
    await vi.waitFor(() => expect(harness.store.getState().layout.split).toBeNull());
    expect(harness.store.getState().layout.selectedSessionId).toBe("a");
  });

  it("opens, moves focus, swaps, saves and closes", async () => {
    const harness = await launch(engineWith("a", "b", "c"), { selectedSessionId: "a" });
    const { actions } = harness.store.getState();
    actions.openBeside("b");
    expect(harness.store.getState().layout.split).toMatchObject({ left: "a", right: "b" });
    await vi.waitFor(() => expect(harness.store.getState().sessions.b?.loaded).toBe(true));
    actions.focusSplitSide("left");
    expect(harness.store.getState().layout.selectedSessionId).toBe("a");
    actions.swapSplitSides();
    actions.setSplitRatio(0.7);
    expect(harness.store.getState().layout.split).toEqual({
      left: "b",
      right: "a",
      focused: "right",
      ratio: 0.7,
    });
    await vi.waitFor(() =>
      expect(harness.bridge.saved.at(-1)?.split).toEqual({
        left: "b",
        right: "a",
        focused: "right",
        ratio: 0.7,
      }),
    );
    actions.closeSplitSide();
    expect(harness.store.getState().layout).toMatchObject({ split: null, selectedSessionId: "b" });
  });

  it("closes the side of a session deleted or archived elsewhere", async () => {
    const engine = engineWith("a", "b", "c");
    const harness = await launch(engine, {
      selectedSessionId: "a",
      split: { left: "a", right: "b", focused: "left", ratio: 0.5 },
    });
    await vi.waitFor(() => expect(harness.store.getState().sessions.b?.loaded).toBe(true));
    engine.deleteSession("b");
    await vi.waitFor(() => expect(harness.store.getState().layout.split).toBeNull());
    expect(harness.store.getState().layout.selectedSessionId).toBe("a");

    harness.store.getState().actions.openBeside("c", "left");
    expect(harness.store.getState().layout.split).toMatchObject({ left: "c", right: "a" });
    await harness.store.getState().actions.archiveSession("c");
    await vi.waitFor(() => expect(harness.store.getState().layout.split).toBeNull());
    expect(harness.store.getState().layout.selectedSessionId).toBe("a");
  });
});
