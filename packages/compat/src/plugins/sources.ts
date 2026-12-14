/**
 * What a person types to add a marketplace or install a plugin, and the marketplace sources
 * settings name (`extraKnownMarketplaces`), as code.claude.com/docs/en/plugin-marketplaces and
 * the CLI reference describe them.
 */
import { stat } from "node:fs/promises";
import path from "node:path";
import { expandHome } from "../internal/paths.ts";
import { isPlainObject } from "../report/files.ts";

/** Where a marketplace comes from. */
export type MarketplaceSource =
  | { source: "github"; repo: string; ref?: string; path?: string }
  | { source: "git"; url: string; ref?: string; path?: string }
  /** A direct link to a marketplace.json. */
  | { source: "url"; url: string }
  | { source: "directory"; path: string }
  /** A marketplace.json file; its marketplace's root is two folders up. */
  | { source: "file"; path: string }
  /**
   * Round 9: a catalogue written in the settings file itself (`plugins`, each with an object
   * source), so there is nothing to fetch. `name` must be the marketplace's key.
   */
  | { source: "settings"; name: string; plugins: unknown[] };

/** What dawg can do with a marketplace source written in a settings file. */
export type ReadMarketplaceSource =
  | { ok: true; source: MarketplaceSource }
  | { ok: false; what: string; reason: string };

export const INVALID_MARKETPLACE_SOURCE =
  "Invalid marketplace source format. Try: owner/repo, https://..., or ./path";

