/**
 * Which output schemas the bundled runtime can hold the model to (Phase 5, round 8: constrained
 * decoding).
 *
 * llama-server turns a tool's parameter schema into a grammar for the call's arguments
 * (b12359: common/json-schema.cpp builds it, common/json-schema-to-grammar.cpp writes it). Its
 * documented limits (grammars/README.md) and what that code does decide the subset below,
 * conservatively: a schema is sent as `StructuredOutput`'s parameters only when every part of it
 * is in the subset, so the grammar never takes an answer away that the check would accept by
 * misreading a keyword. Anything else keeps today's parameters (any object), and the check
 * (./schema.ts) stays the judge either way.
 *
 * The subset, node by node (each node is exactly one of these):
 * - `{"$ref": "#/$defs/<name>"}` (or `#/definitions/<name>`), into the schema's own definitions,
 *   from anywhere, definitions included (round 9: b12359's builder, common/json-schema.cpp,
 *   resolves every `#/` pointer from the root, builds each target once and lets a cycle refer
 *   back to it, and the converter writes a reference as a rule of its own, so nested and
 *   recursive references read as Ajv reads them; a cycle must pass through an object's
 *   properties or an array's items, or the grammar would be left-recursive);
 * - `anyOf` or `oneOf`, a non-empty list of subset nodes (the converter reads both as "any of",
 *   which only lets through more, never less);
 * - `const`, or `enum`, of plain values (string, number, boolean, null);
 * - `type`, a name or a list of names, with only these keywords for it: strings `minLength`,
 *   `maxLength` (`format` is dropped: the grammar knows a few, the check none), `pattern` when
 *   ./pattern.ts can rewrite it so the grammar holds a string to what Ajv accepts (round 9; the
 *   converter then ignores the lengths, which the check still holds); integers
 *   `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, each a whole number; numbers
 *   (bounds dropped: the converter has none for them); arrays one `items` schema, `minItems`,
 *   `maxItems`, or (round 9, 2020-12 only) `prefixItems` of N schemas with `minItems` N and
 *   `maxItems` N or `items: false`: the converter writes `prefixItems` as exactly N items in
 *   order and ignores the counts, which is what Ajv accepts only when the schema fixes the
 *   length (without them Ajv takes fewer items, or more; in older drafts `prefixItems` means
 *   nothing to Ajv); objects `properties`, `required` (only names in `properties`: the grammar
 *   writes no other keys), `additionalProperties: false` or none (both mean no other keys to the
 *   grammar; the check decides what the schema says), `unevaluatedProperties: false`.
 * - `title` and `description` are kept beside any of them; other annotations are dropped.
 * Out of it, among others: a `pattern` ./pattern.ts cannot rewrite (unanchored ones, for a
 * start), `allOf`, `not`, `if`, a `prefixItems` that does not fix the length, lists of `items`,
 * `uniqueItems`, `contains`, `multipleOf`, `patternProperties`, `propertyNames`,
 * `min`/`maxProperties`, `dependentRequired`, remote references, `nullable`, schemas that are
 * `true` or `false`, nodes without a type, and any keyword not named above.
 *
 * Counts over a hundred items, or a thousand characters, are dropped too (the grammar repeats a
 * rule for each, and the check still holds the answer to them), and a schema whose copy is over
 * MAX_CONSTRAINED_CHARS, or nests over MAX_CONSTRAINED_DEPTH, is not sent: it would be a second
 * copy of the schema in every request (the tool's description has the first).
 *
 * Bounded ambiguity (round 8 review fix): the grammar's parser follows every alternative that
 * still fits the text so far, so alternatives inside alternatives multiply what it follows. A
 * schema is not sent when one `anyOf`, `oneOf` or `enum` lists the same alternative twice
 * (`title` and `description` aside), or when the alternatives along any path from the root
 * multiply to more than MAX_PARSES (`anyOf`/`oneOf` count their branches, `enum` its values, a
 * list of types its types, a `pattern` the branches of its groups; a `$ref` counts its
 * definition's again at each use). Parts in sequence, such as an object's properties, do not
 * multiply: the parser has one of them at a time. A recursive reference that would come round
 * with more alternatives than it left with is not sent (they would multiply without end), and
 * the path through references is at most MAX_GRAMMAR_DEPTH nodes, under the converter's own
 * limit of 128.
 *
 * Round 9 review fixes:
 * - The bound above is worked out once per definition over the graph of references (`analyse`),
 *   not by walking a definition again at each use, which took time doubling with each level of
 *   a schema whose definitions each refer twice to the next. It runs in the engine's thread
 *   when a session opens, so it also stops after MAX_VISITS nodes.
 * - The copy names its definitions `dawgSO` and letters (`dawgSOa`, `dawgSOb`, ...), its
 *   references rewritten to match. The converter names a reference's rule `ref` and the pointer
 *   with every run of characters other than letters, digits and `-` turned into `-`, and reuses a
 *   rule of that name already written without reading the target; so `a.b` and `a_b`, or a
 *   definition `a-b` and definition `a`'s property `b`, would share one grammar. Letters only
 *   also keep clear of the digits it appends to a name already taken. Ajv checks against the
 *   schema as given.
 * - Every definition must have a finite answer: a cycle of references that every answer must
 *   follow (a required property, an array with `minItems`, every branch) is not sent, since the
 *   grammar would make the model nest until its token limit.
 */
