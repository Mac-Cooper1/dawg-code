/**
 * The records of installed plugins and known marketplaces: dawg's own, under
 * `<data root>/plugins` (which only the engine writes, packages/engine/src/plugins), and Claude
 * Code's, under `~/.claude/plugins` (read in place, never written).
 *
 *   <data root>/plugins/installed_plugins.json   what dawg installed, per id and scope
 *   <data root>/plugins/known_marketplaces.json  the marketplaces dawg added
 *   <data root>/plugins/consent.json             the person's approval of each plugin's code
 *   <data root>/plugins/cache/<marketplace>/<plugin>/<version>/   installed copies
 *   <data root>/plugins/marketplaces/<name>/     marketplace clones
 *   <data root>/plugins/data/<id>/               `${CLAUDE_PLUGIN_DATA}`
 *
 * Claude Code's `installed_plugins.json` is read leniently: its documented fields (scope,
 * installPath, version, projectPath, installedAt, lastUpdated) per install, as a list per id or
 * one record per id.
 */
import path from "node:path";
import { isPlainObject, readJson } from "../report/files.ts";
import type { PluginSettingScope } from "./settings.ts";
import type { MarketplaceSource } from "./sources.ts";

export const PLUGINS_DIR = "plugins";
export const INSTALLED_FILE = "installed_plugins.json";
export const MARKETPLACES_FILE = "known_marketplaces.json";
export const CONSENT_FILE = "consent.json";
/** The marketplace name of plugins installed from a folder or git URL, outside any marketplace. */
export const DIRECT_MARKETPLACE = "direct";

/** `<data root>/plugins`. */
export function pluginStoreDir(storeRoot: string): string {
  return path.join(path.resolve(storeRoot), PLUGINS_DIR);
}

/** Claude Code's `~/.claude/plugins`. */
export function claudePluginsDir(homeDir: string): string {
  return path.join(path.resolve(homeDir), ".claude", PLUGINS_DIR);
}

/** One install of one plugin. */
export interface InstallRecord {
  scope: PluginSettingScope;
  /** The project a project or local install belongs to (absolute); null for user. */
  projectPath: string | null;
  version: string | null;
  installPath: string;
  installedAt: string | null;
  lastUpdated: string | null;
  /** dawg's: what was installed from, for people and for update. Null for Claude Code's. */
  source: InstallSource | null;
  /** dawg's: a hash of every file installed, so update can tell a change. Null for Claude Code's. */
  contentHash: string | null;
}

/** Where a dawg install came from, so update can fetch it again. */
export type InstallSource =
  | { kind: "directory"; path: string }
  | { kind: "github"; repo: string; ref?: string }
  | { kind: "git"; url: string; ref?: string }
  | {
      kind: "marketplace";
      marketplace: string;
      /** The entry as written when installed: strict mode adds it to the manifest. */
      entry: Record<string, unknown>;
    };

export interface InstalledPlugins {
  /** By id ("name@marketplace"), each install. */
  plugins: Map<string, InstallRecord[]>;
  problems: string[];
}

