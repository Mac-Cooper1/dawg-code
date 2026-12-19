/**
 * Phase 6, milestone 16: what dawg-code does while the person is away, on the stand-in system a
 * test gets (./system.ts): Quit with "Keep dawgs working" on and off, the question and its three
 * answers, "Quit completely", the menu bar item, opening at login, the sleep blocker and the
 * battery's hold.
 */
import { describe, expect, it, vi } from "vitest";
import { type AwayState, NO_AWAY_STATE, type QuitAnswer, type QuitAsk } from "../../shared/away.ts";
import { DEFAULT_SETTINGS, type DesktopSettings } from "../../shared/bridge.ts";
import type { MainToHost } from "../../shared/engine-host-messages.ts";
import { type Away, createAway } from "./away.ts";
import { stubSystem } from "./system.ts";

const REX = { dawgId: "d-rex00000", name: "Rex" };
const SCOUT = { dawgId: "d-scout000", name: "Scout" };
const AT_WORK: AwayState = {
  working: [{ ...REX, line: "Reading notes.md", runId: "r-rexrexrexrex" }],
  needs: [{ ...SCOUT, line: "open a new site", runId: "r-scoutscouts1" }],
  running: [REX],
  waiting: [{ ...SCOUT, count: 2 }],
  jobs: [{ ...REX, count: 2 }],
  pauseAll: false,
};
/** Nothing at work and nothing waiting: only jobs, which run while dawg-code is open. */
const JOBS_SET: AwayState = { ...NO_AWAY_STATE, jobs: [{ ...REX, count: 3 }] };

function harness(
  options: {
    settings?: Partial<DesktopSettings>;
    work?: AwayState;
    openedAtLogin?: boolean;
    loginItem?: boolean;
  } = {},
) {
  const system = stubSystem({
    openedAtLogin: options.openedAtLogin ?? false,
    ...(options.loginItem === undefined ? {} : { loginItem: options.loginItem }),
  });
  let settings: DesktopSettings = { ...DEFAULT_SETTINGS, ...options.settings };
  const posted: MainToHost[] = [];
  const asked: QuitAsk[] = [];
  let windows = 1;
  let work: AwayState | null = options.work ?? NO_AWAY_STATE;
  let saves = true;
  const calls = {
    quit: vi.fn(),
    closeAll: vi.fn(() => {
      windows = 0;
    }),
    open: vi.fn(),
    openDawg: vi.fn(),
    hide: vi.fn(),
    show: vi.fn(),
    askPlainly: vi.fn(
      async (_question: QuitAsk, _problem: string | null): Promise<QuitAnswer> => "quit",
    ),
  };
  const away: Away = createAway({
    system,
    settings: {
      get: async () => settings,
      update: async (patch) => {
        // As the store: the change holds in memory, and the write says that it failed.
        if (!saves) {
          settings = { ...settings, ...patch } as DesktopSettings;
          throw new Error("ENOSPC: no space left on device");
        }
        settings = { ...settings, ...patch } as DesktopSettings;
        away.settingsChanged(settings);
        return settings;
      },
    },
    askHost: async () => work,
    postHost: (message) => posted.push(message),
    windows: {
      count: () => windows,
      closeAll: calls.closeAll,
      open: calls.open,
      openDawg: calls.openDawg,
      ask: (question) => asked.push(question),
    },
    dock: { hide: calls.hide, show: calls.show },
    quit: calls.quit,
    askPlainly: calls.askPlainly,
    log: () => {},
  });
  const quit = () => {
    const event = { prevented: false, preventDefault: () => (event.prevented = true) };
    const took = away.beforeQuit(event);
    return { took, prevented: event.prevented };
  };
  return {
    away,
    system,
    stubs: system.stubs,
    calls,
    posted,
    asked,
    quit,
    settings: () => settings,
    change: (patch: Partial<DesktopSettings>) => {
      settings = { ...settings, ...patch };
      away.settingsChanged(settings);
    },
    setWork: (next: AwayState | null) => {
      work = next;
    },
    setSaves: (next: boolean) => {
      saves = next;
    },
    setWindows: (count: number) => {
      windows = count;
    },
  };
}

