/**
 * Round 9: a plugin's `dependencies` (code.claude.com/docs/en/plugin-dependencies): other plugins
 * it needs, as "name", "name@marketplace", or `{ name, marketplace?, version? }` where `version`
 * is a semver range. A bare name is looked up in the declaring plugin's own marketplace.
 *
 * dawg checks them when plugins load (a plugin whose dependency is not installed, not on, or not
 * of a version the range allows does not run, and says why), turns dependencies on with the
 * plugin, keeps a dependency on while a plugin that is on needs it, and offers to install a
 * missing one, each after the person agrees (the engine's plugins/manager.ts).
 *
 * The range check is dawg's own small reading of semver ranges (no dependency): `1.2.3`, `=`,
 * `>`, `>=`, `<`, `<=`, `^`, `~`, `x`/`*` wildcards, hyphen ranges, ranges joined by spaces
 * (all must hold) and `||` (either may). A pre-release version satisfies only a range that names
 * a pre-release of the same version, as in npm.
 */
import { isPlainObject } from "../report/files.ts";
import { isSafeName, shownName } from "./manifest.ts";

export interface PluginDependency {
  name: string;
  /** Null: the declaring plugin's marketplace. */
  marketplace: string | null;
  /** A semver range, or null for any version. */
  version: string | null;
}

export interface DependenciesRead {
  dependencies: PluginDependency[];
  problems: string[];
}

/** At most this many: a plugin that declares more is refused (decided: the docs set none). */
export const MAX_DEPENDENCIES = 50;

/** Reads `dependencies` from a manifest (or a marketplace entry merged into one). */
export function readDependencies(value: unknown): DependenciesRead {
  const out: DependenciesRead = { dependencies: [], problems: [] };
  if (value === undefined || value === null) return out;
  if (!Array.isArray(value)) {
    out.problems.push("dependencies should be a list of plugin names or objects.");
    return out;
  }
  if (value.length > MAX_DEPENDENCIES) {
    out.problems.push(`dependencies lists more than ${MAX_DEPENDENCIES} plugins.`);
    return out;
  }
  for (const item of value) {
    let name: unknown;
    let marketplace: unknown = null;
    let version: unknown = null;
    if (typeof item === "string") {
      const at = item.lastIndexOf("@");
      name = at > 0 ? item.slice(0, at) : item;
      marketplace = at > 0 ? item.slice(at + 1) : null;
    } else if (isPlainObject(item)) {
      name = item.name;
      marketplace = item.marketplace ?? null;
      version = item.version ?? null;
    } else {
      out.problems.push("Each dependency should be a name or an object with a name.");
      continue;
    }
    if (typeof name !== "string" || !isSafeName(name)) {
      out.problems.push(`The dependency “${shownName(String(name))}” is not a plugin name.`);
      continue;
    }
    if (marketplace !== null && (typeof marketplace !== "string" || !isSafeName(marketplace))) {
      out.problems.push(`The dependency ${name} names a marketplace dawg cannot use.`);
      continue;
    }
    if (version !== null && (typeof version !== "string" || parseRange(version) === null)) {
      out.problems.push(`The dependency ${name} has a version range dawg cannot read.`);
      continue;
    }
    out.dependencies.push({
      name,
      marketplace: marketplace as string | null,
      version: version as string | null,
    });
  }
  return out;
}

/** "name@marketplace" for a dependency, with a bare name in the declaring plugin's marketplace. */
export function dependencyId(dep: PluginDependency, declaringMarketplace: string): string {
  return `${dep.name}@${dep.marketplace ?? declaringMarketplace}`;
}

/** For people: "linter@acme" or "linter@acme (^2.0.0)". */
export function describeDependency(dep: PluginDependency, declaringMarketplace: string): string {
  const id = dependencyId(dep, declaringMarketplace);
  return dep.version === null ? id : `${id} (${dep.version})`;
}

// ---------------------------------------------------------------------------------------------
// Versions and ranges
// ---------------------------------------------------------------------------------------------

interface Version {
  major: number;
  minor: number;
  patch: number;
  pre: string[];
}

const VERSION = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text: string): Version | null {
  const match = VERSION.exec(text.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] === undefined ? [] : match[4].split("."),
  };
}

function comparePre(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    if (nx !== null && ny !== null) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (nx !== null) return -1;
    else if (ny !== null) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePre(a.pre, b.pre);
}

type Op = "<" | "<=" | ">" | ">=" | "=";
interface Comparator {
  op: Op;
  version: Version;
}

