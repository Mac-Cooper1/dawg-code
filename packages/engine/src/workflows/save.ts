/**
 * Round 8: saving a run's script as a saved workflow (workflows page, "Save the workflow for
 * reuse"), from the Tasks pane's Save and `/workflows save <id> [name]`.
 *
 * Where it goes, in dawg's folders (never `.claude/`, whose files are Claude Code's):
 * - "project": the closest `.dawg/workflows/` that already exists between the working folder and
 *   the repository's root, or the root's (the project's folder outside a repository) when none
 *   does. Shared with everyone who clones the repository.
 * - "user": `~/.dawg/workflows/`, for every project, the person's alone.
 *
 * As documented for the project location, nothing is written through a link: saving refuses when
 * `.dawg`, `.dawg/workflows` or the file itself is a symbolic link; for the person's folder only
 * the file is checked, so a `~/.dawg` kept by a dotfiles tool still works. A folder that leads
 * into a `.claude` folder (in any case) is refused too. An existing file is replaced only when
 * asked (`overwrite`); otherwise the answer says it is there and nothing is written.
 *
 * Review (round 8):
 * - A replacement is written to a new file beside it and renamed over it, so a hard link in the
 *   folder is replaced, never written through to the file it shares.
 * - A file whose name differs only in case (`foo.js` for `Foo`) is the same file when the disk
 *   ignores case, as most Macs' do, and another file when it does not; the disk decides (the two
 *   spellings name the same device and inode, or not). When it is the same file, it is a clash
 *   without `overwrite`, and replaced under its own name with it, the name the loader reads it by.
 * - A replacement is synced to disk before the rename, so a crash leaves the old file or the new.
 *
 * The file is the person's own from then on: dawg does not track or change it again. Its name is
 * the command it runs as (`/<name>`): a letter, then letters, digits, `_` or `-`, at most 64. A
 * name other than the script's own `meta.name` is written into its meta.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { parseScript, withMetaName } from "./script.ts";

export type SaveLocation = "project" | "user";

export interface SaveRequest {
  /** The run's script, as it ran. */
  script: string;
  /** The name asked for; the script's `meta.name` when null. */
  name: string | null;
  location: SaveLocation;
  overwrite: boolean;
  homeDir: string;
  cwd: string;
  projectDir: string;
}

export interface SaveOutcome {
  saved: boolean;
  path: string | null;
  name: string | null;
  exists: boolean;
  reason: string | null;
  /** The text written, when it was. */
  script?: string;
}

