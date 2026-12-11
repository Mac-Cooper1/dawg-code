/**
 * Round 8: which output schemas go to the bundled runtime as `StructuredOutput`'s parameters.
 */
import { Ajv2020 } from "ajv/dist/2020.js";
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
          anyOf: [{ $ref: "#/$defs/dawgSOa" }, { type: "null" }],
          description: "Who owns it",
        },
      },
      required: ["name", "legs"],
      additionalProperties: false,
      // Only what is referred to, `format` dropped, named for the converter (round 9 review fix).
      $defs: {
        dawgSOa: {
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
      // Round 9: a pattern the converter does not read as Ajv does, and a tuple of open length.
      { type: "string", pattern: "[a-z]+" },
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

describe("the wider subset (round 9)", () => {
  const root = (field: unknown, extra: Record<string, unknown> = {}) => ({
    type: "object",
    properties: { field },
    ...extra,
  });

  it("sends a pattern rewritten for the converter (./pattern.test.ts shows both read it alike)", () => {
    const copy = constrainedParameters(
      root({ type: "string", pattern: "^[A-Z]{3}-\\d+$", minLength: 5 }),
    ) as { properties: { field: Record<string, unknown> } };
    expect(copy.properties.field).toEqual({
      type: "string",
      minLength: 5,
      pattern: "^[\\u0041-\\u005a]{3}[\\u002d][\\u0030-\\u0039]+$",
    });
    // What the converter would read differently from Ajv stays out.
    for (const pattern of ["^a|b$", "[A-Z]+", "^(a+)+$", "^\\bx$"]) {
      expect(constrainedParameters(root({ type: "string", pattern }))).toBeNull();
    }
  });

  it("counts a pattern's branches among the alternatives", () => {
    const branches = (patternBranches: number) =>
      root({
        anyOf: [
          ...Array.from({ length: 63 }, (_, i) => ({ const: i })),
          {
            type: "string",
            pattern: `^(${Array.from({ length: patternBranches }, (_, i) => `x${i}`).join("|")})$`,
          },
        ],
      });
    expect(constrainedParameters(branches(4))).not.toBeNull(); // 64 x 4
    expect(constrainedParameters(branches(5))).toBeNull();
  });

  it("sends prefixItems in 2020-12 when the schema fixes the length", () => {
    const pair = { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }] };
    for (const closed of [
      { ...pair, minItems: 2, items: false },
      { ...pair, minItems: 2, maxItems: 2 },
    ]) {
      expect(constrainedParameters(root(closed), "2020-12")).toEqual(root(pair));
      // Ajv takes exactly the pairs the converter's tuple writes.
      const validate = new Ajv2020({ strict: false }).compile(closed);
      expect([["a", 1], ["a"], ["a", 1, 2], [1, "a"]].map((value) => validate(value))).toEqual([
        true,
        false,
        false,
        false,
      ]);
    }
    for (const open of [
      pair,
      { ...pair, minItems: 2 },
      { ...pair, maxItems: 2 },
      { ...pair, minItems: 1, items: false },
      { ...pair, minItems: 2, items: false, maxItems: 3 },
      { ...pair, minItems: 2, items: { type: "string" } },
      { type: "array", prefixItems: [], minItems: 0, items: false },
    ]) {
      expect([open, constrainedParameters(root(open), "2020-12")]).toEqual([open, null]);
    }
    // In older drafts Ajv does not read prefixItems at all.
    const closed = { ...pair, minItems: 2, items: false };
    expect(constrainedParameters(root(closed), "2019-09")).toBeNull();
    expect(constrainedParameters(root(closed))).toBeNull();
  });

  it("follows references inside definitions, recursive ones included", () => {
    const chain = root(
      { $ref: "#/$defs/a" },
      {
        $defs: {
          a: { type: "object", properties: { b: { $ref: "#/$defs/b" } } },
          b: { type: "array", items: { $ref: "#/$defs/c" } },
          c: { type: "string" },
          unused: { type: "string" },
        },
      },
    );
    expect((constrainedParameters(chain) as { $defs: object }).$defs).toEqual({
      dawgSOa: { type: "object", properties: { b: { $ref: "#/$defs/dawgSOb" } } },
      dawgSOb: { type: "array", items: { $ref: "#/$defs/dawgSOc" } },
      dawgSOc: { type: "string" },
    });
    const tree = root(
      { $ref: "#/$defs/node" },
      {
        $defs: {
          node: {
            type: "object",
            properties: {
              label: { type: "string" },
              children: { type: "array", items: { $ref: "#/$defs/node" } },
            },
            required: ["label"],
          },
        },
      },
    );
    expect(constrainedParameters(tree)).not.toBeNull();
  });

  it("refuses recursion the grammar cannot take", () => {
    // Round and round without an object or array between: left-recursive.
    const leftRecursive = root(
      { $ref: "#/$defs/a" },
      {
        $defs: {
          a: { anyOf: [{ $ref: "#/$defs/b" }, { type: "string" }] },
          b: { $ref: "#/$defs/a" },
        },
      },
    );
    expect(constrainedParameters(leftRecursive)).toBeNull();
    // Each time round with more alternatives than before.
    const growing = root(
      { $ref: "#/$defs/value" },
      {
        $defs: {
          value: {
            anyOf: [{ type: "string" }, { type: "array", items: { $ref: "#/$defs/value" } }],
          },
        },
      },
    );
    expect(constrainedParameters(growing)).toBeNull();
    // A path through references longer than the converter allows.
    const defs = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `d${i}`,
        i === 119 ? { type: "string" } : { $ref: `#/$defs/d${i + 1}` },
      ]),
    );
    expect(constrainedParameters(root({ $ref: "#/$defs/d0" }, { $defs: defs }))).toBeNull();
  });
});

