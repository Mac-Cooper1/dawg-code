/**
 * Chords in menu items: written after the label as the menu writes keys, on macOS with its
 * glyphs and elsewhere with the keys' names, and left off the Dock menu, which shows no keys.
 */
import { describe, expect, it } from "vitest";
import { MenuModelSchema } from "../shared/bridge.ts";
import { dockMenuTemplate, menuTemplate } from "./menu.ts";
import { keystrokeLabel, labelWithChord } from "./menu-chord.ts";

describe("a chord in a menu item", () => {
  it("writes each keystroke as the menu writes keys", () => {
    expect(keystrokeLabel("Control+K", "darwin")).toBe("⌃K");
    expect(keystrokeLabel("Alt+Shift+Command+Return", "darwin")).toBe("⌥⇧⌘↩");
    expect(keystrokeLabel("CmdOrCtrl+Plus", "darwin")).toBe("⌘+");
    expect(keystrokeLabel("Control+Escape", "darwin")).toBe("⌃⎋");
    expect(keystrokeLabel("CmdOrCtrl+K", "linux")).toBe("Ctrl+K");
    expect(keystrokeLabel("Control+Alt+Shift+F5", "win32")).toBe("Ctrl+Alt+Shift+F5");
  });

  it("goes after the label in brackets, and only for a chord", () => {
    expect(labelWithChord("Open Settings", ["Control+K", "Control+S"], "darwin")).toBe(
      "Open Settings [⌃K ⌃S]",
    );
    expect(labelWithChord("Open Settings", ["Control+K", "Control+S"], "linux")).toBe(
      "Open Settings [Ctrl+K Ctrl+S]",
    );
    expect(labelWithChord("Open Settings", ["Control+K"], "darwin")).toBe("Open Settings");
    expect(labelWithChord("Open Settings", undefined, "darwin")).toBe("Open Settings");
    expect(labelWithChord("Open Settings", ["Control+K", "Control+S"], null)).toBe("Open Settings");
  });

  it("shows in the menu bar with no accelerator, and not in the Dock menu", () => {
    const item = {
      type: "item",
      id: "settings.open",
      label: "Settings…",
      chord: ["Control+K", "Control+S"],
      enabled: true,
    };
    const model = MenuModelSchema.parse({
      app: [item],
      file: [],
      edit: [],
      view: [],
      session: [],
      help: [],
      dock: [item],
    });
    const options = {
      appName: "dawg-code",
      isDev: false,
      platform: "darwin",
      model,
      hasWindow: true,
      onAction: () => {},
      onRestartEngineHost: () => {},
      onShowThirdPartyNotices: () => {},
    };
    const items = menuTemplate(options).flatMap((menu) =>
      Array.isArray(menu.submenu) ? menu.submenu : [],
    );
    const shown = items.find((entry) => entry.id === "settings.open");
    expect(shown?.label).toBe("Settings… [⌃K ⌃S]");
    expect(shown?.accelerator).toBeUndefined();
    const dock = dockMenuTemplate(model, () => {});
    expect(dock.find((entry) => entry.id === "settings.open")?.label).toBe("Settings…");
  });

  it("is refused by the model with one keystroke or more than four", () => {
    const item = (chord: string[]) => ({
      type: "item",
      id: "settings.open",
      label: "Settings…",
      chord,
      enabled: true,
    });
    const parse = (chord: string[]) =>
      MenuModelSchema.safeParse({
        app: [item(chord)],
        file: [],
        edit: [],
        view: [],
        session: [],
        help: [],
        dock: [],
      }).success;
    expect(parse(["Control+K", "Control+S"])).toBe(true);
    expect(parse(["Control+K"])).toBe(false);
    expect(parse(Array.from({ length: 5 }, () => "Control+K"))).toBe(false);
  });
});