const OWNER_REPO = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:[#@](.+))?$/;
const SCP_GIT = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:.+$/;

function splitRef(text: string): { base: string; ref?: string } {
  const hash = text.lastIndexOf("#");
  if (hash <= 0) return { base: text };
  return { base: text.slice(0, hash), ref: text.slice(hash + 1) };
}

function isLocalPath(text: string): boolean {
  return (
    text.startsWith("./") ||
    text.startsWith("../") ||
    text.startsWith("/") ||
    text.startsWith("~/") ||
    text === "." ||
    text === ".." ||
    text === "~"
  );
}

/** A git URL as typed: https/http ending in .git or holding /_git/, ssh, git@host:path, file. */
function gitUrl(text: string): { url: string; ref?: string } | null {
  const { base, ref } = splitRef(text);
  const withRef = (url: string) => (ref === undefined ? { url } : { url, ref });
  if (SCP_GIT.test(base) || /^(ssh|git|file):\/\//i.test(base)) return withRef(base);
  if (/^https?:\/\//i.test(base)) {
    if (/\.git$/i.test(base) || base.includes("/_git/")) return withRef(base);
    const host = /^https?:\/\/(?:www\.)?(github\.com|gitlab\.com)\/([^/]+)\/([^/#?]+)\/?$/i.exec(
      base,
    );
    if (host !== null) return withRef(`https://${host[1]}/${host[2]}/${host[3]}.git`);
  }
  return null;
}

/**
 * What `marketplace add <source>` means, as the docs list it: "owner/repo" (GitHub, with
 * "#ref" or "@ref"), a git URL, a URL to a marketplace.json, a folder, or a marketplace.json
 * file. Relative folders resolve against `cwd`. Throws with the documented message otherwise.
 */
export async function parseMarketplaceInput(
  input: string,
  cwd: string,
  homeDir: string,
): Promise<MarketplaceSource> {
  const text = input.trim();
  if (isLocalPath(text)) {
    const full = path.resolve(cwd, expandHome(text, homeDir));
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(full);
    } catch {
      throw new Error(`No folder or file at ${full}.`);
    }
    if (info.isDirectory()) return { source: "directory", path: full };
    if (full.toLowerCase().endsWith(".json")) return { source: "file", path: full };
    throw new Error(`${full} is neither a folder nor a marketplace.json file.`);
  }
  const git = gitUrl(text);
  if (git !== null) return { source: "git", ...git };
  if (/^https?:\/\//i.test(text)) return { source: "url", url: text };
  const repo = OWNER_REPO.exec(text);
  if (repo !== null) {
    return repo[2] === undefined
      ? { source: "github", repo: repo[1] as string }
      : { source: "github", repo: repo[1] as string, ref: repo[2] };
  }
  throw new Error(INVALID_MARKETPLACE_SOURCE);
}

/** A marketplace source written in settings (`extraKnownMarketplaces.<name>.source`). */
export function readMarketplaceSource(
  value: unknown,
  baseDir: string,
  homeDir: string,
): ReadMarketplaceSource {
  if (!isPlainObject(value)) {
    return { ok: false, what: String(value), reason: "The source should be an object." };
  }
  const kind = typeof value.source === "string" ? value.source : "?";
  const str = (key: string): string | undefined =>
    typeof value[key] === "string" && (value[key] as string).trim() !== ""
      ? (value[key] as string).trim()
      : undefined;
  const opt = (key: "ref" | "path") => {
    const found = str(key);
    return found === undefined ? {} : { [key]: found };
  };
  switch (kind) {
    case "github": {
      const repo = str("repo");
      if (repo === undefined) return { ok: false, what: "github", reason: "It needs repo." };
      return { ok: true, source: { source: "github", repo, ...opt("ref"), ...opt("path") } };
    }
    case "git": {
      const url = str("url");
      if (url === undefined) return { ok: false, what: "git", reason: "It needs url." };
      return { ok: true, source: { source: "git", url, ...opt("ref"), ...opt("path") } };
    }
    case "url": {
      const url = str("url");
      if (url === undefined) return { ok: false, what: "url", reason: "It needs url." };
      return { ok: true, source: { source: "url", url } };
    }
    case "directory":
    case "file": {
      const where = str("path");
      if (where === undefined) return { ok: false, what: kind, reason: "It needs path." };
      const full = path.resolve(baseDir, expandHome(where, homeDir));
      return { ok: true, source: { source: kind, path: full } };
    }
    case "settings": {
      const name = str("name");
      if (name === undefined) return { ok: false, what: "settings", reason: "It needs name." };
      if (!Array.isArray(value.plugins)) {
        return { ok: false, what: "settings", reason: "It needs a plugins list." };
      }
      return { ok: true, source: { source: "settings", name, plugins: value.plugins } };
    }
    case "npm":
      return { ok: false, what: "npm", reason: "dawg does not fetch marketplaces from npm yet." };
    default:
      return {
        ok: false,
        what: kind,
        reason: `“${kind}” is not a marketplace source dawg can add.`,
      };
  }
}

/** A marketplace source in words, and as text `parseMarketplaceInput` reads back. */
export function describeMarketplaceSource(source: MarketplaceSource): string {
  switch (source.source) {
    case "github":
      return `${source.repo}${source.ref === undefined ? "" : `#${source.ref}`}`;
    case "git":
      return `${source.url}${source.ref === undefined ? "" : `#${source.ref}`}`;
    case "url":
      return source.url;
    case "directory":
    case "file":
      return source.path;
    case "settings":
      return `settings: ${source.name}`;
  }
}

/** What a person asks to install. */
export type InstallInput =
  | { kind: "directory"; path: string }
  | { kind: "github"; repo: string; ref?: string }
  | { kind: "git"; url: string; ref?: string }
  /** "name@marketplace", or a bare name to find among the known marketplaces. */
  | { kind: "marketplace"; name: string; marketplace: string | null };

export const INVALID_INSTALL_SOURCE =
  "Not a plugin dawg can install. Try a folder (./my-plugin), a git URL, owner/repo, or name@marketplace.";

const ENTRY = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:@([A-Za-z0-9][A-Za-z0-9._-]*))?$/;

/** What `plugin install <source>` means. Relative folders resolve against `cwd`. Throws otherwise. */
export function parseInstallInput(input: string, cwd: string, homeDir: string): InstallInput {
  const text = input.trim();
  if (isLocalPath(text)) {
    return { kind: "directory", path: path.resolve(cwd, expandHome(text, homeDir)) };
  }
  const git = gitUrl(text);
  if (git !== null) return { kind: "git", ...git };
  const repo = OWNER_REPO.exec(text);
  if (repo !== null && text.includes("/")) {
    return repo[2] === undefined
      ? { kind: "github", repo: repo[1] as string }
      : { kind: "github", repo: repo[1] as string, ref: repo[2] };
  }
  const entry = ENTRY.exec(text);
  if (entry !== null) {
    return { kind: "marketplace", name: entry[1] as string, marketplace: entry[2] ?? null };
  }
  throw new Error(INVALID_INSTALL_SOURCE);
}

/** A plugin id, "name@marketplace", split. */
export function splitPluginId(id: string): { name: string; marketplace: string } | null {
  const at = id.lastIndexOf("@");
  if (at <= 0 || at === id.length - 1) return null;
  return { name: id.slice(0, at), marketplace: id.slice(at + 1) };
}
