// biome-ignore-all lint/suspicious/noTemplateCurlyInString: plugins write ${user_config.KEY} literally
/**
 * Round 9: a plugin's `userConfig` (code.claude.com/docs/en/plugins-reference, "User
 * configuration"): the values a plugin asks the person for when it is turned on, and a bundled MCP
 * server's own `user_config` (the MCPB manifest's), read the same way.
 *
 * - The schema: keys are identifiers (letters, digits and `_`, not starting with a digit). Each
 *   option is a strict object (an unknown field refuses the plugin, as documented) with `type`
 *   (string, number, boolean, directory or file), `title` and `description`, and optional
 *   `required`, `default`, `options`, `multiple`, `sensitive`, `min` and `max`.
 * - Where values live: dawg's own `<data root>/plugins/config.json` for values that are not
 *   sensitive, and the names of the sensitive ones the person has set; the sensitive values
 *   themselves are in dawg's credential store (the engine's plugins/values.ts), never in a file
 *   this package reads, never in settings, events or logs.
 * - `${user_config.KEY}` is written into MCP and LSP server configurations, exec-form hook `args`
 *   and skill, command and agent text, as documented. In text the model reads, a sensitive value
 *   becomes a placeholder. Shell-form hook commands and MCP `headersHelper` refuse it (a shell
 *   would read the value again), as documented.
 */
import path from "node:path";
import { isPlainObject, readJson } from "../report/files.ts";
import { pluginStoreDir } from "./store.ts";

export type UserConfigType = "string" | "number" | "boolean" | "directory" | "file";
export type UserConfigValue = string | number | boolean | string[];

/** One option a plugin (or a bundled server) asks for. */
export interface UserConfigOption {
  key: string;
  type: UserConfigType;
  title: string;
  description: string;
  required: boolean;
  default: UserConfigValue | null;
  /** A string field's fixed choices, or null. */
  options: string[] | null;
  multiple: boolean;
  sensitive: boolean;
  min: number | null;
  max: number | null;
}

export interface UserConfigSchemaRead {
  options: UserConfigOption[];
  /** Why the schema cannot be used: the plugin (or server) does not load. */
  problems: string[];
}

