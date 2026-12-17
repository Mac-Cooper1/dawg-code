import type { SessionSummary } from "@dawg/protocol";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DawgBridge, FindFilesInput, ResolvedTheme } from "../../shared/bridge.ts";
import type { KeybindingsState } from "../../shared/keybindings.ts";
import {
  createTestStore,
  renderWithStore,
  resetTestViews,
  sampleComposer,
} from "../app/testing.tsx";
import { setBridgeForTests } from "../bridge/index.ts";
import { makeSummary } from "../state/__fixtures__/streams.ts";
import type { ComposerView, ConnectionState } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { ComposerContainer } from "./ComposerContainer.tsx";

afterEach(() => setBridgeForTests(null));

/** A bridge whose only part in use is the `@` search. */
function searchBridge(paths: string[]) {
  const calls: FindFilesInput[] = [];
  const bridge = {
    workspace: {
      findFiles: async (input: FindFilesInput) => {
        calls.push(input);
        return {
          matches: paths
            .filter((path) => path.includes(input.query))
            .map((path) => ({
              path: `/Users/me/code/tally/${path}`,
              relativePath: path,
              kind: "file" as const,
              highlights: [],
            })),
          truncated: false,
        };
      },
    },
  } as unknown as DawgBridge;
  setBridgeForTests(bridge);
  return calls;
}

vi.mock("../state/selectors.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import("../app/testing.tsx")).mockedSelectors,
}));

const READY: ConnectionState = { phase: "ready", engine: { name: "mock", version: "1" } };

function setup(
  theme: ResolvedTheme,
  options: {
    view?: Partial<ComposerView>;
    connection?: ConnectionState;
    keybindings?: KeybindingsState;
  } = {},
) {
  resetTestViews({ composer: { fix: sampleComposer(options.view) } });
  const test = createTestStore(() => ({
    connection: options.connection ?? READY,
    ...(options.keybindings ? { keybindings: options.keybindings } : {}),
  }));
  const rendered = renderWithStore(<ComposerContainer sessionId="fix" />, {
    theme,
    store: test.store,
  });
  return { ...test, unmount: rendered.unmount, user: userEvent.setup({ pointerEventsCheck: 0 }) };
}

