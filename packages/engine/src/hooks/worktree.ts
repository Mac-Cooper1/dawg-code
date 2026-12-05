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
 * Each refusal names the rejected component.
 */
import { execFile } from "node:child_process";
import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import type { SessionHooks } from "./session-hooks.ts";

export type WorktreeHooks = Pick<SessionHooks, "worktreeCreate">;

/** The repository's top folder for `cwd`, or null when it is not in a git repository. */
function repositoryTop(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 30_000 }, (error, out) => {
      const top = String(out ?? "").trim();
      resolve(error || top === "" ? null : top);
    });
  });
}

/** `raw` as the worktree's absolute path; throws with a sentence naming what was refused. */
export async function checkedWorktreePath(raw: string, cwd: string): Promise<string> {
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
  return resolved;
}

/**
 * Asks the WorktreeCreate hooks for a worktree named `name`. Null when no hook runs (git makes
 * it); the checked path when one made it. Throws with a sentence for the model when a hook failed,
 * gave no path, or gave one the checks refuse: the creation fails, as documented.
 */
export async function hookWorktreePath(
  hooks: WorktreeHooks,
  request: { cwd: string; name: string; turnId: string | null; signal?: AbortSignal },
): Promise<string | null> {
  const made = await hooks.worktreeCreate({
    name: request.name,
    turnId: request.turnId,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  if (made === null) return null;
  if ("error" in made) throw new Error(made.error);
  return checkedWorktreePath(made.path, request.cwd);
}