import type { JsonSchema } from "../contracts/model.ts";
import { isPlainObject } from "../toolcall/values.ts";
import type { Draft } from "./limits.ts";
import { grammarPattern } from "./pattern.ts";

/** The largest schema sent as the tool's parameters, as compact JSON. */
export const MAX_CONSTRAINED_CHARS = 16_000;
/** How deeply its nodes may nest. */
export const MAX_CONSTRAINED_DEPTH = 16;
/** Above these, a count is dropped from the copy. */
const MAX_LENGTH_COUNT = 1_000;
const MAX_ITEM_COUNT = 100;
/** The most alternatives or enum values in one node. */
const MAX_CHOICES = 64;
/** The most alternatives the grammar's parser may follow at once (see the file's notes). */
export const MAX_PARSES = 256;
/** The longest path through the copy, references followed (the converter refuses past 128). */
const MAX_GRAMMAR_DEPTH = 100;
/** Round 9 review fix: the most nodes `analyse` reads, as a backstop on its time. */
const MAX_VISITS = 10_000;
/** Round 9 review fix: what the copy's definitions are named (see the file's notes). */
const COPY_NAME_PREFIX = "dawgSO";

const KEPT_ANNOTATIONS = new Set(["title", "description"]);
const DROPPED_ANNOTATIONS = new Set([
  "$comment",
  "examples",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
]);
const TYPES = new Set(["string", "integer", "number", "boolean", "null", "array", "object"]);
/** Keywords allowed beside `type`, by type. */
const TYPED_KEYWORDS: Record<string, readonly string[]> = {
  string: ["minLength", "maxLength", "format", "pattern"],
  integer: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"],
  number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"],
  boolean: [],
  null: [],
  array: ["items", "minItems", "maxItems", "prefixItems"],
  object: ["properties", "required", "additionalProperties", "unevaluatedProperties"],
};
/** Plain names for definitions: nothing a JSON Pointer would escape or a URI would encode. */
const DEFINITION_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** A part of the schema outside the subset: the whole schema is sent as today. */
class Outside extends Error {}

function outside(): never {
  throw new Outside();
}

interface Walk {
  /** Where the root keeps its definitions, and them. */
  readonly defsKey: "$defs" | "definitions" | null;
  readonly defs: Readonly<Record<string, unknown>>;
  /** Definitions referred to, to copy, with their names in the copy (round 9 review fix). */
  readonly used: Map<string, string>;
  /** The draft the check reads the schema with (round 9: `prefixItems` is 2020-12's). */
  readonly draft: Draft;
  /** Round 9: the alternatives each copied `pattern` adds, by the copied string node. */
  readonly patternParses: WeakMap<object, number>;
}

