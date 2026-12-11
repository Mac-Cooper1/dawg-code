import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { AppKeybinding, KeybindingsState } from "../../shared/keybindings.ts";
import { sessionsStore } from "./commands/testing.ts";
import { paletteFor } from "./palette/controller.ts";
import type { PlatformOs } from "./platform.tsx";
import { renderWithStore } from "./testing.tsx";
import { useGlobalShortcuts } from "./useShortcuts.ts";

function Harness() {
  useGlobalShortcuts();
  return (
    <>
      <textarea aria-label="Message to dawg" data-composer-input="" />
      <p>Some transcript text</p>
      <div className="xterm">
        <textarea aria-label="Terminal input" />
      </div>
      <div role="dialog" aria-label="Another dialog">
        <button type="button">Inside</button>
      </div>
    </>
  );
}

function setup(os: PlatformOs = "darwin", options: Parameters<typeof sessionsStore>[0] = {}) {
  const test = sessionsStore(options);
  renderWithStore(<Harness />, { theme: "dark", store: test.store, os });
  return { ...test, palette: paletteFor(test.store) };
}

describe("window shortcuts", () => {
  it("opens the command palette with ⌘K, also while typing", () => {
    const { palette } = setup();
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Message to dawg" }), {
      key: "k",
      metaKey: true,
    });
    expect(palette.isOpen).toBe(true);
  });

  it("takes Ctrl for ⌘ off macOS, and only there", () => {
    const mac = setup("darwin");
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(mac.palette.isOpen).toBe(false);
  });

  it("uses Ctrl as the command key elsewhere", () => {
    const other = setup("linux");
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(other.palette.isOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(other.palette.isOpen).toBe(true);
  });

  it("leaves keys an IME is composing with alone", () => {
    const { palette, actions } = setup();
    const field = screen.getByRole("textbox", { name: "Message to dawg" });
    fireEvent.keyDown(field, { key: "k", metaKey: true, isComposing: true });
    fireEvent.keyDown(field, { key: "n", metaKey: true, keyCode: 229 });
    expect(palette.isOpen).toBe(false);
    expect(actions.newSession).not.toHaveBeenCalled();
  });

  it("stays out of the way of a key something else handled", () => {
    const { palette } = setup();
    const field = screen.getByRole("textbox", { name: "Message to dawg" });
    field.addEventListener("keydown", (event) => event.preventDefault(), { once: true });
    fireEvent.keyDown(field, { key: "k", metaKey: true });
    expect(palette.isOpen).toBe(false);
  });

  it("leaves a dialog's keys to the dialog", () => {
    const { actions } = setup();
    fireEvent.keyDown(screen.getByRole("button", { name: "Inside" }), { key: "n", metaKey: true });
    expect(actions.newSession).not.toHaveBeenCalled();
  });

  it("gives the terminal its Ctrl-keys, but ⌘-keys still work there on macOS", () => {
    const other = setup("linux");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Terminal input" }), {
      key: "b",
      ctrlKey: true,
    });
    expect(other.actions.setSidebarOpen).not.toHaveBeenCalled();
  });

  it("runs ⌘ shortcuts from the terminal on macOS", () => {
    const mac = setup("darwin");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Terminal input" }), {
      key: "b",
      metaKey: true,
    });
    expect(mac.actions.setSidebarOpen).toHaveBeenCalledWith(false);
  });

  it("stops a working session with Esc, from the message field too", () => {
    const { actions } = setup("darwin", { open: { fix: { activeTurnId: "t1" } } });
    const event = fireEvent.keyDown(screen.getByRole("textbox", { name: "Message to dawg" }), {
      key: "Escape",
    });
    expect(actions.interrupt).toHaveBeenCalledWith("fix");
    // Handled: the press does not go on to do anything else.
    expect(event).toBe(false);
  });

  it("leaves Esc to the page when nothing is running", () => {
    const { actions } = setup();
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
    expect(actions.interrupt).not.toHaveBeenCalled();
  });

  it("clears a text selection with Esc before stopping anything", () => {
    const { actions } = setup("darwin", { open: { fix: { activeTurnId: "t1" } } });
    const range = document.createRange();
    range.selectNodeContents(screen.getByText("Some transcript text"));
    act(() => window.getSelection()?.addRange(range));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
    expect(actions.interrupt).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(actions.interrupt).toHaveBeenCalledWith("fix");
  });

  it("finds keys that ⇧ and ⌥ change, and the panes by number", () => {
    const { actions } = setup();
    fireEvent.keyDown(document.body, {
      key: "}",
      code: "BracketRight",
      metaKey: true,
      shiftKey: true,
    });
    expect(actions.selectSession).toHaveBeenLastCalledWith("csv");
    fireEvent.keyDown(document.body, { key: "¡", code: "Digit1", metaKey: true, altKey: true });
    expect(actions.openPane).toHaveBeenLastCalledWith("changes");
  });

  it("does not run what does not apply, and lets the key through", () => {
    const { actions } = setup("darwin", {
      patch: (state) => ({ layout: { ...state.layout, view: "settings" } }),
    });
    expect(fireEvent.keyDown(document.body, { key: "b", metaKey: true })).toBe(true);
    expect(actions.setSidebarOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: ",", metaKey: true });
    expect(actions.setView).toHaveBeenLastCalledWith("settings");
  });
});

