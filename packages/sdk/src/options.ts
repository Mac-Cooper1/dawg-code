/**
 * Added (round 8): the Agent SDK options dawg took on in this round, checked and turned into
 * what the engine is told. query.ts keeps the older ones.
 *
 * - `effort`, `thinking` and `maxThinkingTokens` become one of Claude Code's effort levels, which
 *   the session maps onto the levels its model offers, as the CLI's `--effort` does.
 * - `tools` limits the built-in tools every session of the query offers (engine-main.ts).
 * - `settings` is read here (a file is only ever read) and the keys dawg can apply go to the
 *   engine as the flag settings level; a key it cannot apply that would limit or add to what
 *   runs is refused, and the rest are reported.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { PermissionModeSchema } from "@dawg/protocol";
import type { EffortLevel, Options, PermissionMode, ThinkingConfig } from "./types.ts";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** `extraArgs` keys dawg takes; Claude Code's other flags are for an executable dawg does not run. */
export const REPLAY_USER_MESSAGES = "replay-user-messages";

/** A settings file, or a JSON string, is read only up to this. */
const SETTINGS_MAX_BYTES = 1024 * 1024;

type Fail = (message: string) => never;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** Checks the round 8 options, failing at once on a mistake. */
export function checkMoreOptions(options: Options, fail: Fail): void {
  if (options.effort !== undefined && !EFFORT_LEVELS.includes(options.effort)) {
    fail(`effort is one of ${EFFORT_LEVELS.join(", ")}.`);
  }
  const thinking = options.thinking as unknown;
  if (thinking !== undefined) {
    if (
      !isPlainObject(thinking) ||
      (thinking.type !== "adaptive" && thinking.type !== "enabled" && thinking.type !== "disabled")
    ) {
      fail(
        'thinking is { type: "adaptive" }, { type: "enabled", budgetTokens }, or { type: "disabled" }.',
      );
    }
    const budget = thinking.budgetTokens;
    if (budget !== undefined && (!Number.isInteger(budget) || (budget as number) < 0)) {
      fail("thinking.budgetTokens is a whole number of tokens.");
    }
  }
  const max = options.maxThinkingTokens;
  if (max !== undefined && (!Number.isInteger(max) || max < 0)) {
    fail("maxThinkingTokens is a whole number of tokens.");
  }
  const tools = options.tools as unknown;
  if (
    tools !== undefined &&
    !isStringList(tools) &&
    !(
      isPlainObject(tools) &&
      tools.type === "preset" &&
      (tools.preset === "dawg" || tools.preset === "claude_code")
    )
  ) {
    fail('tools is a list of tool names, or { type: "preset", preset: "claude_code" }.');
  }
  const skills = options.skills as unknown;
  if (skills !== undefined && skills !== "all" && !isStringList(skills)) {
    fail('skills is "all" or a list of skill names.');
  }
  const settings = options.settings as unknown;
  if (settings !== undefined && typeof settings !== "string" && !isPlainObject(settings)) {
    fail("settings is a settings object, a JSON string, or a settings file's path.");
  }
  if (typeof settings === "string" && settings.trim() === "") fail("settings is empty.");
  const extra = options.extraArgs as unknown;
  if (extra !== undefined) {
    if (!isPlainObject(extra)) fail("extraArgs is an object of flags.");
    const other = Object.keys(extra).filter((key) => key !== REPLAY_USER_MESSAGES);
    if (other.length > 0) {
      fail(
        `extraArgs takes only "${REPLAY_USER_MESSAGES}": the others (${other.join(", ")}) are flags for Claude Code's executable, which dawg does not run, and running without them could do what they were meant to prevent.`,
      );
    }
  }
  if (options.onElicitation !== undefined && typeof options.onElicitation !== "function") {
    fail("onElicitation is a function.");
  }
  for (const key of [
    "enableFileCheckpointing",
    "includeHookEvents",
    "forwardSubagentText",
  ] as const) {
    if (options[key] !== undefined && typeof options[key] !== "boolean")
      fail(`${key} is true or false.`);
  }
}

