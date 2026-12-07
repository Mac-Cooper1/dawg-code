/**
 * A notebook as Read shows it: every cell in order, each with its id (what NotebookEdit's
 * `cell_id` takes), type and source, followed by its saved outputs. Text output and errors come
 * as text; images come as image content when the model can see them. Every output is capped, and
 * so is the number of images, so one chatty cell cannot fill the context.
 */
import type { ContentPart } from "@dawg/protocol";
import { detectImage, formatBytes, plural } from "../files/index.ts";
import {
  type CellObject,
  cellLabel,
  cellSource,
  type Notebook,
  notebookLanguage,
} from "./format.ts";

/** Characters of one output kept; the rest is cut with a note. */
export const MAX_OUTPUT_CHARS = 8_000;
/** Images given to the model from one notebook. */
export const MAX_NOTEBOOK_IMAGES = 8;
/** One image's largest size, decoded. */
export const MAX_OUTPUT_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

export interface RenderedNotebook {
  parts: ContentPart[];
  /** Characters of text in `parts`. */
  chars: number;
  /** Lines of text in `parts`, for the display. */
  lines: number;
  images: number;
  /** Outputs cut or left out. */
  cut: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Text a notebook stores as one string or a list of lines. */
function joined(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter((v) => typeof v === "string").join("");
  return "";
}

// Terminal colour codes in tracebacks and progress bars.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[()][A-Za-z0-9]|\u001b[=>]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** Attribute text for a tag: quotes and angle brackets escaped. */
function attr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

class Builder {
  readonly parts: ContentPart[] = [];
  #text: string[] = [];
  chars = 0;
  lines = 0;
  images = 0;
  cut = 0;

  line(text: string): void {
    this.#text.push(text);
    this.chars += text.length + 1;
    this.lines += text.split("\n").length;
  }

  image(mediaType: (typeof IMAGE_TYPES)[number], data: string): void {
    this.#flush();
    this.parts.push({ type: "image", mediaType, data });
    this.images++;
  }