/**
 * `StructuredOutput`'s parameters for an endpoint that holds a call's arguments to them: a copy
 * of the schema in the subset above, or null when it is not in it (or holds nothing worth it:
 * a root without properties).
 */
export function constrainedParameters(
  schema: Readonly<Record<string, unknown>>,
  draft: Draft = "draft-07",
): JsonSchema | null {
  try {
    return rootCopy(schema, draft);
  } catch (error) {
    if (error instanceof Outside) return null;
    throw error;
  }
}

function rootCopy(schema: Readonly<Record<string, unknown>>, draft: Draft): JsonSchema | null {
  const hasDefs = Object.hasOwn(schema, "$defs");
  const hasDefinitions = Object.hasOwn(schema, "definitions");
  if (hasDefs && hasDefinitions) outside();
  const defsKey = hasDefs ? "$defs" : hasDefinitions ? "definitions" : null;
  const defs = defsKey === null ? {} : schema[defsKey];
  if (!isPlainObject(defs)) outside();
  const { $schema: _draft, $defs: _defs, definitions: _definitions, ...root } = schema;
  if (root.type !== undefined && root.type !== "object") outside();
  if (!isPlainObject(root.properties) || Object.keys(root.properties).length === 0) return null;
  const walk: Walk = { defsKey, defs, used: new Map(), draft, patternParses: new WeakMap() };
  const body = node({ ...root, type: "object" }, 1, walk);
  const entries = Object.entries(body);
  if (walk.used.size > 0 && defsKey !== null) {
    // Round 9: definitions may refer to others, so copy until no new one is named.
    // Keyed by their names in the copy, in the order they were first named.
    const copied = new Map<string, Record<string, unknown>>();
    for (
      let pending = [...walk.used.keys()];
      pending.length > 0;
      pending = [...walk.used.keys()].filter((name) => !copied.has(walk.used.get(name) as string))
    ) {
      for (const name of pending) {
        copied.set(walk.used.get(name) as string, node(defs[name], 2, walk));
      }
    }
    entries.push([defsKey, Object.fromEntries(copied)]);
  }
  const copy = Object.fromEntries(entries);
  if (JSON.stringify(copy).length > MAX_CONSTRAINED_CHARS) return null;
  const copiedDefs = defsKey === null ? {} : (copy[defsKey] as Record<string, unknown>);
  analyse(copy, copiedDefs, walk.patternParses);
  return copy;
}

/** One use of a reference inside a definition (or the root), as `scan` finds it. */
interface Use {
  readonly target: string;
  /** The alternatives multiplied on the way from the definition's top to the reference. */
  readonly alternatives: number;
  /** Whether that way passes through an object's properties or an array's items. */
  readonly structural: boolean;
  /** The nodes on that way. */
  readonly depth: number;
}

/** A definition (or the root) read once, without following its references. */
interface Body {
  /** The most alternatives on a path that ends inside it, and how deep that is. */
  worst: number;
  depth: number;
  readonly uses: Use[];
}

/**
 * Round 9 review fix: the bounds of the file's notes, worked out once per definition. Each
 * definition is read once (`scan`); then, over the graph of references, split into its strongly
 * connected parts (the definitions that refer round to each other), each part's worst
 * alternatives and depth are worked out once, the parts a reference leads to first. Throws
 * Outside when a recursion comes round with more alternatives, or without passing through an
 * object or an array, when a definition has no finite answer, and when the bounds are passed.
 */
