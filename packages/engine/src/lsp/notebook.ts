/**
 * Round 9: Jupyter notebooks for language servers, as LSP 3.17's notebook document
 * synchronization describes them (microsoft.github.io/language-server-protocol, "Notebook
 * Document Synchronization"). A server that declares `notebookDocumentSync` with a selector that
 * takes Jupyter notebooks is sent the notebook and its cells (`notebookDocument/didOpen`,
 * `didChange`, `didSave`, `didClose`); every other server keeps the old path (the file's text,
 * when the server maps `.ipynb` itself).
 *
 * This file holds the parts that need no process: the cells a notebook's text holds, which of
 * them a server's selector takes, and the change between two versions of the cell list.
 *
 * Review (round 9): a cell without an id of its own (notebooks before nbformat 4.5) is named
 * `cell-<n>` by its place, which moves when a cell is added above it. Such cells are told apart
 * by their text instead (`key`), and a run of them whose texts changed in place is matched up
 * one for one (`cellListChange`), so a cell keeps being the same cell across edits.
 */
import { createHash } from "node:crypto";
import { wildmatch } from "@dawg/compat";
import {
  cellLabel,
  cellSource,
  notebookLanguage,
  parseNotebook,
} from "../tools/notebook/format.ts";

/** How the key of a cell without an id of its own starts. */
const TEXT_KEY = "text:";

/** The notebook type Jupyter notebooks are announced as (the one VS Code and servers use). */
export const JUPYTER_NOTEBOOK = "jupyter-notebook";
/** LSP's NotebookCellKind. */
export const MARKUP_CELL = 1;
export const CODE_CELL = 2;
/** Cells of one notebook sent to a server, at most; a larger notebook is not sent. */
export const MAX_NOTEBOOK_CELLS = 500;

/** One cell as a server is told about it. */
export interface NotebookCellText {
  /** Its name in Read and NotebookEdit: its own id, or `cell-<n>`. */
  label: string;
  /**
   * What identifies it from one version to the next: its own id, or (review, round 9) for a cell
   * without one, its text (`text:` and a hash); made unique with `#<n>`.
   */
  key: string;
  kind: typeof MARKUP_CELL | typeof CODE_CELL;
  /** The cell's language id: the notebook's language for code, "markdown" for markdown. */
  language: string;
  text: string;
}

export interface NotebookText {
  /** The notebook's language (its kernel's), lower case: "python". */
  language: string;
  /** Code and markdown cells, in order; raw cells have no LSP kind and are not sent. */
  cells: NotebookCellText[];
}

/** A notebook's cells from its file's text, or null when it is not a notebook dawg can read. */
export function notebookText(text: string): NotebookText | null {
  let notebook: ReturnType<typeof parseNotebook>;
  try {
    notebook = parseNotebook(text);
  } catch {
    return null;
  }
  const language = notebookLanguage(notebook.data).toLowerCase();
  const seen = new Map<string, number>();
  const cells: NotebookCellText[] = [];
  notebook.cells.forEach((cell, index) => {
    if (cell.cell_type === "raw") return;
    const label = cellLabel(cell, index);
    const text = cellSource(cell);
    const ownId = typeof cell.id === "string" && cell.id !== "";
    const base = ownId ? label : `${TEXT_KEY}${createHash("sha256").update(text).digest("hex")}`;
    // Two cells with one id (which NotebookEdit refuses to touch), or one text, still get keys
    // of their own.
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    cells.push({
      label,
      key: count === 0 ? base : `${base}#${count}`,
      kind: cell.cell_type === "code" ? CODE_CELL : MARKUP_CELL,
      language: cell.cell_type === "code" ? language : "markdown",
      text,
    });
  });
  return { language, cells };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Alternatives of a `{a,b}` glob, at most this many; a pattern with more takes nothing. */
const MAX_ALTERNATIVES = 64;

/**
 * A glob's `{a,b}` alternatives written out (nested ones too), or null past `MAX_ALTERNATIVES`.
 * The rest of LSP's glob syntax is git's (`*`, `?`, `[...]`, `**`).
 */
function expandBraces(pattern: string): string[] | null {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  let depth = 0;
  const commas: number[] = [];
  let close = -1;
  for (let i = open; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    } else if (char === "," && depth === 1) commas.push(i);
  }
  if (close === -1) return [pattern];
  const bounds = [open, ...commas, close];
  const out: string[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const middle = pattern.slice((bounds[i] as number) + 1, bounds[i + 1]);
    const rest = expandBraces(`${pattern.slice(0, open)}${middle}${pattern.slice(close + 1)}`);
    if (rest === null) return null;
    out.push(...rest);
    if (out.length > MAX_ALTERNATIVES) return null;
  }
  return out;
}

