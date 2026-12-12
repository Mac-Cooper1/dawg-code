/**
 * Round 9: the values a plugin asks for (its manifest's `userConfig`, and each of its MCP bundles'
 * `user_config`), as Claude Code documents them (code.claude.com/docs/en/plugins-reference,
 * "User configuration"). Settings → Plugins, `/plugin configure` and `dawg plugin configure` show
 * and set them.
 *
 * A sensitive value never comes back: an option says only whether it is set. dawg keeps sensitive
 * values in its credential store (the Keychain in the app) and the others in its data root, never
 * in settings or project files, and never in events.
 */
import { z } from "zod";

/** A value: text, a number, true or false, or a list of text (`multiple`). */
export const PluginConfigValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);
export type PluginConfigValue = z.infer<typeof PluginConfigValueSchema>;

/** One value a plugin (or one of its bundles) asks for. */
export const PluginConfigOptionSchema = z.object({
  /** As `${user_config.KEY}` names it. */
  key: z.string().min(1),
  /** directory and file are text naming a path. */
  type: z.enum(["string", "number", "boolean", "directory", "file"]),
  title: z.string(),
  description: z.string(),
  required: z.boolean(),
  /** Asked for masked, kept in the credential store, never sent back. */
  sensitive: z.boolean(),
  /** A list of text. */
  multiple: z.boolean(),
  /** The fixed choices of a text value, or null. */
  choices: z.array(z.string()).nullable(),
  min: z.number().nullable(),
  max: z.number().nullable(),
  /** The manifest's default; null for none (and always for a sensitive option). */
  default: PluginConfigValueSchema.nullable(),
  /** Whether the person has set it. */
  set: z.boolean(),
  /** The value set; null when not set, and always for a sensitive option. */
  value: PluginConfigValueSchema.nullable(),
});
export type PluginConfigOption = z.infer<typeof PluginConfigOptionSchema>;

/** The plugin's own values, or one MCP bundle's. */
export const PluginConfigGroupSchema = z.object({
  /** The bundle's server name; null for the plugin's own values. */
  server: z.string().nullable(),
  /** For people: the plugin's name, or "MCP server <name>". */
  title: z.string(),
  options: z.array(PluginConfigOptionSchema),
  /** Keys of required options with no value. */
  missing: z.array(z.string()),
});
export type PluginConfigGroup = z.infer<typeof PluginConfigGroupSchema>;

export const PluginConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** The plugin's own group first (when it asks for values), then each bundle's. */
  groups: z.array(PluginConfigGroupSchema),
});
export type PluginConfig = z.infer<typeof PluginConfigSchema>;

/** In `PluginInfo` and `PluginPreview`: how many values it asks for, and which are missing. */
export const PluginConfigSummarySchema = z.object({
  options: z.number().int().nonnegative(),
  /** For people: the titles of required values not set ("API token", "db: Password"). */
  missing: z.array(z.string()),
});
export type PluginConfigSummary = z.infer<typeof PluginConfigSummarySchema>;

/** In `PluginInfo` and `PluginPreview`: one plugin it needs (its `dependencies`). */
export const PluginDependencyInfoSchema = z.object({
  /** "name@marketplace". */
  id: z.string().min(1),
  /** The semver range it asks for, or null for any. */
  version: z.string().nullable(),
  installed: z.boolean(),
  enabled: z.boolean(),
  /** Installed, on, and of a version the range allows. */
  satisfied: z.boolean(),
  /**
   * Not installed, and a marketplace dawg knows lists it and may be depended on (the plugin's
   * own, or one its marketplace allows): installing it is offered, after its own preview.
   */
  installable: z.boolean().optional(),
});
export type PluginDependencyInfo = z.infer<typeof PluginDependencyInfoSchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

export const PluginsConfigParamsSchema = z.object({
  projectDir: z.string().min(1).nullable(),
  id: z.string().min(1),
});
export const PluginsConfigResultSchema = z.object({ config: PluginConfigSchema });
export const PluginsConfigMethod = {
  params: PluginsConfigParamsSchema,
  result: PluginsConfigResultSchema,
};

export const PluginsConfigureParamsSchema = z.object({
  projectDir: z.string().min(1).nullable(),
  id: z.string().min(1),
  /** A bundle's server name, to set its values; absent for the plugin's own. */
  server: z.string().min(1).optional(),
  /** Values to set, by key; only the keys given change. */
  values: z.record(z.string(), PluginConfigValueSchema),
  /** Keys whose value is removed (back to the default). */
  clear: z.array(z.string()).optional(),
});
export const PluginsConfigureResultSchema = z.object({ config: PluginConfigSchema });
export const PluginsConfigureMethod = {
  params: PluginsConfigureParamsSchema,
  result: PluginsConfigureResultSchema,
};
