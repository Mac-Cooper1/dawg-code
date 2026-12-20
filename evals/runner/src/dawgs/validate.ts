/**
 * `dawgs validate`: each task both ways, against the scripted mock model. Its right answers must
 * pass, each of its wrong ones must fail, and so must a run in which nothing happened. A wrong
 * answer counts only when the steps ran to their end and the check said no: a crash proves nothing.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { noopAdapter } from "../adapters/builtin.ts";
import { defaultProxyCommand } from "../proxy.ts";
import type { ResultRow } from "../results.ts";
import { runSuite } from "../run.ts";
import { dawgsAdapter } from "./adapter.ts";
import type { DawgAnswers, DawgTask } from "./set.ts";

/** Whether macOS's sandbox runs here. A dawg's files and commands work only in it. */
export function sandboxRuns(): boolean {
  if (process.platform !== "darwin") return false;
  const probe = ["-p", "(version 1)(allow default)", "/usr/bin/true"];
  return spawnSync("/usr/bin/sandbox-exec", probe, { stdio: "ignore" }).status === 0;
}

/** A script of the mock model: each dawg has its own replies, told by who its prompt says it is. */
export function scriptOf(answers: DawgAnswers) {
  return {
    server: { model: "mock-model", contextWindow: 100_000 },
    replies: [],
    lanes: {
      title: {
        match: { hasTools: false },
        replies: Array.from({ length: 50 }, () => ({ text: "A title" })),
      },
      ...Object.fromEntries(
        Object.entries(answers).map(([handle, replies]) => [
          handle,
          { match: { system: `(@${handle}). Your role` }, replies },
        ]),
      ),
    },
  };
}

async function startMock(repoRoot: string, file: string): Promise<{ url: string; stop(): void }> {
  const entry = join(repoRoot, "packages", "mock-model", "src", "cli.ts");
  const child: ChildProcess = spawn(process.execPath, [entry, "--script", file, "--port", "0"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const url = await new Promise<string>((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`the mock model exited (${code})`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).once("line", (line) =>
      resolve((JSON.parse(line) as { baseUrl: string }).baseUrl),
    );
  });
  return { url, stop: () => void child.kill("SIGTERM") };
}

/** The first line of a run's output that says a tool call failed or was refused, or null. */
function failedCall(artifactsRoot: string): string | null {
  for (const run of readdirSync(artifactsRoot, { withFileTypes: true })) {
    if (!run.isDirectory()) continue;
    const said = readFileSync(join(artifactsRoot, run.name, "agent.stdout.log"), "utf8");
    const line = said.split("\n").find((one) => /^\s*\* .*: (failed|denied): /.test(one));
    if (line !== undefined) return line.trim();
  }
  return null;
}

export interface DawgsValidateOptions {
  tasks: readonly DawgTask[];
  repoRoot: string;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

/** What went otherwise than it must, one line each; none when every task behaves. */
export async function validateDawgTasks(
  opts: DawgsValidateOptions,
): Promise<{ surprises: string[]; artifactsRoot: string | null }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dawg-eval-dawgs-")));
  const surprises: string[] = [];
  const common = {
    model: "mock-model",
    trials: 1,
    repoRoot: opts.repoRoot,
    resultsDir: null,
    signal: opts.signal,
    ignoreRequires: true,
  };

  const answered = async (task: DawgTask, name: string, answers: DawgAnswers) => {
    const artifactsRoot = join(root, `${task.id}-${name}`);
    mkdirSync(artifactsRoot, { recursive: true });
    const file = join(artifactsRoot, "script.json");
    writeFileSync(file, JSON.stringify(scriptOf(answers)));
    const mock = await startMock(opts.repoRoot, file);
    try {
      const { rows } = await runSuite({
        ...common,
        adapter: dawgsAdapter(),
        tasks: [task],
        artifactsRoot,
        // The mock model answers at once: a step that hangs is found long before the task's limit.
        agentTimeoutMs: 180_000,
        endpoint: { url: mock.url, proxyCommand: defaultProxyCommand(opts.repoRoot) },
      });
      return rows[0] as ResultRow;
    } finally {
      mock.stop();
    }
  };

  for (const task of opts.tasks) {
    const problems: string[] = [];
    const told = (row: ResultRow) => `${row.status}${row.reason ? ` (${row.reason})` : ""}`;
    const noop = await runSuite({
      ...common,
      adapter: noopAdapter(),
      tasks: [task],
      artifactsRoot: join(root, `${task.id}-nothing`),
    });
    if (noop.rows[0]?.status !== "fail") problems.push("nothing done: expected fail");
    for (const [name, answers] of Object.entries({ right: task.right, ...task.also_right })) {
      const right = await answered(task, name, answers);
      if (right.status !== "pass") problems.push(`${name}: expected pass, got ${told(right)}`);
      // A right answer whose tools failed would pass on the mock model's words alone.
      const failed = failedCall(join(root, `${task.id}-${name}`));
      if (failed !== null) problems.push(`${name}: a tool failed: ${failed}`);
    }
    for (const [name, answers] of Object.entries(task.wrong)) {
      const wrong = await answered(task, name, answers);
      if (wrong.status !== "fail") problems.push(`${name}: expected fail, got ${told(wrong)}`);
      else if (wrong.agent_exit_code !== 0 || wrong.check_exit_code !== 1) {
        problems.push(`${name}: failed, but not at its check (${told(wrong)})`);
      }
    }
    const wrongs = Object.keys(task.wrong).length;
    if (problems.length === 0) {
      opts.log?.(`ok        ${task.id}  (right passes; ${wrongs} wrong and nothing done fail)`);
    } else {
      surprises.push(`${task.id}: ${problems.join("; ")}`);
      opts.log?.(`SURPRISE  ${task.id}: ${problems.join("; ")}`);
    }
  }
  if (surprises.length === 0) rmSync(root, { recursive: true, force: true });
  return { surprises, artifactsRoot: surprises.length === 0 ? null : root };
}
