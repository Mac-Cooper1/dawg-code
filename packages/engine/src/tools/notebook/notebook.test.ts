/**
 * NotebookEdit and Read's notebooks (Phase 5 spec, "Notebook editing and LSP diagnostics"):
 * replace, insert and delete by cell id, a wrong id, nbformat 4.4 (no ids) and 4.5, the file's
 * formatting kept, read-before-edit, the cell shown on the diff, the language server's problems
 * added; Read's rendering with outputs, images and caps; and the permission rules that name the
 * tools.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ToolContext, ToolOutput } from "../../contracts/index.ts";
import { compileRules } from "../../permissions/rules.ts";
import { createStateBag, createTestToolContext } from "../../testing/context.ts";
import { readTool } from "../read/read.ts";
import { notebookEditTool } from "./notebook-edit.ts";
import { MAX_NOTEBOOK_IMAGES, MAX_OUTPUT_CHARS } from "./render.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/** As Jupyter writes a notebook: one-space indent, keys sorted, a newline at the end. */
function jupyter(value: unknown): string {
  return `${JSON.stringify(sortKeys(value), null, 1)}\n`;
}

function notebook(minor: number, cells: Record<string, unknown>[]): Record<string, unknown> {
  return {
    cells,
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" },
    },
    nbformat: 4,
    nbformat_minor: minor,
  };
}

const intro = (withId: boolean) => ({
  cell_type: "markdown",
  ...(withId ? { id: "intro" } : {}),
  metadata: {},
  source: ["# Title\n", "Some text"],
});

const code = (withId: boolean) => ({
  cell_type: "code",
  execution_count: 3,
  ...(withId ? { id: "a1b2c3d4" } : {}),
  metadata: { tags: [] },
  outputs: [{ name: "stdout", output_type: "stream", text: ["hello\n"] }],
  source: ["print('hello')"],
});

async function setup(
  content: string,
  options: { vision?: boolean } = {},
): Promise<{ file: string; ctx: ToolContext }> {
  const dir = await mkdtemp(path.join(tmpdir(), "dawg-notebook-"));
  dirs.push(dir);
  const file = path.join(dir, "analysis.ipynb");
  await writeFile(file, content);
  const { ctx } = await createTestToolContext({ cwd: dir, vision: options.vision ?? false });
  return { file, ctx: { ...ctx, state: createStateBag() } };
}

function text(out: ToolOutput): string {
  return out.content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
}

const edit = (ctx: ToolContext, file: string, input: Record<string, unknown>) =>
  notebookEditTool.execute({ notebook_path: file, new_source: "", ...input } as never, ctx);