/** A partial version: "1", "1.2", "1.x", "*", with what is missing as null. */
function partial(text: string): { parts: (number | null)[]; pre: string[] } | null {
  const match = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/.exec(
    text,
  );
  if (match === null) return null;
  const parts = [match[1], match[2], match[3]].map((p) =>
    p === undefined || /^[xX*]$/.test(p) ? null : Number(p),
  );
  // Once one part is a wildcard, the rest are too.
  for (let i = 1; i < 3; i++) if (parts[i - 1] === null) parts[i] = null;
  return { parts, pre: match[4] === undefined ? [] : match[4].split(".") };
}

function v(major: number, minor: number, patch: number, pre: string[] = []): Version {
  return { major, minor, patch, pre };
}

/** One space-separated piece of a range, as comparators. */
function comparators(piece: string): Comparator[] | null {
  const match = /^(<=|>=|<|>|=|\^|~)?\s*(.+)$/.exec(piece);
  if (match === null) return null;
  const op = match[1] ?? "";
  const p = partial(match[2] as string);
  if (p === null) return null;
  const maj = p.parts[0] ?? null;
  const min = p.parts[1] ?? null;
  const pat = p.parts[2] ?? null;
  if (maj === null) return op === "<" || op === ">" ? [{ op: "<", version: v(0, 0, 0) }] : [];
  const lowest = v(maj, min ?? 0, pat ?? 0, p.pre);
  switch (op) {
    case "^": {
      const upper =
        maj > 0 || min === null
          ? v(maj + 1, 0, 0, ["0"])
          : min > 0 || pat === null
            ? v(0, min + 1, 0, ["0"])
            : v(0, 0, (pat ?? 0) + 1, ["0"]);
      return [
        { op: ">=", version: lowest },
        { op: "<", version: upper },
      ];
    }
    case "~": {
      const upper = min === null ? v(maj + 1, 0, 0, ["0"]) : v(maj, min + 1, 0, ["0"]);
      return [
        { op: ">=", version: lowest },
        { op: "<", version: upper },
      ];
    }
    case "":
    case "=": {
      if (min === null) {
        return [
          { op: ">=", version: v(maj, 0, 0) },
          { op: "<", version: v(maj + 1, 0, 0, ["0"]) },
        ];
      }
      if (pat === null) {
        return [
          { op: ">=", version: v(maj, min, 0) },
          { op: "<", version: v(maj, min + 1, 0, ["0"]) },
        ];
      }
      return [{ op: "=", version: lowest }];
    }
    case ">":
      if (min === null) return [{ op: ">=", version: v(maj + 1, 0, 0) }];
      if (pat === null) return [{ op: ">=", version: v(maj, min + 1, 0) }];
      return [{ op: ">", version: lowest }];
    case "<=":
      if (min === null) return [{ op: "<", version: v(maj + 1, 0, 0, ["0"]) }];
      if (pat === null) return [{ op: "<", version: v(maj, min + 1, 0, ["0"]) }];
      return [{ op: "<=", version: lowest }];
    default:
      return [{ op: op as Op, version: lowest }];
  }
}

/** A range as alternatives (`||`), each a list of comparators that must all hold. */
export function parseRange(text: string): Comparator[][] | null {
  if (text.length > 256) return null;
  const out: Comparator[][] = [];
  for (const alternative of text.split("||")) {
    let set = alternative.trim();
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(set);
    if (hyphen !== null) set = `>=${hyphen[1]} <=${hyphen[2]}`;
    const pieces = set === "" ? ["*"] : set.replace(/(<=|>=|<|>|=|\^|~)\s+/g, "$1").split(/\s+/);
    const all: Comparator[] = [];
    for (const piece of pieces) {
      const found = comparators(piece);
      if (found === null) return null;
      all.push(...found);
    }
    out.push(all);
  }
  return out;
}

function holds(c: Comparator, version: Version): boolean {
  const cmp = compareVersions(version, c.version);
  switch (c.op) {
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "=":
      return cmp === 0;
  }
}

/** Whether `version` is in `range`. A version dawg cannot read satisfies no range. */
export function satisfies(versionText: string, range: string): boolean {
  const version = parseVersion(versionText);
  const alternatives = parseRange(range);
  if (version === null || alternatives === null) return false;
  return alternatives.some((set) => {
    if (!set.every((c) => holds(c, version))) return false;
    if (version.pre.length === 0) return true;
    // A pre-release counts only when the range names one of the same version.
    return set.some(
      (c) =>
        c.version.pre.length > 0 &&
        !(c.version.pre.length === 1 && c.version.pre[0] === "0" && c.op === "<") &&
        c.version.major === version.major &&
        c.version.minor === version.minor &&
        c.version.patch === version.patch,
    );
  });
}
