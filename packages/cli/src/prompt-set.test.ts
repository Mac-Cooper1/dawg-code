/** `--prompt-set` and `DAWG_PROMPT_SET`, through the real command: what the model is sent. */
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

interface Body {
  messages: { content: string }[];
  tools: { function: { name: string } }[];
}

/** One `-p` run: how it ended, and the first request it sent. */
async function run(model: string, args: string[] = [], env: Record<string, string> = {}) {
  const started = await startHarness({ script: [text("Hi.")], mock: { model } });
  h = started;
  const result = await started.run(
    ["-p", "hi", "--verbose", "--endpoint", started.mock.baseUrl, ...args],
    { env },
  );
  expect(result.code).toBe(EXIT.ok);
  const body = started.mock.chatRequests[0]?.body as unknown as Body;
  await started.close();
  h = null;
  return {
    stderr: result.stderr,
    system: body.messages[0]?.content ?? "",
    tools: body.tools.map((tool) => tool.function.name),
  };
}

const LEAN = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "TaskStop",
  "TodoWrite",
  "AskUserQuestion",
  "ExitPlanMode",
];

describe("--prompt-set", () => {
  it("is what suits the model without it, and the set it names with it", async () => {
    const small = await run("qwen3.5-4b-q4");
    expect(small.tools).toEqual(LEAN);
    expect(small.system).not.toContain("# Memory");
    expect(small.stderr).toContain("Prompt set: lean");

    const full = await run("qwen3.5-4b-q4", ["--prompt-set", "full"]);
    expect(full.tools).toContain("Agent");
    expect(full.system).toContain("# Memory");
    expect(full.stderr).not.toContain("Prompt set");

    const large = await run("qwen3.8-27b-q4");
    expect(large.tools).toEqual(full.tools);
    expect((await run("qwen3.8-27b-q4", ["--prompt-set", "lean"])).tools).toEqual(LEAN);
  });

  it("comes before DAWG_PROMPT_SET, which auto leaves in force", async () => {
    const env = { DAWG_PROMPT_SET: "lean" };
    expect((await run("qwen3.8-27b-q4", ["--prompt-set", "auto"], env)).tools).toEqual(LEAN);
    expect((await run("qwen3.8-27b-q4", ["--prompt-set", "full"], env)).tools).toContain("Agent");
  });

  it("refuses a set there is not, with exit 2", async () => {
    h = await startHarness();
    const result = await h.run(["-p", "hi", "--prompt-set", "tiny"]);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain("--prompt-set must be one of auto, full, lean");
  });
});
