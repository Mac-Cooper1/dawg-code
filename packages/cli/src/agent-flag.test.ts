/**
 * `--agent` (Phase 4, round 5): a new session run as an agent, from the command line. Its
 * initialPrompt goes before a prompt given at once, or is the first turn on its own; the agent's
 * name shows in the session's opening line and in `-p`'s JSON.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ScriptReply, text } from "@dawg/mock-model";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { type CliOptions, parseArgs } from "./args.ts";
import { EXIT } from "./exit-codes.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

function options(argv: string[]): CliOptions {
  const parsed = parseArgs(argv);
  if (parsed.kind !== "options") throw new Error(`expected options, got ${JSON.stringify(parsed)}`);
  return parsed.options;
}

function error(argv: string[]): string {
  const parsed = parseArgs(argv);
  if (parsed.kind !== "error") throw new Error(`expected an error, got ${parsed.kind}`);
  return parsed.message;
}

/** Titles take their own lane; requests without tools are side requests. */
function script(lanes: Record<string, { match: object; replies: ScriptReply[] }>) {
  return {
    replies: [],
    lanes: { title: { match: { hasTools: false }, replies: [text("A title")] }, ...lanes },
  };
}

async function reviewer(home: string): Promise<void> {
  const dir = path.join(home, ".dawg", "agents");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "reviewer.md"),
    "---\nname: reviewer\ndescription: Reviews code\ntools: Read, Grep\ninitialPrompt: INITIAL-MARKER review the diff\n---\nREVIEWER-PROMPT\n",
  );
}

describe("--agent", () => {
  it("is read, and refused where it cannot apply", () => {
    expect(options(["--agent", "reviewer"]).agent).toBe("reviewer");
    expect(options(["-p", "hi", "--agent=code-reviewer"]).agent).toBe("code-reviewer");
    expect(options(["hi"]).agent).toBeNull();
    expect(error(["--agent", " "])).toBe(
      '--agent takes the name of an agent, such as code-reviewer, not " ".',
    );
    expect(error(["--agent", "reviewer", "--resume", "abc"])).toContain(
      "a session you resume runs as the agent it started with",
    );
    expect(error(["--agent", "reviewer", "-c"])).toContain("a session you continue");
    expect(error(["serve", "--agent", "reviewer"])).toContain("--agent");
    expect(error(["compat", "--agent", "reviewer"])).toContain("--agent");
  });

  it("with -p, puts the initialPrompt before the prompt and names the agent in the JSON", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      script: script({
        both: {
          match: { system: "REVIEWER-PROMPT" },
          replies: [text("Reviewed.")],
        },
      }),
    });
    await reviewer(h.home);
    const result = await h.run([
      "-p",
      "PERSON-TEXT",
      "--agent",
      "reviewer",
      "--output-format",
      "json",
      "--endpoint",
      h.mock.baseUrl,
    ]);
    expect(result.code).toBe(EXIT.ok);
    const out = JSON.parse(result.stdout) as { result: string; agent: string | null };
    expect(out).toMatchObject({ result: "Reviewed.", agent: "reviewer" });
    const request = h.mock.chatRequests.find((r) => r.lane === "both");
    expect(JSON.stringify(request?.body)).toContain(
      "INITIAL-MARKER review the diff\\n\\nPERSON-TEXT",
    );
  });

  it("refuses an agent that does not exist", async () => {
    h = await startHarness({ script: [] });
    const result = await h.run(["-p", "hi", "--agent", "nobody", "--endpoint", h.mock.baseUrl]);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain("There is no agent named nobody");
  });

  it("interactively, runs the initialPrompt as the first turn and names the agent", async () => {
    h = await startHarness({
      mock: { contextWindow: 200_000 },
      script: script({
        first: { match: { lastUser: "INITIAL-MARKER" }, replies: [text("First review done.")] },
      }),
    });
    await reviewer(h.home);
    const child = h.spawn(["--agent", "reviewer", "--endpoint", h.mock.baseUrl]);
    await child.waitForStdout("First review done.");
    child.process.stdin?.end();
    const result = await child.exited;
    expect(result.code).toBe(EXIT.ok);
    expect(result.stderr).toContain(", as the reviewer agent.");
  });
});
