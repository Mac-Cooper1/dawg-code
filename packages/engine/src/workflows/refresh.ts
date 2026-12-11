/**
 * Round 8: noticing saved and plugin workflows that appear, change or go while a session is open,
 * cheaply, so the session can look at every turn's start (the point where settings edited since
 * the last turn apply too) rather than watch the folders.
 *
 * - The workflows folders a session reads (./saved.ts) are listed, and each script's size and
 *   time of change taken: a different listing means the set is read again.
 * - Plugins are resolved again only when a file that decides which plugins are in force changed:
 *   the plugin stores' records and consent, and the settings files (`enabledPlugins`). Resolving
 *   them hashes their files, which is too slow for every turn.
 */
import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { roots } from "./saved.ts";

const MAX_LISTED = 200;

async function describe(file: string): Promise<string> {
  try {
    const info = await lstat(file);
    return `${info.isSymbolicLink() ? "l" : info.isDirectory() ? "d" : "f"}:${info.size}:${info.mtimeMs}`;
  } catch {
    return "-";
  }
}

/** What the workflows folders of a session in `cwd` hold now, as one string to compare. */
export async function foldersSignature(where: {
  homeDir: string;
  cwd: string;
  projectDir: string;
}): Promise<string> {
  const parts: string[] = [];
  for (const root of await roots(where)) {
    const dir = path.join(root.dir, "workflows");
    parts.push(`${root.dir}=${await describe(root.dir)}`, `${dir}=${await describe(dir)}`);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith(".js")).sort();
    } catch {
      continue;
    }
    for (const name of names.slice(0, MAX_LISTED)) {
      const file = path.join(dir, name);
      try {
        // Followed, as the loader follows a link to its file.
        const info = await stat(file);
        parts.push(`${file}=${info.size}:${info.mtimeMs}`);
      } catch {
        parts.push(`${file}=-`);
      }
    }
  }
  return parts.join("\n");
}

/** The size and time of change of some files, as one string to compare. */
export async function filesSignature(files: readonly string[]): Promise<string> {
  const parts: string[] = [];
  for (const file of files) parts.push(`${file}=${await describe(file)}`);
  return parts.join("\n");
}
