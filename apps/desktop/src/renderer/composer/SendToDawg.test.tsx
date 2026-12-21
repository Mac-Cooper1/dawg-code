/**
 * Phase 6, milestone 14: "Send to a dawg…" in a coding session, in both themes: the dawgs with
 * their roles and states, what the chosen one gets, choosing from the keyboard, sending, a refusal
 * in the engine's words, and Cancel.
 */
import type { Dawg, SubagentColor } from "@dawg/protocol";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import { NO_WAIT_WORDS } from "../dawgs/handoff-words.ts";
import { THEMES } from "../test/render.tsx";
import { SendToDawg, sendState } from "./SendToDawg.tsx";

const T0 = 1_763_800_000_000;
const SESSION = "s-csv";
const WORDS = "Find out how other apps read a date like 03/04 in a CSV file.";

function dawg(
  id: string,
  name: string,
  role: string,
  color: SubagentColor,
  state: Partial<Pick<Dawg, "state" | "stateDetail" | "paused">> = {},
): Dawg {
  return {
    id,
    handle: name.toLowerCase(),
    name,
    role,
    description: `${name} helps.`,
    picture: { kind: "drawing", drawing: "hound", color },
    state: "resting",
    stateDetail: null,
    mode: "default",
    tools: "all",
    skills: "all",
    model: null,
    effort: null,
    paused: false,
    createdAt: T0,
    updatedAt: T0,
    ...state,
  };
}

const REX = dawg("d-rex00001", "Rex", "Lead", "orange", { state: "working" });
const SCOUT = dawg("d-scout001", "Scout", "Researcher", "blue", {
  state: "needs-you",
  stateDetail: "open a new site",
});
const BISCUIT = dawg("d-biscuit1", "Biscuit", "Writer", "yellow", {
  stateDetail: "At today's limit of 48 runs: its messages wait until tomorrow",
});
const JUNIPER = dawg("d-juniper1", "Juniper", "Reviewer", "purple", {
  state: "paused",
  paused: true,
});

function show(
  theme: "dark" | "light",
  options: { draft?: string; open?: boolean; last?: string } = {},
) {
  const team = [REX, SCOUT, BISCUIT, JUNIPER];
  const { store, actions } = createTestStore((base) => ({
    dawgs: {
      ...base.dawgs,
      phase: "ready",
      dawgs: Object.fromEntries(team.map((d) => [d.id, d])),
      made: team.map((d) => d.id),
    },
    ui: {
      ...base.ui,
      sendToDawg: options.open === false ? null : SESSION,
      ...(options.last === undefined ? {} : { sentToLast: options.last }),
    },
  }));
  actions.openSendToDawg.mockImplementation((id) =>
    store.setState({ ui: { ...store.getState().ui, sendToDawg: id } }),
  );
  const onSent = vi.fn();
  renderWithStore(
    <SendToDawg sessionId={SESSION} draft={options.draft ?? WORDS} onSent={onSent} />,
    { theme, store },
  );
  return { actions, onSent, store };
}

const dialog = () => screen.getByRole("dialog", { name: "Send to a dawg" });
const option = (name: string) =>
  within(dialog()).getByRole("option", { name: new RegExp(`^${name}`) });

describe.each(THEMES)("Send to a dawg… (%s)", (theme) => {
  it("lists every dawg with its role and state, and says what the chosen one gets", async () => {
    show(theme, { last: SCOUT.id });
    expect(within(dialog()).getByText("Send to a dawg")).toBeTruthy();
    const list = within(dialog()).getByRole("listbox", { name: "Which dawg" });
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual([
      "RexLeadWorking",
      "ScoutResearcherNeeds you",
      "BiscuitWriterTomorrow",
      "JuniperReviewerPaused",
    ]);
    // The one chosen last is chosen again, and has the focus.
    expect(option("Scout").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.activeElement).toBe(option("Scout")));
    expect(within(dialog()).getByText(NO_WAIT_WORDS.says("Scout"))).toBeTruthy();
    expect(within(dialog()).getByRole("button", { name: "Send to Scout" })).toBeTruthy();
  });

  it("chooses with the arrows and sends with Enter, then empties the composer", async () => {
    const { actions, onSent } = show(theme, { last: SCOUT.id });
    const list = within(dialog()).getByRole("listbox");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(option("Rex").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(option("Rex"));
    fireEvent.keyDown(list, { key: "End" });
    expect(option("Juniper").getAttribute("aria-selected")).toBe("true");
    // A paused dawg keeps the message in its inbox: the words say so.
    expect(within(dialog()).getByText(NO_WAIT_WORDS.paused("Juniper"))).toBeTruthy();
    fireEvent.keyDown(list, { key: "Home" });
    await act(async () => {
      fireEvent.keyDown(list, { key: "Enter" });
    });
    expect(actions.sendToDawg).toHaveBeenCalledWith(SESSION, REX.id, WORDS);
    expect(onSent).toHaveBeenCalledOnce();
  });

  it("shows a refusal in the engine's words, and keeps the words", async () => {
    const { actions, onSent } = show(theme);
    actions.sendToDawg.mockResolvedValueOnce("Rex has 100 messages waiting already.");
    await act(async () => {
      fireEvent.click(within(dialog()).getByRole("button", { name: "Send to Rex" }));
    });
    expect(within(dialog()).getByRole("alert").textContent).toBe(
      "Rex has 100 messages waiting already.",
    );
    expect(onSent).not.toHaveBeenCalled();
  });

  it("sends nothing while the composer is empty, and Cancel closes it", () => {
    const { actions } = show(theme, { draft: "  " });
    const send = within(dialog()).getByRole("button", { name: "Send to Rex" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog()).getByText(NO_WAIT_WORDS.nothingToSend)).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    expect(actions.openSendToDawg).toHaveBeenCalledWith(null);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens from its button beside Send", () => {
    const { actions } = show(theme, { open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More ways to send" }));
    expect(actions.openSendToDawg).toHaveBeenCalledWith(SESSION);
    expect(dialog()).toBeTruthy();
  });
});

describe("a dawg's state in the list", () => {
  it("says nothing while it rests, and Tomorrow at a day's limit", () => {
    expect(sendState({ state: "resting", stateDetail: null })).toBe("");
    expect(sendState(BISCUIT)).toBe("Tomorrow");
    expect(sendState(SCOUT)).toBe("Needs you");
  });
});
