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
import { realpathSync } from "node:fs";
import path from "node:path";
import { RuntimeError } from "../runtime/errors.ts";
import { DAWGS_DIR } from "./store.ts";
import { WORKSPACE } from "./words.ts";

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The folder as it is, or as written when it is not there yet. */
function realOrResolved(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return path.resolve(folder);
  }
}

/** Whether a folder is in a dawg's, or is one: inside `<dataRoot>/dawgs`, through links. */
export function isDawgFolder(dataRoot: string, folder: string): boolean {
  const dawgs = path.resolve(dataRoot, DAWGS_DIR);
  const resolved = path.resolve(folder);
  if (isInside(resolved, dawgs)) return true;
  // Read each time: the folder may be made, or linked, after the engine starts.
  return isInside(realOrResolved(resolved).toLowerCase(), realOrResolved(dawgs).toLowerCase());
}

/** Refuses a coding session's folder, or a folder added to one, that is a dawg's. */
export function refuseDawgFolders(dataRoot: string, folders: readonly string[]): void {
  for (const folder of folders) {
    if (isDawgFolder(dataRoot, folder)) {
      throw new RuntimeError("InvalidParams", WORKSPACE.noCodingSession(folder));
    }
  }
}
