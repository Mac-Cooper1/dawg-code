/**
 * Phase 6, milestone 13: the Dawgs tab while dawgs work alone, in both themes, on the real store and
 * the mock engine's team "alone": All dawgs with who has a report to read and "Read the report";
 * "Pause all" from All dawgs, its headline and the roster's strip, and Resume; a dawg muted from
 * its row's menu; a run that waits, linked above its chat; and About's own limits.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { THEMES } from "../test/render.tsx";
import { dawgsWindow } from "./testing.tsx";

const SCOUT = "d-scout000";
const BISCUIT = "d-biscuit0";

const main = () => screen.getByRole("main");
const roster = () => screen.getByRole("navigation", { name: "Dawgs" });

describe.each(THEMES)("dawgs at work alone (%s)", (theme) => {
  it("says on All dawgs who needs the person, who works, and who has a report to read", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.showAllDawgs());
    await waitFor(() =>
      expect(within(main()).getByRole("heading", { level: 2 })).toHaveTextContent(
        "Scout needs you. Rex is working.",
      ),
    );
    expect(main()).toHaveTextContent("Moose has a report to read.");
    // Moose's card opens its report.
    await user.click(within(main()).getByRole("button", { name: "Read the report, Moose" }));
    await screen.findByRole("region", { name: "Report: Stopped at a limit" });
  });

  it("pauses all dawgs from All dawgs, and resumes them from the roster", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.showAllDawgs());
    await user.click(await within(main()).findByRole("button", { name: "Pause all" }));
    const headline = await within(main()).findByRole("heading", { name: "All dawgs are paused" });
    expect(headline.parentElement).toHaveTextContent(
      "Nothing starts by itself until you resume them. Their messages wait, and none is lost. Scout’s question stays open.",
    );
    // Every dawg shows paused but Scout, whose question waits.
    await waitFor(() =>
      expect(within(roster()).getByRole("button", { name: /^Rex, Lead, Paused/ })).toBeVisible(),
    );
    expect(
      within(roster()).getByRole("button", { name: /^Scout, Researcher, Needs you/ }),
    ).toBeVisible();
    expect(store.getState().dawgs.activity.pauseAll).toBe(true);
    // Rex's run at work stopped where it was.
    await waitFor(() =>
      expect(
        Object.values(store.getState().dawgs.runs["d-rex00000"] ?? {}).some(
          (run) => run.report?.why === "You paused all dawgs, so it stopped where it was.",
        ),
      ).toBe(true),
    );

    const strip = within(roster())
      .getAllByRole("status")
      .find((one) => one.textContent?.includes("All dawgs are paused"));
    if (strip === undefined) throw new Error("no strip");
    expect(strip).toHaveTextContent("All dawgs are paused");
    await user.click(within(strip).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(store.getState().dawgs.activity.pauseAll).toBe(false));
    expect(within(main()).getByRole("button", { name: "Pause all" })).toBeVisible();
  });

  it("mutes a dawg's notifications from its row, and shows the crossed bell", async () => {
    const { store, user, bridge } = await dawgsWindow(theme, "alone");
    await user.click(await screen.findByRole("button", { name: "More for Biscuit" }));
    await user.click(await screen.findByRole("menuitem", { name: "Mute notifications" }));
    await waitFor(() => expect(store.getState().settings.mutedDawgs).toEqual([BISCUIT]));
    expect(
      within(roster()).getByRole("button", { name: /^Biscuit, .*Notifications muted$/ }),
    ).toBeVisible();
    expect((await bridge.settings.get()).mutedDawgs).toEqual([BISCUIT]);
    await user.click(screen.getByRole("button", { name: "More for Biscuit" }));
    await user.click(await screen.findByRole("menuitem", { name: "Unmute notifications" }));
    await waitFor(() => expect(store.getState().settings.mutedDawgs).toEqual([]));
  });

  it("links a run that waits from above its dawg's chat", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.openDawg(SCOUT, "activity"));
    await screen.findByRole("button", { name: /Allow once/ });
    await act(async () => store.getState().actions.openDawg(SCOUT, "chat"));
    const strip = await within(main()).findByText(
      "A run of Scout’s waits for you: open a new site.",
    );
    await user.click(
      within(strip.parentElement as HTMLElement).getByRole("button", { name: "Open the run" }),
    );
    await screen.findByRole("button", { name: /Allow once/ });
    expect(within(main()).getByRole("tab", { name: /^Activity/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("sets a dawg's own limit in About, and puts it back to the default", async () => {
    const { store, user } = await dawgsWindow(theme, "alone");
    await act(async () => store.getState().actions.openDawg(BISCUIT, "about"));
    const minutes = await screen.findByRole("textbox", { name: "Minutes of work a day" });
    expect(minutes).toHaveValue("240");
    expect(minutes).toHaveAccessibleDescription("The default");
    await user.clear(minutes);
    await user.type(minutes, "60");
    // What was typed is still there, in the field that shows, when Return is pressed.
    expect(minutes).toBeInTheDocument();
    expect(minutes).toHaveFocus();
    expect(minutes).toHaveValue("60");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(store.getState().dawgs.details[BISCUIT]?.budgets).toEqual({ minutesPerDay: 60 }),
    );
    expect(minutes).toHaveAccessibleDescription("Its own. The default is 240.");
    await user.click(
      screen.getByRole("button", { name: "Use the default for minutes of work a day" }),
    );
    await waitFor(() => expect(store.getState().dawgs.details[BISCUIT]?.budgets).toEqual({}));
    expect(minutes).toHaveValue("240");
  });
});