/**
 * A notebook filter's glob against the file's path (with and without its leading slash).
 * Review (round 9): matched without backtracking (@dawg/compat's `wildmatch`), as a server's
 * pattern is untrusted text.
 */
function globMatches(pattern: string, filePath: string): boolean {
  if (pattern.length > 500) return false;
  const alternatives = expandBraces(pattern);
  if (alternatives === null) return false;
  const bare = filePath.replace(/^\/+/, "");
  return alternatives.some((glob) => wildmatch(glob, filePath) || wildmatch(glob, bare));
}

/** Whether a selector's `notebook` part takes a Jupyter notebook at this path. */
function takesNotebook(filter: unknown, filePath: string): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "string") return filter === "*" || filter === JUPYTER_NOTEBOOK;
  if (!isObject(filter)) return false;
  const { notebookType, scheme, pattern } = filter;
  if (notebookType !== undefined && notebookType !== "*" && notebookType !== JUPYTER_NOTEBOOK) {
    return false;
  }
  if (scheme !== undefined && scheme !== "file") return false;
  if (pattern !== undefined && (typeof pattern !== "string" || !globMatches(pattern, filePath))) {
    return false;
  }
  return notebookType !== undefined || scheme !== undefined || pattern !== undefined;
}

/**
 * Which cells a server's `notebookDocumentSync` takes for a Jupyter notebook at this path: the
 * languages listed (null: every cell), or null when it takes no such notebook. Selectors are
 * read as the protocol reads them: any one that matches counts, and one without `cells` takes
 * every cell.
 */
export function notebookSyncLanguages(
  capabilities: Readonly<Record<string, unknown>>,
  filePath: string,
): { languages: ReadonlySet<string> | null } | null {
  const sync = capabilities.notebookDocumentSync;
  if (!isObject(sync) || !Array.isArray(sync.notebookSelector)) return null;
  let languages: Set<string> | null = new Set();
  let any = false;
  for (const selector of sync.notebookSelector.slice(0, 50)) {
    if (!isObject(selector)) continue;
    if (selector.notebook === undefined && selector.cells === undefined) continue;
    if (!takesNotebook(selector.notebook, filePath)) continue;
    any = true;
    if (!Array.isArray(selector.cells)) {
      languages = null;
      continue;
    }
    for (const cell of selector.cells.slice(0, 50)) {
      if (isObject(cell) && typeof cell.language === "string") {
        languages?.add(cell.language.toLowerCase());
      }
    }
  }
  return any ? { languages } : null;
}

/** Whether the server asked to be told when a notebook is saved. */
export function notebookSaveWanted(capabilities: Readonly<Record<string, unknown>>): boolean {
  const sync = capabilities.notebookDocumentSync;
  return isObject(sync) && sync.save === true;
}

/** A cell as the server has it, enough to compare. */
export interface CellIdentity {
  key: string;
  kind: number;
  language: string;
}

function same(a: CellIdentity, b: CellIdentity): boolean {
  return a.key === b.key && a.kind === b.kind && a.language === b.language;
}

/** Review (round 9): cells without ids of their own, of one kind and language, whose texts differ. */
function sameIdless(a: CellIdentity, b: CellIdentity): boolean {
  return (
    a.key.startsWith(TEXT_KEY) &&
    b.key.startsWith(TEXT_KEY) &&
    a.kind === b.kind &&
    a.language === b.language
  );
}

/**
 * How a cell list changed: the cells kept at the start and at the end, and the run between
 * them, which is replaced as a whole (one `NotebookCellArrayChange`). Kept cells may still have
 * new text. Review (round 9): when the run is as long before as after and holds only cells
 * without ids, matched one for one, those cells were edited in place, and are kept too.
 */
export function cellListChange(
  before: readonly CellIdentity[],
  after: readonly CellIdentity[],
): { start: number; deleteCount: number; insertCount: number; endKept: number } {
  const most = Math.min(before.length, after.length);
  let start = 0;
  while (start < most && same(before[start] as CellIdentity, after[start] as CellIdentity)) {
    start += 1;
  }
  let endKept = 0;
  while (
    endKept < most - start &&
    same(
      before[before.length - 1 - endKept] as CellIdentity,
      after[after.length - 1 - endKept] as CellIdentity,
    )
  ) {
    endKept += 1;
  }
  const deleteCount = before.length - start - endKept;
  const insertCount = after.length - start - endKept;
  if (deleteCount > 0 && deleteCount === insertCount) {
    let paired = true;
    for (let i = start; i < start + deleteCount && paired; i++) {
      paired = sameIdless(before[i] as CellIdentity, after[i] as CellIdentity);
    }
    if (paired) return { start: start + deleteCount, deleteCount: 0, insertCount: 0, endKept };
  }
  return { start, deleteCount, insertCount, endKept };
}
