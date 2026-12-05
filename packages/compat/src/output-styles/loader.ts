/**
 * Finds a setup's custom output styles and settles which file each name means
 * (code.claude.com/docs/en/output-styles, "Create a custom output style"):
 *
 * - Styles are `*.md` files in `output-styles/` folders: the person's `~/.claude` and `~/.dawg`,
 *   and the project's `.claude` and `.dawg` in every folder from the working directory up to the
 *   repository root.
 * - On a name clash the one closest to the working directory wins, as documented; the project's
 *   beat the person's (as the report ranks every other definition), and `.dawg` beats `.claude`
 *   at the same level (spec, principle 1). Extra folders (a plugin's) come last.
 *
 * Signature for plugins (A, round 5): `loadOutputStyles({ homeDir, cwd, extraFolders })`, each
 * extra folder `{ dir, label, origin, scope, plugin: true, pluginId: "name@marketplace" }`.
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { compareCodeUnits } from "../internal/paths.ts";
import { readOutputStyleFile } from "./read.ts";
import type {
  LoadOutputStylesOptions,
  OutputStyleDefinition,
  OutputStyleFolder,
  OutputStyleSet,
} from "./types.ts";

interface Folder {
  dir: string;
  origin: CompatSource["origin"];
  scope: CompatSource["scope"];
  label: string | null;
  plugin: boolean;
  pluginId: string | null;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** The folders from `cwd` up to the repository root, `cwd` first (only `cwd` outside one). */
async function projectChain(cwd: string, homeDir: string): Promise<string[]> {
  const chain: string[] = [];
  let current = path.resolve(cwd);
  const home = path.resolve(homeDir);
  for (;;) {
    // The home folder's own `.claude` and `.dawg` are the person's, never the project's.
    if (current === home) break;
    chain.push(current);
    if (await exists(path.join(current, ".git"))) break;
    const parent = path.dirname(current);
    if (parent === current) {
      // Not in a repository: only the working directory is the project.
      return chain.slice(0, 1);
    }
    current = parent;
  }
  return chain;
}

/** Every folder that may hold styles, highest precedence first. */
export async function outputStyleFolders(options: LoadOutputStylesOptions): Promise<Folder[]> {
  const home = path.resolve(options.homeDir);
  const folders: Folder[] = [];
  if (options.cwd !== null) {
    for (const level of await projectChain(options.cwd, home)) {
      for (const origin of ["dawg", "claude"] as const) {
        folders.push({
          dir: path.join(level, `.${origin}`, "output-styles"),
          origin,
          scope: "project",
          label: null,
          plugin: false,
          pluginId: null,
        });
      }
    }
  }
  for (const origin of ["dawg", "claude"] as const) {
    folders.push({
      dir: path.join(home, `.${origin}`, "output-styles"),
      origin,
      scope: "user",
      label: null,
      plugin: false,
      pluginId: null,
    });
  }
  for (const extra of options.extraFolders ?? []) folders.push(fromExtra(extra));
  return folders;
}

function fromExtra(extra: OutputStyleFolder): Folder {
  return {
    dir: path.resolve(extra.dir),
    origin: extra.origin,
    scope: extra.scope,
    label: extra.label,
    plugin: extra.plugin === true,
    pluginId: extra.pluginId ?? null,
  };
}

/** The `*.md` files directly in a folder, by name. */
async function styleFiles(dir: string): Promise<string[]> {
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.name.toLowerCase().endsWith(".md") && !entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  return names.sort(compareCodeUnits).map((name) => path.join(dir, name));
}

/** Reads every style and settles which one each name means. Never throws for a bad file. */
export async function loadOutputStyles(options: LoadOutputStylesOptions): Promise<OutputStyleSet> {
  const all: OutputStyleDefinition[] = [];
  for (const folder of await outputStyleFolders(options)) {
    for (const file of await styleFiles(folder.dir)) {
      all.push(
        await readOutputStyleFile(
          file,
          {
            path: file,
            origin: folder.origin,
            scope: folder.scope,
            ...(folder.pluginId === null ? {} : { plugin: folder.pluginId }),
          },
          { label: folder.label, plugin: folder.plugin },
        ),
      );
    }
  }
  const winners = new Map<string, OutputStyleDefinition>();
  for (const style of all) {
    if (style.status === "invalid") continue;
    const winner = winners.get(style.name);
    if (winner === undefined) winners.set(style.name, style);
    else style.overriddenBy = winner.path;
  }
  return { all, styles: [...winners.values()] };
}
