export {
  environmentValue,
  executableExtensions,
  isExecutableFile,
  isDirectory,
  newestFirst,
  pathDelimiter,
  pathDirectories,
  subdirectoryNames,
  targetPath,
} from "./environment.js";
export {
  commandInvocation,
  disclaimedMacosAppInvocation,
  LAUNCHER_EXEC_DISCLAIMED_ENV,
  LAUNCHER_EXECUTABLE_ENV,
  type CommandInvocation,
} from "./invocation.js";
export { withNodeRuntimeOnPath } from "./node-runtime.js";
export {
  harnessCandidates,
  resolveHarnessExecutable,
  VERSION_MANAGER_ROOTS,
  type HarnessCandidate,
  type HarnessCandidateSource,
  type HarnessDiscoveryDependencies,
  type HarnessDiscoveryInput,
  type HarnessDiscoverySpec,
  type HarnessResolution,
  type RunnableCandidateContext,
} from "./resolve.js";
export { versionManagerBinaryDirectories, type VersionManagerContext } from "./version-managers.js";
export {
  createInstallationManager,
  fetchInstallationText,
  installationVersion,
  newerInstallationVersion,
  runInstallationCommand,
  versionFromOutput,
  type InstallationState,
} from "./installation.js";
export { npmInstallation, type NpmInstallationOptions } from "./npm-installation.js";
export { createHarnessInstaller, type HarnessInstallerSource } from "./installer.js";
export {
  DEFAULT_WINDOWS_TASKKILL_SYNC_TIMEOUT_MS,
  DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS,
  isProcessAlive,
  resolveWindowsTaskkillPath,
  terminateWindowsProcessTree,
  terminateWindowsProcessTreeSync,
  type TerminateWindowsProcessTreeOptions,
  type TerminateWindowsProcessTreeSyncOptions,
  type WindowsProcessTreeTerminationResult,
} from "./process-tree.js";