/** Whether replayed user messages were asked for (`extraArgs: { "replay-user-messages": null }`). */
export function replaysUserMessages(options: Options): boolean {
  return options.extraArgs !== undefined && REPLAY_USER_MESSAGES in options.extraArgs;
}

/**
 * A reasoning budget in tokens as an effort level. The bands are dawg's: Claude Code's levels
 * name no budgets.
 */
export function levelForBudget(tokens: number): EffortLevel {
  if (tokens <= 0) return "low";
  if (tokens <= 4_096) return "low";
  if (tokens <= 16_384) return "medium";
  if (tokens <= 32_768) return "high";
  if (tokens <= 65_536) return "xhigh";
  return "max";
}

/** The level a `thinking` setting asks for; null leaves the model's default. */
export function levelForThinking(thinking: ThinkingConfig): EffortLevel | null {
  if (thinking.type === "adaptive") return null;
  if (thinking.type === "disabled") return "low";
  return thinking.budgetTokens === undefined ? "high" : levelForBudget(thinking.budgetTokens);
}

/**
 * The effort the query asks for: `effort`, else `thinking`, else `maxThinkingTokens`, else the
 * settings' `effortLevel`. Null leaves the model's default.
 */
export function wantedEffort(
  options: Options,
  settingsLevel: EffortLevel | null = null,
): EffortLevel | null {
  if (options.effort !== undefined) return options.effort;
  if (options.thinking !== undefined) return levelForThinking(options.thinking);
  if (options.maxThinkingTokens !== undefined) return levelForBudget(options.maxThinkingTokens);
  return settingsLevel;
}

/** The built-in tools `tools` names, or null for all of them. */
export function toolNames(options: Options): string[] | null {
  const tools = options.tools;
  if (tools === undefined || !Array.isArray(tools)) return null;
  return [...new Set(tools.map((name) => name.trim()).filter((name) => name !== ""))];
}

