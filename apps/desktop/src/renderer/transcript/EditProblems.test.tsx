/**
 * Round 6 in the transcript: a NotebookEdit card names the cell it changed, an edit lists the
 * problems a language server reported after it, and an LSP call reads like a search.
 */
import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderInTheme, THEMES } from "../test/render.tsx";
import { ToolCard } from "./ToolCard.tsx";
import { CWD, editItem, makeEnv, toolItem } from "./testing.ts";
import { notebookCellText, toolMeta } from "./toolInfo.ts";

const diagnostics = {
  server: "pyright-langserver",
  items: [
    {
      line: 12,
      column: 5,
      severity: "error" as const,
      message: '"total" is not defined',
      source: "Pyright",
      code: "reportUndefinedVariable",
    },
    {
      line: 14,
      column: 1,
      severity: "warning" as const,
      message: "Import is not accessed",
      source: null,
      code: null,
    },
  ],
  total: 3,
  compared: true,
};

function notebookItem() {
  const base = editItem();
  return editItem({
    id: "tool-notebook",
    toolName: "NotebookEdit",
    input: {
      notebook_path: `${CWD}/analysis.ipynb`,
      cell_id: "a1b2c3d4",
      new_source: "print(total)",
    },
    display: {
      ...(base.display as Extract<typeof base.display, { kind: "diff" }>),
      filePath: `${CWD}/analysis.ipynb`,
      notebook: { cellId: "a1b2c3d4", cellType: "code", editMode: "replace", index: 2 },
      diagnostics,
    },
  });
}

describe("notebook cells and problems, as text", () => {
  it("names the cell and counts the problems", () => {
    expect(
      notebookCellText({ cellId: "x", cellType: "markdown", editMode: "insert", index: 0 }),
    ).toBe("Inserted markdown cell x (cell 1)");
    expect(notebookCellText({ cellId: null, cellType: "raw", editMode: "delete", index: 4 })).toBe(
      "Deleted raw cell (cell 5)",
    );
    expect(toolMeta(notebookItem())).toEqual([
      { kind: "diff", additions: 3, deletions: 2 },
      { kind: "text", text: "3 new problems", tone: "bad" },
    ]);
    const warningsOnly = editItem({
      display: {
        ...(editItem().display as Extract<
          ReturnType<typeof editItem>["display"],
          { kind: "diff" }
        >),
        diagnostics: {
          ...diagnostics,
          items: [diagnostics.items[1] as never],
          total: 1,
          compared: false,
        },
      },
    });
    expect(toolMeta(warningsOnly)[1]).toEqual({ kind: "text", text: "1 problem", tone: "neutral" });
  });
});

describe.each(THEMES)("an edit card with round 6's fields (%s)", (theme) => {
  it("shows a NotebookEdit's cell, its diff and the problems after it", () => {
    renderInTheme(<ToolCard item={notebookItem()} open env={makeEnv()} />, theme);
    expect(
      screen.getByRole("button", { name: "Edited analysis.ipynb, +3 −2, 3 new problems" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Replaced code cell a1b2c3d4 (cell 3)")).toBeInTheDocument();
    const list = screen.getByRole("region", { name: "3 new problems from pyright-langserver" });
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent(
      'Error12:5Line 12, column 5"total" is not defined [Pyright reportUndefinedVariable]',
    );
    expect(rows[1]).toHaveTextContent("Warning14:1Line 14, column 1Import is not accessed");
    expect(within(list).getByText("1 more problem not listed.")).toBeInTheDocument();
  });

  it("round 9: a notebook's problems name their cell", () => {
    const base = notebookItem();
    const display = base.display as Extract<typeof base.display, { kind: "diff" }>;
    const item = editItem({
      ...base,
      display: {
        ...display,
        diagnostics: {
          ...diagnostics,
          items: [{ ...diagnostics.items[0], line: 2, column: 1, cell: "a1b2c3d4" } as never],
          total: 1,
        },
      },
    });
    renderInTheme(<ToolCard item={item} open env={makeEnv()} />, theme);
    const list = screen.getByRole("region", { name: "1 new problem from pyright-langserver" });
    expect(within(list).getByRole("listitem")).toHaveTextContent(
      "Errora1b2c3d4 2:1Cell a1b2c3d4, line 2, column 1",
    );
  });

  it("shows no problems section when the server reported none", () => {
    renderInTheme(<ToolCard item={editItem()} open env={makeEnv()} />, theme);
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("shows an LSP call like a search", () => {
    const item = toolItem({
      id: "tool-lsp",
      toolName: "LSP",
      input: { operation: "references", file_path: `${CWD}/src/a.py`, line: 3, character: 7 },
      content: [{ type: "text", text: "src/a.py:3:7  def total():\nsrc/b.py:9:2  total()" }],
      display: {
        kind: "search",
        pattern: "references src/a.py:3:7",
        resultCount: 2,
        truncated: false,
      },
    });
    renderInTheme(<ToolCard item={item} open env={makeEnv()} />, theme);
    expect(
      screen.getByRole("button", {
        name: "Asked the language server references src/a.py:3:7, 2 results",
      }),
    ).toBeInTheDocument();
    expect(screen.getByText(/src\/b\.py:9:2\s+total\(\)/)).toBeInTheDocument();
  });
});
