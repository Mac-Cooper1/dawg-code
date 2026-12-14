/**
 * Round 9 review: makes the folder of a plugin's commands (compat's plugins/bin.ts) that goes on
 * the Bash tool's PATH: one small script for each command the preview listed, and nothing else.
 *
 * Every script is the same text: it runs the file its own link in `.files/` points to. So no
 * shell text is ever built from a plugin's names or paths, and the command still sees its real
 * path as `$0` (many find their own files from it), which a bare link on PATH would change.
 */

import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { type PluginBin, pluginBinDir } from "@dawg/compat";

/** A command's name as the reader takes it: no "/", blanks or leading dot. */
const NAME = /^[A-Za-z0-9_+][A-Za-z0-9._+-]*$/;
/** Where the links are; not a command, and PATH never looks inside it. */
const FILES = ".files";
// biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's own expansions of $0
const SCRIPT = '#!/bin/sh\nexec "$(/usr/bin/readlink "${0%/*}/.files/${0##*/}")" "$@"\n';

/**
 * Makes `bin.dir`, or leaves it when it holds exactly these commands already (another session may
 * have made it). One that holds anything else is made again. Throws with why it cannot.
 */
export async function ensurePluginBin(storeRoot: string, bin: PluginBin): Promise<void> {
  if (path.resolve(bin.dir) !== pluginBinDir(storeRoot, bin.pluginId, bin.files)) {
    throw new Error("The folder of the plugin's commands is not where dawg keeps it.");
  }
  for (const { name, file } of bin.files) {
    if (!NAME.test(name) || !path.isAbsolute(file)) {
      throw new Error(`“${name.slice(0, 40)}” is not a command dawg puts on PATH.`);
    }
  }
  if (await holds(bin)) return;
  await mkdir(path.dirname(bin.dir), { recursive: true });
  // Made aside and moved in whole, so no session sees it half made.
  const partial = `${bin.dir}.partial-${randomUUID()}`;
  try {
    await mkdir(path.join(partial, FILES), { recursive: true });
    for (const { name, file } of bin.files) {
      await symlink(file, path.join(partial, FILES, name));
      await writeFile(path.join(partial, name), SCRIPT, { mode: 0o755 });
    }
    await rm(bin.dir, { recursive: true, force: true });
    await rename(partial, bin.dir);
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    // Another session made the same folder at the same time.
    if (await holds(bin)) return;
    throw error;
  }
}

/** Whether `bin.dir` is a real folder holding exactly the scripts and links of `bin`. */
async function holds(bin: PluginBin): Promise<boolean> {
  try {
    if (!(await lstat(bin.dir)).isDirectory()) return false;
    const names = bin.files.map((f) => f.name).sort();
    const same = (found: string[], wanted: string[]) =>
      JSON.stringify(found.sort()) === JSON.stringify(wanted);
    if (!same(await readdir(bin.dir), [...names, FILES].sort())) return false;
    if (!(await lstat(path.join(bin.dir, FILES))).isDirectory()) return false;
    if (!same(await readdir(path.join(bin.dir, FILES)), names)) return false;
    for (const { name, file } of bin.files) {
      const script = path.join(bin.dir, name);
      const info = await lstat(script);
      if (!info.isFile() || (info.mode & 0o111) === 0) return false;
      if ((await readFile(script, "utf8")) !== SCRIPT) return false;
      if ((await readlink(path.join(bin.dir, FILES, name))) !== file) return false;
    }
    return true;
  } catch {
    return false;
  }
}
