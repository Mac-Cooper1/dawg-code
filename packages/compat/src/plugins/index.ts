export { type PluginFiles, pluginFiles } from "./files.ts";
export {
  componentPath,
  defaultEnabled,
  insideFolder,
  isSafeName,
  MANIFEST_PATH,
  pluginNameProblem,
  readManifest,
  safeNameFrom,
  shownName,
} from "./manifest.ts";
export {
  describePluginSource,
  FULL_SHA,
  gitRefProblem,
  MARKETPLACE_PATH,
  type MarketplaceEntryRead,
  type MarketplaceRead,
  marketplaceNameProblem,
  type PluginSource,
  readMarketplace,
  readPluginSource,
} from "./marketplace.ts";
export {
  type PluginLspServer,
  type PluginMcpServer,
  type PluginRead,
  type PluginWorkflow,
  type ReadPluginInput,
  readPlugin,
} from "./read.ts";
export { pluginsReportProvider } from "./report.ts";
export {
  type PluginComponents,
  type PluginContext,
  pluginInfo,
  type ResolvedPlugin,
  resolvePlugins,
} from "./resolve.ts";
export {
  type MarketplaceSetting,
  type PluginSetting,
  type PluginSettingScope,
  type PluginSettings,
  readPluginSettings,
} from "./settings.ts";
export {
  describeMarketplaceSource,
  INVALID_INSTALL_SOURCE,
  INVALID_MARKETPLACE_SOURCE,
  type InstallInput,
  type MarketplaceSource,
  parseInstallInput,
  parseMarketplaceInput,
  readMarketplaceSource,
  splitPluginId,
} from "./sources.ts";
export {
  CONSENT_FILE,
  claudePluginsDir,
  DIRECT_MARKETPLACE,
  INSTALLED_FILE,
  type InstalledPlugins,
  type InstallRecord,
  type InstallSource,
  type KnownMarketplace,
  MARKETPLACES_FILE,
  PLUGINS_DIR,
  pluginStoreDir,
  readInstalledPlugins,
  readKnownMarketplaces,
  readPluginConsent,
} from "./store.ts";
export {
  mentionsPluginData,
  type PluginVariables,
  pluginDataDir,
  pluginDataName,
  pluginEnv,
  substituteDeep,
  substitutePluginVariables,
} from "./variables.ts";
