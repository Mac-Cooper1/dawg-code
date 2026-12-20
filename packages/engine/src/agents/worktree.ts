/**
 * Isolation (`isolation: "worktree"`): a subagent that works in a git worktree of its own, so its
 * file changes stay apart from the person's checkout until someone merges them.
 *
 * The engine makes the worktree itself, rather than asking its client:
 * - the command-line tool has no worktree service, and a headless run has nobody to ask;
 * - the agent runs inside the engine, which already runs git for the session's context;
 * - one implementation behaves the same in the app and on the command line.
 * It follows the app's layout for session worktrees (apps/desktop/src/main/workspace), so the
 * app's Changes pane and cleanup recognise it: `<repository>/.dawg/worktrees/<name>` on a new
 * branch `dawg/<name>` from the current commit, kept out of git by `info/exclude`.
 *
 * When the agent ends, a worktree with no changes (nothing uncommitted, no new commits) is
 * removed with its branch, as Claude Code documents; one with changes is kept, and the parent is
 * told where.
 *
 * Added (Phase 4, round 4): WorktreeCreate hooks replace git when there are any (../hooks/
 * worktree.ts). The worktree is then the path the hook returned, the agent works at its top, and
 * it is always kept when the agent ends ("Claude Code keeps the worktree your WorktreeCreate hook
 * made for it and doesn't run your WorktreeRemove hook").
 *
 * Sandbox review (2026-12-17): nobody is asked before any of this, so its questions run in
 * dawg-code's own sandbox for git (../sandbox/own-git.ts), and so does making and removing the
 * worktree while the session's commands are sandboxed (`confined`): the repository's hooks and
 * filters then run, but reach no network and write only the repository's folder and the worktree.
 * One that needs more (git-lfs with a file to download) fails there: nothing is left of the worktree,
 * and the error is a `WorktreeHeldError`, for which the manager asks the person to let it be made
 * outside.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { hookWorktreePath, type WorktreeGuard, type WorktreeHooks } from "../hooks/worktree.ts";
import { changeGit, type GitCommand, READ_GIT_ENV, withReadGit } from "../sandbox/own-git.ts";
import { removeFolder } from "../sandbox/remove-folder.ts";
import { keepOutOfGit } from "./worktree-exclude.ts";

export interface AgentWorktree {
  /** The worktree's root (absolute). */
  path: string;
  branch: string;
  /** Where the agent works: the same folder inside the worktree as the parent's in its checkout. */
  cwd: string;
  /** The repository's top folder, where git commands about the worktree run. */
  top: string;
  /** The commit it started from. */
  base: string;
  /** Added (round 4): a WorktreeCreate hook made it; `branch` and `base` may be empty. */
  byHook?: boolean;
}

const GIT_TIMEOUT_MS = 10 * 60_000;

