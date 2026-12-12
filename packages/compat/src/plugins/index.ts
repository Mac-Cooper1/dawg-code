export {
  type ArchiveEntry,
  ArchiveError,
  type ArchiveLimits,
  DEFAULT_ARCHIVE_LIMITS,
  entryNameProblem,
  extractTarGz,
  extractZip,
  readZip,
  writeZip,
} from "./archive.ts";
export { buildTarGz, buildZip, type TestArchiveEntry } from "./archive-writer.ts";
export {
  PLUGIN_BINS_DIR,
  type PluginBin,
  type PluginBinFile,
  pluginBinDir,
} from "./bin.ts";
export { BUNDLES_DIR, type BundleRead, bundleDir, readBundle } from "./bundles.ts";
export {
  dependencyId,
  describeDependency,
  type PluginDependency,
  parseVersion,
  readDependencies,
  satisfies,
} from "./dependencies.ts";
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
  readNpmSource,
  readPluginSource,
  readSettingsMarketplace,
} from "./marketplace.ts";
export {
  type PluginBundle,
  type PluginLspServer,
  type PluginMcpServer,
  type PluginRead,
  type PluginWorkflow,
  type ReadPluginInput,
  readPlugin,
} from "./read.ts";
export { pluginsReportProvider } from "./report.ts";
export {
  configSummary,
  dependencyInfo,
  missingTitles,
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
  readInlineOffer,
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
  checkUserConfigValue,
  emptySavedConfig,
  hideSecrets,
  MAX_USER_CONFIG_VALUE_CHARS,
  mergeSavedConfigs,
  ownValue,
  PLUGIN_CONFIG_FILE,
  type PluginSecrets,
  type PluginValuesInput,
  pluginConfigFile,
  readClaudePluginConfigs,
  readSavedPluginConfigs,
  readUserConfigSchema,
  type SavedPluginConfig,
  type SavedUserConfig,
  sensitiveTexts,
  type UserConfigOption,
  type UserConfigType,
  type UserConfigValue,
  type UserConfigValues,
  valuesInForce,
} from "./user-config.ts";
export {
  mentionsPluginData,
  type PluginVariables,
  pluginDataDir,
  pluginDataName,
  pluginEnv,
  substituteDeep,
  substitutePluginVariables,
} from "./variables.ts";
