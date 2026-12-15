/**
 * Phase 6, milestone 6: About's "May hand work to", in both themes, against the mock engine: a
 * teammate chosen there is the dawg's grant at once, and every dawg is one choice of its own.
 */
import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { THEMES } from "../test/render.tsx";
import { dawgsWindow } from "./testing.tsx";

const REX = "d-rex00000";

describe.each(THEMES)("whom a dawg may hand work to (%s)", (theme) => {
  it("is given and taken back at once in About", async () => {
    const { user, store } = await dawgsWindow(theme, "five");
    await act(async () => store.getState().actions.openDawg(REX, "about"));
    const group = await screen.findByRole("group", { name: "May hand work to" });
    const moose = await within(group).findByRole("button", { name: "Moose" });
    expect(moose).toHaveAttribute("aria-pressed", "false");
    expect(within(group).queryByRole("button", { name: "Rex" })).toBeNull();
    expect(group.parentElement).toHaveTextContent("Rex asks you the first time");

    await user.click(moose);
    await waitFor(() => expect(moose).toHaveAttribute("aria-pressed", "true"));
    const read = await store.getState().actions.readHandoffGrant(REX);
    expect(read).toEqual({ dawgs: ["d-moose000"] });
    // Nothing waits for Save changes: it is the person's grant, made as they choose it.
    expect(screen.queryByRole("region", { name: "Save changes" })).toBeNull();

    await user.click(within(group).getByRole("button", { name: "Every dawg" }));
    await waitFor(() =>
      expect(within(group).getByRole("button", { name: "Every dawg" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    expect(within(group).getByRole("button", { name: "Scout" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(within(group).getByRole("button", { name: "Every dawg" }));
    await waitFor(() => expect(moose).toHaveAttribute("aria-pressed", "false"));
    expect(await store.getState().actions.readHandoffGrant(REX)).toEqual({ dawgs: [] });
  });
});
