/**
 * Phase 6, milestone 4: the Dawgs tab's state. The roster from its list and events, the person's
 * order, the forms; and, on the mock engine, what the window keeps when the engine goes away, what
 * it keeps across a launch, and that looking runs nothing.
 */
import {
  type Dawg,
  type DawgStartingRole,
  ErrorCodes,
  type RosterEvent,
  RpcError,
} from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockEngine, type MockEngine } from "../../mock-engine/index.ts";
import { WindowStateSchema } from "../../shared/bridge.ts";
import { connectedStore, stopConnected } from "./__fixtures__/connected.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { HOME } from "./__fixtures__/streams.ts";
import {
  ALL_DAWGS,
  applyList,
  applyRosterEvent,
  changedFields,
  changedGrants,
  type DawgsState,
  emptyForm,
  type GrantStep,
  grantSteps,
  imageKey,
  isFormTouched,
  movedTo,
  NO_DAWGS,
  NO_GRANT_EDITS,
  rosterOrder,
  shownGrants,
  shownSession,
  withEdit,
  withGrantEdit,
  withoutGrantStep,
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
    // A view from a newer dawg-code opens as the chat. (Milestone 15: Jobs is one of this one's.)
    const newer = WindowStateSchema.parse({
      dawgs: { shown: true, dawgId: REX.id, page: "a-view-to-come" },
    });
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

describe("on the fake engine, which records what is sent", () => {
  const REX_ID = "d-rex00000";
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAE=";
  afterEach(() => stopConnected());
  const fake = () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    return engine;
  };

  it("asks again for a picture it could not read once the engine is back, and keeps no blank", async () => {
    const engine = fake();
    engine.dawgs.setPicture({ dawgId: REX_ID, image: PNG });
    let fails = true;
    engine.overrides["dawg.picture"] = (params) => {
      if (fails) throw new RpcError(ErrorCodes.InternalError, "The disk is busy.");
      return engine.dawgs.picture(params.dawgId);
    };
    const { store, bridge } = await connectedStore(engine);
    store.getState().actions.setView("dawgs");
    await vi.waitFor(() => expect(engine.callsOf("dawg.picture")).toHaveLength(1));
    const { picture } = store.getState().dawgs.dawgs[REX_ID] ?? {};
    const key = imageKey(REX_ID, picture?.kind === "image" ? picture.id : undefined);
    // Not taken for "no picture": nothing is kept, and it is not asked again on every change.
    expect(store.getState().dawgs.images[key]).toBeUndefined();
    store.getState().actions.searchDawgs("r");
    expect(engine.callsOf("dawg.picture")).toHaveLength(1);
    fails = false;
    bridge.restartEngine();
    await vi.waitFor(() => expect(store.getState().dawgs.images[key]).toBe(PNG));
  });

  it("keeps what was saved here when a read asked for before it comes back after it", async () => {
    const engine = fake();
    const { store } = await connectedStore(engine);
    const { actions } = store.getState();
    actions.openDawg(REX_ID, "about");
    const limits = () => store.getState().dawgs.details[REX_ID]?.budgets;
    await vi.waitFor(() => expect(limits()).toEqual({}));
    const shown: unknown[] = [];
    store.subscribe(() => shown.push(limits()));
    // Rex moves elsewhere, and is read again: that answer is held until the limit is saved here.
    let holding = true;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.overrides["dawg.get"] = (params) => {
      const answer = {
        ...engine.dawgs.get(params.dawgId),
        grants: engine.dawgGrants.of(params.dawgId),
      };
      return holding ? held.then(() => answer) : answer;
    };
    const reads = engine.callsOf("dawg.get").length;
    engine.dawgs.update({ dawgId: REX_ID, paused: true });
    await vi.waitFor(() => expect(engine.callsOf("dawg.get")).toHaveLength(reads + 1));
    holding = false;
    expect(await actions.setDawgBudgets(REX_ID, { minutesPerDay: 60 })).toBeNull();
    expect(limits()).toEqual({ minutesPerDay: 60 });
    shown.length = 0;
    release();
    await vi.waitFor(() => expect(engine.callsOf("dawg.get").length).toBeGreaterThan(reads + 1));
    await vi.waitFor(() => expect(store.getState().dawgs.dawgs[REX_ID]?.paused).toBe(true));
    expect(limits()).toEqual({ minutesPerDay: 60 });
    expect(shown).not.toContainEqual({});
  });

  it("lets a gone dawg's images go with it", async () => {
    const engine = fake();
    engine.dawgs.setPicture({ dawgId: REX_ID, image: PNG });
    const { store } = await connectedStore(engine);
    store.getState().actions.setView("dawgs");
    await vi.waitFor(() => expect(Object.values(store.getState().dawgs.images)).toEqual([PNG]));
    await store.getState().actions.deleteDawg(REX_ID);
    expect(store.getState().dawgs.images).toEqual({});
  });

  it("keeps the place of a dawg in the Trash when the order changes", async () => {
    const engine = fake();
    const { store } = await connectedStore(engine);
    const gone = "d-gone0000";
    const order = [REX_ID, gone, "d-scout000", "d-biscuit0", "d-moose000", "d-juniper0"];
    store.setState({ dawgs: { ...store.getState().dawgs, order } });
    await store.getState().actions.moveDawg("d-juniper0", 0);
    expect(engine.callsOf("dawg.setSettings").at(-1)?.order).toEqual([
      "d-juniper0",
      gone,
      REX_ID,
      "d-scout000",
      "d-biscuit0",
      "d-moose000",
    ]);
  });

  it("makes a copy from the dawg it copies, sending only what was changed on top", async () => {
    const engine = fake();
    const { store } = await connectedStore(engine);
    const { actions } = store.getState();
    const from = { kind: "dawg", dawgId: REX_ID } as const;
    await actions.newDawg(from);
    actions.changeNewDawg({ name: "Rexie" });
    await actions.makeDawg();
    const [plain] = engine.callsOf("dawg.create");
    expect(plain).toMatchObject({ name: "Rexie", from });
    for (const field of ["role", "description", "instructions", "tools", "skills"]) {
      expect(plain).not.toHaveProperty(field);
    }
    await actions.newDawg(from);
    actions.changeNewDawg({ name: "Rexo", role: "Organiser" });
    await actions.makeDawg();
    const changed = engine.callsOf("dawg.create").at(-1);
    expect(changed).toMatchObject({ name: "Rexo", from, role: "Organiser" });
    expect(changed).not.toHaveProperty("description");
  });

  it("asks about deleting for good when the Trash cannot take a dawg, and does so when told", async () => {
    const engine = fake();
    engine.overrides["dawg.delete"] = (params) => {
      if (params.forGood !== true) {
        throw new RpcError(
          ErrorCodes.InvalidState,
          "The Trash could not take Rex, so nothing was deleted.",
          {
            notTrashed: true,
          },
        );
      }
      return engine.dawgs.delete(params.dawgId);
    };
    const { store } = await connectedStore(engine);
    const { actions } = store.getState();
    expect(await actions.deleteDawg(REX_ID)).toBe(false);
    expect(store.getState().dawgs.forGood).toBe(REX_ID);
    expect(store.getState().notices).toEqual([]);
    expect(REX_ID in store.getState().dawgs.dawgs).toBe(true);
    actions.keepDawg();
    expect(store.getState().dawgs.forGood).toBeNull();
    expect(await actions.deleteDawg(REX_ID, { forGood: true })).toBe(true);
    expect(engine.callsOf("dawg.delete").at(-1)).toEqual({ dawgId: REX_ID, forGood: true });
    expect(REX_ID in store.getState().dawgs.dawgs).toBe(false);
  });

  it("looks again when a delete had no answer, before saying it went or did not", async () => {
    const engine = fake();
    let deletes = true;
    engine.overrides["dawg.delete"] = (params) => {
      if (deletes) engine.dawgs.delete(params.dawgId);
      throw new RpcError(ErrorCodes.RequestTimeout, "No answer.");
    };
    const { store } = await connectedStore(engine);
    const { actions } = store.getState();
    expect(await actions.deleteDawg(REX_ID)).toBe(true);
    expect(store.getState().notices).toEqual([]);
    deletes = false;
    expect(await actions.deleteDawg("d-scout000")).toBe(false);
    expect(store.getState().notices.map(({ text }) => text)).toEqual([
      "There was no answer about deleting Scout, and it is still here. Try again in a moment.",
    ]);
    // When looking gets no answer either, it says neither.
    engine.overrides["dawg.get"] = () => {
      throw new RpcError(ErrorCodes.RequestTimeout, "No answer.");
    };
    expect(await actions.deleteDawg("d-moose000")).toBe(false);
    expect(store.getState().notices.map(({ text }) => text)).toContain(
      "There was no answer about deleting Moose. Look for it in a moment before trying again.",
    );
  });
});