/** A saved workflow's name: typed as `/<name>`, so it starts with a letter. */
const SAVE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export function isSaveName(name: string): boolean {
  return SAVE_NAME.test(name);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refused(reason: string, extra: Partial<SaveOutcome> = {}): SaveOutcome {
  return { saved: false, path: null, name: null, exists: false, reason, ...extra };
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

async function isLink(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function repositoryRoot(dir: string): Promise<string | null> {
  let current = path.resolve(dir);
  for (;;) {
    if (await exists(path.join(current, ".git"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/**
 * The project folder to save in: the closest existing `.dawg/workflows` from `cwd` up to the
 * repository's root, else the root's own (or the project's folder outside a repository).
 */
export async function projectSaveFolder(cwd: string, projectDir: string): Promise<string> {
  const start = path.resolve(cwd);
  const top = (await repositoryRoot(start)) ?? path.resolve(projectDir);
  let current = start;
  for (;;) {
    const dir = path.join(current, ".dawg", "workflows");
    if (await isDirectory(dir)) return dir;
    if (current === top) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.join(top, ".dawg", "workflows");
}

export function userSaveFolder(homeDir: string): string {
  return path.join(path.resolve(homeDir), ".dawg", "workflows");
}

/** The real path of `dir`, or of its closest folder that exists. */
async function realOfClosest(dir: string): Promise<string | null> {
  let current = dir;
  for (;;) {
    try {
      return await realpath(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

/** Review (round 8): in any case, since `.CLAUDE` is `.claude` on most Macs. */
function hasClaudeSegment(dir: string): boolean {
  return dir.split(path.sep).some((part) => part.toLowerCase() === ".claude");
}

/** What `sameButCase` asks of the disk: which file a name leads to. */
export type FileIdentity = (file: string) => Promise<{ dev: number; ino: number }>;

/**
 * The name of a file in `folder` that is `file` but for case and that the disk takes for the same
 * file (a disk that ignores case), or null: on a disk that tells case apart, `foo.js` is another
 * workflow than `Foo.js`. `identity` is for tests, which cannot choose their disk.
 */
export async function sameButCase(
  folder: string,
  file: string,
  identity: FileIdentity = lstat,
): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(folder);
  } catch {
    return null;
  }
  if (entries.includes(file)) return null;
  const want = file.toLowerCase();
  const other = entries.find((entry) => entry.toLowerCase() === want);
  if (other === undefined) return null;
  try {
    const [asked, found] = await Promise.all([
      identity(path.join(folder, file)),
      identity(path.join(folder, other)),
    ]);
    return asked.dev === found.dev && asked.ino === found.ino ? other : null;
  } catch {
    // The name as asked leads nowhere: the disk tells case apart.
    return null;
  }
}

/**
 * Writes `text` to a new file beside `file`, syncs it, then renames it over `file`. The new file
 * is made exclusively and never through a link; a name already taken by another save in progress
 * is passed over for another.
 */
async function replaceFile(file: string, text: string): Promise<void> {
  for (let tries = 0; ; tries += 1) {
    const temp = path.join(
      path.dirname(file),
      `.${path.basename(file)}.${randomBytes(6).toString("hex")}.saving`,
    );
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(
        temp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && tries < 3) continue;
      throw error;
    }
    try {
      try {
        await handle.writeFile(text, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
      return;
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }
}

/** Saves the script. Never throws: what went wrong is the outcome's `reason`. */
export async function saveWorkflow(request: SaveRequest): Promise<SaveOutcome> {
  let meta: { name: string };
  try {
    meta = parseScript(request.script).meta;
  } catch (error) {
    return refused(`The run's script cannot be saved as a workflow: ${errorText(error)}`);
  }
  const name = (request.name ?? meta.name).trim();
  if (!isSaveName(name)) {
    return refused(
      request.name === null
        ? `The script's name "${meta.name.slice(0, 64)}" cannot be typed as a command; give it a name that starts with a letter and holds only letters, digits, _ or -.`
        : `"${name.slice(0, 64)}" cannot be a saved workflow's name: start with a letter and use only letters, digits, _ or -, at most 64.`,
    );
  }
  let script = request.script;
  if (name !== meta.name) {
    try {
      script = withMetaName(script, name);
    } catch (error) {
      return refused(`The script's meta could not be renamed: ${errorText(error)}`);
    }
  }
  const folder =
    request.location === "user"
      ? userSaveFolder(request.homeDir)
      : await projectSaveFolder(request.cwd, request.projectDir);
  let file = path.join(folder, `${name}.js`);
  let base = { name, path: file };
  if (hasClaudeSegment(folder)) {
    return refused("Saved workflows go in dawg's own folders, never under .claude.", base);
  }
  if (request.location === "project") {
    const dawg = path.dirname(folder);
    for (const link of [dawg, folder]) {
      if (await isLink(link)) {
        return refused(
          `${link} is a symbolic link, so nothing was written through it. Save to your own folder instead, or replace the link with a folder.`,
          base,
        );
      }
    }
  }
  if (await isLink(file)) {
    return refused(`${file} is a symbolic link, so nothing was written through it.`, base);
  }
  try {
    // Checked before anything is made, so not even a folder appears inside a .claude one, and
    // again once it is there.
    const before = await realOfClosest(folder);
    if (before !== null && hasClaudeSegment(before)) {
      return refused(
        `${folder} leads into a .claude folder, so nothing was written: saved workflows go in dawg's own folders.`,
        base,
      );
    }
    await mkdir(folder, { recursive: true });
    const real = await realpath(folder);
    if (hasClaudeSegment(real)) {
      return refused(
        `${folder} leads into a .claude folder, so nothing was written: saved workflows go in dawg's own folders.`,
        base,
      );
    }
  } catch (error) {
    return refused(`The folder ${folder} could not be made: ${errorText(error)}`, base);
  }
  const other = await sameButCase(folder, `${name}.js`);
  if (other !== null) {
    file = path.join(folder, other);
    base = { name, path: file };
    if (await isLink(file)) {
      return refused(`${file} is a symbolic link, so nothing was written through it.`, base);
    }
  }
  if (!request.overwrite && (await exists(file))) {
    return {
      saved: false,
      ...base,
      exists: true,
      reason: `A saved workflow file called ${path.basename(file)} is already there.`,
    };
  }
  const text = script.endsWith("\n") ? script : `${script}\n`;
  try {
    if (request.overwrite) {
      // A new file renamed over the old one: never through a link, symbolic or hard.
      await replaceFile(file, text);
    } else {
      // A new file only, never through a link, even one made since the check above.
      const handle = await open(
        file,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      );
      try {
        await handle.writeFile(text, "utf8");
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only a new file's exclusive open says the name is taken; a replacement's never does.
    if (code === "EEXIST" && !request.overwrite) {
      return {
        saved: false,
        ...base,
        exists: true,
        reason: `A saved workflow file called ${path.basename(file)} is already there.`,
      };
    }
    if (code === "ELOOP") {
      return refused(`${file} is a symbolic link, so nothing was written through it.`, base);
    }
    return refused(`${file} could not be written: ${errorText(error)}`, base);
  }
  return { saved: true, ...base, exists: false, reason: null, script: text };
}
