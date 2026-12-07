/**
 * NotebookEdit (code.claude.com/docs/en/tools-reference, "NotebookEdit tool behavior"): changes a
 * Jupyter notebook one cell at a time, the cell named by `cell_id`. Three modes: `replace` (the
 * default) sets a cell's source, `insert` adds a cell after the named one (at the start without
 * one) and needs `cell_type`, `delete` removes the cell.
 *
 * It is an edit like Edit and Write: the same permission handling (its subject is an edit of the
 * notebook, so `Edit(...)` rules, accept-edits mode and protected paths apply), the notebook is
 * saved for rewind before it changes (the executor checkpoints every edit subject), it must have
 * been read first and not changed since, and the language server's problems for it follow.
 *
 * The notebook stays valid nbformat and keeps its formatting: only the changed cell is written
 * anew, at the file's indent (format.ts). Replacing a code cell clears its outputs and execution
 * count, as documented. A new cell gets an id when the notebook's version has them (4.5 on).
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { NotebookCellEdit } from "@dawg/protocol";
import type { ToolContext, ToolDefinition, ToolOutput } from "../../contracts/index.ts";
import { withDiagnostics } from "../../lsp/after-edit.ts";
import {
  atomicWriteFile,
  buildDiffDisplay,
  countLines,
  decodeText,
  describeFsError,
  encodeText,
  fileTracker,
  formatBytes,
  hashBytes,
  plural,
  probePath,
  resolveToolPath,
} from "../files/index.ts";
import { directoryMessage, errorResult, missingFileMessage, textParts } from "../files/messages.ts";
import {
  buildCell,
  type CellObject,
  type CellSlot,
  type CellType,
  cellAt,
  cellLabel,
  cellSource,
  matchingCells,
  NotebookError,
  newCellId,
  parseNotebook,
  sourceAsList,
  writeCells,
} from "./format.ts";

export interface NotebookEditInput {
  notebook_path: string;
  cell_id?: string;
  new_source: string;
  cell_type?: "code" | "markdown";
  edit_mode?: "replace" | "insert" | "delete";
}

/** Notebooks larger than this are left to other tools, as Read leaves them. */
export const MAX_NOTEBOOK_BYTES = 100 * 1024 * 1024;

export const NOTEBOOK_EDIT_DESCRIPTION = `Change one cell of a Jupyter notebook (.ipynb): replace its source, insert a new cell, or delete it.

- notebook_path: the notebook, an absolute path or relative to the working directory. Read it first in this session: Read shows each cell's id.
- cell_id: the cell to change, as Read shows it. With edit_mode "insert" the new cell goes after this one, or at the start of the notebook when cell_id is left out.
- new_source: the cell's new source text (ignored by "delete").
- cell_type: "code" or "markdown". Required for "insert"; with "replace" it changes the cell's type.
- edit_mode: "replace" (the default), "insert" or "delete".
- Replacing a code cell clears its saved outputs and execution count. Run the notebook again to get them back.
- For other files use Edit or Write.`;

export const notebookEditTool: ToolDefinition<NotebookEditInput> = {
  name: "NotebookEdit",
  description: NOTEBOOK_EDIT_DESCRIPTION,
  inputSchema: {
    type: "object",
    properties: {
      notebook_path: {
        type: "string",
        description:
          "The notebook to change: an absolute path, or relative to the working directory.",
      },
      cell_id: {
        type: "string",
        description:
          "The id of the cell to change, as Read shows it. For insert, the cell to add after; leave it out to insert at the start.",
      },
      new_source: {
        type: "string",
        description: "The new source of the cell.",
      },
      cell_type: {
        type: "string",
        enum: ["code", "markdown"],
        description: "The cell's type. Required for insert.",
      },
      edit_mode: {
        type: "string",
        enum: ["replace", "insert", "delete"],
        description: "replace (the default), insert or delete.",
      },
    },
    required: ["notebook_path", "new_source"],
    additionalProperties: false,
  },
  readOnly: false,
  permission(input, ctx) {
    return { kind: "edit", paths: [resolveToolPath(input.notebook_path, ctx.cwd)] };
  },
  execute: executeNotebookEdit,
};

async function executeNotebookEdit(
  input: NotebookEditInput,
  ctx: ToolContext,
): Promise<ToolOutput> {
  if (input.notebook_path.trim() === "") {
    return errorResult("notebook_path is empty. Give the path of the notebook to change.");
  }
  const filePath = resolveToolPath(input.notebook_path, ctx.cwd);
  if (path.extname(filePath).toLowerCase() !== ".ipynb") {
    return errorResult(
      `${filePath} is not a Jupyter notebook (.ipynb). NotebookEdit changes notebooks only; use Edit or Write for other files.`,
    );
  }
  try {
    return await editNotebook(filePath, input, ctx);
  } catch (error) {
    ctx.signal.throwIfAborted();
    const message = describeFsError(error, "edit", filePath);
    if (message !== null) return errorResult(message);
    throw error;
  }
}

