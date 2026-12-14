/**
 * Shared types for settings. See docs/specs/phase-2-engine-core.md, "Settings" and "Permissions".
 *
 * This file is a contract between the settings loader in this package and the permission engine
 * in @dawg/engine. Change it deliberately.
 */
import type { PermissionMode } from "@dawg/protocol";
import type { SandboxSettings } from "./sandbox/settings.ts";

/**
 * Where a setting came from, highest precedence first:
 * command-line flags, rules added during the session, the project's personal file, the project's
 * shared file, the user's file.
 */
export type SettingsSource = "flags" | "session" | "local" | "project" | "user";

/** Which config family a file belongs to. `.claude` files are read, never written. */
export type SettingsOrigin = "dawg" | "claude";

export interface SettingsFileRef {
  source: SettingsSource;
  /** Null for sources that are not files (flags, session). */
  origin: SettingsOrigin | null;
  /** Absolute path, or null for sources that are not files. */
  path: string | null;
  /**
   * Added (Phase 5, round 9): set on a rule a skill's `allowed-tools` grants, by the skill's
   * name, so a project's skill is named as such (engine `permissions/auto/rules.ts`).
   */
  skill?: string;
  /** Round 9 review: set on a rule an agent's `tools` grant, by the agent's name, likewise. */
  agent?: string;
}

/** One permission rule exactly as written, for example `Bash(npm run test *)`. */
export interface PermissionRule {
  rule: string;
  from: SettingsFileRef;
  /**
   * Added (Phase 5, round 9): the person's own file (or the command line) that has the same rule
   * too, when `from` is a project's file, which is found first. The rule is then the person's
   * own: auto mode lets it work as their rules do (engine `permissions/auto/rules.ts`).
   */
  ownCopy?: SettingsFileRef;
}

export interface PermissionSettings {
  /** Combined across every level. Order: highest-precedence source first. */
  allow: PermissionRule[];
  ask: PermissionRule[];
  deny: PermissionRule[];
  /** The mode a session starts in, when a level sets one. Highest precedence wins. */
  defaultMode: PermissionMode | null;
  /** Extra working directories, absolute, combined across levels, no duplicates. */
  additionalDirectories: string[];
  /**
   * Added in review (Phase 5, round 7): the directories of `additionalDirectories` that only a
   * project's own settings files add (shared or personal, `.claude` or `.dawg`), not the flags or
   * the person's own files. Auto mode does not trust them as working directories. Absent where
   * settings were built by hand: none.
   */
  projectDirectories?: string[];
  /** True when any level turns the bypass mode off. */
  bypassDisabled: boolean;
}

/** A problem found in one settings file. The loader never throws for a bad file. */
export interface SettingsProblem {
  path: string;
  /** Dotted path of the offending key, when the problem is about one key. */
  key: string | null;
  message: string;
}

export interface LoadedSettingsFile extends SettingsFileRef {
  path: string;
  exists: boolean;
  /** Keys present in the file that this version does not use. */
  ignoredKeys: string[];
}

/** The merged result of every settings level. */
export interface Settings {
  permissions: PermissionSettings;
  /** Environment variables for the session and its child processes. Higher levels override. */
  env: Record<string, string>;
  /**
   * Added (Phase 4, sandbox): the `sandbox` key of every level, merged. Absent where settings
   * were built by hand; absent means the documented default, the sandbox off.
   */
  sandbox?: SandboxSettings;
  /** Every file that was looked at, highest precedence first, whether or not it exists. */
  files: LoadedSettingsFile[];
  problems: SettingsProblem[];
  /**
   * Added in review (round 6): the scheduled prompts' switches, read level by level rather than
   * as `env` merges them (schedule/switches.ts). Absent where settings were built by hand.
   */
  scheduling?: SchedulingSwitches;
  /**
   * Added (Phase 5, round 7): auto mode's settings. Absent where settings were built by hand;
   * absent means dawg's defaults and auto mode not turned off.
   */
  autoMode?: AutoModeSettings;
}

/**
 * Added (Phase 5, round 7): the documented `autoMode` key (code.claude.com/docs/en/
 * auto-mode-config), read only from the person's own files: a project's files, shared or
 * personal, `.claude` or `.dawg`, never change what auto mode allows (they are reported as
 * ignored), as the docs say of `.claude/settings.json` and `.claude/settings.local.json`.
 *
 * Each list holds prose rules for the classifier, combined across the person's files, highest
 * precedence first, with `"$defaults"` kept where it was written: the engine puts dawg's own
 * defaults there. Null when no file sets the list, which means the defaults alone.
 */
export interface AutoModeSettings {
  environment: string[] | null;
  allow: string[] | null;
  /** `soft_deny` in the file. */
  softDeny: string[] | null;
  /** `hard_deny` in the file. */
  hardDeny: string[] | null;
  /** `classifyAllShell`: shell allow rules do not apply in auto mode; every command is judged. */
  classifyAllShell: boolean;
  /**
   * `permissions.disableAutoMode: "disable"` in any file. Documented for managed settings, which
   * dawg does not have; since it only takes a mode away, any file may set it.
   */
  disabled: boolean;
  /**
   * Added (Phase 5, round 9): `CLAUDE_CODE_AUTO_MODE_MODEL` from the command line's `env` or the
   * person's own files, and the file it is in (`"<command line>"` for the flags); null when
   * neither sets it. A project's file is not read for it. The name is mapped, not obeyed: the
   * check runs on the helper model, else the session's (engine `permissions/auto/model.ts`).
   * Absent where settings were built by hand: none.
   */
  model?: { name: string; from: string } | null;
}

export interface SchedulingSwitches {
  /** CLAUDE_CODE_DISABLE_CRON is on in the flags or any settings file. */
  cronDisabled: boolean;
  /** CLAUDE_CODE_LOOP_KEEPALIVE from the flags or the person's own files; null when neither sets it. */
  loopKeepalive: string | null;
}
