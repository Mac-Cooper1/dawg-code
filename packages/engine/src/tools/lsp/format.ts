/**
 * The LSP tool's answers in words: places as `path:line:column` counted from 1 (as Read and Grep
 * show them), symbols as an outline, hover text as the server wrote it. Everything is capped:
 * places, symbols, files read for lines of code, and the text as a whole. What a server sends is
 * untrusted: it is shown, never followed.
 *
 * A server knows the whole project, so its answers can reach files the person keeps from Read.
 * Review (round 6): each file an answer names is judged as a Read of it would be, links resolved
 * (`ToolContext.readDecision`):
 * - a file Read would deny is left out, with a count of what was left out;
 * - a file Read would ask about keeps its `path:line:column`, without its line of code;
 * - only a file Read would allow has its line of code quoted;
 * - hover text is held back when the symbol is defined in a file Read would deny or ask about,
 *   since it often quotes the definition (a constant's value, a doc comment).
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolContext } from "../../contracts/index.ts";
import { characterColumn, textLines } from "../../lsp/diagnostics.ts";
import type { LspOperation } from "../../lsp/types.ts";
import { nodeFsProbe, PathResolver } from "../../permissions/paths.ts";
import { plural } from "../files/index.ts";

/** Places listed at most. */
export const MAX_PLACES = 100;
/** Symbols listed at most. */
export const MAX_SYMBOLS = 300;
/** Files read for their lines of code, at most, and how large each may be. */
const MAX_SNIPPET_FILES = 40;
const MAX_SNIPPET_FILE_BYTES = 2 * 1024 * 1024;
const SNIPPET_CHARS = 160;
const HOVER_CHARS = 6000;
/** The whole answer, at most. */
export const MAX_ANSWER_CHARS = 30_000;

const SYMBOL_KINDS = [
  "",
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enum member",
  "struct",
  "event",
  "operator",
  "type parameter",
];

type FormatContext = Pick<
  ToolContext,
  "cwd" | "workingDirectories" | "readDenied" | "readDecision"
>;

type Verdict = "allow" | "ask" | "deny";

interface Place {
  /** Absolute path, or the URI as sent when it is not a file. */
  file: string;
  isFile: boolean;
  /** As LSP counts: from 0, in UTF-16 units. */
  line: number;
  character: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function kindName(kind: unknown): string {
  return typeof kind === "number" ? (SYMBOL_KINDS[kind] ?? "symbol") : "symbol";
}

function start(range: unknown): { line: number; character: number } | null {
  if (!isObject(range) || !isObject(range.start)) return null;
  const { line, character } = range.start;
  if (typeof line !== "number" || typeof character !== "number") return null;
  if (line < 0 || character < 0 || !Number.isInteger(line) || !Number.isInteger(character)) {
    return null;
  }
  return { line, character };
}

function place(uri: unknown, range: unknown): Place | null {
  if (typeof uri !== "string") return null;
  const at = start(range) ?? { line: 0, character: 0 };
  if (uri.startsWith("file:")) {
    try {
      return { file: fileURLToPath(uri), isFile: true, ...at };
    } catch {
      return null;
    }
  }
  return { file: uri.slice(0, 300), isFile: false, ...at };
}

/** Locations, location links, or one of either, as definition and references send them. */
export function readPlaces(value: unknown): Place[] {
  const list = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value];
  const out: Place[] = [];
  for (const item of list) {
    if (!isObject(item)) continue;
    const found =
      item.targetUri !== undefined
        ? place(item.targetUri, item.targetSelectionRange ?? item.targetRange)
        : place(item.uri, item.range);
    if (found !== null) out.push(found);
  }
  return out;
}