async function editNotebook(
  filePath: string,
  input: NotebookEditInput,
  ctx: ToolContext,
): Promise<ToolOutput> {
  const mode = input.edit_mode ?? "replace";
  const probe = await probePath(filePath);
  if (probe.kind === "missing") {
    const missing = await missingFileMessage(filePath, input.notebook_path, ctx.workingDirectories);
    return errorResult(
      `${missing}\nNotebookEdit changes notebooks that exist. To make a new one, Write it as nbformat 4 JSON.`,
    );
  }
  if (probe.kind === "directory") {
    return errorResult(await directoryMessage(filePath, "NotebookEdit"));
  }
  if (probe.kind === "special") {
    return errorResult(`${filePath} is not a regular file, so NotebookEdit cannot change it.`);
  }
  if (probe.stats.size > MAX_NOTEBOOK_BYTES) {
    return errorResult(
      `${filePath} is too large for NotebookEdit (${formatBytes(probe.stats.size)}; the limit is ${formatBytes(MAX_NOTEBOOK_BYTES)}).`,
    );
  }

  const bytes = await readFile(filePath, { signal: ctx.signal });
  const decoded = decodeText(bytes);
  if (decoded.kind === "binary" || decoded.invalid) {
    return errorResult(
      `${filePath} is not valid UTF-8 text, so NotebookEdit would damage it and changed nothing. Make the change with a script that keeps its encoding, or ask the user whether to convert it to UTF-8.`,
    );
  }
  const tracker = fileTracker(ctx.state);
  const freshness = tracker.freshness(filePath, hashBytes(bytes));
  if (freshness.status === "unread") {
    return errorResult(
      `You have not read ${filePath} in this session. Read it first to see its cells and their ids, then retry.`,
    );
  }
  if (freshness.status === "stale") {
    return errorResult(
      `${filePath} has changed on disk since you last read it. Read it again, then retry against its current cells.`,
    );
  }

  let notebook: ReturnType<typeof parseNotebook>;
  try {
    notebook = parseNotebook(decoded.text);
  } catch (error) {
    if (error instanceof NotebookError) {
      return errorResult(
        `${filePath} cannot be changed with NotebookEdit: ${error.message}. Nothing was changed.`,
      );
    }
    throw error;
  }

  const cells = notebook.cells;
  const cellId = input.cell_id?.trim() === "" ? undefined : input.cell_id;
  let target = -1;
  if (cellId !== undefined) {
    const found = matchingCells(cells, cellId);
    if (found.length === 0) return errorResult(noCellMessage(filePath, cellId, cells));
    if (found.length > 1) return errorResult(ambiguousCellMessage(filePath, cellId, cells, found));
    target = found[0] ?? -1;
  } else if (mode !== "insert") {
    return errorResult(
      `cell_id is required to ${mode} a cell. Read ${filePath} to see its cells' ids.`,
    );
  }
  if (mode === "insert" && input.cell_type === undefined) {
    return errorResult('cell_type is required to insert a cell: "code" or "markdown".');
  }

  const asList = sourceAsList(cells);
  const kept = (index: number): CellSlot => ({ kind: "kept", index });
  const slots: CellSlot[] = cells.map((_, index) => kept(index));
  let before: string;
  let after: string;
  let edit: NotebookCellEdit;
  let message: string;
  if (mode === "delete") {
    const cell = cells[target] as CellObject;
    before = cellSource(cell);
    after = "";
    slots.splice(target, 1);
    edit = {
      cellId: cellLabelOrNull(cell, notebook.hasIds),
      cellType: cell.cell_type,
      editMode: "delete",
      index: target,
    };
    message = `Deleted cell ${cellLabel(cell, target)} (${cell.cell_type}) from ${filePath}. The notebook now has ${plural(cells.length - 1, "cell")}.`;
  } else if (mode === "insert") {
    const type = input.cell_type as CellType;
    const id = notebook.hasIds ? newCellId(cells) : null;
    const cell = buildCell({ base: null, type, source: input.new_source, asList, id });
    const at = target + 1;
    slots.splice(at, 0, { kind: "changed", cell });
    before = "";
    after = input.new_source;
    edit = { cellId: id, cellType: type, editMode: "insert", index: at };
    const where =
      target === -1
        ? "at the start"
        : `after cell ${cellLabel(cells[target] as CellObject, target)}`;
    const named = id === null ? `cell-${at}` : id;
    message = `Inserted a new ${type} cell ${where} of ${filePath}. Its id is ${named}; it is cell ${at + 1} of ${cells.length + 1}.`;
    if (id === null) {
      message += ` (This notebook's format has no cell ids, so cells after it moved down one place: Read it again before naming them.)`;
    }
  } else {
    const original = cellAt(notebook, target);
    const type: CellType = input.cell_type ?? original.cell_type;
    before = cellSource(original);
    after = input.new_source;
    if (before === after && type === original.cell_type && type !== "code") {
      return errorResult(
        `new_source is the same as cell ${cellLabel(original, target)}'s source, so nothing would change.`,
      );
    }
    const useList = Array.isArray(original.source) || (original.source === undefined && asList);
    const cell = buildCell({
      base: original,
      type,
      source: input.new_source,
      asList: useList,
      id: null,
    });
    slots[target] = { kind: "changed", cell };
    edit = {
      cellId: cellLabelOrNull(original, notebook.hasIds),
      cellType: type,
      editMode: "replace",
      index: target,
    };
    const changedType =
      type === original.cell_type
        ? ""
        : ` It is now a ${type} cell (it was ${original.cell_type}).`;
    const cleared =
      original.cell_type === "code" && type === "code"
        ? " Its saved outputs and execution count were cleared."
        : "";
    message = `Replaced the source of cell ${cellLabel(original, target)} in ${filePath}.${changedType}${cleared}`;
  }

  const newText = writeCells(notebook, slots);
  // The result must still be a notebook this module reads; a slip here must never reach disk.
  try {
    const check = parseNotebook(newText);
    if (check.cells.length !== slots.length) throw new NotebookError("its cells did not come out");
  } catch (error) {
    throw new Error(
      `NotebookEdit made a notebook it cannot read back (${error instanceof Error ? error.message : String(error)}); nothing was written.`,
    );
  }

  ctx.signal.throwIfAborted();
  const newBytes = encodeText(newText, decoded.encoding, decoded.bom);
  await atomicWriteFile(filePath, newBytes, { mode: probe.stats.mode & 0o7777 });
  const written = await stat(filePath);
  tracker.recordWrite(
    filePath,
    {
      hash: hashBytes(newBytes),
      size: newBytes.length,
      mtimeMs: written.mtimeMs,
      totalLines: countLines(newText),
    },
    "edit",
    freshness.record.whole,
  );

  const display = { ...buildDiffDisplay(filePath, before, after), notebook: edit };
  const output: ToolOutput = {
    content: textParts(message),
    display,
    touched: { written: [filePath] },
  };
  return withDiagnostics(ctx, { filePath, before: decoded.text, after: newText }, output);
}

