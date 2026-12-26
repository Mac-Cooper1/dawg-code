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

// One run of the real command per test: several in one test outlast its time limit on a slow Mac.
describe("--prompt-set", () => {
  it("is lean for a small catalog model without it, and says so", async () => {
    const small = await run("qwen3.5-4b-q4");
    expect(small.tools).toEqual(LEAN);
    expect(small.system).not.toContain("# Memory");
    expect(small.stderr).toContain("Prompt set: lean");
  });

  it("gives a small model everything with full", async () => {
    const full = await run("qwen3.5-4b-q4", ["--prompt-set", "full"]);
    expect(full.tools).toEqual(expect.arrayContaining([...LEAN, "Agent", "WebFetch"]));
    expect(full.system).toContain("# Memory");
    expect(full.stderr).not.toContain("Prompt set");
  });

  it("is full for a large model without it", async () => {
    const large = await run("qwen3.8-27b-q4");
    expect(large.tools).toEqual(expect.arrayContaining([...LEAN, "Agent", "WebFetch"]));
    expect(large.system).toContain("# Memory");
    expect(large.stderr).not.toContain("Prompt set");
  });

  it("gives a large model the short start with lean", async () => {
    expect((await run("qwen3.8-27b-q4", ["--prompt-set", "lean"])).tools).toEqual(LEAN);
  });

  it("leaves DAWG_PROMPT_SET in force with auto", async () => {
    const env = { DAWG_PROMPT_SET: "lean" };
    expect((await run("qwen3.8-27b-q4", ["--prompt-set", "auto"], env)).tools).toEqual(LEAN);
  });

  it("comes before DAWG_PROMPT_SET", async () => {
    const env = { DAWG_PROMPT_SET: "lean" };
    expect((await run("qwen3.8-27b-q4", ["--prompt-set", "full"], env)).tools).toContain("Agent");
  });

  it("warns about a DAWG_PROMPT_SET that names no set, and goes by the model", async () => {
    const mistyped = await run("qwen3.8-27b-q4", [], { DAWG_PROMPT_SET: "leen" });
    expect(mistyped.tools).toContain("Agent");
    expect(mistyped.stderr).toContain(
      'Warning: DAWG_PROMPT_SET was ignored: it is set to "leen", not to one of full, lean, auto.',
    );
  });

  it("does not warn when the flag settled the set first", async () => {
    const settled = await run("qwen3.8-27b-q4", ["--prompt-set", "lean"], {
      DAWG_PROMPT_SET: "leen",
    });
    expect(settled.tools).toEqual(LEAN);
    expect(settled.stderr).not.toContain("was ignored");
  });

  it("refuses a set there is not, with exit 2", async () => {
    h = await startHarness();
    const result = await h.run(["-p", "hi", "--prompt-set", "tiny"]);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain("--prompt-set must be one of auto, full, lean");
  });
});