describe("Read shows a notebook cell by cell", () => {
  test("cells with their ids and outputs; errors without terminal colours", async () => {
    const nb = notebook(5, [
      intro(true),
      code(true),
      {
        cell_type: "code",
        execution_count: 4,
        id: "boom",
        metadata: {},
        outputs: [
          {
            ename: "ValueError",
            evalue: "bad",
            output_type: "error",
            traceback: ["\u001b[0;31mValueError\u001b[0m: bad"],
          },
        ],
        source: "raise ValueError('bad')",
      },
    ]);
    const { file, ctx } = await setup(jupyter(nb));
    const out = await readTool.execute({ file_path: file }, ctx);
    const shown = text(out);
    expect(out.isError).toBeUndefined();
    expect(shown).toContain("nbformat 4.5, python, 3 cells");
    expect(shown).toContain('<cell id="intro" type="markdown">\n# Title\nSome text\n</cell>');
    expect(shown).toContain('<cell id="a1b2c3d4" type="code" execution_count="3">');
    expect(shown).toContain(
      '<output cell="a1b2c3d4" type="stream" name="stdout">\nhello\n</output>',
    );
    expect(shown).toContain("ValueError: bad");
    expect(shown).not.toContain("\u001b[");
    expect(out.display).toMatchObject({ kind: "file", filePath: file });
  });

  test("images as images when the model sees them, a note when not; outputs capped", async () => {
    const image = (n: number) => ({
      data: { "image/png": PNG, "text/plain": [`<Figure ${n}>`] },
      metadata: {},
      output_type: "display_data",
    });
    const nb = notebook(5, [
      {
        cell_type: "code",
        execution_count: 1,
        id: "plots",
        metadata: {},
        outputs: Array.from({ length: MAX_NOTEBOOK_IMAGES + 2 }, (_, i) => image(i)),
        source: "plot()",
      },
      {
        cell_type: "code",
        execution_count: 2,
        id: "long",
        metadata: {},
        outputs: [
          { name: "stdout", output_type: "stream", text: "x".repeat(MAX_OUTPUT_CHARS + 500) },
        ],
        source: "print('x' * 9000)",
      },
    ]);
    const seeing = await setup(jupyter(nb), { vision: true });
    const out = await readTool.execute({ file_path: seeing.file }, seeing.ctx);
    expect(out.content.filter((p) => p.type === "image")).toHaveLength(MAX_NOTEBOOK_IMAGES);
    const shown = text(out);
    expect(shown).toContain(`only the first ${MAX_NOTEBOOK_IMAGES} are`);
    expect(shown).toContain("500 more characters of this output not shown");
    expect(shown).toContain("jq '.cells[N].outputs'");

    const blind = await setup(jupyter(nb), { vision: false });
    const plain = await readTool.execute({ file_path: blind.file }, blind.ctx);
    expect(plain.content.some((p) => p.type === "image")).toBe(false);
    expect(text(plain)).toContain("the current model cannot see images");
  });

  test("a crafted output cannot stall Read: line breaks and colour codes in bulk render at once", async () => {
    // Review (round 6): `/\n+$/` on many line breaks then one character is quadratic, and it
    // ran on the whole output before any cap: 200 KB took 7.5 s with every session frozen.
    const breaks = "\n".repeat(2_000_000);
    const nb = notebook(5, [
      {
        cell_type: "code",
        execution_count: 1,
        id: "flood",
        metadata: {},
        outputs: [
          { name: "stdout", output_type: "stream", text: `${breaks}x` },
          { name: "stderr", output_type: "stream", text: `${"\u001b[".repeat(500_000)}${breaks}` },
          {
            data: { "text/plain": `${"\r\n".repeat(1_000_000)}y` },
            metadata: {},
            output_type: "execute_result",
          },
          { ename: "E", evalue: "", output_type: "error", traceback: [`${breaks}z`] },
        ],
        source: "flood()",
      },
    ]);
    const { file, ctx } = await setup(JSON.stringify(nb));
    const started = performance.now();
    const out = await readTool.execute(
      { file_path: file },
      { ...ctx, limits: { ...ctx.limits, readMaxBytes: 10_000_000 } },
    );
    // Alone this takes about 0.3 s, and 2.2 s with the whole suite running at once on an Intel
    // Mac. The quadratic version would not finish within the test's 30 s timeout.
    expect(performance.now() - started).toBeLessThan(10_000);
    const shown = text(out);
    expect(shown).toContain("more characters of this output not shown");
    expect(shown.length).toBeLessThan(5 * (MAX_OUTPUT_CHARS + 1_000));
  });

  test("a damaged notebook says so; offset and limit are noted, not applied", async () => {
    const bad = await setup('{"cells": [}');
    const out = await readTool.execute({ file_path: bad.file }, bad.ctx);
    expect(out.isError).toBe(true);
    expect(text(out)).toContain("could not be read as a Jupyter notebook");
    const good = await setup(jupyter(notebook(5, [intro(true)])));
    const ranged = await readTool.execute({ file_path: good.file, offset: 2, limit: 1 }, good.ctx);
    expect(text(ranged)).toContain("offset and limit do not apply to notebooks");
  });
});

