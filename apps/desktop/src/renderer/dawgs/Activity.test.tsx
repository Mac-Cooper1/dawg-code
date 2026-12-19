/**
 * Phase 6, milestone 13: a dawg's Activity view, in both themes, on the real store and the mock
 * engine's team "alone" (the approved design's afternoon): the runs by day with the unread ones
 * marked and counted on the tab; a report card with its four sections, "Nothing" where one is
 * empty; a run that waits, answered in its transcript; a run stopped; and its words written out.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { THEMES } from "../test/render.tsx";
import { REPORT_WORDS } from "./report-words.ts";
import { dawgsWindow } from "./testing.tsx";

const REX = "d-rex00000";
const SCOUT = "d-scout000";
const MOOSE = "d-moose000";

const main = () => screen.getByRole("main");
const runs = (name: string) => screen.getByRole("navigation", { name: `${name}’s runs` });
const tab = () => within(main()).getByRole("tab", { name: /^Activity/ });

describe.each(THEMES)("the Activity view (%s)", (theme) => {
  it("lists a dawg's runs by day, newest first, and marks the report to read until it shows", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    expect(document.documentElement.dataset.theme).toBe(theme);
    await act(async () => store.getState().actions.openDawg(MOOSE));
    // The count of reports to read is on the tab before Activity shows.
    await waitFor(() => expect(tab()).toHaveAccessibleName("Activity, 1 report to read"));
    expect(
      within(main())
        .getAllByRole("tab")
        .map((one) => one.textContent),
    ).toEqual(["Chat", "Activity1", "Jobs", "Workspace", "Memory", "About"]);

    await user.click(tab());
    const list = await screen.findByRole("navigation", { name: "Moose’s runs" });
    const rows = within(list).getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Update the CSV test files for 0.9's date order."),
      expect.stringContaining("Make the CSV import read day-first dates"),
    ]);
    expect(within(list).getByRole("heading", { name: "Today" })).toBeInTheDocument();
    // The newest shows, and so is read: no dot on it, and none on the tab.
    expect(rows[0]).toHaveAttribute("aria-current", "true");
    await waitFor(() => expect(tab()).toHaveAccessibleName("Activity"));
    await waitFor(() =>
      expect(store.getState().dawgs.runs[MOOSE]?.["r-000000000006"]?.read).toBe(true),
    );

    // Its card: stopped at a limit, neutrally; its answer; and the four things it left.
    const card = screen.getByRole("region", { name: "Report: Stopped at a limit" });
    expect(card).toHaveTextContent("It stopped at its limit of 30 minutes of work in a run.");
    expect(within(card).getByText("tally/tests/data/refunds.csv")).toBeInTheDocument();
    expect(within(card).getByText("and 6 more")).toBeInTheDocument();
    const nothing = within(card).getAllByText("Nothing");
    // Remembered and Nobody answered are empty; Held back says what waits for approval.
    expect(nothing).toHaveLength(2);
    expect(card).toHaveTextContent("Hooks in tally/.dawg/settings.json were not run");
  });

  it("answers a run's ask in its transcript, and shows its report when it ends", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.openDawg(SCOUT, "activity"));
    const list = await screen.findByRole("navigation", { name: "Scout’s runs" });
    const waiting = within(list).getAllByRole("button")[0];
    expect(waiting).toHaveTextContent("Waiting on you");
    // Its message is not the person's: it says it was sent from elsewhere.
    const sent = await screen.findByRole("article", {
      name: "This was sent from elsewhere, not typed in a chat",
    });
    expect(sent).toHaveTextContent("Find out how other apps read a date like 03/04");
    const allow = await screen.findByRole("button", { name: /Allow once/ });
    await user.click(allow);
    const card = await screen.findByRole(
      "region",
      { name: "Report: Finished" },
      { timeout: 10_000 },
    );
    expect(card).toHaveTextContent("All three apps guess the order");
    expect(card).toHaveTextContent("sheets-help.example explains how spreadsheets read dates");
    // Seen as it ended: read at once.
    await waitFor(() =>
      expect(
        Object.values(store.getState().dawgs.runs[SCOUT] ?? {}).every((run) => run.read !== false),
      ).toBe(true),
    );
  });

  it("opens a dawg at its run from a notification main raised", async () => {
    const { bridge, store } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.showAllDawgs());
    await act(async () =>
      bridge.openDawgFromNotification({ dawgId: MOOSE, runId: "r-000000000005" }),
    );
    const list = await screen.findByRole("navigation", { name: "Moose’s runs" });
    await waitFor(() =>
      expect(within(list).getByRole("button", { current: true })).toHaveTextContent(
        "Make the CSV import read day-first dates",
      ),
    );
    expect(screen.getByRole("region", { name: "Report: Finished" })).toBeInTheDocument();
  });

  it("acts from the card: a grant for what nobody answered, Undo, and a chat to go on", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.openDawg(REX, "activity"));
    const list = await screen.findByRole("navigation", { name: "Rex’s runs" });
    await user.click(within(list).getByRole("button", { name: /Write three lines on what moved/ }));
    const card = await screen.findByRole("region", { name: "Report: Needs you" });
    // Its figures against its limits.
    expect(main()).toHaveTextContent(/2 min of work, of its 30 · 58K tokens, of 2M/);

    // The grant that would have let it hand work to Moose, given from the card.
    await user.click(
      within(card).getByRole("button", { name: "Let Rex hand work to Moose from now on" }),
    );
    await within(card).findByText("Rex may hand work to Moose now.");
    expect(store.getState().dawgs.details[REX]?.grants?.dawgs).toContain(MOOSE);

    // What it remembered, undone and put back.
    const undo = await within(card).findByRole("button", {
      name: "Undo: The notes for 0.9 are checked.",
    });
    await user.click(undo);
    await within(card).findByRole("button", {
      name: "Remember it again: The notes for 0.9 are checked.",
    });

    // A chat to go on from it, with the report attached to its next message (second look): not
    // in the message field, where it would be sent as the person's own words.
    await user.click(screen.getByRole("button", { name: "Continue in chat" }));
    let chatId = "";
    await waitFor(() => {
      const { place } = store.getState().layout.dawgs;
      expect(place.kind === "dawg" && place.page).toBe("chat");
      chatId = place.kind === "dawg" ? (place.chatId ?? "") : "";
      expect(chatId).not.toBe(store.getState().dawgs.mainChats[REX]);
      expect(store.getState().ui.quotes[chatId]?.text).toContain(
        "> Moved: the notes for 0.9 are written and checked.",
      );
    });
    expect(store.getState().ui.drafts[chatId] ?? "").toBe("");
    const attached = await screen.findByRole("region", { name: /^The report of the run of / });
    expect(attached).toHaveTextContent("Moved: the notes for 0.9 are written and checked.");
    expect(attached).toHaveTextContent(REPORT_WORDS.quoteGoes);
    await user.click(within(attached).getByRole("button", { name: REPORT_WORDS.quoteRemove }));
    expect(store.getState().ui.quotes[chatId]).toBeUndefined();
  });

  it("stops a run at work, and the report says the person stopped it", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.openDawg(REX, "activity"));
    await within(await screen.findByRole("navigation", { name: "Rex’s runs" })).findByText(
      "Working",
    );
    await user.click(screen.getByRole("button", { name: "Stop Rex’s run" }));
    const card = await screen.findByRole("region", { name: "Report: Stopped" });
    expect(card).toHaveTextContent("The person stopped it.");
    expect(runs("Rex")).toBeInTheDocument();
  });
});

describe("a run's title (review)", () => {
  it("is cut whole characters at a time", async () => {
    const { titleOf } = await import("./run-format.ts");
    type Run = Parameters<typeof titleOf>[0];
    const run = (asked: string, why: Run["run"] = { cause: "send", from: null }) =>
      ({ asked, run: why }) as Run;
    const title = titleOf(run("👨‍👩‍👧‍👦".repeat(250)));
    expect([...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(title)]).toHaveLength(
      200,
    );
    expect(title.endsWith("👨‍👩‍👧‍👦…")).toBe(true);
    expect(titleOf(run("\n  Short.\nMore."))).toBe("Short.");
    // Milestone 15: a job's run is called by its job's name, never its prompt.
    const job = { id: "0a1b2c3d", name: "Weekly check", schedule: "every Monday at 09:00" };
    expect(titleOf(run("Check it.", { cause: "job", from: null, job }))).toBe("Weekly check");
  });

  it("says what started a message that nobody typed in a chat", async () => {
    const { REPORT_WORDS } = await import("./report-words.ts");
    expect(REPORT_WORDS.sentBy("send")).toBe("Sent from elsewhere");
    expect(REPORT_WORDS.sentBy("job")).toBe("From a job");
    expect(REPORT_WORDS.sentBy("trigger")).toBe("From a trigger");
  });
});
