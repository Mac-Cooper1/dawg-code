/**
 * Plugins and marketplaces (Phase 5 spec, "Plugins and marketplaces"; added in round 5), as
 * Claude Code documents them (code.claude.com/docs/en/plugins, plugins-reference,
 * plugin-marketplaces): what Settings → Plugins, `/plugin` and `dawg plugin` show and do.
 *
 * A plugin is a folder that bundles commands, skills, agents, hooks and MCP servers. Its parts
 * are namespaced with its name (`/formatter:fmt`), so they never take a name the person's or the
 * project's own files use. dawg installs plugins into its data root (`<data root>/plugins`) and
 * keeps its own record there; plugins installed with Claude Code are read in place, never changed.
 *
 * A plugin is third-party code. Installing shows what it holds first (`plugins.preview`) and
 * installs exactly that (`plugins.install`); its hooks, MCP servers and the skills, commands and
 * agents that run commands or grant tools run only while the person's approval covers them.
 * Network is reached only by preview (when fetching), update and adding or updating a marketplace.
 */
import { z } from "zod";
import { CompatItemStatusSchema } from "./common.ts";
import { PluginConfigSummarySchema, PluginDependencyInfoSchema } from "./plugin-values.ts";

/**
 * Where a plugin is installed or turned on, as Claude Code's scopes: user (every project),
 * project (the project's shared `.dawg/settings.json`), local (the project's personal
 * `.dawg/settings.local.json`).
 */
export const PluginScopeSchema = z.enum(["user", "project", "local"]);
export type PluginScope = z.infer<typeof PluginScopeSchema>;

/** One part of a plugin, as the preview and Settings → Plugins list it. */
export const PluginComponentSchema = z.object({
  /**
   * command and skill: run as `/name`; agent: a subagent type; hook: one handler; mcp-server: one
   * server; other: anything dawg reports but does not run (LSP servers, output styles, themes).
   */
  kind: z.enum(["command", "skill", "agent", "hook", "mcp-server", "other"]),
  /**
   * As the person meets it: "/formatter:fmt", "formatter:reviewer", "PostToolUse (Write|Edit)",
   * "plugin:formatter:db", "LSP server: typescript".
   */
  name: z.string().min(1),
  /**
   * For people: a command's or agent's description; for a hook, the command it runs or the
   * address it sends to; for a server, its command line or URL.
   */
  detail: z.string(),
  status: CompatItemStatusSchema,
  notes: z.array(z.string()),
  /**
   * True for the parts consent covers: hooks, MCP servers, and skills, commands and agents that
   * run shell commands or grant tools.
   */
  code: z.boolean(),
});
export type PluginComponent = z.infer<typeof PluginComponentSchema>;

/**
 * The person's approval of a plugin's code: approved (the parts consent covers are as approved),
 * needs-approval (they are not, so they do not run), not-needed (it has none).
 */
export const PluginConsentSchema = z.enum(["approved", "needs-approval", "not-needed"]);
export type PluginConsent = z.infer<typeof PluginConsentSchema>;

/** An installed plugin, as it applies to one project (or to the person's own setup). */
export const PluginInfoSchema = z.object({
  /** "name@marketplace": the key `enabledPlugins` uses. Direct installs use "@direct". */
  id: z.string().min(1),
  /** The manifest's name: the namespace of its parts. */
  name: z.string().min(1),
  /** The marketplace it came from, or "direct" for a folder or git URL installed as it is. */
  marketplace: z.string().min(1),
  version: z.string().nullable(),
  description: z.string().nullable(),
  /** Who installed it: dawg, or Claude Code (read in place, never changed). */
  installedBy: z.enum(["dawg", "claude"]),
  /** The scope it is installed in. */
  scope: PluginScopeSchema,
  /** The installed folder (absolute). */
  installPath: z.string(),
  /** Where it was installed from, for people: a folder, a git URL, "owner/repo", a marketplace. */
  source: z.string(),
  /** Whether it is on for this project. */
  enabled: z.boolean(),
  /** The settings file whose `enabledPlugins` decides `enabled`; null when none mentions it. */
  enabledIn: z.string().nullable(),
  consent: PluginConsentSchema,
  /** A hash of the parts consent covers; null when it has none. `plugins.approve` takes it. */
  codeHash: z.string().nullable(),
  /**
   * loaded; partly-supported (some parts are not run, `notes` and the parts say which);
   * needs-approval; invalid (its manifest or files cannot be used); not-supported.
   */
  status: CompatItemStatusSchema,
  notes: z.array(z.string()),
  components: z.array(PluginComponentSchema),
  /** ISO dates from the install record; null when unknown. */
  installedAt: z.string().nullable(),
  lastUpdated: z.string().nullable(),
  /** Added (round 9): the values it asks for; absent when it asks for none. */
  config: PluginConfigSummarySchema.optional(),
  /** Added (round 9): the commands its `bin/` puts on the PATH of the Bash tool's commands. */
  commands: z.array(z.string()).optional(),
  /** Added (round 9): the plugins it needs; absent when none. */
  dependencies: z.array(PluginDependencyInfoSchema).optional(),
  /**
   * Added (round 9): why nothing of it runs although it is on (values missing, a dependency
   * missing or off); absent or empty when it runs.
   */
  waiting: z.array(z.string()).optional(),
});
export type PluginInfo = z.infer<typeof PluginInfoSchema>;