describe("round 9 review fixes", () => {
  /** The review's schema: each definition an object whose properties all refer to the next. */
  const ladder = (levels: number, fan: number) => {
    const $defs: Record<string, unknown> = {};
    for (let i = 0; i < levels; i++) {
      const next = i + 1 < levels ? { $ref: `#/$defs/d${i + 1}` } : { type: "string" };
      $defs[`d${i}`] = {
        type: "object",
        properties: Object.fromEntries(Array.from({ length: fan }, (_, f) => [`p${f}`, next])),
      };
    }
    return { type: "object", properties: { a: { $ref: "#/$defs/d0" } }, $defs };
  };

  it("works out a definition once, however often it is referred to", () => {
    // Before the fix, 24 levels took 23.5 s in the engine's thread (time doubling per level).
    for (const [levels, fan] of [
      [24, 2],
      [40, 2],
      [10, 6],
    ] as const) {
      const started = performance.now();
      const copy = constrainedParameters(ladder(levels, fan), "2020-12");
      expect(performance.now() - started).toBeLessThan(250);
      expect(copy).not.toBeNull();
    }
  });

  /** The rule names llama.cpp's converter gives references (`ref` and the formatted fragment). */
  const ruleName = (name: string) => name.replace(/[^A-Za-z0-9-]+/g, "-");

  it("names the copy's definitions so no two references share a rule in the converter", () => {
    const schemas = [
      {
        type: "object",
        properties: { x: { $ref: "#/$defs/a.b" }, y: { $ref: "#/$defs/a_b" } },
        $defs: { "a.b": { enum: ["red", "blue"] }, a_b: { type: "integer", minimum: 0 } },
      },
      {
        type: "object",
        properties: { x: { $ref: "#/$defs/a" }, y: { $ref: "#/$defs/a-b" } },
        $defs: {
          a: { type: "object", properties: { b: { enum: ["only"] } }, required: ["b"] },
          "a-b": { type: "integer", minimum: 0, maximum: 9 },
        },
      },
    ];
    for (const schema of schemas) {
      const copy = constrainedParameters(schema) as {
        properties: Record<string, { $ref: string }>;
        $defs: Record<string, { properties?: Record<string, unknown> }>;
      };
      const refRules = Object.values(copy.properties).map((p) => `ref${ruleName(p.$ref.slice(1))}`);
      // One rule per definition...
      expect(new Set(refRules).size).toBe(2);
      // ...and none named like a rule the converter writes for a definition's property.
      const propertyRules = Object.entries(copy.$defs).flatMap(([name, def]) =>
        Object.keys(def.properties ?? {}).map((p) => `ref-defs-${name}-${ruleName(p)}`),
      );
      expect(refRules.filter((rule) => propertyRules.includes(rule))).toEqual([]);
      expect(Object.keys(copy.$defs)).toEqual(["dawgSOa", "dawgSOb"]);
    }
    // Letters only, so never a name the converter makes by adding digits to one taken.
    const many = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`p${i}`, { $ref: `#/definitions/d${i}` }]),
      ),
      definitions: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`d${i}`, { const: i }]),
      ),
    };
    const names = Object.keys((constrainedParameters(many) as { definitions: object }).definitions);
    expect(names.slice(24, 28)).toEqual(["dawgSOy", "dawgSOz", "dawgSOaa", "dawgSOab"]);
    expect(names.every((name) => /^dawgSO[a-z]+$/.test(name))).toBe(true);
  });

  it("sends no recursion that every answer must follow without end", () => {
    const node = (next: unknown, required: string[]) => ({
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
      $defs: { Node: { type: "object", properties: { next }, required } },
    });
    const self = { $ref: "#/$defs/Node" };
    // No finite answer: a required property, an array that needs one, or both ways round.
    expect(constrainedParameters(node(self, ["next"]))).toBeNull();
    expect(
      constrainedParameters(node({ type: "array", items: self, minItems: 1 }, ["next"])),
    ).toBeNull();
    expect(
      constrainedParameters(
        node({ anyOf: [self, { type: "array", items: self, minItems: 1 }] }, ["next"]),
      ),
    ).toBeNull();
    // A way out: the property optional, or an array that may be empty.
    expect(constrainedParameters(node(self, []))).not.toBeNull();
    expect(constrainedParameters(node({ type: "array", items: self }, ["next"]))).not.toBeNull();
    expect(
      constrainedParameters(node({ type: "array", items: self, minItems: 0 }, ["next"])),
    ).not.toBeNull();
  });
});
