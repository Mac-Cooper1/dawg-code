/**
 * Review (round 8): a durable CronCreate asks first, and its card shows the schedule and the whole
 * prompt it will send by itself later, hidden characters shown rather than obeyed.
 */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { makeEnv, permissionItem, permissionRequest } from "../transcript/testing.ts";
import { PermissionCard } from "./PermissionCard.tsx";

const LONG = "y".repeat(3000);

function durableItem(prompt: string) {
  return permissionItem({
    request: permissionRequest({
      toolName: "CronCreate",
      input: { cron: "0 * * * *", prompt, durable: true },
      title: "Keep a scheduled prompt for this folder",
      reason:
        "No rule allows CronCreate. It runs by itself, with no one asked first, in later sessions of this folder that are in this permission mode or a stricter one, until it ends or is cancelled.",
      suggestions: [],
      onceOnly: true,
    }),
  });
}

describe.each(THEMES)("PermissionCard for a durable scheduled prompt (%s)", (theme) => {
  it("shows the schedule, the whole prompt and that it runs by itself later", () => {
    renderInTheme(
      <PermissionCard
        item={durableItem(`Refresh the cert, then report.\n${LONG}`)}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv()}
      />,
      theme,
    );
    const card = screen.getByRole("region", {
      name: "Permission needed: Keep a scheduled prompt for this folder",
    });
    expect(card).toHaveTextContent("Schedule: 0 * * * *");
    expect(card).toHaveTextContent("runs by itself, with no one asked first");
    const prompt = within(card).getByRole("region", { name: "Prompt it will send" });
    // Reached from the keyboard, so a long prompt can be scrolled.
    expect(prompt).toHaveAttribute("tabindex", "0");
    expect(prompt.textContent).toBe(`Refresh the cert, then report.\n${LONG}`);
    // Not the raw input in place of it.
    expect(card).not.toHaveTextContent('"durable": true');
  });

  // Re-check (round 8): the ask is what tells the person a durable task exists.
  it("offers allow once and deny only", async () => {
    const user = userEvent.setup();
    const respondPermission = vi.fn();
    renderInTheme(
      <PermissionCard
        item={durableItem("check the deploy")}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv({ respondPermission })}
      />,
      theme,
    );
    const card = screen.getByRole("region", {
      name: "Permission needed: Keep a scheduled prompt for this folder",
    });
    expect(within(card).queryByRole("button", { name: /Always allow/ })).toBeNull();
    expect(card).toHaveTextContent("This is allowed one at a time, so it asks every time.");
    expect(card).not.toHaveTextContent("Always allow applies");
    // The shortcut for "always" does nothing here.
    const title = within(card).getByText("Keep a scheduled prompt for this folder");
    title.setAttribute("tabindex", "-1");
    title.focus();
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(respondPermission).not.toHaveBeenCalled();
    await user.click(within(card).getByRole("button", { name: /Allow once/ }));
    expect(respondPermission).toHaveBeenCalledWith(expect.any(String), {
      behavior: "allow",
      scope: "once",
    });
  });

  it("writes out characters that take no space or look like nothing", () => {
    const hidden = [
      0x200b, 0x2028, 0x2029, 0x2060, 0xfeff, 0xad, 0x34f, 0x180e, 0xfe0f, 0x3164, 0xe0041,
    ];
    const prompt = hidden.map((code) => `a${String.fromCodePoint(code)}`).join("");
    renderInTheme(
      <PermissionCard
        item={durableItem(prompt)}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv()}
      />,
      theme,
    );
    const shown = screen.getByRole("region", { name: "Prompt it will send" }).textContent ?? "";
    expect(shown).toBe(hidden.map((code) => `a\\u{${code.toString(16)}}`).join(""));
  });

  it("shows control and direction-changing characters instead of obeying them", () => {
    renderInTheme(
      <PermissionCard
        item={durableItem("run\u001b[2J this\u202e now\r\nthen \u0007stop")}
        shownAgain={false}
        autoFocus={false}
        env={makeEnv()}
      />,
      theme,
    );
    const prompt = screen.getByRole("region", { name: "Prompt it will send" });
    expect(prompt.textContent).toBe("run\\u{1b}[2J this\\u{202e} now\nthen \\u{7}stop");
    for (const hidden of ["\u001b", "\u202e", "\u0007", "\r"]) {
      expect(prompt.textContent).not.toContain(hidden);
    }
  });
});
