/**
 * The plugin keys of settings files (code.claude.com/docs/en/settings): `enabledPlugins`, which
 * turns installed plugins on or off by "name@marketplace", and `extraKnownMarketplaces`, which
 * names marketplaces a project's people should add. Read from dawg's and Claude Code's files in
 * every scope; dawg writes them only to `.dawg` files (../settings/write.ts).
 *
 * Which mention decides: a `.dawg` file's beats Claude Code's, so a person can turn a plugin off
 * for dawg alone (spec, principle 1); among one convention's files, local beats project beats
 * user, as documented.
 */
import path from "node:path";
import type { CompatSource } from "@dawg/protocol";
import { isPlainObject, readJson } from "../report/files.ts";
import { settingsFilePaths } from "../settings/load.ts";
import {
  type MarketplaceSource,
  type ReadMarketplaceSource,
  readMarketplaceSource,
} from "./sources.ts";

export type PluginSettingScope = "user" | "project" | "local";

/** One `enabledPlugins` entry. */
export interface PluginSetting {
  id: string;
  enabled: boolean;
  path: string;
  origin: CompatSource["origin"];
  scope: PluginSettingScope;
}

/** One `extraKnownMarketplaces` entry. */
export interface MarketplaceSetting {
  name: string;
  source: ReadMarketplaceSource;
  path: string;
  origin: CompatSource["origin"];
  scope: PluginSettingScope;
}

export interface PluginSettings {
  /** Every `enabledPlugins` entry, the deciding one of each id first. */
  all: PluginSetting[];
  /** The deciding entry of each id. */
  decided: Map<string, PluginSetting>;
  /** Every marketplace a settings file names, the first declaration of each name. */
  marketplaces: MarketplaceSetting[];
  /** Entries that cannot be read, with why. */
  problems: { path: string; message: string }[];
}

/** Ranks a mention: `.dawg` files above Claude Code's, then local above project above user. */
function rank(origin: CompatSource["origin"], scope: PluginSettingScope): number {
  return (origin === "dawg" ? 10 : 0) + { local: 3, project: 2, user: 1 }[scope];
}

/**
 * Round 9 review: for "settings: <name>", how an offer names a catalogue a project's settings
 * write inline: that catalogue and the file it is in. Null for any other input; throws when no
 * project file here writes it.
 */
export async function readInlineOffer(
  input: string,
  projectDir: string | null,
  homeDir: string,
): Promise<{ source: MarketplaceSource; path: string } | null> {
  const name = /^settings:\s*(\S+)$/.exec(input.trim())?.[1];
  if (name === undefined) return null;
  const { marketplaces } = await readPluginSettings({ projectDir, homeDir });
  const found = marketplaces.find((m) => m.name === name && m.scope !== "user");
  if (found?.source.ok !== true || found.source.source.source !== "settings") {
    throw new Error(`No settings file of this project writes a catalogue named ${name}.`);
  }
  return { source: found.source.source, path: found.path };
}

/** Reads the plugin keys of every settings file that applies to `projectDir`. Never throws. */
export async function readPluginSettings(options: {
  projectDir: string | null;
  homeDir: string;
  /** Where the personal files are read from (a worktree's main project); default the project. */
  localDir?: string | null;
}): Promise<PluginSettings> {
  const out: PluginSettings = { all: [], decided: new Map(), marketplaces: [], problems: [] };
  const specs = settingsFilePaths(
    options.projectDir === null ? null : path.resolve(options.projectDir),
    path.resolve(options.homeDir),
    options.localDir ?? options.projectDir,
  );
  const seenMarketplaces = new Set<string>();
  for (const spec of specs) {
    const read = await readJson(spec.path);
    if (read.kind !== "ok" || !isPlainObject(read.data)) continue;
    const scope = spec.source as PluginSettingScope;
    const enabled = read.data.enabledPlugins;
    if (enabled !== undefined && !isPlainObject(enabled)) {
      out.problems.push({
        path: spec.path,
        message: "enabledPlugins should map plugin ids to true or false.",
      });
    } else if (enabled !== undefined) {
      for (const [id, value] of Object.entries(enabled)) {
        if (typeof value !== "boolean") {
          out.problems.push({
            path: spec.path,
            message: `enabledPlugins.${id} should be true or false.`,
          });
          continue;
        }
        out.all.push({ id, enabled: value, path: spec.path, origin: spec.origin, scope });
      }
    }
    // Round 9: `additionalMarketplaces` is read as the same key, as documented.
    for (const key of ["extraKnownMarketplaces", "additionalMarketplaces"]) {
      const extra = read.data[key];
      if (extra !== undefined && !isPlainObject(extra)) {
        out.problems.push({
          path: spec.path,
          message: `${key} should map names to sources.`,
        });
      } else if (extra !== undefined) {
        // A project's relative folders are read from the project's root.
        const base = path.dirname(path.dirname(spec.path));
        for (const [name, value] of Object.entries(extra)) {
          let source = readMarketplaceSource(
            isPlainObject(value) ? value.source : undefined,
            base,
            options.homeDir,
          );
          // Round 9: an inline catalogue's name must be its key, as documented.
          if (source.ok && source.source.source === "settings" && source.source.name !== name) {
            source = { ok: false, what: "settings", reason: "Its name must match its key." };
          }
          const declared = { name, source, path: spec.path, origin: spec.origin, scope };
          if (seenMarketplaces.has(name)) {
            // The closest file wins, but the person's own inline catalogue is in use already: a
            // project's entry of that name cannot hide it (review fix).
            const at = out.marketplaces.findIndex((m) => m.name === name);
            const mine = scope === "user" && source.ok && source.source.source === "settings";
            if (mine && out.marketplaces[at]?.scope !== "user") out.marketplaces[at] = declared;
            continue;
          }
          seenMarketplaces.add(name);
          out.marketplaces.push(declared);
        }
      }
    }
  }
  out.all.sort((a, b) => rank(b.origin, b.scope) - rank(a.origin, a.scope));
  for (const setting of out.all) {
    if (!out.decided.has(setting.id)) out.decided.set(setting.id, setting);
  }
  return out;
}