const TYPES: ReadonlySet<string> = new Set(["string", "number", "boolean", "directory", "file"]);
const FIELDS: ReadonlySet<string> = new Set([
  "type",
  "title",
  "description",
  "required",
  "default",
  "options",
  "multiple",
  "sensitive",
  "min",
  "max",
]);
/** Documented key shape. */
// `__proto__` is refused: written into a plain object it would replace the object's prototype.
const KEY = /^(?!__proto__$)[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `record[key]` when `record` holds `key` itself, never a member every object inherits (such as
 * `constructor`): for every lookup keyed by a name a plugin supplies (round 9 review).
 */
export function ownValue<T>(
  record: Readonly<Record<string, T>> | null | undefined,
  key: string,
): T | undefined {
  return record !== null && record !== undefined && Object.hasOwn(record, key)
    ? record[key]
    : undefined;
}
/** Bounds dawg sets (the docs set none): what one plugin may ask for, and one value's size. */
export const MAX_USER_CONFIG_OPTIONS = 64;
export const MAX_USER_CONFIG_VALUE_CHARS = 16_384;
export const MAX_USER_CONFIG_LIST_ITEMS = 100;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Reads a `userConfig` object. `strict` (a plugin's manifest) refuses unknown fields and a
 * missing title or description, as documented; a bundle's `user_config` (the MCPB spec) is read
 * leniently, its unknown fields ignored.
 */
export function readUserConfigSchema(
  value: unknown,
  label: string,
  strict: boolean,
): UserConfigSchemaRead {
  const out: UserConfigSchemaRead = { options: [], problems: [] };
  if (value === undefined || value === null) return out;
  if (!isPlainObject(value)) {
    out.problems.push(`${label} should map option names to their definitions.`);
    return out;
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_USER_CONFIG_OPTIONS) {
    out.problems.push(`${label} declares more than ${MAX_USER_CONFIG_OPTIONS} options.`);
    return out;
  }
  for (const [key, spec] of entries) {
    const where = `${label}.${key.slice(0, 64)}`;
    if (!KEY.test(key) || key.length > 64) {
      out.problems.push(
        `${label}: “${key.slice(0, 64)}” is not an option name: letters, digits and “_”, not starting with a digit.`,
      );
      continue;
    }
    if (!isPlainObject(spec)) {
      out.problems.push(`${where} should be an object.`);
      continue;
    }
    if (strict) {
      const unknown = Object.keys(spec).filter((field) => !FIELDS.has(field));
      if (unknown.length > 0) {
        out.problems.push(`${where} has unknown fields: ${unknown.slice(0, 5).join(", ")}.`);
        continue;
      }
    }
    const type = spec.type;
    if (typeof type !== "string" || !TYPES.has(type)) {
      out.problems.push(`${where}.type should be string, number, boolean, directory or file.`);
      continue;
    }
    const title = text(spec.title);
    const description = text(spec.description);
    if (strict && (title === null || description === null)) {
      out.problems.push(`${where} needs a title and a description, as documented.`);
      continue;
    }
    const option: UserConfigOption = {
      key,
      type: type as UserConfigType,
      title: (title ?? key).slice(0, 200),
      description: (description ?? "").slice(0, 2000),
      required: spec.required === true,
      default: null,
      options: null,
      multiple: spec.multiple === true,
      sensitive: spec.sensitive === true,
      min: typeof spec.min === "number" && Number.isFinite(spec.min) ? spec.min : null,
      max: typeof spec.max === "number" && Number.isFinite(spec.max) ? spec.max : null,
    };
    if (spec.options !== undefined) {
      const choices = spec.options;
      const plain =
        Array.isArray(choices) &&
        choices.length > 0 &&
        choices.length <= 100 &&
        choices.every(
          (c) => typeof c === "string" && c.length >= 1 && c.length <= 64 && !/[\p{Cc}]/u.test(c),
        );
      if (option.type !== "string" || option.multiple || option.sensitive || !plain) {
        out.problems.push(
          `${where}.options applies to a string that is not multiple or sensitive, as a list of labels of 1 to 64 characters.`,
        );
        continue;
      }
      option.options = [...new Set(choices as string[])];
    }
    if (spec.default !== undefined) {
      const checked = checkUserConfigValue({ ...option, required: false }, spec.default);
      if (!checked.ok) {
        out.problems.push(`${where}.default: ${checked.problem}`);
        continue;
      }
      option.default = checked.value;
    }
    if (option.options !== null && option.default === null && !option.required) {
      out.problems.push(`${where} lists options, so it needs a default among them or required.`);
      continue;
    }
    out.options.push(option);
  }
  return out;
}

export type ValueCheck = { ok: true; value: UserConfigValue } | { ok: false; problem: string };

/**
 * A value for `option`, checked against its type and bounds. Text from a terminal or a JSON
 * object of strings is accepted for numbers ("8") and booleans ("true"), as `--values-stdin`
 * sends single-line strings.
 */
export function checkUserConfigValue(option: UserConfigOption, value: unknown): ValueCheck {
  const bad = (problem: string): ValueCheck => ({ ok: false, problem });
  const noNul = (s: string) => !s.includes("\0");
  switch (option.type) {
    case "number": {
      const n =
        typeof value === "number"
          ? value
          : typeof value === "string" && value.trim() !== ""
            ? Number(value.trim())
            : Number.NaN;
      if (!Number.isFinite(n)) return bad(`${option.title} should be a number.`);
      if (option.min !== null && n < option.min) {
        return bad(`${option.title} should be at least ${option.min}.`);
      }
      if (option.max !== null && n > option.max) {
        return bad(`${option.title} should be at most ${option.max}.`);
      }
      return { ok: true, value: n };
    }
    case "boolean": {
      if (typeof value === "boolean") return { ok: true, value };
      if (value === "true" || value === "false") return { ok: true, value: value === "true" };
      return bad(`${option.title} should be true or false.`);
    }
    default: {
      if (option.multiple) {
        const list = Array.isArray(value)
          ? value
          : typeof value === "string"
            ? value.split("\n").filter((line) => line.trim() !== "")
            : null;
        if (list === null || !list.every((item) => typeof item === "string")) {
          return bad(`${option.title} should be a list of text.`);
        }
        if (list.length > MAX_USER_CONFIG_LIST_ITEMS) {
          return bad(`${option.title} may hold at most ${MAX_USER_CONFIG_LIST_ITEMS} items.`);
        }
        const items = (list as string[]).map((item) => item.trim());
        if (
          items.some((item) => item.length > MAX_USER_CONFIG_VALUE_CHARS || !noNul(item)) ||
          items.join("").length > MAX_USER_CONFIG_VALUE_CHARS * 4
        ) {
          return bad(`${option.title} is too long.`);
        }
        if (option.required && items.length === 0) return bad(`${option.title} is required.`);
        return { ok: true, value: items };
      }
      const s = typeof value === "string" ? value : null;
      if (s === null) return bad(`${option.title} should be text.`);
      if (s.length > MAX_USER_CONFIG_VALUE_CHARS) return bad(`${option.title} is too long.`);
      if (!noNul(s)) return bad(`${option.title} holds a character dawg cannot pass on.`);
      if (option.required && s.trim() === "") return bad(`${option.title} is required.`);
      if (option.options !== null && s !== "" && !option.options.includes(s)) {
        return bad(`${option.title} should be one of: ${option.options.join(", ")}.`);
      }
      return { ok: true, value: s };
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Saved values
// ---------------------------------------------------------------------------------------------

/** dawg's file of values that are not sensitive, under `<data root>/plugins`. */
export const PLUGIN_CONFIG_FILE = "config.json";

/** What is saved for one plugin's options, or one bundled server's. */
export interface SavedUserConfig {
  /** Values that are not sensitive, by key. */
  options: Record<string, UserConfigValue>;
  /** Keys whose value is kept in the credential store (never the value). */
  sensitive: string[];
}

/** What is saved for one plugin: its own options, and each bundled MCP server's. */
export interface SavedPluginConfig extends SavedUserConfig {
  mcpServers: Record<string, SavedUserConfig>;
}

export function emptySavedConfig(): SavedPluginConfig {
  return { options: {}, sensitive: [], mcpServers: {} };
}

function readSaved(value: unknown): SavedUserConfig {
  const out: SavedUserConfig = { options: {}, sensitive: [] };
  if (!isPlainObject(value)) return out;
  if (isPlainObject(value.options)) {
    for (const [key, item] of Object.entries(value.options)) {
      if (!KEY.test(key)) continue;
      if (
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean" ||
        (Array.isArray(item) && item.every((i) => typeof i === "string"))
      ) {
        out.options[key] = item as UserConfigValue;
      }
    }
  }
  if (Array.isArray(value.sensitive)) {
    out.sensitive = value.sensitive.filter(
      (key): key is string => typeof key === "string" && KEY.test(key),
    );
  }
  return out;
}

export function pluginConfigFile(storeRoot: string): string {
  return path.join(pluginStoreDir(storeRoot), PLUGIN_CONFIG_FILE);
}

/** Reads dawg's saved values (not the sensitive ones). Never throws; damaged means none. */
export async function readSavedPluginConfigs(
  storeRoot: string,
): Promise<Map<string, SavedPluginConfig>> {
  const out = new Map<string, SavedPluginConfig>();
  const read = await readJson(pluginConfigFile(storeRoot));
  if (read.kind !== "ok" || !isPlainObject(read.data) || !isPlainObject(read.data.plugins)) {
    return out;
  }
  for (const [id, value] of Object.entries(read.data.plugins)) {
    if (!isPlainObject(value)) continue;
    const servers: Record<string, SavedUserConfig> = {};
    if (isPlainObject(value.mcpServers)) {
      for (const [name, server] of Object.entries(value.mcpServers)) {
        if (name !== "__proto__") servers[name] = readSaved(server);
      }
    }
    out.set(id, { ...readSaved(value), mcpServers: servers });
  }
  return out;
}

/**
 * Claude Code's values that are not sensitive, as a fallback (read in place, never changed):
 * `pluginConfigs["<id>"].options` in the person's own `~/.claude/settings.json`. Only that file
 * counts, as documented: a project's settings could otherwise put values into the commands a
 * plugin runs. dawg's own values win key by key.
 */
export async function readClaudePluginConfigs(
  homeDir: string,
): Promise<Map<string, SavedPluginConfig>> {
  const out = new Map<string, SavedPluginConfig>();
  const read = await readJson(path.join(homeDir, ".claude", "settings.json"));
  if (read.kind !== "ok" || !isPlainObject(read.data) || !isPlainObject(read.data.pluginConfigs)) {
    return out;
  }
  for (const [id, value] of Object.entries(read.data.pluginConfigs)) {
    if (!isPlainObject(value)) continue;
    const servers: Record<string, SavedUserConfig> = {};
    if (isPlainObject(value.mcpServers)) {
      for (const [name, server] of Object.entries(value.mcpServers)) {
        if (name === "__proto__") continue;
        // Claude Code keeps a server's values as the object itself.
        servers[name] = { options: readSaved({ options: server }).options, sensitive: [] };
      }
    }
    out.set(id, { options: readSaved(value).options, sensitive: [], mcpServers: servers });
  }
  return out;
}

/** dawg's saved values over Claude Code's, key by key. */
export function mergeSavedConfigs(
  dawg: SavedPluginConfig | undefined,
  claude: SavedPluginConfig | undefined,
): SavedPluginConfig | undefined {
  if (claude === undefined) return dawg;
  if (dawg === undefined) return claude;
  const servers: Record<string, SavedUserConfig> = { ...claude.mcpServers };
  for (const [name, server] of Object.entries(dawg.mcpServers)) {
    const before = ownValue(servers, name);
    servers[name] = {
      options: { ...(before?.options ?? {}), ...server.options },
      sensitive: server.sensitive,
    };
  }
  return {
    options: { ...claude.options, ...dawg.options },
    sensitive: dawg.sensitive,
    mcpServers: servers,
  };
}

/** Sensitive values from the engine's credential store, by key. */
export interface PluginSecrets {
  options: Record<string, string>;
  mcpServers: Record<string, Record<string, string>>;
}

/** What a plugin is read with: the saved values, and the sensitive ones when the reader has them. */
export interface PluginValuesInput {
  saved: SavedPluginConfig | undefined;
  /** Null when this reader cannot see them (the report): references to them stay as written. */
  secrets: PluginSecrets | null;
}

// ---------------------------------------------------------------------------------------------
// Values in force
// ---------------------------------------------------------------------------------------------

/** The values a plugin's (or a server's) parts get: saved, else the default. */
export interface UserConfigValues {
  /** Every option with a value, sensitive ones included when the engine supplied them. */
  values: Record<string, UserConfigValue>;
  /** Keys of the sensitive options (for placeholders and for hiding them). */
  sensitiveKeys: Set<string>;
  /** Required options with no value: the plugin (or server) does not start. */
  missing: string[];
  /** Keys with a saved value (sensitive ones by their mark), for people. */
  set: string[];
}

/**
 * The values in force for `options`: what is saved, the sensitive ones from `secrets` (the
 * engine's credential store; null when this reader has none, as for the report), else defaults.
 */
export function valuesInForce(
  options: readonly UserConfigOption[],
  saved: SavedUserConfig | undefined,
  secrets: Readonly<Record<string, string>> | null,
): UserConfigValues {
  const out: UserConfigValues = { values: {}, sensitiveKeys: new Set(), missing: [], set: [] };
  for (const option of options) {
    let value: UserConfigValue | undefined;
    let isSet = false;
    if (option.sensitive) {
      out.sensitiveKeys.add(option.key);
      isSet = saved?.sensitive.includes(option.key) === true;
      const secret = ownValue(secrets, option.key);
      if (secret !== undefined) {
        const checked = checkUserConfigValue({ ...option, required: false }, secret);
        if (checked.ok) value = checked.value;
      }
      // A reader that holds the store knows: a value marked set but gone from it (a Keychain item
      // deleted, or saved through another store) is missing, so the plugin waits (review fix).
      if (secrets !== null && value === undefined) isSet = false;
    } else if (saved !== undefined && Object.hasOwn(saved.options, option.key)) {
      const checked = checkUserConfigValue(
        { ...option, required: false },
        ownValue(saved.options, option.key),
      );
      if (checked.ok) {
        value = checked.value;
        isSet = true;
      }
    }
    if (isSet) out.set.push(option.key);
    if (value === undefined && !isSet && option.default !== null) value = option.default;
    if (value !== undefined) out.values[option.key] = value;
    const empty =
      value === undefined ||
      (typeof value === "string" && value.trim() === "") ||
      (Array.isArray(value) && value.length === 0);
    // A sensitive value this reader cannot see counts as present when its mark says it is set.
    if (option.required && empty && !isSet) out.missing.push(option.key);
  }
  return out;
}

/** A value as text: a list joined by commas (for a string field), anything else as written. */
export function valueText(value: UserConfigValue): string {
  return Array.isArray(value) ? value.join(",") : String(value);
}

const REFERENCE = /\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The keys `${user_config.KEY}` names in every string inside `value`. */
export function userConfigReferences(value: unknown): string[] {
  const found = new Set<string>();
  const walk = (item: unknown, depth: number) => {
    if (depth > 20) return;
    if (typeof item === "string") {
      for (const match of item.matchAll(REFERENCE)) found.add(match[1] as string);
    } else if (Array.isArray(item)) {
      for (const child of item) walk(child, depth + 1);
    } else if (isPlainObject(item)) {
      for (const child of Object.values(item)) walk(child, depth + 1);
    }
  };
  walk(value, 0);
  return [...found];
}

/**
 * `text` with `${user_config.KEY}` written in. A key with no value stays as written. With
 * `placeholder`, a sensitive key becomes `[sensitive: KEY]` (text the model reads).
 */
export function substituteUserConfig(
  input: string,
  values: UserConfigValues,
  mode: "all" | "placeholder",
): string {
  return input.replace(REFERENCE, (whole, key: string) => {
    if (mode === "placeholder" && values.sensitiveKeys.has(key)) return `[sensitive: ${key}]`;
    const value = ownValue(values.values, key);
    return value === undefined ? whole : valueText(value);
  });
}

/**
 * Every string inside `value` with `${user_config.KEY}` written in, for MCP and LSP server
 * configurations. In an argument list, a reference standing alone to a `multiple` value becomes
 * one argument per item, as the MCPB spec documents.
 */
export function substituteUserConfigDeep(value: unknown, values: UserConfigValues): unknown {
  if (typeof value === "string") return substituteUserConfig(value, values, "all");
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (typeof item === "string") {
        const alone = /^\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(item);
        const list = alone === null ? undefined : ownValue(values.values, alone[1] as string);
        if (Array.isArray(list)) return list;
      }
      return [substituteUserConfigDeep(item, values)];
    });
  }
  if (isPlainObject(value)) {
    // Not `out[key] = …`: see substituteDeep (./variables.ts) on keys named `__proto__`.
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substituteUserConfigDeep(item, values)]),
    );
  }
  return value;
}

