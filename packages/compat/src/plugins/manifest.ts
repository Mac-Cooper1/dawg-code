// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${CLAUDE_PLUGIN_ROOT} and the other variables literally
/**
 * A plugin's manifest, `.claude-plugin/plugin.json` (code.claude.com/docs/en/plugins-reference,
 * "Plugin manifest schema"). The manifest is optional: without one the folder's name names the
 * plugin and its parts are found in their default folders. With one, only `name` is required.
 *
 * Fields dawg does not use are reported, never dropped silently: unknown top-level keys are
 * ignored with a note (as Claude Code strips them with a warning), and documented features dawg
 * does not run yet are named in the plugin's notes.
 */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isWithin } from "../internal/paths.ts";
import { isPlainObject, readJson } from "../report/files.ts";

export const MANIFEST_PATH = path.join(".claude-plugin", "plugin.json");

/** Top-level keys the reference documents. */
export const MANIFEST_KEYS: ReadonlySet<string> = new Set([
  "$schema",
  "name",
  "displayName",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "metadata",
  "icon",
  "documentationUrl",
  "supportUrl",
  "privacyPolicyUrl",
  "termsOfServiceUrl",
  "defaultEnabled",
  "engines",
  "dependencies",
  "network",
  "userConfig",
  "types",
  "channels",
  "skills",
  "commands",
  "agents",
  "hooks",
  "mcpServers",
  "lspServers",
  "outputStyles",
  "workflows",
  "experimental",
]);

/**
 * Documented fields dawg reads but does not act on yet, with what that means for the person.
 * Each is named in the plugin's notes when its manifest sets it.
 */
export const UNSUPPORTED_FIELDS: Readonly<Record<string, string>> = {
  userConfig:
    "userConfig is not supported yet: dawg does not ask for its values, so ${user_config.*} stays as written.",
  channels: "channels are not supported: dawg has no message channels.",
  dependencies:
    "dependencies are not installed by dawg: install the plugins it depends on yourself.",
  engines:
    "engines is not checked: dawg does not compare its version with what the plugin asks for.",
  network:
    "network is not enforced: the plugin's hooks and servers reach the network as they like.",
  workflows: "workflows are not supported yet.",
  experimental: "experimental components (themes, monitors) are not supported.",
  lspServers: "LSP servers are not supported yet.",
};

/**
 * Names dawg uses in folder names and ids (a plugin's, a marketplace's, a catalogue entry's):
 * letters, digits, ".", "_" and "-", starting with a letter or digit, without "..". Narrower than
 * the reference's own rule (no blanks, "@", ":" or path separators), so a name can never be a
 * path ("..") or hide characters people cannot see (NUL, right-to-left marks).
 */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_NAME_LENGTH = 128;
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether `name` may be used in a folder name or an id. */
export function isSafeName(name: string): boolean {
  return name.length <= MAX_NAME_LENGTH && SAFE_NAME.test(name) && !name.includes("..");
}

/** Control characters, and marks that change how text reads without being seen (bidi, zero-width). */
function isInvisible(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xad ||
    code === 0x61c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff
  );
}

/** `text` for a message: characters people cannot see written as escapes, and cut short. */
export function shownName(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    out += isInvisible(code) ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return out.length > 80 ? `${out.slice(0, 79)}…` : out;
}

/**
 * A name that may be used, made from one that may not: a folder's or a repository's name for a
 * plugin without a manifest ("My Plugin" → "My-Plugin"). Null when nothing usable is left.
 */
export function safeNameFrom(text: string): string | null {
  const made = text
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, MAX_NAME_LENGTH);
  return isSafeName(made) ? made : null;
}

export interface ManifestRead {
  /** The manifest file (absolute), whether or not it exists. */
  path: string;
  exists: boolean;
  /** As written; empty without a manifest. */
  data: Record<string, unknown>;
  /** The plugin's name: the manifest's, else the folder's. */
  name: string;
  /** Errors: the plugin cannot be used. */
  problems: string[];
  /** Warnings and what dawg does not do, for people. */
  notes: string[];
}