/**
 * Something a settings file asks for that dawg does not do by itself: a project's
 * `enabledPlugins` naming a plugin that is not installed, or its `extraKnownMarketplaces` naming
 * a marketplace dawg does not know. Offered to the person; never installed or fetched unasked.
 */
export const PluginOfferSchema = z.object({
  kind: z.enum(["plugin", "marketplace"]),
  /** "name@marketplace" for a plugin; the marketplace's name. */
  name: z.string().min(1),
  /** For a marketplace, its source for people ("github: acme/plugins"); null for a plugin. */
  source: z.string().nullable(),
  /** The settings file that asks for it. */
  declaredIn: z.string(),
});
export type PluginOffer = z.infer<typeof PluginOfferSchema>;

/** A marketplace: a catalogue of plugins (`.claude-plugin/marketplace.json`). */
export const MarketplaceInfoSchema = z.object({
  name: z.string().min(1),
  /** Where it comes from, for people: "github: acme/plugins", a git URL, a folder, a URL. */
  source: z.string(),
  /** Who added it: dawg (its own copy, which it can update), or Claude Code (read in place). */
  addedBy: z.enum(["dawg", "claude"]),
  /** The folder its catalogue is read from; null when it is not on this Mac. */
  installLocation: z.string().nullable(),
  lastUpdated: z.string().nullable(),
  /** How many plugins its catalogue lists; null when it could not be read. */
  pluginCount: z.number().int().nonnegative().nullable(),
  /** Why its catalogue cannot be used, in plain words. */
  problems: z.array(z.string()),
});
export type MarketplaceInfo = z.infer<typeof MarketplaceInfoSchema>;

/** One plugin a marketplace lists. */
export const MarketplaceEntrySchema = z.object({
  name: z.string().min(1),
  /** "name@marketplace", for `plugins.preview`. */
  id: z.string().min(1),
  description: z.string().nullable(),
  version: z.string().nullable(),
  category: z.string().nullable(),
  /** Where its files come from, for people. */
  source: z.string(),
  /** False when dawg cannot fetch its source kind (npm, archive, command); `reason` says why. */
  fetchable: z.boolean(),
  reason: z.string().nullable(),
  /** Whether it is installed (by dawg or Claude Code) for this project. */
  installed: z.boolean(),
});
export type MarketplaceEntry = z.infer<typeof MarketplaceEntrySchema>;

// ---------------------------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------------------------

const ProjectDirSchema = z.string().min(1).nullable();

export const PluginsListParamsSchema = z.object({
  /** The project (absolute), or null for only the person's own setup. */
  projectDir: ProjectDirSchema,
});
export const PluginsListResultSchema = z.object({
  projectDir: z.string().nullable(),
  /** Installed plugins that apply here, by id. */
  plugins: z.array(PluginInfoSchema),
  marketplaces: z.array(MarketplaceInfoSchema),
  offers: z.array(PluginOfferSchema),
  /** dawg's plugin folder (`<data root>/plugins`). */
  storeDir: z.string(),
});
export const PluginsListMethod = {
  params: PluginsListParamsSchema,
  result: PluginsListResultSchema,
};

export const PluginsPreviewParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  /**
   * What to install: a folder ("./formatter", "/Users/me/formatter", "~/formatter"), a git URL,
   * a GitHub "owner/repo" (with "#ref" if wanted), or a marketplace entry "name@marketplace".
   * Ignored when `entry` is given (then only shown).
   */
  source: z.string().min(1),
  /**
   * Added (round 5 review): a marketplace's entry, named exactly, as the app sends one picked
   * from a list (a catalogue's entry, a plugin a settings file turns on). It is never read as
   * typed text, so a name such as "../x" or "owner/repo" cannot become a folder or a repository.
   */
  entry: z.object({ marketplace: z.string().min(1), name: z.string().min(1) }).optional(),
});
/** What a plugin holds, fetched but not installed yet. */
export const PluginPreviewSchema = z.object({
  /** For `plugins.install`: installs exactly what this preview showed. */
  previewId: z.string().min(1),
  id: z.string().min(1),
  name: z.string().min(1),
  marketplace: z.string().min(1),
  version: z.string().nullable(),
  description: z.string().nullable(),
  source: z.string(),
  status: CompatItemStatusSchema,
  notes: z.array(z.string()),
  components: z.array(PluginComponentSchema),
  codeHash: z.string().nullable(),
  /** The scopes it is installed in already. */
  installedIn: z.array(PluginScopeSchema),
  /** Its manifest's `defaultEnabled`: whether installing turns it on. */
  defaultEnabled: z.boolean(),
  /** Added (round 9): the values it will ask for. */
  config: PluginConfigSummarySchema.optional(),
  /** Added (round 9): the commands its `bin/` adds, and those that name one you already have. */
  commands: z.array(z.string()).optional(),
  /** Added (round 9): the plugins it needs, each installed only after you agree to it. */
  dependencies: z.array(PluginDependencyInfoSchema).optional(),
});
export type PluginPreview = z.infer<typeof PluginPreviewSchema>;
export const PluginsPreviewMethod = {
  params: PluginsPreviewParamsSchema,
  result: PluginPreviewSchema,
};

