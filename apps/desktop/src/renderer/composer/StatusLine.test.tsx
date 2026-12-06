/**
 * The status line under the composer, in both themes: the command's lines with their colours,
 * the whole of each line kept for VoiceOver and a pointer, a muted sentence when it cannot run,
 * and nothing at all when there is nothing to show.
 */
import type { StatusLine } from "@dawg/protocol";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { StatusLineBar } from "./StatusLine.tsx";

const LINE: StatusLine = {
  command: "~/.dawg/statusline.sh",
  source: { path: "/Users/you/.dawg/settings.json", origin: "dawg", scope: "user" },
  padding: 2,
  lines: ["\u001b[32mmain\u001b[0m · Qwen3.8 · 42% of context", "second line"],
  problem: null,
  needsApproval: false,
  updatedAt: 1,
};

describe.each(THEMES)("the status line (%s)", (theme) => {
  it("shows each line with its colours, whole for VoiceOver and a pointer", () => {
    renderInTheme(<StatusLineBar statusLine={LINE} />, theme);
    const group = screen.getByRole("group", { name: "Status line" });
    expect(group).toHaveTextContent("main · Qwen3.8 · 42% of context");
    expect(group).toHaveTextContent("second line");
    expect(group.style.paddingInline).toBe("2ch");
    const first = screen.getByTitle("main · Qwen3.8 · 42% of context");
    // The colour is the theme's green, from a class; no escape codes reach the page.
    expect(first.querySelector("span[class]")).not.toBeNull();
    expect(first.textContent).not.toContain("\u001b");
  });

  it("says why it shows nothing, quietly", () => {
    renderInTheme(
      <StatusLineBar
        statusLine={{
          ...LINE,
          lines: [],
          needsApproval: true,
          problem: "The status line command waits for your approval in Settings → Project setup.",
        }}
      />,
      theme,
    );
    expect(screen.getByRole("group", { name: "Status line" })).toHaveTextContent(
      "waits for your approval",
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("is not there when the command printed nothing", () => {
    renderInTheme(<StatusLineBar statusLine={{ ...LINE, lines: ["", "\u001b[0m"] }} />, theme);
    expect(screen.queryByRole("group", { name: "Status line" })).not.toBeInTheDocument();
  });
});