/** The skills `skills` names, or null for all of them. */
export function skillNames(options: Options): string[] | null {
  const skills = options.skills;
  if (skills === undefined || skills === "all") return null;
  return [...new Set(skills.map((name) => name.trim().replace(/^\//, "")).filter((n) => n !== ""))];
}

// ---------------------------------------------------------------------------------------------
// `settings`
// ---------------------------------------------------------------------------------------------

/** What the `settings` option adds to the query, as the flag settings level. */
export interface QuerySettings {
  allow: string[];
  deny: string[];
  mode: PermissionMode | null;
  directories: string[];
  bypassDisabled: boolean;
  env: Record<string, string>;
  model: string | null;
  effort: EffortLevel | null;
  /** Keys read but not applied, for `stderr`. */
  notes: string[];
}

/**
 * Keys dawg cannot apply from this option that would limit what runs or add code that runs:
 * refused rather than dropped. Hooks, MCP servers and plugins come from settings files, which
 * the engine reads itself.
 */
const REFUSED_KEYS = new Set([
  "hooks",
  "disableAllHooks",
  "allowManagedHooksOnly",
  "allowedHttpHookUrls",
  "httpHookAllowedEnvVars",
  "mcpServers",
  "allowedMcpServers",
  "deniedMcpServers",
  "enabledMcpjsonServers",
  "disabledMcpjsonServers",
  "enableAllProjectMcpServers",
  "enabledPlugins",
  "extraKnownMarketplaces",
  "strictKnownMarketplaces",
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "otelHeadersHelper",
  "statusLine",
  "sandbox",
  "autoMode",
  "disableAutoMode",
  "forceLoginMethod",
  "forceLoginOrgUUID",
]);

/** `permissions` keys dawg applies from this option. */
const PERMISSION_KEYS = new Set([
  "allow",
  "deny",
  "defaultMode",
  "additionalDirectories",
  "disableBypassPermissionsMode",
]);

/** Reads `settings`: an object, a JSON string, or a file (read only, never written). */
export async function readQuerySettings(
  value: Options["settings"],
  cwd: string,
): Promise<QuerySettings | null> {
  if (value === undefined) return null;
  let raw: unknown = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (text.startsWith("{")) {
      if (text.length > SETTINGS_MAX_BYTES) throw new Error("The settings option is over 1 MiB.");
      raw = parseJson(text, "The settings option");
    } else {
      const file = path.resolve(cwd, text);
      const info = await stat(file).catch(() => null);
      if (info === null || !info.isFile()) {
        throw new Error(`The settings file ${file} is not a file dawg can read.`);
      }
      if (info.size > SETTINGS_MAX_BYTES)
        throw new Error(`The settings file ${file} is over 1 MiB.`);
      raw = parseJson(await readFile(file, "utf8"), `The settings file ${file}`);
    }
  }
  if (!isPlainObject(raw)) throw new Error("The settings option is not a settings object.");
  return applySettings(raw);
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${what} is not valid JSON (${error instanceof Error ? error.message : String(error)}).`,
    );
  }
}

function applySettings(raw: Record<string, unknown>): QuerySettings {
  const out: QuerySettings = {
    allow: [],
    deny: [],
    mode: null,
    directories: [],
    bypassDisabled: false,
    env: {},
    model: null,
    effort: null,
    notes: [],
  };
  const refuse = (key: string): never => {
    throw new TypeError(
      `query(): dawg cannot apply settings.${key} from the settings option, and running without it could do what it was meant to prevent. Put it in a settings file dawg reads (.dawg/settings.json), or leave it out.`,
    );
  };
  const wrong = (key: string, what: string): never => {
    throw new TypeError(`query(): settings.${key} is ${what}.`);
  };
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || key === "$schema") continue;
    if (REFUSED_KEYS.has(key)) refuse(key);
    switch (key) {
      case "permissions": {
        if (!isPlainObject(value)) wrong(key, "an object");
        const permissions = value as Record<string, unknown>;
        for (const [name, entry] of Object.entries(permissions)) {
          if (entry === undefined) continue;
          if (!PERMISSION_KEYS.has(name)) refuse(`permissions.${name}`);
          if (name === "allow" || name === "deny" || name === "additionalDirectories") {
            if (!isStringList(entry)) wrong(`permissions.${name}`, "a list of strings");
            const list = entry as string[];
            if (name === "allow") out.allow.push(...list);
            else if (name === "deny") out.deny.push(...list);
            else out.directories.push(...list);
          } else if (name === "defaultMode") {
            if (!PermissionModeSchema.safeParse(entry).success) {
              wrong("permissions.defaultMode", "a permission mode");
            }
            out.mode = entry as PermissionMode;
          } else if (entry === "disable") {
            out.bypassDisabled = true;
          }
        }
        break;
      }
      case "env": {
        if (!isPlainObject(value)) wrong(key, "an object of strings");
        for (const [name, text] of Object.entries(value as Record<string, unknown>)) {
          if (typeof text !== "string") wrong(`env.${name}`, "a string");
          out.env[name] = text as string;
        }
        break;
      }
      case "model":
        if (typeof value !== "string" || value === "") wrong(key, "a model id");
        out.model = value as string;
        break;
      case "effortLevel":
        if (!EFFORT_LEVELS.includes(value as EffortLevel)) {
          wrong(key, `one of ${EFFORT_LEVELS.join(", ")}`);
        }
        out.effort = value as EffortLevel;
        break;
      default:
        out.notes.push(
          `dawg does not apply settings.${key} from the settings option; it has no effect.`,
        );
    }
  }
  return out;
}

/**
 * A Claude Code level as one the model offers, as the CLI maps one: the level itself when the
 * model has it, else the highest it has below it, else the lowest above it. Null when the model
 * has none of Claude Code's levels.
 */
export function levelForModel(level: EffortLevel, levels: readonly string[]): string | null {
  if (levels.includes(level)) return level;
  const rank = EFFORT_LEVELS.indexOf(level);
  const known = EFFORT_LEVELS.filter((l) => levels.includes(l));
  const below = known.filter((l) => EFFORT_LEVELS.indexOf(l) < rank);
  return below[below.length - 1] ?? known[0] ?? null;
}
