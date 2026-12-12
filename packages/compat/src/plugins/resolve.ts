/**
 * Which plugins apply to a project, whether each is on and approved, and the parts the session's
 * loaders get from them (skills and commands, agents, hooks, MCP servers, output style folders).
 *
 * - Installs: dawg's own (`<data root>/plugins/installed_plugins.json`) and Claude Code's
 *   (`~/.claude/plugins/installed_plugins.json`, read in place). A user install applies
 *   everywhere; a project or local one to its project. dawg's install of an id wins over Claude
 *   Code's.
 * - On or off: `enabledPlugins` in the settings files (./settings.ts). A plugin no settings file
 *   turns on stays off.
 * - Consent: a plugin's hooks and MCP servers, its workflows (round 7 follow-up), and its skills,
 *   commands and agents that run commands or grant tools, are passed on only while the person's
 *   approval covers their hash
 *   (`consent.json`). Installing through dawg after its preview approves it; Claude Code's
 *   installs need one approval in dawg each; an update that changes that code asks again.
 * - A project's settings never install or fetch anything: a plugin they turn on that is not
 *   installed, and a marketplace they name that dawg does not know, are offered to the person.
 */
import path from "node:path";
import type {
  PluginConfigSummary,
  PluginDependencyInfo,
  PluginInfo,
  PluginOffer,
} from "@dawg/protocol";
import { toolGrants } from "../agents/read.ts";
import type { AgentDefinition } from "../agents/types.ts";
import type { HookFile } from "../hooks/read.ts";
import type { OutputStyleFolder } from "../output-styles/types.ts";
import type { SkillDefinition } from "../skills/types.ts";
import { type PluginBin, pluginBinDir } from "./bin.ts";
import { dependencyId, describeDependency, satisfies } from "./dependencies.ts";
import { readMarketplace } from "./marketplace.ts";
import {
  type PluginLspServer,
  type PluginMcpServer,
  type PluginRead,
  type PluginWorkflow,
  readPlugin,
} from "./read.ts";
import { type PluginSettings, readPluginSettings } from "./settings.ts";
import { describeMarketplaceSource, splitPluginId } from "./sources.ts";
import {
  claudePluginsDir,
  INSTALLED_FILE,
  type InstallRecord,
  type KnownMarketplace,
  MARKETPLACES_FILE,
  pluginStoreDir,
  readInstalledPlugins,
  readKnownMarketplaces,
  readPluginConsent,
} from "./store.ts";
import {
  mergeSavedConfigs,
  type PluginSecrets,
  readClaudePluginConfigs,
  readSavedPluginConfigs,
  type SavedPluginConfig,
} from "./user-config.ts";

export interface PluginContext {
  homeDir: string;
  /** dawg's data root (`~/.dawg` by default). */
  storeRoot: string;
  /** The project (absolute), or null for only the person's own setup. */
  projectDir: string | null;
  /** Where the personal files are read from (a worktree's main project); default the project. */
  localDir?: string | null;
  /**
   * Round 9: a plugin's sensitive values (the engine's credential store). Absent for readers
   * that never see them (the report): references to them stay as written.
   */
  secrets?: (id: string) => Promise<PluginSecrets>;
}

/** One installed plugin as it applies here. */
export interface ResolvedPlugin {
  id: string;
  installedBy: "dawg" | "claude";
  record: InstallRecord;
  read: PluginRead;
  enabled: boolean;
  /** The settings file that decides `enabled`; null when none mentions it. */
  enabledIn: string | null;
  consent: PluginInfo["consent"];
  /** Where it came from, for people. */
  sourceText: string;
  /**
   * Round 9: why nothing of it runs although it is on: required values not set, or a plugin it
   * needs missing, off or of another version. Empty when it runs.
   */
  waiting: string[];
}