describe("grants in About", () => {
  const BASE = {
    folders: [
      { path: "/Users/me/code/tally", access: "read" as const, broken: null },
      { path: "/Users/me/notes", access: "write" as const, broken: null },
    ],
    hosts: ["docs.python.org"],
    mcp: ["github"],
  };

  it("shows the engine's grants with what was changed here, and sends only that", () => {
    let edits = withGrantEdit(undefined, {
      section: "folders",
      path: "/Users/me/code/tally",
      access: "write",
    });
    edits = withGrantEdit(edits, { section: "folders", path: "/Users/me/notes", access: null });
    edits = withGrantEdit(edits, { section: "folders", path: "/Users/me/new", access: "read" });
    edits = withGrantEdit(edits, { section: "hosts", host: "docs.python.org", on: false });
    edits = withGrantEdit(edits, { section: "hosts", host: "example.com", on: true });
    edits = withGrantEdit(edits, { section: "mcp", server: "linear", on: true });
    const grants = edits.grants ?? NO_GRANT_EDITS;
    expect(shownGrants(BASE, grants)).toEqual({
      folders: [
        { path: "/Users/me/code/tally", access: "write", broken: null },
        { path: "/Users/me/new", access: "read", broken: null },
      ],
      hosts: ["example.com"],
      mcp: ["github", "linear"],
    });
    expect(grantSteps(BASE, grants)).toEqual([
      {
        section: "folders",
        op: "grant",
        grant: { kind: "folder", path: "/Users/me/code/tally", write: true },
      },
      { section: "folders", op: "revoke", grant: { kind: "folder", path: "/Users/me/notes" } },
      { section: "folders", op: "grant", grant: { kind: "folder", path: "/Users/me/new" } },
      { section: "hosts", op: "revoke", grant: { kind: "host", host: "docs.python.org" } },
      { section: "hosts", op: "grant", grant: { kind: "host", host: "example.com" } },
      { section: "mcp", op: "grant", grant: { kind: "mcp", server: "linear" } },
    ]);
    // Writing taken from a folder keeps reading it.
    const fewer = withGrantEdit(undefined, {
      section: "folders",
      path: "/Users/me/notes",
      access: "read",
    });
    expect(grantSteps(BASE, fewer.grants ?? NO_GRANT_EDITS)).toEqual([
      {
        section: "folders",
        op: "revoke",
        grant: { kind: "folder", path: "/Users/me/notes", write: true },
      },
    ]);
    // What the engine already has, from elsewhere, is not sent again.
    const same = withGrantEdit(undefined, { section: "hosts", host: "docs.python.org", on: true });
    expect(grantSteps(BASE, same.grants ?? NO_GRANT_EDITS)).toEqual([]);
  });

  it("forgets a step once the engine took it, whatever name it keeps the grant under", () => {
    const edits = withGrantEdit(undefined, { section: "folders", path: "/var/x", access: "read" });
    const [step] = grantSteps({ folders: [], hosts: [], mcp: [] }, edits.grants ?? NO_GRANT_EDITS);
    expect(step).toBeDefined();
    const left = withoutGrantStep(edits.grants ?? NO_GRANT_EDITS, step as GrantStep);
    // The engine keeps it as /private/var/x: nothing is left to send, and it shows once.
    const kept = {
      folders: [{ path: "/private/var/x", access: "read" as const, broken: null }],
      hosts: [],
      mcp: [],
    };
    expect(grantSteps(kept, left)).toEqual([]);
    expect(shownGrants(kept, left).folders).toHaveLength(1);
  });

  it("lets a refusal go once its section is changed", () => {
    const refused = {
      ...withGrantEdit(undefined, { section: "hosts", host: "localhost", on: true }),
      grantRefusal: { section: "hosts" as const, message: "That is this Mac." },
    };
    expect(withGrantEdit(refused, { section: "mcp", server: "x", on: true }).grantRefusal).toEqual(
      refused.grantRefusal,
    );
    expect(
      withGrantEdit(refused, { section: "hosts", host: "localhost", on: false }).grantRefusal,
    ).toBeNull();
  });
});

