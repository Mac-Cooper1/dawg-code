// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${CLAUDE_PLUGIN_ROOT} and the other variables literally
/**
 * The variables a plugin's files may use (code.claude.com/docs/en/plugins-reference,
 * "Environment variables"): `${CLAUDE_PLUGIN_ROOT}` (the installed plugin's folder),
 * `${CLAUDE_PLUGIN_DATA}` (a folder of its own that survives updates) and `${CLAUDE_PROJECT_DIR}`.
 * They are written into hook commands, MCP server configurations and skill, command and agent
 * bodies, and set in the environment of the hooks and local servers a plugin starts.
 */
import path from "node:path";

export interface PluginVariables {
  /** `${CLAUDE_PLUGIN_ROOT}`: the installed version's folder (absolute). */
  root: string;
  /** `${CLAUDE_PLUGIN_DATA}`: `<data root>/plugins/data/<id>` (absolute). */
  data: string;
  /** `${CLAUDE_PROJECT_DIR}`: the session's project; null where there is none (left as written). */
  projectDir: string | null;
}

const PATTERN = /\$\{(CLAUDE_PLUGIN_ROOT|CLAUDE_PLUGIN_DATA|CLAUDE_PROJECT_DIR)\}/g;

/** `${user_config.KEY}`: values the person sets for a plugin's `userConfig` (./user-config.ts). */
export const USER_CONFIG_PATTERN = /\$\{user_config\.[A-Za-z0-9_-]+\}/;

/** `text` with the plugin variables written in. Unknown variables stay as written. */
export function substitutePluginVariables(text: string, vars: PluginVariables): string {
  return text.replace(PATTERN, (whole, name: string) => {
    if (name === "CLAUDE_PLUGIN_ROOT") return vars.root;
    if (name === "CLAUDE_PLUGIN_DATA") return vars.data;
    return vars.projectDir ?? whole;
  });
}

/**
 * `text` with `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` written in and
 * `${CLAUDE_PROJECT_DIR}` left as written: for skill and command bodies, whose project folder is
 * written in when they are used, part by part, after their `!` commands are found (so a folder's
 * name can never add a command).
 */
export function substitutePluginPaths(text: string, vars: PluginVariables): string {
  return substitutePluginVariables(text, { ...vars, projectDir: null });
}

/** Every string inside `value` (objects and lists, any depth) with the plugin variables written in. */
export function substituteDeep(value: unknown, vars: PluginVariables): unknown {
  if (typeof value === "string") return substitutePluginVariables(value, vars);
  if (Array.isArray(value)) return value.map((item) => substituteDeep(item, vars));
  if (value !== null && typeof value === "object") {
    // Round 9 review: not `out[key] = …`, which for a key named `__proto__` would replace the
    // copy's prototype, so that fields nobody was shown would be read from it.
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substituteDeep(item, vars)]),
    );
  }
  return value;
}

/** Whether any string inside `value` names `${CLAUDE_PLUGIN_DATA}`: then its folder is made. */
export function mentionsPluginData(value: unknown): boolean {
  // "$CLAUDE_PLUGIN_DATA" too: a shell command reads it from its environment.
  return /\$\{?CLAUDE_PLUGIN_DATA\b/.test(JSON.stringify(value ?? null));
}

/**
 * Round 6 review: whether any string inside `value` names `${CLAUDE_PROJECT_DIR}` (or reads
 * `$CLAUDE_PROJECT_DIR`): a command that does runs the project's files, which approving the
 * plugin does not cover.
 */
export function mentionsProjectDir(value: unknown): boolean {
  return /\$\{?CLAUDE_PROJECT_DIR\b/.test(JSON.stringify(value ?? null));
}

/** Whether any string inside `value` names a `${user_config.*}` value. */
export function mentionsUserConfig(value: unknown): boolean {
  return USER_CONFIG_PATTERN.test(JSON.stringify(value ?? null));
}

/**
 * The folder name of a plugin's data: its id with every character other than letters, digits,
 * `_` and `-` written as `-`, as documented ("formatter@acme" → "formatter-acme").
 */
export function pluginDataName(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "-");
}

/** `<data root>/plugins/data/<id>`: dawg's, for every plugin, Claude Code's installs included. */
export function pluginDataDir(storeRoot: string, id: string): string {
  return path.join(path.resolve(storeRoot), "plugins", "data", pluginDataName(id));
}

/** The variables as environment variables, for the hooks and local servers a plugin starts. */
export function pluginEnv(vars: PluginVariables): Record<string, string> {
  return {
    CLAUDE_PLUGIN_ROOT: vars.root,
    CLAUDE_PLUGIN_DATA: vars.data,
    ...(vars.projectDir === null ? {} : { CLAUDE_PROJECT_DIR: vars.projectDir }),
  };
}