describe("Quit, with Keep dawgs working on", () => {
  it("closes the windows and hides the Dock icon, leaving dawg-code in the menu bar", async () => {
    const h = harness({ settings: { keepDawgsWorking: true }, work: AT_WORK });
    await h.away.start();
    expect(h.stubs.tray.shown).toBe(true);
    expect(h.quit()).toEqual({ took: true, prevented: true });
    await vi.waitFor(() => expect(h.calls.closeAll).toHaveBeenCalled());
    expect(h.calls.hide).toHaveBeenCalled();
    expect(h.calls.quit).not.toHaveBeenCalled();
    expect(h.asked).toEqual([]);
    // A window opened again brings the Dock icon back.
    h.away.windowOpening();
    expect(h.calls.show).toHaveBeenCalled();
  });

  it("quits from the menu bar item's Quit completely, asking first while dawgs work", async () => {
    const h = harness({ settings: { keepDawgsWorking: true }, work: AT_WORK });
    await h.away.start();
    expect(await h.stubs.tray.click()).toEqual([
      "Working",
      "Rex",
      "Needs you",
      "Scout",
      "-",
      "Pause all dawgs",
      "Open dawg-code",
      "-",
      "Quit completely",
    ]);
    expect(h.stubs.tray.choose("Quit completely")).toBe(true);
    expect(h.calls.quit).toHaveBeenCalledTimes(1);
    expect(h.quit().took).toBe(true);
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.asked[0]).toEqual({
      completely: true,
      canKeep: false,
      working: ["Rex"],
      waiting: ["Scout"],
      messages: 2,
      scheduled: ["Rex"],
      jobs: 2,
      unsure: false,
    });
    // "keep" is not offered here, and is not taken.
    await h.away.answer("keep");
    expect(h.away.pending()).not.toBeNull();
    await h.away.answer("quit");
    expect(h.calls.quit).toHaveBeenCalledTimes(2);
    expect(h.quit()).toEqual({ took: false, prevented: false });
  });

  it("forgets Quit completely once cancelled, however often it was chosen", async () => {
    const h = harness({ settings: { keepDawgsWorking: true }, work: AT_WORK });
    await h.away.start();
    for (let i = 1; i <= 2; i += 1) {
      await h.stubs.tray.click();
      h.stubs.tray.choose("Quit completely");
      h.quit();
      await vi.waitFor(() => expect(h.asked).toHaveLength(i));
    }
    await h.away.answer("cancel");
    h.setWork(NO_AWAY_STATE);
    h.calls.quit.mockClear();
    // ⌘Q, later: to the menu bar, as the setting says.
    h.quit();
    await vi.waitFor(() => expect(h.calls.closeAll).toHaveBeenCalled());
    expect(h.calls.quit).not.toHaveBeenCalled();
  });

  it("asks about quitting completely in place of a plain question that waits", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    h.away.hostMessage({ type: "dawg-working", runs: 1 });
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    await h.stubs.tray.click();
    h.stubs.tray.choose("Quit completely");
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(2));
    expect(h.asked.map(({ completely }) => completely)).toEqual([false, true]);
  });

  it("quits completely at once when nothing works", async () => {
    const h = harness({ settings: { keepDawgsWorking: true } });
    await h.away.start();
    await h.stubs.tray.click();
    h.stubs.tray.choose("Quit completely");
    h.quit();
    await vi.waitFor(() => expect(h.calls.quit).toHaveBeenCalledTimes(2));
    expect(h.asked).toEqual([]);
  });
});

