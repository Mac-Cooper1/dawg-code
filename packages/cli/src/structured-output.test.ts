/** `dawg -p --json-schema` (round 7 follow-up): structured output on the command line. */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { text, toolCall } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, jsonLines, startHarness } from "./__fixtures__/harness.ts";
import { MAX_SCHEMA_FILE_BYTES, parseArgs } from "./args.ts";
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
    // Round 9: and on the result line, under the documented name.
    expect(jsonLines(result.stdout).at(-1)).toMatchObject({
      type: "result",
      subtype: "success",
      is_error: false,
      structured_output: { name: "Rex", legs: 4 },
    });
  });

  it("ends stream-json with error_max_structured_output_retries when the attempts run out", async () => {
    h = await startHarness({ script: [text("Rex."), text("Rex, really.")] });
    const result = await h.run(
      [
        "-p",
        "describe a dog",
        "--json-schema",
        SCHEMA,
        "--output-format",
        "stream-json",
        ...endpointArgs(),
      ],
      { env: { MAX_STRUCTURED_OUTPUT_RETRIES: "2" } },
    );
    expect(result.code).toBe(EXIT.error);
    const last = jsonLines(result.stdout).at(-1) as unknown as Record<string, unknown>;
    expect(last).toMatchObject({
      type: "result",
      subtype: "error_max_structured_output_retries",
      is_error: true,
      num_turns: 2,
      stop_reason: null,
    });
    expect(last.errors).toEqual([
      expect.stringContaining(
        "The model gave no answer that matches the output schema in 2 attempts",
      ),
    ]);
    expect(last).not.toHaveProperty("structured_output");
    expect(last).not.toHaveProperty("result");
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

    // Round 8: 2019-09 and 2020-12 are taken; draft-04 is refused, named.
    const older = JSON.stringify({
      $schema: "http://json-schema.org/draft-04/schema#",
      type: "object",
    });
    const refused = await h.run(["-p", "hi", "--json-schema", older, ...endpointArgs()]);
    expect(refused.code).toBe(EXIT.usage);
    expect(refused.stderr).toContain(
      'Error: --json-schema is not a valid JSON Schema: $schema names "http://json-schema.org/draft-04/schema#", which is not a draft answers can be checked with',
    );
  });

  it("reads the schema from a file with @path, relative to the working directory", async () => {
    h = await startHarness({ script: [toolCall("StructuredOutput", { name: "Rex", legs: 4 })] });
    await mkdir(path.join(h.project, "schemas"));
    await writeFile(path.join(h.project, "schemas", "dog.json"), `\ufeff${SCHEMA}\n`);
    const result = await h.run([
      "-p",
      "describe a dog",
      "--json-schema",
      "@schemas/dog.json",
      ...endpointArgs(),
    ]);
    expect(result.code).toBe(EXIT.ok);
    expect(result.stdout).toBe('{"name":"Rex","legs":4}\n');
    type Body = { tools: { function: { name: string; description: string } }[] };
    const tool = (h.mock.chatRequests[0]?.body as Body | undefined)?.tools.find(
      (t) => t.function.name === "StructuredOutput",
    );
    expect(tool?.function.description).toContain('"legs"');
  });

  it("refuses @path when the file is missing, too large or not JSON", async () => {
    h = await startHarness({ script: [text("never sent")] });
    const project = h.project;
    // Through the command: relative to the working directory, a usage error (exit 2).
    const missing = await h.run(["-p", "hi", "--json-schema", "@nowhere.json", ...endpointArgs()]);
    expect(missing.code).toBe(EXIT.usage);
    expect(missing.stderr).toContain("dawg: --json-schema: there is no file nowhere.json.");

    // The rest are the argument reader's own, so they are read in this process (absolute paths).
    const at = (name: string) => `@${path.join(project, name)}`;
    const refusal = (name: string) => usageError(["-p", "hi", "--json-schema", at(name)]);
    await writeFile(path.join(project, "big.json"), " ".repeat(MAX_SCHEMA_FILE_BYTES + 1));
    expect(refusal("big.json")).toBe(
      `--json-schema: ${path.join(project, "big.json")} is over the limit of 1,000,000 bytes.`,
    );
    await writeFile(path.join(project, "notes.txt"), "type: object\n");
    expect(refusal("notes.txt")).toMatch(
      /^--json-schema is not a valid JSON Schema: .*notes\.txt is not JSON \(/,
    );
    await writeFile(path.join(project, "list.json"), "[]");
    expect(refusal("list.json")).toBe(
      "--json-schema is not a valid JSON Schema: the schema must be a JSON object.",
    );
    // A folder, and nothing after the @.
    await mkdir(path.join(project, "schemas"));
    expect(refusal("schemas")).toBe(
      `--json-schema: ${path.join(project, "schemas")} is not a file.`,
    );
    expect(usageError(["-p", "hi", "--json-schema", "@"])).toBe(
      "--json-schema @<path> needs the file's path after the @.",
    );

    // The engine's own limit applies to what the file holds, as to inline JSON.
    const wide = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 5_000 }, (_, i) => [`field_${i}`, { type: "string" }]),
      ),
    };
    await writeFile(path.join(project, "wide.json"), JSON.stringify(wide));
    const tooWide = await h.run(["-p", "hi", "--json-schema", "@wide.json", ...endpointArgs()]);
    expect(tooWide.code).toBe(EXIT.usage);
    expect(tooWide.stderr).toMatch(/characters as JSON, over the limit of 100,000\./);
    expect(h.mock.chatRequests).toHaveLength(0);
  });

  // Round 8 review fix: the file is opened without waiting, then checked, so a named pipe (even
  // one put in the file's place after a check) is refused at once instead of blocking the read.
  it("does not wait on a named pipe given as @path", async () => {
    h = await startHarness({ script: [text("never sent")] });
    execFileSync("mkfifo", [path.join(h.project, "pipe.json")]);
    const child = h.spawn(["-p", "hi", "--json-schema", "@pipe.json", ...endpointArgs()]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      child.exited,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 20_000);
      }),
    ]);
    clearTimeout(timer);
    expect(result?.code).toBe(EXIT.usage);
    expect(result?.stderr).toContain("dawg: --json-schema: pipe.json is not a file.");
  }, 40_000);
});