function text(data: Record<string, unknown>, key: string): string | null {
  const value = data[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Why a plugin name cannot be used, or null when it can. */
export function pluginNameProblem(name: string): string | null {
  if (name === "") return "The plugin's name is empty";
  if (!isSafeName(name)) {
    return `The plugin's name “${shownName(name)}” may hold only letters, digits, “.”, “_” and “-”, must start with a letter or digit, and may not hold “..”`;
  }
  return null;
}

/**
 * Whether `file`, once links are followed, is inside `root`'s real folder. A file that does not
 * exist counts as inside: there is nothing to read. Every file read from a plugin is checked, so a
 * link in its folder cannot make dawg read (and offer to the model) a file outside it.
 */
export async function insideFolder(file: string, root: string): Promise<boolean> {
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    return true;
  }
  try {
    return isWithin(real, await realpath(root));
  } catch {
    return false;
  }
}

/** Reads the manifest of the plugin in `root`. Never throws. */
export async function readManifest(root: string, fallbackName?: string): Promise<ManifestRead> {
  const file = path.join(root, MANIFEST_PATH);
  const folderName = fallbackName ?? path.basename(path.resolve(root));
  const out: ManifestRead = {
    path: file,
    exists: false,
    data: {},
    name: folderName,
    problems: [],
    notes: [],
  };
  // A manifest that is a link leading outside the plugin is not the plugin's to read.
  if (!(await insideFolder(file, root))) {
    out.exists = true;
    out.problems.push(".claude-plugin/plugin.json leads outside the plugin's folder.");
    return out;
  }
  const read = await readJson(file);
  out.exists = read.kind !== "missing";
  if (read.kind === "missing") {
    const problem = pluginNameProblem(folderName);
    if (problem !== null) out.problems.push(`${problem}.`);
    return out;
  }
  if (read.kind === "invalid") {
    out.problems.push(`.claude-plugin/plugin.json: ${read.message}`);
    return out;
  }
  if (!isPlainObject(read.data)) {
    out.problems.push(".claude-plugin/plugin.json should hold a JSON object.");
    return out;
  }
  out.data = read.data;
  const name = read.data.name;
  if (typeof name !== "string" || name.trim() === "") {
    out.problems.push("The manifest needs a name, as documented.");
  } else {
    out.name = name.trim();
    const problem = pluginNameProblem(out.name);
    if (problem !== null) out.problems.push(`${problem}.`);
    else if (!KEBAB.test(out.name)) {
      out.notes.push(
        `The name “${out.name}” is not kebab-case, as the docs ask; it is used as written.`,
      );
    }
  }
  for (const key of ["version", "description", "homepage", "repository", "license"]) {
    const value = read.data[key];
    if (value !== undefined && typeof value !== "string") {
      out.notes.push(`${key} should be text, so it is ignored.`);
    }
  }
  for (const key of Object.keys(read.data)) {
    if (!MANIFEST_KEYS.has(key)) {
      out.notes.push(`Unknown field “${key}” is ignored, as Claude Code ignores it.`);
    } else if (UNSUPPORTED_FIELDS[key] !== undefined) {
      out.notes.push(UNSUPPORTED_FIELDS[key] as string);
    }
  }
  return out;
}

/** The manifest's text fields, for people. */
export function manifestText(data: Record<string, unknown>): {
  version: string | null;
  description: string | null;
  author: string | null;
} {
  const author = data.author;
  return {
    version: text(data, "version"),
    description: text(data, "description"),
    author: isPlainObject(author)
      ? text(author, "name")
      : typeof author === "string"
        ? author
        : null,
  };
}

/** `defaultEnabled` as written; true when absent, as documented. */
export function defaultEnabled(data: Record<string, unknown>): boolean {
  return data.defaultEnabled !== false;
}

export type ComponentPath =
  | { ok: true; path: string }
  | {
      ok: false;
      problem: string /** True when it is a reason to refuse the whole plugin. */;
      fatal: boolean;
    };

/**
 * A path the manifest gives for a component, checked as documented: relative, starting with
 * `./` (or `.` itself where allowed), without `..` or backslashes, inside the plugin's folder
 * once links are followed, and existing.
 */
export async function componentPath(
  root: string,
  value: unknown,
  component: string,
  options: { allowDot?: boolean } = {},
): Promise<ComponentPath> {
  if (typeof value !== "string" || value.trim() === "") {
    return {
      ok: false,
      problem: `${component} path should be text starting with “./”.`,
      fatal: false,
    };
  }
  const written = value.trim();
  const dot = options.allowDot === true && (written === "." || written === "./");
  if (!dot && !written.startsWith("./")) {
    return {
      ok: false,
      problem: `${component} path must start with “./”: ${written}`,
      fatal: false,
    };
  }
  if (written.includes("\\") || written.split("/").includes("..")) {
    return {
      ok: false,
      problem: `${component} path escapes plugin directory: ${written}`,
      fatal: true,
    };
  }
  const base = path.resolve(root);
  const resolved = path.resolve(base, written);
  if (!isWithin(resolved, base)) {
    return {
      ok: false,
      problem: `${component} path escapes plugin directory: ${written}`,
      fatal: true,
    };
  }
  try {
    await stat(resolved);
  } catch {
    return { ok: false, problem: `${component} path not found: ${written}`, fatal: false };
  }
  // A link inside the folder may still point outside it.
  try {
    const [realRoot, real] = await Promise.all([realpath(base), realpath(resolved)]);
    if (!isWithin(real, realRoot)) {
      return {
        ok: false,
        problem: `${component} path escapes plugin directory: ${written}`,
        fatal: true,
      };
    }
  } catch {
    return { ok: false, problem: `${component} path not found: ${written}`, fatal: false };
  }
  return { ok: true, path: resolved };
}

/** A manifest field that may be one path or a list of them, as a list (empty when absent). */
export function pathList(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}