export interface PluginComponents {
  /** Every installed plugin that applies here, on or off, sorted by id. */
  plugins: ResolvedPlugin[];
  /** What the session's loaders get: only from plugins that are on, valid and approved. */
  skills: SkillDefinition[];
  agents: AgentDefinition[];
  hooks: HookFile[];
  mcpServers: PluginMcpServer[];
  /** Round 6: language servers, in plugin order (the first to claim an extension has it). */
  lspServers: PluginLspServer[];
  outputStyleFolders: OutputStyleFolder[];
  /** Round 7 follow-up: workflow scripts, in plugin order; the engine reads their `meta`. */
  workflows: PluginWorkflow[];
  /** Data folders the parts in use name, to be made before they run. */
  dataDirs: string[];
  /**
   * Round 9: the folders of the plugins' commands, in plugin order: they go on the PATH of the
   * Bash tool's commands after the person's own folders. Empty here: the engine fills it once it
   * has made the folders `bins` names (review fix: never a plugin's own `bin/`).
   */
  binDirs: string[];
  /** Round 9 review: the folder of each plugin in force's listed commands, to be made. */
  bins: PluginBin[];
  /** What settings ask for that the person has not installed or added. */
  offers: PluginOffer[];
  /** Marketplaces Claude Code knows (read in place). */
  claudeMarketplaces: KnownMarketplace[];
  /** Marketplaces dawg added. */
  dawgMarketplaces: KnownMarketplace[];
  settings: PluginSettings;
}

/** Whether an install applies to `projectDir`. */
function applies(record: InstallRecord, projectDirs: readonly string[]): boolean {
  if (record.scope === "user") return true;
  return record.projectPath !== null && projectDirs.includes(record.projectPath);
}

const SCOPE_RANK = { local: 3, project: 2, user: 1 } as const;

/** The install of an id that applies here: the narrowest scope. */
function pick(records: readonly InstallRecord[], projectDirs: readonly string[]) {
  return (
    records
      .filter((record) => applies(record, projectDirs))
      .sort((a, b) => SCOPE_RANK[b.scope] - SCOPE_RANK[a.scope])[0] ?? null
  );
}

/** The marketplace entry Claude Code installed a plugin from, read from its own clone. */
async function claudeEntry(
  id: string,
  marketplaces: readonly KnownMarketplace[],
): Promise<Record<string, unknown> | null> {
  const split = splitPluginId(id);
  if (split === null) return null;
  const known = marketplaces.find((m) => m.name === split.marketplace);
  if (known === undefined || known.installLocation === null) return null;
  const read = await readMarketplace(known.installLocation);
  return read.entries.find((entry) => entry.name === split.name)?.raw ?? null;
}

function describeInstallSource(record: InstallRecord, id: string): string {
  const source = record.source;
  if (source === null) return `Claude Code (${splitPluginId(id)?.marketplace ?? id})`;
  switch (source.kind) {
    case "directory":
      return source.path;
    case "github":
      return `github: ${source.repo}${source.ref === undefined ? "" : `#${source.ref}`}`;
    case "git":
      return `${source.url}${source.ref === undefined ? "" : `#${source.ref}`}`;
    case "marketplace":
      return `marketplace ${source.marketplace}`;
  }
}

/** Whether a skill or command runs code consent covers. */
function skillIsCode(def: SkillDefinition): boolean {
  return def.inlineShell || def.allowedTools.length > 0;
}

