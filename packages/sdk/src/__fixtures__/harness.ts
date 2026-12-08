/**
 * The library against the scripted mock model, in a temporary folder with its own home and data
 * root: nothing a test does reaches the person's own files, Keychain or the network. `options()`
 * gives a query's options pointing at all of it; `close()` stops the mock and removes the folder.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type MockModel,
  type MockModelOptions,
  type Script,
  type ScriptReply,
  startMockModel,
} from "@dawg/mock-model";
import type { Options, Query, SDKMessage, SDKResultMessage } from "../types.ts";

const run = promisify(execFile);

export interface Harness {
  root: string;
  project: string;
  home: string;
  dawgHome: string;
  mock: MockModel;
  /** The whole environment a query's engine gets. */
  env: Record<string, string>;
  /** What the engines said on standard error, through `options.stderr`. */
  stderr: () => string;
  /** Options for a query in the project, against the mock; `extra` goes over them. */
  options(extra?: Options): Options;
  close(): Promise<void>;
}

export async function startHarness(
  options: { script?: Script | ScriptReply[]; mock?: Omit<MockModelOptions, "script"> } = {},
): Promise<Harness> {
  const root = await mkdtemp(path.join(tmpdir(), "dawg-sdk-"));
  const project = path.join(root, "project");
  const home = path.join(root, "home");
  const dawgHome = path.join(home, ".dawg");
  await mkdir(project, { recursive: true });
  await mkdir(home, { recursive: true });
  const mock = await startMockModel({ ...options.mock, script: options.script ?? [] });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    DAWG_HOME: dawgHome,
    HF_HOME: path.join(home, "hf"),
    TMPDIR: root,
    LANG: "en_US.UTF-8",
    NO_COLOR: "1",
    DAWG_CREDENTIAL_STORE: "file",
    BROWSER: "none",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  let stderr = "";
  return {
    root,
    project,
    home,
    dawgHome,
    mock,
    env,
    stderr: () => stderr,
    options: (extra = {}) => ({
      cwd: project,
      env,
      stderr: (data) => {
        stderr += data;
      },
      ...extra,
      dawg: { endpoint: mock.baseUrl, ...extra.dawg },
    }),
    async close() {
      await mock.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Every message of a query, and what it threw at the end, if it threw. */
export async function collect(
  q: Query,
): Promise<{ messages: SDKMessage[]; error: unknown; result: SDKResultMessage | undefined }> {
  const messages: SDKMessage[] = [];
  let error: unknown = null;
  try {
    for await (const message of q) messages.push(message);
  } catch (caught) {
    error = caught;
  }
  const results = messages.filter((m): m is SDKResultMessage => m.type === "result");
  return { messages, error, result: results.at(-1) };
}

/** Processes this test process started that run a query's engine. */
export async function engineProcesses(): Promise<number[]> {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,command="]);
  const pids: number[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    if (Number(match[2]) === process.pid && (match[3] ?? "").includes("engine-main.ts")) {
      pids.push(Number(match[1]));
    }
  }
  return pids;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits for `check` to hold, up to `ms`. */
export async function eventually(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
