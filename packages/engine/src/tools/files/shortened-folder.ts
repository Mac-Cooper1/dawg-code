/**
 * A path that starts with the end of a working directory's own path.
 *
 * A model that is given a long working directory sometimes writes only the end of it. Two forms
 * were seen with a 4B model (docs/measurements/intel-laptop/wrong-paths.md):
 *
 *   - relative: `code/app/src/main.ts` in `/Users/kim/code/app`. A relative path already starts
 *     in the working directory, so this names `/Users/kim/code/app/code/app/src/main.ts`. Write
 *     made those folders and reported success, and the model took 22 calls to find the file.
 *   - absolute: `/app/src/main.ts`, where `/app` does not exist.
 *
 * Both most likely mean `src/main.ts` in the working directory. A path is still taken as written
 * when the folder it starts in is really there (`app/app` is an ordinary layout).
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { cleanToolPath } from "./paths.ts";

export interface ShortenedFolder {
  /** Whether the path as written was relative, or started at the root. */
  form: "relative" | "absolute";
  /** The working directory whose end the path starts with. */
  workingDirectory: string;
  /** How many of the path's first segments repeat that end. */
  count: number;
  /** The directory the path starts in as written (absolute). */
  startsIn: string;
  /** What is left of the path after that start; empty when the path is only the start. */
  rest: string[];
  /** The path with its start read as the working directory itself (absolute). */
  meant: string;
}

/**
 * The reading of `input` as a working directory's end plus a path inside it, or null when the
 * path does not start that way. Looks at the text of the paths only.
 *
 * `cwd` is where a relative path starts; `workingDirectories` are all of them, `cwd` included.
 * The longest repeated end wins, and `cwd` before the others.
 */
export function shortenedFolder(
  input: string,
  cwd: string,
  workingDirectories: readonly string[] = [cwd],
  home?: string,
): ShortenedFolder | null {
  if (path.sep !== "/") return null;
  const cleaned = cleanToolPath(input, home);
  const parts = cleaned.split("/").filter((part) => part !== "" && part !== ".");
  // A path that climbs with ".." is not guessed at.
  if (parts.length === 0 || parts.includes("..")) return null;
  const absolute = path.isAbsolute(cleaned);
  const directories = [cwd, ...workingDirectories.filter((dir) => dir !== cwd)].map((dir) =>
    path.resolve(dir),
  );
  if (absolute) {
    // An absolute path inside a working directory is as right as a path can be.
    const whole = `/${parts.join("/")}`;
    if (directories.some((dir) => whole === dir || whole.startsWith(`${dir}/`))) return null;
  }

  let best: { dir: string; count: number } | null = null;
  for (const dir of directories) {
    const own = dir.split("/").filter((part) => part !== "");
    for (let count = Math.min(own.length, parts.length); count > (best?.count ?? 0); count--) {
      const from = own.length - count;
      if (parts.slice(0, count).every((part, i) => part === own[from + i])) {
        best = { dir, count };
        break;
      }
    }
  }
  if (best === null) return null;
  const start = parts.slice(0, best.count);
  const rest = parts.slice(best.count);
  return {
    form: absolute ? "absolute" : "relative",
    workingDirectory: best.dir,
    count: best.count,
    startsIn: absolute ? path.join("/", ...start) : path.join(path.resolve(cwd), ...start),
    rest,
    meant: path.join(best.dir, ...rest),
  };
}

export interface Folders {
  /** The session's primary working directory (absolute). Relative paths resolve against it. */
  readonly cwd: string;
  /** `cwd` plus any added directories (absolute). */
  readonly workingDirectories: readonly string[];
}

/**
 * The reading above when the folder the path starts in is not there, so the path cannot be right
 * as written. Null when it is there, or when the path does not start with a working directory's
 * end.
 */
export async function shortenedFolderSlip(
  input: string,
  folders: Folders,
): Promise<ShortenedFolder | null> {
  const found = shortenedFolder(input, folders.cwd, folders.workingDirectories);
  if (found === null || (await isDirectory(found.startsIn))) return null;
  return found;
}

/**
 * Why a file should not be created at `input` as written, or null to create it. For a file that
 * does not exist at that path; one that exists is simply the file that was named.
 *
 * Creating it would also create the folder the path starts in, a second copy of the working
 * directory's end. That is refused, with the path that was most likely meant, and that path is
 * the only one the message spells out: a small model copies what it is shown. Giving the
 * absolute path, or making the folder first, is how to say that the folder is wanted.
 */
export async function newFileRefusal(input: string, folders: Folders): Promise<string | null> {
  const slip = await shortenedFolderSlip(input, folders);
  if (slip === null || slip.rest.length === 0) return null;
  if (slip.form === "relative" && slip.count === 1) {
    // One repeated name is also how a project gets a folder of its own name (a Python package,
    // `app/app`), and that folder is new once. It is a slip only when the rest of the path leads
    // into a folder the working directory already has.
    const first = slip.rest[0];
    if (slip.rest.length < 2 || first === undefined) return null;
    if (!(await isDirectory(path.join(slip.workingDirectory, first)))) return null;
  }
  const shown = cleanToolPath(input);
  if (slip.form === "absolute") {
    return [
      `Nothing was written. ${slip.startsIn} does not exist: "${shown}" begins with the end of the working directory's own path, with the start of it left off.`,
      `Did you mean ${slip.meant}?`,
    ].join("\n");
  }
  const cwd = path.resolve(folders.cwd);
  const why =
    slip.workingDirectory === cwd
      ? `"${shown}" begins with the end of the working directory's own path, and a relative path already starts in the working directory, so it names folders that do not exist.`
      : `"${shown}" begins with the end of the path of the working directory ${slip.workingDirectory}, but a relative path starts in ${cwd}, so it names folders that do not exist.`;
  return [
    `Nothing was written. ${why}`,
    `Did you mean ${slip.meant}?`,
    "To create those folders after all, give the full absolute path.",
  ].join("\n");
}

/**
 * What to add to "Created <file>" for a file that was written where `slip` said, in a folder
 * that was not there before: one repeated name with nothing to say it was a slip (see
 * `newFileRefusal`), or a path the person's own answer set. Null when there is nothing to add.
 */
export function newFolderNote(slip: ShortenedFolder | null): string | null {
  if (slip === null || slip.rest.length === 0) return null;
  return `Note: ${slip.startsIn} is a new folder, and it repeats the end of the working directory's own path. If you meant ${slip.meant}, write the file there and delete this one.`;
}

/**
 * What to add to "<path> does not exist" for a folder or file to search in: the working directory
 * the path most likely means. Empty when the path does not look like one.
 */
export async function searchPathHint(input: string, folders: Folders): Promise<string> {
  const found = shortenedFolder(input, folders.cwd, folders.workingDirectories);
  if (found === null) return "";
  if (found.rest.length === 0) {
    return found.workingDirectory === path.resolve(folders.cwd)
      ? ` Did you mean the working directory, ${found.workingDirectory}? Leave path out to search it.`
      : ` Did you mean the working directory ${found.workingDirectory}?`;
  }
  return (await exists(found.meant)) ? ` Did you mean ${found.meant}?` : "";
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
