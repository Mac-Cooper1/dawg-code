/**
 * Subagents on the command line, round 4: `--agents` (parsing, reading, and the session it
 * gives, new and resumed), and the agent's name and colour in its line.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { SubagentInfo } from "@dawg/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";
import { AgentsFlagError, readAgentsFlag } from "./agents-flag.ts";
import { HELP, parseArgs } from "./args.ts";
import { EXIT } from "./exit-codes.ts";
import { agentLine, colourOn, describeInput } from "./render.ts";

let h: Harness | null = null;
afterEach(async () => {
  await h?.close();
  h = null;
});

const AGENTS = JSON.stringify({
  helper: {
    description: "Helps with the task",
    prompt: "You help.",
    tools: ["Read", "Grep"],
    model: "sonnet",
  },
});

function options(argv: string[]) {
  const parsed = parseArgs(argv);
  if (parsed.kind !== "options") throw new Error(`expected options, got ${JSON.stringify(parsed)}`);
  return parsed.options;
}

describe("--agents", () => {
  it("takes one JSON value, and is refused where it means nothing", () => {
    expect(options(["--agents", AGENTS, "hi"])).toMatchObject({ agents: AGENTS, prompt: "hi" });
    expect(options([`--agents=${AGENTS}`])).toMatchObject({ agents: AGENTS });
    expect(options(["-p", "hi"]).agents).toBeNull();
    expect(parseArgs(["--agents", AGENTS, "--agents", AGENTS])).toEqual({
      kind: "error",
      message: "--agents was given twice.",
    });
    expect(parseArgs(["--agents"])).toEqual({ kind: "error", message: "--agents needs a JSON." });
    expect(parseArgs(["serve", "--agents", AGENTS])).toEqual({
      kind: "error",
      message: "dawg serve does not take --agents: clients send those.",
    });
    expect(HELP).toContain("--agents <JSON>");
  });

  it("reads JSON, and a file only with -p, naming every problem", async () => {
    const root = path.resolve(import.meta.dirname, "__fixtures__");
    expect(await readAgentsFlag(null, { cwd: root, print: false })).toBeNull();
    expect(await readAgentsFlag(AGENTS, { cwd: root, print: false })).toEqual(JSON.parse(AGENTS));
    await expect(readAgentsFlag("agents.json", { cwd: root, print: false })).rejects.toThrow(
      "A file path works only with -p",
    );
    await expect(readAgentsFlag("missing.json", { cwd: root, print: true })).rejects.toThrow(
      "--agents: there is no file missing.json.",
    );
    await expect(readAgentsFlag("{ nope", { cwd: root, print: false })).rejects.toThrow(
      "--agents: the JSON given is not valid JSON",
    );
    const bad = await readAgentsFlag(
      JSON.stringify({ "-x": { description: "d" }, nodesc: { prompt: "p" } }),
      { cwd: root, print: false },
    ).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(AgentsFlagError);
    expect((bad as Error).message).toContain("starts with “-”");
    expect((bad as Error).message).toContain("“nodesc” needs a description");
  });

  it("gives a new session its own agents, and a resumed one for that run only", async () => {
    h = await startHarness({ mock: { contextWindow: 200_000 } });
    const base = ["-p", "--endpoint", h.mock.baseUrl];
    // A file of the same name in the project: the session's own comes first.
    await writeFile(path.join(h.project, "agents.json"), AGENTS);
    const fresh = await h.run([...base, "--output-format", "json", "--agents", AGENTS, "/agents"]);
    expect(fresh.code).toBe(EXIT.ok);
    const { sessionId, result } = JSON.parse(fresh.stdout) as { sessionId: string; result: string };
    expect(result).toContain("This session's own (--agents), used over files of the same name");
    expect(result).toContain("  helper\n    Helps with the task");

    // From a file, with -p, on a resumed session.
    const resumed = await h.run([
      ...base,
      "--resume",
      sessionId,
      "--agents",
      "agents.json",
      "/agents",
    ]);
    expect(resumed.code).toBe(EXIT.ok);
    expect(resumed.stdout).toContain("This session's own (--agents)");

    // Nothing is kept from an earlier run.
    const plain = await h.run([...base, "--continue", "/agents"]);
    expect(plain.code).toBe(EXIT.ok);
    expect(plain.stdout).not.toContain("--agents");

    const invalid = await h.run([...base, "--agents", '{"x": {"prompt": "p"}}', "hi"]);
    expect(invalid.code).toBe(EXIT.usage);
    expect(invalid.stderr).toContain("--agents: “x” needs a description");
  });
});

describe("an agent's line", () => {
  const agent: SubagentInfo = {
    agentId: "agent-2",
    sessionId: "s-agent-2",
    agentType: "code-reviewer",
    description: "Review the change",
    toolCallId: "c1",
    turnId: "turn-1",
    fork: false,
    background: true,
    status: "running",
    queuePosition: null,
    worktree: null,
    startedAt: 0,
    endedAt: null,
    toolUses: 0,
    activity: null,
    result: null,
    error: null,
    name: "reviewer",
    color: "orange",
  };

  it("names the agent, and draws its colour only where colour is on", () => {
    expect(agentLine(agent)).toBe(
      '[agent-2 "reviewer" code-reviewer] Review the change: running in the background',
    );
    expect(agentLine(agent, { colour: true })).toBe(
      '\u001b[38;5;208m[agent-2 "reviewer" code-reviewer]\u001b[39m Review the change: running in the background',
    );
    expect(agentLine({ ...agent, color: null }, { colour: true })).toBe(
      '[agent-2 "reviewer" code-reviewer] Review the change: running in the background',
    );
    expect(agentLine({ ...agent, status: "stopped", stoppedByPerson: true })).toBe(
      '[agent-2 "reviewer" code-reviewer] Review the change: stopped by you',
    );
    expect(describeInput("Agent", { description: "Review", name: "reviewer" }, "/p")).toBe(
      'general-purpose "reviewer": Review',
    );
    const tty = { isTTY: true };
    expect(colourOn({ stdout: tty, env: {} })).toBe(true);
    expect(colourOn({ stdout: tty, env: { NO_COLOR: "1" } })).toBe(false);
    expect(colourOn({ stdout: tty, env: { TERM: "dumb" } })).toBe(false);
    expect(colourOn({ stdout: {}, env: {} })).toBe(false);
  });
});
