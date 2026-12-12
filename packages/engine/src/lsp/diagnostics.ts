/**
 * The problems an edit brought, as the model and the app are told them: errors and warnings only
 * (information and hints are noise after an edit), those not already there before the edit when
 * the earlier report is known, positions counted from 1 in characters as Read shows them, and
 * every list and message cut short. Review (round 9): what a server or a notebook wrote (messages,
 * sources, codes, cell ids) is one plain line, without control, direction or invisible characters,
 * before the model or the app sees it.
 */
import type { EditDiagnostics, FileDiagnostic } from "@dawg/protocol";
import { clip } from "../pull-request/shared.ts";
import type { CellDiagnostics, LspDiagnostic } from "./server.ts";

/** Problems listed after an edit, at most. */
export const MAX_SHOWN_DIAGNOSTICS = 20;
/** Characters of one problem's message kept. */
const MESSAGE_CHARS = 300;

/** LSP counts positions in UTF-16 code units; people and Read count characters. */
export function characterColumn(lineText: string | undefined, utf16: number): number {
  if (lineText === undefined) return utf16 + 1;
  return [...lineText.slice(0, utf16)].length + 1;
}

/** The UTF-16 offset of a character column counted from 1, within the line. */
export function utf16Offset(lineText: string, column: number): number {
  return [...lineText].slice(0, Math.max(0, column - 1)).join("").length;
}

/** A text's lines as LSP counts them: split at "\n", "\r\n" and "\r". */
export function textLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

function severityOf(item: LspDiagnostic): "error" | "warning" | null {
  // No severity: LSP leaves it to the client; an unmarked problem is taken as an error.
  if (item.severity === null || item.severity === 1) return "error";
  if (item.severity === 2) return "warning";
  return null;
}

function key(item: LspDiagnostic): string {
  return `${severityOf(item)}\n${item.code}\n${item.source}\n${item.message}`;
}

/**
 * The problems in `after` that `before` did not have, counted: a problem the edit only moved is
 * not new, while a second copy of one that was there once is. Positions are not compared, since
 * an edit moves everything below it.
 */
export function introduced(
  after: readonly LspDiagnostic[],
  before: readonly LspDiagnostic[],
): LspDiagnostic[] {
  const counts = new Map<string, number>();
  for (const item of before) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  const out: LspDiagnostic[] = [];
  for (const item of after) {
    const left = counts.get(key(item)) ?? 0;
    if (left > 0) counts.set(key(item), left - 1);
    else out.push(item);
  }
  return out;
}

/**
 * Untrusted text as one short plain line. Cut first, so a server's very long string is not worked
 * on whole; then (review, round 9) escape sequences, control characters and characters that
 * change direction or take no room go, as for a host CLI's words (../pull-request/shared.ts).
 */
