/** `dawg -p --json-schema` (round 7 follow-up): structured output on the command line. */
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, jsonLines, startHarness } from "./__fixtures__/harness.ts";
import { parseArgs } from "./args.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const endpointArgs = () => ["--endpoint", (h as Harness).mock.baseUrl];

const SCHEMA = JSON.stringify({
  type: "object",
  properties: { name: { type: "string" }, legs: { type: "integer" } },
  required: ["name", "legs"],
});

function usageError(argv: string[]): string {
  const parsed = parseArgs(argv);
  if (parsed.kind !== "error") throw new Error(`expected an error, got ${parsed.kind}`);
  return parsed.message;
}

describe("--json-schema", () => {
  it("is for -p only, and must be a JSON object", () => {
    const parsed = parseArgs(["-p", "hi", "--json-schema", SCHEMA]);
    expect(parsed.kind === "options" ? parsed.options.jsonSchema : null).toEqual(
      JSON.parse(SCHEMA),
    );
    expect(usageError(["--json-schema", SCHEMA])).toBe("--json-schema only applies with -p.");
    expect(usageError(["serve", "--json-schema", SCHEMA])).toContain(
      "dawg serve does not take --json-schema",
    );
    expect(usageError(["acp", "--json-schema", SCHEMA])).toContain(
      "dawg acp does not take --json-schema",
    );
    expect(usageError(["-p", "hi", "--json-schema", "{type: object}"])).toMatch(
      /^--json-schema is not a valid JSON Schema: it is not JSON \(/,
    );
    expect(usageError(["-p", "hi", "--json-schema", "[]"])).toBe(
      "--json-schema is not a valid JSON Schema: the schema must be a JSON object.",
    );
  });

  it("puts the answer in structured_output with --output-format json", async () => {
    h = await startHarness({
      script: [
        toolCall("StructuredOutput", { name: "Rex", legs: "four" }),
        toolCall("StructuredOutput", { name: "Rex", legs: 4 }, { text: "Done." }),
      ],
    });
    const result = await h.run([
      "-p",
      "describe a dog",
      "--json-schema",
      SCHEMA,
      "--output-format",
      "json",
      ...endpointArgs(),
    ]);
    expect(result.code).toBe(EXIT.ok);
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({
      type: "result",
      result: "Done.",
      stopReason: "completed",
      isError: false,
      structured_output: { name: "Rex", legs: 4 },
      numRequests: 2,
    });
  });

  it("carries the answer on turn.finished with stream-json", async () => {
    h = await startHarness({ script: [toolCall("StructuredOutput", { name: "Rex", legs: 4 })] });
    const result = await h.run([
      "-p",
      "describe a dog",
      "--json-schema",
      SCHEMA,
      "--output-format",
      "stream-json",
      ...endpointArgs(),
    ]);
    expect(result.code).toBe(EXIT.ok);
    const finished = jsonLines(result.stdout).find((e) => e.event === "turn.finished");
    expect(finished?.payload).toMatchObject({
      stopReason: "completed",
      structuredOutput: { output: { name: "Rex", legs: 4 }, rejected: 0, limitReached: false },
    });
  });

  it("prints only the answer, as JSON, with text output", async () => {
    h = await startHarness({
      script: [text("Rex has four legs."), toolCall("StructuredOutput", { name: "Rex", legs: 4 })],
    });
    const result = await h.run([
      "-p",
      "describe a dog",
      "--json-schema",
      SCHEMA,
      ...endpointArgs(),
    ]);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toBe('{"name":"Rex","legs":4}\n');
  });

  it("fails the run when the attempts run out", async () => {
    h = await startHarness({ script: [text("Rex."), text("Rex, really.")] });
    const result = await h.run(
      [
        "-p",
        "describe a dog",
        "--json-schema",
        SCHEMA,
        "--output-format",
        "json",
        ...endpointArgs(),
      ],
      { env: { MAX_STRUCTURED_OUTPUT_RETRIES: "2" } },
    );
    expect(result.code).toBe(EXIT.error);
    const out = JSON.parse(result.stdout);
    expect(out).toMatchObject({
      stopReason: "error",
      isError: true,
      error: { kind: "invalid_model_output" },
    });
    expect(out).not.toHaveProperty("structured_output");
    expect(result.stderr).toContain(
      "Error: The model gave no answer that matches the output schema in 2 attempts (MAX_STRUCTURED_OUTPUT_RETRIES).",
    );
  });

  it("refuses a schema that does not compile before anything runs", async () => {
    h = await startHarness({ script: [text("never sent")] });
    const bad = JSON.stringify({ type: "object", properties: { a: { type: "strng" } } });
    const result = await h.run(["-p", "hi", "--json-schema", bad, ...endpointArgs()]);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(
      /^Error: --json-schema is not a valid JSON Schema: schema is invalid: data\/properties\/a\/type must be equal to one of the allowed values/m,
    );
    expect(h.mock.chatRequests).toHaveLength(0);

    const newer = JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
    });
    const refused = await h.run(["-p", "hi", "--json-schema", newer, ...endpointArgs()]);
    expect(refused.code).toBe(EXIT.usage);
    expect(refused.stderr).toContain("answers are checked with JSON Schema draft-07");
  });
});
