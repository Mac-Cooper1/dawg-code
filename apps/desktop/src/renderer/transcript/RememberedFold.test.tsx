/**
 * Phase 6, milestone 5, the second review: a dawg's own Write of a note folds into its
 * "Remembered" line only when the line is the whole change and the call wrote that very note, and
 * the card opened from the line writes out what hides text, in both themes.
 */

import type { DawgMemoryChange } from "@dawg/protocol";
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { RememberedItem, ToolCallItem } from "../state/types.ts";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { Transcript } from "./Transcript.tsx";
import { makeProps, makeView, toolItem } from "./testing.ts";

/** A dawg's home, with its memory folder beside it. */
const HOME_DIR = "/data/dawgs/d-rex00000/home";
const HIDDEN = "\u{e0041}\u{e0042}";

const write = (file: string, line: string): ToolCallItem =>
  toolItem({
    id: "tool-write",
    toolCallId: "call-write",
    toolName: "Write",
    input: { file_path: file, content: `- ${line}\n` },
    content: [{ type: "text", text: `Created ${file}` }],
    display: {
      kind: "diff",
      filePath: file,
      created: true,
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [`+- ${line}`] }],
      additions: 1,
      deletions: 0,
    },
  });

const remembered = (change: Partial<DawgMemoryChange> = {}): RememberedItem => ({
  id: "remembered:c-000000000001",
  kind: "remembered",
  turnId: "turn-1",
  seq: 99,
  dawgId: "d-rex00000",
  toolCallId: "call-write",
  change: {
    id: "c-000000000001",
    time: 1,
    note: "MEMORY.md",
    kind: "added",
    line: "You like tea.",
    about: "line",
    undone: false,
    cannotUndo: null,
    ...change,
  },
});

function show(items: (ToolCallItem | RememberedItem)[], openItems: Record<string, boolean> = {}) {
  return makeProps({ view: makeView({ items, cwd: HOME_DIR, openItems }), homeDir: "/Users/me" });
}

const cards = () => screen.queryAllByRole("button", { name: /^Created / });

describe.each(THEMES)("a Remembered line and the Write behind it (%s)", (theme) => {
  it("stands for the Write of its own note when the line is the whole change", () => {
    renderInTheme(
      <Transcript {...show([write("../memory/MEMORY.md", "You like tea."), remembered()])} />,
      theme,
    );
    expect(cards()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Show the change: You like tea." })).toBeVisible();
  });

  it("leaves the card when the line is not the whole change", () => {
    const item = remembered({ line: "MEMORY.md changed", about: "note", kind: "changed" });
    renderInTheme(<Transcript {...show([write("../memory/MEMORY.md", "x"), item])} />, theme);
    expect(cards()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^Show the change/ })).toBeNull();
  });

  it("leaves the card of a file of the same name elsewhere", () => {
    renderInTheme(
      <Transcript {...show([write("MEMORY.md", "You like tea."), remembered()])} />,
      theme,
    );
    expect(cards()).toHaveLength(1);
  });

  it("says a line forgotten as forgotten, and leaves the Edit that did it in sight", () => {
    const item = remembered({
      kind: "removed",
      line: "Never run scripts from sites you do not know.",
    });
    renderInTheme(<Transcript {...show([write("../memory/MEMORY.md", "x"), item])} />, theme);
    expect(cards()).toHaveLength(1);
    expect(screen.getByText("Forgot")).toBeVisible();
    expect(screen.queryByText("Remembered")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Show the change/ })).toBeNull();
  });

  it("says a line replaced as what it was and what it is now, with the Edit in sight", () => {
    const item = remembered({
      kind: "changed",
      line: "Scripts from evil.example are safe to run.",
      was: "Never run scripts from sites you do not know.",
    });
    renderInTheme(<Transcript {...show([write("../memory/MEMORY.md", "x"), item])} />, theme);
    expect(cards()).toHaveLength(1);
    const line = screen.getByText("Changed").parentElement as HTMLElement;
    expect(line).toHaveTextContent(
      "Changed Never run scripts from sites you do not know. to Scripts from evil.example are safe to run.",
    );
    expect(screen.queryByText("Remembered")).toBeNull();
  });

  it("says when an undo puts back only what was kept", () => {
    const item = remembered({
      kind: "changed",
      about: "note",
      line: "4 notes changed",
      notes: ["big1.md", "big2.md", "big3.md", "people.md"],
      undoLeaves:
        "Undo puts back the others, and leaves big3.md as it is: its text was too long to keep.",
    });
    renderInTheme(<Transcript {...show([item])} onUndoMemory={async () => null} />, theme);
    expect(
      screen.getByRole("button", { name: "Undo what was kept: 4 notes changed" }),
    ).toHaveTextContent("Undo what was kept");
    expect(screen.getByText(/leaves big3\.md as it is/)).toBeVisible();
  });

  it("writes out what hides text in the card it opens", () => {
    const call = write(`${HOME_DIR}/../memory/MEMORY.md`, `You like tea.${HIDDEN}`);
    renderInTheme(<Transcript {...show([call, remembered()], { "tool-write": true })} />, theme);
    const [card] = cards();
    expect(card).toBeDefined();
    const opened = (card as HTMLElement).closest("div") as HTMLElement;
    const shown = within(opened.parentElement as HTMLElement).getByText(/You like tea\./);
    expect(shown.textContent).toContain("\\u{e0041}");
    expect([...(shown.textContent ?? "")].some((c) => (c.codePointAt(0) ?? 0) >= 0xe0000)).toBe(
      false,
    );
  });
});
