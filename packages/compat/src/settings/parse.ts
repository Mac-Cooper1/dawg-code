import { type PermissionMode, PermissionModeSchema } from "@dawg/protocol";
import { readBoundedFile } from "../internal/bounded-read.ts";
import { parseSandboxSettings, type SandboxFileSettings } from "../sandbox/settings.ts";
import type { SettingsOrigin, SettingsProblem } from "../types.ts";

/** The parts of one settings file this version uses, after lenient validation. */
export interface ParsedSettings {
  allow: string[];
  ask: string[];
  deny: string[];
  defaultMode: PermissionMode | null;
  /** As written in the file; resolved later, when the file's level is known. */
  additionalDirectories: string[];
  bypassDisabled: boolean;
  env: Record<string, string>;
  /** Added (Phase 4, sandbox): the file's `sandbox` key, or null when it has none. */
  sandbox: SandboxFileSettings | null;
  /** Added (Phase 5, round 7): the file's `autoMode` key, or null when it has none. */
  autoMode: AutoModeFileSettings | null;
  /** Added (Phase 5, round 7): `permissions.disableAutoMode` is "disable". */
  autoModeDisabled: boolean;
  ignoredKeys: string[];
  problems: SettingsProblem[];
}

/** Added (Phase 5, round 7): one file's `autoMode`, each list as written (null when absent). */
export interface AutoModeFileSettings {
  environment: string[] | null;
  allow: string[] | null;
  softDeny: string[] | null;
  hardDeny: string[] | null;
  classifyAllShell: boolean | null;
}

export interface ReadSettingsResult extends ParsedSettings {
  exists: boolean;
}

export const PERMISSION_LISTS = ["allow", "ask", "deny"] as const;
export type PermissionListName = (typeof PERMISSION_LISTS)[number];

/** The documented value of `permissions.disableBypassPermissionsMode`. */
const BYPASS_DISABLE_VALUE = "disable";
/** The documented value of `permissions.disableAutoMode`. */
const AUTO_DISABLE_VALUE = "disable";

/**
 * Environment variables that configure Claude Code itself or Anthropic's API (keys, endpoints,
 * model names). They mean nothing to a local model and can hold secrets, so they are never taken
 * from `.claude` files into our sessions or their child processes.
 */
const HOSTED_ENV_PREFIXES = ["ANTHROPIC_", "CLAUDE_CODE_"];

/**
 * Added (round 5): the variables among those that dawg honours, so they are taken from `.claude`
 * files too: the subagent model and the effort levels (engine/src/agents/env.ts). They hold no
 * secrets, and a model name in them is mapped, not obeyed.
 */
const HONOURED_HOSTED_ENV: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL_FORCE",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_SUBAGENT_EFFORT",
  // Round 6: scheduled prompts and loops (engine/src/schedule/runner.ts).
  "CLAUDE_CODE_DISABLE_CRON",
  "CLAUDE_CODE_LOOP_KEEPALIVE",
  // Round 7: workflows' concurrency and their switch (engine/src/workflows).
  "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS",
  "CLAUDE_CODE_DISABLE_WORKFLOWS",
  // Round 9: the model of auto mode's check, mapped as other model names are (./load.ts).
  "CLAUDE_CODE_AUTO_MODE_MODEL",
]);

/**
 * Added (round 9): the model auto mode's check is asked to run on, as documented
 * (code.claude.com/docs/en/permission-modes). Read from the command line's `env` and the person's
 * own files only (./load.ts); mapped, not obeyed (engine `permissions/auto/model.ts`).
 */
export const AUTO_MODE_MODEL_ENV = "CLAUDE_CODE_AUTO_MODE_MODEL";

/** Keys that describe the file rather than configure anything. Not reported as ignored. */
const METADATA_KEYS = new Set(["$schema"]);

