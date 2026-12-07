/**
 * Jupyter notebooks as files (nbformat 4, https://nbformat.readthedocs.io): reading one into its
 * cells, and writing a changed cell list back so that every byte outside the cells that changed
 * stays as it was.
 *
 * Jupyter writes notebooks as JSON with a one-space indent, keys sorted, non-ASCII characters as
 * they are, and a final line break. Serialising the whole document again would mostly reproduce
 * that, but not quite: numbers such as `1.0` in metadata or outputs would come back as `1`, and a
 * notebook written by another tool would take Jupyter's layout. So the file is scanned for where
 * its `cells` array and each cell lie in the text, untouched cells are copied over as text, and
 * only a cell that changed is serialised, at the indent the file uses.
 */
import { randomBytes } from "node:crypto";

export type CellType = "code" | "markdown" | "raw";

/** One cell as parsed (key order kept, as written). */
export type CellObject = Record<string, unknown> & { cell_type: CellType };

export interface Notebook {
  /** The whole document, parsed. */
  data: Record<string, unknown>;
  cells: CellObject[];
  /** nbformat and nbformat_minor. */
  major: number;
  minor: number;
  /** Whether cells carry ids: nbformat 4.5 and later. */
  hasIds: boolean;
  /** Where things are in the text, to write it back. */
  layout: Layout;
  /** The text it was parsed from. */
  text: string;
}

interface Layout {
  /** Index of the cells array's `[`, and just after its `]`. */
  arrayStart: number;
  arrayEnd: number;
  /** Each cell's text: [start, end). */
  spans: Array<readonly [number, number]>;
  /** One level of indent ("" when the file is written on one line), and a cell's indent. */
  unit: string | null;
  cellIndent: string;
  /** The indent of the line the cells key is on. */
  keyIndent: string;
  eol: "\n" | "\r\n";
}

export class NotebookError extends Error {
  override name = "NotebookError";
}

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const CELL_TYPES: ReadonlySet<string> = new Set(["code", "markdown", "raw"]);
/** nbformat's rule for cell ids (4.5): 1 to 64 letters, digits, "-" and "_". */
export const CELL_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Parses a notebook's text. Throws `NotebookError` with a sentence for the model when it is not
 * an nbformat 4 notebook this module can change safely.
 */
