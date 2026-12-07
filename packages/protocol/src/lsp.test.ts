/**
 * Round 6's optional fields (lsp.ts): a NotebookEdit's cell and an edit's problems on the diff,
 * and a language server's state on a report item. Older payloads, without them, still parse.
 */
import { describe, expect, test } from "vitest";
import { CompatItemSchema, ToolDisplaySchema } from "./common.ts";

const diff = {
  kind: "diff",
  filePath: "/p/a.ipynb",
  created: false,
  hunks: [],
  additions: 1,
  deletions: 0,
};

describe("round 6 fields", () => {
  test("a diff may carry the notebook cell and the problems after the edit", () => {
    const full = {
      ...diff,
      notebook: { cellId: "a1b2c3d4", cellType: "code", editMode: "insert", index: 2 },
      diagnostics: {
        server: "pyright-langserver",
        items: [
          {
            line: 3,
            column: 5,
            severity: "error",
            message: "x is not defined",
            source: "Pyright",
            code: "reportUndefinedVariable",
          },
        ],
        total: 1,
        compared: true,
      },
    };
    expect(ToolDisplaySchema.parse(full)).toEqual(full);
    expect(ToolDisplaySchema.parse(diff)).toEqual(diff);
    const old = {
      ...diff,
      notebook: { cellId: null, cellType: "raw", editMode: "delete", index: 0 },
    };
    expect(ToolDisplaySchema.safeParse(old).success).toBe(true);
    expect(
      ToolDisplaySchema.safeParse({
        ...full,
        diagnostics: {
          ...full.diagnostics,
          items: [{ ...full.diagnostics.items[0], severity: "hint" }],
        },
      }).success,
    ).toBe(false);
    expect(
      ToolDisplaySchema.safeParse({ ...full, notebook: { ...full.notebook, editMode: "move" } })
        .success,
    ).toBe(false);
  });

  test("a report item may say which language server it is, and its state", () => {
    const item = {
      kind: "other",
      name: "Language server: gopls",
      source: { path: "/opt/homebrew/bin/gopls", origin: "dawg", scope: "project" },
      status: "needs-approval",
      notes: [],
      languageServer: {
        server: "gopls",
        state: "needs-approval",
        command: "/opt/homebrew/bin/gopls serve",
        extensions: [".go"],
      },
    };
    expect(CompatItemSchema.parse(item)).toEqual(item);
    for (const state of ["running", "ready", "starting", "not-installed", "failed"]) {
      expect(
        CompatItemSchema.safeParse({ ...item, languageServer: { ...item.languageServer, state } })
          .success,
      ).toBe(true);
    }
    expect(
      CompatItemSchema.safeParse({
        ...item,
        languageServer: { ...item.languageServer, state: "sleeping" },
      }).success,
    ).toBe(false);
  });
});
