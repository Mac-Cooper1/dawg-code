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
 *   to a definition with no `$ref` of its own: the converter follows references, but nested ones
 *   were broken in earlier builds (llama.cpp #8073), so none are relied on;
 * - `anyOf` or `oneOf`, a non-empty list of subset nodes (the converter reads both as "any of",
 *   which only lets through more, never less);
 * - `const`, or `enum`, of plain values (string, number, boolean, null);
 * - `type`, a name or a list of names, with only these keywords for it: strings `minLength`,
 *   `maxLength` (`format` is dropped: the grammar knows a few, the check none); integers
 *   `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, each a whole number; numbers
 *   (bounds dropped: the converter has none for them); arrays one `items` schema, `minItems`,
 *   `maxItems`; objects `properties`, `required` (only names in `properties`: the grammar
 *   writes no other keys), `additionalProperties: false` or none (both mean no other keys to the
 *   grammar; the check decides what the schema says), `unevaluatedProperties: false`.
 * - `title` and `description` are kept beside any of them; other annotations are dropped.
 * Out of it, among others: `pattern` (unanchored patterns convert differently), `allOf`, `not`,
 * `if`, `prefixItems` and lists of `items`, `uniqueItems`, `contains`, `multipleOf`,
 * `patternProperties`, `propertyNames`, `min`/`maxProperties`, `dependentRequired`, remote or
 * recursive references, `nullable`, schemas that are `true` or `false`, nodes without a type, and
 * any keyword not named above.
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
 * list of types its types; a `$ref` counts its definition's again at each use). Parts in sequence,
 * such as an object's properties, do not multiply: the parser has one of them at a time.
 */
import type { JsonSchema } from "../contracts/model.ts";
import { isPlainObject } from "../toolcall/values.ts";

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
  string: ["minLength", "maxLength", "format"],
  integer: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"],
  number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"],
  boolean: [],
  null: [],
  array: ["items", "minItems", "maxItems"],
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
  /** Definitions referred to, to copy. */
  readonly used: Set<string>;
  /** Inside a definition, where references are not followed. */
  readonly inDefinition: boolean;
}

/**
 * `StructuredOutput`'s parameters for an endpoint that holds a call's arguments to them: a copy
 * of the schema in the subset above, or null when it is not in it (or holds nothing worth it:
 * a root without properties).
 */
export function constrainedParameters(
  schema: Readonly<Record<string, unknown>>,
): JsonSchema | null {
  try {
    return rootCopy(schema);
  } catch (error) {
    if (error instanceof Outside) return null;
    throw error;
  }
}

function rootCopy(schema: Readonly<Record<string, unknown>>): JsonSchema | null {
  const hasDefs = Object.hasOwn(schema, "$defs");
  const hasDefinitions = Object.hasOwn(schema, "definitions");
  if (hasDefs && hasDefinitions) outside();
  const defsKey = hasDefs ? "$defs" : hasDefinitions ? "definitions" : null;
  const defs = defsKey === null ? {} : schema[defsKey];
  if (!isPlainObject(defs)) outside();
  const { $schema: _draft, $defs: _defs, definitions: _definitions, ...root } = schema;
  if (root.type !== undefined && root.type !== "object") outside();
  if (!isPlainObject(root.properties) || Object.keys(root.properties).length === 0) return null;
  const walk: Walk = { defsKey, defs, used: new Set(), inDefinition: false };
  const body = node({ ...root, type: "object" }, 1, walk);
  const entries = Object.entries(body);
  if (walk.used.size > 0 && defsKey !== null) {
    const inside: Walk = { ...walk, inDefinition: true };
    const copied = [...walk.used].map((name) => [name, node(defs[name], 2, inside)] as const);
    entries.push([defsKey, Object.fromEntries(copied)]);
  }
  const copy = Object.fromEntries(entries);
  if (JSON.stringify(copy).length > MAX_CONSTRAINED_CHARS) return null;
  const copiedDefs = defsKey === null ? {} : (copy[defsKey] as Record<string, unknown>);
  if (parses(copy, copiedDefs) > MAX_PARSES) return null;
  return copy;
}

/**
 * The most alternatives along any path from `value` (a node of the copy, so in the subset): the
 * product of each `anyOf`, `oneOf`, `enum` and list of types met, a `$ref` counting its
 * definition's. Throws Outside for a node that lists one alternative twice.
 */
function parses(value: unknown, defs: Readonly<Record<string, unknown>>): number {
  const at = value as Record<string, unknown>;
  if (typeof at.$ref === "string") {
    return parses(defs[at.$ref.slice(at.$ref.lastIndexOf("/") + 1)], defs);
  }
  const choices = (at.anyOf ?? at.oneOf) as unknown[] | undefined;
  if (choices !== undefined) {
    distinct(choices.map(grammarKey));
    return choices.length * Math.max(...choices.map((choice) => parses(choice, defs)));
  }
  if (Array.isArray(at.enum)) {
    distinct(at.enum.map((item) => JSON.stringify(item)));
    return at.enum.length;
  }
  const types = Array.isArray(at.type) ? at.type.length : 1;
  let inner = 1;
  if (at.items !== undefined) inner = parses(at.items, defs);
  if (isPlainObject(at.properties)) {
    for (const property of Object.values(at.properties)) {
      inner = Math.max(inner, parses(property, defs));
    }
  }
  return types * inner;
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
    out.push(...typed(rest, depth, walk));
  }
  return Object.fromEntries(out);
}

/** A node with a type, and only its type's keywords. */
function typed(rest: Record<string, unknown>, depth: number, walk: Walk): [string, unknown][] {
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
  if (has("items")) out.push(["items", node(rest.items, depth + 1, walk)]);
  for (const key of ["minItems", "maxItems"]) {
    if (has(key) && count(rest[key]) <= MAX_ITEM_COUNT) out.push([key, rest[key]]);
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
  return out;
}

function reference(ref: unknown, walk: Walk): string {
  if (walk.inDefinition || walk.defsKey === null || typeof ref !== "string") outside();
  const prefix = `#/${walk.defsKey}/`;
  if (!ref.startsWith(prefix)) outside();
  const name = ref.slice(prefix.length);
  if (!DEFINITION_NAME.test(name) || !Object.hasOwn(walk.defs, name)) outside();
  if (!isPlainObject(walk.defs[name])) outside();
  walk.used.add(name);
  return ref;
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