  #flush(): void {
    if (this.#text.length === 0) return;
    this.parts.push({ type: "text", text: this.#text.join("\n") });
    this.#text = [];
  }

  done(): RenderedNotebook {
    this.#flush();
    return {
      parts: this.parts,
      chars: this.chars,
      lines: this.lines,
      images: this.images,
      cut: this.cut,
    };
  }
}

/** Characters of an output looked at beyond what is shown, for colour codes stripped from it. */
const CAP_MARGIN = 4_000;

/** The text without its trailing line breaks. A loop, not `/\n+$/`, which is quadratic. */
function trimNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end--;
  return end === text.length ? text : text.slice(0, end);
}

/**
 * Output text, capped. The text is cut first, so colour codes and line endings are worked on in
 * at most a few thousand characters however large the saved output is: a notebook is untrusted
 * input, and one engine serves every session.
 */
function capped(text: string, b: Builder): string {
  const window = MAX_OUTPUT_CHARS + CAP_MARGIN;
  const longer = text.length > window;
  const clean = trimNewlines(
    stripAnsi(longer ? text.slice(0, window) : text).replace(/\r\n/g, "\n"),
  );
  if (!longer && clean.length <= MAX_OUTPUT_CHARS) return clean;
  b.cut++;
  // Past the window, the count is of the saved text, colour codes included.
  const rest = longer
    ? text.length - Math.min(clean.length, MAX_OUTPUT_CHARS)
    : clean.length - MAX_OUTPUT_CHARS;
  return `${clean.slice(0, MAX_OUTPUT_CHARS)}\n[… ${rest.toLocaleString("en-US")} more characters of this output not shown]`;
}

export interface RenderOptions {
  filePath: string;
  /** Whether the model can be given images. */
  vision: boolean;
}

export function renderNotebook(notebook: Notebook, options: RenderOptions): RenderedNotebook {
  const b = new Builder();
  const language = notebookLanguage(notebook.data);
  const count = notebook.cells.length;
  b.line(
    `Jupyter notebook ${options.filePath}: nbformat ${notebook.major}.${notebook.minor}, ${language}, ${plural(count, "cell")}.`,
  );
  b.line(
    notebook.hasIds
      ? "Each cell's id is what NotebookEdit's cell_id takes."
      : 'This nbformat has no cell ids, so cells are named by position ("cell-0" is the first); NotebookEdit\'s cell_id takes those names.',
  );
  if (count === 0) {
    b.line("The notebook has no cells.");
    return b.done();
  }
  for (const [index, cell] of notebook.cells.entries()) {
    renderCell(cell, index, b, options);
  }
  if (b.cut > 0) {
    b.line(
      `[${plural(b.cut, "output was", "outputs were")} cut or left out to keep this short. To see one whole, run \`jq '.cells[N].outputs'\` on the file, with N the cell's position from 0.]`,
    );
  }
  return b.done();
}

function renderCell(cell: CellObject, index: number, b: Builder, options: RenderOptions): void {
  const id = cellLabel(cell, index);
  const count =
    cell.cell_type === "code" && typeof cell.execution_count === "number"
      ? ` execution_count="${cell.execution_count}"`
      : "";
  b.line("");
  b.line(`<cell id="${attr(id)}" type="${cell.cell_type}"${count}>`);
  const source = cellSource(cell).replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (source !== "") b.line(source);
  b.line("</cell>");
  if (isObject(cell.attachments) && Object.keys(cell.attachments).length > 0) {
    const n = Object.keys(cell.attachments).length;
    b.line(`[${plural(n, "attachment")} of this cell not shown]`);
  }
  if (cell.cell_type !== "code" || !Array.isArray(cell.outputs)) return;
  for (const output of cell.outputs) {
    if (isObject(output)) renderOutput(output, id, b, options);
  }
}

function renderOutput(
  output: Record<string, unknown>,
  id: string,
  b: Builder,
  options: RenderOptions,
): void {
  const type = typeof output.output_type === "string" ? output.output_type : "unknown";
  const open = (extra: string) =>
    b.line(`<output cell="${attr(id)}" type="${attr(type)}"${extra}>`);
  if (type === "stream") {
    const name = typeof output.name === "string" ? output.name : "stdout";
    open(` name="${attr(name)}"`);
    b.line(capped(joined(output.text), b));
    b.line("</output>");
    return;
  }
  if (type === "error") {
    const ename = typeof output.ename === "string" ? output.ename : "Error";
    const evalue = typeof output.evalue === "string" ? output.evalue : "";
    open("");
    const traceback = Array.isArray(output.traceback)
      ? output.traceback.filter((line) => typeof line === "string").join("\n")
      : "";
    b.line(capped(traceback === "" ? `${ename}: ${evalue}` : traceback, b));
    b.line("</output>");
    return;
  }
  if (type === "execute_result" || type === "display_data") {
    const data = isObject(output.data) ? output.data : {};
    open("");
    renderBundle(data, b, options);
    b.line("</output>");
    return;
  }
  open("");
  b.line(`[an output of a kind Read does not show: ${type}]`);
  b.line("</output>");
}

/** A mime bundle: an image when there is one the model can take, and its text. */
function renderBundle(data: Record<string, unknown>, b: Builder, options: RenderOptions): void {
  const text =
    joined(data["text/plain"]) ||
    joined(data["text/markdown"]) ||
    (data["application/json"] !== undefined ? JSON.stringify(data["application/json"]) : "");
  const imageType = IMAGE_TYPES.find((type) => data[type] !== undefined);
  let shown = false;
  if (imageType !== undefined) {
    shown = renderImage(imageType, joined(data[imageType]), b, options);
  } else if (data["image/svg+xml"] !== undefined) {
    b.line("[an SVG image, not shown]");
    b.cut++;
  }
  if (text !== "") {
    b.line(capped(text, b));
  } else if (!shown && data["text/html"] !== undefined) {
    b.line(`[HTML output]\n${capped(joined(data["text/html"]), b)}`);
  } else if (!shown && imageType === undefined) {
    const kinds = Object.keys(data).join(", ") || "nothing";
    b.line(`[output of type ${kinds}, not shown]`);
  }
}

function renderImage(
  mediaType: (typeof IMAGE_TYPES)[number],
  base64: string,
  b: Builder,
  options: RenderOptions,
): boolean {
  const data = base64.replace(/\s+/g, "");
  const bytes = Buffer.from(data, "base64");
  const info = detectImage(bytes);
  const size =
    info !== null && info.width !== null && info.height !== null
      ? `${info.width}x${info.height}, `
      : "";
  const facts = `${mediaType}, ${size}${formatBytes(bytes.length)}`;
  if (!options.vision) {
    b.line(`[an image (${facts}); the current model cannot see images]`);
    return false;
  }
  if (info === null || info.mediaType !== mediaType) {
    b.line(`[an image whose data is not a ${mediaType} file, not shown]`);
    b.cut++;
    return false;
  }
  if (bytes.length > MAX_OUTPUT_IMAGE_BYTES) {
    b.line(`[an image (${facts}), too large to show]`);
    b.cut++;
    return false;
  }
  if (b.images >= MAX_NOTEBOOK_IMAGES) {
    b.line(`[an image (${facts}), not shown: only the first ${MAX_NOTEBOOK_IMAGES} are]`);
    b.cut++;
    return false;
  }
  b.line(`[image (${facts}):]`);
  b.image(mediaType, data);
  return true;
}
