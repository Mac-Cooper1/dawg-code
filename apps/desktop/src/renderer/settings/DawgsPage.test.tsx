/**
 * Phase 6, milestone 6: Settings → Dawgs, how far a handoff goes. Milestone 13: "Pause all", and
 * the default limits on runs.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ActivityActions } from "../state/dawg-activity.ts";
import type { DawgSettingsActions } from "../state/dawg-settings.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { DawgsPage } from "./DawgsPage.tsx";

function actions(hops = 1): DawgSettingsActions &
  Pick<ActivityActions, "setPauseAll"> & {
    setDawgHops: ReturnType<typeof vi.fn>;
    setDawgDefaults: ReturnType<typeof vi.fn>;
    setPauseAll: ReturnType<typeof vi.fn>;
  } {
  return {
    readDawgSettings: vi.fn(async () => ({
      settings: { order: [], hopsPerChain: hops, pauseAll: false, budgets: { runsPerDay: 20 } },
      problem: null,
    })),
    setDawgHops: vi.fn(async (next: number) => ({
      settings: { order: [], hopsPerChain: next },
      problem: null,
    })),
    setDawgDefaults: vi.fn(async (budgets) => ({
      settings: { order: [], hopsPerChain: hops, budgets },
      problem: null,
    })),
    setPauseAll: vi.fn(async () => null),
  };
}

describe.each(THEMES)("Settings → Dawgs (%s)", (theme) => {
  it("shows the hop limit and changes it", async () => {
    const api = actions();
    renderInTheme(<DawgsPage actions={api} />, theme);
    const one = await screen.findByRole("radio", {
      name: "One step: a teammate does the work itself",
    });
    expect(one).toBeChecked();
    expect(screen.getAllByRole("radio")).toHaveLength(4);
    fireEvent.click(screen.getByRole("radio", { name: /^2 steps/ }));
    await waitFor(() => expect(api.setDawgHops).toHaveBeenCalledWith(2));
    await waitFor(() => expect(screen.getByRole("radio", { name: /^2 steps/ })).toBeChecked());
    expect(screen.getByText(/It is a fence, not a separate computer/)).toBeInTheDocument();
  });

  it("puts the choice back, and says why, when it could not be saved", async () => {
    const api = actions(3);
    api.setDawgHops.mockResolvedValueOnce({ error: "The engine is not running." });
    renderInTheme(<DawgsPage actions={api} />, theme);
    await screen.findByRole("radio", { name: /^3 steps/ });
    fireEvent.click(screen.getByRole("radio", { name: /^4 steps/ }));
    expect(
      await screen.findByText("The setting could not be saved. The engine is not running."),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^3 steps/ })).toBeChecked();
  });
});

describe.each(THEMES)("Settings → Dawgs, milestone 13 (%s)", (theme) => {
  it("pauses all dawgs, and says what that does", async () => {
    const api = actions();
    renderInTheme(<DawgsPage actions={api} />, theme);
    const pause = await screen.findByRole("switch", { name: "Pause all dawgs" });
    expect(pause).toHaveAccessibleDescription(
      "Nothing starts by itself until you resume them, and a run at work stops where it is. Their messages wait, and none is lost.",
    );
    expect(pause).not.toBeChecked();
    fireEvent.click(pause);
    await waitFor(() => expect(api.setPauseAll).toHaveBeenCalledWith(true));
    expect(pause).toBeChecked();
  });

  it("shows the default limits and saves one, the others kept", async () => {
    const api = actions();
    const user = userEvent.setup();
    renderInTheme(<DawgsPage actions={api} />, theme);
    const runs = await screen.findByRole("textbox", { name: "Runs a day" });
    expect(runs).toHaveValue("20");
    expect(screen.getByRole("textbox", { name: "Tokens in a run" })).toHaveValue("2,000,000");
    expect(screen.getByRole("textbox", { name: "Room in its home" })).toHaveValue("10");
    const minutes = screen.getByRole("textbox", { name: "Minutes of work in a run" });
    await user.clear(minutes);
    await user.type(minutes, "45{Enter}");
    await waitFor(() =>
      expect(api.setDawgDefaults).toHaveBeenCalledWith({ runsPerDay: 20, minutesPerRun: 45 }),
    );
    // Not a whole number: put back, and nothing sent.
    const room = screen.getByRole("textbox", { name: "Room in its home" });
    await user.clear(room);
    await user.type(room, "lots{Enter}");
    expect(room).toHaveValue("10");
    expect(api.setDawgDefaults).toHaveBeenCalledTimes(1);
    // The background-work settings are milestone 16's: not here yet.
    expect(screen.queryByText(/after Dawg Code quits/)).toBeNull();
    expect(
      within(document.body).getByText(/tokens the model already holds are free/),
    ).toBeVisible();
  });
});
