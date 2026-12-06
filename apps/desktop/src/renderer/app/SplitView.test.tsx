import { act, createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResolvedTheme } from "../../shared/bridge.ts";
import { setBridgeForTests } from "../bridge/index.ts";
import { makeSummary } from "../state/__fixtures__/streams.ts";
import { emptyEngineSlice, reduceAll } from "../state/reducer.ts";
import type { SplitLayout } from "../state/split.ts";
import type { AppState, ConnectionState } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import type { TranscriptProps } from "../transcript/contract.ts";
import { windowRegions } from "../ui/regions.ts";
import { App } from "./App.tsx";
import {
  createTestStore,
  renderWithStore,
  resetTestViews,
  sampleComposer,
  sampleSidebar,
  sampleTitleBar,
  sampleTranscript,
} from "./testing.tsx";

vi.mock("../state/selectors.ts", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...(await import("./testing.tsx")).mockedSelectors,
}));

// The transcript is built separately; here only what each side gives it matters.
const transcripts = vi.hoisted(() => ({
  props: new Map<string, TranscriptProps>(),
  /** Sessions whose transcript ends in a card waiting for an answer. */
  waiting: new Set<string>(),
}));
vi.mock("../transcript/Transcript.tsx", async () => {
  const { createElement } = await import("react");
  return {
    Transcript: (props: TranscriptProps) => {
      transcripts.props.set(props.sessionId, props);
      const card = transcripts.waiting.has(props.sessionId)
        ? createElement(
            "section",
            { "aria-label": "Permission needed", "data-pending-card": "true" },
            createElement("button", { type: "button" }, "Allow once"),
          )
        : null;
      return createElement(
        "div",
        { role: "log", "aria-label": `Transcript of ${props.sessionId}` },
        card,
      );
    },
  };
});

const READY: ConnectionState = { phase: "ready", engine: { name: "mock", version: "1" } };

const SPLIT: SplitLayout = { left: "fix", right: "csv", focused: "left", ratio: 0.5 };

function setup(theme: ResolvedTheme, options: { state?: Partial<AppState> } = {}) {
  resetTestViews({
    sidebar: sampleSidebar(),
    titleBar: sampleTitleBar(),
    titleBars: {
      fix: sampleTitleBar(),
      csv: sampleTitleBar({
        sessionId: "csv",
        title: "Flaky CSV import test",
        worktreeLabel: null,
        worktreeTitle: null,
      }),
    },
    composer: { fix: sampleComposer(), csv: sampleComposer({ sessionId: "csv" }) },
    transcript: { fix: sampleTranscript("fix"), csv: sampleTranscript("csv") },
  });
  const test = createTestStore((state) => ({
    connection: READY,
    settings: { ...state.settings, appearance: theme },
    ...options.state,
    layout: { ...state.layout, selectedSessionId: "fix", split: SPLIT },
  }));
  renderWithStore(<App />, { theme, store: test.store });
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  return { ...test, user };
}

const side = (name: RegExp) => screen.getByRole("region", { name });
const field = (region: HTMLElement) =>
  within(region).getByRole("textbox", { name: "Message to dawg" });

afterEach(() => {
  transcripts.props.clear();
  transcripts.waiting.clear();
  setBridgeForTests(null);
});

