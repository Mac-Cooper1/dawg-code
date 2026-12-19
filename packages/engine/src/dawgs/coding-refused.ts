/**
 * No coding session in a dawg's folder (Phase 6, milestone 17, review). A dawg's commands write the
 * `.git` of its copies and repositories in its home, and git runs what a repository's config and
 * attributes name (`core.fsmonitor`, filters, hooks) as whoever runs it. A coding session runs
 * git where it works (its facts, its worktrees, its tools), as the person and outside any
 * sandbox. So the engine starts, resumes, forks or widens none there, whoever asks: the app, the
 * command line or the library. The app's folder picker says the same (main/dawg-folders.ts).
 *
 * Decided by the path, as main decides: a folder is a dawg's when it is inside
 * `<data root>/dawgs`, through links.
 */
import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { EnvironmentInput } from "../runtime/environment.ts";
import { RuntimeError } from "../runtime/errors.ts";
import { DAWGS_DIR } from "./store.ts";
import { WORKSPACE } from "./words.ts";

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** A folder by what it is on its disk, not how it is spelled; null when it is not there. */
function identity(folder: string): string | null {
  try {
    const info = statSync(folder);
    return info.isDirectory() ? `${info.dev}:${info.ino}` : null;
  } catch {
    return null;
  }
}

/** The nearest folder on the way to `folder` that is there, `folder` itself included. */
function nearestThere(folder: string): string {
  let at = path.resolve(folder);
  for (;;) {
    if (lstatSync(at, { throwIfNoEntry: false }) !== undefined) return at;
    const up = path.dirname(at);
    if (up === at) return at;
    at = up;
  }
}

/**
 * Whether a folder is in a dawg's, or is one: inside `<dataRoot>/dawgs`. Decided by identity, not
 * spelling (second look): a Mac reaches one folder by many names (another case, another
 * normalization, a link, `/System/Volumes/Data/…`), so the folder's real path is walked up to `/`
 * and each level compared, by device and inode, with the dawgs' folder. A folder not there yet is
 * judged by the nearest one that is. Read each time: the dawgs' folder may be made, or moved, after
 * the process starts.
 */
export function isDawgFolder(dataRoot: string, folder: string): boolean {
  const dawgs = path.resolve(dataRoot, DAWGS_DIR);
  if (isInside(path.resolve(folder), dawgs)) return true;
  const target = identity(dawgs);
  if (target === null) return false;
  let at: string;
  try {
    at = realpathSync.native(nearestThere(folder));
  } catch {
    return false;
  }
  for (;;) {
    if (identity(at) === target) return true;
    const up = path.dirname(at);
    if (up === at) return false;
    at = up;
  }
}

/** Refuses a coding session's folder, or a folder added to one, that is a dawg's. */
export function refuseDawgFolders(dataRoot: string, folders: readonly string[]): void {
  for (const folder of folders) {
    if (isDawgFolder(dataRoot, folder)) {
      throw new RuntimeError("InvalidParams", WORKSPACE.noCodingSession(folder));
    }
  }
}

/**
 * The engine's way of gathering a session's facts, asking git nothing about a dawg's folder,
 * whoever asks: a session's start, a subagent's, a folder a command moved into.
 */
export function withoutGitIn<T>(
  dataRoot: string,
  gather: (input: EnvironmentInput) => T,
): (input: EnvironmentInput) => T {
  return (input) => gather(isDawgFolder(dataRoot, input.cwd) ? { ...input, git: false } : input);
}
