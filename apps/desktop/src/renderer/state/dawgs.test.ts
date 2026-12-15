/**
 * Phase 6, milestone 4: the Dawgs tab's state. The roster from its list and events, the person's
 * order, the forms; and, on the mock engine, what the window keeps when the engine goes away, what
 * it keeps across a launch, and that looking runs nothing.
 */
import type { Dawg, DawgStartingRole, RosterEvent } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockEngine, type MockEngine } from "../../mock-engine/index.ts";
import { WindowStateSchema } from "../../shared/bridge.ts";
import { connectedStore, stopConnected } from "./__fixtures__/connected.ts";
import { HOME } from "./__fixtures__/streams.ts";
import {
  ALL_DAWGS,
  applyList,
  applyRosterEvent,
  changedFields,
  type DawgsState,
  emptyForm,
  isFormTouched,
  movedTo,
  NO_DAWGS,
  rosterOrder,
  shownSession,
  withEdit,
  withStartingRole,
} from "./dawgs.ts";
import { initialAppState } from "./store.ts";
import { applyWindowState, windowStateOf } from "./window-state.ts";

const T = 1_700_000_000_000;

function dawg(id: string, name: string, more: Partial<Dawg> = {}): Dawg {
  return {
    id,
    handle: name.toLowerCase(),
    name,
    role: "Lead",
    description: "Leads.",
    picture: { kind: "drawing", drawing: "shepherd", color: "orange" },
    state: "resting",
    stateDetail: null,
    mode: "default",
    tools: "all",
    skills: "all",
    model: null,
    effort: null,
    paused: false,
    createdAt: T,
    updatedAt: T,
    ...more,
  };
}

const REX = dawg("d-rex00000", "Rex");
const SCOUT = dawg("d-scout000", "Scout", {
  role: "Researcher",
  picture: { kind: "drawing", drawing: "hound", color: "blue" },
});

const listed = (dawgs: Dawg[], lastSeqs: Record<string, number> = {}): DawgsState =>
  applyList(NO_DAWGS, { dawgs, unreadable: [], lastSeqs });

const updated = (one: Dawg, seq: number): RosterEvent => ({
  event: "dawg.updated",
  payload: { dawgId: one.id, seq, time: T, dawg: one, unreadable: null },
});

describe("the roster", () => {
  it("takes what a newer event says, and leaves an event older than the list", () => {
    const state = listed([REX], { [REX.id]: 3 });
    expect(applyRosterEvent(state, updated({ ...REX, name: "Old" }, 3))).toBe(state);
    const next = applyRosterEvent(state, updated({ ...REX, state: "working" }, 4));
    expect(next.dawgs[REX.id]?.state).toBe("working");
    expect(applyRosterEvent(next, updated(SCOUT, 1)).made).toEqual([REX.id, SCOUT.id]);
    const gone = applyRosterEvent(next, {
      event: "dawg.removed",
      payload: { dawgId: REX.id, seq: 5, time: T },
    });
    expect(gone.dawgs).toEqual({});
    expect(gone.made).toEqual([]);
  });

  it("keeps the person's order, with those it does not name after it, and none twice", () => {
    const made = ["a", "b", "c", "d"];
    expect(rosterOrder({ made, order: ["c", "gone", "a"] })).toEqual(["c", "a", "b", "d"]);
    expect(movedTo(["a", "b", "c", "d"], "d", 1)).toEqual(["a", "d", "b", "c"]);
    expect(movedTo(["a", "b", "c", "d"], "a", 99)).toEqual(["b", "c", "d", "a"]);
    expect(movedTo(["a", "b", "c", "d"], "c", -3)).toEqual(["c", "a", "b", "d"]);
  });

  it("does not move a row when a dawg's state changes", () => {
    const state = { ...listed([REX, SCOUT]), order: [SCOUT.id, REX.id] };
    const working = applyRosterEvent(state, updated({ ...REX, state: "needs-you" }, 1));
    expect(rosterOrder(working)).toEqual([SCOUT.id, REX.id]);
  });
});

