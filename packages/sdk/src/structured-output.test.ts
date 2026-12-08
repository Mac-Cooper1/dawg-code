/** `outputFormat` (round 7 follow-up): each prompt's answer as JSON that follows a schema. */
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { collect, type Harness, startHarness } from "./__fixtures__/harness.ts";
import { query } from "./index.ts";
import type { Options, OutputFormat, SDKSystemMessage } from "./types.ts";

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const FORMAT: OutputFormat = {
  type: "json_schema",
  schema: {
    type: "object",
    properties: { name: { type: "string" }, legs: { type: "integer" } },
    required: ["name", "legs"],
  },
};

describe("outputFormat", () => {
  it("gives the answer in structured_output, and lists the StructuredOutput tool", async () => {
    h = await startHarness({
      script: [
        toolCall("StructuredOutput", { name: "Rex" }),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }, { text: "Here." }),
      ],
    });
    const { messages, error, result } = await collect(
      query({ prompt: "Describe a dog", options: h.options({ outputFormat: FORMAT }) }),
    );
    expect(error).toBeNull();
    expect((messages[0] as SDKSystemMessage).tools).toContain("StructuredOutput");
    expect(result).toMatchObject({
      subtype: "success",
      result: "Here.",
      structured_output: { name: "Rex", legs: 4 },
      is_error: false,
      num_turns: 2,
    });
    // The rejected answer came back to the model as an error result.
    const rejected = messages.find(
      (m) =>
        m.type === "user" &&
        Array.isArray(m.message.content) &&
        m.message.content.some((b) => b.type === "tool_result" && b.is_error === true),
    );
    expect(JSON.stringify(rejected)).toContain("must have required property 'legs'");
  });

  it("ends with error_max_structured_output_retries when no answer matches", async () => {
    h = await startHarness({ script: [text("Rex."), toolCall("StructuredOutput", { name: 1 })] });
    const env = { ...h.env, MAX_STRUCTURED_OUTPUT_RETRIES: "2" };
    const { error, result } = await collect(
      query({ prompt: "Describe a dog", options: h.options({ outputFormat: FORMAT, env }) }),
    );
    expect(result).toMatchObject({
      subtype: "error_max_structured_output_retries",
      is_error: true,
      errors: [
        expect.stringMatching(
          /^The model gave no answer that matches the output schema in 2 attempts \(MAX_STRUCTURED_OUTPUT_RETRIES\)\. \(Last attempt: the answer: must have required property 'legs'; \/name: must be string\)$/,
        ),
      ],
    });
    expect(result).not.toHaveProperty("structured_output");
    // A one-prompt query throws after an error result, as for any other.
    expect(error).toBeInstanceOf(Error);
  });

  it("refuses a schema it cannot use before the prompt is sent", async () => {
    h = await startHarness({ script: [text("never sent")] });
    const format: OutputFormat = {
      type: "json_schema",
      schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" },
    };
    const { messages, error } = await collect(
      query({ prompt: "Hi", options: h.options({ outputFormat: format }) }),
    );
    expect(messages.filter((m) => m.type === "result")).toEqual([]);
    expect(String(error)).toContain(
      'The output schema (outputFormat) cannot be used: $schema names "https://json-schema.org/draft/2020-12/schema"',
    );
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  it("checks the option's shape at once", () => {
    for (const outputFormat of [
      { type: "json" },
      { type: "json_schema" },
      { type: "json_schema", schema: [] },
    ]) {
      expect(() =>
        query({ prompt: "Hi", options: { outputFormat } as unknown as Options }),
      ).toThrow(/outputFormat is \{ type: "json_schema", schema: <a JSON Schema object> \}/);
    }
  });
});
