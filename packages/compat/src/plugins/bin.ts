/**
 * Round 9 review: the folder of a plugin's commands that goes on PATH. It is dawg's own, under
 * the data root, and starts each command the plugin's preview listed and nothing else:
 * a file of the plugin's `bin/` that the preview did not list (a link out of the plugin, a name
 * dawg does not use) can never run by name. The engine makes it (../../engine/src/plugins/bin.ts).
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { pluginStoreDir } from "./store.ts";
import { pluginDataName } from "./variables.ts";

/** Under the plugin store: `bin/<plugin>/<digest of what it holds>`. */
export const PLUGIN_BINS_DIR = "bin";

/** One command: its name on PATH, and the file of the plugin's it runs (real, absolute). */
export interface PluginBinFile {
  name: string;
  file: string;
}

/** The folder of one plugin's commands, and what it holds. */
export interface PluginBin {
  pluginId: string;
  dir: string;
  files: PluginBinFile[];
}

/**
 * Where the folder holding `files` is kept. Named by what it holds, so a folder once made never
 * needs changing: other commands (an update, say) make another folder.
 */
export function pluginBinDir(
  storeRoot: string,
  pluginId: string,
  files: readonly PluginBinFile[],
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(files.map((f) => [f.name, f.file])))
    .digest("hex")
    .slice(0, 32);
  return path.join(pluginStoreDir(storeRoot), PLUGIN_BINS_DIR, pluginDataName(pluginId), digest);
}
