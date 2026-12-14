/**
 * Added (Phase 5, round 8): auto mode's rules as `dawg auto-mode config` shows them, for the
 * app's Settings → Permissions (`autoMode.inspect`, ./host-handlers.ts). Built from
 * code.claude.com/docs/en/auto-mode-config ("Inspect the defaults and your effective config").
 *
 * The lists are the ones a session's check gets: `autoMode` from the person's own files only
 * (`~/.dawg/settings.json`, then `~/.claude/settings.json`), each list's entries combined, the
 * first file's first, `"$defaults"` spliced once where it is first written (compat
 * `settings/load.ts`, ./defaults.ts). Each file is read once with compat's reader and parser, so
 * every entry can be named with the file it is written in. A project's files are read only to
 * name the ones whose `autoMode` was not used, and whether one turns auto mode off; nothing in
 * them is taken as the person's.
 *
 * What is sent is bounded (`AUTO_MODE_INSPECT_LIMITS`): settings files are written by tools too,
 * and can hold anything.
 */
import path from "node:path";
import {
  type AutoModeSettings,
  loadSettings,
  type parseSettingsText,
  readSettingsFile,
  type SettingsFileSpec,
  settingsFilePaths,
} from "@dawg/compat";
import {
  AUTO_MODE_INSPECT_LIMITS,
  type AutoModeEffectiveList,
  type AutoModeIgnoredFile,
  type AutoModeListName,
  type AutoModeRule,
  type AutoModeSettingsFile,
  type ResultInput,
} from "@dawg/protocol";
import { DEFAULT_LISTS, DEFAULTS_MARKER } from "./defaults.ts";
import { AUTO_MODE_LIST_KEYS, autoModeListsAsDocumented } from "./inspect.ts";
import { AUTO_MODE_MODEL_VARIABLE, autoModeModelAsked } from "./model.ts";

export type AutoModeInspection = ResultInput<"autoMode.inspect">;

type ParsedFile = ReturnType<typeof parseSettingsText>;

/** One of the person's own files, read once. */
interface OwnRead {
  spec: SettingsFileSpec;
  exists: boolean;
  /** Null when the file is missing. */
  parsed: ParsedFile | null;
}

/**
 * One file through compat's own reader, which a session uses too: only a regular file, at most
 * `MAX_SETTINGS_FILE_BYTES`, never waiting on a named pipe or a device (round 8 review). Anything
 * else is a problem naming the file, in its `problems`.
 */