/**
 * Round 9 review: fills `${user_config.KEY}` into the text of an MCP server's definition while
 * the `${VAR}` pass runs: `expand` sees only the text around each reference, so a value comes out
 * exactly as typed, even one holding "${...}". A reference standing alone to a list gives one
 * item each (the MCPB spec's argument lists); elsewhere a list is joined by commas. A key with
 * no value stays as written.
 */
export function userConfigFill(
  values: UserConfigValues,
): (text: string, expand: (part: string) => string) => string[] {
  return (text, expand) => {
    const alone = /^\$\{user_config\.([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(text);
    const list = alone === null ? undefined : ownValue(values.values, alone[1] as string);
    if (Array.isArray(list)) return [...list];
    let out = "";
    let last = 0;
    for (const match of text.matchAll(REFERENCE)) {
      const value = ownValue(values.values, match[1] as string);
      out +=
        expand(text.slice(last, match.index)) + (value === undefined ? match[0] : valueText(value));
      last = match.index + match[0].length;
    }
    return [out + expand(text.slice(last))];
  };
}

/**
 * The documented environment variables for hook processes: `CLAUDE_PLUGIN_OPTION_<KEY>` for every
 * option with a value, the key in upper case. A list is passed as JSON (decided: the docs give no
 * form, and JSON keeps items that hold commas apart).
 */
export function userConfigEnv(values: UserConfigValues): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(values.values)) {
    env[`CLAUDE_PLUGIN_OPTION_${key.toUpperCase()}`] = Array.isArray(value)
      ? JSON.stringify(value)
      : String(value);
  }
  return env;
}

/** The sensitive values in force, as text, so places that show a command can hide them. */
export function sensitiveTexts(values: UserConfigValues): string[] {
  const out: string[] = [];
  for (const key of values.sensitiveKeys) {
    const value = ownValue(values.values, key);
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [String(value)]) {
      if (item.length >= 1) out.push(item);
    }
  }
  return out.sort((a, b) => b.length - a.length);
}

/** `text` with each of `secrets` replaced by "•••", for a line people see. */
export function hideSecrets(input: string, secrets: readonly string[]): string {
  let out = input;
  for (const secret of secrets) {
    if (secret !== "") out = out.split(secret).join("•••");
  }
  return out;
}
