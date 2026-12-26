/** `--project-text` and `DAWG_PROJECT_TEXT`, through the real command: where the model finds it. */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

/** One `-p` run in a project with a CLAUDE.md: what it said, and the start of its first request. */
async function run(args: string[] = [], env: Record<string, string> = {}) {
  const started = await startHarness({ script: [text("Hi.")] });
  h = started;
  await writeFile(path.join(started.project, "CLAUDE.md"), "Use tabs.\n");
  const result = await started.run(["-p", "hi", "--endpoint", started.mock.baseUrl, ...args], {
    env,
  });
  expect(result.code).toBe(EXIT.ok);
  const body = started.mock.chatRequests[0]?.body as { messages: { content: string }[] };
  const [system, first] = body.messages.map((message) => message.content);
  return { stderr: result.stderr, system: system ?? "", first: first ?? "", root: started.root };
}

// One run of the real command per test, as for --prompt-set.
describe("--project-text", () => {
  it("is in the system message without it", async () => {
    const usual = await run();
    expect(usual.system).toContain("Use tabs.");
    expect(usual.first).not.toMatch(/Use tabs|memory/);
    expect(usual.stderr).not.toContain("DAWG_PROJECT_TEXT");
  });

  it("is in the first note with note, and the system message names no folder", async () => {
    const noted = await run(["--project-text", "note"]);
    expect(noted.system).toContain("# Memory");
    expect(noted.system).not.toContain("Use tabs.");
    expect(noted.system).not.toContain(path.basename(noted.root));
    expect(noted.first).toContain("Use tabs.");
    expect(noted.first).toContain("# The project's memory folder");
  });

  it("goes by DAWG_PROJECT_TEXT with auto", async () => {
    const noted = await run(["--project-text", "auto"], { DAWG_PROJECT_TEXT: "note" });
    expect(noted.first).toContain("Use tabs.");
  });

  it("comes before DAWG_PROJECT_TEXT", async () => {
    const usual = await run(["--project-text", "start"], { DAWG_PROJECT_TEXT: "note" });
    expect(usual.system).toContain("Use tabs.");
  });

  it("warns about a DAWG_PROJECT_TEXT that names no place, and goes by the model", async () => {
    const mistyped = await run([], { DAWG_PROJECT_TEXT: "top" });
    expect(mistyped.system).toContain("Use tabs.");
    expect(mistyped.stderr).toContain(
      'Warning: DAWG_PROJECT_TEXT was ignored: it is set to "top", not to one of start, note, auto.',
    );
  });

  it("does not warn when the flag settled the place first", async () => {
    const settled = await run(["--project-text", "note"], { DAWG_PROJECT_TEXT: "top" });
    expect(settled.first).toContain("Use tabs.");
    expect(settled.stderr).not.toContain("was ignored");
  });

  it("refuses a place there is not, with exit 2", async () => {
    h = await startHarness();
    const result = await h.run(["-p", "hi", "--project-text", "top"]);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain("--project-text must be one of auto, start, note");
  });
});
