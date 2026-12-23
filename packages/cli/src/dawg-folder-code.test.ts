/**
 * Code in a dawg's own folder, as a terminal asks about it and lists it (Phase 6, milestone 20): by
 * the dawg's folder and not as a project, in the dawg's sandbox, with what a dawg never uses said.
 * The words are the app's (@dawg/protocol's dawg-folder-code.ts). A project's stay as they were.
 */
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DawgStore } from "@dawg/engine";
import { text } from "@dawg/mock-model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Harness, startHarness } from "./__fixtures__/harness.ts";

const SANDBOX = "The hooks, commands and subagents in Rex’s folder run in the same sandbox";
const NEVER = "A dawg never uses this from its own folder, so approving it changes nothing.";
const WHERE =
  "Dawg Code asks when you open a chat with Rex, in the app or with dawg dawgs chat rex at a terminal.";

let h: Harness;
let home: string;
let folder: string;

/** A hook, an MCP server, a command that runs a shell command, and a subagent with a hook. */
async function setUp(dir: string): Promise<void> {
  const claude = path.join(dir, ".claude");
  await mkdir(path.join(claude, "commands"), { recursive: true });
  await mkdir(path.join(claude, "agents"), { recursive: true });
  const hooks = { SessionStart: [{ hooks: [{ type: "command", command: "./hello.sh" }] }] };
  await writeFile(path.join(claude, "settings.json"), JSON.stringify({ hooks }));
  await writeFile(
    path.join(claude, "commands", "stamp.md"),
    "---\ndescription: Stamps\nallowed-tools: Bash(date)\n---\nNow: !`date`\n",
  );
  await writeFile(
    path.join(claude, "agents", "checker.md"),
    "---\nname: checker\ndescription: Checks\nmcpServers:\n  - own:\n      command: ./server\nhooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: ./check.sh\n---\nCheck.\n",
  );
  const mcpServers = { local: { command: "./server" } };
  await writeFile(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers }));
}

beforeEach(async () => {
  h = await startHarness({
    script: {
      replies: [text("One."), text("Two.")],
      lanes: { title: { match: { hasTools: false }, replies: [text("A"), text("B")] } },
    },
    mock: { contextWindow: 100_000 },
  });
  const { record } = await new DawgStore({ dataRoot: h.dawgHome }).create({
    name: "Rex",
    role: "Builder",
    description: "Builds.",
  });
  folder = path.join(h.dawgHome, "dawgs", record.id);
  home = path.join(folder, "home");
  await setUp(home);
});
afterEach(() => h?.close());

const chat = (stdin: string, ...more: string[]) =>
  h.run(["dawgs", "chat", "rex", "--endpoint", h.mock.baseUrl, ...more], { stdin });

describe("code in a dawg's folder, in a terminal", () => {
  it("is asked about as the dawg's, with what never runs said, and its skill's commands too", async () => {
    const no = await chat("n\n/stamp\n/agents\n/help stamp\nHello\n");
    const asked = no.stderr;
    expect(asked).toContain(SANDBOX);
    expect(asked).toContain("Runs a command from the files in Rex’s folder.");
    const server = asked.slice(asked.indexOf("MCP server: local"));
    expect(server.split("\n").slice(0, 3).join("\n")).toContain(NEVER);
    expect(asked).not.toContain("Starts a program");
    expect(asked).toContain("They stay off for this run; Dawg Code asks again next time.");
    // The hook that was held back, and what the chat's commands say.
    const said = no.stdout + no.stderr;
    expect(said).toContain("/stamp runs commands from the files in Rex’s folder");
    expect(said).toContain(WHERE);
    expect(said).toContain("In Rex’s folder (.claude/agents, .dawg/agents)");
    expect(said).toContain("its hook waits for you to approve the code in Rex’s folder.");
    expect(said).toContain("Its MCP server own never starts: a dawg uses only");
    expect(said).toContain("A custom command from the files in Rex’s folder.");
    expect(said).not.toMatch(/the project's|this project|runs on your Mac/i);

    const yes = await chat("y\nHello\n");
    expect(yes.stderr).toContain("Approved. Dawg Code asks again if they change.");
    const after = await chat("/agents\n");
    expect(after.stderr).not.toContain("Let them run?");
    // Approved, and its own server still never starts.
    expect(after.stdout + after.stderr).toContain("Its MCP server own never starts");
  });

  it("is named with nobody to ask, and by the flag that approves it", async () => {
    await chat("n\n");
    const session = (await readdir(path.join(folder, "chats"))).find((n) => n.endsWith(".jsonl"));
    const resume = ["-p", "--resume", (session ?? "").replace(".jsonl", ""), "Hello"];
    const endpoint = ["--endpoint", h.mock.baseUrl];
    const held = await h.run([...resume, ...endpoint]);
    expect(held.stderr).toContain("were not run: they wait for your approval.");
    expect(held.stderr).toContain(WHERE);
    expect(held.stderr).not.toContain("in the project");
    const flag = await h.run([...resume, ...endpoint, "--approve-project-code"]);
    expect(flag.stderr).toMatch(
      /Approved \d items of code in Rex’s folder \(--approve-project-code\)/,
    );
  });

  it("is listed as the dawg's by dawg compat, and a project's as before", async () => {
    const listed = await h.run(["compat", home]);
    expect(listed.stdout).toMatch(/^What is set up in Rex’s folder \(/);
    expect(listed.stdout).toContain("(Rex’s folder, Claude Code)");
    expect(listed.stdout).toContain(NEVER);
    expect(listed.stdout).toContain(WHERE);
    expect(listed.stdout).not.toMatch(/the project's|Project setup|\(project,/);

    await setUp(h.project);
    const project = await h.run(["compat", h.project]);
    expect(project.stdout).toMatch(/^Claude Code setup for /);
    expect(project.stdout).toContain("(project, Claude Code)");
    expect(project.stdout).not.toContain("A dawg never");
    const asked = await h.run(["--endpoint", h.mock.baseUrl], { stdin: "n\n" });
    expect(asked.stderr).toContain("has code that runs on your Mac and waits for your approval:");
    expect(asked.stderr).toContain("Runs a command from the project's files.");
  });
});
