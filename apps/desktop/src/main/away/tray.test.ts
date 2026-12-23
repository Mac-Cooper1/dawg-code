/**
 * Phase 6, milestone 16: the menu bar item's menu and picture, and the seam to macOS: names written
 * out as notifications write them, the design's words, a template image of dawg-code's own, and
 * no login item, menu bar item or power assertion from a copy a test started.
 */
import { describe, expect, it, vi } from "vitest";
import type { AwayState } from "../../shared/away.ts";
import { AWAY_WORDS } from "../../shared/away-words.ts";
import {
  type ElectronParts,
  electronSystem,
  menuTemplate,
  startedByTest,
  stubSystem,
} from "./system.ts";
import { drawn, TRAY_POINTS, trayBitmap } from "./tray-icon.ts";
import { trayMenu } from "./tray-menu.ts";

const noop = { openDawg: vi.fn(), setPauseAll: vi.fn(), openApp: vi.fn(), quitCompletely: vi.fn() };

describe("the menu bar item's menu", () => {
  it("lists who works and who needs the person, then Pause all, Open and Quit completely", () => {
    const state: AwayState = {
      working: [
        {
          dawgId: "d-rex00000",
          name: "Rex",
          line: "Reading package.json",
          runId: "r-rexrexrexrex",
        },
      ],
      needs: [{ dawgId: "d-scout000", name: "Scout", line: "open a new site", runId: null }],
      running: [],
      waiting: [],
      jobs: [],
      pauseAll: false,
    };
    const items = trayMenu(state, noop);
    expect(
      items.map(({ label, sublabel, enabled, separator }) => ({
        label,
        sublabel,
        enabled,
        separator,
      })),
    ).toEqual([
      { label: "Working", sublabel: undefined, enabled: false, separator: undefined },
      { label: "Rex", sublabel: "Reading package.json", enabled: undefined, separator: undefined },
      { label: "Needs you", sublabel: undefined, enabled: false, separator: undefined },
      { label: "Scout", sublabel: "Open a new site", enabled: undefined, separator: undefined },
      { label: "", sublabel: undefined, enabled: undefined, separator: true },
      { label: "Pause all dawgs", sublabel: undefined, enabled: undefined, separator: undefined },
      { label: "Open Dawg Code", sublabel: undefined, enabled: undefined, separator: undefined },
      { label: "", sublabel: undefined, enabled: undefined, separator: true },
      { label: "Quit completely", sublabel: undefined, enabled: undefined, separator: undefined },
    ]);
    items.find(({ label }) => label === "Scout")?.click?.();
    expect(noop.openDawg).toHaveBeenCalledWith("d-scout000", null);
  });

  it("says nobody is working, and Resume all dawgs while paused", () => {
    const labels = trayMenu(
      { working: [], needs: [], running: [], waiting: [], jobs: [], pauseAll: true },
      noop,
    ).map(({ label }) => label);
    expect(labels).toEqual([
      AWAY_WORDS.nobodyWorking,
      "",
      "Resume all dawgs",
      "Open Dawg Code",
      "",
      "Quit completely",
    ]);
  });

  it("writes names and lines out, as notifications do", () => {
    const hidden = `Re‮x${"o".repeat(200)}`;
    const [, rex] = trayMenu(
      {
        working: [
          {
            dawgId: "d-rex00000",
            name: hidden,
            line: `Reading a​b\nc${"x".repeat(90)}`,
            runId: null,
          },
        ],
        needs: [],
        running: [],
        waiting: [],
        jobs: [],
        pauseAll: false,
      },
      noop,
    );
    expect(rex?.label).not.toContain("‮");
    expect(rex?.label.endsWith("…")).toBe(true);
    expect(rex?.sublabel).not.toMatch(/[​\n]/);
    expect((rex?.sublabel ?? "").length).toBeLessThanOrEqual(61);
  });

  it("is built for Electron with separators and disabled headings", () => {
    expect(
      menuTemplate([
        { label: "Working", enabled: false },
        { label: "", separator: true },
        { label: "Rex", sublabel: "Reading" },
      ]),
    ).toEqual([
      { label: "Working", enabled: false },
      { type: "separator" },
      { label: "Rex", sublabel: "Reading", enabled: true },
    ]);
  });
});