function analyse(
  copy: Record<string, unknown>,
  defs: Readonly<Record<string, unknown>>,
  patterns: WeakMap<object, number>,
): void {
  const visits = { count: 0 };
  const bodies = new Map<string, Body>();
  for (const [name, def] of Object.entries(defs)) bodies.set(name, scan(def, patterns, visits));
  const root = scan(copy, patterns, visits);

  const parts = stronglyConnected(bodies);
  const partOf = new Map<string, number>();
  parts.forEach((part, index) => {
    for (const name of part) partOf.set(name, index);
  });
  const worst = new Map<string, number>();
  const depth = new Map<string, number>();
  // A part comes after every part it refers to (Tarjan's order).
  parts.forEach((part, index) => {
    const inside = (use: Use) => partOf.get(use.target) === index;
    const recursive = part.length > 1 || part.some((name) => bodies.get(name)?.uses.some(inside));
    let partWorst = 1;
    let outward = 0;
    let span = 0;
    for (const name of part) {
      const body = bodies.get(name) as Body;
      partWorst = Math.max(partWorst, body.worst);
      span += Math.max(body.depth, ...body.uses.map((use) => use.depth + 1));
      let own = body.depth;
      for (const use of body.uses) {
        if (inside(use)) {
          // Round and round with more alternatives each time: they would multiply without end.
          if (use.alternatives !== 1) outside();
          continue;
        }
        partWorst = Math.max(partWorst, use.alternatives * (worst.get(use.target) as number));
        const further = use.depth + 1 + (depth.get(use.target) as number);
        outward = Math.max(outward, further);
        own = Math.max(own, further);
      }
      if (!recursive) depth.set(name, own);
    }
    if (partWorst > MAX_PARSES) outside();
    if (recursive) {
      leftRecursion(part, bodies, inside);
      // A bound on the longest path that never enters a definition twice: all of the part, then
      // out of it.
      for (const name of part) depth.set(name, span + outward);
    }
    for (const name of part) {
      worst.set(name, partWorst);
      if ((depth.get(name) as number) > MAX_GRAMMAR_DEPTH) outside();
    }
  });
  let rootWorst = root.worst;
  let rootDepth = root.depth;
  for (const use of root.uses) {
    rootWorst = Math.max(rootWorst, use.alternatives * (worst.get(use.target) as number));
    rootDepth = Math.max(rootDepth, use.depth + 1 + (depth.get(use.target) as number));
  }
  if (rootWorst > MAX_PARSES || rootDepth > MAX_GRAMMAR_DEPTH) outside();
  finiteAnswers(defs);
}

/**
 * Reads one node of the copy without following its references (see `analyse`), checking that
 * no list of alternatives has one twice and that no path passes the bounds on its own.
 */
function scan(value: unknown, patterns: WeakMap<object, number>, visits: { count: number }): Body {
  const body: Body = { worst: 1, depth: 0, uses: [] };
  const visit = (
    at: Record<string, unknown>,
    alternatives: number,
    depth: number,
    structural: boolean,
  ): void => {
    visits.count += 1;
    if (visits.count > MAX_VISITS) outside();
    if (alternatives > MAX_PARSES || depth > MAX_GRAMMAR_DEPTH) outside();
    if (typeof at.$ref === "string") {
      const target = at.$ref.slice(at.$ref.lastIndexOf("/") + 1);
      body.uses.push({ target, alternatives, structural, depth });
      return;
    }
    const choices = (at.anyOf ?? at.oneOf) as Record<string, unknown>[] | undefined;
    if (choices !== undefined) {
      distinct(choices.map(grammarKey));
      for (const choice of choices) {
        visit(choice, alternatives * choices.length, depth + 1, structural);
      }
      return;
    }
    let here = alternatives;
    const inner: unknown[] = [];
    if (Array.isArray(at.enum)) {
      distinct(at.enum.map((item) => JSON.stringify(item)));
      here *= at.enum.length;
    } else if (!Object.hasOwn(at, "const")) {
      here *= (Array.isArray(at.type) ? at.type.length : 1) * (patterns.get(at) ?? 1);
      if (at.items !== undefined) inner.push(at.items);
      if (Array.isArray(at.prefixItems)) inner.push(...at.prefixItems);
      if (isPlainObject(at.properties)) inner.push(...Object.values(at.properties));
    }
    if (here > MAX_PARSES) outside();
    body.worst = Math.max(body.worst, here);
    body.depth = Math.max(body.depth, depth);
    for (const child of inner) visit(child as Record<string, unknown>, here, depth + 1, true);
  };
  visit(value as Record<string, unknown>, 1, 0, false);
  return body;
}

