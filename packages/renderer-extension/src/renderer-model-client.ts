import {
  EXTENSION_AUTO_STAR_GET_METHOD,
  EXTENSION_AUTO_STAR_SET_METHOD,
  EXTENSION_STAR_BACKFILL_GET_METHOD,
  EXTENSION_STAR_BACKFILL_SET_METHOD,
  extensionAutoStarGetParamsSchema,
  extensionAutoStarSetParamsSchema,
  extensionAutoStarStateSchema,
  extensionStarBackfillResultSchema,
  extensionStarBackfillSetParamsSchema,
  extensionStarBackfillStateSchema,
  type ExtensionAutoStarGetParams,
  type ExtensionAutoStarState,
  type ExtensionStarBackfillResult,
  type ExtensionStarBackfillSetParams,
  type ExtensionStarBackfillState,
  GITHUB_STAR_ADD_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  GITHUB_STAR_STATUS_METHOD,
  githubStarPromptActionParamsSchema,
  githubStarPromptStateSchema,
  githubStarStateSchema,
  type GitHubStarPromptActionParams,
  type GitHubStarPromptState,
  type GitHubStarState,
  GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH,
  GROUPS_CHANGED_EVENT,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_RPC_METHODS,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  HOST_EXTENSIONS_RPC,
  THREAD_QUESTIONS_UPDATED_METHOD,
  ROLES_AVATAR_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_CHANGED_EVENT,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  hostExtensionsRpcSchemas,
  type HostExtensionsRpcParams,
  type HostExtensionsRpcResult,
  SKILLS_LIST_METHOD,
  SKILLS_CHANGED_METHOD,
  skillsListParamsSchema,
  skillsListResultSchema,
  skillsChangedParamsSchema,
  type SkillsListParams,
  type SkillsListResult,
  type SkillsChangedParams,
  DELEGATION_READ_METHOD,
  delegationReadParamsSchema,
  type DelegationReadParams,
  REMOTE_SSH_SETUP_METHOD,
  remoteSshSetupResultSchema,
  remoteSshSetupParamsSchema,
  type RemoteSshSetupParams,
  type RemoteSshSetupResult,
  RUNTIME_STATUS_METHOD,
  REMOTE_UPDATE_METHOD,
  runtimeStatusSchema,
  type RuntimeStatus,
  STORAGE_CACHE_CLEAN_METHOD,
  storageCacheCleanParamsSchema,
  storageCacheCleanResultSchema,
  type StorageCacheCleanParams,
  type StorageCacheCleanResult,
  STORAGE_OPEN_FOLDER_METHOD,
  storageOpenFolderParamsSchema,
  storageOpenFolderResultSchema,
  type StorageOpenFolderParams,
  type StorageOpenFolderResult,
  STORAGE_SUMMARY_METHOD,
  storageSummaryParamsSchema,
  storageSummaryResultSchema,
  type StorageSummaryParams,
  type StorageSummaryResult,
  WORKTREE_STORAGE_CLEAN_METHOD,
  worktreeStorageCleanParamsSchema,
  worktreeStorageCleanResultSchema,
  type WorktreeStorageCleanParams,
  type WorktreeStorageCleanResult,
  WORKTREE_STORAGE_LIST_METHOD,
  worktreeStorageListParamsSchema,
  worktreeStorageListResultSchema,
  type WorktreeStorageListParams,
  type WorktreeStorageListResult,
  WORKTREE_STORAGE_SETTINGS_GET_METHOD,
  WORKTREE_STORAGE_SETTINGS_SET_METHOD,
  worktreeStorageSettingsSchema,
  worktreeStorageSettingsSetParamsSchema,
  type WorktreeStorageSettings,
  type WorktreeStorageSettingsSetParams,
} from "@codexhost/shared-contracts";
import {
  CODEX_RESET_CREDITS_CONSUME_METHOD,
  CODEX_STATUS_METHOD,
  codexResetCreditsConsumeParamsSchema,
  codexResetCreditsConsumeResultSchema,
  codexStatusParamsSchema,
  codexStatusResultSchema,
  type CodexInstallationParams,
  type CodexInstallationState,
  type CodexResetCreditsConsumeParams,
  type CodexResetCreditsConsumeResult,
  type CodexStatusParams,
  type CodexStatusResult,
  type HarnessInstallationParams,
  type HarnessInstallationState,
  HARNESS_DISPLAY_GET_METHOD,
  HARNESS_DISPLAY_CHANGED_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  harnessInspectionChangedParamsSchema,
  HARNESS_ENABLEMENT_GET_METHOD,
  HARNESS_ENABLEMENT_SET_METHOD,
  harnessEnablementGetResultSchema,
  harnessEnablementSetParamsSchema,
  harnessEnablementSetResultSchema,
  type HarnessEnablementGetResult,
  type HarnessEnablementSetResult,
  HARNESS_DISPLAY_CAPABILITIES_METHOD,
  harnessDisplayCapabilitiesSchema,
  HARNESS_DISPLAY_SET_METHOD,
  harnessDisplaySettingsSchema,
  type HarnessDisplaySet,
  type HarnessDisplaySettings,
  CONSOLE_OPEN_METHOD,
  DESKTOP_SHELL_OPEN_METHOD,
  desktopShellOpenParamsSchema,
  desktopShellOpenResultSchema,
  type DesktopShellOpenResult,
  WEB_CONNECT_DEVICES_METHOD,
  webConnectDevicesRequestParamsSchema,
  webConnectDevicesRequestResultSchema,
  type WebConnectDevicesRequestParams,
  type WebConnectDevicesRequestResult,
  WEB_OPEN_METHOD,
  webOpenParamsSchema,
  webOpenResultSchema,
  type WebOpenParams,
  type WebOpenResult,
  consoleOpenParamsSchema,
  consoleOpenResultSchema,
  type ConsoleOpenResult,
  HARNESS_LAUNCH_SETTINGS_GET_METHOD,
  HARNESS_LAUNCH_SETTINGS_SET_METHOD,
  harnessLaunchSettingsGetSchema,
  harnessLaunchSettingsSetSchema,
  harnessLaunchSettingsSchema,
  type HarnessLaunchSettings,
  type HarnessLaunchSettingsGet,
  type HarnessLaunchSettingsSet,
  IDLE_RELEASE_SETTINGS_METHOD,
  LOADED_SESSIONS_METHOD,
  loadedSessionsSchema,
  type LoadedSession,
  idleReleaseSettingsSchema,
  type IdleReleaseSettings,
  harnessAccountInspectParamsSchema,
  harnessAccountInspectResultSchema,
  harnessAccountSourceListResultSchema,
  type HarnessAccountInspectParams,
  type HarnessAccountInspectResult,
  type HarnessAccountSourceListResult,
  harnessAccountListParamsSchema,
  harnessAccountListResultSchema,
  type HarnessAccountListParams,
  type HarnessAccountListResult,
  codexAccountUsageParamsSchema,
  codexAccountUsageResultSchema,
  type CodexAccountUsageParams,
  type CodexAccountUsageResult,
  codexAccountChangedSchema,
  codexAccountListResultSchema,
  externalThreadForkParamsSchema,
  externalThreadForkResultSchema,
  THREAD_HANDOFF_CAPABILITIES_METHOD,
  THREAD_HANDOFF_METHOD,
  threadHandoffCapabilitiesResultSchema,
  threadHandoffParamsSchema,
  threadHandoffResultSchema,
  type HostThreadId,
  type ThreadHandoffCapabilitiesResult,
  type ThreadHandoffParams,
  type ThreadHandoffResult,
  harnessCommandCatalogSchema,
  harnessCommandsInspectParamsSchema,
  harnessConfigurationStateSchema,
  harnessInspectParamsSchema,
  harnessInspectionSchema,
  harnessPluginListResultSchema,
  type HarnessPluginListResult,
  harnessWebUiOpenParamsSchema,
  harnessWebUiOpenResultSchema,
  harnessModelSelectionStateSchema,
  hostThreadIdSchema,
  threadInspectionParamsSchema,
  threadInspectionSchema,
  threadCommandExecuteParamsSchema,
  threadCommandExecuteResultSchema,
  threadCommandsInspectParamsSchema,
  threadModelSelectParamsSchema,
  threadPermissionModeSelectParamsSchema,
  threadThinkingSelectParamsSchema,
  threadOwnershipListParamsSchema,
  threadOwnershipListResultSchema,
  threadUsageInspectionParamsSchema,
  threadUsageInspectionSchema,
  RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD,
  RELEASE_ANNOUNCEMENT_GET_METHOD,
  releaseAnnouncementAcknowledgeParamsSchema,
  releaseAnnouncementGetParamsSchema,
  releaseAnnouncementGetResultSchema,
  type ReleaseAnnouncementAcknowledgeParams,
  type ReleaseAnnouncementGetParams,
  type ReleaseAnnouncementGetResult,
  macosLocalSigningStatusSchema,
  updateCheckResultSchema,
  updateEmptyParamsSchema,
  updateStartResultSchema,
  updateStatusResultSchema,
  type ExternalThreadForkParams,
  type ExternalThreadForkResult,
  type CodexAccountChanged,
  type CodexAccountListResult,
  type HarnessCommandCatalog,
  type HarnessCommandsInspectParams,
  type HarnessConfigurationState,
  type HarnessInspection,
  type HarnessInspectParams,
  type HarnessWebUiOpenParams,
  type HarnessModelSelectionState,
  type ThreadInspection,
  type ThreadInspectionParams,
  type ThreadCommandExecuteParams,
  type ThreadCommandExecuteResult,
  type ThreadCommandsInspectParams,
  type ThreadModelSelectParams,
  type ThreadPermissionModeSelectParams,
  type ThreadThinkingSelectParams,
  type ThreadOwnershipListParams,
  type ThreadOwnershipListResult,
  type ThreadUsageInspection,
  type ThreadUsageInspectionParams,
  type MacOsLocalSigningStatus,
  type UpdateCheckResult,
  type UpdateStartResult,
  type UpdateStatusResult,
} from "@codexhost/shared-contracts";
import {
  runRendererCodexInstallation,
  runRendererInstallation,
} from "./renderer-installation-client.js";