/** Reads every plugin that applies to a project, and what its sessions get from them. */
export async function resolvePlugins(context: PluginContext): Promise<PluginComponents> {
  const homeDir = path.resolve(context.homeDir);
  const projectDir = context.projectDir === null ? null : path.resolve(context.projectDir);
  const localDir =
    context.localDir === undefined || context.localDir === null
      ? projectDir
      : path.resolve(context.localDir);
  const projectDirs = [projectDir, localDir].filter((dir): dir is string => dir !== null);
  const store = pluginStoreDir(context.storeRoot);
  const claudeDir = claudePluginsDir(homeDir);
  const [
    settings,
    dawgInstalled,
    claudeInstalled,
    consent,
    dawgKnown,
    claudeKnown,
    dawgConfigs,
    claudeConfigs,
  ] = await Promise.all([
    readPluginSettings({ projectDir, homeDir, localDir }),
    readInstalledPlugins(path.join(store, INSTALLED_FILE)),
    readInstalledPlugins(path.join(claudeDir, INSTALLED_FILE)),
    readPluginConsent(context.storeRoot),
    readKnownMarketplaces(path.join(store, MARKETPLACES_FILE)),
    readKnownMarketplaces(path.join(claudeDir, MARKETPLACES_FILE)),
    readSavedPluginConfigs(context.storeRoot),
    readClaudePluginConfigs(homeDir),
  ]);

  const chosen = new Map<string, { record: InstallRecord; by: "dawg" | "claude" }>();
  for (const [id, records] of claudeInstalled.plugins) {
    const record = pick(records, projectDirs);
    if (record !== null) chosen.set(id, { record, by: "claude" });
  }
  for (const [id, records] of dawgInstalled.plugins) {
    const record = pick(records, projectDirs);
    if (record !== null) chosen.set(id, { record, by: "dawg" });
  }

  const plugins: ResolvedPlugin[] = [];
  for (const [id, { record, by }] of [...chosen].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const entry =
      record.source?.kind === "marketplace"
        ? record.source.entry
        : by === "claude"
          ? await claudeEntry(id, claudeKnown.marketplaces)
          : null;
    const saved = mergeSavedConfigs(dawgConfigs.get(id), claudeConfigs.get(id));
    const secrets = await secretsOf(id, saved, context.secrets);
    const read = await readPlugin({
      root: record.installPath,
      id,
      origin: by,
      scope: record.scope,
      storeRoot: context.storeRoot,
      projectDir,
      entry,
      homeDir,
      values: { saved, secrets: secrets === "unreadable" ? null : secrets },
    });
    const decided = settings.decided.get(id);
    const approved = consent.get(id);
    plugins.push({
      id,
      installedBy: by,
      record,
      read,
      enabled: decided?.enabled === true,
      enabledIn: decided?.path ?? null,
      consent:
        read.codeHash === null
          ? "not-needed"
          : approved === read.codeHash
            ? "approved"
            : "needs-approval",
      sourceText: describeInstallSource(record, id),
      // Its values could not be read: it waits, and no other plugin is held back by it.
      waiting: secrets === "unreadable" ? ["Could not read its values in the Keychain."] : [],
    });
  }
  checkWaiting(plugins);

  const out: PluginComponents = {
    plugins,
    skills: [],
    agents: [],
    hooks: [],
    mcpServers: [],
    lspServers: [],
    outputStyleFolders: [],
    workflows: [],
    dataDirs: [],
    binDirs: [],
    bins: [],
    offers: [],
    claudeMarketplaces: claudeKnown.marketplaces,
    dawgMarketplaces: dawgKnown.marketplaces,
    settings,
  };
  for (const plugin of plugins) {
    const { read } = plugin;
    if (!plugin.enabled || read.problems.length > 0 || plugin.waiting.length > 0) continue;
    const code = plugin.consent !== "needs-approval";
    out.skills.push(...read.skills.filter((def) => code || !skillIsCode(def)));
    out.agents.push(...read.agents.filter((def) => code || toolGrants(def).length === 0));
    if (code) {
      out.hooks.push(...read.hooks);
      out.mcpServers.push(...read.mcpServers);
      out.lspServers.push(...read.lspServers);
      out.workflows.push(...read.workflows);
      if (read.usesData) out.dataDirs.push(read.dataDir);
      if (read.binFiles.length > 0) {
        out.bins.push({
          pluginId: plugin.id,
          dir: pluginBinDir(context.storeRoot, plugin.id, read.binFiles),
          files: read.binFiles,
        });
      }
    }
    for (const dir of read.outputStyleDirs) {
      out.outputStyleFolders.push({
        dir,
        label: `plugin ${read.name}`,
        origin: plugin.installedBy,
        scope: plugin.record.scope,
        plugin: true,
        pluginId: plugin.id,
      });
    }
  }

  // What settings ask for and the person has not done.
  for (const setting of settings.decided.values()) {
    if (!setting.enabled || chosen.has(setting.id)) continue;
    out.offers.push({ kind: "plugin", name: setting.id, source: null, declaredIn: setting.path });
  }
  const known = new Set([
    ...dawgKnown.marketplaces.map((m) => m.name),
    ...claudeKnown.marketplaces.map((m) => m.name),
  ]);
  for (const marketplace of settings.marketplaces) {
    if (known.has(marketplace.name)) continue;
    // Round 9: a catalogue written inline in the person's own settings is read in place. One a
    // project's settings write is offered like any marketplace a project asks for: until the
    // person adds it, it answers no dependency and no bare name (review fix).
    if (
      marketplace.source.ok &&
      marketplace.source.source.source === "settings" &&
      marketplace.scope === "user"
    ) {
      continue;
    }
    out.offers.push({
      kind: "marketplace",
      name: marketplace.name,
      source: marketplace.source.ok ? describeMarketplaceSource(marketplace.source.source) : null,
      declaredIn: marketplace.path,
    });
  }
  return out;
}

