/**
 * Reading a workflow script without running it (Phase 5 spec, "Workflows";
 * code.claude.com/docs/en/workflows, "Edit a saved script"):
 *
 *   export const meta = { name: 'audit-routes', description: '…', phases: ['Find', 'Audit'] }
 *   const found = await agent('…')
 *   return found
 *
 * - `export const meta` must be the first statement, a plain object literal of literal values:
 *   strings, numbers, booleans, null, arrays and objects of those. It is read here, by a small
 *   parser of its own, never evaluated, so the plan a person approves is known before anything
 *   of the script runs. Anything else (a variable, a call, a spread, a template with `${}`) is
 *   refused with the reason.
 * - The rest is the body: plain JavaScript with top-level `await` and `return`, run as the body
 *   of an async function in the interpreter (./sandbox.ts).
 * - A script that mentions `import` as code (a static import or `import()`) is refused before it
 *   runs, as documented: module loading is not there.
 */

/** The most a script may hold, in characters. */
export const MAX_SCRIPT_CHARS = 256 * 1024;
/** The most phases `meta.phases` may list, and the longest title. */
export const MAX_DECLARED_PHASES = 64;
export const MAX_TITLE_CHARS = 120;
const MAX_NAME_CHARS = 80;
const MAX_DESCRIPTION_CHARS = 2_000;
const MAX_LITERAL_DEPTH = 16;

export interface ScriptMeta {
  name: string;
  description: string;
  phases: { title: string; description: string | null }[];
}

export interface ParsedScript {
  meta: ScriptMeta;
  /** The body, with the meta statement blanked out so line numbers stay those of the file. */
  body: string;
  /** Keys of `meta` dawg does not use, for the run's notes. */
  ignoredMetaKeys: string[];
}

export class ScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptError";
  }
}

// ---------------------------------------------------------------------------------------------
// A scanner that knows strings, comments and template literals
// ---------------------------------------------------------------------------------------------

/**
 * Review (round 8): JavaScript's line terminators. A `//` comment or a regular expression ends at
 * any of them, so what dawg reads of a script matches what the interpreter runs (and what every
 * client shows: @dawg/protocol's `scriptLines` breaks at the same characters).
 */
function isLineBreak(ch: string): boolean {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

/** JavaScript's white space: the line terminators, tabs, the byte order mark and any space. */
function isSpace(ch: string): boolean {
  return (
    isLineBreak(ch) ||
    ch === "\t" ||
    ch === "\v" ||
    ch === "\f" ||
    ch === "\ufeff" ||
    /\p{Zs}/u.test(ch)
  );
}

/** The number of lines before `index`, as the interpreter counts them (CR LF as one break). */
function lineAt(text: string, index: number): number {
  return (text.slice(0, index).match(/\r\n|[\n\r\u2028\u2029]/g)?.length ?? 0) + 1;
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

/** The index after the whitespace and comments at `i`. */
function skipTrivia(text: string, start: number): number {
  let i = start;
  for (;;) {
    const ch = text[i];
    if (ch === undefined) return i;
    if (isSpace(ch)) {
      i += 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && !isLineBreak(text[i] as string)) i += 1;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new ScriptError("The script has a comment that is never closed.");
      i = end + 2;
    } else {
      return i;
    }
  }
}

/**
 * Whether the body uses `import` as code: `import(`, `import.meta`, or an import statement.
 * Strings, template text and comments are skipped; a regular expression literal is skipped when
 * it can be told from division (after an operator or keyword), which is how scripts write them.
 */
export function mentionsImport(body: string): boolean {
  let i = 0;
  let last = ""; // the last significant token, to tell a regex from division
  const regexAfter =
    /^(?:[(,=:[!&|?{};+\-*%<>~^]|return|typeof|case|do|else|in|of|new|delete|void|throw|await|yield|)$/;
  while (i < body.length) {
    i = skipTrivia(body, i);
    const ch = body[i];
    if (ch === undefined) break;
    if (ch === "'" || ch === '"') {
      i = skipQuoted(body, i);
      last = "str";
    } else if (ch === "`") {
      i = skipTemplate(body, i);
      last = "str";
    } else if (ch === "/" && regexAfter.test(last)) {
      i = skipRegex(body, i);
      last = "regex";
    } else if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < body.length && isIdentPart(body[j] as string)) j += 1;
      const word = body.slice(i, j);
      // A property named import (`x.import`) is not the keyword.
      const before = body.slice(0, i).trimEnd();
      if (word === "import" && !before.endsWith(".")) {
        const next = body[skipTrivia(body, j)];
        if (next === "(" || next === "." || next === "{" || next === "*") return true;
        if (next === "'" || next === '"') return true;
        if (next !== undefined && isIdentStart(next)) return true;
      }
      last = word;
      i = j;
    } else {
      last = ch;
      i += 1;
    }
  }
  return false;
}

function skipQuoted(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") i += text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
    else if (ch === quote) return i + 1;
    else if (ch === "\n" || ch === "\r")
      return i; // an unterminated string: let the compiler say so
    else i += 1;
  }
  return i;
}