/** A binding as main sends it: single-character keys with ⌃ or ⌘ ("ctrl+g", "cmd+j"). */
function binding(context: string, keys: string, target: AppKeybinding["target"]): AppKeybinding {
  return {
    context,
    keys,
    chord: keys.split(" ").map((text) => {
      const parts = text.split("+");
      return {
        key: parts.pop() ?? "",
        ctrl: parts.includes("ctrl"),
        alt: false,
        shift: false,
        cmd: parts.includes("cmd"),
      };
    }),
    action: null,
    origin: "dawg",
    path: "/Users/you/.dawg/keybindings.json",
    target,
    reason: null,
  };
}

function keybindings(...bindings: AppKeybinding[]): KeybindingsState {
  return { files: [], bindings, overridden: [], problems: [] };
}

describe("the keybindings files (round 5)", () => {
  it("runs a key bound to an app action, and an unbound key does nothing", () => {
    const { palette, store } = setup();
    act(() =>
      store.setState({
        keybindings: keybindings(
          binding("Global", "cmd+j", { kind: "action", id: "palette.toggle" }),
          binding("Global", "cmd+k", { kind: "unbind" }),
        ),
      }),
    );
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(palette.isOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "j", metaKey: true });
    expect(palette.isOpen).toBe(true);
  });

  // Round 8 (review): removing Stop's Esc took Esc from the whole window.
  it("takes an unbound Esc from Stop only: other handlers and a selection still get it", () => {
    const { actions, store } = setup("darwin", { open: { fix: { activeTurnId: "t1" } } });
    act(() =>
      store.setState({
        keybindings: keybindings(binding("Global", "escape", { kind: "unbind" })),
      }),
    );
    const seen: string[] = [];
    const field = screen.getByRole("textbox", { name: "Message to dawg" });
    field.addEventListener("keydown", (event) => seen.push(event.key));
    expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(true);
    expect(seen).toEqual(["Escape"]);
    expect(actions.interrupt).not.toHaveBeenCalled();
    const range = document.createRange();
    range.selectNodeContents(screen.getByText("Some transcript text"));
    act(() => window.getSelection()?.addRange(range));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(window.getSelection()?.isCollapsed ?? true).toBe(true);
    expect(actions.interrupt).not.toHaveBeenCalled();
  });

  it("takes a key unbound in the message field from the window's shortcut there only", () => {
    const { palette, store } = setup();
    act(() =>
      store.setState({
        keybindings: keybindings(binding("Chat", "cmd+k", { kind: "unbind" })),
      }),
    );
    const field = screen.getByRole("textbox", { name: "Message to dawg" });
    expect(fireEvent.keyDown(field, { key: "k", metaKey: true })).toBe(true);
    expect(palette.isOpen).toBe(false);
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    expect(palette.isOpen).toBe(true);
  });

  it("sends a slash command from the message field, and waits for the rest of a chord", () => {
    const { actions, store } = setup();
    act(() =>
      store.setState({
        keybindings: keybindings(
          binding("Chat", "ctrl+g", { kind: "command", name: "compact" }),
          binding("Global", "ctrl+x ctrl+s", { kind: "action", id: "settings.open" }),
        ),
      }),
    );
    const field = screen.getByRole("textbox", { name: "Message to dawg" });
    fireEvent.keyDown(field, { key: "g", ctrlKey: true });
    expect(actions.submit).toHaveBeenCalledWith("fix", "/compact");
    // Outside the message field the Chat binding does nothing.
    fireEvent.keyDown(document.body, { key: "g", ctrlKey: true });
    expect(actions.submit).toHaveBeenCalledTimes(1);
    expect(fireEvent.keyDown(document.body, { key: "x", ctrlKey: true })).toBe(false);
    expect(actions.setView).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "s", ctrlKey: true });
    expect(actions.setView).toHaveBeenLastCalledWith("settings");
  });
});