function run({ file, args }: GitCommand, cwd: string, env: object): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...env },
      },
      (error, stdout, stderr) => {
        if (error) {
          const said = String(stderr).trim().split("\n")[0] ?? "";
          reject(new Error(said === "" ? error.message : said));
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}

/** A question to git. */
async function git(args: string[], cwd: string): Promise<string> {
  return withReadGit(args, cwd, (command) => run(command, cwd, READ_GIT_ENV));
}

/**
 * A change by git in the repository at `top`: in dawg-code's own sandbox when `confined`, with the
 * repository's folder and `root` open to it.
 */
async function change(
  args: string[],
  top: string,
  root: string,
  confined: boolean,
): Promise<string> {
  const within = confined
    ? {
        writes: [root],
        commonDir: path.resolve(top, (await git(["rev-parse", "--git-common-dir"], top)).trim()),
      }
    : null;
  const command = await changeGit(args, within);
  return run(command, top, {}).finally(command.done);
}

/**
 * The worktree could not be made in the sandbox; outside it, it might be. The message says why, for
 * the person and for the model. Nothing of it is left.
 */
export class WorktreeHeldError extends Error {
  override name = "WorktreeHeldError";
}

function heldBySandbox(said: string): WorktreeHeldError {
  return new WorktreeHeldError(
    `Git could not finish the agent's worktree in the sandbox, so nothing of it was kept. A filter or hook of this repository probably needs what the sandbox keeps from it, such as the network: git-lfs does, for files that are not downloaded yet. Git said: ${said.replace(/([^.!?])$/, "$1.")}`,
  );
}

/** Takes away what a failed `git worktree add` left: the folder, git's record of it, the branch. */
async function undo(top: string, root: string, branch: string, confined: boolean): Promise<void> {
  const quietly = (args: string[]) => change(args, top, root, confined).catch(() => "");
  const remove = ["worktree", "remove", "--force", root];
  await quietly(remove);
  // A command of the project's may be writing in it meanwhile (../sandbox/remove-folder.ts).
  await removeFolder(top, path.relative(top, root));
  // Git may refuse a folder that was half made, and takes its record away once it is gone. Not
  // `git worktree prune`: that forgets the person's own on a disk that is not plugged in, too.
  await quietly(remove);
  await quietly(["branch", "-D", branch]);
}

/**
 * Makes a worktree named `name` for an agent whose parent works in `cwd`. Throws an error with a
 * sentence for the model when `cwd` is not in a git repository or git refuses, a `WorktreeHeldError`
 * when the sandbox may be why; then nothing is left of it. With `hooks`, the parent session's
 * WorktreeCreate hooks make it instead when there are any.
 */
export async function createAgentWorktree(
  cwd: string,
  name: string,
  hooks?: WorktreeHooks | null,
  /** Added (round 5, review): the folders a hook's worktree may not be. */
  guard?: WorktreeGuard,
  /** Added (sandbox review): the session's commands are sandboxed, so git here is too. */
  confined = false,
): Promise<AgentWorktree> {
  if (hooks != null) {
    const made = await hookWorktreePath(hooks, {
      cwd,
      name,
      turnId: null,
      ...(guard === undefined ? {} : { guard }),
    });
    if (made !== null) {
      // Its branch, when the hook made a git checkout; nothing else is known about it.
      const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], made).catch(() => ""))
        .trim()
        .replace(/^HEAD$/, "");
      return { path: made, branch, cwd: made, top: made, base: "", byHook: true };
    }
  }
  let top: string;
  try {
    top = (await git(["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch {
    throw new Error(
      "isolation: worktree needs a git repository, and the working directory is not in one.",
    );
  }
  const base = (await git(["rev-parse", "HEAD"], top)).trim();
  const branch = `dawg/${name}`;
  const taken = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], top).then(
    () => true,
    () => false,
  );
  if (taken) throw new Error(`a branch named ${branch} already exists.`);
  const common = (await git(["rev-parse", "--git-common-dir"], top)).trim();
  const root = path.join(await keepOutOfGit(top, path.resolve(top, common)), name);
  // Not ours to clear away below.
  if (await lstat(root).catch(() => null)) throw new Error(`${root} already exists.`);
  try {
    await change(["worktree", "add", "--quiet", "-b", branch, root, base], top, root, confined);
  } catch (error) {
    await undo(top, root, branch, confined);
    if (confined) throw heldBySandbox((error as Error).message);
    throw error;
  }
  const inner = path.relative(top, cwd);
  const agentCwd = inner === "" || inner.startsWith("..") ? root : path.join(root, inner);
  await mkdir(agentCwd, { recursive: true });
  return { path: root, branch, cwd: agentCwd, top, base };
}

/**
 * Removes the worktree and its branch when the agent left nothing in it. Returns whether it was
 * kept, and a short summary of what it holds.
 */
export async function finishAgentWorktree(
  worktree: AgentWorktree,
  /** Added (sandbox review): as for `createAgentWorktree`. */
  confined = false,
): Promise<{ kept: boolean; summary: string }> {
  if (worktree.byHook === true) {
    return {
      kept: true,
      summary: "what the agent left (a WorktreeCreate hook made it, so dawg leaves it in place)",
    };
  }
  try {
    const status = (await git(["status", "--porcelain"], worktree.path)).trim();
    const commits = (await git(["rev-list", "--count", `${worktree.base}..HEAD`], worktree.path))
      .trim()
      .replace(/\D/g, "");
    const changed = status === "" ? 0 : status.split("\n").length;
    const committed = Number(commits || "0");
    if (changed === 0 && committed === 0) {
      const { path: root, top } = worktree;
      await change(["worktree", "remove", "--force", root], top, root, confined);
      await change(["branch", "-D", worktree.branch], top, root, confined).catch(() => "");
      return { kept: false, summary: "no changes" };
    }
    const parts = [
      changed > 0 ? `${changed} changed ${changed === 1 ? "file" : "files"} not committed` : "",
      committed > 0 ? `${committed} new ${committed === 1 ? "commit" : "commits"}` : "",
    ].filter((part) => part !== "");
    return { kept: true, summary: parts.join(" and ") };
  } catch {
    // Anything unclear keeps the worktree: removing it could lose work.
    return { kept: true, summary: "its state could not be read" };
  }
}