export function oneLine(text: string, max: number): string {
  const flat = clip(text.slice(0, max * 8), max * 8)
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A problem's source or code, as one short plain line; null stays null. */
function tagText(text: string | null): string | null {
  if (text === null) return null;
  const line = oneLine(text, TAG_CHARS);
  return line === "" ? null : line;
}

/** Characters of a problem's source or code kept. */
const TAG_CHARS = 100;

/**
 * What to report for a file after an edit: the new errors and warnings (all of them when the
 * earlier report is not known). Null when there are none.
 */
export function editDiagnostics(
  server: string,
  after: readonly LspDiagnostic[],
  before: readonly LspDiagnostic[] | null,
  text: string,
): EditDiagnostics | null {
  const relevant = (items: readonly LspDiagnostic[]) =>
    items.filter((item) => severityOf(item) !== null);
  const found = before === null ? relevant(after) : introduced(relevant(after), relevant(before));
  if (found.length === 0) return null;
  // Errors first, then by place.
  const sorted = [...found].sort((a, b) => {
    const rank = (item: LspDiagnostic) => (severityOf(item) === "error" ? 0 : 1);
    return (
      rank(a) - rank(b) ||
      a.range.start.line - b.range.start.line ||
      a.range.start.character - b.range.start.character
    );
  });
  const lines = textLines(text);
  const items: FileDiagnostic[] = sorted.slice(0, MAX_SHOWN_DIAGNOSTICS).map((item) => ({
    line: item.range.start.line + 1,
    column: characterColumn(lines[item.range.start.line], item.range.start.character),
    severity: severityOf(item) ?? "error",
    message: oneLine(item.message, MESSAGE_CHARS),
    source: tagText(item.source),
    code: tagText(item.code),
  }));
  return { server, items, total: found.length, compared: before !== null };
}

/**
 * Round 9: the same for a notebook whose cells a server checked one by one (./notebook.ts). A
 * problem is compared within its cell (by `id`), so one the edit only moved inside its cell is
 * not new, while the same problem in a new cell is. Each keeps its cell's name; positions count
 * within it.
 */
export function notebookEditDiagnostics(
  server: string,
  after: readonly CellDiagnostics[],
  before: readonly CellDiagnostics[] | null,
): EditDiagnostics | null {
  // Review (round 9): by the cell itself (its document), not its label, which for a cell without
  // an id of its own is its place and moves when a cell is added above it.
  const earlier = new Map<string, LspDiagnostic[]>();
  for (const cell of before ?? []) {
    earlier.set(cell.id, [...(earlier.get(cell.id) ?? []), ...cell.items]);
  }
  const found: { cell: CellDiagnostics; index: number; item: LspDiagnostic }[] = [];
  for (const [index, cell] of after.entries()) {
    const relevant = cell.items.filter((item) => severityOf(item) !== null);
    const known = (earlier.get(cell.id) ?? []).filter((item) => severityOf(item) !== null);
    const fresh = before === null ? relevant : introduced(relevant, known);
    for (const item of fresh) found.push({ cell, index, item });
  }
  if (found.length === 0) return null;
  const rank = (item: LspDiagnostic) => (severityOf(item) === "error" ? 0 : 1);
  const sorted = [...found].sort(
    (a, b) =>
      rank(a.item) - rank(b.item) ||
      a.index - b.index ||
      a.item.range.start.line - b.item.range.start.line ||
      a.item.range.start.character - b.item.range.start.character,
  );
  const items: FileDiagnostic[] = sorted.slice(0, MAX_SHOWN_DIAGNOSTICS).map(({ cell, item }) => ({
    line: item.range.start.line + 1,
    column: characterColumn(
      textLines(cell.text)[item.range.start.line],
      item.range.start.character,
    ),
    severity: severityOf(item) ?? "error",
    message: oneLine(item.message, MESSAGE_CHARS),
    source: tagText(item.source),
    code: tagText(item.code),
    // A cell's id comes from the notebook's file: one line, short.
    cell: oneLine(cell.label, 100),
  }));
  return { server, items, total: found.length, compared: before !== null };
}

/** The lines added to an edit's result for the model. */
export function diagnosticsText(diagnostics: EditDiagnostics): string {
  const count = diagnostics.total;
  const noun = count === 1 ? "problem" : "problems";
  const head = diagnostics.compared
    ? `The language server ${diagnostics.server} reports ${count} new ${noun} in this file after the change:`
    : `The language server ${diagnostics.server} reports ${count} ${noun} in this file:`;
  const lines = diagnostics.items.map((item) => {
    const tag = [item.source, item.code].filter((part) => part !== null).join(" ");
    // Round 9: a notebook's problems name their cell, as Read names cells.
    const where = item.cell === undefined ? "" : `cell ${item.cell} `;
    return `  ${where}${item.line}:${item.column} ${item.severity}: ${item.message}${tag === "" ? "" : ` [${tag}]`}`;
  });
  const more = count - diagnostics.items.length;
  if (more > 0) lines.push(`  …and ${more} more.`);
  return `${head}\n${lines.join("\n")}`;
}
