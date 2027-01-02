export {
  HARNESS_PLUGIN_SHARED_DIRECTORY,
  discoverHarnessPlugins,
  inspectSharedChunkDirectory,
  type DiscoverHarnessPluginsOptions,
  type HarnessPluginDiscovery,
  type HarnessPluginDiscoveryDiagnosticCode,
  type InstalledHarnessPlugin,
  type SharedChunkDirectoryStatus,
} from "./discovery.js";
export { HarnessLaunchSettingsStore } from "./launch-settings.js";
export {
  readDesktopExtensionIcon,
  readDesktopExtensionScreenshot,
} from "./desktop-extension-artwork.js";
export { ExtensionDownloadError } from "./desktop-extension-download.js";
export { InvalidHostExtensionManifest } from "./host-extension-package.js";
export { HarnessPreferencesStore, HarnessPreferenceConflict } from "./preferences.js";
export { migrateLegacyDesktopExtensionsOnce } from "./host-extension-legacy-migration.js";
export {
  markDefaultHostExtensionSeeded,
  readSeededDefaultHostExtensions,
} from "./host-extension-default-seeds.js";
export {
  readHostExtensionUpdateStatuses,
  saveHostExtensionUpdateStatuses,
} from "./host-extension-update-status.js";
export {
  desktopExtensionsStatusPath,
  hostExtensionsRoot,
  hostExtensionDataRoot,
  hostExtensionDataDirectory,
  type HostExtensionLocation,
} from "./host-extension-io.js";
export {
  discoverHostExtensions,
  hostExtensionInstallationMetadata,
  readHostExtension,
  readHostExtensionBackend,
  readHostExtensionAsset,
  readHostExtensionConfiguration,
  updateHostExtensionConfiguration,
  rollbackHostExtension,
  uninstallHostExtension,
  HostExtensionDiscoveryCache,
  HostExtensionInstallConflict,
  HostExtensionRevisionConflict,
  type HostExtensionActivePointer,
  type HostExtensionCommitExpectation,
  type HostExtensionDiskInstallation,
  type PreparedHostExtension,
} from "./host-extension-files.js";
export {
  DEFAULT_HOST_EXTENSION_STATS_URL,
  clearCatalogIconMemoryCache,
  fetchCachedCatalogIcon,
  fetchCachedCatalogScreenshot,
  fetchHostExtensionCatalog,
  installHostExtension,
  peekHostExtensionCatalogMemory,
  prepareHostExtension,
  readHostExtensionCatalogDiskCache,
  releaseHostExtensionCatalog,
  reportHostExtensionInstall,
  resolveHostExtensionStatsUrl,
  type CachedCatalogIcon,
  type CachedCatalogScreenshot,
  type CatalogIconMimeType,
  type HostExtensionPrepareOptions,
} from "./host-extension-sources.js";
export {
  readHostExtensionSettings,
  writeHostExtensionSettings,
  HostExtensionSettingsRevisionConflict,
} from "./host-extension-settings.js";
export {
  pluginResourcePath,
  readPluginConfiguration,
  readPluginFile,
  readPluginIcon,
} from "./plugin-files.js";

export { CustomAcpAgentsStore } from "./custom-acp-agents.js";
export {
  AcpRegistryDownloadError,
  AcpRegistryHttpError,
  downloadAcpRegistryBytes,
  isBlockedAcpRegistryHost,
  isBlockedAcpRegistryIp,
  type AcpRegistryDownloadOptions,
  type AcpRegistryDownloadResult,
} from "./acp-registry-http.js";
export {
  AcpRegistryCatalogStore,
  acpRegistryCacheRecordSchema,
  derivePackageCommandName,
  resolveAcpRegistryDataDir,
  resolvePlatformTarget,
  type AcpRegistryBlockedReason,
  type AcpRegistryCacheRecord,
  type AcpRegistryCatalogFetchOptions,
  type AcpRegistryCatalogGetOptions,
  type AcpRegistryCatalogStoreOptions,
  type AcpRegistryLibc,
  type AcpRegistryResolvedPlan,
  type AcpRegistryTargetResolution,
  type AcpRegistryUnsupportedPlan,
  type ResolvePlatformTargetOptions,
} from "./acp-registry-catalog.js";
export {
  AcpRegistryArchiveError,
  assertSha256,
  computeSha256Hex,
  detectArchiveFormat,
  extractSafeArchive,
  isSupportedArchiveUrl,
  resolveExtractedCommand,
  verifySha256,
  type AcpRegistryArchiveFormat,
  type AcpRegistryArchiveLimits,
  type AcpRegistryExtractResult,
} from "./acp-registry-archive.js";
export {
  AcpRegistryConfirmationMismatchError,
  AcpRegistryInstallError,
  AcpRegistryInstaller,
  buildSanitizedToolEnv,
  normalizeUvxToolInstallSpec,
  type AcpRegistryCommandInvocation,
  type AcpRegistryCommandResult,
  type AcpRegistryCommandRunner,
  type AcpRegistryInstallOptions,
  type AcpRegistryInstallResult,
  type AcpRegistryInstallerOptions,
  type AcpRegistryUninstallResult,
} from "./acp-registry-installer.js";
export { HarnessEnablementStore } from "./harness-enablement.js";
export {
  raceVersionedCatalog,
  type VersionedCatalogRaceOptions,
  type VersionedCatalogRaceResult,
} from "./versioned-catalog-race.js";
