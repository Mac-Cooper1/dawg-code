/**
 * Round 8: Bash in a client's terminal (an ACP editor's). The pretend terminal here runs what it
 * is given as a child process, as an editor would, and keeps what dawg asked of it.
 */
import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  CommandTerminal,
  TerminalCommand,
  TerminalExit,
} from "../../contracts/client-access.ts";
import type { ToolOutput } from "../../contracts/tools.ts";
import { createStateBag, createTestToolContext } from "../../testing/context.ts";
import { createBashTool } from "./bash.ts";
import { addedEnvironment } from "./terminal-run.ts";

let root: string;
const cleanups: (() => Promise<void>)[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "dawg-terminal-test-")));
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((c) => c()));
  await rm(root, { recursive: true, force: true });
});

const text = (out: ToolOutput) => (out.content[0]?.type === "text" ? out.content[0].text : "");

/** A terminal that runs each command as a child process, keeping at most `limit` characters. */
function terminal(options: { limit?: number; fail?: string; garble?: boolean } = {}) {
  const started: TerminalCommand[] = [];
  const kills: string[] = [];
  const term: CommandTerminal = {
    async start(command) {
      if (options.fail !== undefined) throw new Error(options.fail);
      started.push(command);
      const child = spawn(command.file, command.args, {
        cwd: command.cwd,
        env: { ...process.env, ...command.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let output = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      const done = new Promise<TerminalExit>((resolve) => {
        child.once("close", (code, signal) => {
          const limit = options.limit ?? Number.POSITIVE_INFINITY;
          resolve({
            code,
            signal,
            output: output.length > limit ? output.slice(-limit) : output,
            ...(options.garble === true
              ? { error: "The editor's terminal gave no exit status." }
              : {}),
          });
        });
      });
      return {
        done,
        async kill() {
          kills.push(command.toolCallId);
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        },
      };
    },
  };
  return { term, started, kills };
}

async function call(
  command: string,
  term: CommandTerminal,
  extra: { timeout?: number; env?: Record<string, string>; maxChars?: number } = {},
) {
  const test = await createTestToolContext({
    cwd: root,
    state: createStateBag(),
    env: extra.env ?? {},
    limits: extra.maxChars === undefined ? {} : { bashMaxOutputChars: extra.maxChars },
  });
  cleanups.push(test.cleanup);
  const tool = createBashTool({ killGraceMs: 200 });
  const input = extra.timeout === undefined ? { command } : { command, timeout: extra.timeout };
  const out = await tool.execute(input, { ...test.ctx, terminal: term });
  return { out, test };
}

describe("Bash in a client's terminal", () => {
  it("runs the shell with dawg's script there, and reports the exit code and output", async () => {
    const { term, started } = terminal();
    const { out, test } = await call("echo hello; exit 3", term, { env: { FROM_SETTINGS: "1" } });
    expect(text(out)).toBe("hello\n\nExit code 3");
    expect(out.isError).toBe(true);
    expect(out.display).toMatchObject({ kind: "command", exitCode: 3, cwd: root });
    const [command] = started;
    expect(command?.toolCallId).toBe(test.ctx.toolCallId);
    expect(path.isAbsolute(command?.file ?? "")).toBe(true);
    expect(command?.args[0]).toBe("-c");
    expect(command?.args[1]).toContain("echo hello; exit 3");
    expect(command?.cwd).toBe(root);
    // Only what dawg adds to its own environment goes with it.
    expect(command?.env).toMatchObject({ FROM_SETTINGS: "1", GIT_TERMINAL_PROMPT: "0" });
    expect(command?.env.PATH).toBeUndefined();
    expect(command?.env.HOME).toBeUndefined();
  });

  it("keeps the shell's working directory between calls, as here", async () => {
    const { term } = terminal();
    const state = createStateBag();
    const test = await createTestToolContext({ cwd: root, state });
    cleanups.push(test.cleanup);
    const tool = createBashTool();
    await tool.execute({ command: "mkdir -p sub && cd sub" }, { ...test.ctx, terminal: term });
    const out = await tool.execute({ command: "pwd" }, { ...test.ctx, terminal: term });
    expect(text(out)).toBe(path.join(root, "sub"));
  });

  it("bounds the output that reaches the model as it bounds a command's here", async () => {
    const { term } = terminal();
    const { out } = await call("for i in $(seq 1 3000); do echo line-$i; done", term, {
      maxChars: 2000,
    });
    expect(text(out).length).toBeLessThan(4000);
    expect(text(out)).toContain("line-1\n");
    expect(text(out)).toContain("line-3000");
    expect(text(out)).toContain("characters omitted");
  });

  it("kills the command at its time limit", async () => {
    const { term, kills } = terminal();
    const { out, test } = await call("sleep 30", term, { timeout: 300 });
    expect(kills).toEqual([test.ctx.toolCallId]);
    expect(text(out)).toContain("did not finish within 300 ms");
    expect(out.display).toMatchObject({ timedOut: true, exitCode: null });
  });

  it("kills the command when the turn is interrupted", async () => {
    const { term, kills } = terminal();
    const test = await createTestToolContext({ cwd: root });
    cleanups.push(test.cleanup);
    const tool = createBashTool({ killGraceMs: 200 });
    const running = tool.execute({ command: "sleep 30" }, { ...test.ctx, terminal: term });
    await new Promise((r) => setTimeout(r, 300));
    test.abort();
    const out = await running;
    expect(kills).toHaveLength(1);
    expect(text(out)).toContain("interrupted");
  });

  it("says in the terminal's own words when it could not run the command", async () => {
    const refused = await call("echo hi", terminal({ fail: "The editor refused to run it." }).term);
    expect(refused.out.isError).toBe(true);
    expect(text(refused.out)).toBe("The editor refused to run it.");
    const garbled = await call("echo hi", terminal({ garble: true }).term);
    expect(text(garbled.out)).toBe("The editor's terminal gave no exit status.");
  });

  it("sends only the variables dawg sets or changes", () => {
    expect(addedEnvironment({ A: "1", B: "2", C: "3" }, { A: "1", B: "0" })).toEqual({
      B: "2",
      C: "3",
    });
  });
});
