/**
 * Fetching plugins and marketplaces with the system's `git` (Phase 5 spec, Plugins: no new
 * dependency). Each run has a timeout and never asks for credentials on a terminal
 * (`GIT_TERMINAL_PROMPT=0`): a repository that needs them fails with git's own message, and the
 * person sets up their credential helper or SSH key as they would for `git clone`.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { FULL_SHA, gitRefProblem } from "@dawg/compat";

/** How long one git command may take before it is stopped. */
export const GIT_TIMEOUT_MS = 120_000;

export interface GitOptions {
  cwd?: string;
  timeoutMs?: number;
  /** The environment git runs in. Default `process.env`. Tests give a temporary HOME. */
  env?: NodeJS.ProcessEnv;
}

export class GitError extends Error {
  override name = "GitError";
}

/** The first lines of what git said, for a message people read. */
function gitMessage(stderr: string, fallback: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.replace(/^(fatal|error):\s*/i, "").trim())
    .filter((line) => line !== "" && !/^(hint|warning):/i.test(line));
  return lines.slice(0, 3).join(" ") || fallback;
}

/** Runs `git <args>`, answering its standard output. Rejects with git's own words. */
export function runGit(args: readonly string[], options: GitOptions = {}): Promise<string> {
  const timeout = options.timeoutMs ?? GIT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd: options.cwd,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          reject(
            new GitError(
              "git is not installed. Install Xcode's command line tools, then try again.",
            ),
          );
        } else if ((error as { killed?: boolean }).killed === true) {
          reject(
            new GitError(
              `git took longer than ${Math.round(timeout / 1000)} seconds and was stopped.`,
            ),
          );
        } else {
          reject(new GitError(gitMessage(String(stderr), error.message)));
        }
      },
    );
  });
}

/**
 * The transports a clone may use: https, ssh, git and local files, named one by one so git's
 * others ("ext::", which runs a command, and any a helper adds) are never used, whatever a
 * catalogue writes.
 */
export const CLONE_PROTOCOLS = [
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "protocol.ssh.allow=always",
  "-c",
  "protocol.git.allow=always",
  "-c",
  "protocol.file.allow=always",
] as const;

/**
 * The environment for a clone: ssh in batch mode, so a repository that needs a passphrase or a
 * new host's approval fails at once instead of waiting for an answer no one can give. Host keys
 * are still checked as the person's ssh setup says; only the questions are turned off. The
 * person's own ssh command (`GIT_SSH_COMMAND`, else `core.sshCommand`) is kept, with the option
 * added; `GIT_SSH` names a program that takes no options, so it is left as it is.
 */
export async function cloneEnv(options: GitOptions = {}): Promise<NodeJS.ProcessEnv> {
  const env = { ...(options.env ?? process.env) };
  if (env.GIT_SSH !== undefined && env.GIT_SSH !== "") return env;
  let command = env.GIT_SSH_COMMAND;
  if (command === undefined || command.trim() === "") {
    command = await runGit(["config", "--get", "core.sshCommand"], { ...options, env })
      .then((out) => out.trim())
      .catch(() => "");
  }
  env.GIT_SSH_COMMAND = `${command === "" ? "ssh" : command} -o BatchMode=yes`;
  return env;
}

/**
 * Clones `url` into `dir` (which must not exist): the tip of `ref` (a branch or tag), or the
 * default branch, shallowly; with `sha`, the whole history, then that commit. Answers the
 * commit checked out. A `ref` that could read as an option and a `sha` that is not a full commit
 * hash are refused before git runs.
 */
export async function cloneRepository(
  url: string,
  dir: string,
  input: { ref?: string | null; sha?: string | null },
  options: GitOptions = {},
): Promise<string> {
  const ref = input.ref ?? null;
  const sha = input.sha ?? null;
  if (ref !== null) {
    const problem = gitRefProblem(ref);
    if (problem !== null) throw new GitError(problem);
  }
  if (sha !== null && !FULL_SHA.test(sha)) {
    throw new GitError("A pinned sha should be a full commit hash: 40 lower-case hex digits.");
  }
  // Run from the folder the clone goes into, never from a project the session has open: git
  // would read that repository's own config (an ssh command, hooks) along with the person's.
  const here = { ...options, cwd: options.cwd ?? path.dirname(path.resolve(dir)) };
  const cloneOptions = { ...here, env: await cloneEnv(here) };
  const args: string[] = [...CLONE_PROTOCOLS, "clone", "--quiet", "--no-tags"];
  if (sha === null) args.push("--depth", "1");
  if (ref !== null) args.push("--branch", ref);
  args.push("--", url, dir);
  await runGit(args, cloneOptions);
  if (sha !== null) {
    await runGit(
      ["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", sha, "--"],
      { ...cloneOptions, cwd: dir },
    );
  }
  return (await runGit(["rev-parse", "HEAD"], { ...options, cwd: dir })).trim();
}

/** The commit a work tree is at, or null when it is not a git repository. */
export async function headCommit(dir: string, options: GitOptions = {}): Promise<string | null> {
  try {
    return (await runGit(["rev-parse", "HEAD"], { ...options, cwd: dir })).trim() || null;
  } catch {
    return null;
  }
}