import {
  createRendererRequestSender,
  isUnsupportedMethod,
  RendererMethodUnavailableError,
  type RendererRequestOptions,
} from "./renderer-request-sender.js";
import {
  usesIndependentNativeInference,
  readNativeCodexThread,
  verifyNativeCodexThread,
} from "./renderer-native-thread.js";
import {
  HARNESS_PREFERENCES_GET_METHOD,
  HARNESS_PREFERENCES_PATCH_METHOD,
  HARNESS_PREFERENCES_CHANGED_METHOD,
  harnessPreferenceSnapshotSchema,
  harnessPreferencePatchSchema,
  harnessPreferenceGetSchema,
  type HarnessPreferenceSnapshot,
  type HarnessPreferencePatch,
} from "@codexhost/shared-contracts";
import {
  createRendererSessionImportClient,
  type RendererSessionImportClient,
} from "./renderer-session-import-client.js";

export const HARNESS_INSPECT_METHOD = "codexhost/harness/inspect";
export const HARNESS_PLUGIN_LIST_METHOD = "codexhost/harness/plugins/list";
import {
  CREDENTIAL_IMPORTS_METHOD,
  credentialImportsParamsSchema,
  credentialImportsResultSchema,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  HARNESS_AUTH_METHOD,
  HARNESS_AUTH_MUTATION_TIMEOUT_MS,
  harnessAccountsChangedSchema,
  harnessAuthParamsSchema,
  harnessAuthStatusSchema,
  type CredentialImportsRequest,
  type CredentialImportsResult,
  type HarnessAccountsChanged,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

export { HARNESS_ACCOUNTS_CHANGED_METHOD };
export const HARNESS_ACCOUNT_SOURCES_METHOD = "codexhost/harness/accounts/sources";
export const HARNESS_ACCOUNT_INSPECT_METHOD = "codexhost/harness/accounts/inspect";
export const HARNESS_WEB_UI_OPEN_METHOD = "codexhost/harness/web-ui/open";
export const THREAD_FORK_METHOD = "codexhost/thread/fork";
export { THREAD_HANDOFF_CAPABILITIES_METHOD, THREAD_HANDOFF_METHOD };
export const THREAD_INSPECT_METHOD = "codexhost/thread/inspect";
export const HARNESS_COMMANDS_INSPECT_METHOD = "codexhost/harness/commands/inspect";
export const THREAD_COMMANDS_INSPECT_METHOD = "codexhost/thread/commands/inspect";
export const THREAD_COMMAND_EXECUTE_METHOD = "codexhost/thread/command/execute";
export const THREAD_MODEL_SELECT_METHOD = "codexhost/thread/model/select";
export const THREAD_THINKING_SELECT_METHOD = "codexhost/thread/thinking/select";
export const THREAD_PERMISSION_MODE_SELECT_METHOD = "codexhost/thread/permission-mode/select";
export const THREAD_OWNERSHIP_LIST_METHOD = "codexhost/thread/ownership/list";
export const THREAD_USAGE_INSPECT_METHOD = "codexhost/thread/usage/inspect";
export const THREAD_USAGE_UPDATED_METHOD = "codexhost/thread/usage/updated";
export const THREAD_TREE_CHANGED_METHOD = "codexhost/thread/tree/changed";
export const THREAD_TOKEN_USAGE_UPDATED_METHOD = "thread/tokenUsage/updated";
/**
 * Desktop filters custom usage notifications before native manager callbacks;
 * renderer-host-clients also observes their raw per-Host window messages.
 * Native Token updates and Turn completion remain fallback refresh signals,
 * including for account quota after a reply.
 */
export const TURN_COMPLETED_METHOD = "turn/completed";
const THREAD_USAGE_REFRESH_METHODS = [
  THREAD_TOKEN_USAGE_UPDATED_METHOD,
  THREAD_USAGE_UPDATED_METHOD,
  TURN_COMPLETED_METHOD,
] as const;
export const UPDATE_CHECK_METHOD = "codexhost/update/check";
export const UPDATE_START_METHOD = "codexhost/update/start";
export const UPDATE_STATUS_METHOD = "codexhost/update/status";
export const MACOS_SIGNING_STATUS_METHOD = "codexhost/update/macos-signing/status";
export const MACOS_SIGNING_SETUP_METHOD = "codexhost/update/macos-signing/setup";
export const MACOS_SIGNING_REMOVE_METHOD = "codexhost/update/macos-signing/remove";
export const CODEX_ACCOUNT_LIST_METHOD = "codexhost/account/list";
export const CODEX_ACCOUNT_REFRESH_METHOD = "codexhost/account/refresh";
export const CODEX_ACCOUNT_CHANGED_METHOD = "codexhost/account/changed";

import {
  THREAD_TREE_SNAPSHOT_METHOD,
  THREAD_TREE_UNWATCH_METHOD,
  THREAD_TREE_ATTACH_METHOD,
  THREAD_TREE_WATCH_METHOD,
  threadTreeWatchResultSchema,
  type ThreadTreeSnapshot,
} from "@codexhost/shared-contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function notifiedThreadId(notification: unknown): ThreadUsageInspectionParams["threadId"] | null {
  if (
    !isRecord(notification) ||
    !(THREAD_USAGE_REFRESH_METHODS as readonly unknown[]).includes(notification.method)
  ) {
    return null;
  }
  const params = notification.params;
  if (!isRecord(params)) return null;
  const parsed = hostThreadIdSchema.safeParse(params.threadId);
  return parsed.success ? parsed.data : null;
}

interface RequestManagerCandidate {
  addNotificationCallback?: (
    method: string | readonly string[],
    callback: (notification: unknown) => void,
  ) => () => void;
  sendRequest?: (method: string, params: unknown, options?: unknown) => Promise<unknown> | unknown;
  requestClient?: RequestManagerCandidate;
}

function notificationTarget(manager: RequestManagerCandidate): RequestManagerCandidate | null {
  if (typeof manager.addNotificationCallback === "function") return manager;
  const nested = manager.requestClient;
  return nested && typeof nested.addNotificationCallback === "function" ? nested : null;
}

/** Target of a native inference route check: an existing Thread or a new draft's workspace. */
export type NativeInferenceTarget = ThreadInspectionParams | { cwd: string };