/**
 * Round 9 review: the sensitive values of `id` from the store, read only when its saved values
 * mark some as set (the store may ask the Keychain, which can fail). Without a store, null (the
 * marks are believed). A read that fails answers "unreadable" for this plugin alone.
 */
async function secretsOf(
  id: string,
  saved: SavedPluginConfig | undefined,
  read: ((id: string) => Promise<PluginSecrets>) | undefined,
): Promise<PluginSecrets | null | "unreadable"> {
  if (read === undefined) return null;
  const marked =
    saved !== undefined &&
    (saved.sensitive.length > 0 ||
      Object.values(saved.mcpServers).some((server) => server.sensitive.length > 0));
  if (!marked) return { options: {}, mcpServers: {} };
  try {
    return await read(id);
  } catch {
    // The reason is not kept: the store's message is not shown, so nothing of a value can leak.
    return "unreadable";
  }
}

/** The titles of the values a plugin still needs, for people. */
export function missingTitles(read: PluginRead): string[] {
  return read.config.missing.map(
    (key) => read.userConfig.find((option) => option.key === key)?.title ?? key,
  );
}

/**
 * Round 9: which plugins that are on wait, and why: a required value not set, or a dependency
 * (documented: checked when plugins load) not installed, off, of a version its range does not
 * allow, or itself waiting. Repeated until nothing changes, so a chain waits as a whole.
 */
function checkWaiting(plugins: ResolvedPlugin[]): void {
  const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  for (const plugin of plugins) {
    if (plugin.read.config.missing.length > 0) {
      plugin.waiting.push(
        `It needs values before it runs: ${missingTitles(plugin.read).join(", ")}.`,
      );
    }
  }
  for (let changed = true, round = 0; changed && round <= plugins.length; round++) {
    changed = false;
    for (const plugin of plugins) {
      if (!plugin.enabled || plugin.waiting.length > 0) continue;
      const marketplace = splitPluginId(plugin.id)?.marketplace ?? "direct";
      for (const dep of plugin.read.dependencies) {
        const id = dependencyId(dep, marketplace);
        const shown = describeDependency(dep, marketplace);
        const other = byId.get(id);
        const version = other?.read.version ?? other?.record.version ?? null;
        const why =
          other === undefined
            ? `Requires ${shown}, which is not installed.`
            : !other.enabled
              ? `Requires ${shown}, which is off.`
              : other.read.problems.length > 0 || other.waiting.length > 0
                ? `Requires ${shown}, which cannot run.`
                : dep.version !== null && (version === null || !satisfies(version, dep.version))
                  ? `Requires ${shown}, but ${version ?? "an unknown version"} is installed.`
                  : null;
        if (why !== null) {
          plugin.waiting.push(why);
          changed = true;
        }
      }
    }
  }
}

/** Round 9: how many values a plugin asks for, and the titles of the required ones missing. */
export function configSummary(read: PluginRead): PluginConfigSummary | undefined {
  const options = read.userConfig.length + read.bundles.reduce((n, b) => n + b.options.length, 0);
  if (options === 0) return undefined;
  const missing = [
    ...missingTitles(read),
    ...read.bundles.flatMap((bundle) =>
      bundle.values.missing.map(
        (key) => `${bundle.name}: ${bundle.options.find((o) => o.key === key)?.title ?? key}`,
      ),
    ),
  ];
  return { options, missing };
}

