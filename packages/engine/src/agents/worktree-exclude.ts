/**
 * Where a repository's worktrees for agents and sessions go, `<repository>/.dawg/worktrees`, and
 * keeping them out of what its `git status` lists. Shared with the app's main process, which makes
 * the sessions' (`@dawg/engine/worktree-exclude`), so only Node is imported.
 *
 * Both are done as the person, in folders a sandboxed command may have written, so no link is
 * followed (sandbox review, 2026-12-17): one at `.git/info/exclude` had a line added to whatever
 * file it led to, and one at `.dawg/worktrees` would have had the worktree made somewhere else.
 */
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";

const PLAIN = constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** Far more than a list of patterns is. */
const MAX_BYTES = 1024 * 1024;

/** Makes the folder unless something is there; whether a real folder is there now, not a link. */
async function realFolder(dir: string): Promise<boolean> {
  await mkdir(dir).catch(() => {});
  const info = await lstat(dir).catch(() => null);
  return info?.isDirectory() === true;
}

/** Adds `lines` to a plain file unless its line `has` is there. False when it is not one. */
async function addTo(file: string, has: string, lines: string): Promise<boolean> {
  const flags = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | PLAIN;
  const handle = await open(file, flags, 0o644).catch(() => null);
  if (handle === null) return false;
  try {
    const info = await handle.stat();
    // A second name for a file elsewhere (a hard link) is no more the repository's own than a link.
    if (!info.isFile() || info.nlink > 1 || info.size > MAX_BYTES) return false;
    const current = await handle.readFile("utf8");
    if (current.split(/\r?\n/).some((line) => line.trim() === has)) return true;
    await handle.appendFile(
      `${current === "" || current.endsWith("\n") ? "" : "\n"}${lines}`,
      "utf8",
    );
    return true;
  } finally {
    await handle.close();
  }
}

/**
 * Makes `<project>/.dawg/worktrees` and has git leave it out, with a line in the repository's
 * `info/exclude`, or, where that is no plain file of the repository's own, with a `.gitignore` in
 * the folder itself. Gives the folder. `commonDir` is the repository's git folder; `prefix`, where
 * `project` is in it ("" at its top). Throws a sentence when the folder is not the project's.
 */
export async function keepOutOfGit(
  project: string,
  commonDir: string,
  prefix = "",
): Promise<string> {
  const own = path.join(project, ".dawg");
  const folder = path.join(own, "worktrees");
  for (const dir of [own, folder]) {
    if (!(await realFolder(dir))) {
      throw new Error(`${dir} is a link, or not a folder, so no worktree is made in it.`);
    }
  }

  const pattern = `/${prefix === "" ? "" : `${prefix}/`}.dawg/worktrees/`;
  const info = path.join(commonDir, "info");
  const listed =
    (await realFolder(info)) &&
    (await addTo(
      path.join(info, "exclude"),
      pattern,
      `# Worktrees dawg made for sessions\n${pattern}\n`,
    ));
  if (!listed) await addTo(path.join(folder, ".gitignore"), "*", "*\n");
  return folder;
}
