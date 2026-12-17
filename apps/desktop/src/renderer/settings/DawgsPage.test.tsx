/** Phase 6, milestone 6: Settings → Dawgs, how far a handoff goes. */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DawgSettingsActions } from "../state/dawg-settings.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { DawgsPage } from "./DawgsPage.tsx";

function actions(hops = 1): DawgSettingsActions & {
  setDawgHops: ReturnType<typeof vi.fn>;
} {
  return {
    readDawgSettings: vi.fn(async () => ({
      settings: { order: [], hopsPerChain: hops },
      problem: null,
    })),
    setDawgHops: vi.fn(async (next: number) => ({
      settings: { order: [], hopsPerChain: next },
      problem: null,
    })),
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