/** The strongly connected parts of the references between definitions, in Tarjan's order. */
function stronglyConnected(bodies: ReadonlyMap<string, Body>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const parts: string[][] = [];
  const connect = (name: string): void => {
    index.set(name, index.size);
    low.set(name, index.get(name) as number);
    stack.push(name);
    onStack.add(name);
    for (const { target } of bodies.get(name)?.uses ?? []) {
      if (!index.has(target)) {
        connect(target);
        low.set(name, Math.min(low.get(name) as number, low.get(target) as number));
      } else if (onStack.has(target)) {
        low.set(name, Math.min(low.get(name) as number, index.get(target) as number));
      }
    }
    if (low.get(name) === index.get(name)) {
      const part: string[] = [];
      let member: string;
      do {
        member = stack.pop() as string;
        onStack.delete(member);
        part.push(member);
      } while (member !== name);
      parts.push(part);
    }
  };
  for (const name of bodies.keys()) if (!index.has(name)) connect(name);
  return parts;
}

/**
 * Throws Outside when references inside one part come round without passing through an object
 * or an array: the grammar would be left-recursive.
 */
function leftRecursion(
  part: readonly string[],
  bodies: ReadonlyMap<string, Body>,
  inside: (use: Use) => boolean,
): void {
  const state = new Map<string, "open" | "done">();
  const follow = (name: string): void => {
    state.set(name, "open");
    for (const use of bodies.get(name)?.uses ?? []) {
      if (use.structural || !inside(use)) continue;
      const seen = state.get(use.target);
      if (seen === "open") outside();
      if (seen === undefined) follow(use.target);
    }
    state.set(name, "done");
  };
  for (const name of part) if (!state.has(name)) follow(name);
}

/**
 * Throws Outside when a definition has no finite answer (see the file's notes): which do is
 * found by adding, until nothing changes, each definition with an answer that refers only to
 * definitions already found.
 */
function finiteAnswers(defs: Readonly<Record<string, unknown>>): void {
  const finite = new Set<string>();
  const ends = (value: unknown): boolean => {
    const at = value as Record<string, unknown>;
    if (typeof at.$ref === "string") return finite.has(at.$ref.slice(at.$ref.lastIndexOf("/") + 1));
    const choices = (at.anyOf ?? at.oneOf) as unknown[] | undefined;
    if (choices !== undefined) return choices.some(ends);
    if (at.type === undefined) return true;
    const types = Array.isArray(at.type) ? at.type : [at.type];
    return types.some((type) => {
      if (type === "object") {
        const properties = (at.properties ?? {}) as Record<string, unknown>;
        return ((at.required ?? []) as string[]).every((name) => ends(properties[name]));
      }
      if (type === "array") {
        if (Array.isArray(at.prefixItems)) return at.prefixItems.every(ends);
        return at.items === undefined || ((at.minItems ?? 0) as number) === 0 || ends(at.items);
      }
      return true;
    });
  };
  const names = Object.keys(defs);
  for (let grew = true; grew; ) {
    grew = false;
    for (const name of names) {
      if (!finite.has(name) && ends(defs[name])) {
        finite.add(name);
        grew = true;
      }
    }
  }
  if (finite.size !== names.length) outside();
}

/** Throws Outside when a list of alternatives has one twice. */
function distinct(keys: readonly string[]): void {
  if (new Set(keys).size !== keys.length) outside();
}

/** A node as the grammar sees it: keys in order, without `title` and `description`. */
function grammarKey(value: unknown): string {
  return JSON.stringify(withoutAnnotations(value));
}

function withoutAnnotations(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAnnotations);
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value)
    .filter((key) => !KEPT_ANNOTATIONS.has(key))
    .sort();
  return Object.fromEntries(keys.map((key) => [key, withoutAnnotations(value[key])]));
}

