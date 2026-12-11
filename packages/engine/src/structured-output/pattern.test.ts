/**
 * Round 9: `pattern` for the bundled runtime's grammar (./pattern.ts).
 *
 * The differential test reads each rewritten pattern the way llama-server b12359's converter
 * does (common/json-schema-to-grammar.cpp, `_pattern_to_rule`: the text between `^` and `$`
 * against the characters between the string's quotes, as the model writes them) and checks it
 * against Ajv's reading of the original (`new RegExp(pattern, "u").test(decoded)`) over every
 * short string of an alphabet that holds the awkward characters.
 */
import { describe, expect, it } from "vitest";
import { grammarPattern, MAX_PATTERN_CHARS } from "./pattern.ts";

/**
 * The rewritten pattern as the converter reads it, as a JavaScript regular expression over a
 * string's JSON text (the part between the quotes). The writer only emits classes of `\u`/`\U`
 * escapes, `(?:`, `|`, `)`, quantifiers and literal runs of `\\`, `\"` and plain characters,
 * which the converter copies into the grammar as they are (`gbnf_escape_length`) and the grammar
 * reads as one character each.
 */
function asConverterReadsIt(rewritten: string): RegExp {
  const inner = rewritten.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; ) {
    const c = inner[i] as string;
    if (c !== "\\") {
      // Plain characters in a literal run are themselves; the rest is syntax both share.
      out += /[a-z0-9]/i.test(c) || "(?:|)[]{}*+?,-".includes(c) ? c : `\\${c}`;
      i += 1;
      continue;
    }
    const next = inner[i + 1] as string;
    if (next === "U") {
      out += `\\u{${inner.slice(i + 2, i + 10)}}`;
      i += 10;
    } else if (next === "u") {
      out += inner.slice(i, i + 6);
      i += 6;
    } else if (next === "\\") {
      out += "\\\\";
      i += 2;
    } else if (next === '"') {
      out += '"';
      i += 2;
    } else {
      throw new Error(`the writer emitted an escape the test does not know: \\${next}`);
    }
  }
  return new RegExp(`^(?:${inner === "" ? "" : out})$`, "u");
}

/** The text between the quotes of the string's JSON, as JSON.stringify writes it. */
const jsonText = (value: string) => JSON.stringify(value).slice(1, -1);

const ALPHABET = ["a", "Z", "0", "_", "-", ".", " ", '"', "\\", "\n", "\t", "\u0001", "é", "😀"];

function* strings(maxLength: number): Generator<string> {
  yield "";
  let level = [""];
  for (let length = 1; length <= maxLength; length += 1) {
    const next: string[] = [];
    for (const prefix of level) {
      for (const c of ALPHABET) {
        next.push(prefix + c);
        yield prefix + c;
      }
    }
    level = next;
  }
}

function expectSameReading(pattern: string): void {
  const rewritten = grammarPattern(pattern);
  expect(rewritten, pattern).not.toBeNull();
  const ajv = new RegExp(pattern, "u");
  const grammar = asConverterReadsIt((rewritten as { pattern: string }).pattern);
  const differ: string[] = [];
  for (const value of strings(3)) {
    if (ajv.test(value) !== grammar.test(jsonText(value))) differ.push(JSON.stringify(value));
  }
  expect(differ, `${pattern} -> ${rewritten?.pattern}`).toEqual([]);
}

