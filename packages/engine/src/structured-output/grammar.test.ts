/**
 * Round 8: which output schemas go to the bundled runtime as `StructuredOutput`'s parameters.
 */
import { describe, expect, it } from "vitest";
import { constrainedParameters, MAX_CONSTRAINED_CHARS, MAX_PARSES } from "./grammar.ts";

const PET = {
  type: "object",
  properties: {
    name: { type: "string", title: "Name", minLength: 1, maxLength: 40 },
    legs: { type: "integer", minimum: 0, maximum: 8 },
    weight: { type: "number", exclusiveMinimum: 0 },
    kind: { enum: ["dog", "cat", null] },
    tags: { type: "array", items: { type: "string" }, maxItems: 5 },
    owner: {
      anyOf: [{ $ref: "#/$defs/person" }, { type: "null" }],
      default: null,
      description: "Who owns it",
    },
  },
  required: ["name", "legs"],
  additionalProperties: false,
  $defs: {
    person: {
      type: "object",
      properties: { name: { type: "string" }, born: { type: "string", format: "date" } },
      required: ["name"],
    },
    unused: { type: "string", pattern: "^x" },
  },
};

describe("the schema as the tool's parameters", () => {
  it("copies a schema in the subset, dropping what the grammar should not hold", () => {
    expect(constrainedParameters(PET)).toEqual({
      type: "object",
      properties: {
        name: { type: "string", title: "Name", minLength: 1, maxLength: 40 },
        legs: { type: "integer", minimum: 0, maximum: 8 },
        // A number's bounds: the converter has none.
        weight: { type: "number" },
        kind: { enum: ["dog", "cat", null] },
        tags: { type: "array", items: { type: "string" }, maxItems: 5 },
        // `default` is dropped; the description stays.
        owner: {
          anyOf: [{ $ref: "#/$defs/person" }, { type: "null" }],
          description: "Who owns it",
        },
      },
      required: ["name", "legs"],
      additionalProperties: false,
      // Only what is referred to, `format` dropped.
      $defs: {
        person: {
          type: "object",
          properties: { name: { type: "string" }, born: { type: "string" } },
          required: ["name"],
        },
      },
    });
  });

  it("takes what zod and Pydantic write", () => {
    // z.toJSONSchema(z.object({ name: z.string(), legs: z.number().int() }), { target: "draft-07" })
    const zod = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        name: { type: "string" },
        legs: { type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 },
      },
      required: ["name", "legs"],
      additionalProperties: false,
    };
    expect(constrainedParameters(zod)).toEqual({
      type: "object",
      properties: zod.properties,
      required: ["name", "legs"],
      additionalProperties: false,
    });
    // An Optional[int] field, as Pydantic writes it.
    const pydantic = {
      title: "Pet",
      type: "object",
      properties: {
        name: { title: "Name", type: "string" },
        age: { anyOf: [{ type: "integer" }, { type: "null" }], default: null, title: "Age" },
      },
      required: ["name"],
    };
    expect(constrainedParameters(pydantic)).toMatchObject({
      properties: { age: { anyOf: [{ type: "integer" }, { type: "null" }], title: "Age" } },
    });
  });

  it("sends nothing for a schema with any part outside the subset", () => {
    const outside: unknown[] = [
      { type: "string", pattern: "^[a-z]+$" },
      { type: "object", properties: { a: { type: "string" } }, minProperties: 1 },
      { type: "array", items: [{ type: "string" }] },
      { type: "array", prefixItems: [{ type: "string" }] },
      { type: "array", items: { type: "string" }, uniqueItems: true },
      { allOf: [{ type: "string" }] },
      { not: { type: "string" } },
      { type: "string", nullable: true },
      { type: "object", properties: {}, additionalProperties: true },
      { type: "object", properties: {}, additionalProperties: { type: "string" } },
      { type: "object", patternProperties: { "^x": { type: "string" } } },
      { type: "number", multipleOf: 2 },
      { $ref: "https://example.com/schema.json" },
      { $ref: "#/properties/b" },
      { $ref: "#/$defs/missing" },
      { $ref: "#/$defs/loop" },
      { $ref: "#/$defs/plain", description: "a sibling that constrains", type: "string" },
      { const: { a: 1 } },
      { enum: [] },
      { type: "strng" },
      {},
      true,
      { type: "integer", minimum: "1" },
      { type: "string", maxLength: -1 },
      { anyOf: [{ type: "string" }], oneOf: [{ type: "string" }] },
      // An own property named __proto__, as JSON.parse makes it.
      { type: "object", properties: JSON.parse('{"__proto__": {"type": "string"}}') },
    ];
    for (const field of outside) {
      const schema = {
        type: "object",
        properties: { field },
        $defs: { loop: { $ref: "#/$defs/loop" }, plain: { type: "string" } },
      };
      expect([field, constrainedParameters(schema)]).toEqual([field, null]);
    }
  });

  it("checks the root as strictly", () => {
    const fine = { type: "object", properties: { a: { type: "string" } } };
    expect(constrainedParameters(fine)).toEqual(fine);
    // Nothing worth holding the model to.
    expect(constrainedParameters({ type: "object" })).toBeNull();
    expect(constrainedParameters({ type: "object", properties: {} })).toBeNull();
    // A required name the grammar could never write.
    expect(constrainedParameters({ ...fine, required: ["b"] })).toBeNull();
    expect(constrainedParameters({ ...fine, type: ["object", "null"] })).toBeNull();
    expect(constrainedParameters({ ...fine, $id: "https://example.com/s" })).toBeNull();
    expect(constrainedParameters({ ...fine, anyOf: [{ required: ["a"] }] })).toBeNull();
    expect(constrainedParameters({ ...fine, $defs: {}, definitions: {} })).toBeNull();
    // `unevaluatedProperties: false` means no other keys here, as the grammar has it anyway.
    expect(constrainedParameters({ ...fine, unevaluatedProperties: false })).toEqual(fine);
    expect(
      constrainedParameters({ $schema: "https://json-schema.org/draft/2020-12/schema", ...fine }),
    ).toEqual(fine);
  });

  it("drops counts too large to repeat, and integer bounds past what is exact", () => {
    expect(
      constrainedParameters({
        type: "object",
        properties: {
          text: { type: "string", maxLength: 50_000 },
          list: { type: "array", items: { type: "integer", maximum: 1e300 }, minItems: 500 },
        },
      }),
    ).toEqual({
      type: "object",
      properties: {
        text: { type: "string" },
        list: { type: "array", items: { type: "integer" } },
      },
    });
  });

  it("sends nothing for a schema too large or too deep", () => {
    const wide = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 600 }, (_, i) => [`field_${i}`, { type: "string", minLength: 1 }]),
      ),
    };
    expect(JSON.stringify(wide).length).toBeGreaterThan(MAX_CONSTRAINED_CHARS);
    expect(constrainedParameters(wide)).toBeNull();
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 20; i += 1) deep = { type: "object", properties: { a: deep } };
    expect(constrainedParameters(deep)).toBeNull();
  });

  // Round 8 review fixes.
  it("sends nothing when an integer's bound is not a whole number", () => {
    const of = (n: Record<string, unknown>) =>
      constrainedParameters({ type: "object", properties: { n }, required: ["n"] });
    expect(of({ type: "integer", minimum: 1, exclusiveMaximum: 1.5 })).toBeNull();
    expect(of({ type: ["integer", "null"], maximum: 2.5 })).toBeNull();
    expect(of({ type: "integer", minimum: 1, exclusiveMaximum: 2 })).toEqual({
      type: "object",
      properties: { n: { type: "integer", minimum: 1, exclusiveMaximum: 2 } },
      required: ["n"],
    });
    // Beside a number, bounds are not sent at all, so any number will do.
    expect(of({ type: ["integer", "number"], minimum: 0.5 })).toEqual({
      type: "object",
      properties: { n: { type: ["integer", "number"] } },
      required: ["n"],
    });
  });

  it("sends nothing for a schema that lists one alternative twice", () => {
    const of = (p: Record<string, unknown>, $defs?: Record<string, unknown>) =>
      constrainedParameters({ type: "object", properties: { p }, ...($defs ? { $defs } : {}) });
    // Annotations aside, these two are the same to the grammar.
    expect(
      of({
        anyOf: [
          { type: "string", title: "A" },
          { type: "string", description: "B" },
        ],
      }),
    ).toBeNull();
    expect(of({ oneOf: [{ type: "null" }, { type: "null", examples: [null] }] })).toBeNull();
    expect(of({ enum: ["a", "b", "a"] })).toBeNull();
    const A = { type: "string" };
    expect(of({ anyOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/A" }] }, { A })).toBeNull();
    // Keys in another order are the same alternative too.
    expect(
      of({
        anyOf: [
          { type: "string", minLength: 1, maxLength: 2 },
          { maxLength: 2, type: "string", minLength: 1 },
        ],
      }),
    ).toBeNull();
    expect(of({ anyOf: [{ type: "string" }, { type: "string", minLength: 1 }] })).not.toBeNull();
  });

  it("sends nothing when alternatives along one path multiply past MAX_PARSES", () => {
    expect(MAX_PARSES).toBe(256);
    // The review's case: 64 references to 48 branches of 8 strings each fits the size limit,
    // and would have the parser follow 24,576 readings of one string.
    const strings = { anyOf: Array.from({ length: 8 }, (_, i) => ({ const: `s${i}` })) };
    const A = {
      anyOf: Array.from({ length: 48 }, (_, i) => ({ ...strings, description: `${i}` })),
    };
    const review = {
      type: "object",
      $defs: { A },
      properties: { p: { anyOf: Array.from({ length: 64 }, () => ({ $ref: "#/$defs/A" })) } },
      required: ["p"],
    };
    expect(constrainedParameters(review)).toBeNull();
    // Distinct branches count too: 32 x 8 is the limit, one more branch is past it.
    const distinct = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        type: "object",
        properties: { k: { const: i }, v: strings },
      }));
    expect(
      constrainedParameters({ type: "object", properties: { p: { anyOf: distinct(32) } } }),
    ).not.toBeNull();
    expect(
      constrainedParameters({
        type: "object",
        properties: { p: { anyOf: [...distinct(32), { type: "null" }] } },
      }),
    ).toBeNull();
    // 16 branches of an enum of 16 is the limit exactly; 17 values is past it.
    const values = (n: number) => Array.from({ length: n }, (_, i) => `v${i}`);
    const branches = (n: number) =>
      Array.from({ length: 16 }, (_, i) => ({
        type: "object",
        properties: { k: { const: i }, v: { enum: values(n) } },
      }));
    const atLimit = { type: "object", properties: { p: { anyOf: branches(16) } } };
    expect(constrainedParameters(atLimit)).not.toBeNull();
    expect(
      constrainedParameters({ type: "object", properties: { p: { anyOf: branches(17) } } }),
    ).toBeNull();
    // Properties are read one after another, so they do not multiply.
    const many = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`p${i}`, { enum: values(64) }]),
    );
    expect(constrainedParameters({ type: "object", properties: many })).not.toBeNull();
    // A list of types counts as alternatives, and a definition counts at each use.
    const nested = (size: number) => ({
      type: "object",
      $defs: { E: { enum: values(size) } },
      properties: {
        p: {
          type: ["array", "null"],
          items: {
            type: ["array", "null"],
            items: { anyOf: [{ type: "null" }, { $ref: "#/$defs/E" }] },
          },
        },
      },
    });
    expect(constrainedParameters(nested(32))).not.toBeNull(); // 2 x 2 x 2 x 32
    expect(constrainedParameters(nested(33))).toBeNull();
  });
});