async function readOwn(spec: SettingsFileSpec): Promise<OwnRead> {
  const read = await readSettingsFile(spec.path, spec.origin);
  return { spec, exists: read.exists, parsed: read.exists ? read : null };
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [cut]`;
}

/** What is wrong with the file, or inside its `autoMode`, as `dawg auto-mode config` says it. */
function fileProblems(read: OwnRead): string[] {
  const all: string[] = [];
  const parsed = read.parsed;
  if (parsed !== null) {
    for (const p of parsed.problems) {
      if (p.key === null) all.push(p.message);
      else if (p.key === "autoMode" || p.key.startsWith("autoMode.")) {
        all.push(`${p.key}: ${p.message}`);
      }
    }
    for (const key of parsed.ignoredKeys) {
      if (key.startsWith("autoMode.")) all.push(`${key} is not an autoMode setting; ignored.`);
    }
  }
  const { problems: max, problemChars } = AUTO_MODE_INSPECT_LIMITS;
  const shown = all.slice(0, all.length > max ? max - 1 : max).map((p) => clip(p, problemChars));
  if (all.length > max) shown.push(`${all.length - shown.length} more problems are not shown.`);
  return shown;
}

/** The `autoMode` keys a file sets, as the docs name them; null when it has no `autoMode`. */
function fileSets(parsed: ParsedFile | null): string[] | null {
  const own = parsed?.autoMode ?? null;
  if (own === null) return null;
  return [
    ...AUTO_MODE_LIST_KEYS.filter(([, field]) => own[field] !== null).map(([key]) => key),
    ...(own.classifyAllShell === null ? [] : ["classifyAllShell"]),
  ];
}

/** An entry, with the file it is written in. */
interface Entry {
  text: string;
  path: string;
}

/**
 * One list as the check gets it, each rule marked. Exactly ./defaults.ts `resolveList`: no file
 * sets it, dawg's defaults; otherwise the entries in order, dawg's defaults where `"$defaults"`
 * first stands, nothing for a later one.
 */
function effectiveList(
  entries: readonly Entry[] | null,
  defaults: readonly string[],
  setBy: string[],
): AutoModeEffectiveList {
  const all: { text: string; from: "default" | "own"; path: string | null }[] = [];
  let splicedAt: number | null = null;
  if (entries === null) {
    for (const text of defaults) all.push({ text, from: "default", path: null });
  } else {
    for (const entry of entries) {
      if (entry.text.trim() === DEFAULTS_MARKER) {
        if (splicedAt === null) {
          splicedAt = all.length;
          for (const text of defaults) all.push({ text, from: "default", path: null });
        }
      } else {
        all.push({ text: entry.text, from: "own", path: entry.path });
      }
    }
  }
  const { rules: max, ruleChars } = AUTO_MODE_INSPECT_LIMITS;
  const rules: AutoModeRule[] = all.slice(0, max).map((rule) => ({
    ...rule,
    text: rule.text.length > ruleChars ? rule.text.slice(0, ruleChars) : rule.text,
    cut: rule.text.length > ruleChars,
  }));
  return {
    rules,
    defaults: entries === null ? "kept" : splicedAt === null ? "replaced" : "spliced",
    splicedAt: splicedAt !== null && splicedAt <= rules.length ? splicedAt : null,
    setBy,
    omitted: all.length - rules.length,
  };
}

/** The person's own `autoMode`, combined as compat combines it, with each entry's file. */
interface OwnAutoMode {
  settings: AutoModeSettings;
  entries: Record<AutoModeListName, Entry[] | null>;
  setBy: Record<AutoModeListName, string[]>;
}

function combine(reads: readonly OwnRead[]): OwnAutoMode {
  const settings: AutoModeSettings = {
    environment: null,
    allow: null,
    softDeny: null,
    hardDeny: null,
    classifyAllShell: false,
    disabled: false,
  };
  const entries: Record<AutoModeListName, Entry[] | null> = {
    allow: null,
    soft_deny: null,
    hard_deny: null,
    environment: null,
  };
  const setBy: Record<AutoModeListName, string[]> = {
    allow: [],
    soft_deny: [],
    hard_deny: [],
    environment: [],
  };
  let classifySet = false;
  for (const read of reads) {
    const parsed = read.parsed;
    if (parsed === null) continue;
    if (parsed.autoModeDisabled) settings.disabled = true;
    const own = parsed.autoMode;
    if (own === null) continue;
    for (const [key, field] of AUTO_MODE_LIST_KEYS) {
      const list = own[field];
      if (list === null) continue;
      settings[field] = [...(settings[field] ?? []), ...list];
      entries[key] = [
        ...(entries[key] ?? []),
        ...list.map((text) => ({ text, path: read.spec.path })),
      ];
      setBy[key].push(read.spec.path);
    }
    if (own.classifyAllShell !== null && !classifySet) {
      settings.classifyAllShell = own.classifyAllShell;
      classifySet = true;
    }
  }
  return { settings, entries, setBy };
}

/** Reads the person's own files, once each, highest precedence first. */
async function readOwnFiles(homeDir: string): Promise<OwnRead[]> {
  return Promise.all(settingsFilePaths(null, homeDir).map(readOwn));
}

/**
 * The person's own `autoMode` settings, as a session gets them (compat `loadSettings` takes them
 * from these two files alone): for the review, which looks only at their own entries.
 */
export async function ownAutoModeSettings(homeDir: string): Promise<AutoModeSettings> {
  return combine(await readOwnFiles(homeDir)).settings;
}

/**
 * What `autoMode.inspect` answers for a project folder (absolute), or null for none. `env` is the
 * engine's environment, read for `CLAUDE_CODE_AUTO_MODE_MODEL` when no file of the person's sets
 * it (round 9); default `process.env`.
 */
export async function inspectAutoMode(options: {
  homeDir: string;
  projectDir: string | null;
  env?: Readonly<Record<string, string | undefined>>;
}): Promise<AutoModeInspection> {
  const homeDir = path.resolve(options.homeDir);
  const projectDir = options.projectDir === null ? null : path.resolve(options.projectDir);
  const reads = await readOwnFiles(homeDir);
  const own = combine(reads);
  const ownPaths = new Set(reads.map((r) => r.spec.path));

  let disabled = own.settings.disabled;
  let ignored: AutoModeIgnoredFile[] = [];
  if (projectDir !== null) {
    // The whole reading a session in the project does, for what its files would have set: their
    // `autoMode` is never used, and `disableAutoMode` from any file turns the mode off.
    const settings = await loadSettings({ projectDir, homeDir });
    if (settings.autoMode?.disabled === true) disabled = true;
    const seen = new Set<string>();
    for (const problem of settings.problems) {
      if (problem.key !== "autoMode" || ownPaths.has(problem.path) || seen.has(problem.path)) {
        continue;
      }
      seen.add(problem.path);
      ignored.push({
        path: problem.path,
        reason: clip(problem.message, AUTO_MODE_INSPECT_LIMITS.problemChars),
      });
    }
    ignored = ignored.slice(0, AUTO_MODE_INSPECT_LIMITS.ignored);
  }

  const defaults = autoModeListsAsDocumented(DEFAULT_LISTS);
  const files: AutoModeSettingsFile[] = reads.map((read) => ({
    path: read.spec.path,
    origin: read.spec.origin,
    exists: read.exists,
    sets: fileSets(read.parsed),
    problems: fileProblems(read),
  }));
  return {
    projectDir,
    lists: {
      allow: effectiveList(own.entries.allow, defaults.allow, own.setBy.allow),
      soft_deny: effectiveList(own.entries.soft_deny, defaults.soft_deny, own.setBy.soft_deny),
      hard_deny: effectiveList(own.entries.hard_deny, defaults.hard_deny, own.setBy.hard_deny),
      environment: effectiveList(
        own.entries.environment,
        defaults.environment,
        own.setBy.environment,
      ),
    },
    defaults,
    files,
    ignored,
    classifyAllShell: own.settings.classifyAllShell,
    disabled,
    model: checkModel(reads, options.env ?? process.env),
  };
}

/**
 * Round 9: what `CLAUDE_CODE_AUTO_MODE_MODEL` asks for, as a session reads it: the first of the
 * person's own files whose `env` sets it, else the engine's environment. A project's files are not
 * read for it (compat `settings/load.ts`).
 */
function checkModel(
  reads: readonly OwnRead[],
  env: Readonly<Record<string, string | undefined>>,
): AutoModeInspection["model"] {
  let model: { name: string; from: string } | null = null;
  for (const read of reads) {
    const name = read.parsed?.env[AUTO_MODE_MODEL_VARIABLE]?.trim() ?? "";
    if (name !== "") {
      model = { name, from: read.spec.path };
      break;
    }
  }
  const asked = autoModeModelAsked({ autoMode: { ...EMPTY_AUTO_MODE, model } }, env);
  return asked === null ? null : { asked: asked.name, from: asked.from };
}

const EMPTY_AUTO_MODE: AutoModeSettings = {
  environment: null,
  allow: null,
  softDeny: null,
  hardDeny: null,
  classifyAllShell: false,
  disabled: false,
};
