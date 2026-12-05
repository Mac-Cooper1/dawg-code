/**
 * The licence rules for what ships inside the app, and the pieces the notices file is made of
 * (scripts/generate-notices.ts writes it). PLAN.md section 12 allows permissive licences only;
 * a package offered under a choice of licences is used under an allowed one, and the notices
 * say which.
 *
 * Nothing here reads the network: package metadata and licence texts come from node_modules,
 * Electron's and Chromium's from Electron's own distribution, the bundled programs' from the
 * folders the fetch scripts fill.
 */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

/** PLAN.md section 12: the licences a shipped dependency may have (or offer as a choice). */
export const ALLOWED_LICENCES: readonly string[] = [
  "MIT",
  "Apache-2.0",
  "ISC",
  "0BSD",
  "BSD-2-Clause",
  "BSD-3-Clause",
];

// ---------------------------------------------------------------------------------------------
// SPDX expressions
// ---------------------------------------------------------------------------------------------

/** One way to take a package: every licence in it applies at once (an `AND`). */
export type LicenceOption = readonly string[];

export class LicenceExpressionError extends Error {
  constructor(expression: string, why: string) {
    super(`"${expression}" is not a licence expression dawg can read: ${why}`);
    this.name = "LicenceExpressionError";
  }
}

/**
 * The ways an SPDX expression lets a package be used, as a list of options, each a list of
 * licences that all apply: `(MIT OR Apache-2.0)` is two options, `MIT AND Zlib` one option of
 * two. `WITH` exceptions stay attached to their licence (`GPL-2.0 WITH Classpath-exception-2.0`).
 */
export function licenceOptions(expression: string): LicenceOption[] {
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  const next = () => tokens[at++];

  function parseOr(): LicenceOption[] {
    let options = parseAnd();
    while (peek()?.toUpperCase() === "OR") {
      next();
      options = [...options, ...parseAnd()];
    }
    return options;
  }

  function parseAnd(): LicenceOption[] {
    let options = parseAtom();
    while (peek()?.toUpperCase() === "AND") {
      next();
      const right = parseAtom();
      // (a OR b) AND c is (a AND c) OR (b AND c).
      options = options.flatMap((left) => right.map((more) => [...left, ...more]));
    }
    return options;
  }

  function parseAtom(): LicenceOption[] {
    const token = next();
    if (token === undefined) throw new LicenceExpressionError(expression, "it ends too early");
    if (token === "(") {
      const inner = parseOr();
      if (next() !== ")") throw new LicenceExpressionError(expression, "a bracket is not closed");
      return inner;
    }
    if (token === ")" || ["AND", "OR", "WITH"].includes(token.toUpperCase())) {
      throw new LicenceExpressionError(expression, `"${token}" is out of place`);
    }
    if (peek()?.toUpperCase() === "WITH") {
      next();
      const exception = next();
      if (exception === undefined || exception === "(" || exception === ")") {
        throw new LicenceExpressionError(expression, "WITH names no exception");
      }
      return [[`${token} WITH ${exception}`]];
    }
    return [[token]];
  }

  if (tokens.length === 0) throw new LicenceExpressionError(expression, "it is empty");
  const options = parseOr();
  if (at !== tokens.length) {
    throw new LicenceExpressionError(expression, `"${tokens[at]}" is out of place`);
  }
  return options;
}

export type LicenceVerdict =
  | {
      ok: true /** The licence (or `AND` of licences) the package is used under. */;
      usedUnder: string;
    }
  | { ok: false; reason: string };

/**
 * Whether a package's declared licence is allowed, and which licence it is then used under: the
 * first option, in the order the package lists them, whose licences are all allowed. A licence
 * with an exception (`WITH`) or a later-version marker (`+`) counts as itself, so it is refused
 * unless the list names it.
 */
export function judgeLicence(
  declared: string | null,
  allowed: readonly string[] = ALLOWED_LICENCES,
): LicenceVerdict {
  if (declared === null || declared.trim() === "") {
    return { ok: false, reason: "it declares no licence" };
  }
  let options: LicenceOption[];
  try {
    options = licenceOptions(declared);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const usable = options.find((option) => option.every((licence) => allowed.includes(licence)));
  if (!usable) return { ok: false, reason: `${declared} is not on PLAN.md's list` };
  return { ok: true, usedUnder: usable.join(" AND ") };
}

/** The licence a package.json declares: `license`, or the old `licenses` array joined by OR. */
export function declaredLicence(manifest: Record<string, unknown>): string | null {
  const name = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "type" in value) {
      const type = (value as { type: unknown }).type;
      return typeof type === "string" ? type : null;
    }
    return null;
  };
  const single = name(manifest.license);
  if (single !== null) return single;
  if (Array.isArray(manifest.licenses)) {
    const names = manifest.licenses.map(name).filter((value): value is string => value !== null);
    if (names.length === 1) return names[0] ?? null;
    if (names.length > 1) return `(${names.join(" OR ")})`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The packages that ship
// ---------------------------------------------------------------------------------------------

export interface ShippedPackage {
  name: string;
  version: string;
  /** The package's folder, links followed. */
  dir: string;
  /** What its package.json declares, or null. */
  declared: string | null;
  /** One of this repo's own workspace packages (bundled into the app, Apache-2.0). */
  workspace: boolean;
  homepage: string | null;
  /** The package's author, for the rare package that ships no licence file. */
  author: string | null;
}

interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  homepage?: string;
  repository?: string | { url?: string };
  author?: string | { name?: string };
  [key: string]: unknown;
}

async function readManifest(dir: string): Promise<Manifest> {
  return JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as Manifest;
}

async function isDirectory(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isDirectory();
  } catch {
    return false;
  }
}