describe("the form for a new dawg", () => {
  const PLANNER: DawgStartingRole = {
    id: "planner",
    role: "Planner",
    description: "Plans.",
    instructions: "Plan.\n",
    tools: ["Read", "Write", "Edit"],
    picture: { kind: "drawing", drawing: "poodle", color: "pink" },
    names: ["Hazel", "Otis", "June"],
  };

  it("brings the role's drawing, its colour while it is free, and a name that is free", () => {
    const state = listed([dawg("d-hazel000", "Hazel")]);
    const form = withStartingRole(state, emptyForm(state), PLANNER);
    expect(form).toMatchObject({
      name: "Otis",
      role: "Planner",
      picture: { kind: "drawing", drawing: "poodle", color: "pink" },
    });
    const pinkTaken = listed([
      dawg("d-pink0000", "Pip", { picture: { kind: "drawing", drawing: "husky", color: "pink" } }),
    ]);
    expect(withStartingRole(pinkTaken, emptyForm(pinkTaken), PLANNER).picture).toMatchObject({
      drawing: "poodle",
      color: "blue",
    });
  });

  it("keeps a name the person typed, and knows when there is something to lose", () => {
    const state = listed([]);
    const typed = { ...emptyForm(state), name: "Pip" };
    expect(withStartingRole(state, typed, PLANNER).name).toBe("Pip");
    expect(isFormTouched(emptyForm(state))).toBe(false);
    expect(isFormTouched(withStartingRole(state, emptyForm(state), PLANNER))).toBe(true);
  });
});

describe("a change in About", () => {
  it("is what differs from the dawg as it is now, and a refusal goes once its field changes", () => {
    let state: DawgsState = {
      ...listed([REX]),
      details: { [REX.id]: { instructions: "Lead.", problem: null } },
    };
    const refusal = { field: "role" as const, message: "The role is empty." };
    state = {
      ...state,
      edits: { [REX.id]: { ...withEdit(undefined, { role: "", name: "Rex" }), refusal } },
    };
    // The name is as it was: nothing to send for it.
    expect(changedFields(state, REX.id)).toEqual({ role: "" });
    const edits = withEdit(state.edits[REX.id], { name: "Rexy" });
    expect(edits.refusal).toBe(refusal);
    expect(withEdit(edits, { role: "Lead" }).refusal).toBeNull();
  });
});

describe("the window", () => {
  it("remembers the dawg and its view between launches, and an older file reads without it", () => {
    const base = initialAppState(HOME);
    const place = { kind: "dawg", dawgId: REX.id, page: "about", chatId: null } as const;
    const state = {
      ...base,
      layout: {
        ...base.layout,
        view: "dawgs" as const,
        back: "dawgs" as const,
        dawgs: { place, search: "x" },
      },
    };
    const saved = WindowStateSchema.parse(JSON.parse(JSON.stringify(windowStateOf(state))));
    expect(saved.dawgs).toMatchObject({ shown: true, dawgId: REX.id, page: "about" });
    const back = applyWindowState(initialAppState(HOME), saved);
    expect(back.layout).toMatchObject({ view: "dawgs", dawgs: { place, search: "" } });
    const older = WindowStateSchema.parse({ sidebarOpen: true });
    expect(applyWindowState(initialAppState(HOME), older).layout).toMatchObject({
      view: "sessions",
      dawgs: ALL_DAWGS,
    });
    // A view from a newer dawg-code opens as the chat.
    const newer = WindowStateSchema.parse({ dawgs: { shown: true, dawgId: REX.id, page: "jobs" } });
    expect(applyWindowState(initialAppState(HOME), newer).layout.dawgs.place).toMatchObject({
      page: "chat",
    });
  });

  it("follows the chat on the Dawgs side, and the session on the other", () => {
    const { layout } = initialAppState(HOME);
    const place = { kind: "dawg", dawgId: REX.id, page: "chat", chatId: "chat-1" } as const;
    const both = { ...layout, selectedSessionId: "s1", dawgs: { place, search: "" } };
    expect(shownSession({ ...both, view: "sessions", back: "sessions" })).toBe("s1");
    expect(shownSession({ ...both, view: "dawgs", back: "dawgs" })).toBe("chat-1");
    expect(shownSession({ ...both, view: "settings", back: "dawgs" })).toBe("chat-1");
    const about = { ...place, page: "about" } as const;
    expect(
      shownSession({ ...both, view: "dawgs", back: "dawgs", dawgs: { place: about, search: "" } }),
    ).toBeNull();
  });
});