export const PluginsInstallParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  previewId: z.string().min(1),
  /** Default user. project and local need a project. */
  scope: PluginScopeSchema.optional(),
});
export const PluginsInstallResultSchema = z.object({
  plugin: PluginInfoSchema,
  /** The `.dawg` settings file that now turns it on; null when its manifest says to leave it off. */
  settingsPath: z.string().nullable(),
});
export const PluginsInstallMethod = {
  params: PluginsInstallParamsSchema,
  result: PluginsInstallResultSchema,
};

export const PluginsUpdateParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  id: z.string().min(1),
  /** The install to update; default the one that applies here. */
  scope: PluginScopeSchema.optional(),
});
export const PluginsUpdateResultSchema = z.object({
  plugin: PluginInfoSchema,
  from: z.string().nullable(),
  to: z.string().nullable(),
  /** False when it was already at the latest. */
  changed: z.boolean(),
});
export const PluginsUpdateMethod = {
  params: PluginsUpdateParamsSchema,
  result: PluginsUpdateResultSchema,
};

export const PluginsRemoveParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  id: z.string().min(1),
  /** Default the install that applies here. */
  scope: PluginScopeSchema.optional(),
  /** Keep its data folder (`${CLAUDE_PLUGIN_DATA}`). Default false. */
  keepData: z.boolean().optional(),
});
export const PluginsRemoveResultSchema = z.object({ scope: PluginScopeSchema });
export const PluginsRemoveMethod = {
  params: PluginsRemoveParamsSchema,
  result: PluginsRemoveResultSchema,
};

export const PluginsSetEnabledParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  id: z.string().min(1),
  enabled: z.boolean(),
  /** The settings scope to write; default where it is installed. */
  scope: PluginScopeSchema.optional(),
});
export const PluginsSetEnabledResultSchema = z.object({
  /** The `.dawg` settings file written. */
  path: z.string(),
  plugin: PluginInfoSchema.nullable(),
});
export const PluginsSetEnabledMethod = {
  params: PluginsSetEnabledParamsSchema,
  result: PluginsSetEnabledResultSchema,
};

export const PluginsApproveParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  id: z.string().min(1),
  /** The `codeHash` the person saw. Refused when the plugin's code is no longer that. */
  hash: z.string().min(1),
});
export const PluginsApproveResultSchema = z.object({ plugin: PluginInfoSchema });
export const PluginsApproveMethod = {
  params: PluginsApproveParamsSchema,
  result: PluginsApproveResultSchema,
};

export const MarketplaceAddParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  /** "owner/repo", a git URL, a URL to a marketplace.json, a folder or a marketplace.json file. */
  source: z.string().min(1),
});
export const MarketplaceAddResultSchema = z.object({ marketplace: MarketplaceInfoSchema });
export const MarketplaceAddMethod = {
  params: MarketplaceAddParamsSchema,
  result: MarketplaceAddResultSchema,
};

export const MarketplaceUpdateParamsSchema = z.object({
  /** One of dawg's marketplaces, or null for all of them. */
  name: z.string().min(1).nullable(),
});
export const MarketplaceUpdateResultSchema = z.object({
  updated: z.array(MarketplaceInfoSchema),
});
export const MarketplaceUpdateMethod = {
  params: MarketplaceUpdateParamsSchema,
  result: MarketplaceUpdateResultSchema,
};

export const MarketplaceRemoveParamsSchema = z.object({ name: z.string().min(1) });
export const MarketplaceRemoveResultSchema = z.object({
  /** The plugins from it that dawg had installed, now removed. */
  removedPlugins: z.array(z.string()),
});
export const MarketplaceRemoveMethod = {
  params: MarketplaceRemoveParamsSchema,
  result: MarketplaceRemoveResultSchema,
};

export const MarketplaceBrowseParamsSchema = z.object({
  projectDir: ProjectDirSchema,
  name: z.string().min(1),
});
export const MarketplaceBrowseResultSchema = z.object({
  marketplace: MarketplaceInfoSchema,
  entries: z.array(MarketplaceEntrySchema),
});
export const MarketplaceBrowseMethod = {
  params: MarketplaceBrowseParamsSchema,
  result: MarketplaceBrowseResultSchema,
};