describe.each(THEMES)("Split view (%s)", (theme) => {
  it("shows two sessions side by side, each with its own header, transcript and composer", () => {
    setup(theme);
    const left = side(/^Left side: Fix the failing split test/);
    const right = side(/^Right side: Flaky CSV import test/);
    expect(left).toHaveAttribute("aria-current", "true");
    expect(right).not.toHaveAttribute("aria-current");
    expect(within(left).getByRole("heading", { level: 2 })).toHaveTextContent(
      "Fix the failing split test",
    );
    expect(within(right).getByRole("heading", { level: 2 })).toHaveTextContent(
      "Flaky CSV import test",
    );
    expect(within(left).getByText("worktree · split-cents")).toBeInTheDocument();
    expect(within(right).queryByText("worktree · split-cents")).not.toBeInTheDocument();
    expect(within(left).getByRole("log", { name: "Transcript of fix" })).toBeInTheDocument();
    expect(within(right).getByRole("log", { name: "Transcript of csv" })).toBeInTheDocument();
    expect(field(left)).toBeInTheDocument();
    expect(field(right)).toBeInTheDocument();
    expect(screen.getByRole("separator", { name: "Resize the split view" })).toBeInTheDocument();

    // The title bar leaves the sessions to their sides.
    const bar = screen.getByRole("banner");
    expect(within(bar).getByRole("heading", { level: 1 })).toHaveTextContent("Split view");
    expect(within(bar).queryByText("worktree · split-cents")).not.toBeVisible();

    // F6 reaches each side as a part of the window.
    const regions = windowRegions();
    expect(regions).toContain(left);
    expect(regions).toContain(right);
    expect(regions).not.toContain(screen.getByRole("main"));
  });

  it("lets only the focused side's card take focus, and marks a prompt waiting on the other", () => {
    setup(theme, {
      state: {
        pending: { csv: [{ kind: "permission", requestId: "r1", turnId: "t1" }] } as never,
      },
    });
    expect(transcripts.props.get("fix")?.autoFocusPendingCard).toBe(true);
    expect(transcripts.props.get("csv")?.autoFocusPendingCard).toBe(false);
    const right = side(/^Right side/);
    expect(within(right).getByText("Needs you")).toBeInTheDocument();
    expect(within(side(/^Left side/)).queryByText("Needs you")).not.toBeInTheDocument();
  });

  it("gives focus to the side clicked or tabbed into", async () => {
    const { user, actions } = setup(theme);
    await user.click(field(side(/^Right side/)));
    expect(actions.focusSplitSide).toHaveBeenLastCalledWith("right");
    await waitFor(() => expect(side(/^Right side/)).toHaveAttribute("aria-current", "true"));
    expect(side(/^Left side/)).not.toHaveAttribute("aria-current");
  });

  it("moves to the other side with ⌥⌘\\ and closes this side with ⇧⌘\\", async () => {
    const { user, actions, store } = setup(theme);
    await user.click(field(side(/^Left side/)));
    await user.keyboard("{Meta>}{Alt>}\\{/Alt}{/Meta}");
    expect(actions.focusSplitSide).toHaveBeenLastCalledWith("right");
    await waitFor(() => expect(field(side(/^Right side/))).toHaveFocus());
    expect(store.getState().layout.selectedSessionId).toBe("csv");

    await user.keyboard("{Meta>}{Shift>}\\{/Shift}{/Meta}");
    expect(actions.closeSplitSide).toHaveBeenCalledOnce();
    expect(store.getState().layout).toMatchObject({ split: null, selectedSessionId: "fix" });
    expect(screen.queryByRole("region", { name: /side/ })).not.toBeInTheDocument();
    expect(within(screen.getByRole("banner")).getByRole("heading", { level: 1 })).toHaveTextContent(
      "Fix the failing split test",
    );
  });

  it("moves to the other side's waiting card, so ⏎ and esc answer it", async () => {
    transcripts.waiting.add("csv");
    const { user } = setup(theme);
    await user.click(field(side(/^Left side/)));
    await user.keyboard("{Meta>}{Alt>}\\{/Alt}{/Meta}");
    await waitFor(() =>
      expect(within(side(/^Right side/)).getByRole("button", { name: "Allow once" })).toHaveFocus(),
    );
    // Back again: the left side has no card, so its message field.
    await user.keyboard("{Meta>}{Alt>}\\{/Alt}{/Meta}");
    await waitFor(() => expect(field(side(/^Left side/))).toHaveFocus());
  });

  it("swaps and closes from a side's header", async () => {
    const { user, actions, store } = setup(theme);
    await user.click(within(side(/^Left side/)).getByRole("button", { name: "Swap the sides" }));
    expect(actions.swapSplitSides).toHaveBeenCalledOnce();
    expect(store.getState().layout.split).toMatchObject({ left: "csv", right: "fix" });
    expect(side(/^Left side: Flaky CSV import test/)).toBeInTheDocument();

    await user.click(
      within(side(/^Left side/)).getByRole("button", { name: "Close the left side" }),
    );
    expect(actions.closeSplitSide).toHaveBeenLastCalledWith("left");
    expect(store.getState().layout).toMatchObject({ split: null, selectedSessionId: "fix" });
  });

  it("resizes the divider from the keyboard, as a share of the column", async () => {
    // jsdom lays nothing out: give the column a width.
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
    try {
      const { user, actions, store } = setup(theme);
      const handle = screen.getByRole("separator", { name: "Resize the split view" });
      expect(handle).toHaveAttribute("aria-valuenow", "500");
      expect(handle).toHaveAttribute("aria-valuemin", "250");
      expect(handle).toHaveAttribute("aria-valuemax", "750");
      handle.focus();
      await user.keyboard("{ArrowRight}");
      expect(actions.setSplitRatio).toHaveBeenLastCalledWith(0.516);
      await user.keyboard("{End}");
      expect(store.getState().layout.split?.ratio).toBe(0.75);
    } finally {
      width.mockRestore();
    }
  });
});

/** jsdom has no DragEvent, so a drag event's pointer position is set by hand. */
function drag(
  type: "dragOver" | "drop",
  target: HTMLElement,
  dataTransfer: object,
  clientX: number,
): void {
  const event = createEvent[type](target, { dataTransfer });
  Object.defineProperty(event, "clientX", { value: clientX });
  act(() => {
    fireEvent(target, event);
  });
}

describe("dropping a session from the sidebar", () => {
  it("opens it on the half of the main column it lands on", () => {
    const known = reduceAll(emptyEngineSlice(), [
      { type: "summaries", sessions: [makeSummary("docs")] },
    ]);
    const { actions } = setup("dark", { state: { sessions: known.sessions } });
    const main = screen.getByRole("main");
    vi.spyOn(main, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const docs = screen.getByRole("button", { name: /^Docs search page/ });
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    fireEvent.dragStart(docs, { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledWith("application/x-dawg-session", "docs");

    drag("dragOver", main, dataTransfer, 600);
    expect(screen.getByText("Open on the right").parentElement).toHaveAttribute(
      "data-over",
      "true",
    );
    drag("dragOver", main, dataTransfer, 100);
    expect(screen.getByText("Open on the left").parentElement).toHaveAttribute("data-over", "true");
    drag("drop", main, dataTransfer, 100);
    expect(actions.openBeside).toHaveBeenLastCalledWith("docs", "left");
    expect(screen.queryByText("Open on the left")).not.toBeInTheDocument();
  });

  it("ignores a drag that did not start in the sidebar", () => {
    const { actions } = setup("dark");
    const main = screen.getByRole("main");
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    drag("dragOver", main, dataTransfer, 100);
    drag("drop", main, dataTransfer, 100);
    expect(screen.queryByText("Open on the left")).not.toBeInTheDocument();
    expect(actions.openBeside).not.toHaveBeenCalled();
  });
});
