/**
 * Added (Phase 4, round 4): a worktree made by WorktreeCreate hooks instead of git
 * (code.claude.com/docs/en/hooks, "WorktreeCreate output"), with the path checks the reference
 * describes:
 *
 * - a relative path is resolved against the directory the hook ran in, `.` and `..` collapsed;
 * - an absolute path with `.` or `..` segments is refused;
 * - a path that passes through a symbolic link below the repository's top folder is refused
 *   ("A symlink committed to the repository could redirect the worktree outside it");
 * - the result must be a directory.
 *
 * Added (round 5, review): a hook's folder may later be removed by its WorktreeRemove hooks, so
 * folders that hold other things are refused, for subagent and app worktrees alike: `/`, the home
 * folder and its parents, the project folder and its parents (a folder inside the project, such
 * as `<project>/.worktrees/x`, is fine), the data root and its parents, and anything inside a
 * `.git` folder. They are compared where they really lead.
 *
 * Each refusal names the rejected component.
 */
import { execFile } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { READ_GIT_ENV, withReadGit } from "../sandbox/own-git.ts";
import type { SessionHooks } from "./session-hooks.ts";

export type WorktreeHooks = Pick<SessionHooks, "worktreeCreate">;

/**
 * Added (round 5, review): the folders a hook's worktree may not be. Each is optional; the home
 * folder defaults to the process's.
 */
export interface WorktreeGuard {
  homeDir?: string;
  /** The project the worktree is for (the session's, or the app's project folder). */
  projectDir?: string;
  /** dawg's data root. */
  storeRoot?: string;
}

/** `child` is `parent` or inside it. */
function within(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function realOr(p: string): Promise<string> {
  return realpath(p).catch(() => path.resolve(p));
}

/** Why `real` (a real, existing folder) cannot be a hook's worktree; null when it can. */
async function refusal(
  real: string,
  shown: string,
  cwd: string,
  top: string | null,
  guard: WorktreeGuard,
): Promise<string | null> {
  const say = (what: string) =>
    `The WorktreeCreate hook's path ${shown} is ${what}; a worktree must be a folder of its own.`;
  if (path.dirname(real) === real) return say("the top of the file system");
  if (real.split(path.sep).includes(".git")) return say("inside a .git folder");
  const home = await realOr(guard.homeDir ?? homedir());
  if (within(home, real)) return say("the home folder or one of its parents");
  const projects = [cwd, top, guard.projectDir].filter((p): p is string => p != null);
  for (const project of projects) {
    if (within(await realOr(project), real)) return say("the project folder or one of its parents");
  }
  if (guard.storeRoot !== undefined && within(await realOr(guard.storeRoot), real)) {
    return say("dawg's data folder or one of its parents");
  }
  return null;
}

/** The repository's top folder for `cwd`, or null when it is not in a git repository. */
function repositoryTop(cwd: string): Promise<string | null> {
  const env = { ...process.env, ...READ_GIT_ENV };
  return withReadGit(
    ["rev-parse", "--show-toplevel"],
    cwd,
    ({ file, args }) =>
      new Promise((resolve) => {
        execFile(file, args, { cwd, env, timeout: 30_000 }, (error, out) => {
          const top = String(out ?? "").trim();
          resolve(error || top === "" ? null : top);
        });
      }),
  );
}

/** `raw` as the worktree's absolute path; throws with a sentence naming what was refused. */
export async function checkedWorktreePath(
  raw: string,
  cwd: string,
  guard: WorktreeGuard = {},
): Promise<string> {
  const trimmed = raw.trim();
  if (path.isAbsolute(trimmed)) {
    const bad = trimmed.split(/[\\/]+/).find((part) => part === "." || part === "..");
    if (bad !== undefined) {
      throw new Error(
        `The WorktreeCreate hook returned ${trimmed}, which has a "${bad}" segment; return a normalized absolute path.`,
      );
    }
  }
  const resolved = path.resolve(cwd, trimmed);
  const top = await repositoryTop(cwd);
  if (top !== null) {
    const relative = path.relative(top, resolved);
    if (relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)) {
      let at = top;
      for (const part of relative.split(path.sep)) {
        at = path.join(at, part);
        const info = await lstat(at).catch(() => null);
        if (info?.isSymbolicLink()) {
          throw new Error(
            `The WorktreeCreate hook's path ${resolved} passes through the symbolic link ${at} inside the repository.`,
          );
        }
      }
    }
  }
  const info = await stat(resolved).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw new Error(
      `The WorktreeCreate hook's path ${resolved} is not a directory dawg can enter.`,
    );
  }
  const refused = await refusal(await realOr(resolved), resolved, cwd, top, guard);
  if (refused !== null) throw new Error(refused);
  return resolved;
}

/**
 * Asks the WorktreeCreate hooks for a worktree named `name`. Null when no hook runs (git makes
 * it); the checked path when one made it. Throws with a sentence for the model when a hook failed,
 * gave no path, or gave one the checks refuse: the creation fails, as documented.
 */
export async function hookWorktreePath(
  hooks: WorktreeHooks,
  request: {
    cwd: string;
    name: string;
    turnId: string | null;
    signal?: AbortSignal;
    /** Added (round 5, review): the folders it may not be. */
    guard?: WorktreeGuard;
  },
): Promise<string | null> {
  const made = await hooks.worktreeCreate({
    name: request.name,
    turnId: request.turnId,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  if (made === null) return null;
  if ("error" in made) throw new Error(made.error);
  return checkedWorktreePath(made.path, request.cwd, request.guard);
}
