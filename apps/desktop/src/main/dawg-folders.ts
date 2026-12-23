/**
 * Phase 6, milestone 4 (confinement review): the app never runs git, or any other program, in a
 * dawg's folders.
 *
 * A dawg's own sandboxed commands may write `.git` in its home (so `git init` and `git clone` work
 * there), and git runs commands that a repository's own config names (`core.fsmonitor`, diff and
 * merge drivers, textconv, filters) as whoever runs git. Run by the app, that is the person. So the
 * panes list a dawg's files without git, the Changes pane points to its Workspace (milestone 17),
 * and preview servers, worktrees and projects are refused there.
 *
 * Decided by the path, never by what a window says a session is: a folder is a dawg's when it is
 * inside `<data root>/dawgs`, by identity (the engine's test, through links and every other name).
 */
import { isDawgFolder } from "@dawg/engine";

/** Said where the app will not run a program in a dawg's folder. */
export const IN_A_DAWG_FOLDER = "Dawg Code runs no programs in a dawg's folder.";

/**
 * Milestone 17 (review): said when a dawg's folder is chosen for a coding session, which would run
 * git there as the person, and so what the dawg wrote in its copy's settings.
 */
export const NO_PROJECT_IN_A_DAWG_FOLDER =
  "That folder is a dawg's, so it does not open as a project: a coding session there would run its git settings as you. Look at its work in its Workspace, and bring a branch into your own repository.";

/** Whether a folder (best given through links) is in a dawg's, or is one. */
export type IsDawgFolder = (folder: string) => boolean;

/**
 * The test for `<dataRoot>/dawgs`: the engine's own (`isDawgFolder`), by identity, not spelling,
 * so a link, another case or `/System/Volumes/Data/…` leads to the same answer (milestone 17).
 */
export function dawgFolderTest(dataRoot: string): IsDawgFolder {
  return (folder) => isDawgFolder(dataRoot, folder);
}
