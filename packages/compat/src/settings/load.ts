import { join, resolve } from "node:path";
import type { PermissionMode } from "@dawg/protocol";
import { resolveUserPath } from "../internal/paths.ts";
import { mergeSandboxSettings } from "../sandbox/settings.ts";
import { DISABLE_CRON_ENV, envSwitchOn, LOOP_KEEPALIVE_ENV } from "../schedule/switches.ts";
import type {
  AutoModeSettings,
  LoadedSettingsFile,
  PermissionRule,
  Settings,
  SettingsFileRef,
  SettingsOrigin,
  SettingsProblem,
} from "../types.ts";
import type { SettingsFlags } from "./flags.ts";
import {
  AUTO_MODE_MODEL_ENV,
  PERMISSION_LISTS,
  type ReadSettingsResult,
  readSettingsFile,
} from "./parse.ts";

export interface LoadSettingsOptions {
  /** The project's root directory (absolute): a session's working directory. */
  projectDir: string;
  /**
   * Where the personal files (`settings.local.json`) are read from, absolute; default
   * `projectDir`. A worktree session's is its main project: personal files are not committed,
   * so a worktree has none of its own, and anything saved in one would go with it.
   */
  localDir?: string;
  /** The user's home directory (absolute). Tests point this at a temporary directory. */
  homeDir: string;
  flags?: SettingsFlags;
}

/** The settings files' levels, as `SettingsSource` names them. */
export type SettingsFileSource = "local" | "project" | "user";

/** One settings file that applies, whether or not it exists. */
export interface SettingsFileSpec {
  source: SettingsFileSource;
  origin: SettingsOrigin;
  path: string;
}

/** Shown as the `path` of a problem that comes from command-line flags rather than a file. */
export const FLAGS_PROBLEM_PATH = "<command line>";

const FLAGS_REF: SettingsFileRef = { source: "flags", origin: null, path: null };

/**
 * Every settings file, highest precedence first. Within one level our own file outranks the
 * Claude Code file, so a project can override an inherited `.claude` value from `.dawg`.
 * A null project lists only the user's own files. The personal files come from `localDir`
 * (default: the project; see `LoadSettingsOptions.localDir`).
 */
export function settingsFilePaths(
  projectDir: string | null,
  homeDir: string,
  localDir: string | null = projectDir,
): SettingsFileSpec[] {
  const home = resolve(homeDir);
  const user: SettingsFileSpec[] = [
    { source: "user", origin: "dawg", path: join(home, ".dawg", "settings.json") },
    { source: "user", origin: "claude", path: join(home, ".claude", "settings.json") },
  ];
  if (projectDir === null) return user;
  const project = resolve(projectDir);
  const local = resolve(localDir ?? projectDir);
  const userPaths = new Set(user.map((f) => f.path));
  const projectLevels: SettingsFileSpec[] = [
    { source: "local", origin: "dawg", path: join(local, ".dawg", "settings.local.json") },
    { source: "local", origin: "claude", path: join(local, ".claude", "settings.local.json") },
    { source: "project", origin: "dawg", path: join(project, ".dawg", "settings.json") },
    { source: "project", origin: "claude", path: join(project, ".claude", "settings.json") },
  ];
  // When the project is the home directory its shared files are the user's files. Reading them
  // once, as the user's, keeps the user's own choices (such as bypass) usable there.
  return [...projectLevels.filter((f) => !userPaths.has(f.path)), ...user];
}

/**
 * Loads and merges every settings level. Never throws for a bad file: faults are reported in
 * `problems` and the faulty file or key is skipped.
 */
export async function loadSettings(options: LoadSettingsOptions): Promise<Settings> {
  const projectDir = resolve(options.projectDir);
  const localDir = resolve(options.localDir ?? projectDir);
  const homeDir = resolve(options.homeDir);
  const specs = settingsFilePaths(projectDir, homeDir, localDir);
  const parsed: ReadSettingsResult[] = await Promise.all(
    specs.map((spec) => readSettingsFile(spec.path, spec.origin)),
  );
  return mergeSettings({
    projectDir,
    localDir,
    homeDir,
    flags: options.flags ?? {},
    specs,
    parsed,
  });
}

export interface MergeSettingsInput {
  /** Absolute; relative directories in the shared project files resolve against it. */
  projectDir: string;
  /** Absolute, default `projectDir`; relative directories in the personal files resolve against it. */
  localDir?: string;
  /** Absolute. */
  homeDir: string;
  flags: SettingsFlags;
  /** The files, highest precedence first, and what was read from each (same order). */
  specs: readonly SettingsFileSpec[];
  parsed: readonly ReadSettingsResult[];
}

