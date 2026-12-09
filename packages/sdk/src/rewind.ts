/**
 * Added (round 8 review fix): what `rewindFiles()` checks before it lets the engine write.
 *
 * A checkpoint's saved bytes go back to the paths dawg's file tools wrote. Since then, anything
 * in the project (a shell command, another program) may have changed a file, or put a symbolic
 * link where a file or one of its folders was, so writing the bytes back would land outside the
 * project. Rewinding refuses all of it at once: a file changed since dawg's tools last wrote it,
 * a path that is no longer a plain file, or a folder on its way that is now a link. Nothing is
 * written then, and the error names the files. The engine checks for changes again when it
 * writes (the library never asks it to overwrite them).
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { RestoreStep } from "@dawg/protocol";

export interface RewindProblem {
  path: string;
  why: string;
}

/** Files named in one error at most; the rest are counted. */
const MAX_NAMED = 20;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** A working folder of the session, and where it really was when the session opened. */
export interface WorkingFolder {
  path: string;
  real: string;
}

/** The session's working folders with their real paths now; one that cannot be found is left out. */
export async function workingFolders(paths: readonly string[]): Promise<WorkingFolder[]> {
  const unique = [...new Set(paths.filter((p) => p !== "").map((p) => path.resolve(p)))];
  const found = await Promise.all(
    unique.map(async (folder) => {
      const real = await realpath(folder).catch(() => null);
      return real === null ? null : { path: folder, real };
    }),
  );
  return found.filter((folder): folder is WorkingFolder => folder !== null);
}

function within(dir: string, base: string): boolean {
  return dir.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

/**
 * What stands in the way of restoring `steps`. `folders` are the session's working folders, as
 * they were when this query opened it. A file in one is checked against the outermost that holds
 * it: no folder between that one and the file may be a link, and that folder must still lead
 * where it did when the query opened. Review fix: a working folder nested in another (an
 * additional directory inside the project) vouches for nothing above it, since a link put there
 * before a resumed query opened looks the same as one that was always there. For a file in none,
 * only the folders on the way to a working folder (such as `/var` or `/tmp` on macOS) may be
 * links, since that is how the person reached them.
 */
export async function rewindProblems(
  steps: readonly RestoreStep[],
  folders: readonly WorkingFolder[],
): Promise<RewindProblem[]> {
  const onTheWay = (dir: string) =>
    folders.some((folder) => folder.path === dir || within(folder.path, dir));
  const problems: RewindProblem[] = [];
  for (const step of steps) {
    if (step.changedOutside) {
      problems.push({ path: step.path, why: "changed since dawg's file tools last wrote it" });
      continue;
    }
    const file = path.resolve(step.path);
    const home = folders
      .filter((folder) => within(file, folder.path))
      .sort((a, b) => a.path.length - b.path.length)[0];
    let why = await pathProblem(file);
    if (why === null && home !== undefined) {
      const real = await realpath(home.path).catch(() => null);
      if (real !== home.real) why = `its working folder ${home.path} leads somewhere else now`;
    }
    why ??= await folderProblem(
      file,
      home === undefined ? onTheWay : (dir: string) => dir === home.path,
    );
    if (why !== null) problems.push({ path: step.path, why });
  }
  return problems;
}

/** Whether the path itself is something other than a plain file (absent is fine). */
async function pathProblem(file: string): Promise<string | null> {
  try {
    const info = await lstat(file);
    if (info.isFile()) return null;
    return info.isSymbolicLink() ? "a symbolic link now" : "no longer a plain file";
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    return code === "ENOTDIR" ? "one of its folders is a file now" : "it cannot be checked";
  }
}

/** Whether a folder between the path and where `stop` says is a link, or not a folder. */
async function folderProblem(file: string, stop: (dir: string) => boolean): Promise<string | null> {
  let dir = path.dirname(file);
  while (!stop(dir)) {
    try {
      const info = await lstat(dir);
      if (info.isSymbolicLink()) return `its folder ${dir} is a symbolic link now`;
      if (!info.isDirectory()) return `${dir} is not a folder now`;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") return `its folder ${dir} cannot be checked`;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** The sentence `rewindFiles()` answers with when it wrote nothing. */
export function rewindRefusal(problems: readonly RewindProblem[]): string {
  const named = problems.slice(0, MAX_NAMED).map((p) => `${p.path} (${p.why})`);
  const more = problems.length - named.length;
  return `Nothing was rewound, since these files are not as dawg left them: ${named.join("; ")}${
    more > 0 ? `; and ${more} more` : ""
  }. Put them back as they were, or restore them by hand.`;
}