function emptyParsed(): ParsedSettings {
  return {
    allow: [],
    ask: [],
    deny: [],
    defaultMode: null,
    additionalDirectories: [],
    bypassDisabled: false,
    env: {},
    sandbox: null,
    autoMode: null,
    autoModeDisabled: false,
    ignoredKeys: [],
    problems: [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/**
 * Turns a permission mode as written in settings or on the command line into ours. Accepts the
 * documented `manual` alias for `default`. Returns null for anything we do not support.
 */
export function parsePermissionMode(value: string): PermissionMode | null {
  if (value === "manual") return "default";
  const parsed = PermissionModeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function readStringList(
  value: unknown,
  key: string,
  path: string,
  problems: SettingsProblem[],
): string[] {
  if (!Array.isArray(value)) {
    problems.push({ path, key, message: `Expected a list of strings, found ${describe(value)}.` });
    return [];
  }
  const out: string[] = [];
  value.forEach((entry, i) => {
    if (typeof entry !== "string") {
      problems.push({
        path,
        key: `${key}[${i}]`,
        message: `Expected a string, found ${describe(entry)}.`,
      });
    } else if (entry.trim() === "") {
      problems.push({ path, key: `${key}[${i}]`, message: "Empty entry skipped." });
    } else {
      out.push(entry);
    }
  });
  return out;
}

function parsePermissions(value: unknown, path: string, into: ParsedSettings): void {
  if (!isPlainObject(value)) {
    into.problems.push({
      path,
      key: "permissions",
      message: `Expected an object, found ${describe(value)}.`,
    });
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    const dotted = `permissions.${key}`;
    switch (key) {
      case "allow":
      case "ask":
      case "deny":
        into[key] = readStringList(entry, dotted, path, into.problems);
        break;
      case "additionalDirectories":
        into.additionalDirectories = readStringList(entry, dotted, path, into.problems);
        break;
      case "defaultMode": {
        if (typeof entry !== "string") {
          into.problems.push({
            path,
            key: dotted,
            message: `Expected a string, found ${describe(entry)}.`,
          });
          break;
        }
        const mode = parsePermissionMode(entry);
        if (mode === null) {
          into.problems.push({
            path,
            key: dotted,
            message: `Permission mode "${entry}" is not supported; ignored.`,
          });
        } else {
          into.defaultMode = mode;
        }
        break;
      }
      case "disableBypassPermissionsMode":
        if (entry === BYPASS_DISABLE_VALUE) {
          into.bypassDisabled = true;
        } else {
          into.problems.push({
            path,
            key: dotted,
            message: `Expected "${BYPASS_DISABLE_VALUE}", found ${JSON.stringify(entry) ?? describe(entry)}; ignored.`,
          });
        }
        break;
      case "disableAutoMode":
        if (entry === AUTO_DISABLE_VALUE) {
          into.autoModeDisabled = true;
        } else {
          into.problems.push({
            path,
            key: dotted,
            message: `Expected "${AUTO_DISABLE_VALUE}", found ${JSON.stringify(entry) ?? describe(entry)}; ignored.`,
          });
        }
        break;
      default:
        into.ignoredKeys.push(dotted);
    }
  }
}

/** The lists of `autoMode`, as the file names them. */
const AUTO_MODE_LISTS = {
  environment: "environment",
  allow: "allow",
  soft_deny: "softDeny",
  hard_deny: "hardDeny",
} as const;

/**
 * Added (Phase 5, round 7): the documented `autoMode` key. Whether a file may set it at all is
 * decided where its level is known (load.ts).
 */
function parseAutoMode(value: unknown, path: string, into: ParsedSettings): void {
  if (!isPlainObject(value)) {
    into.problems.push({
      path,
      key: "autoMode",
      message: `Expected an object, found ${describe(value)}.`,
    });
    return;
  }
  const out: AutoModeFileSettings = {
    environment: null,
    allow: null,
    softDeny: null,
    hardDeny: null,
    classifyAllShell: null,
  };
  for (const [key, entry] of Object.entries(value)) {
    const dotted = `autoMode.${key}`;
    if (Object.hasOwn(AUTO_MODE_LISTS, key)) {
      const name = AUTO_MODE_LISTS[key as keyof typeof AUTO_MODE_LISTS];
      // Round 7 follow-up: a value that is not a list is read as if it were not there, so it
      // never takes dawg's defaults away by mistake; an empty list still does, as documented.
      if (!Array.isArray(entry)) {
        into.problems.push({
          path,
          key: dotted,
          message: `Expected a list of strings, found ${describe(entry)}; ignored, as if it were not there.`,
        });
        continue;
      }
      out[name] = readStringList(entry, dotted, path, into.problems);
    } else if (key === "classifyAllShell") {
      if (typeof entry === "boolean") out.classifyAllShell = entry;
      else {
        into.problems.push({
          path,
          key: dotted,
          message: `Expected true or false, found ${describe(entry)}; ignored.`,
        });
      }
    } else {
      into.ignoredKeys.push(dotted);
    }
  }
  into.autoMode = out;
}

function parseEnv(value: unknown, path: string, origin: SettingsOrigin, into: ParsedSettings) {
  if (!isPlainObject(value)) {
    into.problems.push({
      path,
      key: "env",
      message: `Expected an object, found ${describe(value)}.`,
    });
    return;
  }
  // Built with fromEntries so that a name such as `__proto__` stays an ordinary key.
  const entries: [string, string][] = [];
  for (const [name, entry] of Object.entries(value)) {
    const dotted = `env.${name}`;
    if (
      origin === "claude" &&
      !HONOURED_HOSTED_ENV.has(name) &&
      HOSTED_ENV_PREFIXES.some((p) => name.startsWith(p))
    ) {
      into.ignoredKeys.push(dotted);
      continue;
    }
    if (typeof entry !== "string") {
      into.problems.push({
        path,
        key: dotted,
        message: `Expected a string, found ${describe(entry)}.`,
      });
      continue;
    }
    entries.push([name, entry]);
  }
  into.env = Object.fromEntries(entries);
}

/** Parses the text of one settings file. Never throws; every fault becomes a problem. */
export function parseSettingsText(
  text: string,
  path: string,
  origin: SettingsOrigin,
): ParsedSettings {
  const out = emptyParsed();
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  // An empty file is a file someone created and has not filled in yet, not a broken one.
  if (stripped.trim() === "") return out;

  let data: unknown;
  try {
    data = JSON.parse(stripped);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    out.problems.push({ path, key: null, message: `Not valid JSON, file skipped: ${detail}` });
    return out;
  }
  if (!isPlainObject(data)) {
    out.problems.push({
      path,
      key: null,
      message: `Expected a JSON object at the top level, found ${describe(data)}; file skipped.`,
    });
    return out;
  }

  for (const [key, value] of Object.entries(data)) {
    if (key === "permissions") parsePermissions(value, path, out);
    else if (key === "env") parseEnv(value, path, origin, out);
    else if (key === "sandbox") {
      const read = parseSandboxSettings(value, path);
      out.sandbox = read.settings;
      out.problems.push(...read.problems);
    } else if (key === "autoMode") parseAutoMode(value, path, out);
    else if (!METADATA_KEYS.has(key)) out.ignoredKeys.push(key);
  }
  return out;
}

/**
 * Round 8 (review): the most a settings file may hold. Real ones are a few kilobytes; a larger
 * one is reported and skipped rather than read.
 */
export const MAX_SETTINGS_FILE_BYTES = 4 * 1024 * 1024;

/**
 * Reads and parses one settings file. A missing file is not a problem. Never throws, and never
 * waits on what is at the path: round 8 (review) reads through `readBoundedFile`, so a named pipe,
 * a folder or a device a project ships as its settings file is a problem naming the file, not a
 * read that holds one of Node's file threads for good.
 */
export async function readSettingsFile(
  path: string,
  origin: SettingsOrigin,
): Promise<ReadSettingsResult> {
  const read = await readBoundedFile(path, MAX_SETTINGS_FILE_BYTES);
  const skipped = (message: string): ReadSettingsResult => ({
    ...emptyParsed(),
    exists: true,
    problems: [{ path, key: null, message }],
  });
  switch (read.kind) {
    case "missing":
      return { ...emptyParsed(), exists: false };
    case "not-a-file":
      return skipped("Not a regular file (a folder, a named pipe or a device), file skipped.");
    case "too-large":
      return skipped(
        `Larger than ${MAX_SETTINGS_FILE_BYTES / (1024 * 1024)} MB, too large for a settings file; file skipped.`,
      );
    case "unreadable":
      return skipped(`Could not read the file${read.code === null ? "" : ` (${read.code})`}.`);
    case "ok":
      return { ...parseSettingsText(read.buffer.toString("utf8"), path, origin), exists: true };
  }
}
