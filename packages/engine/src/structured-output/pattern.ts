/**
 * `pattern` for the bundled runtime's grammar (Phase 5, round 9): a string schema's `pattern`,
 * rewritten so llama-server b12359's converter holds a string to exactly what Ajv accepts.
 *
 * How each side reads a pattern:
 * - Ajv (8.20, as ./check-worker.ts sets it up) tests `new RegExp(pattern, "u").test(value)`: a
 *   search anywhere in the decoded string, with Unicode code points and no flags besides `u`.
 * - The converter (common/json-schema-to-grammar.cpp, `_pattern_to_rule`) takes only a pattern
 *   that starts with `^` and ends with `$` (anything else becomes "any string", with a warning),
 *   strips both, and writes the rest as a grammar for the characters between the string's quotes
 *   as the model writes them, escapes included. It reads the pattern byte by byte; knows `.`,
 *   groups (`(...)`, `(?:...)`), `|`, `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}` and character classes;
 *   and copies only the escapes the grammar has (`\x`, `\u`, `\U`, `\t`, `\r`, `\n`, `\\`, `\"`,
 *   `\[`, `\]`, `\-`) and those of its own metacharacters. It refuses lookarounds and anchors
 *   inside, and `\d`, `\w`, `\s`, `\b`, back references and the rest become "any string".
 *
 * So a pattern is sent only when both read it the same way, after rewriting it:
 * - It is `^` ... `$`, with no `|` outside a group (JS reads `^a|b$` as "starts with a, or ends
 *   with b"; the converter as "a or b") and no other anchor. With `^` first, `$` last and no
 *   `m` flag, Ajv's search is a match of the whole string, which is what the grammar holds.
 * - Every character it can match is a set of code points, worked out here as JS reads it (`.`,
 *   classes and their negation, `\d` `\D` `\w` `\W` `\s` `\S`, `\t` `\n` `\r` `\v` `\f` `\0`,
 *   `\xHH`, `\uHHHH` (a surrogate pair as one), `\u{...}`, escaped syntax characters) and written
 *   back as a class of `\uHHHH`/`\UHHHHHHHH` ranges, which both read alike. Because the grammar
 *   matches the text inside the quotes, a quote, a backslash and the control characters
 *   U+0000-U+001F are left out of the class and offered as their JSON escapes instead (`\"`,
 *   `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, else `\u00xx`), each as an alternative in a group;
 *   everything else is written plainly. The decoded string is then exactly one the pattern
 *   matches. Lone surrogates (U+D800-U+DFFF), which a model writing UTF-8 cannot write plainly,
 *   are left out: the one narrowing.
 * - Groups, `|` inside them, and the quantifiers are kept; a lazy `?` after a quantifier is
 *   dropped (it changes which match is found, not whether one is). Every atom is written as a
 *   class or a group, so a quantifier never lands on the end of a run of literal characters (the
 *   converter would repeat the whole run).
 *
 * Bounded, since the grammar's parser follows every reading that fits: at most
 * MAX_PATTERN_CHARS characters, groups nested at most MAX_PATTERN_GROUPS deep, counts at most
 * MAX_PATTERN_REPEAT, and no repeated group that holds a repeat of its own (`(a+)*`); the
 * branches of each group count as alternatives (./grammar.ts multiplies them as for `anyOf`).
 * Anything else (JS syntax errors included: Ajv refuses those schemas first) keeps the pattern,
 * and so the schema, out.
 */

export const MAX_PATTERN_CHARS = 1_000;
const MAX_PATTERN_GROUPS = 8;
const MAX_PATTERN_REPEAT = 100;
const MAX_CODE_POINT = 0x10ffff;

/** Code point ranges, sorted, not touching. */
type Ranges = readonly (readonly [number, number])[];

interface Item {
  readonly atom: Atom;
  readonly min: number;
  /** null: no upper bound. */
  readonly max: number | null;
}
type Atom = { kind: "set"; ranges: Ranges } | { kind: "group"; branches: Item[][] };

class Unsupported extends Error {}

function unsupported(): never {
  throw new Unsupported();
}

