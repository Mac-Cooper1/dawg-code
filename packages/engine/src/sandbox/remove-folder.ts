/**
 * Removes a folder a sandboxed command may have written in, and nothing outside it.
 *
 * A command can leave something running, which goes on writing wherever its sandbox lets it. A
 * removal looks at a name and then opens it by its path: a folder swapped for a link between the two
 * leads it to where the link says, and dawg-code's own removal was held by no sandbox. So a command
 * that could not touch a file of the person's had dawg-code remove it. Measured on macOS 15.7, with
 * something swapping folders for links meanwhile: `rm` of node:fs/promises removed files outside in
 * 6 races of 10, `/bin/rm -rf` and `find -delete` in nearly every one. (`rmSync` in none: it opens
 * each folder from the one it is in. But it holds the whole process up, and a command may have left
 * a great deal.)
 *
 * So the removal is held as the command was. On a Mac it runs in a sandbox of its own that may change
 * this one folder, whatever a link says: the system refuses the rest, and no race is left to win. On
 * Linux `rm` opens each folder from the one it is in and follows no link, which is enough.
 *
 * Use it for every folder a sandboxed command, or a program git starts for dawg-code, can write in
 * (remove-folder.test.ts keeps the list of other removals, and why each may be plain).
 */
import { spawn } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** The folder is a parameter, so no name is ever read as part of these rules. */
const PROFILE = [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  "(deny file-write*)",
  '(allow file-write* (subpath (param "FOLDER")))',
].join("\n");

export interface RemoveOptions {
  /** Nothing waits for it: dawg-code may end meanwhile, and the removal goes on without it. */
  background?: boolean;
}

/**
 * Removes `name`, a path inside `parent`, with all that is in it. `parent` is a folder no command can
 * move or put a link in the place of; `name` is never followed: a link there is removed itself, and
 * where one is on the way to it, nothing is. Whether it is gone; it never throws.
 */
export async function removeFolder(
  parent: string,
  name: string,
  options: RemoveOptions = {},
): Promise<boolean> {
  const folder = await inside(parent, name);
  if (folder === null) return true;
  const remove = ["/bin/rm", "-rf", "--", folder];
  await ended(
    process.platform === "darwin"
      ? [SANDBOX_EXEC, "-D", `FOLDER=${folder}`, "-p", PROFILE, ...remove]
      : remove,
    options,
  );
  return lstat(folder).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR",
  );
}

/**
 * As `removeFolder`, but leaves the folder, with its file `keep` and nothing else: for a folder whose
 * note says that it may go (./left-behind.ts), so that a removal cut short can be finished later. On
 * a Mac only. Whether that is all that is left.
 */
export async function emptyFolder(
  parent: string,
  name: string,
  keep: string,
  options: RemoveOptions = {},
): Promise<boolean> {
  const folder = await inside(parent, name);
  if (folder === null || process.platform !== "darwin") return false;
  const kept = ["-D", `KEPT=${path.join(folder, keep)}`];
  const rules = `${PROFILE}\n(deny file-write* (literal (param "KEPT")))`;
  const remove = ["/bin/rm", "-rf", "--", folder];
  await ended([SANDBOX_EXEC, "-D", `FOLDER=${folder}`, ...kept, "-p", rules, ...remove], options);
  const left = await readdir(folder).catch(() => null);
  return left?.length === 1 && left[0] === keep;
}

/** The path of `name` inside `parent`'s real one, unfollowed; null when there is no `parent`. */
async function inside(parent: string, name: string): Promise<string | null> {
  const root = await realpath(parent).catch(() => null);
  if (root === null) return null;
  const folder = path.resolve(root, name);
  if (!folder.startsWith(root === path.sep ? root : root + path.sep) || folder === root) {
    throw new Error(`${name} is not inside ${parent}.`);
  }
  return folder;
}

/** Runs a program to its end, whatever that is. It has no say in anything but what it removes. */
function ended([file, ...args]: string[], options: RemoveOptions): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(file as string, args, {
      cwd: "/",
      stdio: "ignore",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    });
    if (options.background === true) child.unref();
    child.once("error", () => resolve());
    child.once("close", () => resolve());
  });
}
