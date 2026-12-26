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
 * when its first folder is really there: `src/app/page.tsx` in `/Users/kim/src/app` is an
 * ordinary path once the project has a `src` folder.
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
  /** The first folder of the path as written (absolute): `<cwd>/code`, or `/app`. */
  firstFolder: string;
  /** The folder all the repeated segments name as written (absolute): `<cwd>/code/app`. */
  startsIn: string;
  /** What is left of the path after that start; empty when the path is only the start. */
  rest: string[];
  /** The path with its start read as the working directory itself (absolute). */
  meant: string;
}

/**
 * The readings of `input` as a working directory's end plus a path inside it: one for each
 * working directory with the longest end the path starts with, `cwd` first. Empty when the path
 * does not start that way. Looks at the text of the paths only.
 *
 * `cwd` is where a relative path starts; `workingDirectories` are all of them, `cwd` included.
 */
export function shortenedFolders(
  input: string,
  cwd: string,
  workingDirectories: readonly string[] = [cwd],
  home?: string,
): ShortenedFolder[] {
  if (path.sep !== "/") return [];
  const cleaned = cleanToolPath(input, home);
  const parts = cleaned.split("/").filter((part) => part !== "" && part !== ".");
  // A path that climbs with ".." is not guessed at.
  const first = parts[0];
  if (first === undefined || parts.includes("..")) return [];
  const absolute = path.isAbsolute(cleaned);
  const base = path.resolve(cwd);
  const directories = [base];
  for (const dir of workingDirectories) {
    const resolved = path.resolve(dir);
    if (!directories.includes(resolved)) directories.push(resolved);
  }
  if (absolute) {
    // An absolute path inside a working directory is as right as a path can be.
    const whole = `/${parts.join("/")}`;
    if (directories.some((dir) => whole === dir || whole.startsWith(`${dir}/`))) return [];
  }

  let longest = 0;
  const found: { dir: string; count: number }[] = [];
  for (const dir of directories) {
    const own = dir.split("/").filter((part) => part !== "");
    for (let count = Math.min(own.length, parts.length); count >= Math.max(1, longest); count--) {
      const from = own.length - count;
      if (parts.slice(0, count).every((part, i) => part === own[from + i])) {
        longest = count;
        found.push({ dir, count });
        break;
      }
    }
  }
  return found
    .filter((reading) => reading.count === longest)
    .map(({ dir, count }) => {
      const start = parts.slice(0, count);
      const rest = parts.slice(count);
      return {
        form: absolute ? "absolute" : "relative",
        workingDirectory: dir,
        count,
        firstFolder: absolute ? path.join("/", first) : path.join(base, first),
        startsIn: absolute ? path.join("/", ...start) : path.join(base, ...start),
        rest,
        meant: path.join(dir, ...rest),
      };
    });
}

/** The first of `shortenedFolders`: the working directory's own reading when it has one. */
export function shortenedFolder(
  input: string,
  cwd: string,
  workingDirectories: readonly string[] = [cwd],
  home?: string,
): ShortenedFolder | null {
  return shortenedFolders(input, cwd, workingDirectories, home)[0] ?? null;
}

export interface Folders {
  /** The session's primary working directory (absolute). Relative paths resolve against it. */
  readonly cwd: string;
  /** `cwd` plus any added directories (absolute). */
  readonly workingDirectories: readonly string[];
}

export interface ShortenedFolderOnDisk extends ShortenedFolder {
  /** Whether the rest of the path leads into a folder that working directory already has. */
  leadsIntoFolder: boolean;
}

/**
 * The reading of a path whose first folder is not there, so the path cannot be right as written.
 * Null when that folder is there, or when the path does not start with a working directory's
 * end. Of several working directories with the same end, the one the rest of the path leads into.
 */
export async function shortenedFolderSlip(
  input: string,
  folders: Folders,
): Promise<ShortenedFolderOnDisk | null> {
  const reading = await readingOnDisk(input, folders);
  if (reading === null || (await isDirectory(reading.firstFolder))) return null;
  return reading;
}