function within(dir: string, file: string): boolean {
  const relative = path.relative(dir, file);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** What a Read of each file an answer names would come to, asked once per file. */
export class Access {
  readonly #ctx: FormatContext;
  readonly #cache = new Map<string, Verdict>();
  #resolver: PathResolver | null = null;

  constructor(ctx: FormatContext) {
    this.#ctx = ctx;
  }

  of(file: string): Verdict {
    const known = this.#cache.get(file);
    if (known !== undefined) return known;
    let verdict: Verdict;
    try {
      verdict = this.#ctx.readDecision?.(file) ?? this.#fallback(file);
    } catch {
      verdict = "deny";
    }
    this.#cache.set(file, verdict);
    return verdict;
  }

  /**
   * Without the session's decision (a context built by hand): deny rules as given, and otherwise
   * "allow" only where the file really is inside a working folder, links resolved, as the
   * permission engine judges a Read in default mode.
   */
  #fallback(file: string): Verdict {
    this.#resolver ??= new PathResolver(nodeFsProbe);
    const real = this.#resolver.real(path.resolve(file));
    if (this.#ctx.readDenied?.(file) === true) return "deny";
    if (real !== null && real !== file && this.#ctx.readDenied?.(real) === true) return "deny";
    if (real === null) return "ask";
    const resolver = this.#resolver;
    const inside = this.#ctx.workingDirectories.some((dir) =>
      within(resolver.real(path.resolve(dir)) ?? dir, real),
    );
    return inside ? "allow" : "ask";
  }
}

/** Lines of the files places are in, read only where a Read would be allowed without asking. */
class Lines {
  readonly #access: Access;
  readonly #cache = new Map<string, string[] | null>();

  constructor(access: Access) {
    this.#access = access;
  }

  async of(file: string): Promise<string[] | null> {
    if (this.#cache.has(file)) return this.#cache.get(file) ?? null;
    if (this.#cache.size >= MAX_SNIPPET_FILES || this.#access.of(file) !== "allow") {
      this.#cache.set(file, null);
      return null;
    }
    let lines: string[] | null = null;
    try {
      const info = await stat(file);
      if (info.isFile() && info.size <= MAX_SNIPPET_FILE_BYTES) {
        const text = await readFile(file, "utf8");
        if (!text.includes("\0")) lines = textLines(text);
      }
    } catch {
      lines = null;
    }
    this.#cache.set(file, lines);
    return lines;
  }
}

function shownPath(file: string, cwd: string): string {
  const relative = path.relative(cwd, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : file;
}

function oneLine(text: string, max: number): string {
  // Cut first, so a server's very long string is not worked on whole.
  const flat = text
    .slice(0, max * 8)
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

async function placeLine(at: Place, lines: Lines, ctx: FormatContext): Promise<string> {
  if (!at.isFile) return `${at.file} (line ${at.line + 1})`;
  const text = await lines.of(at.file);
  const lineText = text?.[at.line];
  const where = `${shownPath(at.file, ctx.cwd)}:${at.line + 1}:${characterColumn(lineText, at.character)}`;
  return lineText === undefined ? where : `${where}  ${oneLine(lineText, SNIPPET_CHARS)}`;
}

/** Whether a place may be listed: anything but a file Read would deny. */
function listable(at: Place | null, access: Access): boolean {
  return at === null || !at.isFile || access.of(at.file) !== "deny";
}

/** The line saying how much was left out for the deny rules, or null when nothing was. */
function leftOut(count: number, noun: string, nouns: string): string | null {
  if (count === 0) return null;
  return `  (${plural(count, noun, nouns)} in files your permission rules keep from being read ${count === 1 ? "is" : "are"} left out.)`;
}

/** The distinct places, sorted, without those in files Read would deny. */
function visiblePlaces(places: Place[], access: Access): { kept: Place[]; hidden: number } {
  const seen = new Set<string>();
  const unique = places.filter((p) => {
    const key = `${p.file}\n${p.line}\n${p.character}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const kept = unique.filter((p) => listable(p, access));
  kept.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.character - b.character);
  return { kept, hidden: unique.length - kept.length };
}

async function placesText(
  heading: string,
  places: Place[],
  hidden: number,
  access: Access,
  ctx: FormatContext,
): Promise<{ text: string; count: number; cut: boolean }> {
  const lines = new Lines(access);
  const shown: string[] = [];
  for (const at of places.slice(0, MAX_PLACES)) shown.push(`  ${await placeLine(at, lines, ctx)}`);
  const more = places.length - shown.length;
  if (more > 0) shown.push(`  …and ${more} more.`);
  const note = leftOut(hidden, "place", "places");
  if (note !== null) shown.push(note);
  return { text: `${heading}\n${shown.join("\n")}`, count: places.length, cut: more > 0 };
}

function hoverText(value: unknown): string {
  if (!isObject(value)) return "";
  const parts = Array.isArray(value.contents) ? value.contents : [value.contents];
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") out.push(part);
    else if (isObject(part) && typeof part.value === "string") {
      out.push(
        typeof part.language === "string"
          ? `\`\`\`${part.language}\n${part.value}\n\`\`\``
          : part.value,
      );
    }
  }
  return out.join("\n\n").trim();
}

interface SymbolLine {
  depth: number;
  text: string;
}

function documentSymbols(value: unknown): SymbolLine[] {
  const out: SymbolLine[] = [];
  const walk = (items: unknown, depth: number) => {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (out.length >= MAX_SYMBOLS + 1) return;
      if (!isObject(item) || typeof item.name !== "string") continue;
      const where =
        start(item.selectionRange ?? item.range) ??
        start(isObject(item.location) ? item.location.range : undefined);
      const detail =
        typeof item.detail === "string" && item.detail !== ""
          ? ` ${oneLine(item.detail, 120)}`
          : "";
      const container =
        typeof item.containerName === "string" && item.containerName !== ""
          ? ` (in ${item.containerName})`
          : "";
      out.push({
        depth,
        text: `${kindName(item.kind)} ${oneLine(item.name, 200)}${detail}${container}${where === null ? "" : `, line ${where.line + 1}`}`,
      });
      walk(item.children, depth + 1);
    }
  };
  walk(value, 0);
  return out;
}

async function workspaceSymbols(
  value: unknown,
  access: Access,
  ctx: FormatContext,
): Promise<{ lines: string[]; count: number; hidden: number }> {
  if (!Array.isArray(value)) return { lines: [], count: 0, hidden: 0 };
  const lines = new Lines(access);
  const out: string[] = [];
  let count = 0;
  let hidden = 0;
  for (const item of value) {
    if (!isObject(item) || typeof item.name !== "string") continue;
    const location = isObject(item.location) ? item.location : {};
    const at = place(location.uri, location.range);
    // A symbol's name and place in a file Read would deny are that file's content.
    if (!listable(at, access)) {
      hidden++;
      continue;
    }
    count++;
    if (out.length >= MAX_SYMBOLS) continue;
    const container =
      typeof item.containerName === "string" && item.containerName !== ""
        ? ` in ${oneLine(item.containerName, 200)}`
        : "";
    const where = at === null ? "" : ` — ${await placeLine(at, lines, ctx)}`;
    out.push(`  ${kindName(item.kind)} ${oneLine(item.name, 200)}${container}${where}`);
  }
  return { lines: out, count, hidden };
}

/**
 * Why a hover's text is held back, or null to show it: the symbol is defined in a file Read
 * would deny or ask about (the text often quotes the definition), or where it is defined could
 * not be asked. A symbol the server gives no definition for (a keyword, a builtin) is shown.
 */
function hoverHeldBack(
  answer: { definition?: unknown; definitionError?: string },
  target: string,
  access: Access,
  ctx: FormatContext,
): string | null {
  const held = `The language server's description of the symbol at ${target} is not shown`;
  if (answer.definitionError !== undefined) {
    return `${held}: where the symbol is defined could not be asked (${oneLine(answer.definitionError, 200)}), and the description may quote a file this session may not read. Use goToDefinition, then Read the file it names.`;
  }
  const files = readPlaces(answer.definition).filter((p) => p.isFile);
  if (files.some((p) => access.of(p.file) === "deny")) {
    return `${held}: the symbol is defined in a file your permission rules keep from being read.`;
  }
  const asked = files.filter((p) => access.of(p.file) === "ask");
  if (asked.length > 0) {
    const where = [...new Set(asked.map((p) => `${shownPath(p.file, ctx.cwd)}:${p.line + 1}`))]
      .slice(0, 5)
      .join(", ");
    return `${held}: the symbol is defined in ${where}, which this session reads only once the person allows it. Read that file to see the definition; the person is asked first.`;
  }
  return null;
}

function callItem(value: unknown): { name: string; kind: string; at: Place | null } | null {
  if (!isObject(value) || typeof value.name !== "string") return null;
  return {
    name: oneLine(value.name, 200),
    kind: kindName(value.kind),
    at: place(value.uri, value.selectionRange ?? value.range),
  };
}

/** The answer for the model, and how many things it lists. */
export async function formatAnswer(
  operation: LspOperation,
  answer: {
    server: string;
    result: unknown;
    item?: unknown;
    definition?: unknown;
    definitionError?: string;
  },
  target: string,
  ctx: FormatContext,
): Promise<{ text: string; count: number; cut: boolean }> {
  const { result, server } = answer;
  const by = `(${server})`;
  const access = new Access(ctx);
  const done = (text: string, count: number, cut = false) => {
    if (text.length <= MAX_ANSWER_CHARS) return { text, count, cut };
    return { text: `${text.slice(0, MAX_ANSWER_CHARS)}\n…the rest is cut.`, count, cut: true };
  };
  switch (operation) {
    case "goToDefinition":
    case "goToImplementation":
    case "findReferences": {
      const { kept, hidden } = visiblePlaces(readPlaces(result), access);
      const what =
        operation === "goToDefinition"
          ? "definition"
          : operation === "goToImplementation"
            ? "implementation"
            : "reference";
      if (kept.length === 0 && hidden === 0)
        return done(`No ${what} found for the symbol at ${target} ${by}.`, 0);
      if (kept.length === 0) {
        return done(
          `Every ${what} of the symbol at ${target} ${by} is in a file your permission rules keep from being read, so none is shown.`,
          0,
        );
      }
      const noun = kept.length === 1 ? what : `${what}s`;
      const answerText = await placesText(
        `${kept.length} ${noun} of the symbol at ${target} ${by}:`,
        kept,
        hidden,
        access,
        ctx,
      );
      return done(answerText.text, answerText.count, answerText.cut);
    }
    case "hover": {
      const text = hoverText(result);
      if (text === "") return done(`No information for the symbol at ${target} ${by}.`, 0);
      const held = hoverHeldBack(answer, target, access, ctx);
      if (held !== null) return done(`${held} ${by}`, 0);
      const cut = text.length > HOVER_CHARS;
      return done(
        `About the symbol at ${target} ${by}:\n${cut ? `${text.slice(0, HOVER_CHARS)}\n…cut.` : text}`,
        1,
        cut,
      );
    }
    case "documentSymbol": {
      const lines = documentSymbols(result);
      if (lines.length === 0) return done(`No symbols found in ${target} ${by}.`, 0);
      const cut = lines.length > MAX_SYMBOLS;
      const shown = lines.slice(0, MAX_SYMBOLS).map((l) => `${"  ".repeat(l.depth + 1)}${l.text}`);
      if (cut) shown.push("  …and more.");
      return done(`Symbols in ${target} ${by}:\n${shown.join("\n")}`, lines.length, cut);
    }
    case "workspaceSymbol": {
      const { lines, count, hidden } = await workspaceSymbols(result, access, ctx);
      const note = leftOut(hidden, "symbol", "symbols");
      if (lines.length === 0) {
        return done(
          `No symbols in the workspace match ${target} ${by}.${note === null ? "" : `\n${note}`}`,
          0,
        );
      }
      const cut = count > lines.length;
      if (cut) lines.push(`  …and ${count - lines.length} more.`);
      if (note !== null) lines.push(note);
      return done(`Symbols matching ${target} ${by}:\n${lines.join("\n")}`, count, cut);
    }
    case "prepareCallHierarchy": {
      const all = (Array.isArray(result) ? result : []).map(callItem).filter((i) => i !== null);
      const items = all.filter((item) => listable(item.at, access));
      const note = leftOut(all.length - items.length, "item", "items");
      if (items.length === 0) {
        return done(`No callable symbol at ${target} ${by}.${note === null ? "" : `\n${note}`}`, 0);
      }
      const lines = new Lines(access);
      const shown: string[] = [];
      for (const item of items.slice(0, MAX_PLACES)) {
        const where = item.at === null ? "" : ` — ${await placeLine(item.at, lines, ctx)}`;
        shown.push(`  ${item.kind} ${item.name}${where}`);
      }
      if (note !== null) shown.push(note);
      return done(`The call hierarchy item at ${target} ${by}:\n${shown.join("\n")}`, items.length);
    }
    case "incomingCalls":
    case "outgoingCalls": {
      const subject = callItem(answer.item);
      if (subject === null) return done(`No callable symbol at ${target} ${by}.`, 0);
      // A symbol defined in a file Read would deny: what it calls is that file's content, and
      // its name and kind are shown only as the place asked about.
      const hiddenSubject = !listable(subject.at, access);
      if (hiddenSubject && operation === "outgoingCalls") {
        return done(
          `The symbol at ${target} ${by} is defined in a file your permission rules keep from being read, so what it calls is not shown.`,
          0,
        );
      }
      const named = hiddenSubject ? `the symbol at ${target}` : `${subject.kind} ${subject.name}`;
      const key = operation === "incomingCalls" ? "from" : "to";
      const calls = (Array.isArray(result) ? result : [])
        .map((call) => callItem(isObject(call) ? call[key] : undefined))
        .filter((item) => item !== null);
      const visible = calls.filter((item) => listable(item.at, access));
      const note = leftOut(calls.length - visible.length, "call", "calls");
      const lines = new Lines(access);
      const shown: string[] = [];
      for (const item of visible.slice(0, MAX_PLACES)) {
        const where = item.at === null ? "" : ` — ${await placeLine(item.at, lines, ctx)}`;
        shown.push(`  ${item.kind} ${item.name}${where}`);
      }
      const verb = operation === "incomingCalls" ? "Calls to" : "Calls made by";
      if (shown.length === 0) {
        return done(
          `${operation === "incomingCalls" ? "Nothing calls" : "Nothing is called by"} ${named} ${by}.${note === null ? "" : `\n${note}`}`,
          0,
        );
      }
      const cut = visible.length > MAX_PLACES;
      if (cut) shown.push(`  …and ${visible.length - MAX_PLACES} more.`);
      if (note !== null) shown.push(note);
      return done(`${verb} ${named} ${by}:\n${shown.join("\n")}`, visible.length, cut);
    }
  }
}
