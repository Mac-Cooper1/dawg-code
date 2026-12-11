/**
 * Settings → Plugins' requests (Phase 5, "Plugins and marketplaces", added in round 5): installed
 * plugins and marketplaces, the install preview and confirm, updates, removal, the person's
 * switch and their approval of a plugin's code. Every action answers `{ error }`, a sentence,
 * when the engine refused or could not do it, so the page can say why where the person is
 * looking; none of them throws.
 */
import type {
  MethodName,
  MethodParams,
  MethodResult,
  PluginConfig,
  PluginConfigValue,
  PluginPreview,
  PluginScope,
} from "@dawg/protocol";

/** What `plugins.list` answered. */
export type PluginsListing = MethodResult<"plugins.list">;
export type PluginInstallResult = MethodResult<"plugins.install">;
export type PluginUpdateResult = MethodResult<"plugins.update">;
export type PluginSetEnabledResult = MethodResult<"plugins.setEnabled">;
export type MarketplaceBrowseResult = MethodResult<"plugins.marketplaceBrowse">;

/** A request that did not go through, said as a sentence. */
export interface PluginFailure {
  error: string;
}

export interface PluginActions {
  /** Installed plugins, marketplaces and what settings files offer, for a project or (null) only the person's (`plugins.list`). */
  listPlugins(projectDir: string | null): Promise<PluginsListing | PluginFailure>;
  /**
   * Fetches a plugin and says what it holds, installing nothing (`plugins.preview`): a folder, a
   * git URL, "owner/repo" or "name@marketplace". May reach the network.
   */
  previewPlugin(
    projectDir: string | null,
    source: string,
    /** A marketplace's entry picked from a list: sent named exactly, never as text to read. */
    entry?: { marketplace: string; name: string },
  ): Promise<PluginPreview | PluginFailure>;
  /** Installs exactly what a preview showed (`plugins.install`); counts as approving its code. */
  installPlugin(
    projectDir: string | null,
    previewId: string,
    scope: PluginScope,
  ): Promise<PluginInstallResult | PluginFailure>;
  /** Fetches the plugin again and installs a newer version (`plugins.update`). */
  updatePlugin(
    projectDir: string | null,
    id: string,
    scope?: PluginScope,
  ): Promise<PluginUpdateResult | PluginFailure>;
  /** Removes one of dawg's installs (`plugins.remove`). */
  removePlugin(
    projectDir: string | null,
    id: string,
    scope?: PluginScope,
  ): Promise<{ scope: PluginScope } | PluginFailure>;
  /** The person's switch, written to a `.dawg` settings file (`plugins.setEnabled`). */
  setPluginEnabled(
    projectDir: string | null,
    id: string,
    enabled: boolean,
    scope?: PluginScope,
  ): Promise<PluginSetEnabledResult | PluginFailure>;
  /** Approves a plugin's code as the person saw it (`plugins.approve`). */
  approvePlugin(
    projectDir: string | null,
    id: string,
    hash: string,
  ): Promise<MethodResult<"plugins.approve"> | PluginFailure>;
  /** Adds a marketplace (`plugins.marketplaceAdd`). May reach the network. */
  addMarketplace(
    projectDir: string | null,
    source: string,
  ): Promise<MethodResult<"plugins.marketplaceAdd"> | PluginFailure>;
  /** Fetches one of dawg's marketplaces again, or (null) all of them (`plugins.marketplaceUpdate`). */
  updateMarketplace(
    name: string | null,
  ): Promise<MethodResult<"plugins.marketplaceUpdate"> | PluginFailure>;
  /** Removes one of dawg's marketplaces and the plugins dawg installed from it (`plugins.marketplaceRemove`). */
  removeMarketplace(
    name: string,
  ): Promise<MethodResult<"plugins.marketplaceRemove"> | PluginFailure>;
  /** A marketplace's catalogue (`plugins.marketplaceBrowse`). */
  browseMarketplace(
    projectDir: string | null,
    name: string,
  ): Promise<MarketplaceBrowseResult | PluginFailure>;
  /** Round 9: the values a plugin asks for, and which are set (`plugins.config`). */
  pluginConfig(projectDir: string | null, id: string): Promise<PluginConfig | PluginFailure>;
  /**
   * Round 9: saves values a plugin asks for (`plugins.configure`): its own, or a bundled MCP
   * server's with `server`. A sensitive one goes to the Keychain and is never sent back.
   */
  configurePlugin(
    projectDir: string | null,
    id: string,
    change: { server?: string; values: Record<string, PluginConfigValue>; clear?: string[] },
  ): Promise<PluginConfig | PluginFailure>;
}

type Request = <M extends MethodName>(
  method: M,
  params: MethodParams<M>,
) => Promise<MethodResult<M>>;

/** The plugin actions on an engine connection; `sentence` words a failure. */
export function pluginActions(
  request: Request,
  sentence: (error: unknown) => string,
): PluginActions {
  const attempt = async <T>(run: () => Promise<T>): Promise<T | PluginFailure> => {
    try {
      return await run();
    } catch (error) {
      return { error: sentence(error) };
    }
  };
  return {
    listPlugins: (projectDir) => attempt(() => request("plugins.list", { projectDir })),
    previewPlugin: (projectDir, source, entry) =>
      attempt(() =>
        request("plugins.preview", {
          projectDir,
          source,
          ...(entry === undefined ? {} : { entry }),
        }),
      ),
    installPlugin: (projectDir, previewId, scope) =>
      attempt(() => request("plugins.install", { projectDir, previewId, scope })),
    updatePlugin: (projectDir, id, scope) =>
      attempt(() =>
        request("plugins.update", { projectDir, id, ...(scope === undefined ? {} : { scope }) }),
      ),
    removePlugin: (projectDir, id, scope) =>
      attempt(() =>
        request("plugins.remove", { projectDir, id, ...(scope === undefined ? {} : { scope }) }),
      ),
    setPluginEnabled: (projectDir, id, enabled, scope) =>
      attempt(() =>
        request("plugins.setEnabled", {
          projectDir,
          id,
          enabled,
          ...(scope === undefined ? {} : { scope }),
        }),
      ),
    approvePlugin: (projectDir, id, hash) =>
      attempt(() => request("plugins.approve", { projectDir, id, hash })),
    addMarketplace: (projectDir, source) =>
      attempt(() => request("plugins.marketplaceAdd", { projectDir, source })),
    updateMarketplace: (name) => attempt(() => request("plugins.marketplaceUpdate", { name })),
    removeMarketplace: (name) => attempt(() => request("plugins.marketplaceRemove", { name })),
    browseMarketplace: (projectDir, name) =>
      attempt(() => request("plugins.marketplaceBrowse", { projectDir, name })),
    pluginConfig: (projectDir, id) =>
      attempt(async () => (await request("plugins.config", { projectDir, id })).config),
    configurePlugin: (projectDir, id, change) =>
      attempt(
        async () =>
          (
            await request("plugins.configure", {
              projectDir,
              id,
              ...(change.server === undefined ? {} : { server: change.server }),
              values: change.values,
              ...(change.clear === undefined ? {} : { clear: change.clear }),
            })
          ).config,
      ),
  };
}
