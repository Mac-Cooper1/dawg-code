/**
 * What git says about the session's folder: whether it is in a repository, the branch checked
 * out, and the repository its `origin` remote names (the status line's `workspace.repo`). Only
 * read-only questions, with optional locks off, as the session's environment asks them
 * (../runtime/environment.ts).
 */
import path from "node:path";
import type { Repository } from "@dawg/protocol";
import { gitSettingsEnv } from "../sandbox/own-git.ts";
import type { ProcessRunner } from "./run.ts";

export interface GitState {
  /** False outside a repository (or when git could not run). */
  inRepository: boolean;
  /** The branch checked out; null on a detached HEAD or outside a repository. */
  branch: string | null;
  repo: Repository | null;
  /**
   * Added (round 8): the name git gives the linked worktree the folder is in (`git worktree add`),
   * the status line's `workspace.git_worktree`; null in the main working tree, outside a
   * repository, or when git could not say.
   */
  worktree: string | null;
  /**
   * Added (round 8 review): `origin` is an SSH address (`user@host:path` or `ssh://`), where a
   * host may be an alias (`gitlab.com-work`), so a GitLab page on another host may still be its.
   */
  originSsh?: boolean;
  /** Why git could not run at all, or null. */
  problem: string | null;
}

export const GIT_TIMEOUT_MS = 5000;

/**
 * The environment git and gh run in: never a prompt, a pager, colour or an optional lock. What is
 * asked here (a branch, a remote's address, where the repository is) runs no program of the
 * repository's, so it needs no sandbox (../sandbox/own-git.ts), which gh could not work in; the
 * settings that keep git from a file watcher or a folder that only looks like a repository reach
 * gh's own git too.
 */
export function quietEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    ...env,
    ...gitSettingsEnv(env),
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
  const [head, origin, dirs] = await Promise.all([
    input.run(input.git, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      ...options,
      maxBytes: 4096,
    }),
    input.run(input.git, ["remote", "get-url", "origin"], { ...options, maxBytes: 16 * 1024 }),
    // Round 8: the repository's own folder and the one its worktrees share (`linkedWorktree` below).
    input.run(input.git, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], {
      ...options,
      maxBytes: 16 * 1024,
    }),
  ]);
  if (head.startError !== null) {
    return {
      inRepository: false,
      branch: null,
      repo: null,
      worktree: null,
      problem: `git could not run (${head.startError}).`,
    };
  }
  if (head.timedOut) {
    return {
      inRepository: false,
      branch: null,
      repo: null,
      worktree: null,
      problem: "git did not answer in time.",
    };
  }
  // 0: a branch; 1: a detached HEAD; anything else (128): not a repository.
  if (head.exitCode !== 0 && head.exitCode !== 1) {
    return { inRepository: false, branch: null, repo: null, worktree: null, problem: null };
  }
  const branch = head.exitCode === 0 ? head.stdout.trim() || null : null;
  const repo = origin.exitCode === 0 ? parseRemoteUrl(origin.stdout.trim()) : null;
  const worktree = dirs.exitCode === 0 ? linkedWorktree(dirs.stdout) : null;
  return {
    inRepository: true,
    branch,
    repo,
    worktree,
    ...(repo !== null && isSshRemote(origin.stdout.trim()) ? { originSsh: true } : {}),
    problem: null,
  };
}

/** An SSH remote: git's `user@host:path` form, or an `ssh://` (or `git+ssh://`) URL. */
export function isSshRemote(url: string): boolean {
  const scheme = SCHEME.exec(url);
  if (scheme !== null) return /^(?:ssh|git\+ssh|ssh\+git)$/i.test(scheme[1] ?? "");
  return SCP_LIKE.test(url);
}

/**
 * The linked worktree's name from `git rev-parse --git-dir --git-common-dir`: in a worktree made
 * with `git worktree add`, git keeps its own folder at `<common>/worktrees/<name>`, and that
 * name is what `git worktree` commands call it. In the main working tree (and in a submodule) the
 * two folders are the same, so there is none. Anything else in the answer gives null.
 */
export function linkedWorktree(stdout: string): string | null {
  const lines = stdout.split("\n").filter((line) => line !== "");
  if (lines.length !== 2) return null;
  const [gitDir = "", commonDir = ""] = lines;
  if (!path.isAbsolute(gitDir) || !path.isAbsolute(commonDir)) return null;
  const own = path.resolve(gitDir);
  const common = path.resolve(commonDir);
  if (own === common || path.dirname(own) !== path.join(common, "worktrees")) return null;
  const name = path.basename(own);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a name with them is not shown.
  return name === "" || /[\u0000-\u001f\u007f]/.test(name) ? null : name;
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