function skipTemplate(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
    } else if (ch === "`") {
      return i + 1;
    } else if (ch === "$" && text[i + 1] === "{") {
      // The expression inside `${}` is code: skip it by matching braces, minding nested strings.
      i += 2;
      let depth = 1;
      while (i < text.length && depth > 0) {
        const c = text[i];
        if (c === "'" || c === '"') i = skipQuoted(text, i);
        else if (c === "`") i = skipTemplate(text, i);
        else {
          if (c === "{") depth += 1;
          else if (c === "}") depth -= 1;
          i += 1;
        }
      }
    } else {
      i += 1;
    }
  }
  return i;
}

function skipRegex(text: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") i += 2;
    else if (isLineBreak(ch as string)) return i;
    else if (inClass) {
      if (ch === "]") inClass = false;
      i += 1;
    } else if (ch === "[") {
      inClass = true;
      i += 1;
    } else if (ch === "/") {
      i += 1;
      while (i < text.length && isIdentPart(text[i] as string)) i += 1;
      return i;
    } else i += 1;
  }
  return i;
}

// ---------------------------------------------------------------------------------------------
// The meta literal
// ---------------------------------------------------------------------------------------------

type Literal = string | number | boolean | null | Literal[] | { [key: string]: Literal };

class LiteralParser {
  readonly #text: string;
  #i: number;

  constructor(text: string, start: number) {
    this.#text = text;
    this.#i = start;
  }

  get index(): number {
    return this.#i;
  }

  #fail(what: string): never {
    const line = lineAt(this.#text, this.#i);
    throw new ScriptError(
      `meta must be a plain object literal of literal values (strings, numbers, booleans, null, arrays and objects): ${what} on line ${line}.`,
    );
  }

