/**
 * Phase 6, milestone 14 (second look): a coding session's Workflow hands a step to a dawg, and the
 * person decides on a card of its own, in plain words: "Allow this step" (⏎) for this one, "Allow
 * for this session" (⌘⏎) for the session's workflows until it closes, with no rule, or "Say no".
 */
import type { Dawg, PermissionRequest } from "@dawg/protocol";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createTestStore, renderWithStore } from "../app/testing.tsx";
import type { PermissionItem } from "../state/types.ts";
import { THEMES } from "../test/render.tsx";
import { makeEnv, permissionItem, permissionRequest } from "../transcript/testing.ts";
import { PermissionCard } from "./PermissionCard.tsx";

const T0 = 1_763_800_000_000;

const SCOUT: Dawg = {
  id: "d-scout001",
  handle: "scout",
  name: "Scout",
  role: "Researcher",
  description: "Finds things.",
  picture: { kind: "drawing", drawing: "hound", color: "blue" },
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
};

const STEP: PermissionRequest = permissionRequest({
  toolCallId: "wf-1-dawg-0",
  toolName: "Workflow",
  input: { dawg: "scout", message: "Find the launch date." },
  title: "Let this session's workflow hand work to Scout (@scout)?",
  reason: "A workflow the model wrote here hands a step to Scout.",
  suggestions: [],
  dawgStep: { to: { id: SCOUT.id, name: "Scout", handle: "scout" }, message: "Find the date‮." },
});

function render(theme: "dark" | "light", item: PermissionItem) {
  const env = makeEnv();
  const { store } = createTestStore((base) => ({
    dawgs: { ...base.dawgs, phase: "ready", dawgs: { [SCOUT.id]: SCOUT } },
  }));
  renderWithStore(<PermissionCard item={item} shownAgain={false} autoFocus env={env} />, {
    theme,
    store,
  });
  return env;
}

const card = () =>
  screen.getByRole("region", {
    name: "A workflow's step: Let this session's workflow hand work to Scout (@scout)?",
  });

describe.each(THEMES)("the card for a workflow's step to a dawg (%s)", (theme) => {
  it("says what it allows in plain words, and allows this step alone with ⏎", () => {
    const env = render(theme, permissionItem({ request: STEP }));
    expect(within(card()).getByText(STEP.title)).toBeInTheDocument();
    // What hides or reorders text is written out.
    expect(within(card()).getByText("Find the date\\u{202e}.")).toBeInTheDocument();
    expect(within(card()).queryByText(/Always allow|Allow once/)).toBeNull();
    const one = within(card()).getByRole("button", { name: /Allow this step/ });
    expect(one).toHaveFocus();
    expect(within(card()).getByRole("button", { name: /Allow for this session/ })).toBeTruthy();
    fireEvent.keyDown(card(), { key: "Enter" });
    expect(env.respondPermission).toHaveBeenCalledWith(STEP.requestId, {
      behavior: "allow",
      scope: "once",
    });
  });

  it("allows the session's steps to Scout with ⌘⏎, and saves no rule", () => {
    const env = render(theme, permissionItem({ request: STEP }));
    fireEvent.click(within(card()).getByRole("button", { name: /Allow for this session/ }));
    expect(env.respondPermission).toHaveBeenCalledWith(STEP.requestId, {
      behavior: "allow",
      scope: "always",
      rules: [],
    });
  });

  it("says no with esc", () => {
    const env = render(theme, permissionItem({ request: STEP }));
    fireEvent.keyDown(card(), { key: "Escape" });
    expect(env.respondPermission).toHaveBeenCalledWith(STEP.requestId, { behavior: "deny" });
  });
});
