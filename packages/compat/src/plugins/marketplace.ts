/**
 * Marketplaces (code.claude.com/docs/en/plugin-marketplaces): a catalogue,
 * `.claude-plugin/marketplace.json`, naming plugins and where each one's files come from, and
 * the sources a marketplace itself is added from.
 *
 * dawg fetches with the system's git, so it installs plugins whose source is a path inside the
 * marketplace, a GitHub repository, a git URL or a folder of a git repository; round 9 adds npm
 * packages, fetched with the person's own `npm`. Archives and commands are reported as sources
 * dawg cannot fetch.
 */
import path from "node:path";
import { isWithin } from "../internal/paths.ts";
import { isPlainObject, readJson } from "../report/files.ts";
import { parseRange, parseVersion } from "./dependencies.ts";
import { pluginNameProblem, shownName } from "./manifest.ts";

export const MARKETPLACE_PATH = path.join(".claude-plugin", "marketplace.json");

/** Names the docs reserve for Anthropic's own marketplaces and Claude Code's own uses. */
const RESERVED_MARKETPLACE_NAMES: ReadonlySet<string> = new Set([
  "claude-code-marketplace",
  "claude-code-plugins",
  "claude-plugins-official",
  "anthropic-marketplace",
  "anthropic-plugins",
  "agent-skills",
  "life-sciences",
  "inline",
  "builtin",
  "skills-dir",
  "synced",
  // dawg's own: plugins installed from a folder or a git URL, outside any marketplace.
  "direct",
]);

/** Why a marketplace name cannot be used, or null when it can. */
export function marketplaceNameProblem(name: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..") || name.length > 128) {
    return `The marketplace's name “${shownName(name)}” may hold only letters, digits, “.”, “_” and “-”, and must start with a letter or digit`;
  }
  if (RESERVED_MARKETPLACE_NAMES.has(name.toLowerCase())) {
    return `The marketplace's name “${name}” is reserved`;
  }
  return null;
}

/** Where a plugin's files come from, as a marketplace entry says. */
export type PluginSource =
  /** A folder inside the marketplace (absolute once resolved). */
  | { kind: "relative"; path: string; written: string }
  | { kind: "github"; repo: string; ref: string | null; sha: string | null }
  /** Any git URL: https, http, ssh (`git@host:path`) or file. */
  | { kind: "git"; url: string; ref: string | null; sha: string | null }
  /** A folder inside a git repository. */
  | { kind: "git-subdir"; url: string; subdir: string; ref: string | null; sha: string | null }
  /**
   * Round 9: an npm package, fetched with the person's own `npm` (never running its scripts or
   * installing its dependencies). `spec` is what npm is given: "name", "name@version", or an
   * https link to a tarball.
   */
  | { kind: "npm"; spec: string; registry: string | null }
  /** Documented kinds dawg cannot fetch, and anything it does not know. */
  | { kind: "unfetchable"; what: string; reason: string };

/** One plugin entry of a catalogue. */
export interface MarketplaceEntryRead {
  name: string;
  description: string | null;
  version: string | null;
  category: string | null;
  source: PluginSource;
  /** The entry as written: with `strict` (the default) it adds to the plugin's manifest. */
  raw: Record<string, unknown>;
}