/**
 * The reading of a path that would put a new folder with the working directory's end inside it:
 * the folder its repeated segments name is not there. Wider than a slip: `src/app/page.tsx` in
 * `/Users/kim/src/app` is no slip once `src` exists, and `src/app` is still new.
 */
export async function repeatedFolderToBe(
  input: string,
  folders: Folders,
): Promise<ShortenedFolderOnDisk | null> {
  const reading = await readingOnDisk(input, folders);
  if (reading === null || (await isDirectory(reading.startsIn))) return null;
  return reading;
}

async function readingOnDisk(
  input: string,
  folders: Folders,
): Promise<ShortenedFolderOnDisk | null> {
  const readings = shortenedFolders(input, folders.cwd, folders.workingDirectories);
  let chosen: ShortenedFolderOnDisk | null = null;
  for (const reading of readings) {
    const into = reading.rest[0];
    const leadsIntoFolder =
      reading.rest.length >= 2 &&
      into !== undefined &&
      (await isDirectory(path.join(reading.workingDirectory, into)));
    if (leadsIntoFolder) return { ...reading, leadsIntoFolder };
    chosen ??= { ...reading, leadsIntoFolder };
  }
  return chosen;
}

/**
 * Why a file should not be created at `input` as written, or null to create it. For a file that
 * does not exist at that path; one that exists is simply the file that was named.
 *
 * Creating it would also create the folder the path starts in, a second copy of the working
 * directory's end. That is refused, with the path that was most likely meant, and that path is
 * the only one inside a working directory the message spells out: a small model copies what it
 * is shown. To say that the folder is wanted: for a relative path, give the absolute path or
 * make the folder first; for an absolute one, make the folder first.
 */
export async function newFileRefusal(input: string, folders: Folders): Promise<string | null> {
  const slip = await shortenedFolderSlip(input, folders);
  if (slip === null) return null;
  const relative = slip.form === "relative";
  const shown = cleanToolPath(input);
  const cwd = path.resolve(folders.cwd);
  const own = slip.workingDirectory === cwd;
  const end = own
    ? "the end of the working directory's own path"
    : `the end of the path of the working directory ${slip.workingDirectory}`;
  if (slip.rest.length === 0) {
    // One name alone is a file called as its folder is, an ordinary thing to create.
    if (relative && slip.count === 1) return null;
    return `Nothing was written. "${shown}" is ${end} and nothing more, so it most likely means that directory itself, ${slip.workingDirectory}, not a file. Give the path of a file in it.`;
  }
  // One repeated name is also how a project gets a folder of its own name (a Python package,
  // `app/app`), and that folder is new once. It is a slip only when the rest of the path leads
  // into a folder the working directory already has.
  if (relative && slip.count === 1 && !slip.leadsIntoFolder) return null;
  if (!relative) {
    return [
      `Nothing was written. ${slip.firstFolder} does not exist: "${shown}" begins with ${end}, with the start of it left off.`,
      `Did you mean ${slip.meant}?`,
    ].join("\n");
  }
  const starts = own
    ? "and a relative path already starts in the working directory"
    : `but a relative path starts in ${cwd}`;
  return [
    `Nothing was written. "${shown}" begins with ${end}, ${starts}, so it names folders that do not exist.`,
    `Did you mean ${slip.meant}?`,
    "To create those folders after all, give the full absolute path.",
  ].join("\n");
}

/**
 * What to add to "Created <file>" for a file that was written where its path said, in a folder
 * that was not there before and repeats a working directory's end (`reading` is from
 * `repeatedFolderToBe`, looked up before any folder was made). That is a path `newFileRefusal`
 * let through, or one the person's own answer set. Null when there is nothing to add.
 */
