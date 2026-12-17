/**
 * Phase 6, milestone 4 (confinement review): the app never runs git, or any other program, in a
 * dawg's folders.
 *
 * A dawg's own sandboxed commands may write `.git` in its home (so `git init` and `git clone` work
 * there), and git runs commands that a repository's own config names (`core.fsmonitor`, diff and
 * merge drivers, textconv, filters) as whoever runs git. Run by the app, that is the person. So the
 * panes list a dawg's files without git, the Changes pane waits for milestone 17, and preview
 * servers and worktrees are refused there.
 *
 * Decided by the path, never by what a window says a session is: a folder is a dawg's when it is
 * inside `<data root>/dawgs`, through links.
 */
import { realpathSync } from "node:fs";
import path from "node:path";

/** Said where the app will not run a program in a dawg's folder. */
export const IN_A_DAWG_FOLDER = "dawg-code runs no programs in a dawg's folder.";

/**
 * Milestone 17 (review): said when a dawg's folder is chosen for a coding session, which would run
 * git there as the person, and so what the dawg wrote in its copy's settings.
 */
export const NO_PROJECT_IN_A_DAWG_FOLDER =
  "That folder is a dawg's, so it does not open as a project: a coding session there would run its git settings as you. Look at its work in its Workspace, and bring a branch into your own repository.";

/** Whether a folder (best given through links) is in a dawg's, or is one. */
export type IsDawgFolder = (folder: string) => boolean;

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function realOrResolved(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return path.resolve(folder);
  }
}

/** The test for `<dataRoot>/dawgs`, by its path as written and through links. */
export function dawgFolderTest(dataRoot: string): IsDawgFolder {
  const dawgs = path.resolve(dataRoot, "dawgs");
  return (folder) => {
    const resolved = path.resolve(folder);
    if (isInside(resolved, dawgs)) return true;
    // Read each time: the folder may be made, or linked, after the app starts.
    return isInside(realOrResolved(resolved), realOrResolved(dawgs));
  };
}