/** Round 9: a plugin's dependencies, each checked against the plugins installed here. */
export function dependencyInfo(
  read: PluginRead,
  id: string,
  all: readonly ResolvedPlugin[],
): PluginDependencyInfo[] {
  const marketplace = splitPluginId(id)?.marketplace ?? "direct";
  return read.dependencies.map((dep) => {
    const depId = dependencyId(dep, marketplace);
    const other = all.find((plugin) => plugin.id === depId);
    const version = other?.read.version ?? other?.record.version ?? null;
    const enabled = other?.enabled === true;
    return {
      id: depId,
      version: dep.version,
      installed: other !== undefined,
      enabled,
      satisfied:
        enabled &&
        other.read.problems.length === 0 &&
        other.waiting.length === 0 &&
        (dep.version === null || (version !== null && satisfies(version, dep.version))),
    };
  });
}

/**
 * A plugin for the protocol: Settings → Plugins, `/plugin`, `dawg plugin list`. `all` (round 9)
 * is every plugin that applies here, to say which of its dependencies are in place.
 */
export function pluginInfo(
  plugin: ResolvedPlugin,
  all: readonly ResolvedPlugin[] = [],
): PluginInfo {
  const { read } = plugin;
  const notes = [...read.problems, ...read.notes];
  if (plugin.installedBy === "claude") {
    notes.push("Installed with Claude Code: dawg reads it in place and never changes it.");
  }
  if (!plugin.enabled) {
    notes.push(
      plugin.enabledIn === null
        ? "Off: no settings file turns it on."
        : `Off: turned off in ${plugin.enabledIn}.`,
    );
  }
  if (plugin.consent === "needs-approval") {
    notes.push(
      "Its hooks, MCP servers, workflows, and the commands, skills and agents that run commands or grant tools wait for your approval.",
    );
  }
  // Round 9: why it waits, when it is on.
  if (plugin.enabled) notes.push(...plugin.waiting);
  const partial = read.components.some((part) => part.status !== "loaded");
  const status: PluginInfo["status"] =
    read.problems.length > 0
      ? "invalid"
      : // A plugin that waits for values or a dependency keeps its status: `waiting` says why.
        plugin.consent === "needs-approval"
        ? "needs-approval"
        : partial || read.notes.length > 0
          ? "partly-supported"
          : "loaded";
  const components = read.components.map((part) =>
    part.code && plugin.consent === "needs-approval" && part.status !== "not-supported"
      ? { ...part, status: "needs-approval" as const }
      : part,
  );
  return {
    id: plugin.id,
    name: read.name,
    marketplace: splitPluginId(plugin.id)?.marketplace ?? "direct",
    version: read.version ?? plugin.record.version,
    description: read.description,
    installedBy: plugin.installedBy,
    scope: plugin.record.scope,
    installPath: plugin.record.installPath,
    source: plugin.sourceText,
    enabled: plugin.enabled,
    enabledIn: plugin.enabledIn,
    consent: plugin.consent,
    codeHash: read.codeHash,
    status,
    notes,
    components,
    installedAt: plugin.record.installedAt,
    lastUpdated: plugin.record.lastUpdated,
    ...optionalInfo(plugin, all),
  };
}

/** Round 9's fields of `PluginInfo`, each only when it has something to say. */
function optionalInfo(
  plugin: ResolvedPlugin,
  all: readonly ResolvedPlugin[],
): Pick<PluginInfo, "config" | "commands" | "dependencies" | "waiting"> {
  const { read } = plugin;
  const config = configSummary(read);
  return {
    ...(config === undefined ? {} : { config }),
    ...(read.commands.length === 0 ? {} : { commands: read.commands }),
    ...(read.dependencies.length === 0
      ? {}
      : { dependencies: dependencyInfo(read, plugin.id, all) }),
    ...(plugin.enabled && plugin.waiting.length > 0 ? { waiting: plugin.waiting } : {}),
  };
}
