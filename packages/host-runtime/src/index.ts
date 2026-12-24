import { packageMetadata as desktopControl } from "@codexhost/desktop-control";
import { packageMetadata as harnessAdapter } from "@codexhost/harness-adapter";
import { packageMetadata as harnessBroker } from "@codexhost/harness-broker";
import { packageMetadata as mappingStore } from "@codexhost/mapping-store";
import { packageMetadata as protocolCore } from "@codexhost/protocol-core";
import { packageMetadata as sharedContracts } from "@codexhost/shared-contracts";
import { packageMetadata as updateManager } from "@codexhost/update-manager";

export { createImportGate, loadHarnessPlugins } from "./harness-plugin-loader.js";
export type {
  ImportGate,
  ImportGateSlot,
  LoadHarnessPluginsOptions,
  HarnessPluginDiagnostic,
} from "./harness-plugin-loader.js";
export { isLoadTimeoutPlaceholder } from "./harness-plugin-loader.js";
export { HarnessPluginRegistry } from "./harness-plugin-registry.js";
export { installedHarnessPluginOptions } from "./installed-harness-plugins.js";
export { ClientChannelEvents } from "./client-channel-events.js";
export { startClientChannelServer } from "./client-channel-server.js";
export type { ClientChannelTarget } from "./client-channel-server.js";
export {
  AppServerHost,
  classifyCreateRequestRoute,
  officialEnvironment,
} from "./app-server-host.js";
export {
  HostProductTelemetry,
  isProductTelemetryMethod,
  isTelemetryDisabledByEnvironment,
  resolveProductTelemetryUrl,
} from "./product-telemetry.js";
export type { HostProductTelemetryOptions } from "./product-telemetry.js";
export type { AppServerHostOptions } from "./app-server-host.js";
export type { CodexAccountControl } from "./account/codex-account-control.js";
export { OfficialRuntimeScope } from "./codex-runtime/official-runtime-scope.js";
export { CodexRuntime } from "./codex-runtime/codex-runtime.js";
export {
  createRemoteAppServerWebSocketListener,
  isRemoteUnixListenerInvocation,
  remoteAppServerSocketPath,
  remoteUnixListenerUrl,
  stdioArgumentsForRemoteListener,
} from "./remote-app-server.js";
export type {
  RemoteAppServerSession,
  RemoteAppServerSessionStreams,
  RemoteAppServerWebSocketListener,
} from "./remote-app-server.js";
export { runDelegationCli, DELEGATION_HELP } from "./delegation-cli.js";
export { DelegationControlRegistry } from "./delegation-control-registry.js";
export { createRemotePeerDelegationClient } from "./remote-peer-delegation.js";
export type { RemotePeerDelegationClient } from "./remote-peer-delegation.js";
export {
  RemoteGroupMemberCoordinator,
  createRemoteGroupMemberBridge,
} from "./group-remote-members.js";
export { GroupRoomHost } from "./group-room-host.js";
export { ScheduleEngine } from "./schedule-engine.js";
export type { ScheduleEngineOptions, ScheduleEngineStore } from "./schedule-engine.js";
export { handleScheduleRequest, isScheduleMethod } from "./schedule-requests.js";
export type { ScheduleRpc } from "./schedule-requests.js";
export { UiCardsService } from "./ui-cards-service.js";
export type {
  CreateDecideCardInput,
  CreateHtmlCardInput,
  CreateSpecCardInput,
  UiCardsChangedPayload,
  UiCardsServiceOptions,
  UiCardsStoreLike,
  WaitForUiCardResult,
} from "./ui-cards-service.js";
export { handleUiCardsRequest, isUiCardsMethod } from "./ui-cards-requests.js";
export type { UiCardsRpc } from "./ui-cards-requests.js";
export {
  ARTIFACT_CLI_HELP,
  ARTIFACTS_CLI_COMMENTS_LIST,
  ARTIFACTS_CLI_COMMENTS_REPLY,
  ARTIFACTS_CLI_COMMENTS_RESOLVE,
  ARTIFACTS_CLI_CREATE,
  ARTIFACTS_CLI_LIST,
  ARTIFACTS_CLI_READ,
  ARTIFACTS_CLI_RESTORE,
  ARTIFACTS_CLI_UPDATE,
  ARTIFACTS_CLI_VERSIONS,
  ARTIFACTS_SKILL_NAME,
  ARTIFACTS_SKILL_PREVIOUS_MANAGED_DIGESTS,
  ARTIFACTS_SKILL_VERSION,
  ArtifactsService,
  CODEXHOST_ARTIFACTS_SKILL,
  artifactCliHelp,
  artifactsSkillPath,
  createHostArtifactsService,
  ensureArtifactsSkill,
  handleArtifactsRequest,
  isArtifactsControlPostRoute,
  isArtifactsMethod,
  routeArtifactsPostRequest,
  runArtifactCli,
} from "./artifacts/index.js";
export type {
  ArtifactActiveTurnResolver,
  ArtifactThreadCwdResolver,
  ArtifactUiCardLookup,
  ArtifactsChangedPayload,
  ArtifactsCliApi,
  ArtifactsRpc,
  ArtifactsServiceOptions,
  ArtifactsSkillInstallResult,
  ArtifactsSkillInstallStatus,
  ArtifactsSkillLocationOptions,
  CliArtifactDiskFileInput,
  CliArtifactInlineFileInput,
  CreateArtifactFromCliInput,
  CreateHostArtifactsBindingInput,
  HostArtifactsBinding,
  ListArtifactCommentsFromCliInput,
  ReplyArtifactCommentFromCliInput,
  ResolvedArtifactGroupContext,
  ResolveArtifactCommentFromCliInput,
  RestoreArtifactFromCliInput,
  UpdateArtifactFromCliInput,
} from "./artifacts/index.js";
export {
  CODEXHOST_UI_SKILL,
  UI_CARDS_SKILL_NAME,
  ensureUiCardsSkill,
  uiCardsSkillPath,
} from "./ui-cards-skill.js";
export {
  HOST_SKILLS_PROMPT_CLOSE,
  HOST_SKILLS_PROMPT_HEADER,
  HOST_SKILLS_PROMPT_OPEN,
  formatGroupSidebarBrowserRule,
  formatHostSkillsPrompt,
  mergeDeveloperInstructionsWithHostSkills,
} from "./host-skills-prompt.js";
export type { HostSkillLocationOptions, HostSkillsPromptOptions } from "./host-skills-prompt.js";
export {
  appendUiCardsDeveloperInstructions,
  formatGroupUiCardsRule,
  formatUiCardsFirstTurnPrompt,
  isManagedOfficialDeveloperInstructions,
  withFirstTurnUiCardsInjectedText,
} from "./ui-cards-prompt.js";
export {
  handleWorkspaceFilesRequest,
  resolveWorkspaceFileScopeRoot,
} from "./workspace-files-requests.js";
export type {
  HandleWorkspaceFilesRequestOptions,
  WorkspaceFilesScopeResolver,
  WorkspaceThreadScopeResolution,
} from "./workspace-files-requests.js";
export {
  isPathWithinRoot,
  listWorkspaceDirectory,
  normalizeWorkspaceRelativePath,
  readWorkspaceFile,
  statWorkspaceEntry,
} from "./workspace-files.js";
export type {
  ListWorkspaceDirectoryInput,
  NormalizedRelativePath,
  ReadWorkspaceFileInput,
  StatWorkspaceEntryInput,
  WorkspaceFilesFsOps,
} from "./workspace-files.js";
export type {
  RemoteGroupHostStatus,
  RemoteGroupMemberBridge,
  RemoteGroupMemberCoordinatorCallbacks,
  RemoteGroupMemberCoordinatorOptions,
  RemoteGroupThreadInfo,
  RemoteGroupTurnState,
  RemoteNewGroupThread,
} from "./group-remote-members.js";
export { startDelegationControlServer } from "./delegation-control-server.js";
export { installDelegationSkills, CODEXHOST_DELEGATION_SKILL } from "./delegation-skill.js";
export {
  CODEXHOST_BROWSER_SKILL,
  SIDEBAR_BROWSER_SKILL_NAME,
  installSidebarBrowserSkill,
  sidebarBrowserSkillPath,
} from "./sidebar-browser-skill.js";
export type {
  SidebarBrowserSkillInstallResult,
  SidebarBrowserSkillInstallStatus,
} from "./sidebar-browser-skill.js";
export {
  formatSidebarBrowserPrompt,
  mergeDeveloperInstructionsWithSidebarBrowserPrompt,
  shouldInjectSidebarBrowserPrompt,
} from "./sidebar-browser-prompt.js";
export type { SidebarBrowserPromptGateContext } from "./sidebar-browser-prompt.js";
export {
  SIDEBAR_BROWSER_CONTROL_ROUTE,
  SidebarBrowserBridgeClientError,
  forwardSidebarBrowserBridgeRequest,
  readSidebarBrowserBridgeDescriptor,
  readSidebarBrowserBridgeDescriptors,
  resolveSidebarBrowserAgentLabel,
  routeSidebarBrowserControlRequest,
  sidebarBrowserBridgeDescriptorPath,
  sidebarBrowserBridgeDirectory,
} from "./sidebar-browser-bridge-client.js";
export type {
  SidebarBrowserBridgeClientOptions,
  SidebarBrowserBridgeCommandResult,
  SidebarBrowserControlApi,
  SidebarBrowserThreadMetadata,
} from "./sidebar-browser-bridge-client.js";
export {
  SIDEBAR_BROWSER_HELP,
  formatSidebarBrowserCompactOutput,
  materializeSidebarBrowserInlineFiles,
  parseSidebarBrowserCommand,
  runSidebarBrowserCli,
  sidebarBrowserCliHelp,
} from "./sidebar-browser-cli.js";
export {
  DELEGATION_CLI_PATH_ENV,
  DELEGATION_CLI_NODE_PATH_ENV,
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DELEGATION_THREAD_ID_ENV,
  DelegationControlError,
} from "./delegation-types.js";
export type {
  DelegationControlApi,
  DelegationPendingQuestion,
  DelegationStartInput,
  DelegationStartResult,
  DelegationThreadListResult,
  DelegationThreadSnapshot,
  ThreadAnswerInput,
  ThreadAnswerResult,
  ThreadListInput,
  ThreadReadInput,
  ThreadWaitInput,
} from "./delegation-types.js";
export type { ThreadExportInput, ThreadExportResult } from "./delegation-thread-export.js";
export { hasLauncherManagedUpdateRuntime, runHostRuntime } from "./run-host-runtime.js";
export { runClaudeAquaHarnessBroker } from "./aqua-harness-broker.js";
export {
  REMOTE_CONTROL_BRIDGE_DESCRIPTOR_FILE,
  createRemoteControlAppServerPlan,
  publishRemoteControlAppServerDescriptor,
  remoteControlBridgeDescriptorPath,
  remoteControlBridgePipePath,
  runRemoteControlAppServerBridge,
} from "./remote-control-app-server.js";
export type {
  RemoteControlAppServerDescriptorV1,
  RemoteControlAppServerPlan,
} from "./remote-control-app-server.js";
export { runRemoteHostCli } from "./remote-host-cli.js";
export {
  inspectRemoteHostInstallation,
  installRemoteHost,
  uninstallRemoteHost,
} from "./remote-host-install.js";
export type {
  RemoteHostInstallationStatus,
  RemoteHostInstallOptions,
  RemoteHostManifestV1,
} from "./remote-host-install.js";
export {
  classifyRemoteHostProbeResponse,
  inspectRemoteHost,
  startRemoteHost,
  stopRemoteHost,
} from "./remote-host-lifecycle.js";
export type {
  RemoteHostLifecycleResult,
  RemoteHostRuntimeStatus,
  RemoteHostStatus,
} from "./remote-host-lifecycle.js";
export { createHostUpdateCoordinator } from "./update-coordinator.js";
export {
  UPDATE_RECOVERY_MANIFEST_FILENAME,
  UPDATE_RECOVERY_MANIFEST_VERSION,
  UPDATE_SHUTDOWN_CANCEL_BUDGET_MS,
  cancelActiveExternalTurnsBounded,
  consumeUpdateRecoveryManifest,
  mergeUpdateRecoveryThreads,
  mergeUpdateRunningTasks,
  readUpdateRecoveryManifest,
  updateRecoveryManifestPath,
  updateRecoveryManifestSchema,
  updateRecoveryThreadSnapshotSchema,
  writeUpdateRecoveryManifest,
} from "./update-recovery-manifest.js";
export type {
  UpdateRecoveryManifest,
  UpdateRecoveryThreadSnapshot,
} from "./update-recovery-manifest.js";
export {
  UPDATE_RECOVERY_MAX_CONCURRENCY,
  UPDATE_RECOVERY_STALE_MANIFEST_MS,
  UpdateRecoveryRunner,
  buildAutoResumeTurnInput,
  createHostUpdateRecoveryRunner,
} from "./update-recovery-runner.js";
export type {
  HostUpdateRecoveryAdapters,
  UpdateRecoveryPrepareResult,
  UpdateRecoveryRunnerOptions,
  UpdateRecoveryThreadResumeOutcome,
} from "./update-recovery-runner.js";
export {
  EXTERNAL_THREAD_QUEUE_DIRNAME,
  EXTERNAL_THREAD_QUEUE_MAX_BYTES,
  EXTERNAL_THREAD_QUEUE_STORE_VERSION,
  FileExternalThreadQueueStore,
  externalThreadQueueDirectory,
  externalThreadQueueFilename,
  externalThreadQueuePath,
} from "./external-thread-queue-store.js";
export type {
  ExternalThreadQueuePersistence,
  PersistedExternalThreadQueue,
} from "./external-thread-queue-store.js";
export {
  DEFAULT_DESKTOP_CATALOG_EXTENSIONS,
  HostExtensionManager,
  type DefaultDesktopCatalogExtension,
} from "./host-extension-manager.js";
export type {
  CreateHostUpdateCoordinatorOptions,
  HostUpdateCoordinator,
  HostUpdatePendingIntent,
} from "./update-coordinator.js";
export { classifyThreadPurpose, RequestRouteObservationTracker } from "./route-observation.js";
export type {
  CreateRequestRouteObservation,
  RequestRouteObservation,
  ThreadPurpose,
  TrackedCreateRouteObservation,
  TurnRequestRouteObservation,
} from "./route-observation.js";
export const packageMetadata = {
  name: "@codexhost/host-runtime",
  dependencies: [
    protocolCore.name,
    desktopControl.name,
    harnessAdapter.name,
    harnessBroker.name,
    mappingStore.name,
    sharedContracts.name,
    updateManager.name,
  ],
} as const;
