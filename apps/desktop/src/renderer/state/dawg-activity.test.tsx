/**
 * Phase 6, milestone 13 (review): the window's half of reports and "Pause all", on the real store:
 * "Pause all" that cannot be changed is said; Dawgs settings that cannot be read are known, and a
 * change another process made is followed; a report shows as read only while the person can see
 * it or opened it; a dawg deleted is muted no longer.
 */
import { RpcError } from "@dawg/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockEngine, type MockEngine } from "../../mock-engine/index.ts";
import { connectedStore, stopConnected } from "./__fixtures__/connected.ts";
import { FakeEngine } from "./__fixtures__/fake-engine.ts";
import { HOME } from "./__fixtures__/streams.ts";

const REX = "d-rex00000";
const MOOSE = "d-moose000";

const engines: MockEngine[] = [];
afterEach(() => {
  stopConnected();
  for (const engine of engines.splice(0)) engine.dispose();
  vi.restoreAllMocks();
});

function alone(): MockEngine {
  const engine = createMockEngine({
    homeDir: HOME,
    speed: Number.POSITIVE_INFINITY,
    dawgs: "alone",
  });
  engines.push(engine);
  return engine;
}

describe("Pause all that cannot be changed (review)", () => {
  it("is said in a notice, wherever it was asked from, and flips back", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    engine.overrides["dawg.setSettings"] = () => {
      throw new RpcError(-32002, "The Dawgs settings cannot be read just now.");
    };
    const { store } = await connectedStore(engine);
    const refused = await store.getState().actions.setPauseAll(true);
    expect(refused).toContain("cannot be read just now");
    expect(store.getState().dawgs.activity.pauseAll).toBe(false);
    expect(store.getState().notices.map(({ text }) => text)).toContainEqual(
      expect.stringContaining("“Pause all” could not be changed."),
    );
  });

  it("knows the Dawgs settings cannot be read, which holds every run back", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    engine.overrides["dawg.settings"] = () => ({
      settings: { order: [], pauseAll: false },
      problem: "Its “pauseAll” or “budgets” is not what Dawg Code writes.",
    });
    const { store } = await connectedStore(engine);
    expect(store.getState().dawgs.activity.settingsProblem).toBe(
      "Its “pauseAll” or “budgets” is not what Dawg Code writes.",
    );
  });
});

describe("a change another process made (review)", () => {
  it("is followed: the settings are read again when the window comes forward", async () => {
    const engine = alone();
    const { store } = await connectedStore(engine);
    expect(store.getState().dawgs.activity.pauseAll).toBe(false);
    // Another window, or another dawg-code, turns it on.
    const { store: other } = await connectedStore(engine);
    await other.getState().actions.setPauseAll(true);
    globalThis.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(store.getState().dawgs.activity.pauseAll).toBe(true));
  });
});

describe("a report shown while nobody looks (review)", () => {
  it("stays unread until the person can see it, and is read when they open it", async () => {
    const engine = alone();
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { store } = await connectedStore(engine);
    const { actions } = store.getState();
    actions.openDawg(MOOSE, "activity");
    await vi.waitFor(() => expect(store.getState().dawgs.runs[MOOSE]).toBeDefined());
    const unread = () =>
      Object.values(store.getState().dawgs.runs[MOOSE] ?? {}).filter(
        (run) => run.status === "ended" && run.read === false,
      );
    // It shows, but the window is behind another: still unread.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unread()).toHaveLength(1);
    // The window comes forward: the run that shows is read.
    focus.mockReturnValue(true);
    globalThis.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(unread()).toHaveLength(0));
  });

  it("is read when the person opens it, whether the window is in front or not", async () => {
    const engine = alone();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { store } = await connectedStore(engine);
    const { actions } = store.getState();
    actions.openDawg(REX, "activity");
    await vi.waitFor(() => expect(store.getState().dawgs.runs[REX]).toBeDefined());
    const [report] = Object.values(store.getState().dawgs.runs[REX] ?? {}).filter(
      (run) => run.status === "ended" && run.read === false,
    );
    if (report === undefined) throw new Error("no report to read");
    actions.openRun(REX, report.runId);
    await vi.waitFor(() =>
      expect(store.getState().dawgs.runs[REX]?.[report.runId]?.read).toBe(true),
    );
  });
});

describe("a dawg deleted (review)", () => {
  it("is muted no longer", async () => {
    const engine = alone();
    const { store } = await connectedStore(engine);
    await store.getState().actions.setDawgMuted(MOOSE, true);
    expect(store.getState().settings.mutedDawgs).toEqual([MOOSE]);
    await store.getState().actions.deleteDawg(MOOSE);
    await vi.waitFor(() => expect(store.getState().settings.mutedDawgs).toEqual([]));
  });
});

describe("a handoff that did not wait, in Activity (milestones 13 and 14)", () => {
  it("goes on in a chat of the teammate's from its report, attached, never typed", async () => {
    const engine = new FakeEngine();
    engine.startWithTeam("five");
    const { store } = await connectedStore(engine);
    const SCOUT = "d-scout000";
    // Rex handed Scout work without waiting; its run ended with a report.
    engine.dawgs.tellRun(SCOUT, {
      runId: "r-00000000000h",
      dawgId: SCOUT,
      sessionId: "run-handed",
      run: {
        cause: "handoff",
        from: { id: REX, name: "Rex", handle: "rex", sessionId: "chat-rex" },
      },
      asked: "Find out how other apps read 03/04.",
      status: "ended",
      sentAt: 1_000,
      startedAt: 2_000,
      endedAt: 3_000,
      report: {
        outcome: "finished",
        limit: null,
        why: null,
        answer: "Two of three ask the person.",
        workMs: 1_000,
        tokens: 100,
        files: null,
        homeBytes: null,
        remembered: [],
        unanswered: [],
        notRun: [],
      },
      read: false,
    });
    await vi.waitFor(() =>
      expect(store.getState().dawgs.runs[SCOUT]?.["r-00000000000h"]?.run.cause).toBe("handoff"),
    );
    store.getState().actions.continueRunInChat(SCOUT, "r-00000000000h");
    await vi.waitFor(() => {
      const { place } = store.getState().layout.dawgs;
      const chatId = place.kind === "dawg" ? (place.chatId ?? "") : "";
      expect(chatId).not.toBe("");
      expect(store.getState().ui.quotes[chatId]?.text).toContain("> Two of three ask the person.");
      expect(store.getState().ui.drafts[chatId] ?? "").toBe("");
    });
  });
});