describe("NotebookEdit", () => {
  test("replace: the cell's source, its outputs cleared, everything else as it was", async () => {
    const nb = notebook(5, [intro(true), code(true)]);
    const { file, ctx } = await setup(jupyter(nb));
    await readTool.execute({ file_path: file }, ctx);
    const out = await edit(ctx, file, { cell_id: "a1b2c3d4", new_source: "print('bye')\nx = 1" });
    expect(out.isError).toBeUndefined();
    expect(text(out)).toContain("Replaced the source of cell a1b2c3d4");
    expect(text(out)).toContain("outputs and execution count were cleared");
    const expected = notebook(5, [
      intro(true),
      {
        ...code(true),
        execution_count: null,
        outputs: [],
        source: ["print('bye')\n", "x = 1"],
      },
    ]);
    expect(await readFile(file, "utf8")).toBe(jupyter(expected));
    expect(out.display).toMatchObject({
      kind: "diff",
      filePath: file,
      notebook: { cellId: "a1b2c3d4", cellType: "code", editMode: "replace", index: 1 },
    });
  });

  test("insert after a cell, or at the start; new cells get a fresh id in 4.5", async () => {
    const { file, ctx } = await setup(jupyter(notebook(5, [intro(true), code(true)])));
    await readTool.execute({ file_path: file }, ctx);
    const out = await edit(ctx, file, {
      cell_id: "intro",
      new_source: "import os",
      cell_type: "code",
      edit_mode: "insert",
    });
    expect(out.isError).toBeUndefined();
    const after = JSON.parse(await readFile(file, "utf8"));
    const added = after.cells[1];
    expect(added).toEqual({
      cell_type: "code",
      execution_count: null,
      id: expect.stringMatching(/^[0-9a-f]{8}$/),
      metadata: {},
      outputs: [],
      source: ["import os"],
    });
    expect(text(out)).toContain(`Its id is ${added.id}; it is cell 2 of 3`);
    // Still written as Jupyter writes it.
    expect(await readFile(file, "utf8")).toBe(jupyter(after));

    const first = await edit(ctx, file, {
      new_source: "Read me",
      cell_type: "markdown",
      edit_mode: "insert",
    });
    expect(text(first)).toContain("at the start");
    const now = JSON.parse(await readFile(file, "utf8"));
    expect(now.cells[0]).toMatchObject({ cell_type: "markdown", source: ["Read me"] });
    expect(now.cells[0]).not.toHaveProperty("outputs");
    expect(now.cells).toHaveLength(4);
  });

  test("delete, and a wrong id is a clear error that changes nothing", async () => {
    const { file, ctx } = await setup(jupyter(notebook(5, [intro(true), code(true)])));
    await readTool.execute({ file_path: file }, ctx);
    const before = await readFile(file, "utf8");
    const wrong = await edit(ctx, file, { cell_id: "nope", new_source: "x" });
    expect(wrong.isError).toBe(true);
    expect(text(wrong)).toContain('There is no cell with id "nope"');
    expect(text(wrong)).toContain("Its cells are: intro, a1b2c3d4");
    expect(await readFile(file, "utf8")).toBe(before);
    const noId = await edit(ctx, file, { new_source: "x" });
    expect(text(noId)).toContain("cell_id is required to replace a cell");
    const noType = await edit(ctx, file, { new_source: "x", edit_mode: "insert" });
    expect(text(noType)).toContain("cell_type is required to insert");

    const gone = await edit(ctx, file, { cell_id: "intro", edit_mode: "delete" });
    expect(text(gone)).toContain("Deleted cell intro (markdown)");
    expect(await readFile(file, "utf8")).toBe(jupyter(notebook(5, [code(true)])));
  });

  test("nbformat 4.4 has no ids: cells by position, and none added", async () => {
    const { file, ctx } = await setup(jupyter(notebook(4, [intro(false), code(false)])));
    const shown = text(await readTool.execute({ file_path: file }, ctx));
    expect(shown).toContain('<cell id="cell-1" type="code"');
    const out = await edit(ctx, file, {
      cell_id: "cell-0",
      new_source: "x = 2",
      cell_type: "code",
      edit_mode: "insert",
    });
    expect(text(out)).toContain("has no cell ids");
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(after.nbformat_minor).toBe(4);
    expect(after.cells[1]).not.toHaveProperty("id");
    expect(await readFile(file, "utf8")).toBe(jupyter(after));
    const replaced = await edit(ctx, file, { cell_id: "cell-2", new_source: "print(2)" });
    expect(replaced.isError).toBeUndefined();
    expect(JSON.parse(await readFile(file, "utf8")).cells[2].source).toEqual(["print(2)"]);
  });

  test("an id more than one cell answers to is refused, naming them; nothing changes", async () => {
    // Review (round 6): the first cell's own id is "cell-2", which is also how Read shows the
    // third cell (it has no id). Before, the edit went to the first cell.
    const md = (id: string | null, source: string) => ({
      cell_type: "markdown",
      ...(id === null ? {} : { id }),
      metadata: {},
      source: [source],
    });
    const { file, ctx } = await setup(
      jupyter(notebook(5, [md("cell-2", "first"), md("b", "second"), md(null, "third")])),
    );
    const shown = text(await readTool.execute({ file_path: file }, ctx));
    expect(shown.match(/<cell id="cell-2"/g)).toHaveLength(2);
    const before = await readFile(file, "utf8");
    for (const mode of ["replace", "delete", "insert"]) {
      const out = await edit(ctx, file, {
        cell_id: "cell-2",
        new_source: "x",
        cell_type: "markdown",
        edit_mode: mode,
      });
      expect(out.isError, mode).toBe(true);
      expect(text(out)).toContain('cell_id "cell-2" names more than one cell');
      expect(text(out)).toContain('the cell at position 0 (its id is "cell-2")');
      expect(text(out)).toContain(
        'the cell at position 2 (it has no id, so Read shows it as "cell-2")',
      );
    }
    expect(await readFile(file, "utf8")).toBe(before);
    // An id two cells share is refused the same way; one that names one cell still works.
    const twice = await setup(
      jupyter(notebook(5, [md("same", "a"), md("same", "b"), md("c", "c")])),
    );
    await readTool.execute({ file_path: twice.file }, twice.ctx);
    const dup = await edit(twice.ctx, twice.file, { cell_id: "same", new_source: "x" });
    expect(text(dup)).toContain("at position 0");
    expect(text(dup)).toContain("at position 1");
    const ok = await edit(twice.ctx, twice.file, { cell_id: "c", new_source: "changed" });
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(await readFile(twice.file, "utf8")).cells[2].source).toEqual(["changed"]);
    // With nothing shown as "cell-1", it still means the cell at position 1.
    const byPlace = await edit(twice.ctx, twice.file, { cell_id: "cell-1", new_source: "moved" });
    expect(byPlace.isError).toBeUndefined();
    expect(JSON.parse(await readFile(twice.file, "utf8")).cells[1].source).toEqual(["moved"]);
  });

  test("a notebook written some other way keeps its own formatting outside the changed cell", async () => {
    // Two-space indent, keys not sorted, no newline at the end, a string source.
    const custom = JSON.stringify(
      {
        nbformat: 4,
        nbformat_minor: 5,
        metadata: { custom: { ü: "ö" } },
        cells: [
          { id: "one", cell_type: "markdown", metadata: {}, source: "Hello  there" },
          { id: "two", cell_type: "markdown", metadata: {}, source: "Second" },
        ],
      },
      null,
      2,
    );
    const { file, ctx } = await setup(custom);
    await readTool.execute({ file_path: file }, ctx);
    await edit(ctx, file, { cell_id: "two", new_source: "Changed" });
    const after = await readFile(file, "utf8");
    expect(
      after.startsWith(
        '{\n  "nbformat": 4,\n  "nbformat_minor": 5,\n  "metadata": {\n    "custom": {\n      "ü": "ö"',
      ),
    ).toBe(true);
    expect(after).toContain(
      '{\n      "id": "one",\n      "cell_type": "markdown",\n      "metadata": {},\n      "source": "Hello  there"\n    }',
    );
    expect(after.endsWith("}")).toBe(true);
    expect(JSON.parse(after).cells[1]).toEqual({
      id: "two",
      cell_type: "markdown",
      metadata: {},
      source: "Changed",
    });
  });

  test("read first; changed since is refused; not a notebook is refused", async () => {
    const { file, ctx } = await setup(jupyter(notebook(5, [intro(true)])));
    const unread = await edit(ctx, file, { cell_id: "intro", new_source: "x" });
    expect(text(unread)).toContain("You have not read");
    await readTool.execute({ file_path: file }, ctx);
    await writeFile(file, jupyter(notebook(5, [intro(true), code(true)])));
    const stale = await edit(ctx, file, { cell_id: "intro", new_source: "x" });
    expect(text(stale)).toContain("has changed on disk");
    const other = await edit(ctx, path.join(path.dirname(file), "a.py"), { new_source: "x" });
    expect(text(other)).toContain("not a Jupyter notebook");
  });

  test("the language server's problems join the result", async () => {
    const { file, ctx } = await setup(jupyter(notebook(5, [intro(true), code(true)])));
    await readTool.execute({ file_path: file }, ctx);
    const seen: { before: string | null; after: string }[] = [];
    const withServers: ToolContext = {
      ...ctx,
      lsp: {
        fileRead: () => {},
        query: async () => ({ kind: "error", message: "none" }),
        afterEdit: async (input) => {
          seen.push({ before: input.before, after: input.after });
          return {
            server: "pyright-langserver",
            items: [
              {
                line: 1,
                column: 1,
                severity: "warning",
                message: "unused",
                source: null,
                code: null,
              },
            ],
            total: 1,
            compared: true,
          };
        },
      },
    };
    const out = await edit(withServers, file, { cell_id: "a1b2c3d4", new_source: "import os" });
    expect(text(out)).toContain("pyright-langserver reports 1 new problem");
    expect(out.display?.kind === "diff" && out.display.diagnostics?.items[0]?.message).toBe(
      "unused",
    );
    expect(seen[0]?.after).toBe(await readFile(file, "utf8"));
  });
});

describe("permission rules name the tools", () => {
  test("NotebookEdit and LSP rules are read as edit and read rules", () => {
    const from = { source: "user" as const, origin: "dawg" as const, path: "/s.json" };
    const compiled = compileRules({
      allow: [{ rule: "LSP", from }],
      ask: [{ rule: "NotebookEdit(*.ipynb)", from }],
      deny: [
        { rule: "LSP(secret/**)", from },
        { rule: "NotebookEdit(new_source:x)", from },
      ],
    });
    const all = [...compiled.allow, ...compiled.ask, ...compiled.deny];
    expect(all.find((r) => r.parsed.toolName === "LSP" && r.kind === "tool")).toBeDefined();
    expect(all.find((r) => r.parsed.toolName === "NotebookEdit")?.family).toBe("edit");
    expect(all.find((r) => r.parsed.toolName === "LSP" && r.kind === "path")?.family).toBe("read");
    // A rule on an input field matches nothing, as for the other tools.
    expect(compiled.problems.some((p) => p.message.includes("new_source:"))).toBe(true);
  });
});