describe("on the mock engine", () => {
  const engines: MockEngine[] = [];
  afterEach(() => {
    stopConnected();
    for (const engine of engines.splice(0)) engine.dispose();
  });
  const engine = () => {
    const made = createMockEngine({
      homeDir: HOME,
      speed: Number.POSITIVE_INFINITY,
      dawgs: "five",
    });
    engines.push(made);
    return made;
  };

  it("watches the roster from the start, whichever side shows, and opens no chat by looking", async () => {
    const { store } = await connectedStore(engine());
    expect(store.getState().layout.view).toBe("sessions");
    expect(Object.keys(store.getState().dawgs.dawgs)).toHaveLength(5);
    store.getState().actions.setView("dawgs");
    store.getState().actions.openDawg(REX.id, "about");
    await vi.waitFor(() => expect(store.getState().dawgs.details[REX.id]).toBeDefined());
    expect(Object.values(store.getState().sessions).filter((s) => s.summary.dawg)).toEqual([]);
  });

  it("says an engine's refusal to delete in its own words", async () => {
    const shared = engine();
    const { store } = await connectedStore(shared);
    const { store: other } = await connectedStore(shared);
    // Gone already, by another window's hand.
    await other.getState().actions.deleteDawg("d-moose000");
    expect(await store.getState().actions.deleteDawg("d-moose000")).toBe(false);
    const [said] = store.getState().notices.map(({ text }) => text);
    expect(said).toBeDefined();
    expect(said).not.toMatch(/was not deleted:/);
  });

  it("shows a change made elsewhere at once", async () => {
    const shared = engine();
    const { store } = await connectedStore(shared);
    const { store: other } = await connectedStore(shared);
    await other.getState().actions.setDawgPaused("d-moose000", true);
    await vi.waitFor(() =>
      expect(store.getState().dawgs.dawgs["d-moose000"]?.state).toBe("paused"),
    );
  });

  it("keeps the dawg, its view and what was typed when the engine goes and comes back", async () => {
    const { store, bridge } = await connectedStore(engine());
    const { actions } = store.getState();
    actions.openDawg(REX.id, "about");
    await vi.waitFor(() => expect(store.getState().dawgs.details[REX.id]).toBeDefined());
    actions.editDawg(REX.id, { role: "Organiser" });
    await actions.newDawg({ kind: "startingRole", id: "planner" });
    actions.changeNewDawg({ description: "Plans the week." });
    actions.openDawg(REX.id, "about");
    bridge.restartEngine("The engine host exited (code 1)");
    await vi.waitFor(() => expect(store.getState().connection.phase).toBe("ready"));
    await vi.waitFor(() => expect(store.getState().dawgs.phase).toBe("ready"));
    const state = store.getState();
    expect(state.layout.dawgs.place).toMatchObject({ kind: "dawg", dawgId: REX.id, page: "about" });
    expect(state.dawgs.edits[REX.id]?.fields).toEqual({ role: "Organiser" });
    expect(state.dawgs.form).toMatchObject({ name: "Hazel", description: "Plans the week." });
  });
});