/** A pattern the converter reads as Ajv does, and the alternatives it adds; null when none. */
export function grammarPattern(pattern: string): { pattern: string; parses: number } | null {
  if (pattern.length < 2 || pattern.length > MAX_PATTERN_CHARS) return null;
  try {
    const items = new Reader(pattern).whole();
    return { pattern: `^${items.map(writeItem).join("")}$`, parses: itemsParses(items) };
  } catch (error) {
    if (error instanceof Unsupported) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Reading, as JavaScript reads a pattern with the `u` flag
// ---------------------------------------------------------------------------------------------

const SYNTAX_CHARACTERS = new Set("^$\\.*+?()[]{}|/");
const DIGITS: Ranges = [[0x30, 0x39]];
const WORD: Ranges = [
  [0x30, 0x39],
  [0x41, 0x5a],
  [0x5f, 0x5f],
  [0x61, 0x7a],
];
/** `\s`: WhiteSpace and LineTerminator, as ECMAScript lists them. */
const SPACE: Ranges = normalise([
  [0x09, 0x0d],
  [0x20, 0x20],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff],
]);
/** `.` without the `s` flag: anything but a line terminator. */
const DOT: Ranges = complement([
  [0x0a, 0x0a],
  [0x0d, 0x0d],
  [0x2028, 0x2029],
]);

class Reader {
  readonly #text: string;
  #at = 0;

  constructor(text: string) {
    this.#text = text;
  }

  /** `^` sequence `$`, the whole pattern. */
  whole(): Item[] {
    if (this.#text[0] !== "^") unsupported();
    this.#at = 1;
    const items = this.#sequence(0, true);
    if (this.#at !== this.#text.length - 1 || this.#text[this.#at] !== "$") unsupported();
    // Nothing between the anchors: the converter would write an empty group.
    if (items.length === 0) unsupported();
    return items;
  }

  #peek(offset = 0): string | undefined {
    return this.#text[this.#at + offset];
  }

  /** Items up to `|`, `)` or (at the top) the final `$`. */
  #sequence(depth: number, top: boolean): Item[] {
    const items: Item[] = [];
    for (;;) {
      const c = this.#peek();
      if (c === undefined) {
        if (top) unsupported(); // No closing `$`.
        return items;
      }
      if (c === ")") return items;
      if (c === "|") {
        if (top) unsupported(); // Alternation outside a group: the anchors would not hold it.
        return items;
      }
      if (c === "$") {
        if (top && this.#at === this.#text.length - 1) return items;
        unsupported();
      }
      items.push(this.#quantified(this.#atom(depth)));
    }
  }

  #atom(depth: number): Atom {
    const c = this.#peek() as string;
    if (c === "(") {
      this.#at += 1;
      if (this.#peek() === "?") {
        if (this.#peek(1) !== ":") unsupported(); // Lookarounds and named groups.
        this.#at += 2;
      }
      if (depth + 1 > MAX_PATTERN_GROUPS) unsupported();
      const branches: Item[][] = [this.#sequence(depth + 1, false)];
      while (this.#peek() === "|") {
        this.#at += 1;
        branches.push(this.#sequence(depth + 1, false));
      }
      if (this.#peek() !== ")") unsupported();
      this.#at += 1;
      // An empty branch would be an empty alternative in the grammar.
      if (branches.some((branch) => branch.length === 0)) unsupported();
      return { kind: "group", branches };
    }
    if (c === "[") return { kind: "set", ranges: this.#characterClass() };
    if (c === ".") {
      this.#at += 1;
      return { kind: "set", ranges: DOT };
    }
    if (c === "\\") {
      const escaped = this.#escape();
      return { kind: "set", ranges: escaped };
    }
    // Quantifiers with nothing to repeat, stray brackets and anchors: syntax errors in JS, or
    // anchors the converter refuses.
    if ("*+?{}]^".includes(c)) unsupported();
    const point = this.#text.codePointAt(this.#at) as number;
    this.#at += point > 0xffff ? 2 : 1;
    return { kind: "set", ranges: [[point, point]] };
  }

  #quantified(atom: Atom): Item {
    const c = this.#peek();
    let min = 1;
    let max: number | null = 1;
    if (c === "*" || c === "+" || c === "?") {
      this.#at += 1;
      min = c === "+" ? 1 : 0;
      max = c === "?" ? 1 : null;
    } else if (c === "{") {
      const match = /^\{(\d{1,3})(,(\d{0,3}))?\}/.exec(this.#text.slice(this.#at));
      if (match === null) unsupported(); // A lone `{` is a syntax error with `u`.
      this.#at += match[0].length;
      min = Number(match[1]);
      max = match[2] === undefined ? min : match[3] === "" ? null : Number(match[3]);
      if (min > MAX_PATTERN_REPEAT || (max !== null && (max > MAX_PATTERN_REPEAT || max < min))) {
        unsupported();
      }
      if (max === 0) unsupported();
    } else {
      return { atom, min, max };
    }
    // A lazy quantifier matches the same strings.
    if (this.#peek() === "?") this.#at += 1;
    if (this.#peek() !== undefined && "*+?{".includes(this.#peek() as string)) unsupported();
    if (repeats({ min, max }) && atom.kind === "group" && containsRepeat(atom)) unsupported();
    return { atom, min, max };
  }

  /** `[...]`, as code point ranges. */
  #characterClass(): Ranges {
    this.#at += 1;
    let negated = false;
    if (this.#peek() === "^") {
      negated = true;
      this.#at += 1;
    }
    const ranges: (readonly [number, number])[] = [];
    while (this.#peek() !== "]") {
      if (this.#peek() === undefined) unsupported();
      const from = this.#classAtom();
      if (this.#peek() === "-" && this.#peek(1) !== "]" && this.#peek(1) !== undefined) {
        this.#at += 1;
        const to = this.#classAtom();
        // A class escape at either end of a range is a syntax error with `u`.
        if (typeof from !== "number" || typeof to !== "number" || to < from) unsupported();
        ranges.push([from, to]);
      } else if (typeof from === "number") {
        ranges.push([from, from]);
      } else {
        ranges.push(...from);
      }
    }
    this.#at += 1;
    const set = normalise(ranges);
    const result = negated ? complement(set) : set;
    if (result.length === 0) unsupported(); // `[]` matches nothing.
    return result;
  }

  /** One member of a class: a code point, or a class escape's ranges. */
  #classAtom(): number | Ranges {
    if (this.#peek() === "\\") {
      // `\b` is a backspace inside a class; `\-` a hyphen (with `u`).
      if (this.#peek(1) === "b") {
        this.#at += 2;
        return 0x08;
      }
      if (this.#peek(1) === "-") {
        this.#at += 2;
        return 0x2d;
      }
      const set = this.#escape();
      const first = set[0] as readonly [number, number];
      return set.length === 1 && first[0] === first[1] ? first[0] : set;
    }
    const point = this.#text.codePointAt(this.#at) as number;
    this.#at += point > 0xffff ? 2 : 1;
    return point;
  }

  /** An escape at `\`, outside or inside a class, as the code points it matches. */
  #escape(): Ranges {
    const c = this.#peek(1);
    if (c === undefined) unsupported();
    this.#at += 2;
    switch (c) {
      case "d":
        return DIGITS;
      case "D":
        return complement(DIGITS);
      case "w":
        return WORD;
      case "W":
        return complement(WORD);
      case "s":
        return SPACE;
      case "S":
        return complement(SPACE);
      case "t":
        return [[0x09, 0x09]];
      case "n":
        return [[0x0a, 0x0a]];
      case "v":
        return [[0x0b, 0x0b]];
      case "f":
        return [[0x0c, 0x0c]];
      case "r":
        return [[0x0d, 0x0d]];
      case "0":
        // `\0` followed by a digit is a syntax error with `u`.
        if (this.#peek() !== undefined && /[0-9]/.test(this.#peek() as string)) unsupported();
        return [[0, 0]];
      case "x": {
        const hex = /^[0-9a-fA-F]{2}/.exec(this.#text.slice(this.#at));
        if (hex === null) unsupported();
        this.#at += 2;
        const point = Number.parseInt(hex[0], 16);
        return [[point, point]];
      }
      case "u": {
        const point = this.#unicodeEscape();
        return [[point, point]];
      }
      default:
        // Escaped syntax characters (and `/`) stand for themselves; with `u`, nothing else does
        // (`\b`, `\B`, back references, `\c`, `\p` and `\k` are left out, inside a class too).
        if (SYNTAX_CHARACTERS.has(c)) {
          const point = c.codePointAt(0) as number;
          return [[point, point]];
        }
        return unsupported();
    }
  }

  /** After `\u`: `HHHH` (a high and low surrogate pair as one code point) or `{H...}`. */
  #unicodeEscape(): number {
    const rest = this.#text.slice(this.#at);
    const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(rest);
    if (braced !== null) {
      this.#at += braced[0].length;
      const point = Number.parseInt(braced[1] as string, 16);
      if (point > MAX_CODE_POINT) unsupported();
      return point;
    }
    const four = /^[0-9a-fA-F]{4}/.exec(rest);
    if (four === null) unsupported();
    this.#at += 4;
    const point = Number.parseInt(four[0], 16);
    if (point >= 0xd800 && point <= 0xdbff) {
      const low = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(this.#text.slice(this.#at));
      if (low !== null) {
        this.#at += 6;
        return (
          0x10000 + ((point - 0xd800) << 10) + (Number.parseInt(low[1] as string, 16) - 0xdc00)
        );
      }
    }
    return point;
  }
}

function repeats(q: { min: number; max: number | null }): boolean {
  return q.max === null || q.max > 1;
}

function containsRepeat(atom: Atom): boolean {
  if (atom.kind === "set") return false;
  return atom.branches.some((branch) =>
    branch.some((item) => repeats(item) || containsRepeat(item.atom)),
  );
}

// ---------------------------------------------------------------------------------------------
// Code point sets
// ---------------------------------------------------------------------------------------------

function normalise(ranges: readonly (readonly [number, number])[]): Ranges {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = out.at(-1);
    if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function complement(ranges: Ranges): Ranges {
  const out: [number, number][] = [];
  let next = 0;
  for (const [from, to] of ranges) {
    if (from > next) out.push([next, from - 1]);
    next = to + 1;
  }
  if (next <= MAX_CODE_POINT) out.push([next, MAX_CODE_POINT]);
  return out;
}

function subtract(ranges: Ranges, removed: Ranges): Ranges {
  return complement(normalise([...complement(ranges), ...removed]));
}

function intersects(ranges: Ranges, point: number): boolean {
  return ranges.some(([from, to]) => from <= point && point <= to);
}

// ---------------------------------------------------------------------------------------------
// Writing, for the converter
// ---------------------------------------------------------------------------------------------

/** What is never written plainly between a JSON string's quotes, or cannot be. */
const ESCAPED: Ranges = normalise([
  [0x00, 0x1f],
  [0x22, 0x22],
  [0x5c, 0x5c],
  // Lone surrogates: not in UTF-8 text.
  [0xd800, 0xdfff],
]);
const SHORT_ESCAPES = new Map<number, string>([
  [0x22, '"'],
  [0x5c, "\\"],
  [0x08, "b"],
  [0x0c, "f"],
  [0x0a, "n"],
  [0x0d, "r"],
  [0x09, "t"],
]);

function writeItem(item: Item): string {
  return writeAtom(item.atom) + writeQuantifier(item);
}

function writeQuantifier({ min, max }: Item): string {
  if (min === 1 && max === 1) return "";
  if (min === 0 && max === null) return "*";
  if (min === 1 && max === null) return "+";
  if (min === 0 && max === 1) return "?";
  if (max === min) return `{${min}}`;
  return `{${min},${max ?? ""}}`;
}

function writeAtom(atom: Atom): string {
  if (atom.kind === "group") {
    return `(?:${atom.branches.map((branch) => branch.map(writeItem).join("")).join("|")})`;
  }
  const plain = subtract(atom.ranges, ESCAPED);
  const pieces: string[] = [];
  if (plain.length > 0) pieces.push(`[${plain.map(writeRange).join("")}]`);
  for (let point = 0; point <= 0x5c; point += 1) {
    if (point > 0x1f && point !== 0x22 && point !== 0x5c) continue;
    if (intersects(atom.ranges, point)) pieces.push(jsonEscape(point));
  }
  if (pieces.length === 0) unsupported(); // Lone surrogates only.
  const only = pieces[0] as string;
  return pieces.length === 1 && only.startsWith("[") ? only : `(?:${pieces.join("|")})`;
}

function writeRange([from, to]: readonly [number, number]): string {
  return from === to ? codePoint(from) : `${codePoint(from)}-${codePoint(to)}`;
}

/** A code point in a class, as an escape both sides read: `\uHHHH` or `\UHHHHHHHH`. */
function codePoint(point: number): string {
  return point <= 0xffff
    ? `\\u${point.toString(16).padStart(4, "0")}`
    : `\\U${point.toString(16).padStart(8, "0")}`;
}

/**
 * The JSON escape for a code point the grammar must not write plainly, as the converter's
 * literal text: `\\` for the backslash the model writes, `\"` for a quote.
 */
function jsonEscape(point: number): string {
  const short = SHORT_ESCAPES.get(point);
  const name = short ?? `u${point.toString(16).padStart(4, "0")}`;
  return `\\\\${name === '"' ? '\\"' : name === "\\" ? "\\\\" : name}`;
}

// ---------------------------------------------------------------------------------------------
// Ambiguity
// ---------------------------------------------------------------------------------------------

function itemsParses(items: readonly Item[]): number {
  return Math.max(1, ...items.map((item) => atomParses(item.atom)));
}

function atomParses(atom: Atom): number {
  if (atom.kind === "set") return 1;
  return atom.branches.length * Math.max(...atom.branches.map(itemsParses));
}
