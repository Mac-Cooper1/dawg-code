/**
 * What git says about the session's folder: whether it is in a repository, the branch checked
 * out, and the repository its `origin` remote names (the status line's `workspace.repo`). Only
 * read-only questions, with optional locks off, as the session's environment asks them
 * (../runtime/environment.ts).
 */
import type { Repository } from "@dawg/protocol";
import type { ProcessRunner } from "./run.ts";

export interface GitState {
  /** False outside a repository (or when git could not run). */
  inRepository: boolean;
  /** The branch checked out; null on a detached HEAD or outside a repository. */
  branch: string | null;
  repo: Repository | null;
  /** Why git could not run at all, or null. */
  problem: string | null;
}

export const GIT_TIMEOUT_MS = 5000;

/** The environment git and gh run in: never a prompt, a pager, colour or an optional lock. */
export function quietEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
    GH_SPINNER_DISABLED: "1",
    GH_PAGER: "cat",
    PAGER: "cat",
    NO_COLOR: "1",
    CLICOLOR: "0",
  };
  // The session's folder decides the repository, whatever the environment names.
  delete out.GH_REPO;
  delete out.GH_FORCE_TTY;
  delete out.CLICOLOR_FORCE;
  return out;
}

export async function readGitState(input: {
  git: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: ProcessRunner;
}): Promise<GitState> {
  const options = { cwd: input.cwd, env: quietEnv(input.env), timeoutMs: GIT_TIMEOUT_MS };
  const [head, origin] = await Promise.all([
    input.run(input.git, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      ...options,
      maxBytes: 4096,
    }),
    input.run(input.git, ["remote", "get-url", "origin"], { ...options, maxBytes: 16 * 1024 }),
  ]);
  if (head.startError !== null) {
    return {
      inRepository: false,
      branch: null,
      repo: null,
      problem: `git could not run (${head.startError}).`,
    };
  }
  if (head.timedOut) {
    return {
      inRepository: false,
      branch: null,
      repo: null,
      problem: "git did not answer in time.",
    };
  }
  // 0: a branch; 1: a detached HEAD; anything else (128): not a repository.
  if (head.exitCode !== 0 && head.exitCode !== 1) {
    return { inRepository: false, branch: null, repo: null, problem: null };
  }
  const branch = head.exitCode === 0 ? head.stdout.trim() || null : null;
  const repo = origin.exitCode === 0 ? parseRemoteUrl(origin.stdout.trim()) : null;
  return { inRepository: true, branch, repo, problem: null };
}

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;
/** `[user@]host:path`, git's short form for ssh. */
const SCP_LIKE = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/;
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$/;
const SEGMENT = /^[A-Za-z0-9_.][A-Za-z0-9_.~-]{0,99}$/;

/**
 * The host, owner and name in a remote's URL, as the docs' example has them ("github.com",
 * "anthropics", "claude-code"): https, ssh and git URLs and the `git@host:owner/name.git` form.
 * A GitLab project in subgroups keeps the whole namespace as its owner ("group/subgroup"). A local
 * path, a file URL or anything that does not read cleanly gives null.
 */
export function parseRemoteUrl(url: string): Repository | null {
  let host: string;
  let pathname: string;
  const scheme = SCHEME.exec(url);
  if (scheme !== null) {
    if (!/^(?:https?|ssh|git|git\+ssh|ssh\+git)$/i.test(scheme[1] ?? "")) return null;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    host = parsed.hostname;
    try {
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else {
    const scp = SCP_LIKE.exec(url);
    if (scp === null) return null;
    host = scp[1] ?? "";
    pathname = scp[2] ?? "";
  }
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!HOST.test(host)) return null;
  const segments = pathname
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter((segment) => segment !== "");
  if (segments.length < 2 || !segments.every((segment) => SEGMENT.test(segment))) return null;
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  const name = segments.at(-1) ?? "";
  return { host, owner: segments.slice(0, -1).join("/"), name };
}
