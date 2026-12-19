/**
 * A dawg's limits (Phase 6, milestone 13), typed into the moment their fields show. The app renders
 * outside `act`, so what React does after a field shows comes later, with the first key already in.
 */
import { DAWG_RUN_BUDGETS, type DawgRunBudget } from "@dawg/protocol";
import userEvent from "@testing-library/user-event";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { LimitRows } from "./Limits.tsx";

const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  root?.unmount();
  host?.remove();
  root = null;
  host = null;
  react.IS_REACT_ACT_ENVIRONMENT = true;
});

describe("the limit fields", () => {
  it("keep what is typed the moment they show", async () => {
    react.IS_REACT_ACT_ENVIRONMENT = false;
    host = document.createElement("div");
    document.body.append(host);
    const place = host;
    const shown = new Promise<HTMLInputElement>((resolve) => {
      const look = new MutationObserver(() => {
        const field = place.querySelector<HTMLInputElement>("input[id$='-minutesPerDay']");
        if (field === null) return;
        look.disconnect();
        resolve(field);
      });
      look.observe(place, { childList: true, subtree: true });
    });
    const saved: [DawgRunBudget, number | null][] = [];
    root = createRoot(place);
    root.render(
      <LimitRows
        idPrefix="test"
        values={{ ...DAWG_RUN_BUDGETS }}
        onSave={async (key, value) => {
          saved.push([key, value]);
          return null;
        }}
      />,
    );
    const minutes = await shown;
    const user = userEvent.setup({ pointerEventsCheck: 0, delay: null });
    await user.clear(minutes);
    await user.type(minutes, "60");
    expect(minutes).toHaveValue("60");
    await user.keyboard("{Enter}");
    expect(saved).toEqual([["minutesPerDay", 60]]);
  });
});
