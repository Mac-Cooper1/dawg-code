/**
 * The facts written once into a session's context message: where it runs and the state of the
 * repository. Git is asked only read-only questions, with optional locks off so that asking never
 * takes the index lock from a git command the person is running. It asks before the person has said
 * anything, so it runs in a sandbox of its own (../sandbox/own-git.ts): what a command planted in
 * the folder for git to run gets nothing from it.
 */
import { execFile } from "node:child_process";
import { release, type } from "node:os";
import type { SessionEnvironment } from "../contracts/prompt.ts";
import { READ_GIT_ENV, withReadGit } from "../sandbox/own-git.ts";
import { localDate } from "./known.ts";

export interface EnvironmentInput {
  cwd: string;
  additionalDirectories: readonly string[];
  /** Milliseconds since the epoch; gives the session's date. */
  now: number;
  /**
   * Added (Phase 6, milestone 3): false asks git nothing. A dawg's folders are written by its
   * sandboxed commands, and git run there as the person would run what they set up.
   */
  git?: boolean;
}

const GIT_TIMEOUT_MS = 5_000;
const MAX_STATUS_CHARS = 2_000;
const RECENT_COMMITS = 5;

interface Ran {
  /** Null when it failed or took too long. */
  out: string | null;
  said: string;
}

function run(command: string, args: string[], cwd: string): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, ...READ_GIT_ENV, LC_ALL: "C" },
        windowsHide: true,
      },
      (error, stdout, stderr) => resolve({ out: error ? null : stdout, said: stderr }),
    );
  });
}

async function osVersion(): Promise<string> {
  if (process.platform === "darwin") {
    const version = (await run("sw_vers", ["-productVersion"], "/")).out?.trim();
    if (version) return `macOS ${version}`;
  }
  return `${type()} ${release()}`;
}

function git(args: string[], cwd: string): Promise<Ran> {
  return withReadGit(args, cwd, (command) => run(command.file, command.args, cwd));
}

async function gitFacts(cwd: string): Promise<SessionEnvironment["git"]> {
  const inside = (await git(["rev-parse", "--is-inside-work-tree"], cwd)).out?.trim();
  if (inside !== "true") return null;
  const [branchOut, status, logOut] = await Promise.all([
    git(["rev-parse", "--abbrev-ref", "HEAD"], cwd),
    git(["status", "--porcelain=v1", "--untracked-files=normal"], cwd),
    git(["log", "--oneline", "--no-decorate", "-n", String(RECENT_COMMITS)], cwd),
  ]);
  const branch = branchOut.out?.trim() ?? "";
  // A filter that could not do its work here leaves git to compare the file as it is.
  const statusProblem =
    status.out === null ? "failed" : /\bexternal filter\b/.test(status.said) ? "filter" : null;
  return {
    branch: branch === "" || branch === "HEAD" ? null : branch,
    status: capLines(status.out?.replace(/\s+$/, "") ?? "", MAX_STATUS_CHARS),
    ...(statusProblem === null ? {} : { statusProblem }),
    recentCommits: logOut.out?.replace(/\s+$/, "") ?? "",
  };
}

/** Keeps whole lines up to `max` characters and says how many were left out. */
function capLines(text: string, max: number): string {
  if (text.length <= max) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length + 1 > max) break;
    kept.push(line);
    size += line.length + 1;
  }
  return `${kept.join("\n")}\n... and ${lines.length - kept.length} more`;
}

export async function gatherEnvironment(input: EnvironmentInput): Promise<SessionEnvironment> {
  const [os, git] = await Promise.all([
    osVersion(),
    input.git === false ? Promise.resolve(null) : gitFacts(input.cwd),
  ]);
  return {
    cwd: input.cwd,
    additionalDirectories: [...input.additionalDirectories],
    platform: process.platform,
    osVersion: os,
    shell: "bash",
    date: localDate(input.now),
    git,
  };
}