export function newFolderNote(reading: ShortenedFolder | null, folders: Folders): string | null {
  if (reading === null || reading.rest.length === 0) return null;
  const end =
    reading.workingDirectory === path.resolve(folders.cwd)
      ? "the end of the working directory's own path"
      : `the end of the path of the working directory ${reading.workingDirectory}`;
  return `Note: ${reading.startsIn} is a new folder, and it repeats ${end}. If you meant ${reading.meant}, write the file there and delete this one.`;
}

/**
 * What to add when the folders of a new file could not be made, for an absolute path outside
 * every working directory: the path that was most likely meant, or failing that the working
 * directory. Empty for any other path.
 *
 * `/workspace/notes/a.txt` where no `/workspace` can be made most likely means `notes/a.txt` in
 * the working directory, whatever that directory is called: the longest ending of the path that
 * leads into a folder a working directory has.
 */
export async function madeUpFolderHint(input: string, folders: Folders): Promise<string> {
  const parts = outsideParts(input, folders);
  if (parts === null) return "";
  const reading = await readingOnDisk(input, folders);
  if (reading !== null && reading.rest.length > 0) return `\nDid you mean ${reading.meant}?`;
  for (let from = 1; from < parts.length - 1; from++) {
    const into = parts[from];
    if (into === undefined) continue;
    for (const dir of workingDirectoriesOf(folders)) {
      if (await isDirectory(path.join(dir, into))) {
        return `\nDid you mean ${path.join(dir, ...parts.slice(from))}?`;
      }
    }
  }
  return `\nThe working directory is ${path.resolve(folders.cwd)}.`;
}

/**
 * What to add to "<path> does not exist" for a folder or file to search in: the working directory
 * the path most likely means. Empty when the path does not look like one.
 *
 * Besides a working directory's end ("/app", "code/app/src"), that is an absolute path whose
 * first folder does not exist at all: a folder made up for the project ("/workspace/src").
 */
export async function searchPathHint(input: string, folders: Folders): Promise<string> {
  const cwd = path.resolve(folders.cwd);
  const readings = shortenedFolders(input, folders.cwd, folders.workingDirectories);
  for (const reading of readings) {
    if (reading.rest.length === 0) {
      return reading.workingDirectory === cwd
        ? ` Did you mean the working directory, ${reading.workingDirectory}? Leave path out to search it.`
        : ` Did you mean the working directory ${reading.workingDirectory}?`;
    }
    if (await exists(reading.meant)) return ` Did you mean ${reading.meant}?`;
  }
  if (readings.length > 0) return "";
  const outside = outsideParts(input, folders);
  const first = outside?.[0];
  if (outside === null || first === undefined || (await exists(path.join("/", first)))) return "";
  for (let from = 1; from < outside.length; from++) {
    for (const dir of workingDirectoriesOf(folders)) {
      const candidate = path.join(dir, ...outside.slice(from));
      if (await exists(candidate)) return ` Did you mean ${candidate}?`;
    }
  }
  return ` The working directory is ${cwd}. Leave path out to search it.`;
}

/** `cwd` and the added directories, resolved, `cwd` first and each once. */
function workingDirectoriesOf(folders: Folders): string[] {
  const all = [path.resolve(folders.cwd)];
  for (const dir of folders.workingDirectories) {
    const resolved = path.resolve(dir);
    if (!all.includes(resolved)) all.push(resolved);
  }
  return all;
}

/**
 * The segments of an absolute path that lies outside every working directory, or null for any
 * other path (a relative one, one inside a working directory, one that climbs with "..").
 */
function outsideParts(input: string, folders: Folders): string[] | null {
  if (path.sep !== "/") return null;
  const cleaned = cleanToolPath(input);
  if (!path.isAbsolute(cleaned)) return null;
  const parts = cleaned.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) return null;
  const whole = `/${parts.join("/")}`;
  const inside = workingDirectoriesOf(folders).some(
    (dir) => whole === dir || whole.startsWith(`${dir}/`),
  );
  return inside ? null : parts;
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
