/**
 * Read's notebook branch (code.claude.com/docs/en/tools-reference, "Read tool behavior"): a
 * `.ipynb` file comes back cell by cell with its outputs (render.ts). A notebook file over 100 MB
 * is refused, and so is one whose cells come to more than Read's limit for a whole file, with a
 * shell command that reads a slice of its cells instead.
 */
import type { Stats } from "node:fs";
import { readFile } from "node:fs/promises";
import type { FileDisplay } from "@dawg/protocol";
import type { ToolContext, ToolOutput } from "../../contracts/index.ts";
import {
  countLines,
  decodeText,
  fileTracker,
  formatBytes,
  hashBytes,
  shellQuote,
} from "../files/index.ts";
import { errorResult } from "../files/messages.ts";
import { NotebookError, parseNotebook } from "./format.ts";
import { MAX_NOTEBOOK_BYTES } from "./notebook-edit.ts";
import { renderNotebook } from "./render.ts";

export async function readNotebook(
  filePath: string,
  stats: Stats,
  ranged: boolean,
  ctx: ToolContext,
): Promise<ToolOutput> {
  const slice = `jq '.cells[0:10]' ${shellQuote(filePath)}`;
  if (stats.size > MAX_NOTEBOOK_BYTES) {
    return errorResult(
      `${filePath} is too large to read: ${formatBytes(stats.size)} (the limit for a notebook is ${formatBytes(MAX_NOTEBOOK_BYTES)}). Read a slice of its cells with a shell command, for example \`${slice}\`.`,
    );
  }
  const bytes = await readFile(filePath, { signal: ctx.signal });
  const decoded = decodeText(bytes);
  if (decoded.kind === "binary") {
    return errorResult(`${filePath} is not a text file, so it cannot be a Jupyter notebook.`);
  }
  let notebook: ReturnType<typeof parseNotebook>;
  try {
    notebook = parseNotebook(decoded.text);
  } catch (error) {
    if (!(error instanceof NotebookError)) throw error;
    return errorResult(
      `${filePath} could not be read as a Jupyter notebook: ${error.message}. To see the file as it is, run \`head -c 2000 ${shellQuote(filePath)}\`.`,
    );
  }
  const rendered = renderNotebook(notebook, { filePath, vision: ctx.vision });
  const limit = ctx.limits.readMaxBytes;
  if (rendered.chars > limit) {
    return errorResult(
      `${filePath} is too large to read at once: its cells come to ${formatBytes(rendered.chars)} of text (the limit is ${formatBytes(limit)}). Read a slice of its cells with a shell command, for example \`${slice}\`, or find what you need with Grep.`,
    );
  }
  // The model has seen every cell of this version, so NotebookEdit may change it.
  fileTracker(ctx.state).recordRead(
    filePath,
    {
      hash: hashBytes(bytes),
      size: bytes.length,
      mtimeMs: stats.mtimeMs,
      totalLines: countLines(decoded.text),
    },
    null,
  );
  // Round 9: the notebook's language server starts (when it may) and learns its cells (../../lsp).
  ctx.lsp?.fileRead(filePath);
  const parts = [...rendered.parts];
  if (ranged) {
    parts.push({
      type: "text",
      text: "[offset and limit do not apply to notebooks: every cell is shown.]",
    });
  }
  const display: FileDisplay = {
    kind: "file",
    filePath,
    startLine: 1,
    lineCount: rendered.lines,
    totalLines: rendered.lines,
    truncated: rendered.cut > 0,
  };
  return { content: parts, display, touched: { read: [filePath] } };
}