describe("Quit, with Keep dawgs working off", () => {
  it("asks while a run works or a message waits, naming what stops", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    expect(h.quit().took).toBe(true);
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.asked[0]).toEqual({
      completely: false,
      canKeep: true,
      working: ["Rex"],
      waiting: ["Scout"],
      messages: 2,
      scheduled: ["Rex"],
      jobs: 2,
      unsure: false,
    });
    expect(h.away.pending()).toEqual(h.asked[0]);
    // Quitting again meanwhile only brings the question forward.
    expect(h.quit().took).toBe(true);
    expect(h.asked).toHaveLength(2);
  });

  // Milestone 15: nothing works and nothing waits, and quitting still stops something.
  it("asks for jobs alone, and goes to the menu bar unasked once dawgs are kept working", async () => {
    const h = harness({ work: JOBS_SET });
    await h.away.start();
    expect(h.quit().took).toBe(true);
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.asked[0]).toEqual({
      completely: false,
      canKeep: true,
      working: [],
      waiting: [],
      messages: 0,
      scheduled: ["Rex"],
      jobs: 3,
      unsure: false,
    });
    await h.away.answer("keep");
    expect(h.calls.closeAll).toHaveBeenCalledTimes(1);
    h.quit();
    await vi.waitFor(() => expect(h.calls.closeAll).toHaveBeenCalledTimes(2));
    // From the menu bar item, quitting completely asks about them too.
    await h.stubs.tray.click();
    h.stubs.tray.choose("Quit completely");
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(2));
    expect(h.asked[1]).toMatchObject({ completely: true, canKeep: false, jobs: 3 });
  });

  it("Cancel stays; Keep them working turns the setting on and goes to the menu bar", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    await h.away.answer("cancel");
    expect(h.away.pending()).toBeNull();
    expect(h.calls.quit).not.toHaveBeenCalled();
    expect(h.calls.closeAll).not.toHaveBeenCalled();

    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(2));
    await h.away.answer("keep");
    expect(h.settings().keepDawgsWorking).toBe(true);
    expect(h.calls.closeAll).toHaveBeenCalled();
    expect(h.calls.hide).toHaveBeenCalled();
    expect(h.stubs.tray.shown).toBe(true);
    expect(h.calls.quit).not.toHaveBeenCalled();
  });

  it("Quit quits, and the quit that follows is let through", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    await h.away.answer("quit");
    expect(h.calls.quit).toHaveBeenCalledTimes(1);
    expect(h.quit()).toEqual({ took: false, prevented: false });
  });

  it("quits without asking when nothing works or waits", async () => {
    const h = harness();
    await h.away.start();
    h.quit();
    await vi.waitFor(() => expect(h.calls.quit).toHaveBeenCalledTimes(1));
    expect(h.asked).toEqual([]);
  });

  it("closing the window the question is in is Cancel; an answer nobody was asked is ignored", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    await h.away.answer("quit");
    expect(h.calls.quit).not.toHaveBeenCalled();
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    h.setWindows(0);
    h.away.windowClosed();
    expect(h.away.pending()).toBeNull();
    await h.away.answer("quit");
    expect(h.calls.quit).not.toHaveBeenCalled();
  });

  it("asks in macOS's own dialog when the window never shows the question", async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ work: AT_WORK });
      await h.away.start();
      h.quit();
      await vi.waitFor(() => expect(h.asked).toHaveLength(1));
      // Shown in time: the window's to answer.
      h.away.shown();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.calls.askPlainly).not.toHaveBeenCalled();
      // Asked again, and the page hangs.
      h.quit();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(h.calls.askPlainly).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(h.calls.askPlainly).toHaveBeenCalledWith(h.asked[0], null);
      expect(h.calls.quit).toHaveBeenCalledTimes(1);
      expect(h.quit()).toEqual({ took: false, prevented: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets an update's quit through without asking", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    h.away.letQuit();
    expect(h.quit()).toEqual({ took: false, prevented: false });
    expect(h.asked).toEqual([]);
  });

  it("never holds up the Mac shutting down, however long it takes, until it was called off", async () => {
    for (const keepDawgsWorking of [true, false]) {
      vi.useFakeTimers();
      try {
        const h = harness({ settings: { keepDawgsWorking }, work: AT_WORK });
        await h.away.start();
        expect(h.away.shuttingDown).toBe(false);
        h.stubs.shutDown();
        // Another app holds the shutdown for ten minutes with a question of its own.
        for (let i = 0; i < 3; i += 1) {
          expect(h.quit()).toEqual({ took: false, prevented: false });
          await vi.advanceTimersByTimeAsync(200_000);
        }
        expect(h.away.shuttingDown).toBe(true);
        expect(h.calls.closeAll).not.toHaveBeenCalled();
        expect(h.asked).toEqual([]);
        // The person is back at work in dawg-code: it was called off.
        h.away.used();
        expect(h.away.shuttingDown).toBe(false);
        expect(h.quit()).toEqual({ took: true, prevented: true });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  // Second look: another app asks "Save changes?", and the person clicks here before answering it.
  it("lets a shutdown under way through, whatever the person does here in its first minutes", async () => {
    for (const keepDawgsWorking of [true, false]) {
      vi.useFakeTimers();
      try {
        const h = harness({ settings: { keepDawgsWorking }, work: AT_WORK });
        await h.away.start();
        h.stubs.shutDown();
        for (const ms of [0, 60_000, 200_000]) {
          await vi.advanceTimersByTimeAsync(ms);
          h.away.used();
          expect(h.away.shuttingDown).toBe(true);
          expect(h.quit()).toEqual({ took: false, prevented: false });
        }
        expect(h.calls.closeAll).not.toHaveBeenCalled();
        expect(h.asked).toEqual([]);
        // Five minutes after macOS said so, the next use says that it was called off.
        await vi.advanceTimersByTimeAsync(40_000);
        h.away.used();
        expect(h.away.shuttingDown).toBe(false);
        expect(h.quit()).toEqual({ took: true, prevented: true });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("lets a shutdown through a question nobody answered", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    h.stubs.shutDown();
    expect(h.quit()).toEqual({ took: false, prevented: false });
  });

  it("asks in general words when the engine host is too busy to say what works", async () => {
    const h = harness();
    await h.away.start();
    h.setWork(null);
    h.away.hostMessage({ type: "dawg-working", runs: 1 });
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    expect(h.calls.quit).not.toHaveBeenCalled();
    expect(h.asked[0]).toEqual({
      completely: false,
      canKeep: true,
      working: [],
      waiting: [],
      messages: 0,
      scheduled: [],
      jobs: 0,
      unsure: true,
    });
    await h.away.answer("cancel");
    // Main knows of no run: there is nothing to ask about.
    h.away.hostMessage({ type: "dawg-working", runs: 0 });
    h.quit();
    await vi.waitFor(() => expect(h.calls.quit).toHaveBeenCalledTimes(1));
    expect(h.asked).toHaveLength(1);
  });

  it("stays when Keep them working could not be saved, and says why", async () => {
    const h = harness({ work: AT_WORK });
    await h.away.start();
    h.quit();
    await vi.waitFor(() => expect(h.asked).toHaveLength(1));
    h.setSaves(false);
    expect(await h.away.answer("keep")).toBe(
      "That could not be saved, so nothing changed: ENOSPC: no space left on device",
    );
    expect(h.away.pending()).toEqual(h.asked[0]);
    expect(h.calls.closeAll).not.toHaveBeenCalled();
    expect(h.settings().keepDawgsWorking).toBe(false);
    // Room again: the same question takes the answer.
    h.setSaves(true);
    expect(await h.away.answer("keep")).toBeNull();
    expect(h.away.pending()).toBeNull();
    expect(h.calls.closeAll).toHaveBeenCalled();
  });

  it("does not ask for work another process runs, which quitting does not stop", async () => {
    const h = harness({ work: { ...AT_WORK, running: [], waiting: [], jobs: [] } });
    await h.away.start();
    h.quit();
    await vi.waitFor(() => expect(h.calls.quit).toHaveBeenCalledTimes(1));
    expect(h.asked).toEqual([]);
  });
});

describe("the menu bar item", () => {
  it("shows while a run works, with a dot, and goes when none does", async () => {
    const h = harness();
    await h.away.start();
    expect(h.stubs.tray.shown).toBe(false);
    h.away.hostMessage({ type: "dawg-working", runs: 2 });
    expect(h.stubs.tray).toMatchObject({ shown: true, busy: true });
    h.away.hostMessage({ type: "dawg-working", runs: 0 });
    expect(h.stubs.tray.shown).toBe(false);
  });

  it("shows while Keep dawgs working is on, without a dot while nothing works", async () => {
    const h = harness();
    await h.away.start();
    h.change({ keepDawgsWorking: true });
    expect(h.stubs.tray).toMatchObject({ shown: true, busy: false });
    h.change({ keepDawgsWorking: false });
    expect(h.stubs.tray.shown).toBe(false);
  });

  it("opens a dawg, pauses and resumes all, and opens dawg-code", async () => {
    const h = harness({ settings: { keepDawgsWorking: true }, work: AT_WORK });
    await h.away.start();
    await h.stubs.tray.click();
    h.stubs.tray.choose("Scout");
    expect(h.calls.openDawg).toHaveBeenCalledWith(SCOUT.dawgId, "r-scoutscouts1");
    h.stubs.tray.choose("Pause all dawgs");
    expect(h.posted).toContainEqual({ type: "dawg-pause-all", on: true });
    h.setWork({ ...AT_WORK, pauseAll: true });
    expect(await h.stubs.tray.click()).toContain("Resume all dawgs");
    h.stubs.tray.choose("Resume all dawgs");
    expect(h.posted).toContainEqual({ type: "dawg-pause-all", on: false });
    h.stubs.tray.choose("Open dawg-code");
    expect(h.calls.open).toHaveBeenCalled();
    // A heading is not a choice.
    expect(h.stubs.tray.choose("Working")).toBe(false);
  });
});

describe("opening at login", () => {
  it("is set and unset as the setting changes", async () => {
    const h = harness();
    await h.away.start();
    h.change({ openAtLogin: true });
    h.change({ openAtLogin: true });
    h.change({ openAtLogin: false });
    expect(h.stubs.loginItem.sets).toEqual([true, false]);
  });

  it("is off in Settings once the person took it out in System Settings, and not put back", async () => {
    const h = harness({ settings: { openAtLogin: true }, loginItem: false });
    await h.away.start();
    expect(h.settings().openAtLogin).toBe(false);
    expect(h.stubs.loginItem.sets).toEqual([]);
  });

  it("never keeps dawg-code from opening, whatever macOS answers", async () => {
    const h = harness({ settings: { keepDawgsWorking: true } });
    h.system.loginItem.isSet = () => {
      throw new Error("not now");
    };
    h.system.loginItem.openedAtLogin = () => {
      throw new Error("not now either");
    };
    expect(await h.away.start()).toBe(true);
    expect(h.stubs.tray.shown).toBe(true);
  });

  it("opens hidden, in the menu bar with no window, when the login item opened it", async () => {
    const h = harness({ openedAtLogin: true, settings: { openAtLogin: true } });
    expect(await h.away.start()).toBe(false);
    expect(h.calls.hide).toHaveBeenCalled();
    expect(h.stubs.tray.shown).toBe(true);
  });
});

describe("keeping the Mac awake", () => {
  it("holds idle sleep only while a run works and the person asked", async () => {
    const h = harness();
    await h.away.start();
    h.away.hostMessage({ type: "dawg-working", runs: 1 });
    expect(h.stubs.sleepBlocker.starts).toBe(0);
    h.change({ keepAwakeForRuns: true });
    expect(h.stubs.sleepBlocker).toMatchObject({ held: true, starts: 1 });
    h.away.hostMessage({ type: "dawg-working", runs: 2 });
    expect(h.stubs.sleepBlocker.starts).toBe(1);
    h.away.hostMessage({ type: "dawg-working", runs: 0 });
    expect(h.stubs.sleepBlocker).toMatchObject({ held: false, stops: 1 });
    h.away.hostMessage({ type: "dawg-working", runs: 1 });
    h.away.dispose();
    expect(h.stubs.sleepBlocker.held).toBe(false);
  });
});

describe("pausing on battery", () => {
  it("tells the engine host to start nothing while on battery, and to go on once plugged in", async () => {
    const h = harness();
    h.stubs.power.onBattery = true;
    await h.away.start();
    // What a newly started engine host hears first.
    expect(h.away.holdMessage()).toEqual({ type: "dawg-hold", battery: true });
    h.stubs.power.set(false);
    expect(h.posted.at(-1)).toEqual({ type: "dawg-hold", battery: false });
    h.stubs.power.set(true);
    expect(h.posted.at(-1)).toEqual({ type: "dawg-hold", battery: true });
    // The person turned it off: nothing is held.
    h.change({ pauseOnBattery: false });
    expect(h.posted.at(-1)).toEqual({ type: "dawg-hold", battery: false });
  });
});