describe("grants on the fake engine", () => {
  const REX_ID = "d-rex00000";
  afterEach(() => stopConnected());

  it("saves what was changed, and a refusal stays at its section with the rest kept", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const { store } = await connectedStore(engine);
    const { actions } = store.getState();
    actions.openDawg(REX_ID, "about");
    await vi.waitFor(() => expect(store.getState().dawgs.details[REX_ID]?.grants).toBeTruthy());
    expect(store.getState().dawgs.details[REX_ID]?.grants?.mcp).toEqual(["github"]);
    actions.editDawgGrant(REX_ID, { section: "mcp", server: "github", on: false });
    actions.editDawgGrant(REX_ID, { section: "hosts", host: "localhost", on: true });
    await actions.saveDawg(REX_ID);
    expect(engine.callsOf("dawg.revoke")).toEqual([
      { dawgId: REX_ID, grant: { kind: "mcp", server: "github" } },
    ]);
    const edits = store.getState().dawgs.edits[REX_ID];
    expect(edits?.grantRefusal).toMatchObject({ section: "hosts" });
    expect(store.getState().dawgs.details[REX_ID]?.grants?.mcp).toEqual([]);
    // What was refused is still there to change; what went through is not sent again.
    expect(changedGrants(store.getState().dawgs, REX_ID)).toEqual([
      { section: "hosts", op: "grant", grant: { kind: "host", host: "localhost" } },
    ]);
    actions.editDawgGrant(REX_ID, { section: "hosts", host: "localhost", on: false });
    actions.editDawgGrant(REX_ID, { section: "hosts", host: "example.com", on: true });
    await actions.saveDawg(REX_ID);
    expect(store.getState().dawgs.details[REX_ID]?.grants?.hosts).toEqual(["example.com"]);
    expect(store.getState().dawgs.edits[REX_ID]).toBeUndefined();
  });
});