describe.each(THEMES)("ComposerContainer (%s)", (theme) => {
  it("renders nothing for a session the store does not know", () => {
    resetTestViews();
    const { store } = createTestStore();
    const { container } = renderWithStore(<ComposerContainer sessionId="nope" />, {
      theme,
      store,
    });
    expect(container).toBeEmptyDOMElement();
  });

  // Phase 6, milestone 14: "Send to a dawg…" beside Send, in a coding session alone.
  it("offers Send to a dawg in a coding session, and never in a group chat", () => {
    resetTestViews({ composer: { fix: sampleComposer() } });
    const shown = (summary: Partial<SessionSummary>) => {
      const { store } = createTestStore((base) => ({
        connection: READY,
        sessions: { fix: { ...base.sessions.fix, summary: makeSummary("fix", summary) } as never },
      }));
      const rendered = renderWithStore(<ComposerContainer sessionId="fix" />, { theme, store });
      const found = screen.queryByRole("button", { name: "More ways to send" }) !== null;
      rendered.unmount();
      return found;
    };
    expect(shown({})).toBe(true);
    expect(shown({ group: { id: "g-release1", pause: null } })).toBe(false);
    expect(shown({ dawg: { id: "d-rex00001", main: true } })).toBe(false);
  });

  it("keeps the draft in the store and submits it for the session", async () => {
    const { user, actions, store } = setup(theme);
    const textbox = screen.getByRole("textbox", { name: "Message to dawg" });
    await user.type(textbox, "Run the tests");
    expect(store.getState().ui.drafts.fix).toBe("Run the tests");
    expect(textbox).toHaveValue("Run the tests");
    await user.keyboard("{Enter}");
    expect(actions.submit).toHaveBeenCalledWith("fix", "Run the tests");
  });

  it("wires Stop, Shift+Tab and the pickers to the session", async () => {
    const { user, actions } = setup(theme, {
      view: {
        working: true,
        queue: [{ id: "q1", text: "next", state: "held" }],
      },
    });
    await user.click(screen.getByRole("button", { name: "Stop, or press Esc" }));
    expect(actions.interrupt).toHaveBeenCalledWith("fix");

    await user.click(screen.getByRole("textbox", { name: "Message to dawg" }));
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(actions.cycleMode).toHaveBeenCalledWith("fix");

    await user.click(screen.getByRole("button", { name: "Send now" }));
    expect(actions.sendQueuedNow).toHaveBeenCalledWith("fix", "q1");
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(actions.removeQueued).toHaveBeenCalledWith("fix", "q1");

    await user.click(screen.getByRole("button", { name: /^Permission mode/ }));
    await user.click(screen.getByRole("menuitemradio", { name: /^Bypass/ }));
    expect(actions.setMode).toHaveBeenCalledWith("fix", "bypassPermissions");

    await user.click(screen.getByRole("button", { name: /^Model:/ }));
    await user.click(screen.getByRole("menuitemradio", { name: /^Qwen3.8 27B \(6-bit\)/ }));
    expect(actions.setModel).toHaveBeenCalledWith("fix", "qwen3.8-27b-q6");

    await user.click(screen.getByRole("button", { name: /^Effort/ }));
    await user.click(screen.getByRole("menuitemradio", { name: /^medium/ }));
    expect(actions.setEffort).toHaveBeenCalledWith("fix", "medium");

    await user.click(screen.getByRole("button", { name: /^Context used/ }));
    await user.click(screen.getByRole("button", { name: /Compact now/ }));
    expect(actions.compact).toHaveBeenCalledWith("fix");
  });

  // Round 8 (review): a null for the message field takes ⇧Tab from the mode, and only that.
  it("leaves Shift+Tab to focus when the keybindings files took it from the mode", async () => {
    const shiftTab = { key: "tab", ctrl: false, alt: false, shift: true, cmd: false };
    const { user, actions } = setup(theme, {
      keybindings: {
        files: [],
        bindings: [
          {
            context: "Chat",
            keys: "shift+tab",
            chord: [shiftTab],
            action: null,
            origin: "dawg",
            path: "/Users/you/.dawg/keybindings.json",
            target: { kind: "unbind" },
            reason: null,
          },
        ],
        overridden: [],
        problems: [],
      },
    });
    const textbox = screen.getByRole("textbox", { name: "Message to dawg" });
    await user.click(textbox);
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(actions.cycleMode).not.toHaveBeenCalled();
    expect(textbox).not.toHaveFocus();
  });

  it("opens Settings → Models from the model menu", async () => {
    const { user, actions, store } = setup(theme);
    await user.click(screen.getByRole("button", { name: /^Model:/ }));
    await user.click(screen.getByRole("menuitem", { name: "Manage models…" }));
    expect(actions.setSettingsPage).toHaveBeenCalledWith("models");
    expect(store.getState().layout).toMatchObject({ view: "settings", settingsPage: "models" });
  });

  it("searches the session's files for @, and sends what was mentioned", async () => {
    const calls = searchBridge(["src/tally/money.py", "README.md"]);
    const { user, actions, store } = setup(theme);
    const textbox = screen.getByRole("textbox", { name: "Message to dawg" });
    await user.type(textbox, "Read @money");
    await screen.findByRole("option", { name: "src/tally/money.py" });
    expect(actions.trackSession).toHaveBeenCalledWith("fix");
    await waitFor(() =>
      expect(calls.at(-1)).toEqual({ sessionId: "fix", query: "money", limit: 50 }),
    );
    await user.keyboard("{Enter}");
    expect(actions.rememberMention).toHaveBeenCalledWith("fix", "src/tally/money.py");
    // The store holds the remembered paths; this fake store keeps them by hand.
    store.setState({
      ui: { ...store.getState().ui, mentionPaths: { fix: ["src/tally/money.py"] } },
    });
    await user.keyboard("{Enter}");
    expect(actions.submit).toHaveBeenCalledWith("fix", "Read @src/tally/money.py ", [
      { path: "src/tally/money.py" },
    ]);
  });

  it("shows the session's attached images and removes them through the store", async () => {
    const { user, actions, store } = setup(theme);
    store.setState({
      ui: {
        ...store.getState().ui,
        attachments: {
          fix: [
            { id: "i1", name: "shot.png", mediaType: "image/png", data: "AA", width: 1, height: 1 },
          ],
        },
      },
    });
    expect(await screen.findByRole("img", { name: "shot.png" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove shot.png" }));
    expect(actions.removeAttachment).toHaveBeenCalledWith("fix", "i1");
    expect(screen.queryByRole("img", { name: "shot.png" })).not.toBeInTheDocument();
  });

  it("cannot send until the engine is ready", async () => {
    const { user, actions } = setup(theme, { connection: { phase: "connecting" } });
    await user.type(screen.getByRole("textbox", { name: "Message to dawg" }), "hi{Enter}");
    expect(actions.submit).not.toHaveBeenCalled();
  });

  // Review (round 8): `schedules.hold`.
  it("holds the session's own turns while the draft has text, and lets go when it empties", async () => {
    const { user, actions, unmount } = setup(theme);
    const textbox = screen.getByRole("textbox", { name: "Message to dawg" });
    expect(actions.holdScheduledTurns).not.toHaveBeenCalled();
    await user.type(textbox, "Run");
    expect(actions.holdScheduledTurns.mock.calls).toEqual([["fix", true]]);
    await user.clear(textbox);
    expect(actions.holdScheduledTurns.mock.calls).toEqual([
      ["fix", true],
      ["fix", false],
    ]);
    await user.type(textbox, "x");
    unmount();
    expect(actions.holdScheduledTurns).toHaveBeenLastCalledWith("fix", false);
  });

  it("holds nothing while the engine is not ready", async () => {
    const { user, actions } = setup(theme, { connection: { phase: "connecting" } });
    await user.type(screen.getByRole("textbox", { name: "Message to dawg" }), "hi");
    expect(actions.holdScheduledTurns).not.toHaveBeenCalled();
  });

  it("is disabled when the connection failed", () => {
    setup(theme, { connection: { phase: "failed", message: "Protocol mismatch" } });
    expect(screen.getByRole("textbox", { name: "Message to dawg" })).toBeDisabled();
  });
});