/** One known marketplace. */
export interface KnownMarketplace {
  name: string;
  /** As recorded; null when Claude Code's record has a source dawg cannot read. */
  source: MarketplaceSource | null;
  /** Where its catalogue is on disk (absolute), or null. */
  installLocation: string | null;
  lastUpdated: string | null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function scopeOf(value: unknown): PluginSettingScope | null {
  return value === "user" || value === "project" || value === "local" ? value : null;
}

function readSource(value: unknown): InstallSource | null {
  if (!isPlainObject(value)) return null;
  const kind = value.kind;
  if (kind === "directory" && typeof value.path === "string") return { kind, path: value.path };
  if (kind === "github" && typeof value.repo === "string") {
    return typeof value.ref === "string"
      ? { kind, repo: value.repo, ref: value.ref }
      : { kind, repo: value.repo };
  }
  if (kind === "git" && typeof value.url === "string") {
    return typeof value.ref === "string"
      ? { kind, url: value.url, ref: value.ref }
      : { kind, url: value.url };
  }
  if (kind === "marketplace" && typeof value.marketplace === "string") {
    return {
      kind,
      marketplace: value.marketplace,
      entry: isPlainObject(value.entry) ? value.entry : {},
    };
  }
  return null;
}

function readRecord(value: unknown, base: string): InstallRecord | null {
  if (!isPlainObject(value)) return null;
  const installPath = text(value.installPath);
  if (installPath === null) return null;
  const projectPath = text(value.projectPath);
  return {
    // Claude Code's older records have no scope: they were user installs.
    scope: scopeOf(value.scope) ?? "user",
    projectPath: projectPath === null ? null : path.resolve(projectPath),
    version: text(value.version),
    installPath: path.resolve(base, installPath),
    installedAt: text(value.installedAt),
    lastUpdated: text(value.lastUpdated),
    source: readSource(value.source),
    contentHash: text(value.contentHash),
  };
}

/** Reads an `installed_plugins.json` (dawg's or Claude Code's). Never throws. */
export async function readInstalledPlugins(file: string): Promise<InstalledPlugins> {
  const out: InstalledPlugins = { plugins: new Map(), problems: [] };
  const read = await readJson(file);
  if (read.kind === "missing") return out;
  if (read.kind === "invalid") {
    out.problems.push(read.message);
    return out;
  }
  if (!isPlainObject(read.data) || !isPlainObject(read.data.plugins)) {
    out.problems.push("It has no “plugins” object.");
    return out;
  }
  const base = path.dirname(file);
  for (const [id, value] of Object.entries(read.data.plugins)) {
    const list = Array.isArray(value) ? value : [value];
    const records = list.flatMap((item) => {
      const record = readRecord(item, base);
      return record === null ? [] : [record];
    });
    if (records.length > 0) out.plugins.set(id, records);
  }
  return out;
}

/** Reads a `known_marketplaces.json` (dawg's or Claude Code's). Never throws. */
export async function readKnownMarketplaces(file: string): Promise<{
  marketplaces: KnownMarketplace[];
  problems: string[];
}> {
  const read = await readJson(file);
  if (read.kind === "missing") return { marketplaces: [], problems: [] };
  if (read.kind === "invalid") return { marketplaces: [], problems: [read.message] };
  if (!isPlainObject(read.data)) return { marketplaces: [], problems: ["It is not an object."] };
  const base = path.dirname(file);
  const marketplaces: KnownMarketplace[] = [];
  for (const [name, value] of Object.entries(read.data)) {
    if (!isPlainObject(value)) continue;
    const location = text(value.installLocation);
    marketplaces.push({
      name,
      source: readMarketplaceRecordSource(value.source),
      installLocation: location === null ? null : path.resolve(base, location),
      lastUpdated: text(value.lastUpdated),
    });
  }
  return { marketplaces, problems: [] };
}

function readMarketplaceRecordSource(value: unknown): MarketplaceSource | null {
  if (!isPlainObject(value)) return null;
  const str = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : null);
  const ref = str("ref");
  const sub = str("path");
  switch (value.source) {
    case "github": {
      const repo = str("repo");
      if (repo === null) return null;
      return {
        source: "github",
        repo,
        ...(ref === null ? {} : { ref }),
        ...(sub === null ? {} : { path: sub }),
      };
    }
    case "git": {
      const url = str("url");
      if (url === null) return null;
      return {
        source: "git",
        url,
        ...(ref === null ? {} : { ref }),
        ...(sub === null ? {} : { path: sub }),
      };
    }
    case "url": {
      const url = str("url");
      return url === null ? null : { source: "url", url };
    }
    case "directory":
    case "file": {
      return sub === null ? null : { source: value.source, path: sub };
    }
    // Round 9 review: a catalogue a project's settings wrote inline, added by the person: dawg
    // keeps the copy it was shown, so a later edit of the project's file changes nothing.
    case "settings": {
      const name = str("name");
      return name === null || !Array.isArray(value.plugins)
        ? null
        : { source: "settings", name, plugins: value.plugins };
    }
    default:
      return null;
  }
}

/** The person's approvals: each plugin id to the hash of the code they approved. */
export async function readPluginConsent(storeRoot: string): Promise<Map<string, string>> {
  const read = await readJson(path.join(pluginStoreDir(storeRoot), CONSENT_FILE));
  const out = new Map<string, string>();
  if (read.kind !== "ok" || !isPlainObject(read.data) || !isPlainObject(read.data.approved)) {
    // Missing or damaged: nothing is approved, which is the safe reading.
    return out;
  }
  for (const [id, hash] of Object.entries(read.data.approved)) {
    if (typeof hash === "string") out.set(id, hash);
  }
  return out;
}