describe("patterns the grammar can hold", () => {
  it.each([
    "^[a-z]+$",
    "^[A-Z]{2}-[0-9]{1,2}$",
    "^\\d+$",
    "^\\w*$",
    "^\\s?a$",
    "^\\S+$",
    "^\\D\\W$",
    "^.{2}$",
    "^.*$",
    "^[^a]+$",
    '^[^"\\\\]*$',
    "^a(?:b|c)?$",
    "^(a|Z|0)+$",
    "^(?:a|\\.)*$",
    "^[-a]+$",
    "^[a-]{1,3}$",
    "^\\.[\\-]?$",
    "^\\x41$",
    "^\\u00e9+$",
    "^\\uD83D\\uDE00?a?$",
    "^\\u{1F600}*$",
    "^[\\u{1F600}a]{0,3}$",
    "^[\\d_]+$",
    "^[\\n\\t]*$",
    '^"?\\\\?$',
    "^\\0?a?$",
    "^a+?$",
    "^[\\b]?a?$",
    "^\\/?a$",
    "^é?😀?$",
  ])("%s", (pattern) => {
    expectSameReading(pattern);
  });

  it("writes every atom as a class or a group, with the JSON escapes beside the class", () => {
    expect(grammarPattern("^[a-c]+x$")?.pattern).toBe("^[\\u0061-\\u0063]+[\\u0078]$");
    // A quote and a backslash are only written escaped; a newline as \n.
    expect(grammarPattern('^["\\\\\\n]$')?.pattern).toBe('^(?:\\\\n|\\\\\\"|\\\\\\\\)$');
    expect(grammarPattern("^.$")?.pattern).toBe(
      '^(?:[\\u0020-\\u0021\\u0023-\\u005b\\u005d-\\u2027\\u202a-\\ud7ff\\ue000-\\U0010ffff]|\\\\u0000|\\\\u0001|\\\\u0002|\\\\u0003|\\\\u0004|\\\\u0005|\\\\u0006|\\\\u0007|\\\\b|\\\\t|\\\\u000b|\\\\f|\\\\u000e|\\\\u000f|\\\\u0010|\\\\u0011|\\\\u0012|\\\\u0013|\\\\u0014|\\\\u0015|\\\\u0016|\\\\u0017|\\\\u0018|\\\\u0019|\\\\u001a|\\\\u001b|\\\\u001c|\\\\u001d|\\\\u001e|\\\\u001f|\\\\\\"|\\\\\\\\)$',
    );
    expect(grammarPattern("^(a|bc)?$")).toEqual({
      pattern: "^(?:[\\u0061]|[\\u0062][\\u0063])?$",
      parses: 2,
    });
  });
});

describe("patterns kept out", () => {
  it.each([
    ["not anchored at the start", "[a-z]+$"],
    ["not anchored at the end", "^[a-z]+"],
    ["unanchored", "abc"],
    ["alternation outside a group", "^a|b$"],
    ["an anchor inside", "^a(?:^b)$"],
    ["an escaped final $", "^a\\$"],
    ["a lookahead", "^(?=a)a$"],
    ["a named group", "^(?<x>a)$"],
    ["a back reference", "^(a)\\1$"],
    ["a word boundary", "^a\\b$"],
    ["a property escape", "^\\p{L}$"],
    ["a control escape", "^\\cA$"],
    ["a repeated repeat", "^(a+)*$"],
    ["a repeated group holding a counted repeat", "^(a{2})+$"],
    ["a count over the limit", "^a{101}$"],
    ["a reversed count", "^a{3,2}$"],
    ["a zero count", "^a{0}$"],
    ["nothing to repeat", "^*a$"],
    ["a lone brace", "^a{$"],
    ["an empty class", "^[]$"],
    ["a class of lone surrogates only", "^[\\uD800-\\uDBFF]$"],
    ["a range with a class escape", "^[\\d-z]$"],
    ["an empty pattern", "^$"],
    ["an empty branch", "^(a|)$"],
    ["groups nested too deeply", `^${"(".repeat(9)}a${")".repeat(9)}$`],
    ["too long", `^${"a".repeat(MAX_PATTERN_CHARS)}$`],
    ["an unknown escape", "^\\q$"],
    ["a hyphen escaped outside a class (a syntax error with u)", "^\\-$"],
  ])("%s", (_why, pattern) => {
    expect(grammarPattern(pattern)).toBeNull();
  });
});
