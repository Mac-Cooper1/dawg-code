/**
 * Auto mode in the transcript (Phase 5, round 7), in both themes: a call its safety check let run
 * is marked in its header and its name, with the check's reason in the body; a permission card
 * the check sent to the person says so; a call that never met the check shows neither.
 */
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PermissionCard } from "../cards/PermissionCard.tsx";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { ToolCard } from "./ToolCard.tsx";
import { makeEnv, permissionItem, permissionRequest, toolItem } from "./testing.ts";

const allowed = {
  decision: "allow" as const,
  reason: "Running the project's tests is part of what you asked for.",
  answered: true,
};

describe.each(THEMES)("auto mode on tool cards (%s)", (theme) => {
  it("marks a call the check let run, and gives its reason in the body", () => {
    renderInTheme(<ToolCard item={toolItem({ autoMode: allowed })} open env={makeEnv()} />, theme);
    const header = screen.getByRole("button", { name: /allowed by auto mode/ });
    const mark = within(header).getByText("allowed by auto mode");
    expect(mark).toHaveAttribute("title", allowed.reason);
    expect(mark.querySelector("svg")).not.toBeNull();
    expect(
      screen.getByText(`Allowed by auto mode’s safety check: ${allowed.reason}`),
    ).toBeVisible();
  });

  it("shows the reason as text, never as markup", () => {
    const reason = "<img src=x onerror=alert(1)> **bold**";
    renderInTheme(
      <ToolCard item={toolItem({ autoMode: { ...allowed, reason } })} open env={makeEnv()} />,
      theme,
    );
    expect(screen.getByText(`Allowed by auto mode’s safety check: ${reason}`)).toBeVisible();
    expect(document.querySelector("img")).toBeNull();
  });

  it("shows nothing for a call that never met the check", () => {
    renderInTheme(<ToolCard item={toolItem()} open env={makeEnv()} />, theme);
    expect(screen.queryByText(/auto mode/i)).toBeNull();
  });
});

describe.each(THEMES)("auto mode on permission cards (%s)", (theme) => {
  it("says the check left the call to the person, with its reason", () => {
    renderInTheme(
      <PermissionCard
        item={permissionItem({
          request: permissionRequest({
            reason: "Auto mode's safety check asks you to decide: Nobody asked for a CI change.",
            autoMode: {
              decision: "ask",
              reason: "Nobody asked for a CI change.",
              answered: true,
            },
          }),
        })}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv()}
      />,
      theme,
    );
    const card = screen.getByRole("region", { name: /Permission needed/ });
    expect(within(card).getByText("Auto mode’s safety check left this one to you.")).toBeVisible();
    expect(within(card).getByText(/Nobody asked for a CI change\./)).toBeVisible();
  });

  it("says when the check gave no answer", () => {
    renderInTheme(
      <PermissionCard
        item={permissionItem({
          request: permissionRequest({
            autoMode: {
              decision: "ask",
              reason: "Auto mode's safety check took longer than 30 s.",
              answered: false,
            },
          }),
        })}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv()}
      />,
      theme,
    );
    expect(
      screen.getByText("Auto mode’s safety check gave no answer, so this one is yours."),
    ).toBeVisible();
  });

  it("says nothing about auto mode outside it", () => {
    renderInTheme(
      <PermissionCard
        item={permissionItem()}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv()}
      />,
      theme,
    );
    expect(screen.queryByText(/auto mode/i)).toBeNull();
  });
});