export function parseNotebook(text: string): Notebook {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new NotebookError(
      `it is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isObject(data)) throw new NotebookError("it is not a JSON object");
  const major = data.nbformat;
  const minor = data.nbformat_minor;
  if (typeof major !== "number") throw new NotebookError("it has no nbformat version");
  if (major !== 4) {
    throw new NotebookError(
      `it is in nbformat ${major}, and only nbformat 4 is supported. Opening and saving it in Jupyter upgrades it`,
    );
  }
  if (typeof minor !== "number" || !Number.isInteger(minor) || minor < 0) {
    throw new NotebookError("its nbformat_minor is not a whole number");
  }
  if (!Array.isArray(data.cells)) throw new NotebookError('it has no "cells" list');
  const cells: CellObject[] = [];
  for (const [index, cell] of data.cells.entries()) {
    if (!isObject(cell) || typeof cell.cell_type !== "string" || !CELL_TYPES.has(cell.cell_type)) {
      throw new NotebookError(`cell ${index} is not a code, markdown or raw cell`);
    }
    if (typeof cell.source !== "string" && !isStringList(cell.source)) {
      throw new NotebookError(`cell ${index} has no source text`);
    }
    if (cell.outputs !== undefined && !Array.isArray(cell.outputs)) {
      throw new NotebookError(`cell ${index} has outputs that are not a list`);
    }
    cells.push(cell as CellObject);
  }
  return {
    data,
    cells,
    major,
    minor,
    hasIds: minor >= 5,
    layout: scanLayout(text),
    text,
  };
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** A cell's source as one string. */
export function cellSource(cell: Record<string, unknown>): string {
  const source = cell.source;
  if (typeof source === "string") return source;
  return isStringList(source) ? source.join("") : "";
}

/** The id Read shows for a cell: its own, or `cell-<index>` when it has none. */
export function cellLabel(cell: Record<string, unknown>, index: number): string {
  return typeof cell.id === "string" && cell.id !== "" ? cell.id : `cell-${index}`;
}

/** The notebook's language, from its kernel or language info, for code cells. */
export function notebookLanguage(data: Record<string, unknown>): string {
  const metadata = isObject(data.metadata) ? data.metadata : {};
  const info = isObject(metadata.language_info) ? metadata.language_info : {};
  if (typeof info.name === "string" && info.name !== "") return info.name;
  const kernel = isObject(metadata.kernelspec) ? metadata.kernelspec : {};
  if (typeof kernel.language === "string" && kernel.language !== "") return kernel.language;
  return "python";
}

/**
 * The cells a `cell_id` could name, as Read shows them: a cell's own id, or `cell-<n>` for the
 * cell at position n that has none. Only when no cell is shown that way, `cell-<n>` falls back to
 * the cell at position n. More than one means the id is ambiguous (two cells with the same id, or
 * a cell whose own id is another cell's `cell-<n>`): review, round 6, refuses those rather than
 * picking one.
 */
export function matchingCells(cells: readonly CellObject[], cellId: string): number[] {
  const shown: number[] = [];
  cells.forEach((cell, index) => {
    if (cellLabel(cell, index) === cellId) shown.push(index);
  });
  if (shown.length > 0) return shown;
  const match = /^cell-(\d+)$/.exec(cellId);
  if (match === null) return [];
  const index = Number(match[1]);
  return index < cells.length ? [index] : [];
}

/** The one cell a `cell_id` names; -1 when none or more than one (see `matchingCells`). */
export function findCell(cells: readonly CellObject[], cellId: string): number {
  const found = matchingCells(cells, cellId);
  return found.length === 1 ? (found[0] ?? -1) : -1;
}

// ---------------------------------------------------------------------------------------------
// Where things are in the text
// ---------------------------------------------------------------------------------------------

function skipSpace(text: string, i: number): number {
  let at = i;
  while (at < text.length) {
    const c = text.charCodeAt(at);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) at++;
    else break;
  }
  return at;
}

function skipString(text: string, i: number): number {
  let at = i + 1;
  while (at < text.length) {
    const c = text.charCodeAt(at);
    if (c === 0x5c) at += 2;
    else if (c === 0x22) return at + 1;
    else at++;
  }
  throw new NotebookError("its JSON ends inside a string");
}

/** The end of the value that starts at `i` (after any space). The text is valid JSON. */
function skipValue(text: string, i: number): number {
  let at = skipSpace(text, i);
  const first = text[at];
  if (first === '"') return skipString(text, at);
  if (first === "{" || first === "[") {
    let depth = 0;
    for (; at < text.length; at++) {
      const c = text[at];
      if (c === '"') {
        at = skipString(text, at) - 1;
      } else if (c === "{" || c === "[") {
        depth++;
      } else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) return at + 1;
      }
    }
    throw new NotebookError("its JSON is cut short");
  }
  while (at < text.length && !/[\s,\]}]/.test(text[at] ?? "")) at++;
  return at;
}

function lineIndent(text: string, at: number): string {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  const match = /^[ \t]*/.exec(text.slice(lineStart, at));
  return match?.[0] ?? "";
}

function scanLayout(text: string): Layout {
  let at = skipSpace(text, 0);
  if (text[at] !== "{") throw new NotebookError("it is not a JSON object");
  at++;
  let cells: { start: number; end: number; keyAt: number } | null = null;
  let firstKeyAt = -1;
  for (;;) {
    at = skipSpace(text, at);
    if (text[at] === "}") break;
    if (text[at] === ",") {
      at++;
      continue;
    }
    const keyStart = at;
    if (firstKeyAt === -1) firstKeyAt = keyStart;
    const keyEnd = skipString(text, keyStart);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    at = skipSpace(text, keyEnd);
    if (text[at] !== ":") throw new NotebookError("its JSON could not be followed");
    const valueStart = skipSpace(text, at + 1);
    const valueEnd = skipValue(text, valueStart);
    // JSON.parse keeps the last of a repeated key; so does this.
    if (key === "cells") cells = { start: valueStart, end: valueEnd, keyAt: keyStart };
    at = valueEnd;
  }
  if (cells === null || text[cells.start] !== "[")
    throw new NotebookError('it has no "cells" list');
  const spans: Array<readonly [number, number]> = [];
  let i = cells.start + 1;
  for (;;) {
    i = skipSpace(text, i);
    if (text[i] === "]") break;
    if (text[i] === ",") {
      i++;
      continue;
    }
    const end = skipValue(text, i);
    spans.push([i, end]);
    i = end;
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const multiline = firstKeyAt !== -1 && text.slice(0, firstKeyAt).includes("\n");
  const keyIndent = multiline ? lineIndent(text, cells.keyAt) : "";
  const unit = multiline ? (keyIndent === "" ? " " : keyIndent) : null;
  const first = spans[0];
  const cellIndent =
    first !== undefined && text.slice(cells.start, first[0]).includes("\n")
      ? lineIndent(text, first[0])
      : unit === null
        ? ""
        : keyIndent + unit;
  return {
    arrayStart: cells.start,
    arrayEnd: cells.end,
    spans,
    unit,
    cellIndent,
    keyIndent,
    eol,
  };
}

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

/** A cell for `writeCells`: one of the notebook's as it was (by index), or a changed or new one. */
export type CellSlot = { kind: "kept"; index: number } | { kind: "changed"; cell: CellObject };

function keysSorted(cell: Record<string, unknown>): boolean {
  const keys = Object.keys(cell);
  return keys.every((key, i) => i === 0 || (keys[i - 1] ?? "") <= key);
}

function sortedCopy(cell: CellObject): CellObject {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(cell).sort()) out[key] = cell[key];
  return out as CellObject;
}

/** One cell's JSON at the file's indent, ready to sit where a cell starts. */
function cellText(cell: CellObject, layout: Layout): string {
  if (layout.unit === null) return JSON.stringify(cell);
  const json = JSON.stringify(cell, null, layout.unit);
  return json.split("\n").join(`${layout.eol}${layout.cellIndent}`);
}

/**
 * The notebook's text with its cells replaced by `slots`. Everything outside the cells array is
 * kept byte for byte, and so is every kept cell.
 */
export function writeCells(notebook: Notebook, slots: readonly CellSlot[]): string {
  const { text, layout } = notebook;
  const parts: string[] = [];
  for (const slot of slots) {
    if (slot.kind === "kept") {
      const span = layout.spans[slot.index];
      if (span === undefined) throw new Error(`No cell ${slot.index}.`);
      parts.push(text.slice(span[0], span[1]));
    } else {
      parts.push(cellText(slot.cell, layout));
    }
  }
  let array: string;
  if (parts.length === 0) {
    array = "[]";
  } else if (layout.unit === null) {
    array = `[${parts.join(",")}]`;
  } else {
    const first = layout.spans[0];
    const last = layout.spans[layout.spans.length - 1];
    const lead =
      first === undefined
        ? `${layout.eol}${layout.cellIndent}`
        : text.slice(layout.arrayStart + 1, first[0]);
    const tail =
      last === undefined
        ? `${layout.eol}${layout.keyIndent}`
        : text.slice(last[1], layout.arrayEnd - 1);
    array = `[${lead}${parts.join(`,${layout.eol}${layout.cellIndent}`)}${tail}]`;
  }
  return text.slice(0, layout.arrayStart) + array + text.slice(layout.arrayEnd);
}

/** A cell parsed from its own text, keys in the order written. */
export function cellAt(notebook: Notebook, index: number): CellObject {
  const span = notebook.layout.spans[index];
  if (span === undefined) throw new Error(`No cell ${index}.`);
  return JSON.parse(notebook.text.slice(span[0], span[1])) as CellObject;
}

/** Source text in the form a notebook stores it: lines with their line breaks, or one string. */
export function sourceValue(text: string, asList: boolean): string | string[] {
  if (!asList) return text;
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** Whether new cells should store their source as a list of lines: as the notebook's do. */
export function sourceAsList(cells: readonly CellObject[]): boolean {
  const withSource = cells.find((cell) => cell.source !== undefined);
  return withSource === undefined ? true : Array.isArray(withSource.source);
}

/** A fresh cell id that no cell has: eight hex digits, as Jupyter makes them. */
export function newCellId(cells: readonly CellObject[]): string {
  const taken = new Set(cells.map((cell) => cell.id));
  for (;;) {
    const id = randomBytes(4).toString("hex");
    if (!taken.has(id)) return id;
  }
}

/**
 * A cell with this source and type, built from `base` (the cell being replaced) or new. Changing
 * a code cell's source clears its outputs and execution count, as documented; a cell that becomes
 * code gets empty ones, and one that stops being code loses them.
 */
export function buildCell(input: {
  base: CellObject | null;
  type: CellType;
  source: string;
  asList: boolean;
  id: string | null;
}): CellObject {
  const { base, type } = input;
  const cell: Record<string, unknown> = base === null ? {} : { ...base };
  const sorted = base === null || keysSorted(base);
  cell.cell_type = type;
  if (input.id !== null && cell.id === undefined) cell.id = input.id;
  if (!isObject(cell.metadata)) cell.metadata = {};
  cell.source = sourceValue(input.source, input.asList);
  if (type === "code") {
    cell.execution_count = null;
    cell.outputs = [];
  } else {
    delete cell.execution_count;
    delete cell.outputs;
  }
  // Attachments belong to markdown and raw cells.
  if (type === "code") delete cell.attachments;
  const built = cell as CellObject;
  return sorted ? sortedCopy(built) : built;
}