  #skip(): void {
    this.#i = skipTrivia(this.#text, this.#i);
  }

  value(depth: number): Literal {
    if (depth > MAX_LITERAL_DEPTH) this.#fail("it is nested too deeply");
    this.#skip();
    const ch = this.#text[this.#i];
    if (ch === "{") return this.#object(depth);
    if (ch === "[") return this.#array(depth);
    if (ch === "'" || ch === '"') return this.#string(ch);
    if (ch === "`") return this.#template();
    if (ch !== undefined && /[-+0-9.]/.test(ch)) return this.#number();
    if (ch !== undefined && isIdentStart(ch)) {
      const word = this.#word();
      if (word === "true") return true;
      if (word === "false") return false;
      if (word === "null") return null;
      this.#fail(`found \`${word}\`, which is not a literal`);
    }
    this.#fail(ch === undefined ? "the script ends inside it" : `found \`${ch}\``);
  }

  #word(): string {
    const start = this.#i;
    while (this.#i < this.#text.length && isIdentPart(this.#text[this.#i] as string)) this.#i += 1;
    return this.#text.slice(start, this.#i);
  }

  #object(depth: number): { [key: string]: Literal } {
    this.#i += 1; // {
    const out: { [key: string]: Literal } = Object.create(null);
    for (;;) {
      this.#skip();
      const ch = this.#text[this.#i];
      if (ch === "}") {
        this.#i += 1;
        return out;
      }
      let key: string;
      if (ch === "'" || ch === '"') key = this.#string(ch);
      else if (ch !== undefined && isIdentStart(ch)) key = this.#word();
      else if (ch !== undefined && /[0-9]/.test(ch)) key = String(this.#number());
      else if (ch === "." || ch === "[") this.#fail("a spread or computed key");
      else this.#fail(ch === undefined ? "the script ends inside it" : `found \`${ch}\``);
      this.#skip();
      if (this.#text[this.#i] !== ":") this.#fail(`the key \`${key}\` has no \`: value\``);
      this.#i += 1;
      out[key] = this.value(depth + 1);
      this.#skip();
      const next = this.#text[this.#i];
      if (next === ",") this.#i += 1;
      else if (next !== "}")
        this.#fail(next === undefined ? "the script ends inside it" : `found \`${next}\``);
    }
  }

  #array(depth: number): Literal[] {
    this.#i += 1; // [
    const out: Literal[] = [];
    for (;;) {
      this.#skip();
      const ch = this.#text[this.#i];
      if (ch === "]") {
        this.#i += 1;
        return out;
      }
      if (ch === "," || ch === ".") this.#fail("an empty slot or a spread");
      out.push(this.value(depth + 1));
      this.#skip();
      const next = this.#text[this.#i];
      if (next === ",") this.#i += 1;
      else if (next !== "]")
        this.#fail(next === undefined ? "the script ends inside it" : `found \`${next}\``);
    }
  }

  #number(): number {
    const match = /^[-+]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/.exec(
      this.#text.slice(this.#i, this.#i + 64),
    );
    if (match === null) this.#fail("a number that cannot be read");
    this.#i += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) this.#fail("a number that cannot be read");
    return value;
  }

  #template(): string {
    const start = this.#i;
    this.#i += 1;
    let out = "";
    while (this.#i < this.#text.length) {
      const ch = this.#text[this.#i] as string;
      if (ch === "`") {
        this.#i += 1;
        return out;
      }
      if (ch === "$" && this.#text[this.#i + 1] === "{")
        this.#fail("a template with a placeholder");
      if (ch === "\\") {
        out += this.#escape();
        continue;
      }
      out += ch;
      this.#i += 1;
    }
    this.#i = start;
    this.#fail("a template that is never closed");
  }

  #string(quote: string): string {
    this.#i += 1;
    let out = "";
    while (this.#i < this.#text.length) {
      const ch = this.#text[this.#i] as string;
      if (ch === quote) {
        this.#i += 1;
        return out;
      }
      if (ch === "\n" || ch === "\r") this.#fail("a string that is never closed");
      if (ch === "\\") {
        out += this.#escape();
        continue;
      }
      out += ch;
      this.#i += 1;
    }
    this.#fail("a string that is never closed");
  }

  /** One escape sequence at a backslash, as JavaScript reads it. */
  #escape(): string {
    const text = this.#text;
    const next = text[this.#i + 1];
    this.#i += 2;
    switch (next) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "v":
        return "\v";
      case "0":
        return "\0";
      case "\r":
        if (text[this.#i] === "\n") this.#i += 1;
        return "";
      case "\n":
      case "\u2028":
      case "\u2029":
        return "";
      case "x": {
        const hex = text.slice(this.#i, this.#i + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.#fail("a broken \\x escape");
        this.#i += 2;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      case "u": {
        if (text[this.#i] === "{") {
          const end = text.indexOf("}", this.#i);
          const hex = end < 0 ? "" : text.slice(this.#i + 1, end);
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex) || Number.parseInt(hex, 16) > 0x10ffff) {
            this.#fail("a broken \\u escape");
          }
          this.#i = end + 1;
          return String.fromCodePoint(Number.parseInt(hex, 16));
        }
        const hex = text.slice(this.#i, this.#i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.#fail("a broken \\u escape");
        this.#i += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      case undefined:
        this.#fail("a string that is never closed");
        break;
      default:
        return next;
    }
    return "";
  }
}

function oneLineText(value: unknown, field: string, max: number, allowEmpty: boolean): string {
  if (typeof value !== "string") throw new ScriptError(`meta.${field} must be a string.`);
  const text = value.trim();
  if (!allowEmpty && text === "") throw new ScriptError(`meta.${field} must not be empty.`);
  if (/[\r\n\u2028\u2029]/.test(text)) throw new ScriptError(`meta.${field} must be one line.`);
  if (text.length > max) throw new ScriptError(`meta.${field} is longer than ${max} characters.`);
  return text;
}

function readPhases(value: Literal | undefined): ScriptMeta["phases"] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ScriptError("meta.phases must be an array of titles.");
  if (value.length > MAX_DECLARED_PHASES) {
    throw new ScriptError(
      `meta.phases lists ${value.length} phases; at most ${MAX_DECLARED_PHASES}.`,
    );
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    let title: unknown;
    let description: string | null = null;
    if (typeof entry === "string") title = entry;
    else if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      title = entry.title;
      if (typeof entry.description === "string") description = entry.description.slice(0, 500);
    }
    const text = oneLineText(title, `phases[${index}]'s title`, MAX_TITLE_CHARS, false);
    if (seen.has(text)) throw new ScriptError(`meta.phases lists "${text}" twice.`);
    seen.add(text);
    return { title: text, description };
  });
}

const META_HEAD = /^export\s+const\s+meta\s*=/;

/**
 * Reads a script: its `meta` and its body. Throws a ScriptError saying what is wrong; nothing of
 * the script is run.
 */
export function parseScript(script: string): ParsedScript {
  if (script.length > MAX_SCRIPT_CHARS) {
    throw new ScriptError(
      `The script is ${script.length.toLocaleString("en-US")} characters; a workflow script may hold at most ${MAX_SCRIPT_CHARS.toLocaleString("en-US")}.`,
    );
  }
  const start = skipTrivia(script, 0);
  const head = META_HEAD.exec(script.slice(start));
  if (head === null) {
    throw new ScriptError(
      "A workflow script must begin with `export const meta = { name: '…', description: '…' }`, a plain object literal, before any other statement.",
    );
  }
  const parser = new LiteralParser(script, start + head[0].length);
  const meta = parser.value(0);
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    throw new ScriptError("meta must be an object literal: { name: '…', description: '…' }.");
  }
  let end = skipTrivia(script, parser.index);
  if (script[end] === ";") end += 1;
  const known = new Set(["name", "description", "phases"]);
  const parsed: ScriptMeta = {
    name: oneLineText(meta.name, "name", MAX_NAME_CHARS, false),
    description: oneLineText(meta.description, "description", MAX_DESCRIPTION_CHARS, true),
    phases: readPhases(meta.phases),
  };
  // The meta statement becomes blank lines, so the body's line numbers are the file's: every
  // line terminator stays, as the interpreter counts them.
  const blanked = script.slice(0, end).replace(/[^\n\r\u2028\u2029]/g, " ");
  const body = blanked + script.slice(end);
  if (mentionsImport(script.slice(end))) {
    throw new ScriptError(
      "The script uses import, which a workflow cannot: module loading is not available. Put work that needs a library in an agent's task.",
    );
  }
  return {
    meta: parsed,
    body,
    ignoredMetaKeys: Object.keys(meta).filter((key) => !known.has(key)),
  };
}

/** Whether a name may be a saved workflow's name, a rule's specifier and a command's name. */
export function isCommandName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

/**
 * Round 8: the script with its `meta.name` set to `name`, for saving a run under another name.
 * The meta statement is written again as plain JSON (comments inside it are not kept); the rest
 * of the file is kept as it was. Throws a ScriptError as `parseScript` does.
 */
export function withMetaName(script: string, name: string): string {
  parseScript(script);
  const start = skipTrivia(script, 0);
  const head = META_HEAD.exec(script.slice(start));
  if (head === null) throw new ScriptError("The script has no meta to rename.");
  const parser = new LiteralParser(script, start + head[0].length);
  const meta = parser.value(0) as { [key: string]: Literal };
  // Review (round 8): everything after meta's closing brace is kept, a comment on the same line
  // and the line break included; only a semicolon right after it (spaces between) goes.
  let end = parser.index;
  const semicolon = /^[ \t]*;/.exec(script.slice(end));
  if (semicolon !== null) end += semicolon[0].length;
  const statement = `export const meta = ${JSON.stringify({ ...meta, name }, null, 2)};`;
  return script.slice(0, start) + statement + script.slice(end);
}