/**
 * Merges files that were already read, as `loadSettings` does. For callers that also need each
 * file on its own (Settings → Permissions), so both views come from one read.
 */
export function mergeSettings(input: MergeSettingsInput): Settings {
  const { projectDir, homeDir, flags, specs, parsed } = input;
  const localDir = input.localDir ?? projectDir;
  const problems: SettingsProblem[] = [];
  const files: LoadedSettingsFile[] = [];
  const lists: Record<(typeof PERMISSION_LISTS)[number], PermissionRule[]> = {
    allow: [],
    ask: [],
    deny: [],
  };
  const seenRules = { allow: new Set<string>(), ask: new Set<string>(), deny: new Set<string>() };
  const addRule = (list: keyof typeof lists, rule: string, from: SettingsFileRef) => {
    if (seenRules[list].has(rule)) {
      // Round 9: a rule a project's file has and the person's own file has too is theirs, though
      // the project's file, read first, is where it is shown from.
      if (from.source === "user" || from.source === "flags") {
        const first = lists[list].find((r) => r.rule === rule);
        if (first !== undefined && first.ownCopy === undefined && isProjectSource(first.from)) {
          first.ownCopy = from;
        }
      }
      return;
    }
    seenRules[list].add(rule);
    lists[list].push({ rule, from });
  };
  const directories: string[] = [];
  const seenDirs = new Set<string>();
  // Review (round 7): directories the flags or the person's own files add, so the rest are known
  // to come from a project's files alone.
  const personDirs = new Set<string>();
  const addDir = (dir: string, byPerson: boolean) => {
    if (byPerson) personDirs.add(dir);
    if (seenDirs.has(dir)) return;
    seenDirs.add(dir);
    directories.push(dir);
  };
  // Candidate modes, highest precedence first, so a rejected one falls through to the next.
  const modes: { mode: PermissionMode; path: string; key: string }[] = [];
  let bypassDisabled = false;
  // Round 7: auto mode's settings, from the person's own files only (types.ts, AutoModeSettings).
  const autoMode: AutoModeSettings = {
    environment: null,
    allow: null,
    softDeny: null,
    hardDeny: null,
    classifyAllShell: false,
    disabled: false,
  };
  let classifyAllShellSet = false;
  const envLayers: Readonly<Record<string, string>>[] = [];
  // Round 6 review: the scheduling switches, level by level (../schedule/switches.ts).
  let cronDisabled = false;
  let loopKeepalive: string | null = null;
  // Round 9: the model auto mode's check is asked to run on, from the person's own levels.
  let autoModeModel: { name: string; from: string } | null = null;
  const personal = (env: Readonly<Record<string, string>>, from: string) => {
    if (envSwitchOn(env[DISABLE_CRON_ENV])) cronDisabled = true;
    loopKeepalive ??= env[LOOP_KEEPALIVE_ENV] ?? null;
    const model = env[AUTO_MODE_MODEL_ENV]?.trim() ?? "";
    if (autoModeModel === null && model !== "") autoModeModel = { name: model, from };
  };

  // Flags.
  for (const rule of flags.allowedTools ?? [])
    if (rule.trim() !== "") addRule("allow", rule, FLAGS_REF);
  for (const rule of flags.disallowedTools ?? [])
    if (rule.trim() !== "") addRule("deny", rule, FLAGS_REF);
  for (const dir of flags.addDirs ?? []) {
    if (dir.trim() !== "") addDir(resolveUserPath(dir, projectDir, homeDir), true);
  }
  if (flags.permissionMode !== undefined) {
    modes.push({ mode: flags.permissionMode, path: FLAGS_PROBLEM_PATH, key: "--permission-mode" });
  }
  if (flags.env) {
    envLayers.push(flags.env);
    personal(flags.env, FLAGS_PROBLEM_PATH);
  }
  if (flags.bypassDisabled === true) bypassDisabled = true;

  // Files, highest precedence first.
  specs.forEach((spec, i) => {
    const result = parsed[i];
    if (!result) return;
    const ref: SettingsFileRef = { source: spec.source, origin: spec.origin, path: spec.path };
    files.push({ ...ref, path: spec.path, exists: result.exists, ignoredKeys: result.ignoredKeys });
    problems.push(...result.problems);

    for (const list of PERMISSION_LISTS) for (const rule of result[list]) addRule(list, rule, ref);

    // Relative entries in project files are relative to the folder the file is in (the
    // personal files may be another folder's); in the user's files, to the home directory,
    // since those files apply to every project.
    const base = spec.source === "user" ? homeDir : spec.source === "local" ? localDir : projectDir;
    for (const dir of result.additionalDirectories) {
      addDir(resolveUserPath(dir, base, homeDir), spec.source === "user");
    }

    if (result.defaultMode !== null) {
      if (result.defaultMode === "bypassPermissions" && spec.source !== "user") {
        problems.push({
          path: spec.path,
          key: "permissions.defaultMode",
          message:
            "A project's own settings cannot start sessions in bypassPermissions mode; ignored. " +
            "Set it in your user settings or pass it on the command line.",
        });
      } else if (result.defaultMode === "auto" && spec.source !== "user") {
        // Round 7: as documented for .claude/settings.json and .claude/settings.local.json.
        problems.push({
          path: spec.path,
          key: "permissions.defaultMode",
          message:
            "A project's own settings cannot start sessions in auto mode; ignored. " +
            "Set it in your user settings or pass --permission-mode auto.",
        });
      } else {
        modes.push({ mode: result.defaultMode, path: spec.path, key: "permissions.defaultMode" });
      }
    }
    if (result.bypassDisabled) bypassDisabled = true;
    if (result.autoModeDisabled) autoMode.disabled = true;
    if (result.autoMode !== null) {
      if (spec.source !== "user") {
        problems.push({
          path: spec.path,
          key: "autoMode",
          message:
            "Auto mode's settings are read only from your own settings (~/.dawg/settings.json, " +
            "~/.claude/settings.json), so a project cannot change what auto mode allows; ignored.",
        });
      } else {
        const own = result.autoMode;
        for (const list of ["environment", "allow", "softDeny", "hardDeny"] as const) {
          const entries = own[list];
          if (entries !== null) autoMode[list] = [...(autoMode[list] ?? []), ...entries];
        }
        if (own.classifyAllShell !== null && !classifyAllShellSet) {
          autoMode.classifyAllShell = own.classifyAllShell;
          classifyAllShellSet = true;
        }
      }
    }
    envLayers.push(result.env);
    if (spec.source === "user") personal(result.env, spec.path);
    else {
      if (envSwitchOn(result.env[DISABLE_CRON_ENV])) cronDisabled = true;
      // Round 9: as auto mode's own settings, its model is the person's choice, not a project's.
      if ((result.env[AUTO_MODE_MODEL_ENV]?.trim() ?? "") !== "") {
        problems.push({
          path: spec.path,
          key: `env.${AUTO_MODE_MODEL_ENV}`,
          message: `${AUTO_MODE_MODEL_ENV} is read only from your own settings (~/.dawg/settings.json, ~/.claude/settings.json), as auto mode's settings are; ignored.`,
        });
      }
    }
  });

  let defaultMode: PermissionMode | null = null;
  for (const candidate of modes) {
    if (candidate.mode === "bypassPermissions" && bypassDisabled) {
      problems.push({
        path: candidate.path,
        key: candidate.key,
        message:
          "bypassPermissions mode is disabled by permissions.disableBypassPermissionsMode; ignored.",
      });
      continue;
    }
    if (candidate.mode === "auto" && autoMode.disabled) {
      problems.push({
        path: candidate.path,
        key: candidate.key,
        message: "Auto mode is turned off by permissions.disableAutoMode; ignored.",
      });
      continue;
    }
    defaultMode = candidate.mode;
    break;
  }

  const merged = new Map<string, string>();
  for (let i = envLayers.length - 1; i >= 0; i--) {
    for (const [name, value] of Object.entries(envLayers[i] ?? {})) merged.set(name, value);
  }
  const env: Record<string, string> = Object.fromEntries(merged);

  const sandbox = mergeSandboxSettings({
    files: specs.map((spec, i) => ({ ...spec, settings: parsed[i]?.sandbox ?? null })),
    projectDir,
    homeDir,
    // Round 7: --permission-mode auto turns the sandbox on for the run, as --sandbox does:
    // auto mode needs it (engine/src/permissions/auto).
    flagEnabled: flags.sandbox === true || (flags.permissionMode === "auto" && !autoMode.disabled),
    flagsPath: FLAGS_PROBLEM_PATH,
  });

  // Set only when there are some, so settings without them read as before.
  const projectDirectories = directories.filter((d) => !personDirs.has(d));
  return {
    permissions: {
      allow: lists.allow,
      ask: lists.ask,
      deny: lists.deny,
      defaultMode,
      additionalDirectories: directories,
      ...(projectDirectories.length === 0 ? {} : { projectDirectories }),
      bypassDisabled,
    },
    env,
    sandbox,
    files,
    problems,
    scheduling: { cronDisabled, loopKeepalive },
    autoMode: { ...autoMode, model: autoModeModel },
  };
}

/** A file inside the project, shared or personal: one a cloned repository can bring. */
function isProjectSource(from: SettingsFileRef): boolean {
  return from.source === "project" || from.source === "local";
}