describe("the menu bar item's picture", () => {
  it("is a template image: black, its alpha alone drawing a dog's head", () => {
    for (const scale of [1, 2] as const) {
      const bitmap = trayBitmap(scale, false);
      expect(bitmap).toMatchObject({ width: TRAY_POINTS * scale, height: TRAY_POINTS * scale });
      for (let i = 0; i < bitmap.pixels.length; i += 4) {
        expect([bitmap.pixels[i], bitmap.pixels[i + 1], bitmap.pixels[i + 2]]).toEqual([0, 0, 0]);
      }
    }
    // The head is drawn, its eyes are holes, and it is the same on both sides.
    expect(drawn(9, 6, false)).toBe(true);
    expect(drawn(7.1, 9.3, false)).toBe(false);
    for (let y = 0.5; y < TRAY_POINTS; y += 1) {
      for (let x = 0.5; x < TRAY_POINTS / 2; x += 1) {
        expect(drawn(x, y, false)).toBe(drawn(TRAY_POINTS - x, y, false));
      }
    }
  });

  it("has a dot at its corner while a run works", () => {
    expect(drawn(14.6, 14.6, false)).toBe(false);
    expect(drawn(14.6, 14.6, true)).toBe(true);
    const idle = trayBitmap(1, false).pixels;
    const busy = trayBitmap(1, true).pixels;
    expect(busy.equals(idle)).toBe(false);
  });
});

describe("the seam to macOS", () => {
  it("counts a copy a test started as one: a test variable, or a debugger's switch", () => {
    const none = () => false;
    expect(startedByTest({ env: {}, hasSwitch: none })).toBe(false);
    expect(startedByTest({ env: { DAWG_ENGINE: "mock" }, hasSwitch: none })).toBe(true);
    expect(startedByTest({ env: { DAWG_TEST_SERVER_URL: "http://x" }, hasSwitch: none })).toBe(
      true,
    );
    expect(startedByTest({ env: {}, hasSwitch: (name) => name === "remote-debugging-port" })).toBe(
      true,
    );
  });

  it("never sets a login item from a copy that is not packaged", () => {
    const parts = {
      setLoginItem: vi.fn(),
      loginItem: () => ({ wasOpenedAtLogin: true, status: "requires-approval" }),
      isPackaged: false,
      log: vi.fn(),
    } as unknown as ElectronParts;
    const system = electronSystem(parts);
    system.loginItem.set(true);
    expect(parts.setLoginItem).not.toHaveBeenCalled();
    expect(system.loginItem.openedAtLogin()).toBe(false);
    expect(system.loginItem.isSet()).toBeNull();
    const packaged = electronSystem({ ...parts, isPackaged: true });
    packaged.loginItem.set(true);
    expect(parts.setLoginItem).toHaveBeenCalledWith(true);
    expect(packaged.loginItem.openedAtLogin()).toBe(true);
    // One macOS waits to approve counts as set; one taken out does not.
    expect(packaged.loginItem.isSet()).toBe(true);
    const gone = { wasOpenedAtLogin: false, status: "not-registered" };
    const taken = electronSystem({ ...parts, isPackaged: true, loginItem: () => gone });
    expect(taken.loginItem.isSet()).toBe(false);
  });

  it("holds idle sleep with prevent-app-suspension, never the display's", () => {
    const blocker = { start: vi.fn(() => 7), stop: vi.fn() };
    const system = electronSystem({ blocker } as unknown as ElectronParts);
    expect(system.sleepBlocker.start()).toBe(7);
    expect(blocker.start).toHaveBeenCalledWith("prevent-app-suspension");
    system.sleepBlocker.stop(7);
    expect(blocker.stop).toHaveBeenCalledWith(7);
  });

  it("records, in a test, what it was asked, and shows nothing", async () => {
    const system = stubSystem();
    expect(system.stubbed).toBe(true);
    const tray = system.createTray("Dawg Code");
    expect(system.stubs.tray.shown).toBe(true);
    tray.destroy();
    expect(system.stubs.tray.shown).toBe(false);
    system.loginItem.set(true);
    expect(system.stubs.loginItem).toEqual({ open: true, sets: [true], known: null });
    const id = system.sleepBlocker.start();
    system.sleepBlocker.stop(id);
    expect(system.stubs.sleepBlocker).toEqual({ held: false, starts: 1, stops: 1 });
  });
});