/** A copy of one node in the subset; throws Outside for anything else. */
function node(value: unknown, depth: number, walk: Walk): Record<string, unknown> {
  if (depth > MAX_CONSTRAINED_DEPTH || !isPlainObject(value)) outside();
  const out: [string, unknown][] = [];
  const rest: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (KEPT_ANNOTATIONS.has(key)) {
      if (typeof field !== "string") outside();
      out.push([key, field]);
    } else if (!DROPPED_ANNOTATIONS.has(key)) {
      rest[key] = field;
    }
  }
  const keys = Object.keys(rest);
  if (Object.hasOwn(rest, "$ref")) {
    if (keys.length !== 1) outside();
    out.unshift(["$ref", reference(rest.$ref, walk)]);
  } else if (Object.hasOwn(rest, "anyOf") || Object.hasOwn(rest, "oneOf")) {
    if (keys.length !== 1) outside();
    const key = keys[0] as "anyOf" | "oneOf";
    const choices = rest[key];
    if (!Array.isArray(choices) || choices.length === 0 || choices.length > MAX_CHOICES) {
      outside();
    }
    out.push([key, choices.map((choice) => node(choice, depth + 1, walk))]);
  } else if (Object.hasOwn(rest, "const") || Object.hasOwn(rest, "enum")) {
    // A type beside them is dropped: the converter reads the values alone, and the check
    // holds the answer to the type.
    if (keys.some((key) => key !== "const" && key !== "enum" && key !== "type")) outside();
    if (Object.hasOwn(rest, "const") && Object.hasOwn(rest, "enum")) outside();
    if (Object.hasOwn(rest, "const")) {
      if (!plainValue(rest.const)) outside();
      out.push(["const", rest.const]);
    } else {
      const values = rest.enum;
      if (!Array.isArray(values) || values.length === 0 || values.length > MAX_CHOICES) {
        outside();
      }
      if (!values.every(plainValue)) outside();
      out.push(["enum", [...values]]);
    }
  } else {
    const { entries, patternParses } = typed(rest, depth, walk);
    out.push(...entries);
    const copy = Object.fromEntries(out);
    if (patternParses > 1) walk.patternParses.set(copy, patternParses);
    return copy;
  }
  return Object.fromEntries(out);
}