describe("-p's result subtype", () => {
  const json = (...rest: string[]) => [
    "-p",
    "describe a dog",
    "--output-format",
    "json",
    ...rest,
    ...endpointArgs(),
  ];

  it("is success when the turn completes", async () => {
    h = await startHarness({ script: [text("A dog.")] });
    const result = await h.run(json());
    expect(JSON.parse(result.stdout)).toMatchObject({ type: "result", subtype: "success" });
  });

  it("is error_max_turns when the turn reaches its limit", async () => {
    h = await startHarness({
      script: [toolCall("Glob", { pattern: "*.txt" }), toolCall("Glob", { pattern: "*.md" })],
    });
    const result = await h.run(json("--max-turns", "1"));
    expect(result.code).toBe(EXIT.turnLimit);
    expect(JSON.parse(result.stdout)).toMatchObject({
      subtype: "error_max_turns",
      stopReason: "turn_limit",
    });
  });

  it("is error_max_structured_output_retries when the answers run out", async () => {
    h = await startHarness({ script: [text("Rex."), text("Rex, really.")] });
    const result = await h.run(json("--json-schema", SCHEMA), {
      env: { MAX_STRUCTURED_OUTPUT_RETRIES: "2" },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({
      subtype: "error_max_structured_output_retries",
      stopReason: "error",
    });
  });

  it("is error_during_execution when the turn fails otherwise", async () => {
    h = await startHarness({ script: [] });
    // Nothing answers the model request: the server's 500 fails the turn.
    const result = await h.run(json());
    expect(result.code).toBe(EXIT.error);
    expect(JSON.parse(result.stdout)).toMatchObject({
      subtype: "error_during_execution",
      stopReason: "error",
    });
  });
});
