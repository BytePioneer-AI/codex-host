export { readRuntimeMetadata } from "./runtime-metadata.js";
export {
  artifactCandidateUrls,
  downloadArtifact,
  type ArtifactDownloadProgress,
  type ArtifactDownloader,
  type ArtifactDownloadResult,
  type ArtifactSource,
  type DownloadArtifactOptions,
} from "./artifact.js";
export {
  DOWNLOAD_PING_PLATFORMS,
  buildReleaseDownloadPingPayload,
  inferReleaseDownloadSource,
  reportReleaseDownload,
  resolveDownloadPingUrl,
  type DownloadPingPlatform,
  type ReleaseDownloadPingPayload,
  type ReleaseDownloadReporter,
  type ReleaseDownloadSource,
  type ReportReleaseDownloadOptions,
} from "./download-telemetry.js";
export {
  fetchWithAllowedRedirects,
  inferRedirectPolicy,
  isAllowedCnbHost,
  isAllowedGitHubHost,
  validateAllowedHttpsUrl,
  type RedirectHostPolicy,
  type SafeRedirectFetchOptions,
  type SafeRedirectFetchResult,
} from "./safe-fetch.js";
export {
  attachMirrorDownloadCandidates,
  fetchLatestCnbRelease,
  fetchLatestRelease,
  parseCnbReleaseManifest,
  raceReleaseDiscovery,
  raceReleaseDiscoveryDetailed,
  type CnbMirrorOptions,
  type CnbReleaseFetchOptions,
  type CnbReleaseParseOptions,
  type LatestReleaseFetchOptions,
  type RaceReleaseDiscoveryOptions,
  type RaceReleaseDiscoveryResult,
} from "./cnb-release.js";
export {
  UPDATE_RUNTIME_ENV,
  defaultUpdateStateDirectory,
  parseDistributionMetadata,
  resolveInstalledUpdateContext,
  resolveNpmRuntimePaths,
  type DistributionMetadata,
  type InstalledUpdateContext,
  type NpmRuntimePaths,
  type ResolveNpmRuntimePathsOptions,
} from "./distribution.js";
export {
  CODEXHOST_CNB_LATEST_MANIFEST_URL,
  CODEXHOST_LATEST_RELEASE_URL,
  OFFICIAL_CNB_REPO,
  OFFICIAL_GITHUB_REPO,
  cnbAssetDownloadUrl,
  cnbLatestManifestUrl,
  compareSemanticVersions,
  expectedInstallerAssetName,
  fetchGitHubReleaseAnnouncement,
  fetchLatestGitHubRelease,
  fetchLatestGitHubReleaseConditional,
  githubAssetDownloadUrl,
  githubReleaseNotesUrl,
  parseLatestGitHubRelease,
  selectInstallerReleaseArtifact,
  type CodexhostLatestRelease,
  type CodexhostReleaseAsset,
  type ConditionalGitHubReleaseResult,
  type GitHubReleaseFetchOptions,
  type ReleaseTarget,
  type SelectedReleaseArtifact,
} from "./github-release.js";
export {
  cleanupStagedUpdates,
  parseStagedUpdateRecord,
  readStagedUpdate,
  stageArtifact,
  stageNpm,
  verifyStagedArtifact,
  verifyStagedNpm,
  type CleanupStagedUpdatesOptions,
  type StageArtifactOptions,
  type StagedUpdateRecord,
  type StageNpmOptions,
  type VerifiedStagedArtifact,
  type VerifyStagedNpmOptions,
} from "./staging.js";
export { parseReleaseAnnouncementMarkdown } from "./release-announcement.js";
export {
  createNpmReleaseAvailability,
  fetchLatestNpmRelease,
  prefetchNpmRelease,
  resolveNpmConfiguration,
  resolveNpmPackageCacheFiles,
  type NpmCommandRunner,
  type NpmConfiguration,
  type NpmReleaseAvailability,
  type NpmReleaseTarget,
} from "./npm-registry.js";
export {
  fetchLatestGitHubReleaseWithGitHubCli,
  type GitHubCliReleaseFetchOptions,
  type GitHubCliRunner,
} from "./github-cli-release.js";
export {
  acquireUpdateOperationLock,
  cleanupTerminalUpdateState,
  discoverActiveUpdateStatus,
  discoverLatestUpdateStatus,
  discoverRecentCompletedUpdateStatus,
  isUpdateOperationActive,
  recoverUpdateOperationLock,
  type DiscoveredUpdateStatus,
  type UpdateOperationLock,
} from "./operation-state.js";
export type {
  BackgroundUpdateInstallation,
  BackgroundUpdatePhase,
  BackgroundUpdateStatus,
} from "./status.js";
export {
  createBackgroundUpdateManager,
  type BackgroundUpdateManager,
  type BackgroundUpdateManagerDependencies,
  type CommonUpdateOptions,
  type LinuxArchiveUpdateOptions,
  type MacOsDmgUpdateOptions,
  type NpmUpdateOptions,
  type PreparedBackgroundUpdate,
  type PreparedUpdateInfo,
  type StartedBackgroundUpdate,
  type WindowsInstallerUpdateOptions,
} from "./update-manager.js";

export const packageMetadata = {
  name: "@codexhost/update-manager",
} as const;