/** A node with a type, and only its type's keywords; and the alternatives its pattern adds. */
function typed(
  rest: Record<string, unknown>,
  depth: number,
  walk: Walk,
): { entries: [string, unknown][]; patternParses: number } {
  const type = rest.type;
  const types = Array.isArray(type) ? type : [type];
  if (types.length === 0 || types.length > TYPES.size) outside();
  if (!types.every((t): t is string => typeof t === "string" && TYPES.has(t))) outside();
  if (new Set(types).size !== types.length) outside();
  const allowed = new Set(types.flatMap((t) => TYPED_KEYWORDS[t] ?? []));
  for (const key of Object.keys(rest)) {
    if (key !== "type" && !allowed.has(key)) outside();
  }
  const out: [string, unknown][] = [["type", Array.isArray(type) ? [...types] : type]];
  const has = (key: string) => Object.hasOwn(rest, key);
  // Strings.
  for (const key of ["minLength", "maxLength"]) {
    if (has(key) && count(rest[key]) <= MAX_LENGTH_COUNT) out.push([key, rest[key]]);
  }
  // Round 9: a pattern both read alike, rewritten for the converter (./pattern.ts).
  let patternParses = 1;
  if (has("pattern")) {
    const rewritten = typeof rest.pattern === "string" ? grammarPattern(rest.pattern) : null;
    if (rewritten === null) outside();
    out.push(["pattern", rewritten.pattern]);
    patternParses = rewritten.parses;
  }
  // Integers' bounds, when no number shares the node (the converter would read them for the
  // integer and the check for both, which is the same thing); numbers' are dropped.
  if (types.includes("integer") && !types.includes("number")) {
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
      if (!has(key)) continue;
      const bound = rest[key];
      // Only whole bounds (round 8 review fix): a converter that rounds `exclusiveMaximum: 1.5`
      // down would refuse 1, the one answer `minimum: 1` leaves.
      if (typeof bound !== "number" || !Number.isInteger(bound)) outside();
      if (Math.abs(bound) <= Number.MAX_SAFE_INTEGER) out.push([key, bound]);
    }
  } else if (types.includes("integer") || types.includes("number")) {
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]) {
      if (has(key) && (typeof rest[key] !== "number" || !Number.isFinite(rest[key]))) outside();
    }
  }
  // Arrays.
  if (has("prefixItems")) {
    out.push(["prefixItems", tuple(rest, depth, walk)]);
  } else {
    if (has("items")) out.push(["items", node(rest.items, depth + 1, walk)]);
    for (const key of ["minItems", "maxItems"]) {
      if (has(key) && count(rest[key]) <= MAX_ITEM_COUNT) out.push([key, rest[key]]);
    }
  }
  // Objects.
  if (has("properties")) {
    const properties = rest.properties;
    if (!isPlainObject(properties)) outside();
    const names = Object.keys(properties);
    // Assignment would turn this name into the prototype (../toolcall/values.ts, setOwn).
    if (names.includes("__proto__")) outside();
    const copied = names.map((name) => [name, node(properties[name], depth + 1, walk)] as const);
    out.push(["properties", Object.fromEntries(copied)]);
  }
  if (has("required")) {
    const required = rest.required;
    const declared = isPlainObject(rest.properties) ? rest.properties : {};
    if (!Array.isArray(required)) outside();
    if (!required.every((name) => typeof name === "string" && Object.hasOwn(declared, name))) {
      outside();
    }
    if (new Set(required).size !== required.length) outside();
    out.push(["required", [...required]]);
  }
  for (const key of ["additionalProperties", "unevaluatedProperties"]) {
    if (!has(key)) continue;
    if (rest[key] !== false) outside();
    if (key === "additionalProperties") out.push([key, false]);
  }
  return { entries: out, patternParses };
}

/**
 * Round 9: `prefixItems`, copied only when the schema fixes the array's length to its items (see
 * the file's notes): the converter writes exactly those items, in order, and reads no counts.
 */
function tuple(
  rest: Record<string, unknown>,
  depth: number,
  walk: Walk,
): Record<string, unknown>[] {
  const items = rest.prefixItems;
  if (walk.draft !== "2020-12" || !Array.isArray(items)) outside();
  if (items.length === 0 || items.length > MAX_CHOICES) outside();
  const length = items.length;
  if (rest.minItems !== length) outside();
  const closed = Object.hasOwn(rest, "items") ? rest.items === false : rest.maxItems === length;
  if (!closed) outside();
  if (Object.hasOwn(rest, "maxItems") && rest.maxItems !== length) outside();
  return items.map((item) => node(item, depth + 1, walk));
}

function reference(ref: unknown, walk: Walk): string {
  if (walk.defsKey === null || typeof ref !== "string") outside();
  const prefix = `#/${walk.defsKey}/`;
  if (!ref.startsWith(prefix)) outside();
  const name = ref.slice(prefix.length);
  if (!DEFINITION_NAME.test(name) || !Object.hasOwn(walk.defs, name)) outside();
  if (!isPlainObject(walk.defs[name])) outside();
  let renamed = walk.used.get(name);
  if (renamed === undefined) {
    renamed = copyName(walk.used.size);
    walk.used.set(name, renamed);
  }
  return `${prefix}${renamed}`;
}

/** The copy's name for its `n`th definition: the prefix and letters, a to z, then aa, ab... */
function copyName(n: number): string {
  let letters = "";
  for (let rest = n; rest >= 0; rest = Math.floor(rest / 26) - 1) {
    letters = String.fromCharCode(97 + (rest % 26)) + letters;
  }
  return `${COPY_NAME_PREFIX}${letters}`;
}

/** A count keyword's value: a whole number, at least 0. */
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) outside();
  return value;
}

function plainValue(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}