export interface RendererModelClient extends Partial<RendererSessionImportClient> {
  watchThreadTree?(receive: (snapshot: ThreadTreeSnapshot) => void): () => void;
  hasDesktopThread?(id: string): Promise<boolean>;
  readDesktopThreadRoute?(
    id: string,
  ): Promise<{ exists: boolean; attachedToThreadId?: string | null }>;
  /** Reads the workspace cwd of an existing Thread via metadata-only `thread/read`. */
  readThreadCwd?(threadId: HostThreadId): Promise<string | null>;
  getHarnessPreferences?(scope?: string): Promise<HarnessPreferenceSnapshot>;
  patchHarnessPreferences?(input: HarnessPreferencePatch): Promise<HarnessPreferenceSnapshot>;
  subscribeHarnessPreferences?(listener: () => void): () => void;
  installation?(input: HarnessInstallationParams): Promise<HarnessInstallationState>;
  inspectCodexStatus?(
    input?: CodexStatusParams,
    options?: RendererRequestOptions,
  ): Promise<CodexStatusResult>;
  codexInstallation?(input: CodexInstallationParams): Promise<CodexInstallationState>;
  getHarnessDisplayCapabilities?(): Promise<{ events: boolean }>;
  subscribeHarnessDisplaySettings?(listener: () => void): () => void;
  /** Background availability revalidation changed this Harness's cached inspection. */
  subscribeHarnessInspectionChanged?(
    listener: (harnessId: string, directoryChanged?: boolean) => void,
  ): () => void;
  getHarnessEnablement?(): Promise<HarnessEnablementGetResult | undefined>;
  setHarnessEnablement?(input: {
    harnessId: string;
    enabled: boolean;
  }): Promise<HarnessEnablementSetResult | undefined>;
  getHarnessDisplaySettings?(): Promise<HarnessDisplaySettings>;
  setHarnessDisplaySettings?(input: HarnessDisplaySet): Promise<HarnessDisplaySettings>;
  getHarnessLaunchSettings?(input: HarnessLaunchSettingsGet): Promise<HarnessLaunchSettings>;
  setHarnessLaunchSettings?(input: HarnessLaunchSettingsSet): Promise<HarnessLaunchSettings>;
  setIdleReleaseSettings?(settings: IdleReleaseSettings): Promise<IdleReleaseSettings>;
  listLoadedSessions?(): Promise<LoadedSession[]>;
  /** Use the local Host client, independent of the active Composer. */
  listHostExtensions?(): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.list>>;
  snapshotHostExtensions?(): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.snapshot>>;
  subscribeHostExtensionsChanged?(listener: () => void): () => void;
  listHostExtensionCatalog?(
    input?: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalog>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalog>>;
  readHostExtensionCatalogIcon?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogIcon>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalogIcon>>;
  readHostExtensionCatalogScreenshot?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogScreenshot>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.catalogScreenshot>>;
  likeHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.like> | string,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.like>>;
  installHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.install>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.install>>;
  updateHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.update>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.update>>;
  enableHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.enable>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.enable>>;
  disableHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.disable>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.disable>>;
  uninstallHostExtension?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.uninstall>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.uninstall>>;
  recoverHostExtensions?(
    input?: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.recover>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.recover>>;
  readHostExtensionAsset?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.asset>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.asset>>;
  getHostExtensionSettings?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsGet>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsGet>>;
  setHostExtensionSettings?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsSet>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.settingsSet>>;
  invokeHostExtensionBackend?(
    input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.backendInvoke>,
  ): Promise<HostExtensionsRpcResult<typeof HOST_EXTENSIONS_RPC.backendInvoke>>;
  currentHostId?(composer?: Element): string | null;
  knownHostIds?(): readonly string[];
  listHarnessPlugins?(): Promise<HarnessPluginListResult>;
  listSkills?(params: SkillsListParams): Promise<SkillsListResult>;
  subscribeSkillsChanged?(listener: (params: SkillsChangedParams) => void): () => void;
  clientForHost?(hostId: string): RendererModelClient | null;
  forkThread(input: ExternalThreadForkParams): Promise<ExternalThreadForkResult>;
  handoffCapabilities?(input: {
    sourceThreadId: HostThreadId;
  }): Promise<ThreadHandoffCapabilitiesResult>;
  handoffThread(input: ThreadHandoffParams): Promise<ThreadHandoffResult>;
  inspectHarness(
    input: HarnessInspectParams,
    options?: RendererRequestOptions,
  ): Promise<HarnessInspection>;
  openHarnessWebUi?(input: HarnessWebUiOpenParams): Promise<void>;
  inspectThread(input: ThreadInspectionParams): Promise<ThreadInspection>;
  /**
   * Checks whether native Codex inference bypasses the Codex quota. An existing
   * Thread uses its own provider and workspace; a new draft passes the
   * workspace Desktop picked for it so project `.codex/config.toml` applies.
   */
  usesIndependentNativeInference?(input?: NativeInferenceTarget): Promise<boolean>;
  inspectHarnessCommands(input: HarnessCommandsInspectParams): Promise<HarnessCommandCatalog>;
  inspectThreadCommands(input: ThreadCommandsInspectParams): Promise<HarnessCommandCatalog>;
  executeThreadCommand(input: ThreadCommandExecuteParams): Promise<ThreadCommandExecuteResult>;
  listThreadOwnership(input: ThreadOwnershipListParams): Promise<ThreadOwnershipListResult>;
  inspectThreadUsage(input: ThreadUsageInspectionParams): Promise<ThreadUsageInspection>;
  subscribeThreadUsage?(listener: (update: ThreadUsageInspection) => void): () => void;
  selectThreadModel(input: ThreadModelSelectParams): Promise<HarnessModelSelectionState>;
  selectThreadThinking(input: ThreadThinkingSelectParams): Promise<HarnessModelSelectionState>;
  selectThreadPermissionMode(
    input: ThreadPermissionModeSelectParams,
  ): Promise<HarnessConfigurationState>;
  setupSsh?(input: RemoteSshSetupParams): Promise<RemoteSshSetupResult>;
  readDelegationThread?(input: DelegationReadParams): Promise<unknown>;
  runtimeStatus?(): Promise<RuntimeStatus>;
  updateRemote?(version: string): Promise<RuntimeStatus>;
  checkUpdate(): Promise<UpdateCheckResult | null>;
  startUpdate(): Promise<UpdateStartResult>;
  readUpdateStatus(): Promise<UpdateStatusResult>;
  getGitHubStarStatus?(): Promise<GitHubStarState>;
  starGitHubRepository?(): Promise<GitHubStarState>;
  getGitHubStarPrompt?(): Promise<GitHubStarPromptState>;
  sendGitHubStarPromptAction?(params: GitHubStarPromptActionParams): Promise<GitHubStarPromptState>;
  getExtensionAutoStar?(params?: ExtensionAutoStarGetParams): Promise<ExtensionAutoStarState>;
  setExtensionAutoStar?(enabled: boolean): Promise<ExtensionAutoStarState>;
  getExtensionStarBackfill?(): Promise<ExtensionStarBackfillState>;
  setExtensionStarBackfill?(
    params: ExtensionStarBackfillSetParams,
  ): Promise<ExtensionStarBackfillResult>;
  getMacOsSigningStatus?(): Promise<MacOsLocalSigningStatus | null>;
  setupMacOsSigning?(): Promise<MacOsLocalSigningStatus>;
  removeMacOsSigning?(): Promise<MacOsLocalSigningStatus>;
  getReleaseAnnouncement?(
    input?: ReleaseAnnouncementGetParams,
  ): Promise<ReleaseAnnouncementGetResult | null>;
  acknowledgeReleaseAnnouncement?(input: ReleaseAnnouncementAcknowledgeParams): Promise<void>;
  openConsole?(): Promise<ConsoleOpenResult>;
  openWeb?(input?: WebOpenParams): Promise<WebOpenResult>;
  requestWebConnectDevices?(
    input: WebConnectDevicesRequestParams,
  ): Promise<WebConnectDevicesRequestResult>;
  openDesktopShell?(): Promise<DesktopShellOpenResult>;
  inspectCodexAccountUsage?(input: CodexAccountUsageParams): Promise<CodexAccountUsageResult>;
  consumeCodexResetCredit?(
    input: CodexResetCreditsConsumeParams,
  ): Promise<CodexResetCreditsConsumeResult>;
  listHarnessAccountSources?(): Promise<HarnessAccountSourceListResult>;
  inspectHarnessAccount?(input: HarnessAccountInspectParams): Promise<HarnessAccountInspectResult>;
  listHarnessAccounts?(input?: HarnessAccountListParams): Promise<HarnessAccountListResult>;
  credentialImports?(
    request: CredentialImportsRequest,
    targetHarnessId?: string,
  ): Promise<CredentialImportsResult>;
  harnessAuth?(params: HarnessAuthParams): Promise<HarnessAuthStatus>;
  listCodexAccounts(): Promise<CodexAccountListResult>;
  refreshCodexAccounts(): Promise<CodexAccountListResult>;
  subscribeCodexAccounts?(listener: (state: CodexAccountChanged) => void): () => void;
  subscribeHarnessAccounts?(listener: (event: HarnessAccountsChanged) => void): () => void;
  /** Send a strictly allowlisted Group Chat, Role, thread/list, thread tree, model/list, or config/read JSON-RPC request. */
  sendDesktopSurfaceRequest?<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  subscribeGroupsChanged?(listener: (params: { roomId?: string }) => void): () => void;
  subscribeInteractionsChanged?(listener: (params: { threadId?: string }) => void): () => void;
  subscribeRolesChanged?(listener: () => void): () => void;
  subscribeThreadTreeChanged?(listener: () => void): () => void;
}

/**
 * One notification subscription shared by every listener of a Host method. It follows the client
 * `connect` answers with: a Host that replaces its connection retires the old callback, so the
 * listeners are subscribed again and a page that stays open keeps receiving notifications. A
 * listener attaches to the connected client at once; no later request is needed to start it.
 */
function createClientSubscriptionRelay<Client, Event>(
  subscribe: (client: Client, listener: (event: Event) => void) => (() => void) | null,
): {
  connect(client: Client | null): void;
  subscribe(listener: (event: Event) => void): () => void;
  dispose(): void;
} {
  const listeners = new Set<(event: Event) => void>();
  let removeNotificationCallback: (() => void) | null = null;
  let connectedClient: Client | null = null;
  let generation = 0;
  const disconnect = (): void => {
    generation += 1;
    removeNotificationCallback?.();
    removeNotificationCallback = null;
    connectedClient = null;
  };
  const attach = (): void => {
    if (!connectedClient || listeners.size === 0 || removeNotificationCallback) return;
    const subscriptionGeneration = generation;
    try {
      removeNotificationCallback = subscribe(connectedClient, (event) => {
        if (subscriptionGeneration !== generation) return;
        for (const listener of listeners) listener(event);
      });
    } catch {
      disconnect();
    }
  };
  return {
    connect(client) {
      if (client === connectedClient && removeNotificationCallback) return;
      disconnect();
      connectedClient = client;
      attach();
    },
    subscribe(listener) {
      listeners.add(listener);
      attach();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        disconnect();
      };
    },
    dispose() {
      disconnect();
      listeners.clear();
    },
  };
}

export function createThreadUsageSubscriptionRelay(): {
  connect(client: Pick<RendererModelClient, "subscribeThreadUsage"> | null): void;
  subscribe(listener: (update: ThreadUsageInspection) => void): () => void;
  dispose(): void;
} {
  return createClientSubscriptionRelay<
    Pick<RendererModelClient, "subscribeThreadUsage">,
    ThreadUsageInspection
  >((client, listener) => client.subscribeThreadUsage?.(listener) ?? null);
}

export function createHarnessAccountsSubscriptionRelay(): {
  connect(client: Pick<RendererModelClient, "subscribeHarnessAccounts"> | null): void;
  subscribe(listener: (event: HarnessAccountsChanged) => void): () => void;
  dispose(): void;
} {
  return createClientSubscriptionRelay<
    Pick<RendererModelClient, "subscribeHarnessAccounts">,
    HarnessAccountsChanged
  >((client, listener) => client.subscribeHarnessAccounts?.(listener) ?? null);
}

export function createRendererModelClient(
  candidates: readonly RequestManagerCandidate[],
): RendererModelClient | null {
  const managers = candidates.filter(
    (
      candidate,
    ): candidate is RequestManagerCandidate &
      Required<Pick<RequestManagerCandidate, "sendRequest">> =>
      typeof candidate.sendRequest === "function",
  );
  const source = managers[0];
  if (managers.length !== 1 || !source) return null;
  const manager = {
    sendRequest: createRendererRequestSender((method, params, options) =>
      options === undefined
        ? source.sendRequest(method, params)
        : source.sendRequest(method, params, options),
    ),
  };

  const extensionListeners = new Set<() => void>();
  let ownershipRoleSnapshotsSupported = true;
  const extensionsChanged = <T>(result: T): T => {
    for (const listener of [...extensionListeners]) {
      try {
        listener();
      } catch {
        // A renderer subscriber must not invalidate a successful Host mutation.
      }
    }
    return result;
  };

  const watchThreadTree = (receive: (snapshot: ThreadTreeSnapshot) => void) => {
    let closed = false;
    let subscriptionId: string | undefined;
    let revision = -1;
    const unwatch = (id: string) =>
      void manager
        .sendRequest(THREAD_TREE_UNWATCH_METHOD, { subscriptionId: id })
        .catch(() => undefined);
    const remove = notificationTarget(source)?.addNotificationCallback?.(
      THREAD_TREE_SNAPSHOT_METHOD,
      (message) => {
        const result = threadTreeWatchResultSchema.safeParse(
          isRecord(message) ? message.params : undefined,
        );
        if (
          !closed &&
          result.success &&
          subscriptionId === result.data.subscriptionId &&
          result.data.snapshot.revision > revision
        ) {
          revision = result.data.snapshot.revision;
          receive(result.data.snapshot);
        }
      },
    );
    if (remove)
      void manager
        .sendRequest(THREAD_TREE_WATCH_METHOD, {})
        .then((value) => {
          const result = threadTreeWatchResultSchema.parse(value);
          if (closed) {
            unwatch(result.subscriptionId);
            return;
          }
          subscriptionId = result.subscriptionId;
          revision = result.snapshot.revision;
          receive(result.snapshot);
        })
        .catch(() => remove());
    return () => {
      if (closed) return;
      closed = true;
      remove?.();
      if (subscriptionId) unwatch(subscriptionId);
    };
  };

  const inspectHarness = async (
    input: HarnessInspectParams,
    options?: RendererRequestOptions,
  ): Promise<HarnessInspection> => {
    const params = harnessInspectParamsSchema.parse(input);
    let result: unknown;
    try {
      result = await manager.sendRequest(HARNESS_INSPECT_METHOD, params, options);
    } catch (error) {
      // Older Hosts only accept the base inspection parameters.
      if ((!params.purpose && !params.credentialAccess) || !isInvalidParams(error)) throw error;
      const full = { ...params };
      delete full.purpose;
      delete full.credentialAccess;
      result = await manager.sendRequest(HARNESS_INSPECT_METHOD, full, options);
    }
    return harnessInspectionSchema.parse(result);
  };
  const inspectHarnessCommands = async (
    input: HarnessCommandsInspectParams,
  ): Promise<HarnessCommandCatalog> => {
    const params = harnessCommandsInspectParamsSchema.parse(input);
    const result = await manager.sendRequest(HARNESS_COMMANDS_INSPECT_METHOD, params);
    return harnessCommandCatalogSchema.parse(result);
  };
  const inspectThreadCommands = async (
    input: ThreadCommandsInspectParams,
  ): Promise<HarnessCommandCatalog> => {
    const params = threadCommandsInspectParamsSchema.parse(input);
    const result = await manager.sendRequest(THREAD_COMMANDS_INSPECT_METHOD, params);
    return harnessCommandCatalogSchema.parse(result);
  };
  const executeThreadCommand = async (
    input: ThreadCommandExecuteParams,
  ): Promise<ThreadCommandExecuteResult> => {
    const params = threadCommandExecuteParamsSchema.parse(input);
    const result = await manager.sendRequest(THREAD_COMMAND_EXECUTE_METHOD, params);
    return threadCommandExecuteResultSchema.parse(result);
  };
  const inspectThreadUsage = async (
    input: ThreadUsageInspectionParams,
  ): Promise<ThreadUsageInspection> => {
    const params = threadUsageInspectionParamsSchema.parse(input);
    const result = await manager.sendRequest(THREAD_USAGE_INSPECT_METHOD, params);
    return threadUsageInspectionSchema.parse(result);
  };
  const selectThreadModel = async (
    input: ThreadModelSelectParams,
  ): Promise<HarnessModelSelectionState> => {
    const params = threadModelSelectParamsSchema.parse(input);
    const result = await manager.sendRequest(THREAD_MODEL_SELECT_METHOD, params);
    return harnessModelSelectionStateSchema.parse(result);
  };
  const selectThreadThinking = async (
    input: ThreadThinkingSelectParams,
  ): Promise<HarnessModelSelectionState> => {
    const params = threadThinkingSelectParamsSchema.parse(input);
    const result = await manager.sendRequest(THREAD_THINKING_SELECT_METHOD, params);
    return harnessModelSelectionStateSchema.parse(result);
  };
  const selectThreadPermissionMode = async (
    input: ThreadPermissionModeSelectParams,
  ): Promise<HarnessConfigurationState> => {
    const params = threadPermissionModeSelectParamsSchema.parse(input);
    const result = await manager.sendRequest(THREAD_PERMISSION_MODE_SELECT_METHOD, params);
    return harnessConfigurationStateSchema.parse(result);
  };

  return Object.freeze({
    async usesIndependentNativeInference(input?: NativeInferenceTarget): Promise<boolean> {
      if (!input) return false;
      if ("threadId" in input) {
        const thread = await readNativeCodexThread(
          manager.sendRequest,
          threadInspectionParamsSchema.parse(input).threadId,
        );
        if (!thread.cwd) return false;
        return usesIndependentNativeInference(
          await manager.sendRequest("config/read", {
            includeLayers: false,
            cwd: thread.cwd,
          }),
          thread.modelProvider,
        );
      }
      const cwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd : null;
      if (!cwd) return false;
      return usesIndependentNativeInference(
        await manager.sendRequest("config/read", {
          includeLayers: false,
          cwd,
        }),
      );
    },
    async getHarnessPreferences(scope = "external") {
      return harnessPreferenceSnapshotSchema.parse(
        await manager.sendRequest(
          HARNESS_PREFERENCES_GET_METHOD,
          harnessPreferenceGetSchema.parse({ scope }),
        ),
      );
    },
    async patchHarnessPreferences(input: HarnessPreferencePatch) {
      return harnessPreferenceSnapshotSchema.parse(
        await manager.sendRequest(
          HARNESS_PREFERENCES_PATCH_METHOD,
          harnessPreferencePatchSchema.parse(input),
        ),
      );
    },
    watchThreadTree,
    async hasDesktopThread(threadId: string) {
      const result = await manager.sendRequest("thread/read", { threadId, includeTurns: false });
      return isRecord(result) && isRecord(result.thread) && result.thread.id === threadId;
    },
    async readDesktopThreadRoute(threadId: string) {
      const result = await manager.sendRequest("thread/read", { threadId, includeTurns: false });
      if (!isRecord(result) || !isRecord(result.thread) || result.thread.id !== threadId) {
        return { exists: false };
      }
      const { thread } = result;
      const attachedToThreadId =
        typeof thread.attachedToThreadId === "string" && thread.attachedToThreadId.trim().length > 0
          ? thread.attachedToThreadId
          : null;
      return {
        exists: true,
        ...(attachedToThreadId ? { attachedToThreadId } : {}),
      };
    },
    async readThreadCwd(threadId: HostThreadId): Promise<string | null> {
      const parsedId = hostThreadIdSchema.parse(threadId);
      const result = await manager.sendRequest("thread/read", {
        threadId: parsedId,
        includeTurns: false,
      });
      if (!isRecord(result) || !isRecord(result.thread) || result.thread.id !== parsedId) {
        return null;
      }
      const { cwd } = result.thread;
      return typeof cwd === "string" && cwd.trim().length > 0 ? cwd : null;
    },
    subscribeHarnessPreferences(listener: () => void) {
      return (
        notificationTarget(source)?.addNotificationCallback?.(
          HARNESS_PREFERENCES_CHANGED_METHOD,
          listener,
        ) ?? (() => {})
      );
    },
    async installation(input: HarnessInstallationParams): Promise<HarnessInstallationState> {
      return runRendererInstallation(manager.sendRequest, input);
    },
    async inspectCodexStatus(
      input: CodexStatusParams = {},
      options?: RendererRequestOptions,
    ): Promise<CodexStatusResult> {
      const params = codexStatusParamsSchema.parse(input);
      const result = await manager.sendRequest(CODEX_STATUS_METHOD, params, options);
      return codexStatusResultSchema.parse(result);
    },
    async codexInstallation(input: CodexInstallationParams): Promise<CodexInstallationState> {
      return runRendererCodexInstallation(manager.sendRequest, input);
    },
    async getHarnessDisplayCapabilities() {
      if (!notificationTarget(source)) return { events: false };
      return harnessDisplayCapabilitiesSchema.parse(
        await manager.sendRequest(HARNESS_DISPLAY_CAPABILITIES_METHOD, {}),
      );
    },
    subscribeHarnessDisplaySettings(listener: () => void) {
      return (
        notificationTarget(source)?.addNotificationCallback?.(
          HARNESS_DISPLAY_CHANGED_METHOD,
          listener,
        ) ?? (() => {})
      );
    },
    async getHarnessEnablement() {
      try {
        return harnessEnablementGetResultSchema.parse(
          await manager.sendRequest(HARNESS_ENABLEMENT_GET_METHOD, {}),
        );
      } catch (error) {
        if (!(error instanceof RendererMethodUnavailableError)) throw error;
        return undefined;
      }
    },
    async setHarnessEnablement(input: { harnessId: string; enabled: boolean }) {
      try {
        return harnessEnablementSetResultSchema.parse(
          await manager.sendRequest(
            HARNESS_ENABLEMENT_SET_METHOD,
            harnessEnablementSetParamsSchema.parse(input),
          ),
        );
      } catch (error) {
        if (!(error instanceof RendererMethodUnavailableError)) throw error;
        return undefined;
      }
    },
    subscribeHarnessInspectionChanged(
      listener: (harnessId: string, directoryChanged?: boolean) => void,
    ) {
      return (
        notificationTarget(source)?.addNotificationCallback?.(
          HARNESS_INSPECTION_CHANGED_METHOD,
          (value) => {
            if (!isRecord(value) || value.method !== HARNESS_INSPECTION_CHANGED_METHOD) return;
            const parsed = harnessInspectionChangedParamsSchema.safeParse(value.params);
            if (!parsed.success) return;
            const { harnessId, directoryChanged } = parsed.data;
            if (directoryChanged === undefined) listener(harnessId);
            else listener(harnessId, directoryChanged);
          },
        ) ?? (() => {})
      );
    },
    async getHarnessDisplaySettings() {
      return harnessDisplaySettingsSchema.parse(
        await manager.sendRequest(HARNESS_DISPLAY_GET_METHOD, {}),
      );
    },
    async setHarnessDisplaySettings(input: HarnessDisplaySet) {
      return harnessDisplaySettingsSchema.parse(
        await manager.sendRequest(HARNESS_DISPLAY_SET_METHOD, input),
      );
    },
    async getHarnessLaunchSettings(
      input: HarnessLaunchSettingsGet,
    ): Promise<HarnessLaunchSettings> {
      return harnessLaunchSettingsSchema.parse(
        await manager.sendRequest(
          HARNESS_LAUNCH_SETTINGS_GET_METHOD,
          harnessLaunchSettingsGetSchema.parse(input),
        ),
      );
    },
    async setHarnessLaunchSettings(
      input: HarnessLaunchSettingsSet,
    ): Promise<HarnessLaunchSettings> {
      return harnessLaunchSettingsSchema.parse(
        await manager.sendRequest(
          HARNESS_LAUNCH_SETTINGS_SET_METHOD,
          harnessLaunchSettingsSetSchema.parse(input),
        ),
      );
    },
    async listLoadedSessions(): Promise<LoadedSession[]> {
      return loadedSessionsSchema.parse(await manager.sendRequest(LOADED_SESSIONS_METHOD, {}));
    },
    async getWorktreeStorageSettings(): Promise<WorktreeStorageSettings> {
      return worktreeStorageSettingsSchema.parse(
        await manager.sendRequest(WORKTREE_STORAGE_SETTINGS_GET_METHOD, {}),
      );
    },
    async setWorktreeStorageSettings(
      input: WorktreeStorageSettingsSetParams,
    ): Promise<WorktreeStorageSettings> {
      const params = worktreeStorageSettingsSetParamsSchema.parse(input);
      return worktreeStorageSettingsSchema.parse(
        await manager.sendRequest(WORKTREE_STORAGE_SETTINGS_SET_METHOD, params),
      );
    },
    async listManagedWorktrees(
      input: WorktreeStorageListParams = {},
    ): Promise<WorktreeStorageListResult> {
      const params = worktreeStorageListParamsSchema.parse(input);
      return worktreeStorageListResultSchema.parse(
        await manager.sendRequest(WORKTREE_STORAGE_LIST_METHOD, params),
      );
    },
    async cleanManagedWorktrees(
      input: WorktreeStorageCleanParams,
    ): Promise<WorktreeStorageCleanResult> {
      const params = worktreeStorageCleanParamsSchema.parse(input);
      return worktreeStorageCleanResultSchema.parse(
        await manager.sendRequest(WORKTREE_STORAGE_CLEAN_METHOD, params),
      );
    },
    async getStorageSummary(input: StorageSummaryParams = {}): Promise<StorageSummaryResult> {
      const params = storageSummaryParamsSchema.parse(input);
      return storageSummaryResultSchema.parse(
        await manager.sendRequest(STORAGE_SUMMARY_METHOD, params),
      );
    },
    async cleanStorageCache(input: StorageCacheCleanParams = {}): Promise<StorageCacheCleanResult> {
      const params = storageCacheCleanParamsSchema.parse(input);
      return storageCacheCleanResultSchema.parse(
        await manager.sendRequest(STORAGE_CACHE_CLEAN_METHOD, params),
      );
    },
    async openStorageFolder(input: StorageOpenFolderParams): Promise<StorageOpenFolderResult> {
      const params = storageOpenFolderParamsSchema.parse(input);
      return storageOpenFolderResultSchema.parse(
        await manager.sendRequest(STORAGE_OPEN_FOLDER_METHOD, params),
      );
    },
    async setIdleReleaseSettings(settings: IdleReleaseSettings): Promise<IdleReleaseSettings> {
      const params = idleReleaseSettingsSchema.parse(settings);
      return idleReleaseSettingsSchema.parse(
        await manager.sendRequest(IDLE_RELEASE_SETTINGS_METHOD, params),
      );
    },
    ...createRendererSessionImportClient(async (method, params) =>
      manager.sendRequest(method, params),
    ),
    async forkThread(input: ExternalThreadForkParams): Promise<ExternalThreadForkResult> {
      const params = externalThreadForkParamsSchema.parse(input);
      const result = await manager.sendRequest(THREAD_FORK_METHOD, params);
      return externalThreadForkResultSchema.parse(result);
    },
    async handoffCapabilities(input: {
      sourceThreadId: HostThreadId;
    }): Promise<ThreadHandoffCapabilitiesResult> {
      const sourceThreadId = hostThreadIdSchema.parse(input.sourceThreadId);
      // Asked directly rather than through the remembering sender: a mixed local/shared
      // Host or an updated remote Host can vary per Thread or after in-place upgrades.
      try {
        const result = await source.sendRequest(THREAD_HANDOFF_CAPABILITIES_METHOD, {
          sourceThreadId,
        });
        return threadHandoffCapabilitiesResultSchema.parse(result);
      } catch (error) {
        if (isUnsupportedMethod(error, THREAD_HANDOFF_CAPABILITIES_METHOD)) {
          return { watchRebindV1: false };
        }
        throw error;
      }
    },
    async handoffThread(input: ThreadHandoffParams): Promise<ThreadHandoffResult> {
      const params = threadHandoffParamsSchema.parse(input);
      const result = await manager.sendRequest(THREAD_HANDOFF_METHOD, params);
      return threadHandoffResultSchema.parse(result);
    },
    inspectHarness,
    async listSkills(params: SkillsListParams): Promise<SkillsListResult> {
      return skillsListResultSchema.parse(
        await manager.sendRequest(SKILLS_LIST_METHOD, skillsListParamsSchema.parse(params)),
      );
    },
    subscribeSkillsChanged(listener: (params: SkillsChangedParams) => void) {
      return (
        notificationTarget(source)?.addNotificationCallback?.(SKILLS_CHANGED_METHOD, (value) => {
          if (!isRecord(value) || value.method !== SKILLS_CHANGED_METHOD) return;
          const parsed = skillsChangedParamsSchema.safeParse(value.params);
          if (parsed.success) listener(parsed.data);
        }) ?? (() => {})
      );
    },
    async listHarnessPlugins(): Promise<HarnessPluginListResult> {
      return harnessPluginListResultSchema.parse(
        await manager.sendRequest(HARNESS_PLUGIN_LIST_METHOD, {}),
      );
    },
    async openHarnessWebUi(input: HarnessWebUiOpenParams): Promise<void> {
      const params = harnessWebUiOpenParamsSchema.parse(input);
      const result = await manager.sendRequest(HARNESS_WEB_UI_OPEN_METHOD, params);
      harnessWebUiOpenResultSchema.parse(result);
    },
    async inspectThread(input: ThreadInspectionParams): Promise<ThreadInspection> {
      const params = threadInspectionParamsSchema.parse(input);
      let result: unknown;
      try {
        result = await manager.sendRequest(THREAD_INSPECT_METHOD, params).catch((error) => {
          // Hosts that predate the flag reject it and always await the capabilities.
          if (!params.awaitHistoryCapabilities || !isInvalidParams(error)) throw error;
          const { awaitHistoryCapabilities: _, ...base } = params;
          return manager.sendRequest(THREAD_INSPECT_METHOD, base);
        });
      } catch (error) {
        if (!(error instanceof RendererMethodUnavailableError)) throw error;

        // Stock Codex has no Host inspection API. Verify its native Thread on
        // this same connection; neither an RPC failure nor a missing Account
        // establishes ownership. Match the external markers used by the Host.
        await verifyNativeCodexThread(manager.sendRequest, params.threadId);
        return { owner: "codex", locked: true };
      }
      return threadInspectionSchema.parse(result);
    },
    inspectHarnessCommands,
    inspectThreadCommands,
    executeThreadCommand,
    async listThreadOwnership(
      input: ThreadOwnershipListParams,
    ): Promise<ThreadOwnershipListResult> {
      const parsed = threadOwnershipListParamsSchema.parse(input);
      const params =
        parsed.includeRoleSnapshots && !ownershipRoleSnapshotsSupported
          ? { threadIds: parsed.threadIds }
          : parsed;
      const value = await manager
        .sendRequest(THREAD_OWNERSHIP_LIST_METHOD, params)
        .catch((error) => {
          if (!params.includeRoleSnapshots || !isInvalidParams(error)) throw error;
          ownershipRoleSnapshotsSupported = false;
          return manager.sendRequest(THREAD_OWNERSHIP_LIST_METHOD, { threadIds: params.threadIds });
        });
      const result = threadOwnershipListResultSchema.parse(value);
      if (
        result.threads.length !== params.threadIds.length ||
        result.threads.some((thread, index) => thread.threadId !== params.threadIds[index])
      ) {
        throw new Error("Thread ownership-list result does not match the requested IDs");
      }
      return result;
    },
    inspectThreadUsage,
    subscribeThreadUsage(listener: (update: ThreadUsageInspection) => void): () => void {
      const notifications = notificationTarget(source);
      if (!notifications?.addNotificationCallback) {
        throw new Error("Renderer Usage notification callback is unavailable");
      }
      let disposed = false;
      const states = new Map<
        ThreadUsageInspectionParams["threadId"],
        { inFlight: boolean; pending: boolean }
      >();
      const drain = (threadId: ThreadUsageInspectionParams["threadId"]): void => {
        if (disposed) return;
        const state = states.get(threadId);
        if (!state || state.inFlight || !state.pending) return;
        state.inFlight = true;
        state.pending = false;
        void inspectThreadUsage({ threadId })
          .then((update) => {
            if (!disposed && states.get(threadId) === state) listener(update);
          })
          .catch(() => undefined)
          .finally(() => {
            if (disposed || states.get(threadId) !== state) return;
            state.inFlight = false;
            if (state.pending) {
              drain(threadId);
            } else {
              states.delete(threadId);
            }
          });
      };
      const removeNotificationCallback = notifications.addNotificationCallback(
        THREAD_USAGE_REFRESH_METHODS,
        (notification) => {
          const threadId = notifiedThreadId(notification);
          if (!threadId) return;
          let state = states.get(threadId);
          if (!state) {
            state = { inFlight: false, pending: false };
            states.set(threadId, state);
          }
          state.pending = true;
          drain(threadId);
        },
      );
      return () => {
        if (disposed) return;
        disposed = true;
        states.clear();
        removeNotificationCallback();
      };
    },
    selectThreadModel,
    selectThreadThinking,
    selectThreadPermissionMode,
    async setupSsh(input: RemoteSshSetupParams) {
      return remoteSshSetupResultSchema.parse(
        await manager.sendRequest(REMOTE_SSH_SETUP_METHOD, remoteSshSetupParamsSchema.parse(input)),
      );
    },
    async readDelegationThread(input: DelegationReadParams) {
      return source.sendRequest(DELEGATION_READ_METHOD, delegationReadParamsSchema.parse(input));
    },
    async runtimeStatus() {
      // Asked directly rather than through the remembering sender: an outdated remote
      // service can be updated in place, after which this method starts answering.
      try {
        return runtimeStatusSchema.parse(await source.sendRequest(RUNTIME_STATUS_METHOD, {}));
      } catch (error) {
        if (!isUnsupportedMethod(error, RUNTIME_STATUS_METHOD)) throw error;
        throw new RendererMethodUnavailableError(RUNTIME_STATUS_METHOD, error);
      }
    },
    async updateRemote(version: string) {
      return runtimeStatusSchema.parse(
        await manager.sendRequest(REMOTE_UPDATE_METHOD, { version }),
      );
    },
    async listHostExtensions() {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.list];
      try {
        return schema.result.parse(
          await manager.sendRequest(
            HOST_EXTENSIONS_RPC.list,
            schema.params.parse({ includeOperations: true }),
          ),
        );
      } catch (error) {
        if (!isInvalidParams(error)) throw error;
        return schema.result.parse(
          await manager.sendRequest(HOST_EXTENSIONS_RPC.list, schema.params.parse({})),
        );
      }
    },
    async snapshotHostExtensions() {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.snapshot];
      return schema.result.parse(
        await manager.sendRequest(HOST_EXTENSIONS_RPC.snapshot, schema.params.parse({})),
      );
    },
    subscribeHostExtensionsChanged(listener: () => void) {
      extensionListeners.add(listener);
      return () => {
        extensionListeners.delete(listener);
      };
    },
    async listHostExtensionCatalog(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalog> = {},
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.catalog];
      return schema.result.parse(
        await manager.sendRequest(HOST_EXTENSIONS_RPC.catalog, schema.params.parse(input)),
      );
    },
    async readHostExtensionCatalogIcon(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogIcon>,
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.catalogIcon];
      return schema.result.parse(
        await manager.sendRequest(HOST_EXTENSIONS_RPC.catalogIcon, schema.params.parse(input)),
      );
    },
    async readHostExtensionCatalogScreenshot(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.catalogScreenshot>,
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.catalogScreenshot];
      return schema.result.parse(
        await manager.sendRequest(
          HOST_EXTENSIONS_RPC.catalogScreenshot,
          schema.params.parse(input),
        ),
      );
    },
    async likeHostExtension(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.like> | string,
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.like];
      const params = typeof input === "string" ? { id: input } : input;
      return schema.result.parse(
        await manager.sendRequest(HOST_EXTENSIONS_RPC.like, schema.params.parse(params)),
      );
    },
    async installHostExtension(input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.install>) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.install];
      return extensionsChanged(
        schema.result.parse(
          await manager.sendRequest(HOST_EXTENSIONS_RPC.install, schema.params.parse(input)),
        ),
      );
    },
    async updateHostExtension(input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.update>) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.update];
      const parsed = schema.params.parse(input);
      try {
        return extensionsChanged(
          schema.result.parse(await manager.sendRequest(HOST_EXTENSIONS_RPC.update, parsed)),
        );
      } catch (error) {
        if (parsed.expectedVersion === undefined || !isInvalidParams(error)) throw error;
        const { expectedVersion: _omitted, ...legacyParams } = parsed;
        return extensionsChanged(
          schema.result.parse(await manager.sendRequest(HOST_EXTENSIONS_RPC.update, legacyParams)),
        );
      }
    },
    async enableHostExtension(input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.enable>) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.enable];
      return extensionsChanged(
        schema.result.parse(
          await manager.sendRequest(HOST_EXTENSIONS_RPC.enable, schema.params.parse(input)),
        ),
      );
    },
    async disableHostExtension(input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.disable>) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.disable];
      return extensionsChanged(
        schema.result.parse(
          await manager.sendRequest(HOST_EXTENSIONS_RPC.disable, schema.params.parse(input)),
        ),
      );
    },
    async uninstallHostExtension(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.uninstall>,
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.uninstall];
      return extensionsChanged(
        schema.result.parse(
          await manager.sendRequest(HOST_EXTENSIONS_RPC.uninstall, schema.params.parse(input)),
        ),
      );
    },
    async recoverHostExtensions(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.recover> = {},
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.recover];
      return extensionsChanged(
        schema.result.parse(
          await manager.sendRequest(HOST_EXTENSIONS_RPC.recover, schema.params.parse(input)),
        ),
      );
    },
    async readHostExtensionAsset(input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.asset>) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.asset];
      return schema.result.parse(
        await manager.sendRequest(HOST_EXTENSIONS_RPC.asset, schema.params.parse(input)),
      );
    },
    async getHostExtensionSettings(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsGet>,
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.settingsGet];
      return schema.result.parse(
        await manager.sendRequest(HOST_EXTENSIONS_RPC.settingsGet, schema.params.parse(input)),
      );
    },
    async setHostExtensionSettings(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.settingsSet>,
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.settingsSet];
      return extensionsChanged(
        schema.result.parse(
          await manager.sendRequest(HOST_EXTENSIONS_RPC.settingsSet, schema.params.parse(input)),
        ),
      );
    },
    async invokeHostExtensionBackend(
      input: HostExtensionsRpcParams<typeof HOST_EXTENSIONS_RPC.backendInvoke>,
    ) {
      const schema = hostExtensionsRpcSchemas[HOST_EXTENSIONS_RPC.backendInvoke];
      return schema.result.parse(
        await manager.sendRequest(HOST_EXTENSIONS_RPC.backendInvoke, schema.params.parse(input)),
      );
    },
    async checkUpdate(): Promise<UpdateCheckResult | null> {
      const result = await manager.sendRequest(
        UPDATE_CHECK_METHOD,
        updateEmptyParamsSchema.parse({}),
      );
      return updateCheckResultSchema.nullable().parse(result);
    },
    async startUpdate(): Promise<UpdateStartResult> {
      const result = await manager.sendRequest(
        UPDATE_START_METHOD,
        updateEmptyParamsSchema.parse({}),
      );
      return updateStartResultSchema.parse(result);
    },
    async readUpdateStatus(): Promise<UpdateStatusResult> {
      const result = await manager.sendRequest(
        UPDATE_STATUS_METHOD,
        updateEmptyParamsSchema.parse({}),
      );
      return updateStatusResultSchema.parse(result);
    },
    async getGitHubStarStatus() {
      return githubStarStateSchema.parse(await manager.sendRequest(GITHUB_STAR_STATUS_METHOD, {}));
    },
    async starGitHubRepository() {
      return githubStarStateSchema.parse(await manager.sendRequest(GITHUB_STAR_ADD_METHOD, {}));
    },
    async getGitHubStarPrompt() {
      return githubStarPromptStateSchema.parse(
        await manager.sendRequest(GITHUB_STAR_PROMPT_GET_METHOD, {}),
      );
    },
    async sendGitHubStarPromptAction(params: GitHubStarPromptActionParams) {
      return githubStarPromptStateSchema.parse(
        await manager.sendRequest(
          GITHUB_STAR_PROMPT_ACTION_METHOD,
          githubStarPromptActionParamsSchema.parse(params),
        ),
      );
    },
    async getExtensionAutoStar(params?: ExtensionAutoStarGetParams) {
      return extensionAutoStarStateSchema.parse(
        await manager.sendRequest(
          EXTENSION_AUTO_STAR_GET_METHOD,
          extensionAutoStarGetParamsSchema.parse(params ?? {}),
        ),
      );
    },
    async setExtensionAutoStar(enabled: boolean) {
      return extensionAutoStarStateSchema.parse(
        await manager.sendRequest(
          EXTENSION_AUTO_STAR_SET_METHOD,
          extensionAutoStarSetParamsSchema.parse({ enabled }),
        ),
      );
    },
    async getExtensionStarBackfill() {
      return extensionStarBackfillStateSchema.parse(
        await manager.sendRequest(EXTENSION_STAR_BACKFILL_GET_METHOD, {}),
      );
    },
    async setExtensionStarBackfill(params: ExtensionStarBackfillSetParams) {
      return extensionStarBackfillResultSchema.parse(
        await manager.sendRequest(
          EXTENSION_STAR_BACKFILL_SET_METHOD,
          extensionStarBackfillSetParamsSchema.parse(params),
        ),
      );
    },
    async getMacOsSigningStatus(): Promise<MacOsLocalSigningStatus | null> {
      const result = await manager.sendRequest(
        MACOS_SIGNING_STATUS_METHOD,
        updateEmptyParamsSchema.parse({}),
      );
      return macosLocalSigningStatusSchema.nullable().parse(result);
    },
    async setupMacOsSigning(): Promise<MacOsLocalSigningStatus> {
      const result = await manager.sendRequest(
        MACOS_SIGNING_SETUP_METHOD,
        updateEmptyParamsSchema.parse({}),
      );
      return macosLocalSigningStatusSchema.parse(result);
    },
    async removeMacOsSigning(): Promise<MacOsLocalSigningStatus> {
      const result = await manager.sendRequest(
        MACOS_SIGNING_REMOVE_METHOD,
        updateEmptyParamsSchema.parse({}),
      );
      return macosLocalSigningStatusSchema.parse(result);
    },
    async getReleaseAnnouncement(
      input: ReleaseAnnouncementGetParams = {},
    ): Promise<ReleaseAnnouncementGetResult | null> {
      const params = releaseAnnouncementGetParamsSchema.parse(input);
      const result = await manager.sendRequest(RELEASE_ANNOUNCEMENT_GET_METHOD, params);
      return releaseAnnouncementGetResultSchema.parse(result);
    },
    async acknowledgeReleaseAnnouncement(
      input: ReleaseAnnouncementAcknowledgeParams,
    ): Promise<void> {
      const params = releaseAnnouncementAcknowledgeParamsSchema.parse(input);
      await manager.sendRequest(RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD, params);
    },
    async openWeb(input: WebOpenParams = {}): Promise<WebOpenResult> {
      const params = webOpenParamsSchema.parse(input);
      try {
        const result = await manager.sendRequest(WEB_OPEN_METHOD, params);
        return webOpenResultSchema.parse(result);
      } catch (error) {
        if (params.backgroundOnly === undefined || !isInvalidParams(error)) throw error;
        const result = await manager.sendRequest(WEB_OPEN_METHOD, {});
        return webOpenResultSchema.parse(result);
      }
    },
    async requestWebConnectDevices(
      input: WebConnectDevicesRequestParams,
    ): Promise<WebConnectDevicesRequestResult> {
      const params = webConnectDevicesRequestParamsSchema.parse(input);
      const result = await manager.sendRequest(WEB_CONNECT_DEVICES_METHOD, params);
      return webConnectDevicesRequestResultSchema.parse(result);
    },
    async openDesktopShell(): Promise<DesktopShellOpenResult> {
      const result = await manager.sendRequest(
        DESKTOP_SHELL_OPEN_METHOD,
        desktopShellOpenParamsSchema.parse({}),
      );
      return desktopShellOpenResultSchema.parse(result);
    },
    async openConsole(): Promise<ConsoleOpenResult> {
      const result = await manager.sendRequest(
        CONSOLE_OPEN_METHOD,
        consoleOpenParamsSchema.parse({}),
      );
      return consoleOpenResultSchema.parse(result);
    },
    async inspectCodexAccountUsage(
      input: CodexAccountUsageParams,
    ): Promise<CodexAccountUsageResult> {
      const result = await manager.sendRequest(
        "codexhost/account/usage/inspect",
        codexAccountUsageParamsSchema.parse(input),
      );
      return codexAccountUsageResultSchema.parse(result);
    },
    async consumeCodexResetCredit(
      input: CodexResetCreditsConsumeParams,
    ): Promise<CodexResetCreditsConsumeResult> {
      const result = await manager.sendRequest(
        CODEX_RESET_CREDITS_CONSUME_METHOD,
        codexResetCreditsConsumeParamsSchema.parse(input),
      );
      return codexResetCreditsConsumeResultSchema.parse(result);
    },
    async listHarnessAccountSources(): Promise<HarnessAccountSourceListResult> {
      return harnessAccountSourceListResultSchema.parse(
        await manager.sendRequest(HARNESS_ACCOUNT_SOURCES_METHOD, {}),
      );
    },
    async inspectHarnessAccount(
      input: HarnessAccountInspectParams,
    ): Promise<HarnessAccountInspectResult> {
      return harnessAccountInspectResultSchema.parse(
        await manager.sendRequest(
          HARNESS_ACCOUNT_INSPECT_METHOD,
          harnessAccountInspectParamsSchema.parse(input),
        ),
      );
    },
    async credentialImports(
      request: CredentialImportsRequest,
      targetHarnessId?: string,
    ): Promise<CredentialImportsResult> {
      return credentialImportsResultSchema.parse(
        await manager.sendRequest(
          CREDENTIAL_IMPORTS_METHOD,
          credentialImportsParamsSchema.parse({ request, targetHarnessId }),
        ),
      );
    },
    async harnessAuth(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
      const parsed = harnessAuthParamsSchema.parse(params);
      const isReadOnly =
        parsed.action === "status" ||
        parsed.action === "loginStatus" ||
        parsed.action === "loginCancel";
      const result = isReadOnly
        ? await manager.sendRequest(HARNESS_AUTH_METHOD, parsed)
        : await manager.sendRequest(HARNESS_AUTH_METHOD, parsed, {
            priority: "interactive",
            timeoutMs: HARNESS_AUTH_MUTATION_TIMEOUT_MS,
          });
      return harnessAuthStatusSchema.parse(result);
    },
    async listHarnessAccounts(
      input: HarnessAccountListParams = {},
    ): Promise<HarnessAccountListResult> {
      return harnessAccountListResultSchema.parse(
        await manager.sendRequest(
          "codexhost/harness/accounts/list",
          harnessAccountListParamsSchema.parse(input),
        ),
      );
    },
    async listCodexAccounts(): Promise<CodexAccountListResult> {
      const result = await manager.sendRequest(CODEX_ACCOUNT_LIST_METHOD, {});
      return codexAccountListResultSchema.parse(result);
    },
    async refreshCodexAccounts(): Promise<CodexAccountListResult> {
      const result = await manager.sendRequest(CODEX_ACCOUNT_REFRESH_METHOD, {});
      return codexAccountListResultSchema.parse(result);
    },
    subscribeCodexAccounts(listener: (state: CodexAccountChanged) => void): () => void {
      const notifications = notificationTarget(source);
      if (!notifications?.addNotificationCallback) {
        throw new Error("Renderer Account notification callback is unavailable");
      }
      return notifications.addNotificationCallback(CODEX_ACCOUNT_CHANGED_METHOD, (notification) => {
        if (!isRecord(notification) || notification.method !== CODEX_ACCOUNT_CHANGED_METHOD) return;
        const state = codexAccountChangedSchema.safeParse(notification.params);
        if (state.success) listener(state.data);
      });
    },
    subscribeHarnessAccounts(listener: (event: HarnessAccountsChanged) => void): () => void {
      const notifications = notificationTarget(source);
      if (!notifications?.addNotificationCallback) {
        throw new Error("Renderer Harness Account notification callback is unavailable");
      }
      return notifications.addNotificationCallback(
        HARNESS_ACCOUNTS_CHANGED_METHOD,
        (notification) => {
          if (!isRecord(notification) || notification.method !== HARNESS_ACCOUNTS_CHANGED_METHOD)
            return;
          const event = harnessAccountsChangedSchema.safeParse(notification.params);
          if (event.success) listener(event.data);
        },
      );
    },
    async sendDesktopSurfaceRequest<T = unknown>(
      method: string,
      params: Record<string, unknown> = {},
    ): Promise<T> {
      if (!ALLOWED_DESKTOP_SURFACE_METHODS.has(method)) {
        throw new Error(`Unsupported Desktop surface method: ${method}`);
      }
      if (
        method === GROUPS_UPLOAD_ATTACHMENT_METHOD &&
        typeof params.dataBase64 === "string" &&
        params.dataBase64.length > GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH
      ) {
        throw new Error("Group attachment payload exceeds the 10 MiB RPC limit");
      }
      return (await manager.sendRequest(method, params)) as T;
    },
    subscribeGroupsChanged(listener: (params: { roomId?: string }) => void): () => void {
      const notifications = notificationTarget(source);
      if (!notifications?.addNotificationCallback) return () => {};
      return notifications.addNotificationCallback(GROUPS_CHANGED_EVENT, (notification) => {
        if (!isRecord(notification) || notification.method !== GROUPS_CHANGED_EVENT) return;
        const params = isRecord(notification.params) ? notification.params : {};
        const roomId = typeof params.roomId === "string" ? params.roomId : undefined;
        listener(roomId !== undefined ? { roomId } : {});
      });
    },
    subscribeInteractionsChanged(listener: (params: { threadId?: string }) => void): () => void {
      const notifications = notificationTarget(source);
      if (!notifications?.addNotificationCallback) return () => {};
      const methods = [
        THREAD_QUESTIONS_UPDATED_METHOD,
        "item/tool/requestUserInput",
        "serverRequest/resolved",
        "item/commandExecution/requestApproval",
        "item/fileChange/requestApproval",
        "mcpServer/elicitation/request",
      ];
      const unsubscribers = methods.map((method) =>
        notifications.addNotificationCallback!(method, (notification) => {
          if (!isRecord(notification) || notification.method !== method) return;
          const params = isRecord(notification.params) ? notification.params : {};
          const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
          listener(threadId !== undefined ? { threadId } : {});
        }),
      );
      return () => {
        for (const unsubscribe of unsubscribers) unsubscribe();
      };
    },
    subscribeRolesChanged(listener: () => void): () => void {
      const notifications = notificationTarget(source);
      if (!notifications?.addNotificationCallback) return () => {};
      return notifications.addNotificationCallback(ROLES_CHANGED_EVENT, (notification) => {
        if (!isRecord(notification) || notification.method !== ROLES_CHANGED_EVENT) return;
        listener();
      });
    },
    subscribeThreadTreeChanged(listener: () => void): () => void {
      const notifications = notificationTarget(source);
      if (!notifications?.addNotificationCallback) return () => {};
      return notifications.addNotificationCallback(THREAD_TREE_CHANGED_METHOD, (notification) => {
        if (!isRecord(notification) || notification.method !== THREAD_TREE_CHANGED_METHOD) return;
        listener();
      });
    },
  });
}

const ALLOWED_DESKTOP_SURFACE_METHODS: ReadonlySet<string> = new Set([
  ...GROUPS_RPC_METHODS,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  HARNESS_INSPECT_METHOD,
  ROLES_LIST_METHOD,
  ROLES_GET_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_DELETE_METHOD,
  ROLES_CATALOG_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_AVATAR_METHOD,
  "codexhost/thread/tree/read",
  THREAD_TREE_ATTACH_METHOD,
  "thread/list",
  "thread/read",
  "thread/turns/list",
  "turn/interrupt",
  "model/list",
  "config/read",
]);

function isInvalidParams(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === -32602;
}