/** Node's lookup: `<dir>/node_modules/<name>` from the package's folder up to the root. */
async function findPackage(fromDir: string, name: string): Promise<string | null> {
  let dir = fromDir;
  for (;;) {
    if (path.basename(dir) !== "node_modules") {
      const candidate = path.join(dir, "node_modules", name);
      if (await isDirectory(candidate)) return realpath(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function homepageOf(manifest: Manifest): string | null {
  if (typeof manifest.homepage === "string" && manifest.homepage !== "") return manifest.homepage;
  const repository =
    typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  if (typeof repository !== "string" || repository === "") return null;
  // "git+https://github.com/a/b.git", "github:a/b" or "a/b" → https://github.com/a/b
  const shorthand = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(repository);
  if (shorthand) return `https://github.com/${shorthand[1]}`;
  return repository
    .replace(/^git\+/, "")
    .replace(/^git:\/\//, "https://")
    .replace(/\.git$/, "");
}

/**
 * Every package the app ships: the production dependency closure of `appDir` (its
 * `dependencies` and `optionalDependencies`, and theirs, with peers that are installed), through
 * the workspace packages it bundles. Development dependencies never ship. Sorted by name, then
 * version; one entry per name and version.
 */
export async function collectShippedPackages(appDir: string): Promise<ShippedPackage[]> {
  const found = new Map<string, ShippedPackage>();
  const visited = new Set<string>();
  const root = await realpath(appDir);

  async function visit(dir: string, manifest: Manifest, isApp: boolean): Promise<void> {
    if (visited.has(dir)) return;
    visited.add(dir);
    const wanted: { name: string; optional: boolean }[] = [
      ...Object.keys(manifest.dependencies ?? {}).map((name) => ({ name, optional: false })),
      ...Object.keys(manifest.optionalDependencies ?? {}).map((name) => ({
        name,
        optional: true,
      })),
      // Required peers are met by whoever installs the package, so they ship with it. Optional
      // ones are left out, as pnpm leaves them out: here they are met only by the app's
      // development dependencies (`@types/react-dom` for Radix).
      ...(isApp
        ? []
        : Object.keys(manifest.peerDependencies ?? {})
            .filter((name) => manifest.peerDependenciesMeta?.[name]?.optional !== true)
            .map((name) => ({ name, optional: true }))),
    ];
    for (const { name, optional } of wanted) {
      const depDir = await findPackage(dir, name);
      if (depDir === null) {
        if (optional) continue;
        throw new Error(`${manifest.name ?? dir} needs ${name}, which is not installed`);
      }
      const depManifest = await readManifest(depDir);
      const version = depManifest.version ?? "0.0.0";
      const key = `${name}@${version}`;
      if (!found.has(key)) {
        found.set(key, {
          name,
          version,
          dir: depDir,
          declared: declaredLicence(depManifest),
          workspace: !depDir.split(path.sep).includes("node_modules"),
          homepage: homepageOf(depManifest),
          author:
            (typeof depManifest.author === "string"
              ? depManifest.author
              : depManifest.author?.name) ?? null,
        });
      }
      await visit(depDir, depManifest, false);
    }
  }

  await visit(root, await readManifest(root), true);
  return [...found.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

export interface LicenceProblem {
  package: string;
  reason: string;
}

/** The shipped packages whose licence is outside the list (workspace packages are ours). */
export function licenceProblems(
  packages: readonly ShippedPackage[],
  allowed: readonly string[] = ALLOWED_LICENCES,
): LicenceProblem[] {
  const problems: LicenceProblem[] = [];
  for (const pkg of packages) {
    const verdict = judgeLicence(pkg.declared, allowed);
    if (!verdict.ok)
      problems.push({ package: `${pkg.name}@${pkg.version}`, reason: verdict.reason });
  }
  return problems;
}

const LICENCE_FILE =
  /^(?:licen[cs]e|copying|unlicense|notice|third[-_ ]?party[-_ ]?notices?)(?:[-._].*)?$/i;

/** The licence and notice files at the top of a package folder, LICENSE first. */
export async function licenceFiles(dir: string): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isFile() && LICENCE_FILE.test(entry.name)) names.push(entry.name);
  }
  const rank = (name: string) => (/^licen[cs]e/i.test(name) ? 0 : /^copying/i.test(name) ? 1 : 2);
  return names
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((name) => path.join(dir, name));
}

// ---------------------------------------------------------------------------------------------
// Chromium's credits
// ---------------------------------------------------------------------------------------------

export interface Credit {
  title: string;
  homepage: string | null;
  licence: string;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/**
 * The entries of Electron's `LICENSES.chromium.html` (Chromium's credits page: one
 * `<div class="product">` per component, with a title, a homepage link and the licence in a
 * `<pre>`), as plain text. Throws when it finds none, so a changed format is noticed.
 */
export function parseChromiumCredits(html: string): Credit[] {
  const credits: Credit[] = [];
  const product =
    /<div class="product">\s*<span class="title">([\s\S]*?)<\/span>([\s\S]*?)<pre>([\s\S]*?)<\/pre>/g;
  for (const match of html.matchAll(product)) {
    const [, title = "", between = "", licence = ""] = match;
    const homepage = /<span class="homepage"><a href="([^"]*)"/.exec(between)?.[1] ?? null;
    credits.push({
      title: decodeEntities(title.replace(/<[^>]*>/g, "")).trim(),
      homepage: homepage === null ? null : decodeEntities(homepage),
      licence: decodeEntities(licence).replace(/\r\n/g, "\n").trimEnd(),
    });
  }
  if (credits.length === 0) {
    throw new Error("Found no entries in Chromium's credits (has the file's format changed?)");
  }
  return credits;
}