export interface MarketplaceRead {
  /** The marketplace's folder (absolute): relative sources resolve from here. */
  root: string;
  /** The catalogue file read (absolute). */
  file: string;
  name: string | null;
  owner: string | null;
  description: string | null;
  entries: MarketplaceEntryRead[];
  /**
   * Round 9: the marketplaces its plugins may depend on besides itself
   * (`allowCrossMarketplaceDependenciesOn`).
   */
  allowCrossMarketplaceDependenciesOn: string[];
  /** Why it cannot be used at all. */
  problems: string[];
  /** Entries left out, and fields ignored. */
  notes: string[];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A commit as git names it in full: 40 lower-case hex digits. */
export const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * Why a branch or tag name cannot be given to git, or null when it can: no leading "-" (it would
 * read as an option), no "..", and only the characters refs use.
 */
export function gitRefProblem(ref: string): string | null {
  if (!/^[A-Za-z0-9._/+-]+$/.test(ref) || ref.startsWith("-") || ref.startsWith("/")) {
    return `The ref “${shownName(ref)}” may hold only letters, digits, “.”, “_”, “/”, “+” and “-”, and may not start with “-” or “/”.`;
  }
  if (ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
    return `The ref “${shownName(ref)}” is not a branch or tag name git accepts.`;
  }
  return null;
}

/** An entry's `ref` and `sha`, checked; a reason when either cannot be given to git. */
function gitPin(
  value: Record<string, unknown>,
): { ref: string | null; sha: string | null } | string {
  const ref = text(value.ref);
  const sha = text(value.sha);
  if (ref !== null) {
    const problem = gitRefProblem(ref);
    if (problem !== null) return problem;
  }
  if (sha !== null && !FULL_SHA.test(sha)) {
    return "Its sha should be a full commit hash: 40 lower-case hex digits.";
  }
  return { ref, sha };
}

/** A plugin source as written in an entry; relative paths resolve against `pluginRoot`. */
export function readPluginSource(value: unknown, pluginRoot: string): PluginSource {
  if (typeof value === "string") {
    const written = value.trim();
    if (written.includes("\\") || written.split("/").includes("..")) {
      return {
        kind: "unfetchable",
        what: written,
        reason: "A relative source may not leave the marketplace (“..”) or use “\\”.",
      };
    }
    if (written === "." || written.startsWith("./") || /^[A-Za-z0-9_.-][^:]*$/.test(written)) {
      return { kind: "relative", path: path.resolve(pluginRoot, written), written };
    }
    return { kind: "unfetchable", what: written, reason: "This source is not one dawg knows." };
  }
  if (!isPlainObject(value)) {
    return {
      kind: "unfetchable",
      what: String(value),
      reason: "The source should be a path or an object.",
    };
  }
  const kind = text(value.source);
  const pin = gitPin(value);
  if (
    typeof pin === "string" &&
    (kind === "github" || kind === "url" || kind === "git" || kind === "git-subdir")
  ) {
    return { kind: "unfetchable", what: kind, reason: pin };
  }
  const { ref, sha } = typeof pin === "string" ? { ref: null, sha: null } : pin;
  switch (kind) {
    case "github": {
      const repo = text(value.repo);
      if (repo === null || !GITHUB_REPO.test(repo)) {
        return {
          kind: "unfetchable",
          what: "github",
          reason: "A github source needs repo as “owner/repo”.",
        };
      }
      return { kind: "github", repo, ref, sha };
    }
    case "url":
    case "git": {
      const url = text(value.url);
      if (url === null)
        return { kind: "unfetchable", what: kind, reason: "A url source needs url." };
      return { kind: "git", url, ref, sha };
    }
    case "git-subdir": {
      const url = text(value.url) ?? text(value.repo);
      const subdir = text(value.path);
      if (url === null || subdir === null) {
        return {
          kind: "unfetchable",
          what: "git-subdir",
          reason: "A git-subdir source needs url and path.",
        };
      }
      if (subdir.split("/").includes("..")) {
        return { kind: "unfetchable", what: "git-subdir", reason: "Its path may not use “..”." };
      }
      return {
        kind: "git-subdir",
        url: GITHUB_REPO.test(url) ? `https://github.com/${url}.git` : url,
        subdir,
        ref,
        sha,
      };
    }
    case "npm":
      return readNpmSource(value);
    case "archive":
      return {
        kind: "unfetchable",
        what: `archive: ${text(value.url) ?? "?"}`,
        reason: "dawg does not install plugins from archives yet.",
      };
    case "command":
      return {
        kind: "unfetchable",
        what: "command",
        reason: "dawg does not run a marketplace's commands to fetch plugins.",
      };
    default:
      return {
        kind: "unfetchable",
        what: kind ?? "?",
        reason: `“${kind ?? "?"}” is not a source kind dawg knows.`,
      };
  }
}

/** Hosts whose tarball links are refused, as documented: they serve repositories, not packages. */
const NPM_REFUSED_HOSTS = [
  "github.com",
  "gist.github.com",
  "gitlab.com",
  "bitbucket.org",
  "git.sr.ht",
];
/** An npm package name: an optional scope, then lower-case letters, digits, "-", ".", "_", "~". */
const NPM_NAME = /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/;
/**
 * A dist-tag: a letter, then letters, digits, "-" and "_". No ".", "/" or ":", so npm can never
 * read it as a folder, a file or another kind of source.
 */
const NPM_TAG = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * Round 9 review: an exact version, a semver range or a dist-tag, and nothing npm would read as a
 * folder or a file (`..`, `.`, `x.tgz`).
 */
function isNpmVersion(spec: string): boolean {
  if (spec.length > 100) return false;
  return NPM_TAG.test(spec) || parseVersion(spec) !== null || parseRange(spec) !== null;
}

/**
 * Round 9: an npm source (code.claude.com/docs/en/plugins/marketplace-reference, "npm"), checked
 * as documented: a registry name (with `@version` if wanted) or an https tarball link, an https
 * `registry`; refused are git addresses, folders and `file:` paths, `npm:` aliases, plain http,
 * tarball links on hosts that serve repositories, and anything with "..". Nothing given to npm
 * can start with "-", so it is never read as an option.
 */
export function readNpmSource(value: Record<string, unknown>): PluginSource {
  const pkg = text(value.package);
  const what = `npm: ${pkg ?? "?"}`;
  const refuse = (reason: string): PluginSource => ({ kind: "unfetchable", what, reason });
  if (pkg === null) return refuse("An npm source needs package.");
  if (pkg.includes("..") || pkg.length > 512) return refuse("Its package may not use “..”.");
  const version = text(value.version);
  if (version !== null && !isNpmVersion(version)) {
    return refuse("Its version is not a version, range or tag npm takes.");
  }
  const registryText = text(value.registry);
  let registry: string | null = null;
  if (registryText !== null) {
    try {
      const url = new URL(registryText);
      if (url.protocol !== "https:" || url.username !== "" || url.password !== "")
        throw new Error();
      registry = url.toString();
    } catch {
      return refuse("Its registry should be an https address.");
    }
  }
  if (/^https?:\/\//i.test(pkg)) {
    let url: URL;
    try {
      url = new URL(pkg);
    } catch {
      return refuse("Its package link cannot be read.");
    }
    if (url.protocol !== "https:") return refuse("A tarball link must use https.");
    const host = url.hostname.toLowerCase();
    const gitlabApi = host === "gitlab.com" && url.pathname.startsWith("/api/v4/");
    if (NPM_REFUSED_HOSTS.includes(host) && !gitlabApi) {
      return refuse(`dawg does not fetch npm tarballs from ${host}: it serves repositories.`);
    }
    if (version !== null) return refuse("A tarball link takes no version.");
    return { kind: "npm", spec: url.toString(), registry };
  }
  if (/^(git\+|git:|github:|gitlab:|bitbucket:|gist:|file:|npm:|link:|workspace:)/i.test(pkg)) {
    return refuse("dawg fetches registry packages and https tarballs only, as documented.");
  }
  // "name@version" in package, or name and version apart.
  const at = pkg.lastIndexOf("@");
  const name = at > 0 ? pkg.slice(0, at) : pkg;
  const inline = at > 0 ? pkg.slice(at + 1) : null;
  if (!NPM_NAME.test(name)) return refuse("Its package is not an npm package name.");
  if (inline !== null && (version !== null || !isNpmVersion(inline))) {
    return refuse("Give the version once, as a version, range or tag.");
  }
  const spec = `${name}@${inline ?? version ?? "latest"}`;
  return { kind: "npm", spec, registry };
}

/** A plugin source in words. */
export function describePluginSource(source: PluginSource): string {
  switch (source.kind) {
    case "relative":
      return source.written;
    case "github":
      return `github: ${source.repo}${source.ref === null ? "" : `#${source.ref}`}`;
    case "git":
      return `${source.url}${source.ref === null ? "" : `#${source.ref}`}`;
    case "git-subdir":
      return `${source.url} (${source.subdir})${source.ref === null ? "" : `#${source.ref}`}`;
    case "npm":
      return `npm: ${source.spec}${source.registry === null ? "" : ` (${source.registry})`}`;
    case "unfetchable":
      return source.what;
  }
}

/** Reads the catalogue of the marketplace in `root` (or the catalogue `file` itself). Never throws. */
export async function readMarketplace(root: string, file?: string): Promise<MarketplaceRead> {
  const catalogue = file ?? path.join(root, MARKETPLACE_PATH);
  const out: MarketplaceRead = {
    root: path.resolve(root),
    file: catalogue,
    name: null,
    owner: null,
    description: null,
    entries: [],
    allowCrossMarketplaceDependenciesOn: [],
    problems: [],
    notes: [],
  };
  const read = await readJson(catalogue);
  if (read.kind === "missing") {
    out.problems.push("It has no .claude-plugin/marketplace.json.");
    return out;
  }
  if (read.kind === "invalid") {
    out.problems.push(`marketplace.json: ${read.message}`);
    return out;
  }
  if (!isPlainObject(read.data)) {
    out.problems.push("marketplace.json should hold a JSON object.");
    return out;
  }
  readCatalogue(out, read.data, false);
  return out;
}

/**
 * Round 9: a catalogue written in a settings file (`extraKnownMarketplaces.<name>.source`, with
 * `source: "settings"`). Nothing is fetched: its plugins' sources are objects (GitHub, git, npm),
 * as documented, since there is no repository for a relative path to point into.
 */
export function readSettingsMarketplace(
  name: string,
  plugins: unknown[],
  declaredIn: string,
): MarketplaceRead {
  const out: MarketplaceRead = {
    root: path.dirname(declaredIn),
    file: declaredIn,
    name: null,
    owner: null,
    description: null,
    entries: [],
    allowCrossMarketplaceDependenciesOn: [],
    problems: [],
    notes: [],
  };
  readCatalogue(out, { name, owner: { name: path.basename(declaredIn) }, plugins }, true);
  return out;
}

/** Fills `out` from a catalogue's data; `inline` (a settings catalogue) refuses path sources. */
function readCatalogue(out: MarketplaceRead, data: Record<string, unknown>, inline: boolean): void {
  out.name = text(data.name);
  if (out.name === null) out.problems.push("marketplace.json needs a name.");
  else {
    const problem = marketplaceNameProblem(out.name);
    if (problem !== null) out.problems.push(`${problem}.`);
  }
  out.owner = isPlainObject(data.owner) ? text(data.owner.name) : null;
  if (out.owner === null) out.notes.push("marketplace.json should name its owner.");
  const metadata = isPlainObject(data.metadata) ? data.metadata : {};
  out.description = text(data.description) ?? text(metadata.description);
  const pluginRootWritten = text(metadata.pluginRoot);
  let pluginRoot = out.root;
  if (pluginRootWritten !== null) {
    const resolved = path.resolve(out.root, pluginRootWritten);
    // Plugins' folders stay inside the marketplace, as relative sources do.
    if (pluginRootWritten.includes("\\") || !isWithin(resolved, out.root)) {
      out.notes.push(
        `metadata.pluginRoot “${shownName(pluginRootWritten)}” leaves the marketplace, so it is ignored.`,
      );
    } else pluginRoot = resolved;
  }
  if (Array.isArray(data.allowCrossMarketplaceDependenciesOn)) {
    out.allowCrossMarketplaceDependenciesOn = data.allowCrossMarketplaceDependenciesOn.filter(
      (item): item is string => typeof item === "string" && marketplaceNameProblem(item) === null,
    );
  }
  if (!Array.isArray(data.plugins)) {
    out.problems.push("marketplace.json needs a plugins list.");
    return;
  }
  const seen = new Set<string>();
  for (const [index, value] of data.plugins.entries()) {
    if (!isPlainObject(value)) {
      out.notes.push(`plugins[${index}] is not an object, so it is left out.`);
      continue;
    }
    const name = text(value.name);
    if (name === null) {
      out.notes.push(`plugins[${index}] has no name, so it is left out.`);
      continue;
    }
    const problem = pluginNameProblem(name);
    if (problem !== null) {
      out.notes.push(`plugins[${index}]: ${problem}, so it is left out.`);
      continue;
    }
    // Names that differ only in case would share folders on this Mac's disk.
    if (seen.has(name.toLowerCase())) {
      out.notes.push(`${name} is listed twice (letter case aside); the first is used.`);
      continue;
    }
    seen.add(name.toLowerCase());
    if (value.source === undefined) {
      out.notes.push(`${name} has no source, so it is left out.`);
      continue;
    }
    if (inline && !isPlainObject(value.source)) {
      out.notes.push(
        `${name}'s source should be an object (GitHub, git or npm), so it is left out.`,
      );
      continue;
    }
    // A bare name resolves under `metadata.pluginRoot`; "./x" from the marketplace's root.
    const source = readPluginSource(
      value.source,
      typeof value.source === "string" && !value.source.startsWith(".") ? pluginRoot : out.root,
    );
    out.entries.push({
      name,
      description: text(value.description),
      version: text(value.version),
      category: text(value.category),
      source,
      raw: value,
    });
  }
}