function cellLabelOrNull(cell: CellObject, hasIds: boolean): string | null {
  return hasIds && typeof cell.id === "string" ? cell.id : null;
}

/** Review (round 6): an id two cells answer to is refused, naming them, rather than one picked. */
function ambiguousCellMessage(
  filePath: string,
  cellId: string,
  cells: readonly CellObject[],
  found: readonly number[],
): string {
  const named = found.slice(0, 10).map((index) => {
    const cell = cells[index] as CellObject;
    return typeof cell.id === "string" && cell.id !== ""
      ? `the cell at position ${index} (its id is "${cell.id}")`
      : `the cell at position ${index} (it has no id, so Read shows it as "cell-${index}")`;
  });
  const more = found.length > 10 ? ` and ${found.length - 10} more` : "";
  return `cell_id "${cellId}" names more than one cell in ${filePath}: ${named.join("; ")}${more} (positions count from 0). Nothing was changed. Give those cells distinct ids by editing the notebook's JSON with Edit, then Read it again and retry with the cell's id.`;
}

function noCellMessage(filePath: string, cellId: string, cells: readonly CellObject[]): string {
  if (cells.length === 0) {
    return `${filePath} has no cells, so there is no cell ${cellId}. To add the first one, use edit_mode "insert" without a cell_id.`;
  }
  const ids = cells.map((cell, index) => cellLabel(cell, index));
  const shown = ids.slice(0, 20).join(", ");
  const more = ids.length > 20 ? ` and ${ids.length - 20} more` : "";
  return `There is no cell with id "${cellId}" in ${filePath}. Its cells are: ${shown}${more}. Read the notebook to see them, then retry with one of those ids.`;
}
