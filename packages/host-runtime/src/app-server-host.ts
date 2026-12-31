import { normalizeAdapterSelection } from "./stored-model-ref.js";
import {
  HarnessEnablementStore,
  HarnessLaunchSettingsStore,
  HarnessPreferencesStore,
} from "@codexhost/harness-plugin-files";
import {
  handleHostUpdateRequest,
  handleRuntimeMaintenanceRequest,
  isRuntimeMaintenanceMethod,
} from "./update-rpc.js";
import {
  HostUpdateShutdownState,
  isNewTaskAdmissionMethod,
  probeUnobservedSubagentStatus,
  type HostUpdateShutdownOptions,
  type UpdateRecoveryManifest,
  type UpdateRecoveryThreadSnapshot,
} from "./update-recovery-manifest.js";
import { createHostUpdateRecoveryRunner } from "./update-recovery-runner.js";
import type { ExternalThreadQueuePersistence } from "./external-thread-queue-store.js";
import { HarnessEnablement } from "./harness-enablement.js";
import {
  SHARED_DELEGATION_METHOD,
  delegationMetadataLookupHooks,
  sharedDelegationRegistration,
  dispatchSharedDelegation,
} from "./shared-delegation.js";
import { createHostSidebarBrowserMetadataResolver } from "./sidebar-browser-bridge-client.js";
import { prepareExternalTurnInjection } from "./sidebar-browser-prompt.js";
import { threadDelegationEnvironment } from "./bearer-token.js";
import {
  THREAD_QUESTIONS_UPDATED_METHOD,
  THREAD_QUESTION_RESPOND_METHOD,
  threadQuestionsListParamsSchema,
  threadQuestionsPendingParamsSchema,
  threadQuestionsUpdatedParamsSchema,
  threadQuestionRespondParamsSchema,
  DELEGATION_READ_METHOD,
  THREAD_HANDOFF_HISTORY_METHOD,
  threadHandoffHistoryParamsSchema,
  THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD,
  delegationReadParamsSchema,
  EXTERNAL_THREAD_PREWARM_PARAM,
  THREAD_PREWARM_DISCARD_METHOD,
  threadPrewarmDiscardParamsSchema,
  REMOTE_SSH_SETUP_METHOD,
  CONSOLE_REMOTE_CONNECTIONS_METHOD,
  harnessInstallationRequestTimeoutMs,
  THREAD_CATALOG_READ_METHOD,
  threadCatalogReadParamsSchema,
  threadArchiveConfirmParamsSchema,
  DELEGATED_THREAD_ACTIVITY_METHOD,
  SKILLS_LIST_METHOD,
  SKILLS_CHANGED_METHOD,
  resolveThreadDisplayName,
  subagentIdentity,
  HARNESS_PREFERENCES_CHANGED_METHOD,
  DEFAULT_IDLE_RELEASE_SETTINGS,
  type HarnessPreferenceSnapshot,
  type UpdateRunningTask,
  isConsoleHostMethod,
  isHostExtensionManagementMethod,
  consoleOpenParamsSchema,
  consoleOpenResultSchema,
  desktopShellOpenParamsSchema,
  desktopShellOpenResultSchema,
  webOpenParamsSchema,
  webOpenResultSchema,
  DELEGATION_MENTION_PATH_PREFIX,
  REMOTE_DELEGATION_MENTION_PATH_PREFIX,
  ROLE_DELEGATION_MENTION_PATH_PREFIX,
  roleSlugSchema,
  parseRoleModelRef,
  type AgentRole,
  type HostThreadId,
  restoreHarnessCommandMentions,
  GROUPS_CHANGED_EVENT,
  PEER_GROUP_ROLE_CHECK_FAILED,
  PEER_GROUP_ROLE_CONFLICT,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  HARNESS_DISPLAY_CHANGED_METHOD,
  HARNESS_INSPECTION_CHANGED_METHOD,
  HARNESS_INSTALLATION_METHOD,
  HARNESS_INSTALLATION_START_METHOD,
  HARNESS_INSTALLATION_STATUS_METHOD,
  harnessInstallationErrorDetailsSchema,
  ROLES_CHANGED_EVENT,
  RELATED_THREADS_HOST_READ_METHOD,
  isArchivedOfficialThread,
  relatedThreadHostReadParamsSchema,
  relatedThreadHostReadResultSchema,
  THREAD_TREE_ATTACH_METHOD,
  THREAD_TREE_DETACH_METHOD,
  clientThreadTreeAttachParamsSchema,
  clientThreadTreeDetachParamsSchema,
  groupMemberThreadKey,
  peerWatchNudgeParamsSchema,
  sessionsRecycleParamsSchema,
  type ClientInteraction,
  type GroupInteractionQuestionAnswer,
  type RemotePeerHostId,
  THREAD_REFERENCE_SOURCE_HOST_PARAM,
  threadReferenceSourceHost,
} from "@codexhost/shared-contracts";
import { isSystemProxyVariable, requestDesktopRemoteConnections } from "@codexhost/desktop-control";
import { CodexEngineController } from "./codex-engine.js";
import { invalidateHarnessInstallationCache } from "./harness-installation.js";
import { HarnessProbeCache } from "./harness-probe-cache.js";
import type { CodexAuthChangedEvent, OfficialCodexRuntimeControl } from "./native-account-host.js";
import type { RuntimeMaintenance } from "./runtime-maintenance.js";
import { readThreadCatalog } from "./thread-catalog.js";
import {
  delegatedThreadActiveFlags,
  overlayDelegatedOfficialRows,
  type DelegatedThreadActivity,
  type DelegatedThreadPendingKind,
} from "./delegated-thread-activity.js";
import { readOfficialImportTimes, type OfficialImportTimes } from "./official-import-duplicates.js";
import {
  hasCompletedOfficialTurn,
  isOfficialThreadMissing,
  readOfficialDelegationThread,
  readOfficialThreadWithRecentTurns,
} from "./official-thread-read.js";
import { confirmNativeThreadArchived } from "./native-thread-archive-confirm.js";
import { recoverZeroTurnOfficialHandoffArchive } from "./native-handoff-zero-turn-archive.js";
import {
  archiveGroupMemberThread,
  createRemoteGroupMemberHooks,
  discardUnstartedExternalDraft,
} from "./group-member-archive.js";
import { readThreadHandoffHistoryPage } from "./thread-handoff.js";
import {
  ExternalThreadPrewarms,
  type PrewarmRestoreResult,
  type SuspendedPrewarmDraft,
} from "./external-thread-prewarms.js";
import { SkillLibrary } from "@codexhost/skill-library";
import { handleSkillsList } from "./skill-library-host.js";
import {
  collectHostUsageNotificationTargets,
  createHostRollupInspector,
  runThreadUsageInspection,
} from "./usage-subagent-rollup.js";
import {
  EXTERNAL_RESUME_INTERRUPTED_UNSUPPORTED,
  RESUME_INTERRUPTED_TASK_TRIGGER,
  externalTurnInputText,
  isInputlessInterruptedTaskResume,
  resolveExternalTurnInput,
} from "./external-turn-input.js";
import { materializeExternalImages } from "./external-inline-attachments.js";
import type { SharedThreadBridge } from "./shared-thread-bridge.js";
import { claimDirectDesktopInput, getDirectDesktopOutput } from "./shared-thread-owner.js";
import { SHARED_THREAD_LIST_METHOD, SHARED_THREAD_OWNERSHIP_METHOD } from "./shared-thread-peer.js";

function isOfficialDirectInputMethod(method: string): boolean {
  return (
    method === "turn/start" ||
    method === "turn/steer" ||
    method === "thread/queue/add" ||
    method === "thread/queue/update" ||
    method === "thread/queue/start" ||
    method === "review/start" ||
    method === "thread/goal/set"
  );
}
import {
  isExternalOnlyDesktopMethod,
  isWorktreeDesktopMethod,
} from "./external-only-desktop-methods.js";
import { HarnessDisplaySettingsStore } from "./harness-display-settings.js";
import { resolveDelegatedProjectId } from "./delegation-project.js";
import { listNativeProjects } from "./native-project-list.js";
import * as desktopProjectSync from "./desktop-project-sync.js";
import {
  attachDelegationSkillInput,
  extractThreadReferencesFromInput,
  rewriteDelegationMentionInput,
  rewriteDelegationMentionText,
  roleDescriptionResolver,
  type DelegationSkillReference,
  type ThreadReferenceTarget,
} from "./delegation-mention-rewrite.js";
import { RoleCatalogService } from "./role-catalog.js";
import { RoleStore } from "./role-store.js";
import { isPeerOrigin, isSyntheticOrigin } from "./external-client-origin.js";
import { reparentDelegationsAfterHandoff } from "./handoff-delegation-reparent.js";
import { githubStarPrompt } from "./github-star-prompt.js";
import {
  GroupRoomHost,
  extractGroupTurnCompletion,
  type GroupMemberInteractionsAccess,
} from "./group-room-host.js";
import {
  extractClientQuestionAnswerItems,
  extractHostQuestionAnswerItems,
  projectNativeRequestUserInputToClientInteraction,
} from "./group-interactions.js";
import {
  GROUP_WAKE_MESSAGE_PREFIX,
  RemoteGroupMemberCoordinator,
  createRemoteGroupMemberBridge,
  type RemoteGroupMemberBridge,
} from "./group-remote-members.js";
import type { NewGroupThread } from "./group-room-members.js";
import * as uiCardsBridge from "./ui-cards-host-bridge.js";
import type { ScheduleEngine } from "./schedule-engine.js";
import {
  ensureOfficialThreadSubscribedForSend,
  startOfficialDelegationThread,
} from "./schedule-host-bridge.js";
import {
  handleSharedGroupNotificationRequest,
  handleSharedHostNotification,
  isSharedGroupNotificationMethod,
} from "./shared-host-notifications.js";
import {
  createCachedMemberHarnessInspector,
  type CachedMemberHarnessInspector,
  type GroupMemberConfigAccess,
  type InspectedGroupMemberThread,
} from "./group-member-config.js";
import type {
  CompactGroupMemberOutcome,
  GroupMemberUsageAccess,
  InspectedGroupMemberUsage,
} from "./group-member-usage.js";
import {
  createOfficialGroupThread,
  GroupWakeSuperseded,
  readOfficialGroupFinalResult,
  startOfficialGroupTurn,
  steerOfficialGroupTurn,
} from "./group-native-turns.js";
import {
  OfficialTurnUserMessageTracker,
  publishExternalMidTurnFinal,
} from "./group-mid-turn-finals.js";
import { createExternalGroupFinalReader, groupFinalText } from "./group-turn-text.js";
import {
  RoleCompactionTracker,
  readThreadListSidebarContext,
  prepareOfficialRoleTurnStart,
  resolveCompactedExternalRole,
  resumeUnmaterializedOfficialRoleThread,
  roleInstructions,
  roleSnapshot,
  roleThreadParams,
  roleThreadStartup,
  saveOfficialGroupRole,
  startOfficialRoleThreadResult,
  threadRoleFields,
} from "./role-threads.js";
import { managedDelegationSkillReference } from "./delegation-skill.js";
import { AccountRateLimits } from "./codex-runtime/account-rate-limits.js";
import { OfficialRoleReplay, type RoleInsertion } from "./codex-runtime/official-role-replay.js";
import { nativeQueuePauseReason } from "./native-queued-input.js";
import { NativeAccountObserver } from "./native-account-observer.js";
import { nativeThreadSupportsReferences } from "./native-thread-reference-capability.js";
import { configuredMcpServerNames, normalizeDesktopMcp } from "./native-title-mcp.js";
import { HarnessAccountInspectionCache } from "./harness-accounts.js";
import {
  additionalDirectoriesParam,
  parseOfficialProjectReadResponse,
  prewarmOpenSelectionFields,
  prewarmRequestedSelectionFields,
  prewarmRestoreRecordFields,
  resolveExternalRuntimeRoots,
  storedRuntimeWorkspaceRoots,
} from "./external-thread-cwd.js";
import type { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import {
  nativeUsageForPublication,
  type HarnessAdapter,
  type HarnessAuthCapability,
  type HarnessOutput,
  type HarnessSession,
  type HarnessSessionCapabilities,
  type HostApprovalInteraction,
  type HostSubagentState,
  type HostApprovalResponse,
  type HostQuestionInteraction,
  type HostEvent,
  type HostUsage,
} from "@codexhost/harness-adapter";
import type {
  HarnessPluginContext,
  HarnessUsageStatisticsAdapter,
} from "@codexhost/harness-adapter/plugin";
import {
  MappingStoreError,
  canOverwriteTitleSource,
  storedThreadMetadataV1Schema,
  type StoredSectionPlacementV1,
  type StoredThreadSection,
  type StoredThreadRecordV1,
  type StoredThreadSummaryV1,
} from "@codexhost/mapping-store";
import {
  CODEX_RESET_CREDITS_CONSUME_METHOD,
  CODEX_RESET_CREDITS_ERROR_CODES,
  codexAccountUsageParamsSchema,
  codexAccountUsageResultSchema,
  codexResetCreditsConsumeParamsSchema,
  codexResetCreditsConsumeResultSchema,
  type HarnessPluginDescriptor,
  externalThreadForkParamsSchema,
  clientThreadPinParamsSchema,
  clientThreadPinReorderSchema,
  clientThreadSectionMoveSchema,
  clientThreadTreeReadParamsSchema,
  CLIENT_THREAD_SECTION_MUTATIONS,
  THREAD_SECTION_CAPABILITY,
  type ClientThreadSectionMutationResult,
  jsonRpcErrorSchema,
  harnessCommandCatalogSchema,
  type HarnessCommandCatalog,
  type HarnessCommandDescriptor,
  type HarnessConfigurationState,
  type HarnessId,
  type HarnessInspection,
  type GroupMember,
  harnessIdSchema,
  threadCommandExecuteParamsSchema,
  threadCommandExecuteResultSchema,
  threadCommandsInspectParamsSchema,
  externalThreadForkResultSchema,
  harnessInspectParamsSchema,
  harnessConfigurationStateSchema,
  harnessInspectionSchema,
  harnessWebUiOpenParamsSchema,
  harnessWebUiOpenResultSchema,
  harnessModelSelectionStateSchema,
  harnessModelRefSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  jsonValueSchema,
  threadInspectionParamsSchema,
  threadInspectionSchema,
  threadHandoffParamsSchema,
  type ThreadHandoffMetadata,
  type ThreadHandoffParams,
  threadModelSelectParamsSchema,
  threadUsageInspectionParamsSchema,
  threadUsageInspectionSchema,
  threadPermissionModeSelectParamsSchema,
  threadThinkingSelectParamsSchema,
  threadOwnershipListParamsSchema,
  threadOwnershipListResultSchema,
  THREAD_OWNERSHIP_LIST_MAX_LENGTH,
  threadSteeringInspectParamsSchema,
  threadSteeringInspectResultSchema,
  threadSteeringContextSchema,
  THREAD_QUEUE_START_IF_EMPTY_PARAM,
  THREAD_STEERING_CONTEXT_PARAM,
  THREAD_STEER_CONFIRM_PARAM,
  THREAD_STEER_DELIVERY_PARAM,
  THREAD_NAME_AUTO_SOURCE_PARAM,
  THREAD_STEER_STRICT_TARGET_PARAM,
  permissionModeFixedAtCreate,
  sameHarnessModelRef,
  type AccountCreditsSnapshot,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type HarnessThinkingOptionId,
  type HostInteractionId,
  type HostItemId,
  type HostTurnId,
  type SessionsRecycleParams,
  type SessionsRecycleResult,
  type ThreadOwnership,
} from "@codexhost/shared-contracts";
import { executeExternalThreadFork } from "./external-thread-fork.js";
import type { DelegationControlRegistry } from "./delegation-control-registry.js";
import { executeThreadHandoff } from "./thread-handoff-executor.js";
import {
  holdInjectedItems,
  hasKnownSideChatBoundary,
  ownTurns,
  prependCompactedRoleInjectedText,
  releaseInjectedText,
  isDeferredPendingRecord,
  withRoleOnlyInjectedText,
  type InjectedTurnText,
} from "./external-thread-side-chat.js";
import {
  alignBackgroundTextRun,
  backgroundItemText,
  type PublishedSummaryStore,
} from "./external-background-text.js";
import { settleExternalOutputFailure } from "./external-output-failure.js";
import { isPassiveTelemetryOutput } from "./external-thread-idle-release.js";
import { SessionImportRequests } from "./session-import-requests.js";
import {
  findSharedDelegationQuestion,
  sharedDelegationQuestions,
  sharedDelegationReply,
  sharedQuestion,
  summarizeSharedQuestion,
  usesSharedQuestionCard,
  validateSharedQuestionResponse,
} from "./shared-question.js";
import {
  ExternalHistoryRequestError,
  listExternalItems,
  listExternalTurns,
} from "./external-thread-history.js";
import {
  ExternalThreadSearchRequestError,
  searchExternalThreadOccurrences,
} from "./external-thread-search.js";
import {
  executeExternalThreadRollback,
  externalTurnAdmissionBusy,
} from "./external-thread-rollback.js";
import {
  createExternalThreadRecordInput,
  createProductionExternalThreadStore,
  ExternalThreadRepository,
  externalThreadValue,
  threadSectionFields,
  type ExternalThreadStore,
} from "./external-thread-repository.js";
import { firstUserMessagePreview } from "./external-thread-preview.js";
import {
  ExternalThreadRuntime,
  deriveExternalThreadUsage,
  persistedThreadUsage,
  type ExternalThread,
  type ExternalThreadColdRead,
  type ExternalThreadLocation,
  type ExternalThreadResolution,
} from "./external-thread-runtime.js";
import {
  NativeThreadIdleRelease,
  isNativeThreadActivityMethod,
  nativeThreadIdFromParams,
  observeOfficialOutputForIdleRelease,
  observeOfficialResponseForIdleRelease,
} from "./native-thread-idle-release.js";
import { ExternalSessionReleaseError } from "./external-thread-lifecycle.js";
import {
  ExternalSteerError,
  ExternalSteerOutcomeUnknownError,
  ExternalTurnSteering,
  type ExternalSteerStarted,
  type NativeSteerInput,
  canConfirmGroupSteer,
  externalSteeringDelivery,
  insertNativeSteer,
} from "./external-turn-steering.js";
import {
  ExternalQueueError,
  type ExternalThreadQueue,
  createHostExternalThreadQueue,
  nativeQueuedSubmission,
} from "./external-thread-queue.js";
import {
  ExternalCommandError,
  inspectLiveCommandCatalog,
  isExternalCommandCandidate,
  resolveExternalCommand,
} from "./external-command-routing.js";
import {
  isLiveCommandCatalog,
  LiveCommandCatalogCache,
  sameWorkspace,
} from "./live-command-catalog-cache.js";
import {
  AUTOMATIC_THREAD_DELIVERY,
  DELEGATION_CLI_PATH_ENV,
  DELEGATION_RUNTIME_ENDPOINT_ENV,
  DELEGATION_RUNTIME_TOKEN_ENV,
  DelegationControlError,
  type HarnessAccountCliListInput,
  type HarnessAccountCliListResult,
  type DelegationControlRegistration,
  type DelegationTurnNotificationFilter,
  type DelegationStartInput,
  type DelegationStartResult,
  type DelegationThreadListResult,
  type DelegationThreadStatus,
  type DelegationThreadSnapshot,
  type DelegationPendingQuestion,
  type ThreadAnswerInput,
  type ThreadAnswerResult,
  type HarnessInspectInput,
  type HarnessInspectResult,
  type ThreadCancelInput,
  type ThreadCancelResult,
  type ThreadRenameInput,
  type ThreadRenameResult,
  type ThreadListInput,
  type ThreadReadInput,
  type ThreadSendInput,
  type ThreadSendResult,
} from "./delegation-types.js";
import type { resolveDelegationConfiguration } from "./delegation-configuration.js";
import {
  HarnessDelegationCoordinator,
  externalThreadError,
} from "./harness-delegation-coordinator.js";
import {
  listHarnessAccounts,
  recycleSessions,
  type HarnessMaintenanceHost,
} from "./session-recycle.js";
import {
  createImportGate,
  isLoadTimeoutPlaceholder,
  loadHarnessPlugins,
  type ImportGate,
} from "./harness-plugin-loader.js";
import type { HarnessPluginRegistry } from "./harness-plugin-registry.js";
import {
  DesktopRequestQueue,
  isPassiveThreadInspectMethod,
  serializedThreadMethods,
} from "./desktop-request-queue.js";
import { exportDelegationThread, type ThreadExportInput } from "./delegation-thread-export.js";
import { delegationThreadStatus, projectDelegationThreadSnapshot } from "./delegation-snapshot.js";
import {
  externalSelectionDetails,
  externalTurnDetails,
  officialSelectionDetails,
  officialTurnDetails,
  withinCwdPrefix,
  type ThreadListDetails,
} from "./delegation-thread-list-details.js";
import { rememberNativeListSeconds } from "./delegation-thread-list-merge.js";
import { QuestionInteractions } from "./question-interactions.js";
import {
  delegationQuestions,
  NATIVE_ASYNC_QUESTION_WINDOW,
  type NativeAsyncQuestions,
} from "./native-async-questions.js";
import { officialCodexModelSelection, officialCodexModelRef } from "./official-codex-model-ref.js";
import { resolveOfficialDelegationModel } from "./official-delegation-model.js";
import {
  spawnOfficialAppServerConnection,
  type OfficialAppServerConnection,
} from "./official-app-server-connection.js";
import {
  SingleNativeCodexAccount,
  type CodexAccountControl,
} from "./account/codex-account-control.js";
import { CodexResetCreditsError, consumeCodexResetCredit } from "./account/codex-reset-credits.js";

import {
  createOwnedConnectionBackend,
  OfficialRuntimeClient,
  OfficialRuntimeScope,
  wasOfficialStatusProbeHistorySkipped,
} from "./codex-runtime/official-runtime-scope.js";
import {
  inspectOfficialCodexTarget,
  readOfficialCodexPermissionModes,
} from "./codex-runtime/official-model-inspection.js";
import { OfficialAdmissionError } from "./codex-runtime/official-work-gate.js";
import { OfficialStartupError, officialStartupReason } from "./official-process-lifecycle.js";
import type { HostUpdateCoordinator } from "./update-coordinator.js";
import type { HostReleaseAnnouncement } from "./release-announcement.js";
import {
  handleProductTelemetryClientRequest,
  isProductTelemetryMethod,
  type HostProductTelemetry,
} from "./product-telemetry.js";
import type { HostConsoleOpener } from "./console-opener.js";
import type { HostDesktopShellOpener } from "./desktop-shell-opener.js";
import type { HostWebOpener } from "./web-opener.js";

const CONSOLE_REQUEST_TIMEOUT_MS = 120_000;
const SECTION_RECONCILE_RETRY_MS = 100;
const SECTION_RECONCILE_MAX_RETRY_MS = 30_000;
type SectionMutation = keyof typeof CLIENT_THREAD_SECTION_MUTATIONS;

function isOfficialRuntimeUnavailableError(error: unknown): boolean {
  return (
    (error instanceof OfficialAdmissionError && error.code === "unavailable") ||
    error instanceof OfficialStartupError ||
    (error instanceof Error && error.message === "Official Codex is unavailable")
  );
}

function parseOptionalSectionAppearance(
  value: unknown,
): { ok: true; value: StoredThreadSection["appearance"] | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (!isRecord(value)) return { ok: false };
  const icon = value.icon ?? null;
  const color = value.color ?? null;
  if ((icon !== null && typeof icon !== "string") || (color !== null && typeof color !== "string"))
    return { ok: false };
  return { ok: true, value: { icon, color } };
}

type LocalThreadCatalog = {
  records: StoredThreadSummaryV1[];
  placements: StoredSectionPlacementV1[];
  officialImportTimes: OfficialImportTimes;
  sharedOwners?: ReadonlyMap<string, string>;
};

import { isArtifactsMethod } from "./artifacts/index.js";
import { ClientChannelEvents } from "./client-channel-events.js";
import {
  ClientChannelHost,
  createControlRequestAbort,
  prepareClientNativeThreadStart,
  toConsoleHostReply,
} from "./client-channel-host.js";
import {
  ExternalTurnProjection,
  activePreviewFields,
  externalThreadActive,
  hasOpenDetachedCommands,
  hasOpenDetachedItems,
  projectedTurn,
  waitForTurnResponse,
  type ExternalThreadActiveFlag,
  type ExternalThreadStatus,
  type ProjectedTurn,
} from "./external-turn-projection.js";
import { HostExtensionManager } from "./host-extension-manager.js";
import { ExtensionActivity, type ExtensionActivityMetadata } from "./extension-activity.js";
import { handleHostExtensionRequest } from "./host-extension-requests.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { readNativeWorkspaceSnapshot } from "./native-workspace-snapshot.js";
import {
  createExternalClientCommand,
  createExternalCommandProjection,
} from "./external-client-command.js";
import { DesktopControlRequests } from "./desktop-control-requests.js";
import { DesktopThreadRouting } from "./desktop-thread-routing.js";
import type { HarnessAvailabilityCache } from "./availability-cache.js";
import { errorMessage, rpcEnvelope, rpcError, type HostRequestOrigin } from "./desktop-rpc.js";
import { formatHostDiagnostic } from "./host-diagnostic.js";
import { ThreadListTiming } from "./thread-list-timing.js";
import {
  allocateProjectlessWorkspace,
  projectlessWorkspaceAllocationError,
} from "./projectless-workspace.js";
import {
  CODEX_DANGER_FULL_ACCESS_PROFILE,
  CODEX_READ_ONLY_PROFILE,
  CODEX_WORKSPACE_PROFILE,
  isAutomaticCodexReviewer,
  nativePermissionSettingsForMode,
  needsNativePermissionRequirements,
  resolveNativePermissionUpdateSettings,
} from "./codex-runtime/native-permission-presets.js";
import {
  nativeThreadConfiguration,
  updateNativeThreadSettings,
  nativeDraftSkillCommands,
  nativeThreadCommands,
} from "./codex-runtime/native-thread-controls.js";
import {
  clientProjectlessWorkspaceSchema,
  TURN_NOTIFICATION_METHOD,
  type ClientSnapshotOptions,
  type ClientThreadSnapshot,
  type ClientChannelResponse,
} from "@codexhost/shared-contracts";

export type ConsoleHostReply =
  { result: JsonValue } | { error: { code: number; message: string; data?: JsonValue } };

const SUBAGENT_TERMINAL_REFRESH_DELAYS_MS = [0, 50, 100, 150] as const;
const THREAD_USAGE_UPDATED_METHOD = "codexhost/thread/usage/updated";
// Native Codex account quota is still pulled through its official API; keep
// that reading briefly cached so concurrent Composer inspections coalesce.

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
import {
  classifyCreateRequestRoute,
  RequestRouteObservationTracker,
  type CreateRequestRouteObservation,
  type RequestRouteObservation,
} from "./route-observation.js";

export { classifyCreateRequestRoute };
import {
  aggregateThreadList,
  officialThreadListPageFromResponse,
  OfficialThreadListError,
  OfficialThreadListRemainderCache,
} from "./thread-list-aggregator.js";
import { OfficialStateDbProbe } from "./thread-list-state-db.js";
import {
  bumpSectionMutationEpoch,
  listSectionThreads,
  mergeSectionOrder,
  moveThreadSection,
  sameProjectedSections,
  officialSectionDefinition,
  SectionDefinitions,
  SHARED_SECTIONS_CHANGED_METHOD,
  SHARED_SECTIONS_RECONCILE_METHOD,
  officialThreadSections,
  listAllOfficialRows,
} from "./external-thread-sections.js";
import { externalPinIds, PINNED_THREAD_SECTION_ID, ThreadPins } from "./external-thread-pins.js";
import { ThreadTree } from "./thread-tree.js";
import { ThreadTreeWatch } from "./thread-tree-watch.js";
import {
  externalThreadListEntries,
  filterExternalThreadListRecords,
  type ExternalThreadListRuntimeState,
} from "./external-thread-list.js";
import { ModelPriceCatalog } from "./model-prices.js";
import { UsageMeasurementsStore } from "./usage-measurements-store.js";
import { ObservedSessionUsage } from "./observed-session-usage.js";
import type { AnnualReportService } from "./annual-report.js";
import type { UsageStatistics, UsageStatisticsSource } from "./usage-statistics.js";
import {
  CodexTurnProjector,
  decodeCreateRoute,
  historicalPlanUpdate,
  decodeExternalTransportSelection,
  encodeExternalTransportSelection,
  decodeThreadListRequest,
  encodeJsonFrame,
  mapExternalThreadHarnessError,
  projectCodexRateLimitSnapshotToCredits,
  projectCodexRateLimitsToCredits,
  observeCodexRateLimitResetCredits,
  observeCodexRateLimitSnapshot,
  observeCodexRateLimits,
  observeDeletedProject,
  parseJsonFrame,
  projectCodexThreadUsage,
  readLfFrames,
  jsonRpcRequestSchema,
  threadForkResult,
  threadRevertResult,
  threadRollbackResult,
  transportModelIdForHarness,
  type CodexApprovalProjection,
  type CodexQuestionProjection,
  type DecodedThreadForkRequest,
  type DecodedThreadListRequest,
  type DecodedThreadMetadataUpdateRequest,
  type DecodedThreadSectionMoveRequest,
  type DecodedThreadRevertRequest,
  type DecodedThreadRollbackRequest,
  type ExternalThreadRpcError,
  type CodexApprovalRequestProjection,
  type CodexQuestionRequestProjection,
  type ExternalHarnessId,
  type JsonObject,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonValue,
} from "@codexhost/protocol-core";

export interface AppServerHostOptions {
  hostExtensions?: HostExtensionManager | undefined;
  /** Private external-session owner: never forwards requests to native Codex. */
  externalOnly?: boolean;
  /** Shared service's live Desktop connection count, not native client subscriptions. */
  desktopConnected?(): boolean;
  projectSync?: desktopProjectSync.DesktopProjectSync | undefined;
  /** GUI connection to the single external-session owner. */
  sharedThreads?: SharedThreadBridge;
  /**
   * In-process shared External Thread owner backed by the same Mapping Store.
   * Lets Desktop thread lists, catalog reads, and section lists read the shared
   * store with live owner runtime state without paginating back over JSONL streams.
   */
  sharedExternalStoreOwner?: {
    isClosed(): boolean;
    runPinnedList(read: () => Promise<void>): Promise<void>;
    listRuntimeState(threadId: string): ExternalThreadListRuntimeState | null;
    projectSectionPlacements(placements: StoredSectionPlacementV1[]): StoredSectionPlacementV1[];
    findInMemoryExternalThread?(
      threadId: string,
    ): Pick<StoredThreadRecordV1, "harnessId" | "roleSnapshot"> | undefined;
  };
  /** In-process SSH fronts send external Delegations to the same owner as GUI requests. */
  sharedDelegation?: DelegationControlRegistration;
  /**
   * Live activity of delegated child Threads shared by sibling Host connections that serve
   * the same runtime store. A connection without the child's runtime still projects its
   * running and pending-interaction state into list rows.
   */
  delegatedThreadActivity?: DelegatedThreadActivity;
  stockCodexPath: string;
  arguments: string[];
  environment?: NodeJS.ProcessEnv;
  desktopInput?: Readable;
  desktopOutput?: Writable;
  diagnosticOutput?: Writable;
  externalAdapters?: ReadonlyMap<ExternalHarnessId, HarnessAdapter>;
  pluginRoots?: readonly string[];
  sharedPluginRoots?: readonly string[];
  pluginContext?: HarnessPluginContext;
  /** Optional override for the per-plugin load budget; defaults to the loader's 10s. */
  pluginLoadTimeoutMs?: number;
  harnessEnablementWritable?: boolean;
  /** Read the independent Host's veto before admitting work on retained SSH Sessions. */
  sharedHarnessEnablement?: HarnessEnablementStore;
  mappingStore?: ExternalThreadStore;
  /** Remote Control connections write to the primary Host's room files in the same process. */
  remoteControlGroupRooms?: { locks: Map<string, Promise<unknown>>; primary: boolean };
  /** Shared schedule engine owned by the primary Remote Control Host in the same process. */
  sharedSchedules?: ScheduleEngine;
  sharedUiCards?: uiCardsBridge.UiCardsService;
  sharedArtifacts?: uiCardsBridge.ArtifactsService;
  /** Defaults to true. A listener that shares one store across sessions owns closing it. */
  closeMappingStoreOnExit?: boolean;
  /** Optional override for the loopback remote group-member bridge (defaults to auto-discovery). */
  remoteGroupMemberBridge?: RemoteGroupMemberBridge | undefined;
  spawnOfficial?: typeof spawn;
  /** Grace period for each official app-server stop step. Tests shorten it. */
  officialCloseTimeoutMs?: number;
  /** Stop/restart deadline for external steering. Tests shorten it. */
  externalSteerTimeoutMs?: number;
  createOfficialConnection?: () =>
    OfficialAppServerConnection | Promise<OfficialAppServerConnection>;
  accountControl?: CodexAccountControl;
  /** Shared official Codex rate-limit cache across Hosts sharing one PreparedLocalCodex. */
  officialRateLimits?: AccountRateLimits;
  /** Native Codex multi-account authentication capability (local non-SSH only). */
  codexAuth?: HarnessAuthCapability;
  /** Subscribe to Codex auth changes emitted by sibling Hosts sharing one PreparedLocalCodex. */
  subscribeCodexAuthChanged?: (listener: (event: CodexAuthChangedEvent) => void) => () => void;
  /** Broadcast Codex auth changes to sibling Hosts sharing one PreparedLocalCodex. */
  broadcastCodexAuthChanged?: (event: CodexAuthChangedEvent) => void;
  /** Shared by all Desktop/Remote Control sessions belonging to one Host. */
  officialRuntimeScope?: OfficialRuntimeScope;
  /** SSH can negotiate its transport while the listener starts and recovers the shared Scope. */
  listenerOwnsOfficialStartup?: boolean;
  /** Shared official Codex startup/re-detection controller from prepareLocalCodex. */
  codexRuntimeControl?: OfficialCodexRuntimeControl;
  /** Shared Codex engine status/install controller across Host sessions. */
  codexEngine?: CodexEngineController;
  onCreateRequestRoute?: (observation: CreateRequestRouteObservation) => void;
  onRequestRoute?: (observation: RequestRouteObservation) => void;
  updateCoordinator?: HostUpdateCoordinator;
  queuePersistence?: ExternalThreadQueuePersistence;
  enableUpdateRecovery?: boolean;
  releaseAnnouncement?: HostReleaseAnnouncement;
  productTelemetry?: HostProductTelemetry;
  runtimeMaintenance?: RuntimeMaintenance;
  /** Present only on the local Host started by the Launcher. */
  consoleOpener?: HostConsoleOpener;
  webOpener?: HostWebOpener;
  desktopShellOpener?: HostDesktopShellOpener;
  watchRebindRegistry?: Pick<DelegationControlRegistry, "beginWatchRebind"> &
    Partial<
      Pick<
        DelegationControlRegistry,
        "mail" | "isScheduleOriginatedTurn" | "noteThreadTurnCompleted" | "setUpdateRecoveryProbe"
      >
    >;
  onDelegationApi?: (api: DelegationControlRegistration) => (() => void) | undefined;
  /** Shared by all Hosts of one runtime; defaults to the bundled snapshot only. */
  modelPrices?: ModelPriceCatalog;
  /** Machine-wide usage statistics; one per runtime, read from the loaded Harness plugins. */
  usageStatistics?: UsageStatistics;
  annualReport?: AnnualReportService;
  /** Persistent SWR cache for `purpose: "availability"` Harness inspections. */
  availabilityCache?: HarnessAvailabilityCache;
  /** Shared Harness Account snapshot cache; every Host of one runtime may share it. */
  accountInspections?: HarnessAccountInspectionCache;
  /** Optional fetch implementation for the reset-credit HTTP fallback (tests). */
  codexResetCreditsFetch?: typeof fetch;
}

interface TurnProjectionGate {
  promise: Promise<void>;
  resolve(): void;
}

/** One Harness command Desktop asked an External Thread to run. */
interface ExternalCommandRequest {
  select: (descriptor: HarnessCommandDescriptor) => boolean;
  arguments?: JsonObject;
  turnId?: HostTurnId;
  missing: { code: number; message: string };
  result: (turnId: HostTurnId) => JsonValue;
}

type HostApprovalRequestId = number;
type HostQuestionRequestId = number;

interface PendingDesktopApproval {
  thread: ExternalThread;
  interaction: HostApprovalInteraction;
  projection: CodexApprovalRequestProjection;
}

interface PendingDesktopQuestion {
  shared: boolean;
  responding: boolean;
  thread: ExternalThread;
  interaction: HostQuestionInteraction;
  projection: CodexQuestionRequestProjection;
  timeout: NodeJS.Timeout | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type QueuedStart = ReturnType<ExternalThreadQueue["guardStart"]>;

function isUnacceptedSessionBusyError(error: unknown): boolean {
  return (
    (error instanceof ExternalSteerError || error instanceof ExternalCommandError) &&
    error.notStarted &&
    error.harnessErrorCode === "sessionBusy"
  );
}

function officialSendResult(threadId: string, turnId: string): ThreadSendResult {
  return {
    threadId,
    turnId,
    harnessId: "codex",
    status: "running",
    next: {
      read: `codexhost thread read ${threadId}`,
      wait: `codexhost thread wait ${threadId} --timeout-ms 30000`,
    },
  };
}

const OFFICIAL_RETRYABLE_QUOTA_ERROR_INFO = new Set([
  "usageLimitExceeded",
  "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "rateLimitExceeded",
]);

function officialRetryReason(
  thread: Record<string, unknown> | null,
  input: ThreadSendInput,
): "quota" | "overload" | undefined {
  if (
    input[AUTOMATIC_THREAD_DELIVERY] ||
    !thread ||
    !isRecord(thread.status) ||
    thread.status.type !== "systemError"
  ) {
    return;
  }
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const latestTurn = turns.at(-1);
  if (!isRecord(latestTurn) || !isRecord(latestTurn.error)) return;
  const codexErrorInfo = latestTurn.error.codexErrorInfo;
  if (typeof codexErrorInfo !== "string") return;
  if (OFFICIAL_RETRYABLE_QUOTA_ERROR_INFO.has(codexErrorInfo)) return "quota";
  if (
    codexErrorInfo === "serverOverloaded" &&
    latestTurn.status === "failed" &&
    thread.id === input.threadId &&
    !input.steer
  ) {
    return "overload";
  }
}

function officialTurnRunning(turn: unknown): boolean {
  return isRecord(turn) && (turn.status === "inProgress" || turn.status === "running");
}

function officialThreadBusy(
  thread: Record<string, unknown> | null,
  knownActiveTurnId?: string,
): boolean {
  if (knownActiveTurnId) return true;
  const turns = thread && Array.isArray(thread.turns) ? thread.turns : [];
  // A recent-turn lookup is more current than the lightweight thread status.
  // Prefer it when present so a stale `status.type: active` cannot keep a
  // completed thread busy after the lightweight read merged recent turns.
  if (turns.length > 0) return officialTurnRunning(turns.at(-1));
  return thread !== null && isRecord(thread?.status) && thread.status.type === "active";
}

function officialThreadReadError(error: Record<string, unknown>): DelegationControlError {
  const message = typeof error.message === "string" ? error.message : "";
  return isOfficialThreadMissing(message)
    ? new DelegationControlError("THREAD_NOT_FOUND", message || "Official Thread was not found")
    : new DelegationControlError(
        "INTERNAL_ERROR",
        message ? `Official Thread read failed: ${message}` : "Official Thread read failed",
      );
}

function codexAccountRpcError(error: unknown): { code: number; message: string } {
  if (error instanceof CodexResetCreditsError) {
    return { code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : "";
  return message === "Unknown Codex Account"
    ? { code: -32086, message }
    : { code: -32086, message: "Codex Account operation failed" };
}

export function officialEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set([
    DELEGATION_CLI_PATH_ENV,
    DELEGATION_RUNTIME_ENDPOINT_ENV,
    DELEGATION_RUNTIME_TOKEN_ENV,
  ]);
  const internal = new Set([
    "CODEX_CLI_PATH",
    "CODEXHOST_HOST_NODE_PATH",
    "CODEXHOST_DATA_DIR",
    // Strip retired CODEXHOST_DEFAULT_AGENT from legacy managed SSH login profiles;
    // removable once managed SSH profiles are regenerated without it.
    "CODEXHOST_DEFAULT_AGENT",
    "CODEXHOST_HOST_RUNTIME_PATH",
    "CODEXHOST_PI_COMMAND",
    "CODEXHOST_CLAUDE_COMMAND",
    "CODEXHOST_OPENCODE_COMMAND",
    "CODEXHOST_STOCK_CODEX_PATH",
    "CODEXHOST_LAUNCHER_PID",
    "CODEXHOST_LAUNCHER_EXECUTABLE",
    "CODEXHOST_LAUNCHER_EXEC_DISCLAIMED",
    "CODEXHOST_RUNTIME_DESCRIPTOR_PATH",
    "CODEXHOST_UPDATE_SERVICE",
    "CODEXHOST_CONTROL_PORT",
    "CODEXHOST_CONTROL_NONCE",
    "CODEXHOST_NPM_NODE_PATH",
    "CODEXHOST_NPM_CLI_PATH",
    "CODEXHOST_NPM_LAUNCHER_PATH",
    "CODEXHOST_NPM_PACKAGE_ROOT",
  ]);
  // Windows launcher fallbacks are for Host's Node requests. Codex reads the
  // system proxy itself; passing these ports to its offline sandbox triggers UAC.
  return Object.fromEntries(
    Object.entries(source).filter(
      ([key]) => (!internal.has(key) || allowed.has(key)) && !isSystemProxyVariable(source, key),
    ),
  );
}

/**
 * A native thread/list timestamp (Unix seconds) as the ISO field a delegation list row carries.
 * Seconds outside the range a Date can hold leave the field out instead of failing the list.
 */
function listTimestamp(
  field: "createdAt" | "updatedAt" | "recencyAt",
  seconds: unknown,
): { createdAt?: string; updatedAt?: string; recencyAt?: string } {
  if (!Number.isSafeInteger(seconds)) return {};
  const date = new Date((seconds as number) * 1_000);
  return Number.isFinite(date.getTime()) ? { [field]: date.toISOString() } : {};
}

/** The native thread/list timestamps (Unix seconds) a delegation list row was projected from. */
function nativeSeconds(entry: Record<string, unknown>): {
  createdAt?: number;
  updatedAt?: number;
  recencyAt?: number;
} {
  return Object.fromEntries(
    (["createdAt", "updatedAt", "recencyAt"] as const).flatMap((field) =>
      Number.isSafeInteger(entry[field]) ? [[field, entry[field] as number]] : [],
    ),
  );
}

function unixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

const HOST_APPROVAL_REQUEST_ID_MIN = -2_000_000;
const HOST_APPROVAL_REQUEST_ID_MAX = -1_000_001;
const HOST_QUESTION_REQUEST_ID_MIN = -1_000_000;
const HOST_QUESTION_REQUEST_ID_MAX = -1;

function isHostApprovalRequestId(value: unknown): value is HostApprovalRequestId {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= HOST_APPROVAL_REQUEST_ID_MIN &&
    value <= HOST_APPROVAL_REQUEST_ID_MAX
  );
}

function isHostQuestionRequestId(value: unknown): value is HostQuestionRequestId {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= HOST_QUESTION_REQUEST_ID_MIN &&
    value <= HOST_QUESTION_REQUEST_ID_MAX
  );
}

function requestObject(request: JsonRpcRequest): JsonObject {
  if (!isRecord(request.params)) throw new Error(`${request.method} params must be an object`);
  return request.params as JsonObject;
}

function requestInput(params: JsonObject): JsonObject[] {
  if (!Array.isArray(params.input) || params.input.some((item) => !isRecord(item)))
    throw new Error("turn/start input must be an array of input objects");
  return params.input as JsonObject[];
}

function requestPresentationInput(params: JsonObject): JsonObject[] | undefined {
  if (params.presentationInput === undefined) return undefined;
  if (
    !Array.isArray(params.presentationInput) ||
    params.presentationInput.some((item) => !isRecord(item))
  )
    throw new Error("presentationInput must be an array of input objects");
  return params.presentationInput as JsonObject[];
}

function requestText(params: JsonObject): string {
  return externalTurnInputText(params.input);
}

function sandboxResult(params: JsonObject): JsonObject {
  const sandbox = params.sandbox;
  if (sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  if (sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  return {
    type: "workspaceWrite",
    networkAccess: false,
    writableRoots: [],
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

const EXTERNAL_THREAD_REF_SHARED_LOOKUP_TIMEOUT_MS = 300;
const GROUP_SUMMARY_LOOKUP_TIMEOUT_MS = 200;

async function withOptionalTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function turnProjectionGate(): TurnProjectionGate {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const EMPTY_DIRECT_FRAME = Buffer.alloc(0);

class OrderedWriter {
  /** Backpressured writes share one close listener instead of one per pending frame. */
  readonly #closeWaiters = new Set<(error: Error) => void>();
  #closeListenerAttached = false;
  readonly #directOutput: ((message: JsonObject) => boolean) | null;
  readonly #onStreamClose = (): void => {
    this.#closeListenerAttached = false;
    const error =
      this.stream.errored ?? new Error("Protocol stream closed before pending write completed");
    for (const reject of this.#closeWaiters) reject(error);
    this.#closeWaiters.clear();
  };

  constructor(
    private readonly stream: Writable,
    /** Returns true for a message it consumed instead of the stream. */
    private readonly intercept: (value: JsonValue) => boolean = () => false,
  ) {
    this.#directOutput = getDirectDesktopOutput(stream);
  }

  async frame(frame: Buffer<ArrayBufferLike>): Promise<void> {
    await this.write(Buffer.concat([frame, Buffer.from("\n")]));
  }

  async json(value: JsonValue): Promise<void> {
    if (this.intercept(value)) return;
    if (this.#directOutput && isRecord(value) && this.#directOutput(value)) {
      return;
    }
    // Writable owns ordering and backpressure, including unawaited shared notifications.
    await this.write(encodeJsonFrame(value));
  }

  private write(frame: Buffer<ArrayBufferLike>): Promise<void> {
    if (this.stream.destroyed || this.stream.writableEnded) {
      return Promise.reject(
        this.stream.errored ?? new Error("Protocol stream closed before pending write completed"),
      );
    }
    return new Promise((resolve, reject) => {
      // Accepted writes must not hold Host state updates until a next-tick callback.
      // A backpressured write waits only for its own completion, not a global drain.
      const closed = (error: Error) => {
        this.#closeWaiters.delete(closed);
        reject(error);
      };
      const accepted = this.stream.write(frame, (error) => {
        if (
          this.#closeWaiters.delete(closed) &&
          this.#closeWaiters.size === 0 &&
          this.#closeListenerAttached
        ) {
          this.stream.off("close", this.#onStreamClose);
          this.#closeListenerAttached = false;
        }
        if (error) reject(error);
        else resolve();
      });
      if (accepted) {
        resolve();
      } else {
        this.#closeWaiters.add(closed);
        if (!this.#closeListenerAttached) {
          this.#closeListenerAttached = true;
          this.stream.once("close", this.#onStreamClose);
        }
      }
    });
  }
}

const COLD_HISTORY_LOOKUP_TIMEOUT_MS = 400;

const COLD_HISTORY_CAPABILITIES = {
  fork: false,
  forkAcrossCwd: false,
  rollbackLastTurn: false,
} as const;

const OFFICIAL_BLOCKING_SERVER_REQUEST_PATTERN =
  /requestApproval|requestUserInput|elicitation\/request|review\/request/u;

function officialServerRequestThreadId(params: unknown): string | undefined {
  if (!isRecord(params)) return undefined;
  if (typeof params.threadId === "string" && params.threadId.length > 0) return params.threadId;
  if (
    isRecord(params.thread) &&
    typeof params.thread.id === "string" &&
    params.thread.id.length > 0
  ) {
    return params.thread.id;
  }
  if (
    isRecord(params.turn) &&
    typeof params.turn.threadId === "string" &&
    params.turn.threadId.length > 0
  ) {
    return params.turn.threadId;
  }
  if (
    isRecord(params.item) &&
    typeof params.item.threadId === "string" &&
    params.item.threadId.length > 0
  ) {
    return params.item.threadId;
  }
  return undefined;
}

const OFFICIAL_THREAD_LIST_INVALIDATING_METHODS = new Set([
  "thread/started",
  "thread/archived",
  "thread/unarchived",
  "thread/deleted",
  "thread/closed",
  "thread/status/changed",
  "thread/name/updated",
  "thread/metadata/updated",
  "turn/started",
  "turn/completed",
]);

export class AppServerHost {
  #extensionActivity: ExtensionActivity | undefined;
  readonly #options: Required<
    Pick<AppServerHostOptions, "desktopInput" | "desktopOutput" | "diagnosticOutput">
  > &
    AppServerHostOptions;
  readonly #nativeSettingsNotifications = new Set<(value: JsonValue) => void>();
  #officialRuntime: OfficialRuntimeClient;
  #officialRuntimeScope: OfficialRuntimeScope;
  #ownsOfficialRuntimeScope: boolean;
  #codexEngine: CodexEngineController;
  #accountControl: CodexAccountControl;
  #nativeAccountObserver: NativeAccountObserver | undefined;
  #externalAdapters: Map<ExternalHarnessId, HarnessAdapter>;
  #pluginDescriptors: HarnessPluginDescriptor[] = [];
  #usageOnlyAdapters: HarnessUsageStatisticsAdapter[] = [];
  #plugins: HarnessPluginRegistry | undefined;
  readonly #enablement: HarnessEnablement;
  readonly #launchSettings: HarnessLaunchSettingsStore;
  readonly #displaySettings: HarnessDisplaySettingsStore;
  readonly #preferences: HarnessPreferencesStore;
  #appliedPreferenceRevision = -1;
  readonly #accountInspections: HarnessAccountInspectionCache;
  readonly #probeCache = new HarnessProbeCache();
  #unsubscribeAvailability: (() => void) | undefined;
  #unsubscribeAccountInspections: (() => void) | undefined;
  #unsubscribeCodexAuthChanged: (() => void) | undefined;
  #unsubscribeProjectSync: (() => void) | undefined;
  readonly #coldHistoryLookups = new Map<
    ExternalHarnessId,
    Promise<HarnessSessionCapabilities["history"] | undefined>
  >();
  #externalRuntime!: ExternalThreadRuntime;
  readonly #executionHosts = new WeakMap<ExternalThread, string>();
  /**
   * Summary parts the last read published for each Reasoning Item of a Thread.
   * The cached Turn keeps native history and a live overlay is not written back
   * to it, so later reads continue from here to stay append-only.
   */
  readonly #publishedReasoningSummaries = new WeakMap<ExternalThread, PublishedSummaryStore>();
  readonly #externalPrewarms = new ExternalThreadPrewarms();
  readonly #externalSteering: ExternalTurnSteering<ExternalThread>;
  readonly #liveCommandCache = new LiveCommandCatalogCache();
  readonly #skills: SkillLibrary | undefined;
  readonly #modelPrices: ModelPriceCatalog;
  readonly #observedSessionUsage: ObservedSessionUsage;
  #repository: ExternalThreadRepository;
  readonly #roles: RoleStore;
  readonly #roleCatalog: RoleCatalogService;
  #unwatchRoles: (() => void) | undefined;
  readonly #groups: GroupRoomHost;
  readonly #schedules: ScheduleEngine;
  readonly #ownsSchedules: boolean;
  readonly #closeSchedules: () => void;
  readonly #uiCardsHost: uiCardsBridge.HostUiCardsBinding;
  readonly #artifactsHost: uiCardsBridge.HostArtifactsBinding;
  readonly #remoteGroupMembers: RemoteGroupMemberCoordinator;
  readonly #unsubscribeGroupTurns: () => void;
  #unsubscribeRoleLookup?: () => void;
  #pendingDesktopApprovals = new Map<HostApprovalRequestId, PendingDesktopApproval>();
  // Shared question cards retain the upstream Host-value reply protocol.
  #pendingDesktopQuestions = new Map<HostQuestionRequestId, PendingDesktopQuestion>();
  /** Desktop Question requests shared with delegation; async state belongs to the native channel. */
  readonly #questions = new QuestionInteractions({
    run: (threadId, operation) =>
      this.#externalRuntime.idleRelease.runOperation(threadId, operation),
    resolved: (threadId, requestId) =>
      this.#writer.json({ method: "serverRequest/resolved", params: { threadId, requestId } }),
    diagnose: (error) => this.#diagnose(error),
  });
  readonly #asyncQuestions: NativeAsyncQuestions;
  #nextApprovalRequestId = HOST_APPROVAL_REQUEST_ID_MAX;
  #nextQuestionRequestId = HOST_QUESTION_REQUEST_ID_MAX;
  #delegationCoordinator: HarnessDelegationCoordinator;
  #sessionImportRequests: SessionImportRequests | undefined;
  readonly #delegationApi: DelegationControlRegistration;
  #unregisterDelegationApi: (() => void) | undefined;
  #unsubscribeOfficialState: (() => void) | undefined;
  #activeOfficialTurns = new Map<string, string>();
  readonly #officialTurnUserMessages = new OfficialTurnUserMessageTracker();
  #threadIdleListeners = new Set<(threadId: string) => void>();
  /** Active reply guards by request ID; each records whether its request was answered. */
  readonly #replyGuards = new Map<unknown, Set<{ answered: boolean }>>();
  #pendingOfficialTurnStarts = new Map<
    unknown,
    {
      threadId: string;
      completedTurnIds: Set<string>;
      roleCompaction?: { threadId: string; token: number };
    }
  >();
  #activeWorkDrainWaiters = new Set<() => void>();
  readonly #updateShutdown = new HostUpdateShutdownState({
    adapters: {
      externalThreads: () => this.#externalRuntime.values(),
      subagentThreadStatuses: () => this.#subagentThreadStatuses,
      runningSubagentsByParent: () => this.#runningSubagentsByParent,
      readThreadSummary: (id) => this.#repository.findSummarySync(id),
      delegationParents: () => this.#repository.delegationParentMap(),
      officialActiveTurns: this.#activeOfficialTurns,
      officialOwnerActiveThreadIds: () => this.#officialRuntimeScope.owner.activeThreadIds,
      officialOwnerPendingTurnStartThreadIds: () =>
        this.#officialRuntimeScope.owner.pendingTurnStartThreadIds,
      officialOwnerActiveTurnId: (id) => this.#officialRuntimeScope.owner.activeTurnId(id),
      pendingOfficialTurnStartThreadIds: () =>
        [...this.#pendingOfficialTurnStarts.values()].map((pending) => pending.threadId),
      isDelegatedChild: (id) => this.#delegatedActivityOwned.has(id),
      isWaitingForInteraction: (id) =>
        this.#isLocalThreadBlocked(id) ||
        this.#officialRuntimeScope.owner.hasPendingServerRequest(id),
      startedAtMsMap: new Map<string, number>(),
    },
    listDelegations: () => this.#repository.listDelegations(),
    pendingIntent: () => this.#options.updateCoordinator?.pendingUpdateIntent?.() ?? null,
    defaultDataDirectory: () => codexhostDataDirectory(this.#options.environment ?? process.env),
  });
  #pendingOfficialDelegationThreads = new Set<string>();
  /** Desktop `thread/delete` requests forwarded to the official runtime, by request ID. */
  #pendingOfficialDeletes = new Map<string | number, string>();
  #pendingOfficialTerminalStatuses = new Map<string, DelegationStartResult["status"]>();
  readonly #officialRateLimits: AccountRateLimits;
  #routeObservationTracker = new RequestRouteObservationTracker();
  #officialServerRequests = new Map<JsonRpcId, JsonRpcId>();
  #officialBlockingRequests = new Map<JsonRpcId, string>();
  #officialPendingInteractionKinds = new Map<
    JsonRpcId,
    { threadId: string; kind: DelegatedThreadPendingKind }
  >();
  #delegationChildMembership = new Map<string, Promise<boolean>>();
  #delegatedActivityOwned = new Set<string>();
  #delegatedActivityClosed = false;
  #delegatedActivitySeq = new Map<string, number>();
  #unsubscribeDelegatedThreadActivity: () => void = () => {};
  #nextOfficialServerRequestId = 0;
  #writer: OrderedWriter;
  readonly clientEvents = new ClientChannelEvents();
  readonly #client: ClientChannelHost;
  readonly #nativeIdleRelease: NativeThreadIdleRelease | undefined;
  readonly #desktopControl: DesktopControlRequests;
  readonly hostExtensions: HostExtensionManager | undefined;
  readonly #threadRouting: DesktopThreadRouting;
  readonly #threadPins: ThreadPins;
  readonly #threadTree: ThreadTree;
  readonly #treeWatch: ThreadTreeWatch;
  readonly #officialThreadListRemainderCache = new OfficialThreadListRemainderCache();
  readonly #officialStateDbProbe: OfficialStateDbProbe;
  #sectionOperations: Promise<unknown> = Promise.resolve();
  #sectionReconcileTimer: NodeJS.Timeout | undefined;
  #sectionReconcileDelay = SECTION_RECONCILE_RETRY_MS;
  readonly #sectionDefinitions = new SectionDefinitions(PINNED_THREAD_SECTION_ID);
  #lastOfficialSectionsUnavailableReason: string | undefined;
  /** A native move may have committed before its external anchors reached disk. */
  readonly #pendingSectionMoves = new Map<
    string,
    {
      sectionId: string | null;
      sourceSectionId: string | null | undefined;
      beforeThreadId: string | null;
      nativeConfirmed: boolean;
      recover(loadPlacements: () => Promise<readonly StoredSectionPlacementV1[]>): Promise<boolean>;
    }
  >();
  readonly #turnProjection: ExternalTurnProjection;
  /** Console requests share Desktop handling; their replies return to the console. */
  readonly #consoleRequestPrefix = `codexhost-console:${randomUUID()}:`;
  readonly #clientRequestPrefix = `${this.#consoleRequestPrefix}client:`;
  readonly #consoleReplies = new Map<string, (message: JsonValue) => void>();
  #nextConsoleRequest = 0;
  #subagentThreadStatuses = new Map<string, "active" | "idle">();
  #runningSubagentsByParent = new Map<string, Set<string>>();
  #pendingExternalCommandRequests = new Set<string>();
  /** External Threads with a pending or successful `thread/started` write. */
  readonly #announcedExternalThreadIds = new Set<string>();
  readonly #announcedOfficialThreadIds = new Set<string>();
  /** Official Role Threads started in memory whose first Turn has not written a rollout yet. */
  readonly #unmaterializedOfficialRoleThreads = new Map<
    string,
    { generation: number; result: JsonObject }
  >();
  readonly #roleCompactions = new RoleCompactionTracker();
  readonly #activeConfigurationSelects = new Map<string, number>();
  readonly #externalQueue: ExternalThreadQueue;
  #updateRecovery: ReturnType<typeof createHostUpdateRecoveryRunner> | undefined;
  readonly #queuedTurnStarts = new Map<
    string,
    {
      itemId: string;
      result: Promise<{ turnId: HostTurnId; turn: JsonObject; gate: TurnProjectionGate }>;
    }
  >();
  readonly #outputLoopStates = new WeakMap<
    ExternalThread,
    { processing: Promise<void> | null; delivered: number; ended: boolean }
  >();
  #manualCompactionTurns = new WeakMap<ExternalThread, HostTurnId>();
  #closeRequested = false;
  readonly #pluginLoadAbort = new AbortController();
  readonly #pluginImportGate: ImportGate = createImportGate();
  #pluginLoading: Promise<void> | undefined;
  #usagePluginsReady: Promise<void> | undefined;
  #sharedUsageGeneration: number | undefined;
  readonly #desktopRequests = new DesktopRequestQueue();
  #memberHarnessInspector: CachedMemberHarnessInspector | undefined;
  #drainActiveWorkOnInputEnd = false;
  #desktopInputEnded = false;
  readonly #directDesktopInput: AsyncIterable<JsonObject> | null;

  constructor(options: AppServerHostOptions) {
    this.#options = {
      desktopInput: process.stdin,
      desktopOutput: process.stdout,
      diagnosticOutput: process.stderr,
      ...options,
    };
    this.#directDesktopInput = claimDirectDesktopInput(this.#options.desktopInput);
    this.#externalQueue = createHostExternalThreadQueue({
      isPrimaryQueueOwner:
        options.sharedThreads?.options.delegateCreates !== true &&
        options.remoteControlGroupRooms?.primary !== false,
      ...(options.environment
        ? { dataDirectory: codexhostDataDirectory(options.environment) }
        : {}),
      ...(options.queuePersistence ? { persistence: options.queuePersistence } : {}),
      diagnose: (error) => this.#diagnose(error),
    });
    this.#accountInspections = options.accountInspections ?? new HarnessAccountInspectionCache();
    this.#externalSteering = new ExternalTurnSteering(options.externalSteerTimeoutMs, {
      sharedHarnessDisabled: (thread) => this.#sharedHarnessDisabled(thread.harnessId),
      hasActiveAdapter: (thread) => this.#externalAdapters.has(thread.harnessId),
      isManualCompactionTurn: (t, id) => this.#manualCompactionTurns.get(t) === id,
    });
    this.#modelPrices = options.modelPrices ?? new ModelPriceCatalog();
    this.#observedSessionUsage = new ObservedSessionUsage(
      () =>
        [...this.#externalAdapters.values(), ...this.#usageOnlyAdapters].flatMap((adapter) =>
          adapter.sessionUsage ? [adapter.sessionUsage] : [],
        ),
      this.#modelPrices,
      (error) => this.#diagnose(error),
      new UsageMeasurementsStore(
        path.resolve(
          (options.environment ?? process.env).CODEXHOST_DATA_DIR ??
            path.join((options.environment ?? process.env).HOME ?? os.homedir(), ".codexhost"),
        ),
        (error) => this.#diagnose(error),
      ),
    );
    const environment = this.#options.environment ?? process.env;
    const home = environment.HOME ?? os.homedir();
    const permanentHome = path.resolve(environment.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
    this.#ownsOfficialRuntimeScope = options.officialRuntimeScope === undefined;
    this.#officialRuntimeScope =
      options.officialRuntimeScope ??
      new OfficialRuntimeScope({
        diagnosticOutput: this.#options.diagnosticOutput,
        permanentHome,
        createBackend: () => {
          if (!options.createOfficialConnection && !this.#options.stockCodexPath) {
            throw new OfficialStartupError("no compatible Codex executable found");
          }
          return createOwnedConnectionBackend(() =>
            options.createOfficialConnection
              ? options.createOfficialConnection()
              : spawnOfficialAppServerConnection({
                  stockCodexPath: this.#options.stockCodexPath,
                  arguments: this.#options.arguments,
                  environment: {
                    ...officialEnvironment(environment),
                    CODEX_HOME: permanentHome,
                  },
                  ...(this.#options.spawnOfficial
                    ? { spawnOfficial: this.#options.spawnOfficial }
                    : {}),
                  ...(this.#options.officialCloseTimeoutMs === undefined
                    ? {}
                    : { closeTimeoutMs: this.#options.officialCloseTimeoutMs }),
                }),
          );
        },
      });
    this.#asyncQuestions = this.#officialRuntimeScope.asyncQuestions;
    this.#officialStateDbProbe = new OfficialStateDbProbe(
      this.#officialRuntimeScope.permanentHome,
      () => this.#options.environment ?? process.env,
    );
    this.#codexEngine =
      options.codexEngine ??
      new CodexEngineController({
        officialRuntimeScope: this.#officialRuntimeScope,
        environment: () => this.#options.environment ?? process.env,
        stockCodexPath: () => this.#options.stockCodexPath,
        ...(options.codexRuntimeControl ? { runtimeControl: options.codexRuntimeControl } : {}),
      });
    this.#client = new ClientChannelHost({
      events: this.clientEvents,
      titleAdapters: () => this.#externalAdapters,
      diagnoseNativeTitle: (event) =>
        this.#diagnose(`Native thread title: ${JSON.stringify(event)}`),
      interactions: {
        approvals: this.#pendingDesktopApprovals,
        questions: () =>
          new Map([...this.#pendingDesktopQuestions, ...this.#questions.clientQuestions()]),
        isApprovalRequestId: isHostApprovalRequestId,
        isQuestionRequestId: isHostQuestionRequestId,
        respondApproval: (response) => this.#handleDesktopApprovalResponse(response),
        respondQuestion: async (response) =>
          (await this.#questions.handleDesktopResponse(response, true)) ||
          this.#handleDesktopQuestionResponse(response, true),
      },
      environment: () => this.#options.environment ?? process.env,
      waitForPlugins: () => this.#waitForPlugins(),
      listRecords: () => this.#repository.listSummaries(),
      listSectionPlacements: async () =>
        this.#sectionDefinitions.project(await this.#repository.listSectionPlacements()),
      listProjectlessThreadIds: async () => {
        const rooms = await this.#repository.listGroupRooms();
        const ids: string[] = [];
        for (const room of rooms) {
          for (const member of room.members) {
            if (member.projectless === true) ids.push(member.threadId);
          }
        }
        return ids;
      },
      locateExternalThread: (threadId) => this.#locateExternalThread(threadId),
      loadedThread: (threadId) => this.#externalRuntime?.get(threadId),
      readColdExternalThread: (threadId) =>
        this.#externalRuntime.idleRelease.runOperation(
          threadId,
          () => this.#readColdExternalThread(threadId),
          { touch: false },
        ),
      refreshExternalThread: (thread) =>
        this.#refreshExternalThread(thread, { preserveUpdatedAt: true }),
      markExternalHistoryRead: (threadId, turns, options) =>
        this.#externalRuntime.markSteeredHistoryRead(threadId, turns, options),
      clientHistoryTurns: (thread) => this.#externalHistoryTurns(thread, true),
      queueSnapshot: (threadId) => this.#externalQueue.snapshot(threadId),
      readThreadHandoff: (threadId) => this.#repository.getThreadHandoff(threadId),
      readThreadRoleSnapshot: (threadId) => this.#repository.getOfficialRoleSnapshot(threadId),
      onNativeTurnStart: () => this.#options.productTelemetry?.recordHarness("codex"),
      onNativeDirectInput: (threadId) => this.#groups.clearStickyReply(threadId),
      onNativeThreadDeleted: (threadId) => this.#forgetDeletedThread(threadId),
      onNativeThreadArchived: (threadId) => this.#uiCardsHost.expireArchived(threadId),
      projectSync: options.projectSync,
      ...(this.#options.externalOnly
        ? {
            native: {
              events: this.clientEvents,
              asyncQuestions: this.#asyncQuestions,
              refreshBeforeRequest: () => this.#officialRuntimeScope.refreshBeforeRequest(),
              hasActiveOrPendingTurn: (threadId: string) =>
                this.#hasActiveOrPendingOfficialTurn(threadId),
              request: (method: string, params: JsonObject, beforeSend?: () => void) =>
                this.#requestClientNative(method, params, undefined, beforeSend),
              requestWithId: (
                method: string,
                params: JsonObject,
                onRequestId: (id: string | number) => void,
              ) => this.#requestClientNative(method, params, onRequestId),
              respond: (
                requestId: string | number,
                result: JsonValue,
                error?: { code: number; message: string },
              ) => this.#respondClientNative(requestId, result, error),
              desktopConnected: () => this.#options.desktopConnected?.() ?? false,
              readThreadHandoff: (threadId: string) => this.#repository.getThreadHandoff(threadId),
              readThreadRoleSnapshot: (threadId: string) =>
                this.#repository.getOfficialRoleSnapshot(threadId),
              recoverZeroTurnHandoffArchive: (
                threadId: string,
                error: { code: number; message: string },
              ) => this.#recoverZeroTurnOfficialHandoffArchive(threadId, error, "client"),
              runThreadOperation: <T>(
                threadId: string,
                operation: () => Promise<T>,
                options?: { touch?: boolean },
              ) =>
                this.#nativeIdleRelease
                  ? this.#nativeIdleRelease.runOperation(threadId, operation, options)
                  : operation(),
              onQuestionAnswered: (event) => {
                this.#recordLocalGroupQuestionAnswer(event);
              },
            },
          }
        : {}),
      submit: (method, params, timeoutMs, signal) =>
        this.#handleControlRequest(method, params, timeoutMs, "client", signal),
    });
    this.#writer = new OrderedWriter(this.#options.desktopOutput, (value) => {
      this.#noteDesktopReply(value);
      this.#client.observeDesktopMessage(value);
      this.#treeWatch?.observe(value);
      return this.#takeConsoleReply(value);
    });
    this.#skills =
      options.sharedThreads?.options.delegateCreates === true
        ? undefined
        : new SkillLibrary({
            home,
            environment,
          });
    this.#skills?.subscribe((cwd) => {
      this.clientEvents.skillsChanged(cwd);
      void this.#writer
        .json({ method: SKILLS_CHANGED_METHOD, params: cwd ? { cwd } : {} })
        .catch((error) => this.#diagnose(error));
    });
    this.#displaySettings = new HarnessDisplaySettingsStore(options.environment ?? process.env);
    this.#preferences = new HarnessPreferencesStore(
      path.resolve(
        environment.CODEXHOST_DATA_DIR ?? path.join(environment.HOME ?? os.homedir(), ".codexhost"),
      ),
    );
    this.#launchSettings = new HarnessLaunchSettingsStore(
      this.#options.pluginContext?.environment ?? environment,
    );
    this.#officialRateLimits = options.officialRateLimits ?? new AccountRateLimits();
    this.#accountControl =
      options.accountControl ??
      new SingleNativeCodexAccount(() => ({
        version: 2,
        currentAccountId: "00000000-0000-4000-8000-000000000001",
        phase: this.#officialRuntimeScope.gate.phase,
        revision: this.#officialRuntimeScope.gate.revision,
        accounts: [
          {
            accountId: "00000000-0000-4000-8000-000000000001",
            label: "Native Codex Account",
          },
        ],
      }));
    this.#officialRuntime = new OfficialRuntimeClient({
      scope: this.#officialRuntimeScope,
      refreshBeforeRequests: !options.externalOnly,
      onBackendStopped: () => {
        this.#extensionActivity?.resetNative();
        this.#pendingOfficialTurnStarts.clear();
        this.#pendingOfficialDeletes.clear();
        for (const threadId of this.#activeOfficialTurns.keys())
          this.#clearDelegatedActivity(threadId);
        for (const entry of this.#officialPendingInteractionKinds.values())
          this.#clearDelegatedActivity(entry.threadId);
        for (const threadId of this.#asyncQuestions.pendingThreadIds(this.#asyncQuestionPrefix()))
          this.#clearDelegatedActivity(threadId);
        for (const threadId of this.#client.pendingNativeInteractionThreadIds())
          this.#clearDelegatedActivity(threadId);
        for (const threadId of [...this.#delegatedActivityOwned]) {
          if (!this.#externalRuntime.get(threadId)) this.#clearDelegatedActivity(threadId);
        }
        this.#activeOfficialTurns.clear();
        this.#officialTurnUserMessages.clear();
        this.#announcedOfficialThreadIds.clear();
        this.#threadPins?.invalidate();
        this.#treeWatch?.resetOfficial();
        this.#client.resetNativeSession();
        this.#nativeIdleRelease?.reset();
        for (const listener of this.#nativeSettingsNotifications) listener(null);
        this.#signalActiveWorkChanged();
        // A retired process can neither answer nor resolve its server requests.
        this.#officialPendingInteractionKinds.clear();
        this.#officialServerRequests.clear();
        this.#officialBlockingRequests.clear();
        this.#groups?.releaseFlights(
          (threadId) => !threadId.includes("\0") && !this.#externalRuntime.get(threadId),
        );
        void this.#questions.closeWhere((request) => request.harnessId === "codex");
      },
      output: async (output) =>
        this.#handleOfficialOutput({
          ...output,
          accountId: (await this.#currentCodexAccountId()) ?? "signed-out",
        }),
    });
    this.#nativeAccountObserver = this.#accountControl.refresh
      ? new NativeAccountObserver({
          control: this.#accountControl,
          scope: this.#officialRuntimeScope,
          notify: (method, params) => this.#writer.json({ method, params }),
          diagnose: () =>
            this.#diagnose("Codex Account identity or notification could not be updated"),
        })
      : undefined;
    const { gate, owner } = this.#officialRuntimeScope;
    let readyGeneration = gate.phase === "ready" ? owner.generation : undefined;
    let wasReady = gate.phase === "ready";
    this.#unsubscribeOfficialState = gate.subscribe(() => {
      // Native Codex turning ready ends the Thread tree's read cooldown.
      const ready = gate.phase === "ready";
      if (ready && !wasReady) {
        this.#threadPins?.invalidate();
        this.#treeWatch?.officialReady();
        this.#officialThreadListRemainderCache.invalidate();
      }
      wasReady = ready;
      if (this.#options.externalOnly) {
        // Only the shared channel owner publishes catalog invalidations for the scope.
        if (gate.phase !== "ready") return;
        const replaced = readyGeneration !== undefined && readyGeneration !== owner.generation;
        readyGeneration = owner.generation;
        if (replaced) {
          this.#memberHarnessInspector?.invalidate("codex");
          this.clientEvents.harnessInspectionChanged("codex");
        }
        if (replaced) this.#scheduleSectionReconciliation();
        return;
      }
      const snapshot = this.#accountControl.snapshot();
      void this.#writer
        .json({ method: "codexhost/account/changed", params: jsonValueSchema.parse(snapshot) })
        .catch(() => undefined);
    });
    const mappingStore =
      options.mappingStore ??
      createProductionExternalThreadStore(this.#options.environment ?? process.env, {
        diagnose: (message) => this.#diagnose(message),
      });
    this.#repository = new ExternalThreadRepository(
      mappingStore,
      (error) => this.#diagnose(error),
      (record) => {
        if (!record.subagent) return;
        this.#client.noteExternalThread(record.hostThreadId);
        this.#client.clientEvents.relatedThreadsChanged(
          record.subagent.parentHostThreadId,
          "subagent",
          record.hostThreadId,
        );
      },
    );
    this.#threadPins = new ThreadPins(
      this.#repository,
      (method, params) => this.#requestOfficial(method, params),
      (threadId) => this.clientEvents.changed(threadId, "codexhost/thread/tree/changed"),
      { onPinsChanged: () => this.#treeWatch?.changed() },
    );
    this.#threadTree = new ThreadTree(this.#repository, () =>
      this.#runSectionOperation(async () => {
        try {
          return await this.#threadPins.list();
        } catch (error) {
          if (!(error instanceof OfficialAdmissionError) || error.code !== "unavailable")
            throw error;
          // An absent native runtime must not hide External Threads or their durable pins.
          const [records, placements] = await Promise.all([
            this.#repository.listSummaries(),
            this.#repository.listSectionPlacements(),
          ]);
          return externalPinIds(records, placements);
        }
      }),
    );
    this.#treeWatch = new ThreadTreeWatch({
      codexHome: this.#officialRuntimeScope.permanentHome,
      tree: this.#threadTree,
      repository: this.#repository,
      events: this.clientEvents,
      shared: options.sharedThreads,
      externalOnly: options.externalOnly,
      localStatus: (id) => {
        const thread = this.#externalRuntime.get(id);
        return thread
          ? thread.running || thread.activeTurnId !== null
            ? "running"
            : "idle"
          : undefined;
      },
      waiting: (id) =>
        [...this.#pendingDesktopApprovals.values()].some(({ thread }) => thread.id === id) ||
        [...this.#pendingDesktopQuestions.values()].some(({ thread }) => thread.id === id) ||
        this.#pendingDelegationQuestions(id).length > 0,
      readOfficial: (threadId) =>
        this.#requestOfficial("thread/read", { threadId, includeTurns: false }),
      send: (message) => this.#writer.json(message),
      diagnose: (error) => this.#diagnose(error),
    });
    this.#externalAdapters = new Map(options.externalAdapters);
    for (const [harnessId, adapter] of this.#externalAdapters) {
      if (adapter.harnessId !== harnessId) {
        throw new Error(`External Adapter '${harnessId}' has mismatched Harness ID`);
      }
    }
    const codexhostHome = codexhostDataDirectory(options.environment ?? process.env);
    owner.roleReplay ??= new OfficialRoleReplay(codexhostHome, (error) => this.#diagnose(error));
    this.#roleCatalog = new RoleCatalogService({
      codexhostHome,
      diagnose: (message) => this.#diagnose(message),
    });
    this.#roles = new RoleStore({
      codexhostHome,
      diagnose: (message) => this.#diagnose(message),
      installedHarness: async () => {
        await this.#waitForPlugins();
        const preferred = (await this.#preferences.get("external").catch(() => null))?.values
          .newThread?.lastHarness;
        if (preferred === "codex") return "codex";
        const ready = async (adapter: HarnessAdapter) => {
          try {
            return (await adapter.inspect({ purpose: "availability" })).status === "ready";
          } catch {
            return false;
          }
        };
        const first = preferred ? this.#externalAdapters.get(preferred) : undefined;
        if (
          preferred &&
          first &&
          (await ready(first)) &&
          this.#externalAdapters.get(preferred) === first
        )
          return preferred;

        // Keep parallel discovery and registration order. A lower-priority adapter
        // must not hold the Role seed lock after a usable one has been found.
        const candidates = [...this.#externalAdapters.entries()]
          .filter(([, adapter]) => adapter !== first)
          .map(([id, adapter]) => ({ id, adapter, available: ready(adapter) }));
        for (const { id, adapter, available } of candidates) {
          if ((await available) && this.#externalAdapters.get(id) === adapter) return id;
        }
        return undefined;
      },
    });
    this.#externalRuntime = new ExternalThreadRuntime({
      cachedCatalog: async (id) => {
        const cached = await this.#options.availabilityCache?.get(id);
        return cached?.inspection.status === "ready" ? cached.inspection.catalog : undefined;
      },
      adapters: this.#externalAdapters,
      environment: this.#options.environment ?? process.env,
      repository: this.#repository,
      consumeOutputs: (thread) => this.#consumeHarnessOutputs(thread),
      onWorkspace: (cwd) => this.#skills?.prepare(cwd),
      onHistoryHydrated: (threadId) =>
        this.clientEvents.changed(threadId, "thread/history/hydrated"),
      resolveProjectRoots: (projectId) => this.#readProjectRootPaths(projectId),
      diagnose: (error) => this.#diagnose(error),
      subagentRunning: (threadId) => this.#subagentThreadStatuses.get(threadId) === "active",
      hasRunningDescendants: (threadId) => this.#hasRunningSubagents(threadId),
      lookupModelPrices: () => this.#modelPrices.lookup(),
      idleRelease: {
        queue: this.#desktopRequests,
        onClosed: (thread) => this.#resolveThreadInteractions(thread),
        removeDraft: async (thread) => {
          await this.#repository.removeThread(thread.id);
          // Keep a blueprint: the client still holds this draft ID and may submit it later.
          this.#externalPrewarms.suspend(thread);
          this.#externalRuntime.remove(thread.id);
          this.#routeObservationTracker.forgetThread(thread.id);
        },
        canRelease: (thread) =>
          !this.#hasRunningSubagents(thread.id) &&
          !hasOpenDetachedCommands(thread) &&
          !thread.session.hasBackgroundWork?.() &&
          !this.#externalQueue.has(thread.id) &&
          !this.#externalSteering.hasPending(thread.id) &&
          !this.#pendingExternalCommandRequests.has(thread.id) &&
          ![...this.#pendingDesktopApprovals.values()].some(
            (pending) => pending.thread === thread,
          ) &&
          this.#questions.read(thread.id).length === 0 &&
          ![...this.#pendingDesktopQuestions.values()].some((pending) => pending.thread === thread),
      },
    });
    this.#nativeIdleRelease = this.#options.externalOnly
      ? new NativeThreadIdleRelease({
          queue: this.#desktopRequests,
          isRunning: (threadId) => this.#hasActiveOrPendingOfficialTurn(threadId),
          canRelease: (threadId) =>
            !this.#officialRuntimeScope.owner.hasPendingServerRequest(threadId) &&
            this.#client.nativeChannel().interactions(threadId).length === 0 &&
            this.#pendingDelegationQuestions(threadId).length === 0,
          mustStaySubscribed: (threadId, ephemeral) =>
            this.#nativeThreadNeedsSubscription(threadId, ephemeral),
          unsubscribe: async (threadId) => {
            const response = await this.#officialRuntime.unsubscribeIdleThread(threadId);
            if (isRecord(response.error)) {
              throw new Error(
                typeof response.error.message === "string"
                  ? response.error.message
                  : "Official Thread unsubscribe failed",
              );
            }
          },
          onUnsubscribed: (threadId) => {
            this.#client.observeNativeThreadUnsubscribed(threadId);
          },
          diagnose: (error) => this.#diagnose(error),
        })
      : undefined;
    this.#delegationCoordinator = new HarnessDelegationCoordinator({
      adapters: this.#externalAdapters,
      environment: this.#options.environment ?? process.env,
      externalRuntime: this.#externalRuntime,
      repository: this.#repository,
      registerExternalThread: (input) => this.#registerExternalThread(input),
      startExternalTurn: (thread, text, turnId, sourceHostId, automaticDelivery) =>
        this.#startDelegatedExternalTurn(
          thread,
          text,
          turnId,
          sourceHostId,
          undefined,
          automaticDelivery,
        ),
      steerExternalTurn: (thread, text, sourceHostId, automaticDelivery) =>
        this.#steerDelegatedExternalTurn(thread, text, sourceHostId, automaticDelivery),
      notifyThreadStarted: (thread) => this.#notifyExternalThreadStarted(thread),
      notifyThreadRenamed: async (threadId, title) => {
        this.clientEvents.changed(threadId, "thread/name/updated");
        await this.#writer
          .json({
            method: "thread/name/updated",
            params: { threadId, threadName: title },
          })
          .catch((error: unknown) => this.#diagnose(error));
      },
      notifyTreeChanged: (threadId) =>
        this.clientEvents.changed(threadId, "codexhost/thread/tree/changed"),
      notifyThreadRemoved: (threadId) => {
        this.#clearDelegatedActivity(threadId);
        this.#delegationChildMembership.delete(threadId);
      },
      roles: this.#roles,
      readDelegationDefault: async (harnessId) =>
        (await this.#preferences.get("external")).values.delegation?.byHarness[harnessId],
      inspectOfficial: (input) => this.#inspectOfficialDelegationTarget(input),
      readOfficial: (input) => this.#readOfficialDelegationThread(input),
      exportOfficial: async (input) =>
        exportDelegationThread(
          input,
          await this.#readFullOfficialDelegationThread(input.threadId),
          this.#options.environment ?? process.env,
        ),
      sendOfficial: (input) => this.#sendOfficialDelegationThread(input),
      cancelOfficial: (input) => this.#cancelOfficialDelegationThread(input),
      renameOfficial: (input) => this.#renameOfficialDelegationThread(input),
      startOfficial: (input, resolveConfiguration, readParent, role) =>
        this.#startOfficialDelegation(input, resolveConfiguration, readParent, role),
      listOfficial: (input) => this.#listDelegationThreads(input),
      officialThreadMetadata: (threadId) => this.#readThreadMetadata(threadId),
      resolveDelegatedProject: (input) =>
        resolveDelegatedProjectId({
          environment: this.#options.environment ?? process.env,
          listNativeProjects: () => this.#listDelegationNativeProjects(),
          ...input,
        }),
      sharedParentMetadata: async (threadId) => {
        const bridge = options.sharedThreads;
        if (!bridge?.options.delegateCreates) return null;
        const harnessId = (await bridge.ownership([threadId])).get(threadId);
        if (!harnessId) return null;
        const parent = await this.#readThreadMetadata(threadId, bridge);
        if (!parent)
          throw new DelegationControlError(
            "DELEGATION_FAILED",
            "Unable to read the shared parent Thread before delegation",
          );
        return { ...parent, harnessId };
      },
      activeOfficialParents: () => [...this.#activeOfficialTurns.keys()],
      activeOfficialThreads: () => this.#activeOfficialThreadIds(),
      externalThreadBusy: (thread) => this.#externalThreadBusy(thread),
      externalQueueWaiting: (thread) => this.#externalQueue.has(thread.id),
      externalThreadActive: (thread) => this.#externalThreadActive(thread),
      pendingQuestions: (threadId) => this.#pendingDelegationQuestions(threadId),
    });
    options.sharedThreads?.setLocalOwnershipProbe((threadId) => this.#hasLocalThread(threadId));
    const sharedStoreOwner = options.sharedExternalStoreOwner;
    if (sharedStoreOwner && options.sharedThreads) {
      options.sharedThreads.setDirectOwnershipLookup(async (threadIds, includeRoleSnapshots) => {
        if (sharedStoreOwner.isClosed()) return null;
        const entries = new Map<string, ThreadOwnership>();
        for (const threadId of threadIds) {
          const parsedThreadId = hostThreadIdSchema.safeParse(threadId);
          if (!parsedThreadId.success) continue;
          const record =
            (await this.#repository.findSummary(threadId)) ??
            sharedStoreOwner.findInMemoryExternalThread?.(threadId);
          if (record) {
            entries.set(threadId, {
              threadId: parsedThreadId.data,
              owner: "external",
              harnessId: record.harnessId,
              ...(includeRoleSnapshots && record.roleSnapshot
                ? { roleSnapshot: record.roleSnapshot }
                : {}),
            });
          } else if (includeRoleSnapshots) {
            const roleSnapshot = await this.#repository.getOfficialRoleSnapshot(threadId);
            if (roleSnapshot) {
              entries.set(threadId, {
                threadId: parsedThreadId.data,
                owner: "codex",
                roleSnapshot,
              });
            }
          }
        }
        return entries;
      });
    }
    const maintenanceOperation = <T>(run: () => Promise<T>): Promise<T> =>
      options.runtimeMaintenance ? options.runtimeMaintenance.operation(run) : run();
    const groupProxy = options.sharedThreads?.options.delegateCreates
      ? options.sharedThreads
      : undefined;
    const hostEnv = this.#options.environment ?? process.env;
    this.#remoteGroupMembers = new RemoteGroupMemberCoordinator({
      bridge:
        this.#options.remoteGroupMemberBridge ??
        createRemoteGroupMemberBridge(hostEnv, {
          diagnose: (error) => this.#diagnose(error),
        }),
      callbacks: {
        onTurnCompleted: (threadKey, turnId, finalResult, details) => {
          this.#groups.turnCompleted(threadKey, turnId, () => finalResult, details);
        },
        onThreadIdle: (threadKey) => {
          this.#groups.threadIdle(threadKey);
        },
        onThreadCompacted: (threadKey) => {
          this.#groups.threadCompacted(threadKey);
        },
        onThreadDeleted: (threadKey) => {
          this.#groups.forgetThread(threadKey);
        },
        diagnose: (error) => this.#diagnose(error),
      },
    });
    const groupsChanged = (roomId?: string) => {
      this.clientEvents.groupsChanged(roomId);
      void this.#writer
        .json({
          method: GROUPS_CHANGED_EVENT,
          params: roomId !== undefined ? { roomId } : {},
        })
        .catch((error) => this.#diagnose(error));
    };
    const roomLocks = options.remoteControlGroupRooms?.locks ?? new Map<string, Promise<unknown>>();
    this.#groups = new GroupRoomHost({
      store: this.#repository,
      dataDir: codexhostHome,
      roomLocks,
      environment: hostEnv,
      allocateDefaultCwd: (prompt) => allocateProjectlessWorkspace(hostEnv, prompt),
      getRole: (slug) => this.#roles.get(slug),
      getThread: (id, options) => this.#getGroupThread(id, options),
      verifyThreadSession: (id) => this.#verifyGroupThreadSession(id),
      readThreadSummaries: async (threads) => {
        const external = new Map<string, StoredThreadSummaryV1>();
        if (mappingStore.getThreadSummary) {
          for (const id of threads.keys()) {
            const record = mappingStore.getThreadSummary(id, { readonly: true });
            if (record) external.set(id, record);
          }
        } else if (threads.size) {
          // Stores without an in-memory index get one bounded lookup, not one disk read per seat.
          const records = await withOptionalTimeout(
            this.#repository.listSummaries(),
            GROUP_SUMMARY_LOOKUP_TIMEOUT_MS,
          );
          if (!records) return undefined;
          for (const record of records) {
            if (threads.has(record.hostThreadId)) external.set(record.hostThreadId, record);
          }
        }
        return this.#treeWatch.readNodes(threads, external, groupsChanged);
      },
      createThread: (input) => maintenanceOperation(() => this.#createGroupThread(input)),
      discardUnstartedThread: (id) =>
        maintenanceOperation(() => discardUnstartedExternalDraft(this.#groupArchiveContext(), id)),
      knownHarnesses: () => ["codex", ...this.#externalAdapters.keys()],
      archiveThread: (id, harnessId) =>
        maintenanceOperation(() =>
          archiveGroupMemberThread(this.#groupArchiveContext(), id, harnessId),
        ),
      ...createRemoteGroupMemberHooks(this.#remoteGroupMembers, maintenanceOperation),
      startTurn: (id, context, claimWake, imagePaths, firstWake) =>
        maintenanceOperation(() =>
          this.#startGroupTurn(id, context, claimWake, imagePaths, firstWake),
        ),
      steerTurn: (...args) => maintenanceOperation(() => this.#steerGroupTurn(...args)),
      interruptTurn: async (member, turnId) => {
        if (member.hostId) return this.#remoteGroupMembers.interruptTurn(member, turnId);
        const { threadId } = member;
        const params = { threadId, turnId };
        const reply =
          !options.externalOnly && (await this.#locateExternalThread(threadId)).kind === "official"
            ? await this.#requestClientNative("turn/interrupt", params)
            : await this.handleClientRequest("turn/interrupt", params);
        if ("error" in reply) throw new Error(reply.error.message);
      },
      activeTurn: (id) =>
        id.includes("\0")
          ? this.#remoteGroupMembers.activeTurn(id)
          : (this.#externalRuntime.get(id)?.activeTurnId ?? this.#liveActiveOfficialTurnId(id)),
      isBlocked: (id) =>
        id.includes("\0") ? this.#remoteGroupMembers.isBlocked(id) : this.#isLocalThreadBlocked(id),
      memberConfig: this.#groupMemberConfigAccess(),
      memberUsage: this.#groupMemberUsageAccess(),
      memberInteractions: this.#groupMemberInteractionsAccess(),
      changed: groupsChanged,
      onSidebarVisibilityChanged: () => this.#officialThreadListRemainderCache.invalidate(),
      onTurnNotification: (event) => {
        if (event.threadId.includes("\0")) return;
        this.clientEvents.groupTurnNotification(event);
      },
      diagnose: (error) => this.#diagnose(error),
    });
    const aux = uiCardsBridge.createHostAuxiliaryEngines({
      sharedSchedules: options.sharedSchedules,
      sharedUiCards: options.sharedUiCards,
      sharedArtifacts: options.sharedArtifacts,
      environment: options.environment,
      repository: this.#repository,
      store: mappingStore,
      delegationCoordinator: this.#delegationCoordinator,
      groups: this.#groups,
      roomLocks,
      groupsChanged,
      waitForPlugins: () => this.#waitForPlugins(),
      ...(options.watchRebindRegistry?.mail
        ? { mailDirectThread: (mailInput) => options.watchRebindRegistry!.mail!(mailInput) }
        : {}),
      isThreadWaiting: (id) => this.#isLocalThreadBlocked(id),
      resolveActiveTurnId: (id) =>
        this.#externalRuntime.get(id)?.activeTurnId ??
        this.#externalRuntime.get(id)?.admittingTurnId ??
        this.#liveActiveOfficialTurnId(id),
      resolveThreadCwd: async (id) => {
        const externalCwd = this.#externalRuntime.get(id)?.record.cwd;
        if (externalCwd) return externalCwd;
        const stored = await this.#repository.findSummary(id).catch(() => undefined);
        if (stored?.cwd) return stored.cwd;
        if (!options.externalOnly) {
          const official = await this.#readThreadMetadata(id).catch(() => null);
          if (official?.cwd) return official.cwd;
        }
        return undefined;
      },
      clientEvents: this.clientEvents,
      writeNotification: (message) => this.#writer.json(message),
      diagnose: (error) => this.#diagnose(error),
    });
    this.#schedules = aux.schedules.engine;
    this.#ownsSchedules = aux.schedules.owns;
    this.#closeSchedules = aux.schedules.close;
    this.#uiCardsHost = aux.uiCards;
    this.#artifactsHost = aux.artifacts;
    let suppressDelegationNotification: DelegationTurnNotificationFilter | undefined;
    this.clientEvents.setTurnNotificationClassifier((threadId, turnId, status) => {
      const group = this.#groups.classifyTurnNotification(threadId, turnId);
      if (group.kind !== "none") return group;
      if (
        (status === "completed" || status === "failed") &&
        suppressDelegationNotification?.(threadId, turnId, status)
      )
        return { kind: "delegation-suppressed" };
      return group;
    });
    this.#unsubscribeGroupTurns = groupProxy
      ? () => undefined
      : (() => {
          const unsubscribeNotifications = owner.onNotification((method, params) => {
            this.#officialTurnUserMessages.observeNotification(method, params, this.#groups);
          });
          const unsubscribeTurnCompleted = owner.onTurnCompleted((id, turn) => {
            if (typeof turn.id === "string" && turn.id.length > 0) {
              this.#options.watchRebindRegistry?.noteThreadTurnCompleted?.(id, turn.id);
              this.#groups.turnCompleted(
                id,
                turn.id,
                (groupSteers) =>
                  readOfficialGroupFinalResult(
                    (method, params) => this.#requestOfficial(method, params),
                    id,
                    turn,
                    undefined,
                    groupSteers,
                  ),
                extractGroupTurnCompletion(turn),
              );
              this.#officialTurnUserMessages.clearTurn(id, turn.id);
            }
          });
          // Same-owner fallback: observe Desktop-forwarded official requests directly at the
          // OfficialRuntimeOwner send boundary so direct inputs and interrupts stay isolated
          // even if a SharedThreadBridge notification times out, fails, or hits an older peer.
          const unsubscribeClientRequests = owner.onClientRequestSent((method, params) => {
            if (typeof params.threadId !== "string" || params.threadId.length === 0) return;
            if (isOfficialDirectInputMethod(method)) {
              const turnId =
                method === "turn/steer" && typeof params.expectedTurnId === "string"
                  ? params.expectedTurnId
                  : undefined;
              this.#groups.clearStickyReply(
                params.threadId,
                method === "turn/steer"
                  ? { steerActiveTurn: true, ...(turnId !== undefined ? { turnId } : {}) }
                  : undefined,
              );
            } else if (method === "turn/interrupt") {
              this.#groups.markTurnInterrupted(
                params.threadId,
                typeof params.turnId === "string" ? params.turnId : undefined,
              );
            }
          });
          return () => {
            unsubscribeNotifications();
            unsubscribeTurnCompleted();
            unsubscribeClientRequests();
          };
        })();
    this.#delegationApi = sharedDelegationRegistration(
      {
        listHarnesses: () =>
          this.#waitForPlugins().then(() => this.#delegationCoordinator.listHarnesses()),
        inspect: async (input) => {
          await this.#waitForPlugins();
          try {
            return await this.#delegationCoordinator.inspect(input);
          } finally {
            if (
              input.refresh === true &&
              (input.harnessId === "codex" || this.#externalAdapters.has(input.harnessId))
            ) {
              this.clientEvents.harnessInspectionChanged(input.harnessId);
            }
          }
        },
        recycleHarness: (input) =>
          this.recycleSessions(sessionsRecycleParamsSchema.parse(input ?? {})),
        listHarnessAccounts: (input) => this.listHarnessAccounts(input),
        start: (input) =>
          maintenanceOperation(async () => {
            const roleSlug = roleSlugSchema.safeParse(input.roleSlug);
            const harnessId =
              input.harnessId ??
              (options.sharedDelegation && roleSlug.success
                ? (await this.#roles.get(roleSlug.data))?.harnessId
                : undefined);
            if (
              options.sharedDelegation &&
              harnessId !== "codex" &&
              (harnessId || input.roleSlug === undefined)
            ) {
              const active = [...this.#activeOfficialTurns.keys()];
              const parentThreadId =
                input.parentThreadId ?? (active.length === 1 ? active[0] : undefined);
              return options.sharedDelegation.start({
                ...input,
                ...(parentThreadId ? { parentThreadId } : {}),
              });
            }
            return this.#waitForPlugins().then(() => this.#delegationCoordinator.start(input));
          }),
        send: (input) =>
          maintenanceOperation(() =>
            this.#waitForPlugins().then(() => this.#delegationCoordinator.send(input)),
          ),
        cancel: (input) =>
          this.#waitForPlugins().then(() => this.#delegationCoordinator.cancel(input)),
        rename: (input) =>
          this.#waitForPlugins().then(() => this.#delegationCoordinator.rename(input)),
        read: (input) => this.#waitForPlugins().then(() => this.#delegationCoordinator.read(input)),
        exportThread: (input: ThreadExportInput) =>
          this.#waitForPlugins().then(() => this.#delegationCoordinator.exportThread(input)),
        ...(!groupProxy
          ? uiCardsBridge.createHostDelegationSubsystemApis({
              groups: this.#groups,
              waitForPlugins: () => this.#waitForPlugins(),
              schedules: this.#schedules,
              uiCards: this.#uiCardsHost.service,
              artifacts: this.#artifactsHost.service,
              repository: this.#repository,
              delegationCoordinator: this.#delegationCoordinator,
              activeNativeThreadIds: () =>
                [...this.#activeOfficialTurns.keys()].filter((id) =>
                  this.#hasLiveActiveOfficialTurn(id),
                ),
              isScheduleOriginatedTurn: (threadId) => this.isScheduleOriginatedTurn(threadId),
              diagnose: (error) => this.#diagnose(error),
            })
          : {}),
        wait: (input) => this.#waitForPlugins().then(() => this.#delegationCoordinator.wait(input)),
        answer: (input) => this.#waitForPlugins().then(() => this.#answerDelegationQuestion(input)),
        list: (input) => this.#waitForPlugins().then(() => this.#delegationCoordinator.list(input)),
        normalizeStartSelection: async (input) => {
          await this.#waitForPlugins();
          return this.#delegationCoordinator.normalizeStartSelection(input);
        },
        roleHarness: async (slug) => (await this.#roles.get(slug))?.harnessId,
        canHandleStart: (input) => this.#canHandleDelegationStart(input),
        ownsThread: (threadId) => this.#ownsDelegationThread(threadId),
        ...delegationMetadataLookupHooks(this.#repository),
        activeNativeThreadIds: () => [
          ...new Set([
            ...this.#activeOfficialTurns.keys(),
            ...this.#pendingOfficialDelegationThreads,
          ]),
        ],
        resolveSidebarBrowserThreadMetadata: createHostSidebarBrowserMetadataResolver(
          this.#repository,
          (id) => this.#harnessDisplayLabel(id),
          (id) =>
            this.#delegationApi.executionHostId?.(id) ??
            this.#delegationApi.nativeExecutionHostId?.(id),
        ),
        executionHostId: (threadId) => {
          const thread = this.#externalRuntime.get(threadId);
          return thread ? this.#executionHosts.get(thread) : undefined;
        },
        nativeExecutionHostId: (threadId) =>
          this.#officialRuntimeScope.owner.executionHostId(threadId),
        onThreadIdle: (listener) => {
          this.#threadIdleListeners.add(listener);
          return () => {
            this.#threadIdleListeners.delete(listener);
          };
        },
        setTurnNotificationFilter: (filter) => {
          suppressDelegationNotification = filter;
        },
        notifyTurn: (threadId, turnId, status) =>
          this.clientEvents.changed(threadId, TURN_NOTIFICATION_METHOD, turnId, status),
      },
      options.externalOnly ? options.sharedThreads : undefined,
    );
    const unregisterDelegationApi = options.onDelegationApi?.(this.#delegationApi);
    const stopSharedActivity =
      options.delegatedThreadActivity?.subscribe((threadId) => {
        this.clientEvents.changed(threadId, DELEGATED_THREAD_ACTIVITY_METHOD);
      }) ?? (() => {});
    const stopLocalInteractionSync = options.delegatedThreadActivity
      ? this.clientEvents.subscribe((event) => {
          if (
            event.type === "changed" &&
            (event.method === "codexhost/thread/questions/updated" ||
              event.method === "serverRequest/resolved") &&
            !this.#externalRuntime.get(event.threadId)
          ) {
            this.#syncOfficialDelegatedActivity(event.threadId);
          }
        })
      : () => {};
    this.#unsubscribeDelegatedThreadActivity = () => {
      stopSharedActivity();
      stopLocalInteractionSync();
    };
    this.#unregisterDelegationApi =
      typeof unregisterDelegationApi === "function" ? unregisterDelegationApi : undefined;
    this.#turnProjection = new ExternalTurnProjection({
      writeJson: (value) => this.#writer.json(value),
      repository: this.#repository,
      steering: this.#externalSteering,
      queue: this.#externalQueue,
      manualCompactionTurns: this.#manualCompactionTurns,
      foldSettledItem: (thread, turn, projector, wireItemId) =>
        this.#withBackgroundItems(turn, projector, wireItemId, this.#publishedSummariesFor(thread)),
      outputFailed: (thread) => this.#externalRuntime.idleRelease.outputFailed(thread),
      submitPrewarm: (thread) => this.#externalRuntime.submitPrewarm(thread),
      notifyExternalThreadStarted: (thread) => this.#notifyExternalThreadStarted(thread),
      persistTerminalIdentity: (thread, event, timing, preview) =>
        this.#externalRuntime.persistTerminalIdentity(thread, event, timing, preview),
      retainFailedTurn: (...args) => this.#externalRuntime.retainFailedTurn(...args),
      captureCompletedPreview: (thread, turn) =>
        this.#externalRuntime.captureCompletedPreview(thread, turn),
      touchThread: (thread) => this.#externalRuntime.touch(thread),
      resolveDesktopApproval: (interactionId, thread) =>
        this.#resolveDesktopApproval(interactionId, thread),
      resolveDesktopQuestion: (interactionId, thread) =>
        this.#resolveDesktopQuestion(interactionId, thread),
      retireSharedQuestions: (thread, turnId, preserveDetached, syncStatus) =>
        this.#retireSharedQuestions(thread, turnId, preserveDetached, syncStatus),
      closeTurnQuestions: (thread, turnId, preserveDetached) =>
        this.#closeTurnQuestions(thread, turnId, preserveDetached),
      setThreadStatus: (thread, status) => this.#setThreadStatus(thread, status),
      signalActiveWorkChanged: () => this.#signalActiveWorkChanged(),
      hasRunningSubagents: (parentThreadId) => this.#hasRunningSubagents(parentThreadId),
      publishExternalQueue: (threadId) => this.#publishExternalQueue(threadId),
      startNextQueuedExternalTurn: (thread) => this.#startNextQueuedExternalTurn(thread),
      onThreadCompacted: (thread) => {
        this.#roleCompactions.mark(thread.id);
        this.#groups.threadCompacted(thread.id);
      },
      onFinalAgentMessage: (thread, turnId, itemId, text, wireItems) =>
        publishExternalMidTurnFinal(this.#groups, thread, turnId, itemId, text, wireItems),
      onTurnCompleted: (thread, turn) => {
        if (typeof turn.id !== "string" || turn.id.length === 0) return;
        const turnId = hostTurnIdSchema.parse(turn.id);
        this.#options.watchRebindRegistry?.noteThreadTurnCompleted?.(thread.id, turn.id);
        this.#groups.turnCompleted(
          thread.id,
          turn.id,
          createExternalGroupFinalReader(thread, turnId, turn),
          extractGroupTurnCompletion(turn),
        );
      },
    });
    const desktopEnvironment = options.environment ?? process.env;
    this.hostExtensions =
      desktopEnvironment.CODEXHOST_REMOTE_SSH_MANAGED === "1"
        ? undefined
        : (options.hostExtensions ??
          new HostExtensionManager(
            codexhostDataDirectory(desktopEnvironment),
            (revision) => this.clientEvents.extensionsChanged(revision),
            (message) => this.#diagnose(message),
            {
              readActivity: async () => {
                const activity = this.#ensureExtensionActivity();
                await activity.whenSeeded();
                return activity.read();
              },
              watchUnread: (threadIds, receive) =>
                this.#ensureExtensionActivity().watchUnread(threadIds, receive),
              watchNotifications: (receive) =>
                this.#ensureExtensionActivity().watchNotifications(receive),
              releaseActivity: () => this.#releaseExtensionActivity(),
              describeHarness: async (id) => {
                if (id === "codex") return { id: harnessIdSchema.parse("codex"), name: "Codex" };
                const descriptor = this.#pluginDescriptors.find((item) => item.id === id);
                return descriptor
                  ? {
                      id: descriptor.id,
                      name: descriptor.name,
                      ...(descriptor.icon ? { icon: descriptor.icon } : {}),
                      ...(descriptor.iconStyle ? { iconStyle: descriptor.iconStyle } : {}),
                    }
                  : null;
              },
              readThreadTree: () => this.#treeWatch.readSnapshot(),
              desktopShell: desktopEnvironment.CODEXHOST_DESKTOP_SHELL_PATH,
            },
          ));
    const writable =
      options.harnessEnablementWritable ??
      (options.pluginRoots !== undefined &&
        !options.sharedThreads &&
        (options.externalOnly === true || options.closeMappingStoreOnExit !== false));
    this.#enablement = new HarnessEnablement(
      new HarnessEnablementStore(this.#pluginContext().environment),
      {
        writable,
        roots: options.pluginRoots ?? [],
        ...(options.sharedPluginRoots !== undefined
          ? { sharedChunkRoots: options.sharedPluginRoots }
          : {}),
        reservedIds: new Set(options.externalAdapters?.keys()),
        loaded: (id) => this.#plugins?.adapters.has(id) ?? false,
        apply: (id, enabled) => this.#applyHarnessEnablement(id, enabled),
      },
    );
    this.#desktopControl = new DesktopControlRequests({
      enablement: this.#enablement,
      hostExtensions: this.hostExtensions,
      roles: this.#roles,
      roleCatalog: this.#roleCatalog,
      notifyRolesChanged: () => this.#notifyRolesChanged(),
      ...uiCardsBridge.createHostControlDispatchers({
        proxy: groupProxy,
        requestParams: requestObject,
        groups: this.#groups,
        schedules: this.#schedules,
        uiCards: this.#uiCardsHost.service,
        artifacts: this.#artifactsHost.service,
        writeJson: (value) => this.#writer.json(value),
        diagnose: (error) => this.#diagnose(error),
      }),
      writeJson: (value) => this.#writer.json(value),
      dispatchReply: (request, run, threadId) => this.#dispatchDesktopReply(request, run, threadId),
      waitForPlugins: () => this.#waitForPlugins(),
      diagnose: (error) => this.#diagnose(error),
      environment: this.#options.environment ?? process.env,
      preferences: this.#preferences,
      inspectCodexModels: async () => {
        const { inspection } = await this.#inspectOfficialDelegationTarget({ harnessId: "codex" });
        return inspection.status === "ready" ? inspection.catalog : undefined;
      },
      displaySettings: this.#displaySettings,
      launchSettings: this.#launchSettings,
      modelPrices: this.#modelPrices,
      usageStatistics: this.#options.usageStatistics,
      annualReport: this.#options.annualReport,
      externalAdapters: this.#externalAdapters,
      probeCache: this.#probeCache,
      invalidateAvailability: (harnessId) => {
        void this.#options.availabilityCache?.invalidate(harnessId);
      },
      sessionCatalog: (threadId, harnessId) => {
        const live = this.#externalRuntime.get(threadId);
        return live?.harnessId === harnessId ? live.session.modelCatalog?.() : undefined;
      },
      ...(this.#options.codexAuth ? { codexAuth: this.#options.codexAuth } : {}),
      codexEngine: this.#codexEngine,
      pluginDescriptors: () => this.#pluginDescriptors,
      listLoadedSessions: () => [
        ...this.#externalRuntime.idleRelease.list(),
        ...(this.#nativeIdleRelease?.list() ?? []),
      ],
      listActiveWorktreePaths: async () => {
        const paths = new Set<string>();
        for (const thread of this.#externalRuntime.values()) {
          if (thread.cwd) paths.add(thread.cwd);
        }
        const nativeThreadIds = new Set<string>([
          ...this.#activeOfficialTurns.keys(),
          ...this.#activeOfficialThreadIds(),
          ...this.#pendingOfficialDelegationThreads,
        ]);
        for (const { threadId } of this.#pendingOfficialTurnStarts.values()) {
          if (threadId) nativeThreadIds.add(threadId);
        }
        if (nativeThreadIds.size > 0) {
          await Promise.all(
            [...nativeThreadIds].map(async (threadId) => {
              const metadata = await this.#readThreadMetadata(threadId).catch(() => null);
              if (metadata?.cwd) paths.add(metadata.cwd);
            }),
          );
        }
        return [...paths];
      },
      listKnownRepoPaths: async () => {
        const paths = new Set<string>();
        const env = this.#options.environment ?? process.env;
        const [snapshot, summaries, rooms] = await Promise.all([
          readNativeWorkspaceSnapshot(env).catch(() => null),
          this.#repository.listSummaries().catch(() => []),
          this.#repository.listGroupRooms().catch(() => []),
        ]);
        for (const project of snapshot?.projects ?? []) {
          for (const root of project.rootPaths) {
            if (root) paths.add(root);
          }
        }
        for (const record of summaries) {
          if (record.cwd) paths.add(record.cwd);
        }
        for (const room of rooms) {
          if (room.defaultCwd) paths.add(room.defaultCwd);
          for (const member of room.members) {
            if (member.cwd) paths.add(member.cwd);
          }
        }
        return [...paths];
      },
      applyHarnessPreferences: (snapshot) => this.#applyHarnessPreferences(snapshot),
      attachUsageStatistics: () => this.#attachUsageStatistics(),
      inspectHarnessAccount: (...args) => this.#inspectHarnessAccount(...args),
      notifyHarnessAuthChanged: (harnessId, options) =>
        this.notifyHarnessAuthChanged(harnessId, options),
      notifyCodexAuthChanged: (options) => this.#notifyCodexAuthChanged(options, true),
      prepareHarnessAuthMutation: (harnessId) => this.#prepareHarnessAuthMutation(harnessId),
      recycleSessions: (params) => this.recycleSessions(params),
      releaseAnnouncement: options.releaseAnnouncement,
      productTelemetry: options.productTelemetry,
      handleUpdateRequest: (request) => this.#handleUpdateRequest(request),
      handleConsoleOpen: (request) => this.#handleConsoleOpen(request),
      handleWebOpen: (request) => this.#handleWebOpen(request),
      handleDesktopShellOpen: (request) => this.#handleDesktopShellOpen(request),
      handleCodexAccountRequest: (request) => this.#handleCodexAccountRequest(request),
      inspectHarness: (request) => this.#inspectHarness(request),
      openHarnessWebUi: (request) => this.#openHarnessWebUi(request),
      handleSessionImport: (request) =>
        this.#desktopRequests.run(undefined, () => this.#handleSessionImport(request)),
    });
    this.#threadRouting = new DesktopThreadRouting({
      watchRebindV1: Boolean(this.#options.watchRebindRegistry),
      writeJson: (value) => this.#writer.json(value),
      dispatchReply: (request, run, threadId) => this.#dispatchDesktopReply(request, run, threadId),
      routeCallbacks: this.#options,
      routeObservationTracker: this.#routeObservationTracker,
      pendingOfficialTurnStarts: this.#pendingOfficialTurnStarts,
      locateExternalThread: (threadId) => this.#locateExternalThread(threadId),
      resolveExternalThread: (threadId, options) => this.#resolveExternalThread(threadId, options),
      replayExternalSteer: (request, threadId) => this.#replayExternalSteer(request, threadId),
      readColdExternalThread: (threadId) => this.#readColdExternalThread(threadId),
      writeResolutionError: (request, resolution) =>
        this.#writeResolutionError(request, resolution),
      forwardOfficialRequest: (request, frame) => this.#forwardOfficialRequest(request, frame),
      archiveOfficialThread: (request, frame, threadId) =>
        this.#archiveOfficialThread(request, frame, threadId),
      startExternalThread: (request, harnessId, role, inheritedRoleModel) =>
        this.#startExternalThread(request, harnessId, role, undefined, inheritedRoleModel),
      forkExternalThreadFromRenderer: (request) => this.#forkExternalThreadFromRenderer(request),
      handoffThread: (request) => this.#handoffThread(request),
      inspectThread: (request) => this.#inspectThread(request),
      inspectThreadUsage: (request) => this.#inspectThreadUsage(request),
      listThreadOwnership: (request) => this.#listThreadOwnership(request),
      readRelatedThreadForHost: (request) => this.#readRelatedThreadForHost(request),
      confirmThreadArchived: (request) => this.#confirmThreadArchived(request),
      inspectThreadSteering: (request) => this.#inspectThreadSteering(request),
      handleSharedQuestionRequest: (request) => this.#handleSharedQuestionRequest(request),
      handleSharedQuestionsPending: (request) => this.#handleSharedQuestionsPending(request),
      selectThreadModel: (request) => this.#selectThreadModel(request),
      selectThreadThinking: (request) => this.#selectThreadThinking(request),
      selectThreadPermissionMode: (request) => this.#selectThreadPermissionMode(request),
      writeHarnessCommandCatalog: (request, harnessId, cwd, inspectedThreadId) =>
        this.#writeHarnessCommandCatalog(request, harnessId, cwd, inspectedThreadId),
      inspectThreadCommands: (request, origin) => this.#inspectThreadCommands(request, origin),
      executeThreadCommand: (request) => this.#executeThreadCommand(request),
      sendQueuedExternalTurnNow: (request, thread) =>
        this.#sendQueuedExternalTurnNow(request, thread),
      hasExternalQueuedItems: (threadId) => this.#externalQueue.has(threadId),
      handleStoredQueueRequest: (request, id) => this.#handleStoredQueueRequest(request, id),
      handleExternalQueueRequest: (request, thread) =>
        this.#handleExternalQueueRequest(request, thread),
      listSectionThreads: (request, frame, query) => {
        const read = () => this.#listSectionThreads(request, frame, query);
        if (query.sectionId !== PINNED_THREAD_SECTION_ID) return read();
        // Codex announces a native move before External anchors have been saved.
        // A Desktop refresh triggered by that event must read both sides together.
        return (
          this.#activeSharedExternalStoreOwner()?.runPinnedList(read) ??
          this.#runSectionOperation(read)
        );
      },
      listThreads: (request, listRequest, origin) =>
        this.#listThreads(request, listRequest, origin),
      runSectionOperation: (run) => this.#runSectionOperation(run),
      moveThreadSection: (request, move) => this.#moveThreadSection(request, move),
      setExternalThreadArchived: (request, location, archived) =>
        this.#setExternalThreadArchived(request, location, archived),
      updateExternalThreadMetadata: (request, location, update) =>
        this.#updateExternalThreadMetadata(request, location, update),
      forkExternalThread: (request, source, fork) =>
        this.#forkExternalThread(request, source, fork),
      revertExternalThread: (request, thread, revert) =>
        this.#revertExternalThread(request, thread, revert),
      rewindExternalThread: (request, thread, rewind) =>
        this.#rewindExternalThread(request, thread, rewind),
      rollbackExternalThread: (request, derived, rollback) =>
        this.#rollbackExternalThread(request, derived, rollback),
      listExternalHistory: (request, thread, params, historyFresh) =>
        this.#listExternalHistory(request, thread, params, historyFresh),
      listColdExternalHistory: (request, cold, params) =>
        this.#listColdExternalHistory(request, cold, params),
      searchExternalThreadOccurrences: (request, thread, historyFresh) =>
        this.#searchExternalThreadOccurrences(request, thread, historyFresh),
      searchColdExternalThreadOccurrences: (request, cold) =>
        this.#searchColdExternalThreadOccurrences(request, cold),
      startExternalTurn: (request, thread) => this.#startExternalTurn(request, thread),
      steerExternalTurn: (request, thread) => this.#steerExternalTurn(request, thread),
      interruptExternalTurn: (request, thread, requestedTurnId) =>
        this.#interruptExternalTurn(request, thread, requestedTurnId),
      readExternalThreadMetadata: (request, location) =>
        this.#readExternalThreadMetadata(request, location),
      readExternalThread: (request, thread, includeTurns, historyFresh) =>
        this.#readExternalThread(request, thread, includeTurns, historyFresh),
      readColdExternalThreadReply: (request, cold) =>
        this.#readColdExternalThreadReply(request, cold),
      resumeExternalThread: (request, thread, params, historyFresh) =>
        this.#resumeExternalThread(request, thread, params, historyFresh),
      setExternalThreadName: (request, location, name) =>
        this.#setExternalThreadName(request, location, name),
      deleteExternalThread: (request, location, mode) =>
        this.#deleteExternalThread(request, location, mode),
      injectExternalThreadItems: (request, location) =>
        this.#injectExternalThreadItems(request, location),
      cleanExternalBackgroundTerminals: (request, threadId) =>
        this.#cleanExternalBackgroundTerminals(request, threadId),
      startExternalCompaction: (request, threadId) =>
        this.#startExternalCompaction(request, threadId),
    });
  }

  close(options?: { reason?: string }): void {
    if (this.#closeRequested) {
      if (options?.reason) this.#updateShutdown.noteClose(options.reason);
      return;
    }
    this.#updateShutdown.noteClose(options?.reason);
    this.#closeRequested = true;
    this.#closeDelegatedActivity();
    this.#releaseExtensionActivity();
    clearTimeout(this.#sectionReconcileTimer);
    if (!this.#options.hostExtensions) void this.hostExtensions?.close();
    this.#skills?.dispose();
    this.#unwatchRoles?.();
    this.#unwatchRoles = undefined;
    this.#options.sharedThreads?.close();
    this.#externalRuntime.close();
    this.#externalRuntime.idleRelease.disable();
    this.#nativeIdleRelease?.disable();
    this.#pluginLoadAbort.abort();
    this.#externalSteering.close();
    this.#signalActiveWorkChanged();
    this.#options.desktopInput.destroy();
    // run() still awaits shutdown and propagates unconfirmed exit. This eager
    // close attempt must not create an independent unhandled rejection.
    void this.#closeOfficialRuntime().catch((error: unknown) => this.#diagnose(error));
  }

  /** Forward a remote Peer realtime nudge from the local Web server to cross-host group monitors. */
  observeRemotePeerEvent(params: unknown): void {
    const parsed = peerWatchNudgeParamsSchema.safeParse(params);
    if (!parsed.success) return;
    this.#remoteGroupMembers.observeRemotePeerEvent(parsed.data);
  }

  /** Primary schedule engine owned (or shared) by this Host. */
  get schedules(): ScheduleEngine {
    return this.#schedules;
  }
  get uiCards(): uiCardsBridge.UiCardsService {
    return this.#uiCardsHost.service;
  }
  get artifacts(): uiCardsBridge.ArtifactsService {
    return this.#artifactsHost.service;
  }

  /** True while a schedule-originated Turn is executing on `threadId`. */
  isScheduleOriginatedTurn(threadId: string): boolean {
    return (
      this.#schedules.isScheduleOriginatedTurn(threadId) ||
      this.#groups.isScheduleOriginatedTurn(threadId) ||
      Boolean(this.#options.watchRebindRegistry?.isScheduleOriginatedTurn?.(threadId))
    );
  }

  #isLocalThreadBlocked(id: string): boolean {
    return (
      [...this.#pendingDesktopApprovals.values()].some(({ thread }) => thread.id === id) ||
      [...this.#pendingDesktopQuestions.values()].some(({ thread }) => thread.id === id) ||
      [...this.#officialBlockingRequests.values()].includes(id) ||
      this.#client.hasNativeInteractions(id) ||
      this.#pendingDelegationQuestions(id).length > 0
    );
  }

  async #closeOfficialRuntime(): Promise<void> {
    this.#remoteGroupMembers.close();
    this.#closeSchedules();
    this.#uiCardsHost.close();
    this.#artifactsHost.close();
    this.#groups.close();
    this.#unsubscribeGroupTurns();
    this.#unsubscribeRoleLookup?.();
    this.#nativeAccountObserver?.close();
    if (this.#ownsOfficialRuntimeScope) await this.#officialRuntimeScope.close();
    await this.#officialRuntime.close();
  }

  disconnect(): void {
    if (this.#closeRequested || this.#desktopInputEnded || this.#drainActiveWorkOnInputEnd) return;
    this.#drainActiveWorkOnInputEnd = true;
    this.#externalSteering.close();
    const desktopInput = this.#options.desktopInput as Readable & { end?: () => void };
    if (typeof desktopInput.end === "function") desktopInput.end();
    else desktopInput.destroy();
  }

  #attachUsageStatistics(): void {
    this.#options.usageStatistics?.attach(
      (): UsageStatisticsSource[] =>
        [...new Set([...this.#externalAdapters.values(), ...this.#usageOnlyAdapters])].flatMap(
          (adapter) =>
            adapter.usageStatistics
              ? [{ harness: adapter.harnessId, capability: adapter.usageStatistics }]
              : [],
        ),
      () => this.#repository.listSummaries(),
      {
        listThreadSummaries: () => this.#repository.listSummaries(),
        listDelegations: () => this.#repository.listDelegations(),
      },
    );
  }

  #waitForPlugins(): Promise<void> {
    if (!this.#pluginLoading) {
      const ready = Promise.withResolvers<undefined>();
      const usageReady = () => ready.resolve(undefined);
      this.#usagePluginsReady = ready.promise;
      this.#pluginLoading = this.#loadInstalledPlugins(usageReady)
        .catch((error: unknown) => {
          this.#diagnose(error, "Harness plugin load failed");
        })
        .finally(() => {
          usageReady();
        });
    }
    return this.#pluginLoading;
  }

  #pluginContext(): HarnessPluginContext {
    if (this.#options.pluginContext) return this.#options.pluginContext;
    const environment = this.#options.environment ?? process.env;
    return {
      environment,
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir: path.join(
        environment.CODEXHOST_DATA_DIR
          ? path.resolve(environment.CODEXHOST_DATA_DIR)
          : path.join(os.homedir(), ".codexhost"),
        "auth-slots",
      ),
    };
  }

  async #applyHarnessEnablement(id: HarnessId, enabled: boolean): Promise<void> {
    if (enabled) {
      if (!this.#plugins?.adapters.has(id)) await this.#loadInstalledPlugins(() => undefined, id);
      const adapter = this.#plugins?.adapters.get(id);
      if (adapter) this.#externalAdapters.set(id, adapter);
    } else {
      this.#externalAdapters.delete(id);
    }
    this.#pluginDescriptors =
      this.#plugins
        ?.list()
        .filter(({ id, kind }) => kind === "usage" || this.#externalAdapters.has(id)) ?? [];
    this.#memberHarnessInspector?.invalidate(id);
    this.#accountInspections.invalidate(id);
    this.#probeCache.invalidate(id);
    invalidateHarnessInstallationCache(id, this.#plugins?.adapters.get(id));
    await this.#options.availabilityCache?.invalidate(id);
    this.clientEvents.harnessInspectionChanged(id, true);
    this.clientEvents.harnessAccountsChanged(id);
    await this.#writer
      .json({
        method: HARNESS_INSPECTION_CHANGED_METHOD,
        params: { harnessId: id, directoryChanged: true },
      })
      .catch((error: unknown) => this.#diagnose(error));
  }

  async #sharedHarnessDisabled(id: ExternalHarnessId): Promise<boolean> {
    if (!this.#options.sharedHarnessEnablement) return false;
    try {
      const { disabledIds } = await this.#options.sharedHarnessEnablement.read();
      return disabledIds.some((disabled) => disabled === id);
    } catch (error) {
      this.#diagnose(error);
      return true;
    }
  }

  async #loadInstalledPlugins(usageReady: () => void, onlyId?: string): Promise<void> {
    if (!this.#options.pluginRoots || this.#pluginLoadAbort.signal.aborted) return;
    const plugins = await loadHarnessPlugins({
      ...(onlyId ? { onlyIds: new Set([onlyId]) } : {}),
      ...(this.#plugins ? { registry: this.#plugins } : {}),
      roots: this.#options.pluginRoots,
      ...(this.#options.sharedPluginRoots !== undefined
        ? { sharedChunkRoots: this.#options.sharedPluginRoots }
        : {}),
      ...(this.#options.pluginLoadTimeoutMs !== undefined
        ? { loadTimeoutMs: this.#options.pluginLoadTimeoutMs }
        : {}),
      importGate: this.#pluginImportGate,
      scope: "external",
      sessionPlugins:
        this.#options.externalOnly === true ||
        this.#options.sharedThreads?.options.delegateCreates !== true,
      ...(!onlyId
        ? {
            onUsageAdaptersLoaded: (adapters) => {
              if (!this.#pluginLoadAbort.signal.aborted)
                this.#usageOnlyAdapters = [...adapters.values()];
              usageReady();
            },
          }
        : {}),
      launchCommandForPlugin: (id) => this.#launchSettings.initialCommand(id),
      context: this.#pluginContext(),
      reservedIds: new Set(this.#options.externalAdapters?.keys()),
      signal: this.#pluginLoadAbort.signal,
      diagnose: (diagnostic) => this.#diagnose(`Harness plugin: ${JSON.stringify(diagnostic)}`),
    });
    if (this.#pluginLoadAbort.signal.aborted) {
      if (plugins !== this.#plugins)
        await plugins.close().catch((error: unknown) => this.#diagnose(error));
      return;
    }
    this.#plugins = plugins;
    if (!onlyId) this.#pluginDescriptors = plugins.list();
    this.#usageOnlyAdapters = [...plugins.usageAdapters.values()];
    for (const [id, adapter] of plugins.adapters) {
      if (!onlyId || onlyId === id) this.#externalAdapters.set(id, adapter);
    }
    if (onlyId) this.#probeCache.invalidate(onlyId);
    else this.#probeCache.invalidateAll();
  }

  async #closeAdapters(): Promise<void> {
    this.#unsubscribeAvailability?.();
    this.#unsubscribeAvailability = undefined;
    this.#unsubscribeAccountInspections?.();
    this.#unsubscribeAccountInspections = undefined;
    this.#unsubscribeCodexAuthChanged?.();
    this.#unsubscribeCodexAuthChanged = undefined;
    this.#unsubscribeProjectSync?.();
    this.#unsubscribeProjectSync = undefined;
    this.#displaySettings.close();
    await this.#preferences.close();
    await this.#observedSessionUsage.close();
    const results = await Promise.allSettled([
      this.#plugins?.close(),
      ...[...new Set(this.#options.externalAdapters?.values())].map((adapter) =>
        Promise.resolve()
          .then(() => adapter.auth?.dispose?.())
          .finally(() => adapter.close()),
      ),
    ]);
    for (const result of results) {
      if (result.status === "rejected")
        this.#diagnose(result.reason, "Harness plugin cleanup failed");
    }
  }

  #applyHarnessPreferences(snapshot: HarnessPreferenceSnapshot): void {
    if (snapshot.scope !== "external" || snapshot.revision < this.#appliedPreferenceRevision)
      return;
    const idleRelease = snapshot.values.idleRelease ?? DEFAULT_IDLE_RELEASE_SETTINGS;
    this.#externalRuntime.idleRelease.configure(idleRelease);
    this.#nativeIdleRelease?.configure(idleRelease);
    this.#options.updateCoordinator?.setBackgroundStagingEnabled?.(
      snapshot.values.updateBackgroundStaging !== false,
    );
    this.#appliedPreferenceRevision = snapshot.revision;
  }

  #notifyRolesChanged(): void {
    this.clientEvents.rolesChanged();
    void this.#writer
      .json({ method: ROLES_CHANGED_EVENT, params: {} })
      .catch((error: unknown) => this.#diagnose(error));
  }

  async #prepareHarnessAuthMutation(
    harnessId: string,
  ): Promise<{ readonly interruptedTurnCount: number; readonly releasedSessionCount: number }> {
    const externalId = harnessId as ExternalHarnessId;
    if (!this.#externalAdapters.has(externalId)) {
      return { interruptedTurnCount: 0, releasedSessionCount: 0 };
    }
    await this.#maintenanceHost()
      .discardPrewarms(harnessId)
      .catch(() => undefined);
    return this.#externalRuntime.interruptAndReleaseHarnessSessions(
      externalId,
      (threadId, turnId) => {
        this.#groups.markTurnInterrupted(threadId, turnId);
      },
    );
  }

  #notifyCodexAuthChanged(
    options: { readonly liveChanged: boolean },
    broadcastToSiblings: boolean,
  ): void {
    const codexId = harnessIdSchema.parse("codex");
    this.#probeCache.invalidateAuth("codex");
    if (!options.liveChanged) {
      this.clientEvents.harnessAccountsChanged(codexId);
      if (!this.#options.externalOnly) {
        void this.#writer
          .json({ method: HARNESS_ACCOUNTS_CHANGED_METHOD, params: { harnessId: "codex" } })
          .catch((error: unknown) => this.#diagnose(error));
      }
      if (broadcastToSiblings) {
        this.#options.broadcastCodexAuthChanged?.({ liveChanged: false, source: this });
      }
      return;
    }

    this.#officialRateLimits.clear();
    this.#probeCache.invalidate("codex");
    void this.#options.availabilityCache?.invalidate("codex");
    this.#memberHarnessInspector?.invalidate(codexId);
    this.clientEvents.harnessAccountsChanged(codexId);
    this.clientEvents.harnessInspectionChanged("codex");

    if (!this.#options.externalOnly) {
      void this.#writer
        .json({ method: HARNESS_ACCOUNTS_CHANGED_METHOD, params: { harnessId: "codex" } })
        .catch((error: unknown) => this.#diagnose(error));
      void this.#writer
        .json({ method: HARNESS_INSPECTION_CHANGED_METHOD, params: { harnessId: "codex" } })
        .catch((error: unknown) => this.#diagnose(error));
    }

    void (async () => {
      const snapshot = await this.#codexAccountSnapshot(true).catch(() =>
        this.#accountControl.snapshot(),
      );
      if (!this.#options.externalOnly) {
        await this.#writer
          .json({ method: "codexhost/account/changed", params: jsonValueSchema.parse(snapshot) })
          .catch((error: unknown) => this.#diagnose(error));
      }
      if (!this.#officialRuntimeScope.owner.running) return;
      const rateLimitsResponse = await (
        this.#options.externalOnly
          ? this.#officialRuntimeScope.owner.controlRequest("account/rateLimits/read", {})
          : this.#officialRuntime.request("account/rateLimits/read", {})
      ).catch(() => null);
      if (
        !rateLimitsResponse ||
        !isRecord(rateLimitsResponse.result) ||
        !isRecord(rateLimitsResponse.result.rateLimits)
      ) {
        return;
      }
      const rawRateLimits = rateLimitsResponse.result.rateLimits;
      const currentAccountId = snapshot.currentAccountId ?? this.#accountControl.currentAccountId();
      if (currentAccountId) {
        await this.#officialRateLimits
          .refresh(currentAccountId, async () => rateLimitsResponse, true)
          .catch(() => undefined);
      }
      if (!this.#options.externalOnly) {
        await this.#writer
          .json({ method: "account/rateLimits/updated", params: { rateLimits: rawRateLimits } })
          .catch((error: unknown) => this.#diagnose(error));
      }
    })().catch((error: unknown) => this.#diagnose(error));

    if (broadcastToSiblings) {
      this.#options.broadcastCodexAuthChanged?.({ liveChanged: true, source: this });
    }
  }

  notifyHarnessAuthChanged(
    harnessId: string,
    options?: { readonly recycleSessions?: boolean },
  ): void {
    const externalId = harnessId as ExternalHarnessId;
    this.#probeCache.invalidate(harnessId);
    void this.#options.availabilityCache?.invalidate(harnessId);
    this.#accountInspections.invalidate(harnessId as HarnessId);
    invalidateHarnessInstallationCache(harnessId, this.#externalAdapters.get(externalId));
    this.#memberHarnessInspector?.invalidate(harnessId as HarnessId);
    this.clientEvents.harnessInspectionChanged(harnessId);
    void this.#writer
      .json({ method: HARNESS_INSPECTION_CHANGED_METHOD, params: { harnessId } })
      .catch((error: unknown) => this.#diagnose(error));
    if (this.#externalAdapters.has(externalId)) {
      if (options?.recycleSessions !== false) {
        void this.recycleSessions({
          harnessId: harnessId as HarnessId,
          refreshAccount: true,
        }).catch((error: unknown) => this.#diagnose(error));
      } else {
        const adapter = this.#externalAdapters.get(externalId);
        if (adapter && (adapter.inspectAccount || adapter.inspectAccounts)) {
          void this.#inspectHarnessAccount(adapter, true).catch((error: unknown) =>
            this.#diagnose(error),
          );
        }
      }
    }
  }

  async run(): Promise<number> {
    this.#skills?.start();
    this.#unwatchRoles?.();
    this.#unwatchRoles = this.#roles.watch(() => this.#notifyRolesChanged());
    try {
      // The cache may be shared by several connections; each forwards changes to its clients.
      this.#unsubscribeAvailability = this.#options.availabilityCache?.subscribe((harnessId) => {
        this.#probeCache.invalidateInspect(harnessId);
        this.#memberHarnessInspector?.invalidate(harnessId as HarnessId);
        this.clientEvents.harnessInspectionChanged(harnessId);
        // Desktop treats notInstalled and ready as settled and does not poll them.
        void this.#writer
          .json({ method: HARNESS_INSPECTION_CHANGED_METHOD, params: { harnessId } })
          .catch((error) => this.#diagnose(error));
      });
      // Only a forced account refresh publishes here; cached reads stay silent, so the
      // silent re-reads it triggers cannot feed back into another refresh.
      this.#unsubscribeAccountInspections = this.#accountInspections.subscribe((harnessId) => {
        this.clientEvents.harnessAccountsChanged(harnessId);
        // Every instance writes the notification for its own clients: a Desktop in another
        // process (SSH) that does not share this in-memory cache only learns of the change
        // through the owner's frame. A Desktop sharing the cache drops the forwarded copy below.
        void this.#writer
          .json({ method: HARNESS_ACCOUNTS_CHANGED_METHOD, params: { harnessId } })
          .catch((error) => this.#diagnose(error));
      });
      this.#unsubscribeCodexAuthChanged = this.#options.subscribeCodexAuthChanged?.((event) => {
        if (event.source === this) return;
        this.#notifyCodexAuthChanged({ liveChanged: event.liveChanged }, false);
      });
      this.#unsubscribeProjectSync = desktopProjectSync.subscribeDesktopProjectSyncChanges(
        this.#options,
        (m) => this.#writer.json(m),
      );
      await this.#repository.initialize();
      await this.#displaySettings
        .subscribe(() => {
          this.clientEvents.displaySettingsChanged();
          void this.#writer
            .json({ method: HARNESS_DISPLAY_CHANGED_METHOD, params: {} })
            .catch((error) => this.#diagnose(error));
        })
        .catch((error) => {
          this.#displaySettings.close();
          this.#diagnose(error);
        });
      if (
        this.#options.externalOnly ||
        this.#options.sharedThreads?.options.delegateCreates !== true
      ) {
        this.#unsubscribeRoleLookup = this.#officialRuntimeScope.owner.registerPendingRoleStore(
          this.#repository,
        );
        const apply = async () => {
          const snapshot = await this.#preferences.get();
          this.#applyHarnessPreferences(snapshot);
        };
        await apply().catch((error) => this.#diagnose(error));
        await this.#preferences
          .subscribe((revision) => {
            void apply().catch((error) => this.#diagnose(error));
            this.clientEvents.preferencesChanged(revision);
            void this.#writer
              .json({ method: HARNESS_PREFERENCES_CHANGED_METHOD, params: { revision } })
              .catch((error) => this.#diagnose(error));
          })
          .catch((error) => this.#diagnose(error));
      }
    } catch (error) {
      this.#diagnose(error, "Host initialization failed");
      this.#releaseExtensionActivity();
      if (!this.#options.hostExtensions) await this.hostExtensions?.close();
      this.#skills?.dispose();
      this.#unwatchRoles?.();
      this.#unwatchRoles = undefined;
      this.#pluginLoadAbort.abort();
      await this.#pluginLoading;
      await this.#enablement.drain();
      await this.#closeAdapters();
      this.#unregisterDelegationApi?.();
      this.#unregisterDelegationApi = undefined;
      this.#closeDelegatedActivity();
      this.#unsubscribeOfficialState?.();
      this.#unsubscribeOfficialState = undefined;
      if (this.#options.closeMappingStoreOnExit !== false) {
        await this.#repository.close().catch((closeError) => this.#diagnose(closeError));
      }
      await this.#closeOfficialRuntime();
      return this.#closeRequested ? 0 : 1;
    }
    try {
      if (!this.#options.externalOnly && !this.#options.listenerOwnsOfficialStartup)
        await this.#officialRuntime.initialize();
    } catch (error) {
      this.#diagnose(error, "Official app-server connection failed");
      // Keep the Desktop client attached for Host initialization and later recovery.
      if (this.#ownsOfficialRuntimeScope) {
        await this.#officialRuntimeScope.owner
          .stop()
          .catch((closeError: unknown) => this.#diagnose(closeError));
      }
    }
    // Load statistics plugins before native subscription negotiation; Session plugins continue
    // independently and must not hold up the official initialization.
    void this.#waitForPlugins().then(() => this.#attachUsageStatistics());
    const isPrimaryHost =
      !this.#closeRequested &&
      this.#options.sharedThreads?.options.delegateCreates !== true &&
      this.#options.remoteControlGroupRooms?.primary !== false;
    if (isPrimaryHost && this.#ownsSchedules)
      await this.#schedules.start().catch((error) => this.#diagnose(error));
    if (
      isPrimaryHost &&
      (this.#options.enableUpdateRecovery ?? this.#options.environment !== undefined)
    ) {
      this.#updateRecovery = createHostUpdateRecoveryRunner({
        dataDirectory: codexhostDataDirectory(this.#options.environment ?? process.env),
        queue: this.#externalQueue,
        waitForPlugins: () => this.#waitForPlugins(),
        locateExternalThread: (id) => this.#locateExternalThread(id),
        resolveExternalThread: (id) => this.#resolveExternalThread(id),
        startNextQueuedExternalTurn: (thread) => this.#startNextQueuedExternalTurn(thread),
        publishExternalQueue: (id) => this.#publishExternalQueue(id),
        handleClientRequest: (method, params) => this.handleClientRequest(method, params),
        ...(!this.#options.externalOnly
          ? {
              handleOfficialRequest: async (method, params) => {
                const message = await this.#requestOfficial(
                  method,
                  isRecord(params) ? (params as JsonObject) : {},
                );
                if ("result" in message) return { result: (message.result ?? null) as JsonValue };
                const error = isRecord(message.error) ? message.error : undefined;
                return {
                  error: {
                    code: typeof error?.code === "number" ? error.code : -32603,
                    message:
                      typeof error?.message === "string"
                        ? error.message
                        : "Official request failed",
                  },
                };
              },
            }
          : {}),
        registerWatchProbe: (probe) =>
          this.#options.watchRebindRegistry?.setUpdateRecoveryProbe?.(probe),
        diagnose: (error, context) => this.#diagnose(error, context),
      });
      await this.#updateRecovery.start().catch((error) => this.#diagnose(error));
    } else if (isPrimaryHost && this.#options.queuePersistence) {
      await this.#externalQueue
        .loadFromPersistence({ autoResume: false })
        .catch((error) => this.#diagnose(error));
    }
    if (!this.#closeRequested && !this.#options.hostExtensions) void this.hostExtensions?.start();
    this.#options.sharedThreads?.start((message) => {
      handleSharedHostNotification(message, {
        sharedSectionsChangedMethod: SHARED_SECTIONS_CHANGED_METHOD,
        hasSharedAccountInspections: Boolean(this.#options.accountInspections),
        accountInspections: this.#accountInspections,
        memberHarnessInspector: this.#memberHarnessInspector,
        clientEvents: this.clientEvents,
        shouldForwardOfficial: (msg) => this.#shouldForwardSharedOfficialAnnouncement(msg),
        writeJson: (msg) => this.#writer.json(msg),
        diagnose: (error) => this.#diagnose(error),
      });
    });
    this.#scheduleSectionReconciliation();
    if (this.#closeRequested) await this.#closeOfficialRuntime();
    try {
      // The Scope proves official exit (and optionally restarts it); this native
      // client stays attached so a replacement generation can reuse it.
      await this.#forwardDesktop();
      return 0;
    } catch (error) {
      if (!this.#closeRequested) this.#diagnose(error);
      this.#options.desktopInput.destroy();
      await this.#closeOfficialRuntime();
      return this.#closeRequested ? 0 : 1;
    } finally {
      this.#desktopInputEnded = true;
      this.#remoteGroupMembers.close();
      this.#closeSchedules();
      this.#groups.close();
      this.#unsubscribeGroupTurns();
      this.#unsubscribeRoleLookup?.();
      clearTimeout(this.#sectionReconcileTimer);
      this.#skills?.dispose();
      this.#unwatchRoles?.();
      this.#unwatchRoles = undefined;
      this.#treeWatch.close();
      this.#releaseExtensionActivity();
      this.#options.sharedThreads?.close();
      this.#pluginLoadAbort.abort();
      if (!this.#options.hostExtensions) await this.hostExtensions?.close();
      // Stop replacement waiters before waiting for their tracked Host operations.
      this.#externalSteering.close();
      this.#externalRuntime.close();
      await this.#desktopRequests.drain();
      this.#externalRuntime.idleRelease.stop();
      await this.#externalRuntime.idleRelease.drain();
      this.#nativeIdleRelease?.stop();
      await this.#nativeIdleRelease?.drain();
      await this.#pluginLoading;
      this.#updateRecovery?.close();
      await this.#updateShutdown.flushOnShutdown().catch((error: unknown) => this.#diagnose(error));
      await this.#externalQueue.flush().catch((error: unknown) => this.#diagnose(error));
      const threads = this.#externalRuntime.values();
      await Promise.allSettled(
        threads.map((thread) => this.#externalRuntime.idleRelease.closeForShutdown(thread)),
      );
      await Promise.allSettled(threads.map(({ outputTask }) => outputTask));
      await Promise.allSettled(
        threads.map((thread) => this.#externalRuntime.persistUsageTelemetry(thread)),
      );
      await this.#closeAdapters();
      await this.#externalRuntime.drain();
      for (const pending of [...this.#pendingDesktopApprovals.values()]) {
        await this.#resolveDesktopApproval(pending.interaction.interactionId, pending.thread).catch(
          () => undefined,
        );
      }
      for (const pending of [...this.#pendingDesktopQuestions.values()]) {
        await this.#resolveDesktopQuestion(pending.interaction.interactionId, pending.thread).catch(
          () => undefined,
        );
      }
      await this.#questions.closeWhere(() => true);
      await this.#closeOfficialRuntime();
      this.#externalRuntime.clear();
      this.#externalPrewarms.clear();
      this.#pendingOfficialTurnStarts.clear();
      this.#routeObservationTracker.clear();
      this.#unregisterDelegationApi?.();
      this.#unregisterDelegationApi = undefined;
      this.#closeDelegatedActivity();
      this.#unsubscribeOfficialState?.();
      this.#unsubscribeOfficialState = undefined;
      if (this.#options.closeMappingStoreOnExit !== false) {
        await this.#repository.close().catch((error) => this.#diagnose(error));
      }
    }
  }

  runningThreadIds(): string[] {
    return [
      ...this.#activeOfficialTurns.keys(),
      ...this.#externalRuntime
        .values()
        .filter(
          (thread) =>
            thread.running || thread.activeTurnId !== null || thread.admittingTurnId !== null,
        )
        .map((thread) => thread.id),
    ];
  }

  beginShutdown(): void {
    this.#updateShutdown.closeAdmission();
  }
  runningTasks(): UpdateRunningTask[] {
    return this.#updateShutdown.runningTasks();
  }
  refreshUnobservedActiveSubagents(): Promise<void> {
    return this.#updateShutdown.refreshUnobservedSubagents({
      isClosed: () => this.#closeRequested || this.#desktopInputEnded,
      probeStatus: (childId) =>
        probeUnobservedSubagentStatus(
          {
            getLoadedRecord: (id) => this.#externalRuntime.get(id)?.record,
            findSummary: (id) => this.#repository.findSummary(id),
            getLoadedParentRef: (id) => this.#externalRuntime.get(id)?.record.nativeSessionRef,
            getReadStatus: (harnessId) =>
              this.#externalAdapters.get(harnessId)?.subagents?.readStatus,
          },
          childId,
        ),
      markIdle: (childId) => this.#setSubagentThreadStatus(childId, "idle"),
    });
  }
  subscribeActiveWorkChanged(listener: () => void): () => void {
    return this.#updateShutdown.subscribe(listener);
  }
  captureInterruptedThreadsSnapshot(
    interruptedAtMs = Date.now(),
  ): Promise<UpdateRecoveryThreadSnapshot[]> {
    return this.#updateShutdown.captureSnapshot(interruptedAtMs);
  }
  claimExternalThreadsForUpdateShutdown() {
    return this.#updateShutdown.claimExternalThreads();
  }
  prepareForUpdateShutdown(options?: HostUpdateShutdownOptions): Promise<UpdateRecoveryManifest> {
    return this.#updateShutdown.prepare(options);
  }

  sharedExternalStoreOwner(): NonNullable<AppServerHostOptions["sharedExternalStoreOwner"]> {
    return {
      isClosed: () =>
        this.#closeRequested || this.#desktopInputEnded || Boolean(this.#options.sharedThreads),
      runPinnedList: (read) => this.#runSectionOperation(read),
      listRuntimeState: (threadId) => this.#listRuntimeState(threadId),
      projectSectionPlacements: (placements) => this.#sectionDefinitions.project(placements),
      findInMemoryExternalThread: (threadId) =>
        this.#externalPrewarms.getSuspended(threadId)?.record ??
        this.#externalRuntime.get(threadId)?.record,
    };
  }

  #hasActiveWork(): boolean {
    return (
      this.#externalSteering.hasPending() ||
      this.#pendingOfficialTurnStarts.size > 0 ||
      this.#activeOfficialTurns.size > 0 ||
      this.#runningSubagentsByParent.size > 0 ||
      this.#externalRuntime
        .values()
        .some(
          (thread) =>
            thread.running || thread.activeTurnId !== null || thread.admittingTurnId !== null,
        )
    );
  }

  async #waitForActiveWorkToDrain(): Promise<void> {
    while (!this.#closeRequested && this.#hasActiveWork()) {
      await new Promise<void>((resolve) => this.#activeWorkDrainWaiters.add(resolve));
    }
  }

  #signalActiveWorkChanged(): void {
    this.#options.updateCoordinator?.notifyActiveWorkChanged?.();
    this.#updateShutdown.notify();
    if (!this.#closeRequested && this.#hasActiveWork()) return;
    const waiters = [...this.#activeWorkDrainWaiters];
    this.#activeWorkDrainWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  #observeOfficialTurnStartResponse(value: JsonValue): void {
    if (!isRecord(value) || !("id" in value)) return;
    const pending = this.#pendingOfficialTurnStarts.get(value.id);
    if (!pending) return;
    this.#pendingOfficialTurnStarts.delete(value.id);
    if (pending.roleCompaction && !isRecord(value.error)) {
      this.#roleCompactions.clear(pending.roleCompaction.threadId, pending.roleCompaction.token);
    }
    const result = isRecord(value.result) ? value.result : null;
    const turn = result && isRecord(result.turn) ? result.turn : null;
    if (
      turn &&
      typeof turn.id === "string" &&
      !pending.completedTurnIds.has(turn.id) &&
      !this.#officialRuntimeScope.owner.isTurnCompleted(pending.threadId, turn.id)
    ) {
      this.#activeOfficialTurns.set(pending.threadId, turn.id);
    }
    this.#signalActiveWorkChanged();
  }

  #observeOfficialDeleteResponse(value: JsonValue): void {
    if (
      !isRecord(value) ||
      "method" in value ||
      (typeof value.id !== "string" && typeof value.id !== "number")
    )
      return;
    const threadId = this.#pendingOfficialDeletes.get(value.id);
    if (threadId === undefined) return;
    this.#pendingOfficialDeletes.delete(value.id);
    if ("result" in value && !("error" in value))
      void this.#forgetDeletedThread(threadId).catch((error: unknown) => this.#diagnose(error));
  }

  /**
   * Forgets a deleted Thread: its Delegations, as child and as parent, and what the Thread tree
   * read about it. Its delegated children then stand at the top of the tree.
   */
  async #forgetDeletedThread(threadId: string): Promise<void> {
    this.#announcedOfficialThreadIds.delete(threadId);
    this.#roleCompactions.delete(threadId);
    await this.#officialRuntimeScope.owner.roleReplay?.forget(threadId);
    this.#groups.forgetThread(threadId);
    await this.#runSectionOperation(async () => {
      const id = hostThreadIdSchema.parse(threadId);
      await uiCardsBridge.cleanupDeletedThreadPersistence({
        threadId,
        repository: this.#repository,
        uiCards: this.#uiCardsHost.service,
        diagnose: (error) => this.#diagnose(error),
      });
      try {
        await this.#repository.removeThreadTreePlacementsForThread?.(id);
      } catch (error) {
        this.#diagnose(error);
      }
    });
    this.#treeWatch.forget(threadId);
    this.#clearDelegatedActivity(threadId);
    this.#delegationChildMembership.delete(threadId);
    this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
  }

  #takeConsoleReply(value: JsonValue): boolean {
    if (!isRecord(value) || typeof value.id !== "string") return false;
    const reply = this.#consoleReplies.get(value.id);
    if (!reply) return value.id.startsWith(this.#consoleRequestPrefix);
    this.#consoleReplies.delete(value.id);
    reply(value);
    return true;
  }

  /**
   * Runs one console request through the same handling as Codex Desktop's
   * settings requests. Only {@link CONSOLE_HOST_METHODS} are accepted.
   */
  async handleConsoleRequest(
    method: string,
    params: unknown,
    timeoutMs = CONSOLE_REQUEST_TIMEOUT_MS,
  ): Promise<ConsoleHostReply> {
    if (isHostExtensionManagementMethod(method))
      return handleHostExtensionRequest(this.hostExtensions, method, params);
    if (!isConsoleHostMethod(method)) {
      return { error: { code: -32601, message: `${method} is not available to the console` } };
    }
    if (this.#closeRequested || this.#desktopInputEnded) {
      return { error: { code: -32090, message: "Codex Desktop is closing" } };
    }
    if (method === CONSOLE_REMOTE_CONNECTIONS_METHOD) {
      return requestDesktopRemoteConnections(this.#options.environment ?? process.env, params);
    }
    if (method === REMOTE_SSH_SETUP_METHOD) timeoutMs = Math.max(timeoutMs, 330_000);
    const installationTimeout = harnessInstallationRequestTimeoutMs(method, params);
    if (installationTimeout !== undefined) timeoutMs = Math.max(timeoutMs, installationTimeout);
    return this.#handleControlRequest(method, params, timeoutMs);
  }

  async #handleControlRequest(
    method: string,
    params: unknown,
    timeoutMs = CONSOLE_REQUEST_TIMEOUT_MS,
    origin: "console" | "client" = "console",
    signal?: AbortSignal,
  ): Promise<ConsoleHostReply> {
    if (this.#closeRequested || this.#desktopInputEnded)
      return { error: { code: -32090, message: "Codex Desktop is closing" } };
    const parsed = jsonRpcRequestSchema.safeParse({
      id: `${origin === "client" ? this.#clientRequestPrefix : this.#consoleRequestPrefix}${++this.#nextConsoleRequest}`,
      method,
      params: params ?? {},
    });
    if (!parsed.success) return { error: { code: -32602, message: "Invalid console request" } };
    const request = parsed.data;
    const id = String(request.id);
    let abort!: ReturnType<typeof createControlRequestAbort>;
    const reply = new Promise<JsonValue>((resolve) => {
      this.#consoleReplies.set(id, resolve);
      abort = createControlRequestAbort(timeoutMs, signal, () =>
        resolve({ id, error: { code: -32093, message: "The Host did not answer in time" } }),
      );
    });
    const requestThreadId =
      isRecord(request.params) && typeof request.params.threadId === "string"
        ? request.params.threadId
        : undefined;
    if (method === "thread/unarchive" && requestThreadId) {
      this.#externalRuntime.idleRelease.cancelArchivedRelease(requestThreadId);
    }
    const queuedThreadId = serializedThreadMethods.has(method) ? requestThreadId : undefined;
    const passiveInspectThreadId = isPassiveThreadInspectMethod(method)
      ? requestThreadId
      : undefined;
    const handle = () =>
      this.#guardReply(request, () =>
        this.#handleDesktopRequest(
          request,
          Buffer.from(JSON.stringify(request)),
          origin,
          abort.signal,
        ),
      );
    // Serialize deletion with Turn admission and configuration writes from either client.
    this.#dispatchDesktopRequest(() =>
      queuedThreadId
        ? this.#desktopRequests.run(queuedThreadId, () =>
            this.#externalRuntime.idleRelease.runOperation(queuedThreadId, handle),
          )
        : passiveInspectThreadId
          ? this.#externalRuntime.idleRelease.runOperation(passiveInspectThreadId, handle, {
              touch: false,
            })
          : handle(),
    );
    try {
      const isInstallationMethod =
        method === HARNESS_INSTALLATION_METHOD ||
        method === HARNESS_INSTALLATION_START_METHOD ||
        method === HARNESS_INSTALLATION_STATUS_METHOD;
      const consoleReply = toConsoleHostReply(await reply, {
        includeErrorData: isArtifactsMethod(method) || isInstallationMethod,
      });
      if (
        isInstallationMethod &&
        "error" in consoleReply &&
        consoleReply.error.data !== undefined
      ) {
        const parsedErrorData = harnessInstallationErrorDetailsSchema.safeParse(
          consoleReply.error.data,
        );
        if (parsedErrorData.success) {
          const details: Record<string, JsonValue> = {};
          if (parsedErrorData.data.reason !== undefined) {
            details.reason = parsedErrorData.data.reason;
          }
          if (parsedErrorData.data.detail !== undefined) {
            details.detail = parsedErrorData.data.detail;
          }
          if (parsedErrorData.data.manualUpdateCommand !== undefined) {
            details.manualUpdateCommand = parsedErrorData.data.manualUpdateCommand;
          }
          if (Object.keys(details).length > 0) {
            return { error: { ...consoleReply.error, data: details } };
          }
        }
        const { data: _discarded, ...rest } = consoleReply.error;
        return { error: rest };
      }
      return consoleReply;
    } finally {
      abort.dispose();
      this.#consoleReplies.delete(id);
    }
  }

  /** Public client operations stay on this owner and never fall through to official Codex. */
  handleClientRequest(
    method: string,
    input: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ConsoleHostReply> {
    if (this.#updateShutdown.isAdmissionClosed() && isNewTaskAdmissionMethod(method, input))
      return Promise.resolve({ error: { code: -32090, message: "CodexHost is stopping" } });
    if (method === "turn/start" && isRecord(input) && typeof input.threadId === "string")
      this.#updateRecovery?.noteExternalTurnStart(input.threadId);
    if (isHostExtensionManagementMethod(method))
      return handleHostExtensionRequest(this.hostExtensions, method, input);
    if (isProductTelemetryMethod(method))
      return handleProductTelemetryClientRequest(this.#options.productTelemetry, method, input);
    return this.#client.handleClientRequest(method, input, options);
  }

  /** Absolute, bounded state; capture fields and delivery cursor without yielding.
   * Notifications are invalidations, not text deltas to replay over this snapshot.
   */
  clientSnapshot(
    threadId: string,
    options: ClientSnapshotOptions = {},
  ): Promise<ClientThreadSnapshot> {
    return this.#client.clientSnapshot(threadId, options);
  }

  followNativeThread(threadId: string): (() => void) | undefined {
    return this.#nativeIdleRelease?.follow(threadId);
  }

  respondClient(input: ClientChannelResponse): Promise<{ resolved: boolean }> {
    return this.#client.respondClient(input);
  }

  #activeExtensionActivityThreadIds(): string[] {
    const ids = new Set<string>();
    if (this.#options.externalOnly) {
      for (const id of this.#activeOfficialThreadIds()) ids.add(id);
      for (const id of this.#activeOfficialTurns.keys()) ids.add(id);
      for (const { threadId } of this.#pendingOfficialTurnStarts.values()) ids.add(threadId);
      for (const id of this.#client.pendingNativeInteractionThreadIds()) ids.add(id);
    }
    for (const thread of this.#externalRuntime.values()) {
      if (thread.running || thread.activeTurnId !== null || thread.admittingTurnId !== null)
        ids.add(thread.id);
    }
    for (const { thread } of this.#pendingDesktopApprovals.values()) ids.add(thread.id);
    for (const { thread } of this.#pendingDesktopQuestions.values()) ids.add(thread.id);
    for (const { thread } of this.#questions.clientQuestions().values()) ids.add(thread.id);
    for (const [id, status] of this.#subagentThreadStatuses) {
      if (status === "active") ids.add(id);
    }
    for (const id of this.#runningSubagentsByParent.keys()) ids.add(id);
    return [...ids];
  }

  #ensureExtensionActivity(): ExtensionActivity {
    if (this.#extensionActivity) return this.#extensionActivity;
    const activity = new ExtensionActivity({
      events: this.clientEvents,
      snapshot: (id) => this.#readExtensionActivitySnapshot(id),
      seedActiveThreadIds: () => this.#activeExtensionActivityThreadIds(),
      readMetadata: (id) => this.#readExtensionActivityMetadata(id),
      readUnread: (id) => this.#readExtensionActivityUnread(id),
      describeHarness: (id) => this.#describeExtensionActivityHarness(id),
      diagnose: (error) => this.#diagnose(error),
    });
    activity.start();
    this.#extensionActivity = activity;
    return activity;
  }

  #releaseExtensionActivity(): void {
    this.#extensionActivity?.close();
    this.#extensionActivity = undefined;
  }

  async #describeExtensionActivityHarness(
    id: string,
  ): Promise<{ id: string; name: string } | undefined> {
    const location = await this.#locateExternalThread(id);
    if (location.kind !== "external") return undefined;
    const harnessId = location.record.harnessId;
    return { id: harnessId, name: this.#harnessDisplayLabel(harnessId) };
  }

  async #readExtensionActivitySnapshot(id: string): Promise<ClientThreadSnapshot> {
    const location = await this.#locateExternalThread(id);
    if (location.kind === "error") throw new Error(location.error.message);
    if (location.kind === "external") {
      const runningDescendants = this.#hasRunningSubagents(id);
      if (location.thread) {
        const snapshot = await this.#client.clientSnapshot(id, { truncateToolOutput: true });
        if (runningDescendants && snapshot.thread.status.type !== "active") {
          return {
            ...snapshot,
            thread: { ...snapshot.thread, status: { type: "active", activeFlags: [] } },
          };
        }
        return snapshot;
      }
      const subagentActive =
        this.#subagentThreadStatuses.get(id) === "active" || runningDescendants;
      const parseSeconds = (value: string) => {
        const seconds = Math.floor(Date.parse(value) / 1_000);
        return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      };
      return {
        cursor: this.clientEvents.cursor,
        activeTurnId: null,
        thread: {
          id: location.record.hostThreadId,
          cwd: location.record.cwd,
          modelProvider: "codexhost",
          createdAt: parseSeconds(location.record.createdAt),
          updatedAt: parseSeconds(location.record.updatedAt),
          status: subagentActive ? { type: "active", activeFlags: [] } : { type: "idle" },
          name: location.record.title ?? null,
          turns: [],
        },
        turnsPage: { data: [], nextCursor: null },
        configuration: {},
        interactions: [],
      };
    }
    return this.#client.clientSnapshot(id, { truncateToolOutput: true });
  }

  async #readExtensionActivityMetadata(id: string): Promise<ExtensionActivityMetadata | null> {
    const location = await this.#locateExternalThread(id);
    if (location.kind === "error") return null;
    if (location.kind === "external") {
      const parseSeconds = (value: string) => {
        const seconds = Math.floor(Date.parse(value) / 1_000);
        return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
      };
      if (location.thread) {
        return {
          title:
            typeof location.thread.thread.name === "string"
              ? location.thread.thread.name
              : (location.record.title ?? ""),
          cwd: location.thread.cwd,
          updatedAt:
            typeof location.thread.thread.updatedAt === "number" &&
            Number.isFinite(location.thread.thread.updatedAt)
              ? location.thread.thread.updatedAt
              : parseSeconds(location.record.updatedAt),
        };
      }
      return {
        title: location.record.title ?? "",
        cwd: location.record.cwd,
        updatedAt: parseSeconds(location.record.updatedAt),
      };
    }
    try {
      const reply = await this.#client.nativeChannel().request("thread/read", {
        threadId: id,
        includeTurns: false,
      });
      if ("error" in reply || !isRecord(reply.result) || !isRecord(reply.result.thread)) {
        return null;
      }
      const thread = reply.result.thread;
      return {
        title: resolveThreadDisplayName({ name: thread.name }, subagentIdentity(thread)),
        cwd: typeof thread.cwd === "string" ? thread.cwd : "",
        updatedAt:
          typeof thread.updatedAt === "number" && Number.isFinite(thread.updatedAt)
            ? thread.updatedAt
            : 0,
      };
    } catch {
      return null;
    }
  }

  async #readExtensionActivityUnread(id: string): Promise<boolean | null> {
    try {
      if ((await this.#locateExternalThread(id)).kind !== "official") return null;
      const response = await this.#requestOfficial("thread/read", {
        threadId: id,
        includeTurns: false,
      });
      if (isRecord(response.error)) return null;
      const result = isRecord(response.result) ? response.result : undefined;
      if (!result || !Object.hasOwn(result, "readState")) return null;
      const readState = result.readState;
      if (readState === null) return null;
      if (
        !isRecord(readState) ||
        typeof readState.revision !== "string" ||
        !Object.hasOwn(readState, "firstUnread")
      )
        return null;
      const firstUnread = readState.firstUnread;
      if (firstUnread === null) return false;
      if (
        isRecord(firstUnread) &&
        (firstUnread.type === "threadStart" ||
          (firstUnread.type === "turn" && typeof firstUnread.turnId === "string"))
      )
        return true;
      return null;
    } catch {
      return null;
    }
  }

  async *#incomingDesktopMessages(): AsyncGenerator<{
    parsed: JsonValue;
    frame: Buffer<ArrayBufferLike> | null;
  }> {
    if (this.#directDesktopInput) {
      for await (const parsed of this.#directDesktopInput) {
        yield { parsed, frame: null };
      }
      return;
    }
    for await (const frame of readLfFrames(this.#options.desktopInput)) {
      yield { parsed: parseJsonFrame(frame), frame };
    }
  }

  async #forwardDesktop(): Promise<void> {
    for await (const { parsed, frame: rawFrame } of this.#incomingDesktopMessages()) {
      try {
        if (await this.#options.sharedThreads?.respond(parsed)) continue;
      } catch (error) {
        // An expired remote interaction must not tear down this GUI's native
        // connection or its unrelated local Sessions.
        this.#diagnose(error);
        continue;
      }
      if (isRecord(parsed) && parsed.method === "initialized" && !("id" in parsed)) {
        continue;
      }
      if (await this.#handleDesktopApprovalResponse(parsed)) continue;
      if (await this.#questions.handleDesktopResponse(parsed, this.#options.externalOnly === true))
        continue;
      if (isRecord(parsed) && isHostQuestionRequestId(parsed.id)) continue;
      const frame =
        rawFrame ??
        (this.#options.externalOnly ? EMPTY_DIRECT_FRAME : Buffer.from(JSON.stringify(parsed)));
      const requestResult = jsonRpcRequestSchema.safeParse(parsed);
      if (!requestResult.success) {
        await this.#forwardOfficialNonRequest(parsed, frame).catch(() => {
          this.#diagnose("Official notification or server reply could not be delivered");
        });
        continue;
      }
      const request = requestResult.data;
      if (request.method === "initialize") {
        try {
          const nativeGeneration =
            this.#officialRuntimeScope.gate.phase === "ready"
              ? this.#officialRuntimeScope.owner.generation
              : undefined;
          // Native exclusions are immutable after initialization. Wait for the statistics
          // phase to settle (including loader failures/timeouts), not an arbitrary race and
          // not the much larger Session plugin registry.
          void this.#waitForPlugins();
          await this.#usagePluginsReady;
          const params = requestObject(request);
          const options = this.#observedSessionUsage.requestOptions("initialize", params);
          const nativeParams = options ? { ...params, ...options } : params;
          const response = await this.#officialRuntime.initializeProtocol(nativeParams);
          if (!isRecord(response.error)) {
            this.#observedSessionUsage.initialized(nativeParams);
          }
          await this.#writer.json({ ...response, id: request.id });
          this.#nativeAccountObserver?.initialized(nativeGeneration);
          this.#scheduleSectionReconciliation();
        } catch (error) {
          await this.#writer.json(rpcError(request, -32087, errorMessage(error)));
        }
        continue;
      }
      const threadId =
        isRecord(request.params) && typeof request.params.threadId === "string"
          ? request.params.threadId
          : undefined;
      const passiveInspect = isPassiveThreadInspectMethod(request.method);
      if (request.method === "thread/unarchive" && threadId) {
        this.#externalRuntime.idleRelease.cancelArchivedRelease(threadId);
      }
      // Usage reads may wait on quota or history I/O. Track them for shutdown,
      // but do not let that optional inspection hold the Thread's routing queue.
      const sharedGroupNotification = isSharedGroupNotificationMethod(request.method);
      const queueThreadId = sharedGroupNotification
        ? undefined
        : this.#desktopRequests.routingKey(request, threadId);
      this.#dispatchDesktopRequest(() =>
        this.#desktopRequests.run(queueThreadId, () =>
          this.#externalRuntime.idleRelease.runOperation(
            sharedGroupNotification ? undefined : threadId,
            () =>
              this.#guardReply(request, () =>
                this.#handleDesktopRequest(request, frame, "desktop"),
              ),
            passiveInspect ? { touch: false } : undefined,
          ),
        ),
      );
    }
    this.#desktopInputEnded = true;
    clearTimeout(this.#sectionReconcileTimer);
    this.#externalRuntime.idleRelease.disable();
    this.#nativeIdleRelease?.disable();
    // Cancel loading and ephemeral cold-read waits before draining requests that may wait on them.
    this.#pluginLoadAbort.abort();
    this.#externalRuntime.close();
    await this.#desktopRequests.drain();
    this.#externalSteering.close();
    if (this.#drainActiveWorkOnInputEnd) await this.#waitForActiveWorkToDrain();
    await this.#closeOfficialRuntime();
  }

  /**
   * A handler failure must still answer the request; otherwise Codex Desktop waits forever.
   * Requests already answered or handed to native Codex are left alone. Work a handler detaches
   * through {@link #dispatchDesktopReply} keeps its own guard.
   */
  async #guardReply(request: JsonRpcRequest, run: () => Promise<void>): Promise<void> {
    const guard = { answered: false };
    let guards = this.#replyGuards.get(request.id);
    if (!guards) {
      guards = new Set();
      this.#replyGuards.set(request.id, guards);
    }
    guards.add(guard);
    try {
      await run();
    } catch (error) {
      this.#diagnose(error);
      if (!guard.answered) {
        await this.#writer
          .json(rpcError(request, -32603, "codexhost could not handle the request"))
          .catch((writeError: unknown) => this.#diagnose(writeError));
      }
    } finally {
      guards.delete(guard);
      if (guards.size === 0) this.#replyGuards.delete(request.id);
    }
  }

  #markDesktopRequestAnswered(id: unknown): void {
    for (const guard of this.#replyGuards.get(id) ?? []) guard.answered = true;
  }

  #noteDesktopReply(value: JsonValue): void {
    if (isRecord(value) && "id" in value && !("method" in value)) {
      this.#markDesktopRequestAnswered(value.id);
    }
  }

  /** Detaches work that answers `request`, keeping the failure fallback. */
  #dispatchDesktopReply(
    request: JsonRpcRequest,
    run: () => Promise<void>,
    threadId?: string,
  ): void {
    this.#dispatchDesktopRequest(() => this.#guardReply(request, run), threadId);
  }

  async #handleDesktopRequest(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
    origin: HostRequestOrigin,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.#closeRequested) return;
    if (request.method === desktopProjectSync.DESKTOP_PROJECT_SYNC_METHOD) {
      const list = () => this.#listDelegationNativeProjects();
      const reply = await desktopProjectSync.handleDesktopProjectSyncRequest(
        request,
        origin,
        this.#options,
        list,
      );
      await this.#writer.json(reply);
      return;
    }
    if (
      this.#updateShutdown.isAdmissionClosed() &&
      isNewTaskAdmissionMethod(request.method, request.params)
    ) {
      await this.#writer.json(rpcError(request, -32090, "CodexHost is stopping"));
      return;
    }
    // Desktop's extension create wraps the ordinary thread/start parameters.
    // Unwrap only creations owned by CodexHost.
    if (
      request.method === "thread/start" &&
      isRecord(request.params) &&
      isRecord(request.params.request)
    ) {
      const nested: JsonRpcRequest = {
        id: request.id,
        method: request.method,
        params: request.params.request,
      };
      try {
        const route = decodeCreateRoute(nested);
        const { roleSlug, config } = request.params.request;
        if (
          roleSlug !== undefined ||
          (isRecord(config) && Object.hasOwn(config, "codexhostRoleSlug")) ||
          (route && route.harnessId !== "codex")
        )
          request = nested;
      } catch (error) {
        await this.#writer.json(rpcError(request, -32602, errorMessage(error)));
        return;
      }
    }
    if (isRuntimeMaintenanceMethod(request.method)) {
      await this.#writer.json(
        await handleRuntimeMaintenanceRequest(this.#options.runtimeMaintenance, request),
      );
      return;
    }
    if (isSharedGroupNotificationMethod(request.method)) {
      await handleSharedGroupNotificationRequest(request, requestObject(request), {
        externalOnly: this.#options.externalOnly === true,
        sharedThreads: this.#options.sharedThreads,
        clearStickyReply: (threadId, options) => this.#groups.clearStickyReply(threadId, options),
        markTurnInterrupted: (threadId, turnId, options) =>
          this.#groups.markTurnInterrupted(threadId, turnId, options),
        writeJson: (msg) => this.#writer.json(msg),
      });
      return;
    }
    if (this.#options.runtimeMaintenance?.blocked) {
      await this.#writer.json(
        rpcError(request, -32090, "Remote service is updating; reconnect shortly"),
      );
      return;
    }
    if (this.#options.externalOnly && request.method === SHARED_DELEGATION_METHOD) {
      const result = await dispatchSharedDelegation(this.#delegationApi, requestObject(request));
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      return;
    }
    if (request.method === THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD) {
      await this.#writer.json(
        rpcEnvelope(request, {
          result: {
            threadReferenceContext: this.#officialRuntimeScope.owner.supportsThreadReferenceContext,
          },
        }),
      );
      return;
    }
    if (request.method === THREAD_HANDOFF_HISTORY_METHOD) {
      const parsed = threadHandoffHistoryParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        await this.#writer.json(rpcError(request, -32602, "Invalid handoff history request"));
        return;
      }
      if (this.#options.sharedThreads) {
        try {
          const shared = await this.#options.sharedThreads.route(request);
          if (shared) {
            await this.#writer.json(shared);
            return;
          }
        } catch (error) {
          await this.#writer.json(rpcError(request, -32090, errorMessage(error)));
          return;
        }
      }
      const { targetThreadId, beforeTurn } = parsed.data;
      const handoff = await this.#repository.getThreadHandoff(targetThreadId);
      if (!handoff && this.#options.sharedThreads) {
        try {
          const shared = await this.#options.sharedThreads.requestIfConnected(request.method, {
            targetThreadId,
            ...(beforeTurn !== undefined ? { beforeTurn } : {}),
          });
          if (shared) {
            await this.#writer.json({ ...shared, id: request.id });
            return;
          }
        } catch (error) {
          await this.#writer.json(rpcError(request, -32090, errorMessage(error)));
          return;
        }
      }
      if (!handoff || handoff.sourceThreadId === targetThreadId) {
        await this.#writer.json(rpcError(request, -32078, "Handoff source is unavailable"));
        return;
      }
      await this.#waitForPlugins();
      let sharedFailure: { code: number; message: string } | undefined;
      const readSource = async (input: ThreadReadInput): Promise<DelegationThreadSnapshot> => {
        if (this.#options.sharedThreads) {
          let shared: JsonObject | null;
          try {
            shared = await this.#options.sharedThreads.route({
              id: request.id,
              method: DELEGATION_READ_METHOD,
              params: {
                threadId: input.threadId,
                view: input.view,
                ...(input.from !== undefined ? { from: input.from } : {}),
                ...(input.to !== undefined ? { to: input.to } : {}),
              },
            });
          } catch (error) {
            sharedFailure ??= { code: -32090, message: errorMessage(error) };
            throw error;
          }
          if (shared) {
            if (isRecord(shared.error)) {
              const failure = {
                code: typeof shared.error.code === "number" ? shared.error.code : -32090,
                message:
                  typeof shared.error.message === "string"
                    ? shared.error.message
                    : "Shared handoff source read failed",
              };
              sharedFailure ??= failure;
              throw new Error(failure.message);
            }
            if (!isRecord(shared.result)) {
              throw new Error("Invalid shared handoff source response");
            }
            return shared.result as unknown as DelegationThreadSnapshot;
          }
        }
        return this.#delegationCoordinator.read(input);
      };
      const readHandoff = async (threadId: HostThreadId) => {
        const local = await this.#repository.getThreadHandoff(threadId);
        if (local || !this.#options.sharedThreads) return local;
        try {
          return await this.#options.sharedThreads.readThreadHandoff(threadId);
        } catch (error) {
          sharedFailure ??= { code: -32090, message: errorMessage(error) };
          throw error;
        }
      };
      let page: JsonValue;
      try {
        page = jsonValueSchema.parse(
          await readThreadHandoffHistoryPage(handoff, beforeTurn, readSource, readHandoff),
        );
      } catch (error) {
        if (sharedFailure) {
          await this.#writer.json(rpcError(request, sharedFailure.code, sharedFailure.message));
          return;
        }
        throw error;
      }
      await this.#writer.json(rpcEnvelope(request, { result: page }));
      return;
    }
    if (request.method === DELEGATION_READ_METHOD) {
      const parsed = delegationReadParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        await this.#writer.json(rpcError(request, -32602, "Invalid Thread read request"));
        return;
      }
      const shared = await this.#options.sharedThreads?.route(request);
      if (shared) {
        await this.#writer.json(shared);
        return;
      }
      await this.#waitForPlugins();
      const result = await this.#delegationCoordinator.read({
        threadId: parsed.data.threadId,
        view: parsed.data.view,
        ...(parsed.data.from !== undefined ? { from: parsed.data.from } : {}),
        ...(parsed.data.to !== undefined ? { to: parsed.data.to } : {}),
      });
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      return;
    }
    if (request.method === THREAD_CATALOG_READ_METHOD) {
      this.#dispatchDesktopReply(request, () => this.#readThreadCatalog(request));
      return;
    }
    if (
      request.method === SHARED_THREAD_LIST_METHOD ||
      request.method === SHARED_THREAD_OWNERSHIP_METHOD
    ) {
      if (!this.#options.externalOnly) {
        await this.#writer.json(rpcError(request, -32601, "Not a shared Thread Host"));
        return;
      }
      this.#dispatchDesktopReply(request, async () => {
        if (request.method === SHARED_THREAD_OWNERSHIP_METHOD) {
          await this.#listThreadOwnership(request, true);
          return;
        }
        let query: DecodedThreadListRequest | null;
        try {
          query = decodeThreadListRequest({
            id: request.id,
            method: "thread/list",
            params: requestObject(request),
          });
          if (!query?.supportsExternal || query.sortKey === "section_position")
            throw new Error("Invalid shared Thread list query");
        } catch (error) {
          await this.#writer.json(rpcError(request, -32602, errorMessage(error)));
          return;
        }
        await this.#listThreads(request, query, origin, true);
      });
      return;
    }
    if (this.#options.externalOnly && request.method === "codexhost/shared-threads/placements") {
      if (requestObject(request).requireComplete === true) {
        try {
          const [local, shared] = await Promise.all([
            this.#repository.listSectionPlacements(),
            this.#options.sharedThreads?.placements(true) ?? [],
          ]);
          await this.#writer.json(
            rpcEnvelope(request, {
              result: { placements: jsonValueSchema.parse([...local, ...shared]) },
            }),
          );
        } catch (error) {
          this.#diagnose(error);
          await this.#writer.json(
            rpcError(request, -32078, "Complete section placements are unavailable"),
          );
        }
        return;
      }
      await this.#writer.json(
        rpcEnvelope(request, {
          result: jsonValueSchema.parse(
            this.#sectionDefinitions.project(await this.#repository.listSectionPlacements()),
          ),
        }),
      );
      return;
    }
    if (this.#options.externalOnly && request.method === SHARED_SECTIONS_RECONCILE_METHOD) {
      await this.#runSectionOperation(async () => {
        const syncPending = await this.#reconcileSectionPlacements({
          readOnly: requestObject(request).readOnly === true,
          refreshEmpty: true,
        });
        await this.#publishSectionsChanged();
        await this.#writer.json(rpcEnvelope(request, { result: { syncPending } }));
      });
      return;
    }
    const sectionMethod = request.method;
    const sectionOperation = sectionMethod.startsWith("threadSection/")
      ? sectionMethod.slice("threadSection/".length)
      : sectionMethod.startsWith("codexhost/thread/sections/")
        ? sectionMethod.slice("codexhost/thread/sections/".length)
        : undefined;
    if (
      sectionOperation === "create" ||
      sectionOperation === "update" ||
      sectionOperation === "delete"
    ) {
      this.#dispatchDesktopReply(request, () =>
        this.#handleSectionMutation(request, sectionOperation),
      );
      return;
    }
    if (sectionMethod === "codexhost/thread/sections/move") {
      this.#dispatchDesktopReply(request, () => this.#handleCustomSectionMove(request));
      return;
    }
    let role: AgentRole | undefined;
    let inheritedRoleModel = false;
    let externalDesktopRoleParams: JsonObject | undefined;
    if (request.method === "thread/start" && isRecord(request.params)) {
      let params = request.params as JsonObject;
      const config = params.config;
      // Desktop forwards the draft binding through its native creation config.
      const fromDesktopDraft = isRecord(config) && Object.hasOwn(config, "codexhostRoleSlug");
      if (fromDesktopDraft) {
        const { codexhostRoleSlug, ...nativeConfig } = config;
        params = { ...params, config: nativeConfig, roleSlug: codexhostRoleSlug ?? null };
      }
      if (params.roleSlug !== undefined) {
        const slug = roleSlugSchema.safeParse(params.roleSlug);
        if (!slug.success) {
          await this.#writer.json(rpcError(request, -32602, "Invalid Role slug"));
          return;
        }
        role = (await this.#roles.get(slug.data)) ?? undefined;
        if (!role) {
          await this.#writer.json(rpcError(request, -32078, `Role '${slug.data}' was not found`));
          return;
        }
        try {
          if (fromDesktopDraft) {
            const route = decodeCreateRoute(request);
            if ((route?.harnessId ?? "codex") !== role.harnessId) {
              await this.#writer.json(
                rpcError(request, -32078, `Role '${slug.data}' uses a different Harness`),
              );
              return;
            }
            if (role.harnessId !== "codex") {
              // The shared owner interprets the original draft selection.
              externalDesktopRoleParams = request.params as JsonObject;
            }
            // Desktop already resolved the draft configuration, including native defaults.
            request.params = params;
          } else {
            const route = decodeCreateRoute(request);
            inheritedRoleModel =
              !!role.model &&
              (route && route.harnessId !== "codex"
                ? !route.model && route.harnessId === role.harnessId
                : params.model == null);
            request.params = roleThreadParams(request, params, role);
          }
        } catch (error) {
          await this.#writer.json(rpcError(request, -32602, errorMessage(error)));
          return;
        }
      }
    }
    if (
      this.#options.sharedThreads &&
      (request.method.startsWith("thread/") ||
        request.method.startsWith("turn/") ||
        request.method.startsWith("codexhost/thread/") ||
        request.method.startsWith("codexhost/harness/") ||
        request.method === RELATED_THREADS_HOST_READ_METHOD ||
        this.#options.sharedThreads.handlesControl(request.method))
    ) {
      try {
        const shared = this.#options.sharedThreads;
        const ownerMove =
          !this.#options.externalOnly &&
          shared.options.delegateCreates &&
          (request.method === "thread/section/move" ||
            request.method === "codexhost/thread/pins/set" ||
            request.method === "codexhost/thread/pins/reorder");
        const reply = ownerMove
          ? await shared.routeSectionWrite(request, async (threadId) => {
              return (
                (await this.#locateExternalThread(threadId)).kind === "official" &&
                (await this.#hasLocalNativeThread(threadId))
              );
            })
          : await shared.route(
              externalDesktopRoleParams
                ? { id: request.id, method: request.method, params: externalDesktopRoleParams }
                : request,
            );
        if (reply) {
          await this.#writer.json(reply);
          return;
        }
      } catch (error) {
        await this.#writer.json(rpcError(request, -32090, errorMessage(error)));
        return;
      }
    }
    if (request.method === SKILLS_LIST_METHOD && this.#skills) {
      await handleSkillsList(request, this.#skills, {
        locate: (threadId) => this.#locateExternalThread(threadId),
        write: (value) => this.#writer.json(value),
      });
      return;
    }
    if (this.#options.externalOnly && !isExternalOnlyDesktopMethod(request.method)) {
      await this.#writer.json(
        rpcError(request, -32601, "Method is unavailable on the shared Thread service"),
      );
      return;
    }
    if (this.#externalPrewarms.observe(request)) {
      await this.#writer.json(
        rpcError(request, -32075, "External prewarm close was not confirmed"),
      );
      return;
    }
    if (request.method === THREAD_PREWARM_DISCARD_METHOD) {
      const parsed = threadPrewarmDiscardParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        await this.#writer.json(rpcError(request, -32602, "Invalid prewarm discard request"));
        return;
      }
      try {
        const discarded = await this.#discardExternalPrewarm(parsed.data.threadId);
        await this.#writer.json(rpcEnvelope(request, { result: { discarded } }));
      } catch (error) {
        this.#diagnose(error);
        await this.#writer.json(rpcError(request, -32075, "External prewarm could not close"));
      }
      return;
    }
    if (await this.#treeWatch.handle(request)) return;
    if (await this.#desktopControl.handle(request, origin, signal)) return;
    if (request.method === "codexhost/thread/tree/read") {
      this.#dispatchDesktopReply(request, async () => {
        await this.#waitForPlugins();
        await this.#writer.json(await this.#handleThreadTreeRead(request));
      });
      return;
    }
    if (request.method === THREAD_TREE_ATTACH_METHOD) {
      this.#dispatchDesktopReply(request, async () => {
        await this.#waitForPlugins();
        await this.#writer.json(await this.#handleThreadTreeAttach(request));
      });
      return;
    }

    if (request.method === THREAD_TREE_DETACH_METHOD) {
      this.#dispatchDesktopReply(request, async () => {
        await this.#waitForPlugins();
        await this.#writer.json(await this.#handleThreadTreeDetach(request));
      });
      return;
    }

    if (
      request.method === "codexhost/thread/pins/list" ||
      request.method === "codexhost/thread/pins/set" ||
      request.method === "codexhost/thread/pins/reorder"
    ) {
      this.#dispatchDesktopReply(request, () => this.#handleThreadPins(request));
      return;
    }
    if (request.method === "codexhost/thread/sections/list") {
      this.#dispatchDesktopReply(request, async () => {
        try {
          const requestOfficial = (method: string, params: JsonObject) =>
            this.#requestOfficial(method, params);
          const { definitions, officialAvailable, officialSectionIds } =
            await this.#runSectionOperation(async () => {
              const available = await this.#readAvailableSectionDefinitions();
              if (available.officialAvailable) {
                this.#sectionDefinitions.replace(available.definitions);
              }
              return available;
            });
          const params = isRecord(request.params) ? request.params : {};
          const supportsSections = params[THREAD_SECTION_CAPABILITY] === true;
          const requireComplete = params.requireComplete === true;
          const capability = supportsSections ? { [THREAD_SECTION_CAPABILITY]: true } : {};
          const officialStatus = officialAvailable ? {} : { officialUnavailable: true as const };
          const sections = [...definitions.values()]
            .filter((section) => section.id !== PINNED_THREAD_SECTION_ID)
            .map((section) =>
              supportsSections ? section : { id: section.id, name: section.name },
            );
          if (sections.length === 0) {
            await this.#writer.json(
              rpcEnvelope(request, { result: { ...capability, ...officialStatus, sections } }),
            );
            return;
          }
          const query = decodeThreadListRequest({
            id: request.id,
            method: "thread/list",
            params: { archived: false, sortKey: "updated_at", sortDirection: "desc" },
          });
          if (!query) throw new Error("Section Thread list query could not be decoded");
          const [{ placements, externalRows, complete }, sidebar] = await Promise.all([
            this.#sectionThreadCatalog(
              query,
              requireComplete ? "complete" : "native-fallback",
              officialAvailable ? definitions : "official-unavailable",
            ),
            this.#readListSidebarContext(),
          ]);
          const placementsBySection = new Map<string, StoredSectionPlacementV1[]>();
          for (const placement of placements) {
            const inSection = placementsBySection.get(placement.section.id);
            if (inSection) inSection.push(placement);
            else placementsBySection.set(placement.section.id, [placement]);
          }
          const sectionRows = await Promise.all(
            sections.map(async (section) => {
              const officialRows =
                officialAvailable && officialSectionIds.has(section.id)
                  ? sidebar.attachOfficial(
                      await listAllOfficialRows(
                        requestOfficial,
                        {
                          sectionId: section.id,
                          sortDirection: "asc",
                          sortKey: "section_position",
                          modelProviders: [],
                          useStateDbOnly: true,
                        },
                        true,
                      ),
                    )
                  : [];
              const inSection = placementsBySection.get(section.id);
              if (!inSection) return { ...section, threads: officialRows };
              const rows = new Map(officialRows.map((row) => [String(row.id), row]));
              const order = mergeSectionOrder([...rows.keys()], inSection);
              for (const { hostThreadId } of inSection) {
                const row = externalRows.get(hostThreadId);
                if (row) rows.set(hostThreadId, row);
                else rows.delete(hostThreadId);
              }
              return { ...section, threads: order.flatMap((id) => rows.get(id) ?? []) };
            }),
          );
          await this.#writer.json(
            rpcEnvelope(request, {
              result: {
                ...capability,
                ...officialStatus,
                ...(supportsSections && !complete ? { complete } : {}),
                sections: sectionRows,
              },
            }),
          );
        } catch (error) {
          this.#diagnose(errorMessage(error));
          await this.#writer.json(
            rpcError(request, -32081, "Native Thread sections are unavailable"),
          );
        }
      });
      return;
    }
    if (await this.#threadRouting.handle(request, frame, origin, role, inheritedRoleModel)) return;
    if (role) {
      const selectedRole = role;
      this.#dispatchDesktopReply(request, () =>
        this.#startOfficialRoleThread(request, selectedRole, origin),
      );
      return;
    }
    if (isWorktreeDesktopMethod(request.method)) {
      this.#dispatchDesktopReply(request, async () => {
        try {
          const reply = await this.handleClientRequest(request.method, request.params);
          await this.#writer.json(
            "error" in reply
              ? rpcEnvelope(request, { error: reply.error })
              : rpcEnvelope(request, { result: reply.result }),
          );
        } catch (error) {
          await this.#writer.json(rpcError(request, -32090, errorMessage(error)));
        }
      });
      return;
    }
    await this.#forwardOfficialRequest(
      request,
      await this.#rewriteOfficialDelegationMentions(request, frame),
    );
  }

  /**
   * Native Codex Turns: turn `#` delegation chips into an explicit Skill-backed request,
   * and attach the managed delegation Skill (without altering user text or mention items)
   * when a `thread://` reference points to a known external Harness Thread.
   */
  async #rewriteOfficialDelegationMentions(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
  ): Promise<Buffer<ArrayBufferLike>> {
    if (!isRecord(request.params)) return frame;
    const params = await this.#rewriteOfficialDelegationParams(
      request.method,
      request.params as JsonObject,
    );
    return params ? encodeJsonFrame({ ...(request as unknown as JsonObject), params }) : frame;
  }

  async #rewriteOfficialDelegationParams(
    method: string,
    params: JsonObject,
  ): Promise<JsonObject | null> {
    if (
      method !== "turn/start" &&
      method !== "turn/steer" &&
      method !== "thread/queue/add" &&
      method !== "thread/queue/update"
    )
      return null;
    if (!Array.isArray(params.input)) return null;
    const input = params.input;
    const texts = input.flatMap((item) =>
      isRecord(item) && typeof item.text === "string" ? [item.text] : [],
    );
    const hasDelegationMention = texts.some((text) =>
      [
        DELEGATION_MENTION_PATH_PREFIX,
        REMOTE_DELEGATION_MENTION_PATH_PREFIX,
        ROLE_DELEGATION_MENTION_PATH_PREFIX,
      ].some((prefix) => text.includes(prefix)),
    );
    const threadReferences = extractThreadReferencesFromInput(input);
    if (!hasDelegationMention && threadReferences.length === 0) return null;

    let cachedSkill: DelegationSkillReference | null | undefined;
    const readSkill = async (): Promise<DelegationSkillReference | null> => {
      if (cachedSkill === undefined) {
        cachedSkill = await managedDelegationSkillReference(
          this.#options.environment ? { environment: this.#options.environment } : {},
        );
      }
      return cachedSkill;
    };

    let rewritten = hasDelegationMention
      ? rewriteDelegationMentionInput(input, await readSkill(), await this.#roleDescriptions(texts))
      : null;
    const currentInput = rewritten ?? input;
    if (
      threadReferences.length > 0 &&
      (await this.#referencesKnownExternalThread(method, params, threadReferences))
    ) {
      const withSkill = attachDelegationSkillInput(currentInput, await readSkill());
      if (withSkill) rewritten = withSkill;
    }
    return rewritten ? { ...params, input: rewritten } : null;
  }

  #roleDescriptions(texts: readonly string[]) {
    return roleDescriptionResolver(texts, (slug) => this.#roles.get(slug));
  }

  async #rewriteExternalDelegationMentions(text: string): Promise<string> {
    return rewriteDelegationMentionText(text, await this.#roleDescriptions([text]));
  }

  async #referencesKnownExternalThread(
    method: "turn/start" | "turn/steer" | "thread/queue/add" | "thread/queue/update",
    params: Record<string, unknown>,
    references: readonly ThreadReferenceTarget[],
  ): Promise<boolean> {
    // Only an active Turn's verified execution host can carry over to context-free steering;
    // a context-free turn/start never guesses a remote SSH Host identity.
    const sourceHostId =
      threadReferenceSourceHost(params) ??
      (method === "turn/steer" && typeof params.threadId === "string"
        ? this.#officialRuntimeScope.owner.executionHostId(params.threadId)
        : undefined);
    const candidateIds: string[] = [];
    const seen = new Set<string>();
    for (const ref of references) {
      const matchesHost =
        ref.hostId === undefined ||
        ref.hostId === "local" ||
        (sourceHostId !== undefined && ref.hostId === sourceHostId);
      if (!matchesHost || seen.has(ref.threadId)) continue;
      seen.add(ref.threadId);
      candidateIds.push(ref.threadId);
    }
    if (candidateIds.length === 0) return false;
    return this.#hasKnownExternalThread(candidateIds);
  }

  async #hasKnownExternalThread(threadIds: readonly string[]): Promise<boolean> {
    const remaining: string[] = [];
    for (const threadId of threadIds) {
      if (this.#externalRuntime.get(threadId) !== undefined) return true;
      if (this.#options.sharedThreads?.knowsTreeOwner(threadId)) return true;
      remaining.push(threadId);
    }
    for (const threadId of remaining) {
      try {
        const record = await this.#repository.find(threadId);
        if (record !== null && record.harnessId !== "codex") return true;
      } catch {
        // Best-effort lookup: never block or fail a native Codex Turn.
      }
    }
    const shared = this.#options.sharedThreads;
    if (!shared) return false;
    const owners = await withOptionalTimeout(
      shared.ownership(remaining),
      EXTERNAL_THREAD_REF_SHARED_LOOKUP_TIMEOUT_MS,
    );
    return owners !== null && owners.size > 0;
  }

  async #forwardOfficialNonRequest(
    value: JsonValue,
    frame: Buffer<ArrayBufferLike>,
  ): Promise<void> {
    if (this.#options.externalOnly) return;
    const response = isRecord(value) ? value : null;
    if (
      response &&
      typeof response.method !== "string" &&
      (typeof response.id === "string" || typeof response.id === "number")
    ) {
      // A reply to a server request this Host is not waiting for any more: it
      // was answered already, or its Turn, backend generation, or Runtime is
      // gone. It cannot be delivered, and it must never reach a new process.
      const replied = await this.#replyToOfficialServerRequest(response.id, response);
      if (!replied) this.#diagnose("Discarded an official server reply with no pending request");
      return;
    }
    await this.#officialRuntime.sendFrame(frame);
  }

  /**
   * Replies to one official server request the Desktop client saw, using the
   * request ID the native side knows, and retires that reply route. Returns
   * false when the route is gone, so a caller reports a stale request instead
   * of guessing where it belongs.
   */
  async #replyToOfficialServerRequest(
    requestId: string | number,
    response: JsonObject,
  ): Promise<boolean> {
    const original = this.#officialServerRequests.get(requestId);
    if (original === undefined) return false;
    const threadId = this.#officialBlockingRequests.get(requestId);
    this.#officialServerRequests.delete(requestId);
    this.#officialBlockingRequests.delete(requestId);
    this.#officialPendingInteractionKinds.delete(requestId);
    if (threadId !== undefined) this.#syncOfficialDelegatedActivity(threadId);
    this.#treeWatch.resolveOfficial(original);
    await this.#officialRuntime.send({ ...response, id: original });
    return true;
  }

  async #notifyGroupDirectInput(
    threadId: string,
    options?: { readonly steerActiveTurn?: boolean; readonly turnId?: string },
  ): Promise<void> {
    this.#groups.clearStickyReply(threadId, options);
    const shared = this.#options.sharedThreads;
    if (!shared?.options.delegateCreates) return;
    await shared.notifyGroupDirectInput(threadId, options);
  }

  async #notifyGroupTurnInterrupted(threadId: string, turnId?: string): Promise<void> {
    this.#groups.markTurnInterrupted(threadId, turnId);
    const shared = this.#options.sharedThreads;
    if (!shared?.options.delegateCreates) return;
    await shared.notifyGroupTurnInterrupted(threadId, turnId);
  }

  async #forwardOfficialRequest(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
  ): Promise<void> {
    if (this.#options.externalOnly) {
      await this.#writer.json(
        rpcError(request, -32601, "Shared Thread service only handles external Harness Threads"),
      );
      return;
    }
    try {
      // Optional plugin-owned notification subscription options. Never wait for plugin startup
      // here: enhancement must not delay native commands or interrupt handling.
      const options = isRecord(request.params)
        ? this.#observedSessionUsage.requestOptions(request.method, request.params)
        : null;
      let roleReceipt: RoleInsertion | undefined;
      let normalizedParams = normalizeDesktopMcp(request.method, request.params);
      if (normalizedParams) {
        const cwd =
          isRecord(request.params) && typeof request.params.cwd === "string" && request.params.cwd
            ? request.params.cwd
            : undefined;
        const configResponse = await this.#requestOfficial("config/read", {
          includeLayers: false,
          ...(cwd ? { cwd } : {}),
        }).catch(() => undefined);
        const configuredServers = configuredMcpServerNames(configResponse);
        if (configuredServers) {
          normalizedParams = normalizeDesktopMcp(request.method, request.params, configuredServers);
        }
      }
      if (options || normalizedParams) {
        const original = parseJsonFrame(frame);
        if (isRecord(original))
          frame = encodeJsonFrame({
            ...original,
            params: {
              ...(normalizedParams ?? (isRecord(original.params) ? original.params : {})),
              ...options,
            },
          });
      }
      if (request.method === "thread/resume" && isRecord(request.params)) {
        const outcome = await resumeUnmaterializedOfficialRoleThread({
          params: request.params as JsonObject,
          generation: this.#officialRuntimeScope.owner.generation,
          cache: this.#unmaterializedOfficialRoleThreads,
          resume: (params) => this.#requestOfficial("thread/resume", params),
        });
        if (outcome) {
          await this.#writer.json(rpcEnvelope(request, outcome));
          this.#markDesktopRequestAnswered(request.id);
          return;
        }
      }
      if (request.method === "turn/start") {
        this.#options.productTelemetry?.recordHarness("codex");
        if (isRecord(request.params) && typeof request.params.threadId === "string") {
          this.#updateRecovery?.noteExternalTurnStart(request.params.threadId);
          this.#unmaterializedOfficialRoleThreads.delete(request.params.threadId);
          const currentFrame = parseJsonFrame(frame);
          const currentParams =
            isRecord(currentFrame) && isRecord(currentFrame.params)
              ? (currentFrame.params as JsonObject)
              : (request.params as JsonObject);
          const preparedRole = await this.#prepareOfficialRoleTurn(request.method, currentParams);
          if (preparedRole?.params && isRecord(currentFrame)) {
            roleReceipt = preparedRole.receipt;
            frame = encodeJsonFrame({ ...currentFrame, params: preparedRole.params });
          }
          if (preparedRole) {
            const pending = this.#pendingOfficialTurnStarts.get(request.id);
            if (pending) {
              pending.roleCompaction = {
                threadId: preparedRole.threadId,
                token: preparedRole.token,
              };
            }
          }
        }
      }
      if (
        isOfficialDirectInputMethod(request.method) &&
        isRecord(request.params) &&
        typeof request.params.threadId === "string"
      ) {
        const expectedTurnId =
          request.method === "turn/steer" && typeof request.params.expectedTurnId === "string"
            ? request.params.expectedTurnId
            : undefined;
        await this.#notifyGroupDirectInput(
          request.params.threadId,
          request.method === "turn/steer"
            ? {
                steerActiveTurn: true,
                ...(expectedTurnId !== undefined ? { turnId: expectedTurnId } : {}),
              }
            : undefined,
        );
      }
      if (
        request.method === "turn/interrupt" &&
        isRecord(request.params) &&
        typeof request.params.threadId === "string"
      ) {
        await this.#notifyGroupTurnInterrupted(
          request.params.threadId,
          typeof request.params.turnId === "string" ? request.params.turnId : undefined,
        );
      }
      if (
        request.method === "thread/delete" &&
        isRecord(request.params) &&
        typeof request.params.threadId === "string"
      ) {
        this.#unmaterializedOfficialRoleThreads.delete(request.params.threadId);
        this.#pendingOfficialDeletes.set(request.id, request.params.threadId);
      }
      await this.#officialRuntime.sendFrame(frame, roleReceipt);
      this.#markDesktopRequestAnswered(request.id);
    } catch (error) {
      this.#pendingOfficialDeletes.delete(request.id);
      if (request.method === "turn/start") {
        this.#pendingOfficialTurnStarts.delete(request.id);
        this.#signalActiveWorkChanged();
      }
      await this.#writer.json(
        error instanceof DelegationControlError
          ? rpcError(request, -32602, errorMessage(error))
          : rpcError(request, -32001, "Official request failed; retry explicitly"),
      );
    }
  }

  async #handleOfficialOutput(input: {
    accountId: string;
    frame: Buffer<ArrayBufferLike>;
    value: JsonValue;
  }): Promise<void> {
    for (const listener of this.#nativeSettingsNotifications) listener(input.value);
    this.#treeWatch.observe(input.value, true);
    if (
      isRecord(input.value) &&
      typeof input.value.method === "string" &&
      OFFICIAL_THREAD_LIST_INVALIDATING_METHODS.has(input.value.method)
    ) {
      this.#officialThreadListRemainderCache.invalidate();
    }
    if (this.#options.externalOnly) {
      this.#observeOfficialUsage(input.value, Date.now());
      await this.#observeDeletedProject(input.value);
      const beforeNativePending = this.#options.delegatedThreadActivity
        ? this.#client.pendingNativeInteractionThreadIds()
        : undefined;
      this.#client.observeNativeMessage(input.value);
      if (beforeNativePending) {
        for (const pendingThreadId of new Set([
          ...beforeNativePending,
          ...this.#client.pendingNativeInteractionThreadIds(),
        ])) {
          this.#syncOfficialDelegatedActivity(pendingThreadId);
        }
      }
      if (this.#nativeIdleRelease) {
        observeOfficialOutputForIdleRelease(this.#nativeIdleRelease, input.value);
      }
      // Native children created through Delegation still have a native owner
      // and lifecycle. Their rendering stays on the GUI's native connection.
      try {
        await this.#observeOfficialTurnLifecycle(input.value);
      } catch (error) {
        this.#diagnose(error);
      } finally {
        this.#finishOfficialTurn(input.value);
      }
      return;
    }
    const parsed = input.value;
    if (
      isRecord(parsed) &&
      parsed.method === "thread/readState/changed" &&
      isRecord(parsed.params) &&
      typeof parsed.params.threadId === "string"
    ) {
      this.clientEvents.changed(parsed.params.threadId, parsed.method);
    }
    if (isRecord(parsed) && typeof parsed.method === "string" && isRecord(parsed.params)) {
      const asyncChanged = this.#asyncQuestions.observe(parsed.method, parsed.params as JsonObject);
      if (asyncChanged && typeof parsed.params.threadId === "string") {
        this.#syncOfficialDelegatedActivity(parsed.params.threadId);
      }
    }
    const observedAtMs = Date.now();
    let forwarded: JsonValue = parsed;
    if (isRecord(parsed) && typeof parsed.method === "string" && "id" in parsed) {
      const originalId = parsed.id;
      if (typeof originalId === "string" || typeof originalId === "number") {
        const forwardedId = `codexhost:official:${++this.#nextOfficialServerRequestId}`;
        this.#officialServerRequests.set(forwardedId, originalId);
        if (OFFICIAL_BLOCKING_SERVER_REQUEST_PATTERN.test(parsed.method)) {
          const requestThreadId = officialServerRequestThreadId(parsed.params);
          if (requestThreadId !== undefined) {
            this.#officialBlockingRequests.set(forwardedId, requestThreadId);
          }
        }
        forwarded = { ...parsed, id: forwardedId };
      }
    }
    forwarded = this.#observeOfficialServerRequest(parsed, forwarded);
    const accountScopedNotification =
      isRecord(parsed) &&
      typeof parsed.method === "string" &&
      (parsed.method === "account/updated" || parsed.method.startsWith("account/rateLimits/"));
    if (accountScopedNotification) {
      if (parsed.method === "account/updated") this.#officialRateLimits.reset(input.accountId);
    }
    const rateLimitSnapshot = observeCodexRateLimitSnapshot(parsed);
    if (rateLimitSnapshot)
      this.#officialRateLimits.observeSnapshot(input.accountId, rateLimitSnapshot);
    const rateLimits = observeCodexRateLimits(parsed);
    if (rateLimits) this.#officialRateLimits.observe(input.accountId, rateLimits);
    // Owner already rejects retired generations.
    try {
      await this.#observeOfficialTurnLifecycle(parsed);
    } catch (error) {
      this.#diagnose(error);
    }
    this.#routeObservationTracker.bindOfficialResponse(parsed);
    if (forwarded === null) {
      // A resolution this Host cannot match to a request the Desktop client saw
      // is dropped, so a native request ID never reaches that client.
      this.#nativeAccountObserver?.observe(parsed);
      return;
    }
    try {
      const privateTelemetry =
        isRecord(parsed) &&
        typeof parsed.method === "string" &&
        !("id" in parsed) &&
        !this.#observedSessionUsage.shouldForwardNotification(parsed);
      if (!privateTelemetry && this.#shouldForwardSharedOfficialAnnouncement(parsed)) {
        if (forwarded === parsed) await this.#writer.frame(input.frame);
        else await this.#writer.json(forwarded);
      }
      this.#observeOfficialUsage(parsed, observedAtMs);
    } finally {
      // A start response settles only its own request, after the response reaches Desktop.
      this.#observeOfficialTurnStartResponse(parsed);
      this.#observeOfficialDeleteResponse(parsed);
      this.#finishOfficialTurn(parsed);
    }
    this.#nativeAccountObserver?.observe(parsed);
    await this.#observeDeletedProject(parsed);
  }

  #shouldForwardSharedOfficialAnnouncement(message: JsonValue): boolean {
    // A Desktop viewer can hear the same start from official Codex and the Shared Thread bridge.
    // An external-only relay must forward the bridge event even if it observes the native event.
    if (this.#options.externalOnly || !this.#options.sharedThreads) return true;
    if (!isRecord(message) || !isRecord(message.params)) return true;
    const { method, params } = message;
    if (method === "thread/closed" || method === "thread/deleted") {
      if (typeof params.threadId === "string")
        this.#announcedOfficialThreadIds.delete(params.threadId);
    } else if (method === "thread/started" && isRecord(params.thread)) {
      const { id, modelProvider } = params.thread;
      if (typeof id === "string" && modelProvider !== "codexhost") {
        if (this.#announcedOfficialThreadIds.has(id)) return false;
        this.#announcedOfficialThreadIds.add(id);
      }
    }
    return true;
  }

  async #observeDeletedProject(value: JsonValue): Promise<void> {
    const deletedProjectId = observeDeletedProject(value);
    if (deletedProjectId) {
      await this.#clearDeletedProjectAssignments(deletedProjectId).catch((error: unknown) =>
        this.#diagnose(error),
      );
    }
  }

  #observeOfficialUsage(value: JsonValue, observedAtMs: number): void {
    // Don't delay the native protocol while the plugin is loading.
    void (this.#usagePluginsReady ?? Promise.resolve())
      .then(async () => {
        const observed = this.#observedSessionUsage.observe(value, observedAtMs);
        for (const threadId of await this.#usageNotificationTargets(observed)) {
          if (this.#options.externalOnly)
            this.clientEvents.changed(threadId, THREAD_USAGE_UPDATED_METHOD);
          else
            await this.#writer.json({ method: THREAD_USAGE_UPDATED_METHOD, params: { threadId } });
        }
      })
      .catch((error: unknown) => this.#diagnose(error));
  }

  async #initializeSharedOfficial(refresh = true): Promise<void> {
    // The independent owner starts native Codex only when native metadata or
    // an explicit native Delegation needs it, not when Web merely connects.
    if (refresh) {
      const refreshing = this.#officialRuntimeScope.refreshBeforeRequest();
      if (refreshing) await refreshing;
    }
    await this.#officialRuntime.initialize();
    const generation = this.#officialRuntimeScope.owner.generation;
    if (this.#sharedUsageGeneration === generation) return;
    void this.#waitForPlugins();
    await this.#usagePluginsReady;
    const params = {
      clientInfo: { name: "codexhost-shared-threads", version: "1" },
      capabilities: { experimentalApi: true },
    };
    const nativeParams = {
      ...params,
      ...this.#observedSessionUsage.requestOptions("initialize", params),
    };
    await this.#officialRuntime.initializeProtocol(nativeParams);
    // Concurrent requests share the handshake; reset in-flight timing only once.
    if (this.#sharedUsageGeneration !== generation) {
      this.#observedSessionUsage.initialized(nativeParams);
      this.#sharedUsageGeneration = generation;
    }
  }

  #clearOfficialBlockingRequestsForThread(threadId: string): void {
    for (const [requestId, trackedThreadId] of this.#officialBlockingRequests) {
      if (trackedThreadId === threadId) {
        this.#officialBlockingRequests.delete(requestId);
        this.#officialPendingInteractionKinds.delete(requestId);
      }
    }
  }

  #finishOfficialTurn(value: JsonValue): void {
    if (!isRecord(value) || value.method !== "turn/completed" || !isRecord(value.params)) return;
    const { threadId, turn } = value.params;
    if (typeof threadId !== "string" || !isRecord(turn)) return;
    this.#clearOfficialBlockingRequestsForThread(threadId);
    // Run after output is flushed (or immediately for the non-rendering owner).
    // An old terminal must never clear a newer active Turn.
    if (this.#activeOfficialTurns.get(threadId) === turn.id)
      this.#activeOfficialTurns.delete(threadId);
    this.#signalActiveWorkChanged();
    this.#syncOfficialDelegatedActivity(threadId);
  }

  #activeOfficialThreadIds(): string[] {
    return [...this.#officialRuntimeScope.owner.activeThreadIds];
  }

  #hasActiveOfficialTurn(threadId: string): boolean {
    return this.#officialRuntimeScope.owner.hasActiveTurn(threadId);
  }

  #hasActiveOrPendingOfficialTurn(threadId: string): boolean {
    return (
      this.#activeOfficialTurns.has(threadId) ||
      this.#pendingOfficialDelegationThreads.has(threadId) ||
      [...this.#pendingOfficialTurnStarts.values()].some(
        (pending) => pending.threadId === threadId,
      ) ||
      this.#officialRuntimeScope.owner.hasPendingTurnStart(threadId) ||
      this.#hasActiveOfficialTurn(threadId)
    );
  }

  #hasLiveActiveOfficialTurn(threadId: string): boolean {
    return this.#officialRuntimeScope.owner.hasLiveActiveTurn(threadId);
  }

  #activeOfficialTurnId(threadId: string): string | undefined {
    return this.#officialRuntimeScope.owner.activeTurnId(threadId);
  }

  #liveActiveOfficialTurnId(threadId: string): string | undefined {
    return this.#hasLiveActiveOfficialTurn(threadId)
      ? this.#activeOfficialTurnId(threadId)
      : undefined;
  }

  #prepareOfficialRoleTurn(method: string, params: JsonObject) {
    return prepareOfficialRoleTurnStart({
      method,
      params,
      compactions: this.#roleCompactions,
      getSnapshot: (id) => this.#repository.getOfficialRoleSnapshot(id),
      getRole: (slug) => this.#roles.get(slug),
    });
  }

  #resolveCompactedRole(threadId: string, stored: StoredThreadRecordV1 | null | undefined) {
    return resolveCompactedExternalRole({
      threadId,
      snapshot: stored?.roleSnapshot,
      compactions: this.#roleCompactions,
      getRole: (slug) => this.#roles.get(slug),
    });
  }

  async #requestOfficial(
    method: string,
    params: JsonObject,
    refresh = true,
    beforeSend?: () => void,
    onRequestId?: (id: string) => void,
  ): Promise<JsonObject> {
    const run = async (): Promise<JsonObject> => {
      if (this.#options.externalOnly) await this.#initializeSharedOfficial(refresh);
      const options = this.#observedSessionUsage.requestOptions(method, params);
      const preparedRole = await this.#prepareOfficialRoleTurn(method, params);
      const sentParams = preparedRole?.params ?? params;
      const response = await this.#officialRuntime.request(
        method,
        options ? { ...sentParams, ...options } : sentParams,
        beforeSend,
        onRequestId,
        preparedRole?.receipt,
      );
      if (preparedRole && !isRecord(response.error)) {
        this.#roleCompactions.clear(preparedRole.threadId, preparedRole.token);
      }
      if (this.#nativeIdleRelease) {
        observeOfficialResponseForIdleRelease(
          this.#nativeIdleRelease,
          method,
          params,
          response,
          (threadId) => this.#client.observeNativeThreadUnsubscribed(threadId),
        );
      }
      return response;
    };
    const threadId = nativeThreadIdFromParams(params);
    if (this.#nativeIdleRelease && threadId) {
      return this.#nativeIdleRelease.runOperation(threadId, run, {
        touch: isNativeThreadActivityMethod(method),
      });
    }
    return run();
  }

  async #nativeThreadNeedsSubscription(threadId: string, ephemeral: boolean): Promise<boolean> {
    if (ephemeral) {
      // Ephemeral Threads support neither persisted Turn history nor queued submissions.
      const read = await this.#officialRuntime.request("thread/read", {
        threadId,
        includeTurns: false,
      });
      const thread = isRecord(read.result) ? read.result.thread : undefined;
      if (
        !isRecord(thread) ||
        thread.id !== threadId ||
        thread.ephemeral !== true ||
        !isRecord(thread.status) ||
        typeof thread.status.type !== "string"
      ) {
        throw new Error("Codex did not return the ephemeral Thread status");
      }
      return thread.status.type !== "idle" && thread.status.type !== "systemError";
    }
    // A new Thread has an anticipated rollout path before it has recoverable history.
    const turns = await this.#officialRuntime.request("thread/turns/list", {
      threadId,
      limit: 1,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    if (
      isRecord(turns.error) &&
      turns.error.code === -32600 &&
      typeof turns.error.message === "string" &&
      turns.error.message.includes("is not materialized yet")
    )
      return true;
    if (!isRecord(turns.result) || !Array.isArray(turns.result.data))
      throw new Error("Codex did not return the latest Turn");
    const latest = turns.result.data[0];
    if (!isRecord(latest)) return false;
    if (latest.status === "inProgress" || latest.status === "running") return true;
    if (nativeQueuePauseReason(latest.status) === null) return false;
    const queue = await this.#officialRuntime.request("thread/queue/list", { threadId, limit: 1 });
    if (!isRecord(queue.result) || !Array.isArray(queue.result.data))
      throw new Error("Codex did not return the Thread queue");
    return queue.result.data.length > 0;
  }

  async #requestClientNative(
    method: string,
    params: JsonObject,
    onRequestId?: (id: string | number) => void,
    beforeSend?: () => void,
  ): Promise<ConsoleHostReply> {
    try {
      if (method === "turn/interrupt" && typeof params.threadId === "string") {
        await this.#notifyGroupTurnInterrupted(
          params.threadId,
          typeof params.turnId === "string" ? params.turnId : undefined,
        );
      }
      if (
        method === "turn/start" &&
        typeof params.threadId === "string" &&
        typeof params.clientUserMessageId === "string" &&
        params.clientUserMessageId.startsWith(GROUP_WAKE_MESSAGE_PREFIX)
      ) {
        try {
          await this.#verifyGroupRole(params.threadId);
        } catch (error) {
          const code =
            error instanceof DelegationControlError && error.code === "CONFLICT"
              ? PEER_GROUP_ROLE_CONFLICT
              : PEER_GROUP_ROLE_CHECK_FAILED;
          return { error: { code, message: errorMessage(error) } };
        }
      }
      const rewritten = await this.#rewriteOfficialDelegationParams(method, params);
      const response = await this.#requestOfficial(
        method,
        rewritten ?? params,
        false,
        beforeSend,
        onRequestId,
      );
      if (isRecord(response.error)) {
        return {
          error: {
            code: typeof response.error.code === "number" ? response.error.code : -32603,
            message:
              typeof response.error.message === "string"
                ? response.error.message
                : "Native Codex request failed",
          },
        };
      }
      return { result: (response.result ?? null) as JsonValue };
    } catch (error) {
      if (error instanceof OfficialAdmissionError)
        return { error: { code: -32090, message: "Native Codex is unavailable" } };
      if (isRecord(error) && typeof error.code === "number")
        return { error: { code: error.code, message: errorMessage(error) } };
      return {
        error: {
          code: -32093,
          message: "Native request outcome may be unknown; do not retry automatically",
        },
      };
    }
  }

  #respondClientNative(
    requestId: string | number,
    result: JsonValue,
    error?: { code: number; message: string },
  ): Promise<void> {
    return this.#officialRuntime.send({ id: requestId, ...(error ? { error } : { result }) });
  }

  #observeOfficialServerRequest(parsed: JsonValue, forwarded: JsonValue): JsonValue | null {
    if (!isRecord(forwarded)) return forwarded;
    const params = forwarded.params;
    if (
      typeof forwarded.method === "string" &&
      typeof forwarded.id === "string" &&
      isRecord(params) &&
      OFFICIAL_BLOCKING_SERVER_REQUEST_PATTERN.test(forwarded.method)
    ) {
      const threadId = officialServerRequestThreadId(params);
      if (threadId !== undefined) {
        this.#officialPendingInteractionKinds.set(forwarded.id, {
          threadId,
          kind: /requestApproval/iu.test(forwarded.method) ? "approval" : "question",
        });
        this.#syncOfficialDelegatedActivity(threadId);
      }
    }
    if (
      (forwarded.method === "thread/closed" || forwarded.method === "thread/deleted") &&
      isRecord(params)
    ) {
      const closedThreadId = officialServerRequestThreadId(params);
      if (closedThreadId !== undefined) {
        this.#clearOfficialBlockingRequestsForThread(closedThreadId);
      }
    }
    this.#uiCardsHost.observeOfficialArchived(forwarded.method, params);
    if (
      forwarded.method === "item/tool/requestUserInput" &&
      typeof forwarded.id === "string" &&
      isRecord(params) &&
      typeof params.threadId === "string" &&
      typeof params.turnId === "string"
    ) {
      const requestId = forwarded.id;
      const threadId = params.threadId;
      this.#questions.register({
        requestId,
        threadId,
        turnId: params.turnId,
        harnessId: "codex",
        request: params as JsonObject,
        retire: () => {
          this.#officialServerRequests.delete(requestId);
          this.#officialBlockingRequests.delete(requestId);
          this.#officialPendingInteractionKinds.delete(requestId);
          this.#syncOfficialDelegatedActivity(threadId);
        },
        respond: async (reply) => {
          if (await this.#replyToOfficialServerRequest(requestId, reply)) {
            if (!("error" in reply)) {
              const projected = projectNativeRequestUserInputToClientInteraction({
                requestId,
                threadId: params.threadId as string,
                params: params as JsonObject,
              });
              if (projected?.interaction.type === "question") {
                const items = extractClientQuestionAnswerItems(projected.interaction, reply.result);
                if (items.some((item) => item.answers.length > 0)) {
                  this.#recordLocalGroupQuestionAnswer({
                    threadId: params.threadId as string,
                    requestId,
                    turnId: params.turnId as string,
                    allowSticky: false,
                    items,
                  });
                }
              }
            }
            return;
          }
          throw new DelegationControlError(
            "QUESTION_NOT_PENDING",
            "Native Question reply route is no longer available",
          );
        },
      });
    }
    if (
      forwarded.method !== "serverRequest/resolved" ||
      !isRecord(parsed) ||
      !isRecord(parsed.params)
    )
      return forwarded;
    for (const [requestId, originalId] of this.#officialServerRequests) {
      if (originalId !== parsed.params.requestId) continue;
      const threadId = this.#officialBlockingRequests.get(requestId);
      this.#officialServerRequests.delete(requestId);
      this.#officialBlockingRequests.delete(requestId);
      this.#officialPendingInteractionKinds.delete(requestId);
      void this.#questions.close(requestId, false);
      if (threadId !== undefined) this.#syncOfficialDelegatedActivity(threadId);
      return {
        ...forwarded,
        params: { ...(forwarded.params as JsonObject), requestId },
      } as JsonObject;
    }
    // A reply already consumed the mapping; never forward an unmatched native ID.
    return null;
  }

  #inspectHarnessAccount(
    adapter: HarnessAdapter,
    refresh = false,
    allowCredentialRefresh = true,
    billingSourceId?: string,
  ) {
    return this.#accountInspections.inspect(adapter, this.#pluginDescriptors, refresh, {
      allowCredentialRefresh,
      ...(billingSourceId ? { billingSourceId } : {}),
    });
  }

  /**
   * One close path for the Desktop discard request and the explicit recycle. Callers own the
   * per-Thread queueing: the single discard request already runs inside its Thread's queue, so it
   * must not re-enter it, while the batch recycle queues each lease in
   * `#maintenanceHost().discardPrewarms` to stay serialized with that Thread's submissions.
   */
  #discardExternalPrewarm(threadId: string): Promise<boolean> {
    return this.#externalPrewarms.discard(threadId, {
      get: (id) => this.#externalRuntime.get(id),
      remove: async (thread) => {
        await this.#repository.removeThread(thread.id);
        this.#externalRuntime.remove(thread.id);
        this.#routeObservationTracker.forgetThread(thread.id);
      },
    });
  }

  /** Host dependencies for group-member draft discard and thread archiving helpers. */
  #groupArchiveContext() {
    return {
      externalOnly: Boolean(this.#options.externalOnly),
      runDesktopRequest: <T>(id: HostThreadId, work: () => Promise<T>) =>
        this.#desktopRequests.run(id, work),
      runExternalIdleOperation: <T>(id: HostThreadId, work: () => Promise<T>) =>
        this.#externalRuntime.idleRelease.runOperation(id, work),
      findRecord: (id: HostThreadId) => this.#repository.find(id),
      getLive: (id: HostThreadId) => this.#externalRuntime.get(id),
      isExternalBusy: (live: NonNullable<ReturnType<ExternalThreadRuntime["get"]>>) =>
        this.#externalThreadBusy(live),
      hasOpenDetachedCommands: (live: NonNullable<ReturnType<ExternalThreadRuntime["get"]>>) =>
        hasOpenDetachedCommands(live),
      hasRunningSubagents: (id: HostThreadId) => this.#hasRunningSubagents(id),
      isExternalQueued: (id: HostThreadId) => this.#externalQueue.has(id),
      deleteExternalThread: (id: HostThreadId) => this.#externalRuntime.deleteThread(id),
      diagnose: (error: unknown) => this.#diagnose(error),
      forgetExternalState: (id: HostThreadId) => {
        this.#externalPrewarms.forget(id);
        this.#announcedExternalThreadIds.delete(id);
        this.#routeObservationTracker.forgetThread(id);
        this.#queuedTurnStarts.delete(id);
      },
      setExternalArchived: (id: HostThreadId, archived: boolean) =>
        this.#repository.setArchived(id, archived),
      buildExternalThread: (
        live: NonNullable<ReturnType<ExternalThreadRuntime["get"]>>,
        saved: NonNullable<ReturnType<ExternalThreadRuntime["get"]>>["record"],
      ) =>
        externalThreadValue({
          record: saved,
          turns: ownTurns(saved, live.turns),
          sessionId: live.sessionId,
        }),
      releaseArchivedLive: (live: NonNullable<ReturnType<ExternalThreadRuntime["get"]>>) =>
        this.#externalRuntime.idleRelease.releaseArchived(live),
      hasActiveOfficialTurn: (id: HostThreadId) => this.#liveActiveOfficialTurnId(id) !== undefined,
      handleOfficialArchiveViaClient: (id: HostThreadId) =>
        this.handleClientRequest("thread/archive", { threadId: id }),
      requestOfficial: (method: string, params: JsonObject, waitForReady?: boolean) =>
        this.#requestOfficial(method, params, waitForReady),
      noteExternalThread: (id: HostThreadId) => this.#client.noteExternalThread(id),
      emitThreadArchived: (id: HostThreadId) =>
        this.#writer
          .json({ method: "thread/archived", params: { threadId: id } })
          .catch((error: unknown) => this.#diagnose(error)),
      confirmNativeThreadArchivedState: (id: HostThreadId) =>
        this.#confirmNativeThreadArchivedState(id),
      forgetDeletedThread: (id: HostThreadId) =>
        this.#forgetDeletedThread(id).catch((error: unknown) => this.#diagnose(error)),
      notifyDeletedThread: async (id: HostThreadId) => {
        await this.#writer
          .json({ method: "thread/deleted", params: { threadId: id } })
          .catch((error: unknown) => this.#diagnose(error));
        this.clientEvents.changed(id, "thread/deleted");
      },
    };
  }

  /** The live owners behind the explicit recycle and the read-only Account snapshot list. */
  #maintenanceHost(): HarnessMaintenanceHost {
    return {
      externalAdapters: () => this.#externalAdapters,
      discardPrewarms: (harnessId) =>
        this.#externalPrewarms.discardAll({
          harnessId,
          discard: (threadId) =>
            this.#desktopRequests.run(threadId, () => this.#discardExternalPrewarm(threadId)),
          diagnose: (error) => this.#diagnose(error),
        }),
      releaseIdle: (harnessId) => this.#externalRuntime.idleRelease.releaseIdle({ harnessId }),
      invalidateAccounts: (harnessId) =>
        this.#accountInspections.invalidate(harnessId as HarnessId | undefined),
      inspectAccount: (adapter, refresh) => this.#inspectHarnessAccount(adapter, refresh, false),
    };
  }

  /** Explicit recycle of idle external Sessions; see `recycleSessions` for the contract. */
  async recycleSessions(params: SessionsRecycleParams = {}): Promise<SessionsRecycleResult> {
    await this.#waitForPlugins();
    return recycleSessions(this.#maintenanceHost(), params);
  }

  async listHarnessAccounts(
    input: HarnessAccountCliListInput = {},
  ): Promise<HarnessAccountCliListResult> {
    await this.#waitForPlugins();
    return listHarnessAccounts(this.#maintenanceHost(), input);
  }

  async #currentCodexAccountId(): Promise<string | null> {
    return this.#accountControl.currentAccountId();
  }

  async #codexAccountSnapshot(refresh = false) {
    return refresh
      ? (this.#accountControl.refresh?.() ?? this.#accountControl.snapshot())
      : this.#accountControl.snapshot();
  }

  async #handleCodexAccountRequest(request: JsonRpcRequest): Promise<void> {
    try {
      if (request.method === CODEX_RESET_CREDITS_CONSUME_METHOD) {
        await this.#handleCodexResetCreditsConsume(request);
        return;
      }
      if (request.method === "codexhost/account/usage/inspect") {
        const { accountId, refresh } = codexAccountUsageParamsSchema.parse(requestObject(request));
        if (accountId !== (await this.#currentCodexAccountId()))
          throw new Error("Unknown Codex Account");
        const observation = await this.#refreshOfficialRateLimits(accountId, refresh === true);
        const usage = this.#officialRateLimits.get(accountId);
        const accountCredits = this.#officialAccountCredits(accountId);
        const result = codexAccountUsageResultSchema.parse({
          accountId,
          usage,
          ...(accountCredits ? { accountCredits } : {}),
          freshness: observation.status === "live" ? ("live" as const) : ("cached" as const),
          observedAt: observation.observedAt,
        });
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
        return;
      }
      await this.#writer.json(
        rpcEnvelope(request, {
          result: jsonValueSchema.parse(
            await this.#codexAccountSnapshot(request.method === "codexhost/account/refresh"),
          ),
        }),
      );
    } catch (error) {
      const failure = codexAccountRpcError(error);
      await this.#writer.json(rpcError(request, failure.code, failure.message));
    }
  }

  async #handleCodexResetCreditsConsume(request: JsonRpcRequest): Promise<void> {
    const parsed = codexResetCreditsConsumeParamsSchema.safeParse(requestObject(request));
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid reset credit request"));
      return;
    }
    const accountSnapshot = await this.#codexAccountSnapshot(true).catch(() =>
      this.#accountControl.snapshot(),
    );
    const currentAccountId = accountSnapshot.currentAccountId;
    if (
      parsed.data.accountId !== undefined &&
      (!currentAccountId || parsed.data.accountId !== currentAccountId)
    ) {
      throw new CodexResetCreditsError(
        CODEX_RESET_CREDITS_ERROR_CODES.ACCOUNT_MISMATCH,
        "Unknown Codex Account",
      );
    }
    const currentAccount =
      currentAccountId === null
        ? null
        : (accountSnapshot.accounts.find((account) => account.accountId === currentAccountId) ??
          null);
    const expectedAccount =
      currentAccountId === null
        ? null
        : {
            ...(currentAccountId !== "current" ? { accountId: currentAccountId } : {}),
            ...(currentAccount?.email ? { email: currentAccount.email } : {}),
          };
    const lockKey = currentAccountId ?? "__current__";
    const inFlight = this.#officialRuntimeScope.resetCreditConsumesInFlight;
    if (inFlight.has(lockKey)) {
      throw new CodexResetCreditsError(
        CODEX_RESET_CREDITS_ERROR_CODES.CONCURRENT,
        "A reset credit request is already in progress",
      );
    }
    inFlight.add(lockKey);
    try {
      const { outcome } = await consumeCodexResetCredit({
        idempotencyKey: parsed.data.idempotencyKey,
        requestOfficial: (method, params) => this.#requestOfficial(method, params),
        environment: {
          ...(this.#options.environment ?? process.env),
          CODEX_HOME: this.#officialRuntimeScope.permanentHome,
        },
        expectedAccount,
        ...(this.#options.codexResetCreditsFetch
          ? { fetchImpl: this.#options.codexResetCreditsFetch }
          : {}),
      });
      let rawRateLimits: JsonObject | undefined;
      const readRateLimits = async (): Promise<JsonObject> => {
        const response = await this.#requestOfficial("account/rateLimits/read", {});
        if (isRecord(response.result) && isRecord(response.result.rateLimits)) {
          rawRateLimits = response.result.rateLimits;
        }
        return response;
      };
      let usage: unknown = null;
      let accountCredits: AccountCreditsSnapshot | null = null;
      let freshness: "live" | "cached" = "cached";
      let observedAt: string | null = null;
      if (currentAccountId) {
        const observation = await this.#officialRateLimits.refresh(
          currentAccountId,
          readRateLimits,
          true,
        );
        usage = this.#officialRateLimits.get(currentAccountId);
        accountCredits = this.#officialAccountCredits(currentAccountId);
        freshness = observation.status === "live" ? "live" : "cached";
        observedAt = observation.observedAt;
      } else {
        const response = await readRateLimits().catch(() => null);
        if (response) {
          const observedSnapshot = observeCodexRateLimitSnapshot(response);
          const observedUsage = observeCodexRateLimits(response);
          const resetCredits = observeCodexRateLimitResetCredits(response);
          usage = observedUsage;
          accountCredits =
            projectCodexRateLimitSnapshotToCredits(observedSnapshot, resetCredits) ??
            projectCodexRateLimitsToCredits(observedUsage, resetCredits);
          if (observedSnapshot || observedUsage) {
            freshness = "live";
            observedAt = new Date().toISOString();
          }
        }
      }
      if (this.#options.externalOnly) {
        this.clientEvents.harnessAccountsChanged();
      } else if (rawRateLimits !== undefined) {
        await this.#writer
          .json({ method: "account/rateLimits/updated", params: { rateLimits: rawRateLimits } })
          .catch((error: unknown) => this.#diagnose(error));
      }
      const result = codexResetCreditsConsumeResultSchema.parse({
        outcome,
        ...(currentAccountId ? { accountId: currentAccountId } : {}),
        usage: usage ?? null,
        ...(accountCredits ? { accountCredits } : {}),
        freshness,
        observedAt,
      });
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
    } finally {
      inFlight.delete(lockKey);
    }
  }

  async #observeOfficialTurnLifecycle(value: JsonValue): Promise<void> {
    if (!isRecord(value) || !isRecord(value.params)) return;
    const params = value.params;
    if (value.method === "thread/closed" && typeof params.threadId === "string") {
      await this.#questions.closeWhere((request) => request.threadId === params.threadId);
      this.#activeOfficialTurns.delete(params.threadId);
      this.#signalActiveWorkChanged();
      this.#groups.releaseFlights((threadId) => threadId === params.threadId);
      this.#syncOfficialDelegatedActivity(params.threadId);
      return;
    }
    if (
      typeof params.threadId === "string" &&
      (value.method === "thread/compacted" ||
        (value.method === "item/completed" &&
          isRecord(params.item) &&
          params.item.type === "contextCompaction"))
    ) {
      this.#observedSessionUsage.invalidateLive(params.threadId);
      this.#roleCompactions.mark(params.threadId);
      this.#groups.threadCompacted(params.threadId);
    }
    if (value.method === "turn/started" && typeof params.threadId === "string") {
      const turn = isRecord(params.turn) ? params.turn : null;
      if (
        turn &&
        typeof turn.id === "string" &&
        !this.#officialRuntimeScope.owner.isTurnCompleted(params.threadId, turn.id)
      ) {
        this.#activeOfficialTurns.set(params.threadId, turn.id);
      }
      this.#syncOfficialDelegatedActivity(params.threadId);
    }
    if (value.method === "turn/completed" && typeof params.threadId === "string") {
      const turn = isRecord(params.turn) ? params.turn : null;
      if (turn && typeof turn.id === "string") {
        // A terminal can precede its start response. Keep this fact only with in-flight requests.
        for (const pending of this.#pendingOfficialTurnStarts.values()) {
          if (pending.threadId === params.threadId) pending.completedTurnIds.add(turn.id);
        }
      }
      await this.#questions.closeWhere(
        (request) => request.threadId === params.threadId && request.turnId === turn?.id,
      );
      const status =
        turn?.status === "failed"
          ? "failed"
          : turn?.status === "interrupted" || turn?.status === "cancelled"
            ? "interrupted"
            : "completed";
      if (this.#pendingOfficialDelegationThreads.has(params.threadId)) {
        this.#pendingOfficialTerminalStatuses.set(params.threadId, status);
      }
      try {
        const delegation = await this.#repository.getDelegationByChild(
          hostThreadIdSchema.parse(params.threadId),
          { includeDetached: true },
        );
        if (delegation) {
          await this.#repository.setDelegationStatus(delegation.delegationId, status);
        } else if (status === "completed") {
          this.#recordStarCompletedTurn();
        }
      } catch (error) {
        this.#diagnose(error);
      }
      this.#syncOfficialDelegatedActivity(params.threadId);
      this.#notifyThreadIdle(params.threadId);
    }
  }

  #recordStarCompletedTurn(): void {
    const environment = this.#options.environment ?? process.env;
    if (environment.CODEXHOST_REMOTE_SSH_MANAGED === "1") return;
    const dataDir = this.hostExtensions?.dataDir ?? codexhostDataDirectory(environment);
    void githubStarPrompt.recordCompletedTurn(dataDir).catch(() => undefined);
  }

  #notifyThreadIdle(threadId: string): void {
    this.#groups.threadIdle(threadId);
    for (const listener of this.#threadIdleListeners) listener(threadId);
  }

  async #canHandleDelegationStart(input: DelegationStartInput): Promise<boolean> {
    if (input.parentThreadId) return this.#ownsDelegationThread(input.parentThreadId);
    const externalActive = this.#externalRuntime.values().some((thread) => thread.running);
    return externalActive || this.#activeOfficialTurns.size > 0;
  }

  async #hasLocalThread(threadId: string): Promise<boolean> {
    if (this.#externalRuntime.get(threadId) || this.#externalPrewarms.isSuspended(threadId))
      return true;
    const parsed = hostThreadIdSchema.safeParse(threadId);
    if (parsed.success && (await this.#repository.find(parsed.data)) !== null) return true;
    return this.#hasLocalNativeThread(threadId);
  }

  async #readLocalNativeThread(threadId: string): Promise<Record<string, unknown> | null> {
    try {
      const reply = await this.#requestOfficial("thread/read", { threadId, includeTurns: false });
      const thread = isRecord(reply.result) ? reply.result.thread : undefined;
      return !reply.error && isRecord(thread) && thread.id === threadId ? thread : null;
    } catch {
      return null;
    }
  }

  async #hasLocalNativeThread(threadId: string): Promise<boolean> {
    return (await this.#readLocalNativeThread(threadId)) !== null;
  }

  async #ownsDelegationThread(threadId: string): Promise<boolean> {
    if (await this.#options.sharedDelegation?.ownsThread(threadId)) return false;
    if (
      this.#options.sharedThreads?.options.delegateCreates &&
      (await this.#options.sharedThreads.ownership([threadId])).has(threadId)
    )
      return false;
    if (
      this.#externalRuntime.get(threadId) !== undefined ||
      this.#activeOfficialTurns.has(threadId)
    ) {
      return true;
    }
    const parsed = hostThreadIdSchema.safeParse(threadId);
    if (!parsed.success) return false;
    const [thread, childDelegation, delegation] = await Promise.all([
      this.#repository.find(parsed.data),
      this.#repository.getDelegationByChild(parsed.data, { includeDetached: true }),
      this.#repository.getDelegation(parsed.data),
    ]);
    return thread !== null || childDelegation !== null || delegation !== null;
  }

  async #readThreadMetadata(
    threadId: string,
    owner?: SharedThreadBridge,
  ): Promise<{ cwd?: string; title?: string; projectId?: string; projectless?: boolean } | null> {
    const params = { threadId, includeTurns: false };
    const response = owner
      ? await owner.request("thread/read", params)
      : await this.#requestOfficial("thread/read", params);
    const result = isRecord(response.result) ? response.result : null;
    const thread = result && isRecord(result.thread) ? result.thread : null;
    if (!thread) return null;
    const title =
      typeof thread.name === "string" && thread.name.trim() ? thread.name : thread.preview;
    const projectId = typeof thread.projectId === "string" ? thread.projectId.trim() : undefined;
    return {
      ...(typeof thread.cwd === "string" && thread.cwd.trim() ? { cwd: thread.cwd } : {}),
      ...(projectId ? { projectId } : {}),
      ...(thread.workspaceKind === "projectless" ? { projectless: true } : {}),
      ...(typeof title === "string" && title.trim() ? { title } : {}),
    };
  }

  /** Rejects a group rebind target whose stored record is `ready` but whose native Session
   * cannot be opened or read, reporting what `thread/read` reports for that Thread. A running
   * Thread is not read, because its Session cannot serve history during a Turn. */
  async #verifyGroupThreadSession(threadId: HostThreadId): Promise<void> {
    const resolution = await this.#resolveExternalThread(threadId);
    if (resolution.kind === "error") throw externalThreadError(resolution.error);
    if (
      resolution.kind === "external" &&
      !resolution.historyFresh &&
      !resolution.thread.running &&
      !resolution.thread.admittingTurnId
    ) {
      const refreshed = await this.#refreshExternalThread(resolution.thread, {
        preserveUpdatedAt: true,
      });
      if (refreshed) throw externalThreadError(refreshed);
    }
  }

  async #getGroupThread(threadId: HostThreadId, options?: { metadataOnly?: boolean }) {
    const record = await this.#repository.find(threadId);
    if (record) {
      if (record.subagent || record.ephemeral || record.archived) return null;
      return {
        threadId,
        harnessId: record.harnessId,
        roleSnapshot: record.roleSnapshot,
      };
    }
    // A metadata-only check leaves the official read to the swap that follows.
    if (!options?.metadataOnly) {
      const nativeThread = await this.#readLocalNativeThread(threadId);
      if (!nativeThread) {
        if (
          !this.#officialRuntime.knowsThread(threadId) ||
          (await this.#repository.getThreadHandoff(threadId)) === null
        ) {
          return null;
        }
      } else if (isArchivedOfficialThread(nativeThread)) {
        return null;
      }
    }
    return {
      threadId,
      harnessId: harnessIdSchema.parse("codex"),
      roleSnapshot: (await this.#repository.getOfficialRoleSnapshot(threadId)) ?? undefined,
    };
  }

  async #storedThreadSelection(record: StoredThreadRecordV1) {
    const id = record.harnessId as ExternalHarnessId;
    const saved = decodeExternalTransportSelection(id, record.transportModelId);
    return (
      saved && {
        ...saved,
        ...(await normalizeAdapterSelection(this.#externalAdapters.get(id), saved, record.cwd)),
      }
    );
  }

  #groupMemberConfigAccess(): GroupMemberConfigAccess {
    const unwrapReply = <T>(
      reply: ConsoleHostReply,
      parse: (value: unknown) => T,
      fallbackMessage: string,
    ): T => {
      if ("error" in reply) {
        throw new DelegationControlError(
          "DELEGATION_FAILED",
          reply.error.message || fallbackMessage,
        );
      }
      return parse(reply.result);
    };
    return {
      normalizeSelection: (member, selection) => {
        const live = this.#externalRuntime.get(member.threadId);
        const model = live?.stateObserver.state.effectiveModel ?? selection.model;
        if (!live && !model) return Promise.resolve(selection);
        return normalizeAdapterSelection(
          this.#externalAdapters.get(member.harnessId as ExternalHarnessId),
          { ...selection, model },
          live?.record.cwd ?? member.cwd,
          live?.session.modelCatalog?.(),
          false,
        );
      },
      inspectThread: async (member: GroupMember): Promise<InspectedGroupMemberThread> => {
        if (member.hostId !== undefined) {
          return this.#remoteGroupMembers.inspectThread(member);
        }
        const live = this.#externalRuntime.get(member.threadId);
        if (live) {
          const saved = decodeExternalTransportSelection(live.harnessId, live.transportModelId);
          const effectiveModel =
            live.stateObserver.state.effectiveModel ?? live.requestedModel ?? saved?.model;
          const effectiveThinkingOptionId =
            live.stateObserver.state.effectiveThinkingOptionId ??
            (sameHarnessModelRef(effectiveModel, saved?.model)
              ? saved?.thinkingOptionId
              : undefined);
          const effectivePermissionModeId =
            live.stateObserver.state.effectivePermissionModeId ?? saved?.permissionModeId;
          const sessionCatalog = live.session.modelCatalog?.();
          return {
            cwd: live.record.cwd,
            ...(effectiveModel ? { effectiveModel } : {}),
            ...(live.stateObserver.state.resolvedModelLabel
              ? { resolvedModelLabel: live.stateObserver.state.resolvedModelLabel }
              : {}),
            ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
            ...(live.stateObserver.state.availableThinkingOptions
              ? { availableThinkingOptions: live.stateObserver.state.availableThinkingOptions }
              : {}),
            ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
            ...(sessionCatalog ? { catalog: sessionCatalog } : {}),
            capabilities: live.session.capabilities.configuration,
            running: this.#externalThreadBusy(live),
          };
        }
        const record = await this.#repository.find(member.threadId);
        if (record) {
          const saved = await this.#storedThreadSelection(record);
          return {
            cwd: record.cwd,
            ...(saved?.model ? { effectiveModel: saved.model } : {}),
            ...(saved?.thinkingOptionId
              ? { effectiveThinkingOptionId: saved.thinkingOptionId }
              : {}),
            ...(saved?.permissionModeId
              ? { effectivePermissionModeId: saved.permissionModeId }
              : {}),
            running: false,
          };
        }
        const resumed = await this.#requestOfficial("thread/resume", {
          threadId: member.threadId,
          excludeTurns: true,
        });
        const running = this.#liveActiveOfficialTurnId(member.threadId) !== undefined;
        if (isRecord(resumed.result)) {
          const config = nativeThreadConfiguration(resumed.result);
          const thread = isRecord(resumed.result.thread) ? resumed.result.thread : undefined;
          const cwd = typeof thread?.cwd === "string" && thread.cwd.trim() ? thread.cwd : undefined;
          return {
            ...(cwd ? { cwd } : {}),
            ...config,
            running,
          };
        }
        const nativeThread = await this.#readLocalNativeThread(member.threadId);
        const cwd =
          nativeThread && typeof nativeThread.cwd === "string" && nativeThread.cwd.trim()
            ? nativeThread.cwd
            : undefined;
        const message =
          isRecord(resumed.error) && typeof resumed.error.message === "string"
            ? resumed.error.message
            : "Unable to read native Codex Thread settings";
        return {
          ...(cwd ? { cwd } : {}),
          running,
          error: message,
        };
      },
      inspectHarness: (
        harnessId: HarnessId,
        cwd?: string,
        hostId?: RemotePeerHostId,
      ): Promise<HarnessInspection> => {
        this.#memberHarnessInspector ??= createCachedMemberHarnessInspector(
          async (targetHarnessId, targetCwd, targetHostId) => {
            if (targetHostId !== undefined) {
              return this.#remoteGroupMembers.inspectHarness(
                targetHostId,
                targetHarnessId,
                targetCwd,
              );
            }
            const reply = await this.#handleControlRequest(
              "codexhost/harness/inspect",
              {
                harnessId: targetHarnessId,
                ...(targetCwd ? { cwd: targetCwd } : {}),
              },
              undefined,
              "client",
            );
            return unwrapReply(
              reply,
              (value) => harnessInspectionSchema.parse(value),
              `Harness '${targetHarnessId}' is unavailable`,
            );
          },
        );
        return this.#memberHarnessInspector.inspect(harnessId, cwd, hostId);
      },
      isBusy: (threadId: HostThreadId, hostId?: RemotePeerHostId): boolean => {
        if (hostId !== undefined) {
          return Boolean(
            this.#remoteGroupMembers.activeTurn(groupMemberThreadKey(hostId, threadId)),
          );
        }
        const live = this.#externalRuntime.get(threadId);
        if (
          (live &&
            (this.#externalThreadBusy(live) ||
              live.session.hasBackgroundWork?.() === true ||
              hasOpenDetachedCommands(live))) ||
          this.#hasRunningSubagents(threadId) ||
          this.#externalQueue.has(threadId)
        ) {
          return true;
        }
        return this.#liveActiveOfficialTurnId(threadId) !== undefined;
      },
      selectModel: async (
        threadId: HostThreadId,
        model: HarnessModelRef,
        hostId?: RemotePeerHostId,
      ): Promise<HarnessConfigurationState> => {
        if (hostId !== undefined) {
          return this.#remoteGroupMembers.selectModel(hostId, threadId, model);
        }
        const reply = await this.#handleControlRequest(
          "codexhost/thread/model/select",
          {
            threadId,
            model,
          },
          undefined,
          "client",
        );
        return unwrapReply(
          reply,
          (value) => harnessConfigurationStateSchema.parse(value),
          "Unable to update member Model",
        );
      },
      selectThinking: async (
        threadId: HostThreadId,
        thinkingOptionId: string,
        hostId?: RemotePeerHostId,
      ): Promise<HarnessConfigurationState> => {
        if (hostId !== undefined) {
          return this.#remoteGroupMembers.selectThinking(hostId, threadId, thinkingOptionId);
        }
        const reply = await this.#handleControlRequest(
          "codexhost/thread/thinking/select",
          {
            threadId,
            thinkingOptionId,
          },
          undefined,
          "client",
        );
        return unwrapReply(
          reply,
          (value) => harnessConfigurationStateSchema.parse(value),
          "Unable to update member reasoning effort",
        );
      },
      selectPermissionMode: async (
        threadId: HostThreadId,
        permissionModeId: string,
        hostId?: RemotePeerHostId,
      ): Promise<HarnessConfigurationState> => {
        if (hostId !== undefined) {
          return this.#remoteGroupMembers.selectPermissionMode(hostId, threadId, permissionModeId);
        }
        const reply = await this.#handleControlRequest(
          "codexhost/thread/permission-mode/select",
          {
            threadId,
            permissionModeId,
          },
          undefined,
          "client",
        );
        return unwrapReply(
          reply,
          (value) => harnessConfigurationStateSchema.parse(value),
          "Unable to update member permission mode",
        );
      },
    };
  }

  #recordLocalGroupQuestionAnswer(event: {
    readonly threadId: string;
    readonly requestId: string | number;
    readonly turnId?: string | undefined;
    readonly allowSticky: boolean;
    readonly items: readonly GroupInteractionQuestionAnswer[];
  }): void {
    if (!event.items.some((item) => item.answers.length > 0)) return;
    void this.#groups
      .recordQuestionAnswer({
        threadKey: event.threadId,
        requestId: event.requestId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        allowSticky: event.allowSticky,
        items: event.items,
      })
      .catch((error) => this.#diagnose(error));
  }

  #listLocalMemberInteractions(threadId: HostThreadId): ClientInteraction[] {
    const interactions: ClientInteraction[] = [];
    for (const [requestId, pending] of this.#pendingDesktopApprovals) {
      if (pending.thread.id !== threadId) continue;
      interactions.push({
        requestId,
        threadId,
        kind: "approval",
        interaction: pending.interaction,
        request: pending.projection.request,
      });
    }
    const now = Date.now();
    for (const [requestId, pending] of this.#pendingDesktopQuestions) {
      if (pending.thread.id !== threadId) continue;
      if (pending.shared) {
        if (pending.responding) continue;
        const expiresAt = Date.parse(pending.interaction.expiresAt ?? "");
        if (Number.isFinite(expiresAt) && expiresAt <= now) continue;
      }
      interactions.push({
        requestId,
        threadId,
        kind: "question",
        interaction: pending.interaction,
        request: pending.projection.request,
      });
    }
    for (const [requestId, pending] of this.#questions.clientQuestions()) {
      if (pending.thread.id !== threadId) continue;
      interactions.push({
        requestId,
        threadId,
        kind: "question",
        interaction: pending.interaction,
        request: pending.projection.request,
      });
    }
    if (this.#options.externalOnly) {
      interactions.push(...this.#client.nativeInteractions(threadId));
    } else {
      for (const pending of this.#questions.nativeQuestionRequests(threadId)) {
        const projected = projectNativeRequestUserInputToClientInteraction({
          requestId: pending.requestId,
          threadId,
          params: pending.request,
        });
        if (projected) interactions.push(projected);
      }
      interactions.push(
        ...this.#asyncQuestions.interactions(threadId, this.#asyncQuestionPrefix()),
      );
    }
    return interactions;
  }

  #groupMemberInteractionsAccess(): GroupMemberInteractionsAccess {
    return {
      epoch: () => this.clientEvents.epoch,
      listForThread: (threadId) => this.#listLocalMemberInteractions(threadId),
      respondForThread: async ({ threadId, requestId, epoch, result }) => {
        if (epoch !== this.clientEvents.epoch) {
          throw new DelegationControlError(
            "INVALID_ARGUMENT",
            "Host generation changed; refresh the pending interaction",
          );
        }
        const parsedResult = jsonValueSchema.parse(result ?? {});
        if (!isRecord(parsedResult)) {
          throw new DelegationControlError(
            "INVALID_ARGUMENT",
            "Interaction response result must be an object",
          );
        }
        if (
          this.#options.externalOnly ||
          isHostApprovalRequestId(requestId) ||
          isHostQuestionRequestId(requestId)
        ) {
          try {
            return await this.#client.respondClient({
              threadId,
              requestId,
              epoch,
              result: parsedResult as Record<string, unknown>,
            });
          } catch (error) {
            if (error instanceof DelegationControlError) throw error;
            throw new DelegationControlError("INVALID_ARGUMENT", errorMessage(error));
          }
        }
        if (this.#questions.hasPending(requestId, threadId)) {
          const handled = await this.#questions.handleDesktopResponse(
            jsonValueSchema.parse({ id: requestId, result: parsedResult }),
            true,
            { rethrow: true },
          );
          return { resolved: handled };
        }
        const prefix = this.#asyncQuestionPrefix();
        if (typeof requestId === "string" && requestId.startsWith(`${prefix}async:`)) {
          const pendingAsync = this.#asyncQuestions.find(requestId, prefix);
          const generation = this.#officialRuntimeScope.owner.generation;
          let accepted = false;
          try {
            accepted = await this.#asyncQuestions.respond(
              requestId,
              threadId,
              parsedResult,
              prefix,
              async (method, params) => {
                if (method === "turn/start") {
                  const resumed = await this.#requestClientNative("thread/resume", {
                    threadId,
                    excludeTurns: true,
                  });
                  if ("error" in resumed) return resumed;
                }
                const reply = await this.#requestClientNative(method, params);
                return generation === this.#officialRuntimeScope.owner.generation
                  ? reply
                  : {
                      error: {
                        code: -32094,
                        message: "Host generation changed; refresh the Thread",
                      },
                    };
              },
            );
          } catch (error) {
            if (error instanceof DelegationControlError) throw error;
            throw new DelegationControlError("INVALID_ARGUMENT", errorMessage(error));
          } finally {
            this.clientEvents.changed(threadId, "codexhost/thread/questions/updated");
            this.#syncOfficialDelegatedActivity(threadId);
          }
          if (accepted && pendingAsync) {
            const items = extractClientQuestionAnswerItems(
              { type: "question", questions: [pendingAsync.question] },
              parsedResult,
            );
            if (items.some((item) => item.answers.length > 0)) {
              this.#recordLocalGroupQuestionAnswer({
                threadId,
                requestId,
                ...(pendingAsync.turnId !== undefined ? { turnId: pendingAsync.turnId } : {}),
                allowSticky: true,
                items,
              });
            }
          }
          return { resolved: accepted };
        }
        return { resolved: true };
      },
    };
  }

  #groupMemberUsageAccess(): GroupMemberUsageAccess {
    const isBusy = (threadId: HostThreadId, hostId?: RemotePeerHostId): boolean => {
      if (hostId !== undefined) {
        return Boolean(this.#remoteGroupMembers.activeTurn(groupMemberThreadKey(hostId, threadId)));
      }
      const live = this.#externalRuntime.get(threadId);
      if (live) {
        return this.#externalThreadBusy(live) || this.#pendingExternalCommandRequests.has(threadId);
      }
      return this.#liveActiveOfficialTurnId(threadId) !== undefined;
    };
    const controlError = (
      reply: { readonly error?: { readonly code?: number; readonly message?: string } },
      fallback: string,
    ): DelegationControlError => {
      const code = reply.error?.code;
      const message =
        typeof reply.error?.message === "string" && reply.error.message.trim().length > 0
          ? reply.error.message
          : fallback;
      if (code === -32072 || /busy|active operation|turn in progress/iu.test(message)) {
        return new DelegationControlError("THREAD_BUSY", message);
      }
      if (
        code === -32076 ||
        code === -32078 ||
        /does not support|does not expose command/iu.test(message)
      ) {
        return new DelegationControlError("UNSUPPORTED", message);
      }
      return new DelegationControlError("DELEGATION_FAILED", message);
    };
    return {
      inspectUsage: async (member: GroupMember): Promise<InspectedGroupMemberUsage> => {
        if (member.hostId !== undefined) {
          return this.#remoteGroupMembers.inspectMemberUsage(member);
        }
        const usageReply = await this.#handleControlRequest(
          "codexhost/thread/usage/inspect",
          { threadId: member.threadId },
          undefined,
          "client",
        );
        const running = isBusy(member.threadId);
        if ("error" in usageReply) {
          return {
            usage: null,
            running,
            error:
              typeof usageReply.error.message === "string" && usageReply.error.message.trim()
                ? usageReply.error.message
                : "Unable to inspect member usage",
          };
        }
        const parsedUsage = threadUsageInspectionSchema.parse(usageReply.result);
        let compactSupported: boolean | undefined;
        if (member.harnessId === "codex") {
          compactSupported = true;
        } else {
          const cmdReply = await this.#handleControlRequest(
            "codexhost/thread/commands/inspect",
            { threadId: member.threadId },
            undefined,
            "client",
          );
          if ("result" in cmdReply && cmdReply.result !== undefined) {
            const catalog = harnessCommandCatalogSchema.safeParse(cmdReply.result);
            if (catalog.success) {
              const hasCompact = catalog.data.commands.some(
                (command) =>
                  command.invocation === "/compact" || command.invocation === "/compress",
              );
              if (hasCompact) {
                compactSupported = true;
              } else if (catalog.data.source !== "static") {
                compactSupported = false;
              }
            }
          }
        }
        return {
          usage: parsedUsage.usage,
          ...(compactSupported !== undefined ? { compactSupported } : {}),
          running,
        };
      },
      isBusy,
      compact: async (member: GroupMember): Promise<CompactGroupMemberOutcome> => {
        if (member.hostId !== undefined) {
          return this.#remoteGroupMembers.compactMember(member);
        }
        if (member.harnessId === "codex") {
          const reply = await this.#handleControlRequest(
            "codexhost/thread/command/execute",
            { threadId: member.threadId, commandId: "compact" },
            undefined,
            "client",
          );
          if ("error" in reply) {
            throw controlError(reply, "Unable to compact Codex Thread");
          }
          const result = threadCommandExecuteResultSchema.parse(reply.result);
          return {
            accepted: result.accepted,
            ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
          };
        }
        const cmdReply = await this.#handleControlRequest(
          "codexhost/thread/commands/inspect",
          { threadId: member.threadId },
          undefined,
          "client",
        );
        const catalog =
          "result" in cmdReply && cmdReply.result !== undefined
            ? harnessCommandCatalogSchema.safeParse(cmdReply.result)
            : undefined;
        const compactCommand = catalog?.success
          ? catalog.data.commands.find(
              (command) => command.invocation === "/compact" || command.invocation === "/compress",
            )
          : undefined;
        if (compactCommand !== undefined) {
          const reply = await this.#handleControlRequest(
            "codexhost/thread/command/execute",
            { threadId: member.threadId, commandId: compactCommand.id },
            undefined,
            "client",
          );
          if ("error" in reply) {
            throw controlError(reply, "Unable to compact member Thread");
          }
          const result = threadCommandExecuteResultSchema.parse(reply.result);
          return {
            accepted: result.accepted,
            ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
          };
        }
        const fallbackReply = await this.#handleControlRequest(
          "thread/compact/start",
          { threadId: member.threadId },
          undefined,
          "client",
        );
        if ("error" in fallbackReply) {
          throw controlError(fallbackReply, "This Harness does not support context compaction");
        }
        return { accepted: true };
      },
    };
  }

  async #createGroupThread(input: NewGroupThread) {
    const { harnessId, role, title } = input;
    let threadId: HostThreadId;
    if (harnessId === "codex") {
      threadId = await createOfficialGroupThread(
        (method, params) => this.#requestOfficial(method, params),
        input,
        (id, snapshot, instructions) =>
          saveOfficialGroupRole(this.#repository, id, snapshot, instructions),
      );
    } else {
      if (input.permissionModeId) {
        await this.#waitForPlugins();
        const inspection = await this.#externalAdapters.get(harnessId)?.inspect({ cwd: input.cwd });
        if (
          inspection?.status !== "ready" ||
          !inspection.permissionModes?.modes.some(({ id }) => id === input.permissionModeId)
        ) {
          throw new DelegationControlError(
            "INVALID_ARGUMENT",
            `Permission Mode is unavailable for Harness '${harnessId}'`,
          );
        }
      }
      let reply: JsonObject | undefined;
      const model = input.model ? parseRoleModelRef(input.model) : undefined;
      await this.#startExternalThread(
        {
          id: `group:${randomUUID()}`,
          method: "thread/start",
          params: {
            cwd: input.cwd,
            historyMode: "paginated",
            model: encodeExternalTransportSelection(harnessId, {
              ...(model ? { model } : {}),
              ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
              ...(input.permissionModeId ? { permissionModeId: input.permissionModeId } : {}),
            }),
          },
        },
        harnessId,
        role,
        {
          title,
          storedModel: input.storedModel === true,
          ...(input.projectlessWorkspace
            ? { projectlessWorkspace: input.projectlessWorkspace }
            : {}),
          reply: async (value) => {
            reply = value;
          },
        },
      );
      if (
        !reply ||
        isRecord(reply.error) ||
        !isRecord(reply.result) ||
        !isRecord(reply.result.thread)
      )
        throw new DelegationControlError(
          "DELEGATION_FAILED",
          reply && isRecord(reply.error) && typeof reply.error.message === "string"
            ? reply.error.message
            : "External Harness did not create a Thread",
        );
      threadId = hostThreadIdSchema.parse(reply.result.thread.id);
    }
    return { threadId };
  }

  async #verifyGroupRole(threadId: string): Promise<void> {
    // Seat identity can survive a reset or rebind to a plain Thread.
    if (
      this.#repository.getPendingRoleInstructions(threadId) !== undefined ||
      !(await this.#repository.getOfficialRoleSnapshot(threadId)) ||
      // A successful handoff injects native context before recording the target, even with zero Turns.
      (await this.#repository.getThreadHandoff(threadId))
    )
      return;
    if (
      !(await hasCompletedOfficialTurn(
        (method, params) => this.#requestOfficial(method, params),
        threadId,
      ))
    )
      throw new DelegationControlError(
        "CONFLICT",
        "Original Role instructions are unavailable for this Thread. Reset the member to start with a new Role.",
      );
  }

  async #steerGroupTurn(
    member: GroupMember,
    turnId: string,
    context: string,
    imagePaths: readonly string[],
    beforeSend: () => void,
  ): Promise<boolean | "unconfirmed"> {
    const { threadId, hostId } = member;
    if (hostId !== undefined)
      return this.#remoteGroupMembers.steerTurn(member, turnId, context, imagePaths, beforeSend);
    const thread = this.#externalRuntime.get(threadId);
    if (!thread) {
      if (this.#liveActiveOfficialTurnId(threadId) !== turnId) return false;
      return steerOfficialGroupTurn(
        (method, params, send) => this.#requestOfficial(method, params, true, send),
        threadId,
        turnId,
        context,
        imagePaths,
        beforeSend,
        (error) => this.#diagnose(error),
      );
    }
    return this.#desktopRequests.groupSteer(threadId, turnId, async () => {
      if (
        !(await canConfirmGroupSteer(thread, imagePaths.length > 0)) ||
        !thread.running ||
        thread.activeTurnId !== turnId ||
        this.#externalSteering.hasPending(threadId)
      )
        return false;
      try {
        await this.#insertExternalInput(
          thread,
          { turnId: thread.activeTurnId, text: context, group: { imagePaths, beforeSend } },
          true,
        );
        return true;
      } catch (error) {
        if (error instanceof ExternalSteerOutcomeUnknownError) return "unconfirmed" as const;
        if (error instanceof ExternalSteerError && error.notStarted) return false;
        throw error;
      }
    });
  }

  async #startGroupTurn(
    threadId: string,
    context: string,
    claimWake: () => boolean,
    imagePaths?: readonly string[],
    firstWake = false,
  ): Promise<string | null> {
    const beforeSend = () => {
      if (!claimWake()) throw new GroupWakeSuperseded();
    };
    try {
      const location = await this.#locateExternalThread(threadId);
      if (location.kind === "official") {
        const owner = this.#officialRuntimeScope.owner;
        const start = async () => {
          if (firstWake) await this.#verifyGroupRole(threadId);
          return startOfficialGroupTurn({
            threadId,
            context,
            imagePaths,
            beforeSend,
            request: (method, params, beforeSend) =>
              this.#requestOfficial(method, params, true, beforeSend),
            knowsThread: this.#officialRuntime.knowsThread(threadId),
            isBusy: () =>
              owner.hasPendingTurnStart(threadId) || this.#hasLiveActiveOfficialTurn(threadId),
          });
        };
        return await (this.#nativeIdleRelease
          ? this.#nativeIdleRelease.runOperation(threadId, start, { waitForUnsubscribe: true })
          : start());
      }
      return await this.#desktopRequests.run(threadId, () =>
        this.#externalRuntime.idleRelease.runOperation(threadId, async () => {
          const resolved = await this.#resolveExternalThread(threadId, {
            recreateEmptySessionOnNotFound: true,
          });
          if (resolved.kind === "error")
            throw externalThreadError(resolved.error, { notStarted: true });
          if (
            resolved.kind !== "external" ||
            resolved.thread.record.subagent ||
            resolved.thread.record.archived
          )
            throw new DelegationControlError("THREAD_NOT_FOUND", "Member Thread is unavailable");
          const { thread } = resolved;
          if (
            this.#externalQueue.canStartAutomatically(threadId) &&
            !this.#externalQueue.snapshot(threadId).pausedReason
          )
            throw new DelegationControlError(
              "THREAD_BUSY",
              "Thread has queued follow-ups that start first",
            );
          const turnId = randomUUID();
          await this.#startDelegatedExternalTurn(thread, context, turnId, undefined, beforeSend);
          return turnId;
        }),
      );
    } catch (error) {
      if (error instanceof GroupWakeSuperseded) return null;
      throw error;
    }
  }

  async #inspectOfficialDelegationTarget(
    input: HarnessInspectInput,
  ): Promise<HarnessInspectResult> {
    return inspectOfficialCodexTarget({
      input,
      requestOfficial: (method, params) => this.#requestOfficial(method, params),
    });
  }

  async #startOfficialRoleThread(
    request: JsonRpcRequest,
    role: AgentRole,
    origin: HostRequestOrigin,
  ): Promise<void> {
    const clientOrigin = origin === "client";
    const env = this.#options.environment;
    const outcome = await startOfficialRoleThreadResult({
      role,
      clientOrigin,
      externalOnly: this.#options.externalOnly === true,
      params: requestObject(request),
      buildDeveloperInstructions: (existing, envelope) =>
        uiCardsBridge.roleThreadDeveloperInstructions(
          existing,
          envelope,
          requestObject(request).ephemeral !== true &&
            (clientOrigin || this.#options.externalOnly === true),
          env,
        ),
      prepareClientParams: (params) => prepareClientNativeThreadStart(params, env ?? process.env),
      startClient: (params) => this.#client.nativeChannel().request("thread/start", params),
      startOfficial: (params) => this.#requestOfficial("thread/start", params),
      deleteThread: (threadId) =>
        clientOrigin
          ? this.#client.nativeChannel().request("thread/delete", { threadId })
          : this.#requestOfficial("thread/delete", { threadId }),
      saveSnapshot: (id, value) => this.#repository.saveOfficialRoleSnapshot(id, value),
      diagnose: (cleanup) => this.#diagnose(cleanup),
    });
    if (!outcome.ok) {
      await this.#writer.json(rpcEnvelope(request, { error: outcome.error }));
      return;
    }
    if (!clientOrigin) {
      this.#unmaterializedOfficialRoleThreads.set(outcome.threadId, {
        generation: this.#officialRuntimeScope.owner.generation,
        result: outcome.result,
      });
    }
    const reply = rpcEnvelope(request, { result: outcome.result });
    this.#routeObservationTracker.bindOfficialResponse(reply);
    await this.#writer.json(reply);
  }

  async #startOfficialDelegation(
    input: DelegationStartInput & {
      harnessId: string;
      parentThreadId: string;
      cwd: string;
      title: string;
    },
    resolveConfiguration: (
      model: HarnessModelRef | undefined,
      inspected?: HarnessInspectResult,
    ) => ReturnType<typeof resolveDelegationConfiguration>,
    readParent: () => Promise<{ harnessId: string; projectId?: string }>,
    role?: AgentRole,
  ): Promise<DelegationStartResult> {
    let inspected: HarnessInspectResult | undefined;
    const requestedModel = input.officialModelArgument ?? input.model;
    const explicitModel =
      requestedModel !== undefined
        ? await resolveOfficialDelegationModel(requestedModel, async () => {
            inspected = await this.#inspectOfficialDelegationTarget(input);
            return inspected.inspection.status === "ready"
              ? inspected.inspection.catalog
              : undefined;
          })
        : undefined;
    const digestFor = (model: HarnessModelRef | undefined) =>
      createHash("sha256")
        .update(
          JSON.stringify({
            task: input.task,
            ...(input.roleSlug ? { roleSlug: input.roleSlug } : {}),
            cwd: input.cwd,
            model: model ? [model.id, model.serviceTier ?? null] : null,
            thinkingOptionId: input.thinkingOptionId ?? null,
          }),
        )
        .digest("hex");
    const digest = digestFor(explicitModel);
    // A ~fast/~ultrafast string only splits into model + tier while the
    // catalog advertises that tier, and a legacy-encoded ID only stays
    // literal while the catalog lists it. After logout the catalog is
    // withheld and the same input parses the other way, so an explicit
    // request-ID replay must also match the digest stored under the other
    // reading. While the catalog is ready the current reading is
    // authoritative: a literal "gpt~fast" entry must not let a priority
    // replay return its child. Implicit dedup stays exact-digest only, so
    // it never merges two different model configurations.
    const replayDigests = new Set([digest]);
    if (
      input.requestId &&
      requestedModel !== undefined &&
      inspected?.inspection.status !== "ready"
    ) {
      const suffix =
        typeof requestedModel === "string" ? /~(fast|ultrafast)$/u.exec(requestedModel) : null;
      for (const candidate of [
        typeof requestedModel === "string" ? { id: requestedModel } : requestedModel,
        ...(suffix && typeof requestedModel === "string"
          ? [
              {
                id: requestedModel.slice(0, suffix.index),
                serviceTier: suffix[1] === "fast" ? "priority" : "ultrafast",
              },
            ]
          : []),
      ]) {
        const parsed = harnessModelRefSchema.safeParse(candidate);
        if (parsed.success) replayDigests.add(digestFor(parsed.data));
      }
    }
    let existing = input.requestId
      ? await this.#repository.findDelegationByRequest(input.requestId)
      : null;
    if (!existing && !input.requestId) {
      existing = await this.#repository.findRecentDelegation({
        parentHostThreadId: hostThreadIdSchema.parse(input.parentThreadId),
        targetHarnessId: harnessIdSchema.parse("codex"),
        taskDigest: digest,
        since: new Date(Date.now() - 30_000),
      });
    }
    if (
      existing &&
      input.requestId &&
      (existing.targetHarnessId !== "codex" ||
        existing.parentHostThreadId !== input.parentThreadId ||
        !replayDigests.has(existing.taskDigest))
    ) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Request ID is already associated with another Delegation configuration",
      );
    }
    if (existing) {
      let turnId = this.#liveActiveOfficialTurnId(existing.childHostThreadId);
      if (!turnId && existing.status !== "creating") {
        const read = await readOfficialThreadWithRecentTurns(
          (method, params) => this.#requestOfficial(method, params),
          existing.childHostThreadId,
          { turnLimit: 1, includeIdleTurns: true },
        ).catch(() => undefined);
        const readResult = read && isRecord(read.result) ? read.result : null;
        const readThread = readResult && isRecord(readResult.thread) ? readResult.thread : null;
        const readTurns = readThread && Array.isArray(readThread.turns) ? readThread.turns : [];
        const latestTurn = readTurns.at(-1);
        if (isRecord(latestTurn) && typeof latestTurn.id === "string" && latestTurn.id) {
          turnId = latestTurn.id;
        }
      }
      return {
        delegationId: existing.delegationId,
        ...(existing.detached ? {} : { parentThreadId: existing.parentHostThreadId }),
        threadId: existing.childHostThreadId,
        turnId: turnId ?? "pending",
        harnessId: "codex",
        deepLink: `codex://threads/${existing.childHostThreadId}`,
        cwd: path.resolve(input.cwd),
        status: this.#hasActiveOfficialTurn(existing.childHostThreadId)
          ? "running"
          : existing.status,
        next: {
          read: `codexhost thread read ${existing.childHostThreadId}`,
          wait: `codexhost thread wait ${existing.childHostThreadId} --timeout-ms 30000`,
        },
      };
    }
    const parent = await readParent();
    const selection = await resolveConfiguration(explicitModel, inspected);
    const { model, thinkingOptionId } = selection;
    const nativeSelection = model ? officialCodexModelSelection(model) : undefined;
    const cwd = path.resolve(input.cwd);
    const started = await startOfficialDelegationThread(
      (method, params) => this.#requestOfficial(method, params),
      {
        cwd,
        ...(parent.projectId ? { projectId: parent.projectId } : {}),
        ...nativeSelection,
        ephemeral: false,
        historyMode: "paginated",
        ...(role ? { developerInstructions: roleInstructions(role) } : {}),
      },
      input.permissionModeId,
    );
    const startedResult = isRecord(started.result) ? started.result : null;
    const thread = startedResult && isRecord(startedResult.thread) ? startedResult.thread : null;
    const threadId = thread && typeof thread.id === "string" ? thread.id : null;
    if (!threadId) throw new Error("Official thread/start returned no Thread identity");
    const delegationId = hostThreadIdSchema.parse(randomUUID());
    this.#pendingOfficialDelegationThreads.add(threadId);
    let delegationPersisted = false;
    let renamed = false;
    let turnId: string;
    try {
      if (role) await this.#repository.saveOfficialRoleSnapshot(threadId, roleSnapshot(role));
      // Persist the delegation lineage before turn/start so hop enforcement closes the first-turn window.
      await this.#repository.createDelegation({
        delegationId,
        parentHostThreadId: hostThreadIdSchema.parse(input.parentThreadId),
        childHostThreadId: hostThreadIdSchema.parse(threadId),
        sourceHarnessId: harnessIdSchema.parse(parent.harnessId),
        targetHarnessId: harnessIdSchema.parse("codex"),
        status: "creating",
        ...(input.requestId ? { requestId: input.requestId } : {}),
        taskDigest: digest,
      });
      delegationPersisted = true;
      // The title is presentation only: a failure keeps the default title and still delivers the task.
      renamed = await this.#requestOfficial("thread/name/set", {
        threadId,
        name: input.title,
      }).then(
        (reply) => !isRecord(reply.error),
        () => false,
      );
      const turn = await this.#requestOfficial("turn/start", {
        threadId,
        input: [{ type: "text", text: input.task }],
        ...(input.sourceHostId ? { [THREAD_REFERENCE_SOURCE_HOST_PARAM]: input.sourceHostId } : {}),
        ...nativeSelection,
        ...(thinkingOptionId ? { effort: thinkingOptionId } : {}),
      });
      const turnResult = isRecord(turn.result) ? turn.result : null;
      const turnValue = turnResult && isRecord(turnResult.turn) ? turnResult.turn : null;
      const parsedTurnId = turnValue && typeof turnValue.id === "string" ? turnValue.id : null;
      if (!parsedTurnId) throw new Error("Official turn/start returned no Turn identity");
      turnId = parsedTurnId;
    } catch (error) {
      this.#pendingOfficialDelegationThreads.delete(threadId);
      this.#pendingOfficialTerminalStatuses.delete(threadId);
      if (delegationPersisted) {
        await this.#repository.removeDelegation(delegationId).catch(() => undefined);
      }
      if (role) await this.#repository.removeOfficialRoleSnapshot(threadId).catch(() => undefined);
      await this.#requestOfficial("thread/delete", { threadId }).catch(() => undefined);
      this.#clearDelegatedActivity(threadId);
      this.#delegationChildMembership.delete(threadId);
      throw error;
    }
    if (!this.#officialRuntimeScope.owner.isTurnCompleted(threadId, turnId)) {
      this.#activeOfficialTurns.set(threadId, turnId);
    }
    this.#syncOfficialDelegatedActivity(threadId);
    try {
      const pendingTerminal = this.#pendingOfficialTerminalStatuses.get(threadId);
      await this.#repository.setDelegationStatus(delegationId, pendingTerminal ?? "running");
      this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
      this.clientEvents.changed(threadId, "thread/start");
      if (this.#options.externalOnly && thread) {
        const announcedThread: JsonObject = {
          ...thread,
          ...(renamed && input.title ? { name: input.title } : {}),
          turns: [],
        };
        // Announce the official child Thread across SharedThreadOwner -> SharedThreadBridge
        // so already-connected Desktop / SSH Remote clients add it without restarting.
        await this.#writer
          .json({
            method: "thread/started",
            emittedAtMs: Date.now(),
            params: { thread: announcedThread },
          })
          .catch((error: unknown) => this.#diagnose(error));
      }
      return {
        delegationId,
        parentThreadId: input.parentThreadId,
        threadId,
        turnId,
        harnessId: "codex",
        deepLink: `codex://threads/${threadId}`,
        status: pendingTerminal ?? "running",
        cwd: thread && typeof thread.cwd === "string" ? thread.cwd : cwd,
        ...(model || thinkingOptionId
          ? {
              configuration: {
                requested: selection,
                effective: {
                  ...(startedResult && typeof startedResult.model === "string"
                    ? {
                        effectiveModel: officialCodexModelRef(
                          startedResult.model,
                          typeof startedResult.serviceTier === "string"
                            ? startedResult.serviceTier
                            : null,
                        ),
                      }
                    : {}),
                },
              },
            }
          : {}),
        next: {
          read: `codexhost thread read ${threadId}`,
          wait: `codexhost thread wait ${threadId} --timeout-ms 30000`,
        },
      };
    } catch (error) {
      this.#activeOfficialTurns.delete(threadId);
      this.#signalActiveWorkChanged();
      await this.#repository.removeDelegation(delegationId).catch(() => undefined);
      if (role) await this.#repository.removeOfficialRoleSnapshot(threadId).catch(() => undefined);
      await this.#requestOfficial("thread/delete", { threadId }).catch(() => undefined);
      this.#clearDelegatedActivity(threadId);
      this.#delegationChildMembership.delete(threadId);
      throw error;
    } finally {
      this.#pendingOfficialDelegationThreads.delete(threadId);
      this.#pendingOfficialTerminalStatuses.delete(threadId);
      this.#syncOfficialDelegatedActivity(threadId);
    }
  }

  async #sendOfficialDelegationThread(input: ThreadSendInput): Promise<ThreadSendResult> {
    if (!input.message?.trim()) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Message must not be empty");
    }
    const hasLiveActiveTurn = this.#hasLiveActiveOfficialTurn(input.threadId);
    const liveActiveTurnId = hasLiveActiveTurn
      ? this.#officialRuntimeScope.owner.activeTurnId(input.threadId)
      : undefined;
    const current = await readOfficialThreadWithRecentTurns(
      (method, params) => this.#requestOfficial(method, params),
      input.threadId,
      { turnLimit: 5, includeIdleTurns: hasLiveActiveTurn },
    );
    if (isRecord(current.error)) throw officialThreadReadError(current.error);
    if (!isRecord(current.result)) {
      throw new DelegationControlError("INTERNAL_ERROR", "Official Thread read returned no result");
    }
    const currentThread = isRecord(current.result.thread) ? current.result.thread : null;
    const currentTurns =
      currentThread && Array.isArray(currentThread.turns) ? currentThread.turns : [];
    // A live local observer is evidence of an active Turn until this read returns
    // the matching Turn's terminal header. An unrelated completed Turn is not enough.
    if (!input.steer && hasLiveActiveTurn) {
      const matchingTurn = liveActiveTurnId
        ? currentTurns.find((turn) => isRecord(turn) && turn.id === liveActiveTurnId)
        : undefined;
      const matchingStatus = isRecord(matchingTurn) ? matchingTurn.status : undefined;
      if (
        !isRecord(matchingTurn) ||
        !["completed", "failed", "interrupted", "cancelled"].includes(matchingStatus as string)
      ) {
        throw new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");
      }
    }
    const turnInput = {
      threadId: input.threadId,
      input: [{ type: "text", text: input.message }],
      ...(input.sourceHostId ? { [THREAD_REFERENCE_SOURCE_HOST_PARAM]: input.sourceHostId } : {}),
    };
    const knownActiveTurnId = input.steer
      ? this.#liveActiveOfficialTurnId(input.threadId)
      : undefined;
    if (officialThreadBusy(currentThread, knownActiveTurnId)) {
      const latestTurn =
        currentThread && Array.isArray(currentThread.turns) ? currentThread.turns.at(-1) : null;
      const turnId =
        isRecord(latestTurn) &&
        typeof latestTurn.id === "string" &&
        (latestTurn.status === "inProgress" || latestTurn.status === "running")
          ? latestTurn.id
          : (knownActiveTurnId ?? this.#activeOfficialTurnId(input.threadId));
      if (!input.steer || !turnId) {
        throw new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");
      }
      if (!input[AUTOMATIC_THREAD_DELIVERY]) {
        await this.#notifyGroupDirectInput(input.threadId, { steerActiveTurn: true, turnId });
      }
      const response = await this.#requestOfficial("turn/steer", {
        ...turnInput,
        expectedTurnId: turnId,
      });
      if (isRecord(response.error)) {
        // Explicit rejection is safe to retry; the next send rereads the current Turn.
        throw new DelegationControlError(
          "DELEGATION_FAILED",
          typeof response.error.message === "string" ? response.error.message : "Turn steer failed",
          { notStarted: true },
        );
      }
      if (!isRecord(response.result) || response.result.turnId !== turnId) {
        throw new Error("Official turn/steer returned no matching Turn identity");
      }
      return officialSendResult(input.threadId, turnId);
    }
    // Read stays idle after unsubscribe and does not resubscribe. Resume does, and
    // excludeTurns keeps paginated history out of the response without replacing config.
    const resumedThread = await ensureOfficialThreadSubscribedForSend({
      threadId: input.threadId,
      resumeThread: () =>
        this.#requestOfficial("thread/resume", {
          threadId: input.threadId,
          excludeTurns: true,
        }),
    });
    if (officialThreadBusy(resumedThread)) {
      throw new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");
    }
    const resumedStatus = isRecord(resumedThread.status) ? resumedThread.status.type : undefined;
    // Automatic delivery must stay queued: turn/start can accept before the Turn fails again.
    const retryReason =
      resumedStatus === "systemError" ? officialRetryReason(currentThread, input) : undefined;
    if (resumedStatus !== "idle" && !retryReason) {
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        "Official Thread is not idle after resume",
        { notStarted: true },
      );
    }
    let beforeSend: (() => void) | undefined;
    if (retryReason === "overload") {
      const { threadId } = input;
      const hasRunningTurn = [currentThread, resumedThread].some(
        (thread) => Array.isArray(thread?.turns) && thread.turns.some(officialTurnRunning),
      );
      // Recheck at dispatch, immediately before the runtime registers this pending start.
      beforeSend = () => {
        if (hasRunningTurn || this.#hasActiveOrPendingOfficialTurn(threadId)) {
          throw new DelegationControlError("THREAD_BUSY", "Thread already has an active Turn");
        }
      };
      beforeSend();
    }
    if (!input[AUTOMATIC_THREAD_DELIVERY]) {
      await this.#notifyGroupDirectInput(input.threadId);
    }
    const response = await this.#requestOfficial("turn/start", turnInput, true, beforeSend);
    if (isRecord(response.error)) {
      // app-server answered turn/start with an error, so no Turn was started.
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        typeof response.error.message === "string" ? response.error.message : "Turn start failed",
        { notStarted: true },
      );
    }
    const result = isRecord(response.result) ? response.result : null;
    const turn = result && isRecord(result.turn) ? result.turn : null;
    const turnId = turn && typeof turn.id === "string" ? turn.id : null;
    if (!turnId) throw new Error("Official turn/start returned no Turn identity");
    if (!this.#officialRuntimeScope.owner.isTurnCompleted(input.threadId, turnId)) {
      this.#activeOfficialTurns.set(input.threadId, turnId);
    }
    return officialSendResult(input.threadId, turnId);
  }

  async #renameOfficialDelegationThread(input: ThreadRenameInput): Promise<ThreadRenameResult> {
    const response = await this.#requestOfficial("thread/name/set", {
      threadId: input.threadId,
      name: input.title,
    });
    if (isRecord(response.error)) {
      const message =
        typeof response.error.message === "string" && response.error.message.trim()
          ? response.error.message
          : "Official Thread could not be renamed";
      const notFound =
        isOfficialThreadMissing(message) ||
        /not found|unknown thread|does not exist/iu.test(message);
      throw new DelegationControlError(
        notFound ? "THREAD_NOT_FOUND" : "DELEGATION_FAILED",
        message,
      );
    }
    this.clientEvents.changed(input.threadId, "thread/name/updated");
    if (this.#options.externalOnly) {
      await this.#writer
        .json({
          method: "thread/name/updated",
          params: { threadId: input.threadId, threadName: input.title },
        })
        .catch((error: unknown) => this.#diagnose(error));
    }
    return { threadId: input.threadId, harnessId: "codex", title: input.title };
  }

  async #cancelOfficialDelegationThread(input: ThreadCancelInput): Promise<ThreadCancelResult> {
    let turnId = this.#liveActiveOfficialTurnId(input.threadId);
    if (!turnId) {
      const current = await readOfficialThreadWithRecentTurns(
        (method, params) => this.#requestOfficial(method, params),
        input.threadId,
        { turnLimit: 1, includeIdleTurns: true },
      );
      if (isRecord(current.error) || !isRecord(current.result)) {
        throw new DelegationControlError("THREAD_NOT_FOUND", "Official Thread was not found");
      }
      const currentThread = isRecord(current.result.thread) ? current.result.thread : null;
      const currentTurns =
        currentThread && Array.isArray(currentThread.turns) ? currentThread.turns : [];
      const latestTurn = currentTurns.at(-1);
      if (
        isRecord(latestTurn) &&
        typeof latestTurn.id === "string" &&
        (latestTurn.status === "inProgress" || latestTurn.status === "running")
      ) {
        turnId = latestTurn.id;
      } else {
        return { threadId: input.threadId, turnId: null, harnessId: "codex", cancelled: false };
      }
    }
    await this.#notifyGroupTurnInterrupted(input.threadId, turnId);
    const response = await this.#requestOfficial("turn/interrupt", {
      threadId: input.threadId,
      turnId,
    });
    if (isRecord(response.error)) {
      const rechecked = await readOfficialThreadWithRecentTurns(
        (method, params) => this.#requestOfficial(method, params),
        input.threadId,
        { turnLimit: 1, includeIdleTurns: true },
      ).catch(() => undefined);
      const recheckedResult = rechecked && isRecord(rechecked.result) ? rechecked.result : null;
      const recheckedThread =
        recheckedResult && isRecord(recheckedResult.thread) ? recheckedResult.thread : null;
      if (
        recheckedThread &&
        recheckedThread.id === input.threadId &&
        !officialThreadBusy(recheckedThread)
      ) {
        if (this.#activeOfficialTurns.get(input.threadId) === turnId) {
          this.#activeOfficialTurns.delete(input.threadId);
          this.#signalActiveWorkChanged();
        }
        return { threadId: input.threadId, turnId: null, harnessId: "codex", cancelled: false };
      }
      throw new DelegationControlError(
        "DELEGATION_FAILED",
        typeof response.error.message === "string" ? response.error.message : "Turn cancel failed",
      );
    }
    return { threadId: input.threadId, turnId, harnessId: "codex", cancelled: true };
  }

  async #readFullOfficialDelegationThread(threadId: string, input?: ThreadReadInput) {
    const request = (method: string, params: JsonObject) => this.#requestOfficial(method, params);
    const response = await readOfficialDelegationThread(request, threadId, input);
    if (isRecord(response.error)) throw officialThreadReadError(response.error);
    const result = isRecord(response.result) ? response.result : null;
    const thread = result && isRecord(result.thread) ? result.thread : null;
    if (!thread)
      throw new DelegationControlError("INTERNAL_ERROR", "Official Thread read returned no Thread");
    const turns = Array.isArray(thread.turns)
      ? thread.turns.filter((turn): turn is JsonObject => isRecord(turn))
      : [];
    const running =
      this.#hasActiveOfficialTurn(threadId) ||
      (isRecord(thread.status) && thread.status.type === "active");
    return { threadId, harnessId: "codex" as const, thread, turns, running };
  }

  async #readOfficialDelegationThread(input: ThreadReadInput): Promise<DelegationThreadSnapshot> {
    const applyHistory = this.#asyncQuestions.captureHistory(input.threadId);
    const source = await this.#readFullOfficialDelegationThread(input.threadId, input);
    if (!wasOfficialStatusProbeHistorySkipped()) {
      // Only Turns the full history places before the newest window are provably out of it;
      // a Turn the read does not list may still be running and must keep its questions.
      const evictedTurnIds = new Set<string>();
      for (const turn of source.turns.slice(0, -NATIVE_ASYNC_QUESTION_WINDOW))
        if (typeof turn.id === "string") evictedTurnIds.add(turn.id);
      const history = applyHistory(source.turns.slice(-NATIVE_ASYNC_QUESTION_WINDOW), {
        updatedAt: source.thread.updatedAt,
        evictedTurnIds,
      });
      if (history.removed > 0)
        this.clientEvents.changed(input.threadId, "codexhost/thread/questions/updated");
    }
    const roleSnapshot = await this.#repository.getOfficialRoleSnapshot(input.threadId);
    const snapshot = projectDelegationThreadSnapshot({
      ...input,
      ...source,
      ...(roleSnapshot ? { roleSnapshot } : {}),
    });
    const delegation = await this.#repository.getDelegationByChild(
      hostThreadIdSchema.parse(input.threadId),
      { includeDetached: true },
    );
    if (delegation && delegation.status !== snapshot.status) {
      await this.#repository.setDelegationStatus(delegation.delegationId, snapshot.status);
    }
    return snapshot;
  }

  #asyncQuestionPrefix(): string {
    return `${this.#consoleRequestPrefix}question:${this.#officialRuntimeScope.owner.generation}:`;
  }

  #pendingDelegationQuestions(threadId: string): DelegationPendingQuestion[] {
    const pending = delegationQuestions(
      this.#client.nativeQuestions(threadId),
      this.#asyncQuestions.pending(threadId, this.#asyncQuestionPrefix()),
    );
    const shared = sharedDelegationQuestions(this.#pendingDesktopQuestions.values(), threadId);
    return [...this.#questions.read(threadId), ...shared, ...pending];
  }

  async #answerDelegationQuestion(input: ThreadAnswerInput): Promise<ThreadAnswerResult> {
    if (input.result === undefined)
      throw new DelegationControlError("INVALID_ARGUMENT", "Question reply result is required");
    const native = this.#client
      .nativeQuestions(input.threadId)
      .find((pending) => pending.requestId === input.interactionId);
    if (native) {
      const accepted = await this.#client
        .nativeChannel()
        .respond(input.interactionId, input.threadId, input.result);
      if (!accepted)
        throw new DelegationControlError("QUESTION_NOT_PENDING", "Question is no longer pending");
      return {
        threadId: input.threadId,
        interactionId: input.interactionId,
        turnId: native.turnId,
        harnessId: "codex",
        status: "running",
        next: {
          read: `codexhost thread read ${input.threadId}`,
          wait: `codexhost thread wait ${input.threadId} --timeout-ms 30000`,
        },
      };
    }
    const shared = findSharedDelegationQuestion(this.#pendingDesktopQuestions.values(), input);
    if (shared) {
      const reply = sharedDelegationReply(shared, input);
      await this.#respondSharedQuestion(reply.response);
      return reply.result;
    }
    const prefix = this.#asyncQuestionPrefix();
    if (
      typeof input.interactionId !== "string" ||
      !input.interactionId.startsWith(`${prefix}async:`)
    )
      return this.#questions.answer(input);
    const pending = this.#asyncQuestions.find(input.interactionId, prefix);
    if (!pending || pending.turnId === undefined || pending.claimed)
      throw new DelegationControlError("QUESTION_NOT_PENDING", "Question is no longer pending");
    if (pending.threadId !== input.threadId)
      throw new DelegationControlError("INVALID_ARGUMENT", "Question belongs to another Thread");
    const answer = isRecord(input.result) ? input.result.answer : undefined;
    if (typeof answer !== "string" || !answer.trim())
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Async Question requires a non-empty answer",
      );
    const generation = this.#officialRuntimeScope.owner.generation;
    let accepted: boolean;
    try {
      accepted = await this.#asyncQuestions.respond(
        input.interactionId,
        input.threadId,
        { answers: { [pending.question.id]: { answers: [answer] } } },
        prefix,
        async (method, params) => {
          if (!this.#options.externalOnly && method === "turn/start") {
            const resumed = await this.#requestClientNative("thread/resume", {
              threadId: input.threadId,
              excludeTurns: true,
            });
            if ("error" in resumed) return resumed;
          }
          const reply = await (this.#options.externalOnly
            ? this.#client.nativeChannel().request(method, params)
            : this.#requestClientNative(method, params));
          return generation === this.#officialRuntimeScope.owner.generation
            ? reply
            : { error: { code: -32094, message: "Host generation changed; refresh the Thread" } };
        },
      );
    } finally {
      this.clientEvents.changed(input.threadId, "codexhost/thread/questions/updated");
      this.#syncOfficialDelegatedActivity(input.threadId);
    }
    if (!accepted)
      throw new DelegationControlError("QUESTION_NOT_PENDING", "Question is no longer pending");
    const answeredItems = extractClientQuestionAnswerItems(
      { type: "question", questions: [pending.question] },
      { answers: { [pending.question.id]: { answers: [answer] } } },
    );
    this.#recordLocalGroupQuestionAnswer({
      threadId: input.threadId,
      requestId: input.interactionId,
      turnId: pending.turnId,
      allowSticky: true,
      items: answeredItems,
    });
    return {
      threadId: input.threadId,
      interactionId: input.interactionId,
      turnId: pending.turnId,
      harnessId: "codex",
      status: "running",
      next: {
        read: `codexhost thread read ${input.threadId}`,
        wait: `codexhost thread wait ${input.threadId} --timeout-ms 30000`,
      },
    };
  }

  async #listDelegationThreads(input: ThreadListInput): Promise<DelegationThreadListResult> {
    const [sortKey, sortDirection] = input.sort.split("-") as [string, "asc" | "desc"];
    const request: JsonRpcRequest = {
      id: `codexhost:delegation-list:${randomUUID()}`,
      method: "thread/list",
      params: {
        cwd: input.cwd ? [input.cwd] : null,
        limit: input.limit,
        cursor: input.cursor ?? null,
        sortKey: `${sortKey}_at`,
        sortDirection,
      },
    };
    const decoded = decodeThreadListRequest(request);
    if (!decoded) throw new Error("Delegation thread/list request could not be decoded");
    const [{ records, sharedOwners, officialImportTimes }, delegations, sidebar] =
      await Promise.all([
        this.#localThreadCatalog(),
        this.#repository.listDelegations(),
        this.#readListSidebarContext(),
      ]);
    const shared = this.#options.sharedThreads;
    const sharedThreads = shared ? await shared.list(decoded.params) : undefined;
    const sharedIds = new Set<string>(
      (sharedThreads ?? []).flatMap((row) => (typeof row.id === "string" ? [row.id] : [])),
    );
    const officialGeneration = this.#officialRuntimeScope.owner.generation;
    const autoStateDbOnly = await this.#officialStateDbProbe.canUseStateDbOnly(officialGeneration);
    const result = await aggregateThreadList({
      query: decoded,
      records,
      officialImportTimes,
      ...(sharedThreads ? { sharedThreads } : {}),
      officialRemainderCache: this.#officialThreadListRemainderCache,
      autoStateDbOnly,
      hasLegacyOfficialRollouts: () => this.#officialStateDbProbe.hasLegacyRollouts(),
      onStateDbFallback: () => this.#officialStateDbProbe.markFallback(officialGeneration),
      runtimeFor: (threadId) => this.#listRuntimeState(threadId),
      isHiddenFromSidebar: sidebar.isHiddenFromSidebar,
      requestOfficialPage: async (params) => {
        const page = officialThreadListPageFromResponse(
          await this.#requestOfficial("thread/list", params),
        );
        return { ...page, data: sidebar.attachOfficial(page.data) };
      },
    });
    const owners = new Map<string, string>(sharedOwners);
    if (shared && sharedIds.size > 0) {
      const missingSharedIds = result.data.flatMap((entry) => {
        if (typeof entry.id !== "string" || !sharedIds.has(entry.id) || owners.has(entry.id)) {
          return [];
        }
        const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
        if (input.cwdPrefix !== undefined && !withinCwdPrefix(cwd, input.cwdPrefix)) return [];
        return [entry.id];
      });
      for (
        let offset = 0;
        offset < missingSharedIds.length;
        offset += THREAD_OWNERSHIP_LIST_MAX_LENGTH
      ) {
        const resolved = await shared.ownership(
          missingSharedIds.slice(offset, offset + THREAD_OWNERSHIP_LIST_MAX_LENGTH),
        );
        for (const [id, harnessId] of resolved) owners.set(id, harnessId);
      }
    }
    const parents = new Map<string, string>(
      delegations.map((delegation) => [
        delegation.childHostThreadId,
        delegation.parentHostThreadId,
      ]),
    );
    const threads = await Promise.all(
      result.data.flatMap((entry) => {
        if (typeof entry.id !== "string") return [];
        const threadId = entry.id;
        const cwd = typeof entry.cwd === "string" ? entry.cwd : undefined;
        const inPrefix = input.cwdPrefix === undefined || withinCwdPrefix(cwd, input.cwdPrefix);
        const isShared = sharedIds.has(threadId);
        const record = isShared
          ? undefined
          : records.find((candidate) => candidate.hostThreadId === threadId);
        const harnessId = isShared
          ? owners.get(threadId)
          : (owners.get(threadId) ?? record?.harnessId ?? "codex");
        // Never mislabel a shared External Thread as native Codex when ownership is unconfirmed.
        if (!harnessId) return [];
        const isOfficial = !isShared && !record && !owners.has(threadId);
        const status = delegationThreadStatus(entry.status, isOfficial);
        const parentThreadId =
          parents.get(threadId) ??
          (typeof entry.parentThreadId === "string" ? entry.parentThreadId : undefined);
        // The Registry filters out rows outside cwdPrefix after merging sources; skip detail
        // reads here so out-of-prefix running Threads never read Turn history.
        const detailsPromise = inPrefix
          ? this.#threadListDetails(entry, harnessId, record, status, isOfficial)
          : Promise.resolve<ThreadListDetails>({});
        return [
          detailsPromise.then((details) =>
            rememberNativeListSeconds(
              {
                threadId,
                harnessId,
                deepLink: `codex://threads/${threadId}`,
                status,
                ...(cwd !== undefined ? { cwd } : {}),
                ...(typeof entry.name === "string"
                  ? { title: entry.name }
                  : typeof entry.preview === "string"
                    ? { title: entry.preview }
                    : {}),
                // The Registry merges several sessions by these, so keep the fields the page sorted by.
                ...listTimestamp("createdAt", entry.createdAt),
                ...listTimestamp("updatedAt", entry.updatedAt),
                ...listTimestamp("recencyAt", entry.recencyAt),
                ...(parentThreadId ? { parentThreadId } : {}),
                ...threadRoleFields(record?.roleSnapshot ?? entry.roleSnapshot),
                ...details,
              },
              // Seconds a Date cannot hold are left off the row but still order the merge.
              nativeSeconds(entry),
            ),
          ),
        ];
      }),
    );
    return { threads, nextCursor: result.nextCursor };
  }

  /** Model and Thinking for a listed Thread, and its Turn count and start while it runs. */
  async #threadListDetails(
    entry: JsonObject,
    harnessId: string,
    record: StoredThreadSummaryV1 | undefined,
    status: DelegationThreadStatus,
    isOfficial: boolean,
  ): Promise<ThreadListDetails> {
    if (isOfficial) {
      const selection = officialSelectionDetails(entry);
      if (status !== "running") return selection;
      const turns = await officialTurnDetails((params) =>
        this.#requestOfficial("thread/turns/list", { threadId: entry.id as string, ...params }),
      );
      return { ...selection, ...turns };
    }
    if (!record) {
      // Another Host's shared External Thread: only the selection its row carries is known here.
      return typeof entry.model === "string"
        ? externalSelectionDetails(harnessId, entry.model)
        : {};
    }
    const live = this.#externalRuntime.get(record.hostThreadId);
    const selection = externalSelectionDetails(
      record.harnessId,
      live?.transportModelId ?? record.transportModelId,
    );
    if (status !== "running") return selection;
    const full = await this.#repository.find(record.hostThreadId);
    if (!full) return selection;
    const activeTurnId = live?.activeTurnId;
    const startedAtMs = activeTurnId
      ? live.projectedTurns.get(activeTurnId)?.projector.startedAtMs
      : undefined;
    return {
      ...selection,
      ...externalTurnDetails(
        full,
        activeTurnId
          ? { turnId: activeTurnId, ...(startedAtMs !== undefined ? { startedAtMs } : {}) }
          : undefined,
      ),
    };
  }

  async #confirmNativeThreadArchivedState(threadId: string): Promise<{ confirmed: boolean }> {
    let fresh = true;
    const observe = (value: JsonValue): void => {
      if (
        value === null ||
        (isRecord(value) &&
          value.method === "thread/unarchived" &&
          isRecord(value.params) &&
          value.params.threadId === threadId)
      )
        fresh = false;
    };
    this.#nativeSettingsNotifications.add(observe);
    try {
      const result = await confirmNativeThreadArchived({
        threadId,
        isNativeOwner: async () => (await this.#locateExternalThread(threadId)).kind === "official",
        initializeOfficial: async () => {
          if (this.#options.externalOnly) await this.#initializeSharedOfficial();
        },
        currentGeneration: () =>
          fresh && this.#officialRuntimeScope.gate.phase === "ready"
            ? this.#officialRuntimeScope.owner.generation
            : null,
        requestOfficial: (params) => this.#officialRuntime.request("thread/list", params),
      });
      return { confirmed: fresh && result.confirmed };
    } finally {
      this.#nativeSettingsNotifications.delete(observe);
    }
  }

  async #recoverZeroTurnOfficialHandoffArchive(
    threadId: string,
    archiveError: { code: number; message: string },
    origin: "client" | "desktop",
  ): Promise<boolean> {
    let sawOfficialDeleted = false;
    const observeDeleted = (value: JsonValue): void => {
      if (
        isRecord(value) &&
        value.method === "thread/deleted" &&
        isRecord(value.params) &&
        value.params.threadId === threadId
      ) {
        sawOfficialDeleted = true;
      }
    };
    if (origin === "desktop") this.#nativeSettingsNotifications.add(observeDeleted);
    try {
      return await recoverZeroTurnOfficialHandoffArchive({
        threadId,
        archiveError,
        hasThreadHandoff: async (id) => (await this.#repository.getThreadHandoff(id)) !== null,
        confirmArchived: (id) => this.#confirmNativeThreadArchivedState(id),
        requestOfficial: (method, params) =>
          this.#requestOfficial(method, params, origin !== "client"),
        forgetDeletedThread: (id) => this.#forgetDeletedThread(id),
        notifyDeleted: async (id) => {
          if (origin !== "desktop") return;
          if (!sawOfficialDeleted) {
            await this.#writer.json({ method: "thread/deleted", params: { threadId: id } });
          }
          this.clientEvents.changed(id, "thread/deleted");
        },
      });
    } finally {
      if (origin === "desktop") this.#nativeSettingsNotifications.delete(observeDeleted);
    }
  }

  async #archiveOfficialThread(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
    threadId: string,
  ): Promise<void> {
    if (this.#options.externalOnly) {
      await this.#forwardOfficialRequest(request, frame);
      return;
    }
    const handoff = await this.#repository.getThreadHandoff(threadId).catch((error: unknown) => {
      this.#diagnose(error);
      return null;
    });
    if (handoff === null) {
      await this.#forwardOfficialRequest(request, frame);
      return;
    }
    this.#dispatchDesktopReply(
      request,
      async () => {
        let response: JsonObject;
        try {
          response = await this.#requestOfficial("thread/archive", requestObject(request));
        } catch (error) {
          await this.#writer.json(
            error instanceof DelegationControlError
              ? rpcError(request, -32602, errorMessage(error))
              : rpcError(request, -32001, "Official request failed; retry explicitly"),
          );
          return;
        }
        if (!isRecord(response.error)) {
          await this.#writer.json(
            rpcEnvelope(request, { result: (response.result ?? {}) as JsonValue }),
          );
          return;
        }
        const archiveError = {
          code: typeof response.error.code === "number" ? response.error.code : -32603,
          message:
            typeof response.error.message === "string"
              ? response.error.message
              : "Official thread/archive failed",
        };
        const recovered = await this.#recoverZeroTurnOfficialHandoffArchive(
          threadId,
          archiveError,
          "desktop",
        );
        if (recovered) {
          await this.#writer.json(rpcEnvelope(request, { result: { deleted: true } }));
          return;
        }
        await this.#writer.json(rpcError(request, archiveError.code, archiveError.message));
      },
      threadId,
    );
  }

  async #confirmThreadArchived(request: JsonRpcRequest): Promise<void> {
    const parsed = threadArchiveConfirmParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid archive confirmation params"));
      return;
    }
    const result = await this.#confirmNativeThreadArchivedState(parsed.data.threadId);
    await this.#writer.json(rpcEnvelope(request, { result }));
  }

  async #readThreadCatalog(request: JsonRpcRequest): Promise<void> {
    const parsed = threadCatalogReadParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread catalog params"));
      return;
    }
    try {
      const sharedStoreOwner = this.#activeSharedExternalStoreOwner();
      const sidebar = await this.#readListSidebarContext();
      const result = await readThreadCatalog({
        includeArchived: parsed.data.includeArchived ?? false,
        ...(parsed.data.officialCursor ? { officialCursor: parsed.data.officialCursor } : {}),
        ...(parsed.data.scope ? { scope: parsed.data.scope } : {}),
        readLocal: () =>
          sharedStoreOwner
            ? this.#readSharedStoreCatalog(sharedStoreOwner)
            : this.#localThreadCatalog(),
        readContinuationImportTimes: async () =>
          readOfficialImportTimes(
            this.#officialRuntimeScope.permanentHome,
            await this.#repository.listSummaries(),
          ),
        ...(!sharedStoreOwner && this.#options.sharedThreads
          ? { sharedThreads: this.#options.sharedThreads }
          : {}),
        runtimeFor: (id) => sharedStoreOwner?.listRuntimeState(id) ?? this.#listRuntimeState(id),
        isHiddenFromSidebar: sidebar.isHiddenFromSidebar,
        ...(this.#options.externalOnly
          ? { initializeOfficial: () => this.#initializeSharedOfficial() }
          : {}),
        requestOfficialPage: async (params: JsonObject) => {
          const page = officialThreadListPageFromResponse(
            await this.#officialRuntime.request("thread/list", params),
          );
          return { ...page, data: sidebar.attachOfficial(page.data) };
        },
        diagnose: (line) => this.#diagnose(line),
      });
      if (sharedStoreOwner && this.#options.sharedThreads) {
        this.#options.sharedThreads.rememberKnown(
          result.ownership
            .filter((entry) => entry.owner === "external")
            .map((entry) => entry.threadId),
        );
      }
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
    } catch (error) {
      await this.#writer.json(
        error instanceof OfficialThreadListError
          ? rpcEnvelope(request, { error: error.rpcError })
          : rpcError(request, -32082, "Thread catalog aggregation failed"),
      );
    }
  }

  async #listThreads(
    request: JsonRpcRequest,
    listRequest: DecodedThreadListRequest,
    origin: HostRequestOrigin,
    requireComplete = false,
  ): Promise<void> {
    const timing = new ThreadListTiming();
    let ok = false;
    try {
      const sharedStoreOwner = this.#activeSharedExternalStoreOwner();
      const [{ records, placements, officialImportTimes }, sidebar] = await timing.measure(
        "store",
        () =>
          Promise.all([
            sharedStoreOwner
              ? this.#readSharedStoreCatalog(sharedStoreOwner)
              : this.#localThreadCatalog(requireComplete),
            this.#readListSidebarContext(),
          ]),
      );
      timing.counts.mappingRecords = records.length;
      timing.counts.placements = placements.length;
      const placementById = new Map(
        placements.map((entry) => [entry.hostThreadId as string, entry]),
      );
      const sharedCatalog = this.#options.sharedThreads;
      const sharedThreads =
        !sharedStoreOwner && sharedCatalog
          ? await timing.measure("shared_catalog", () =>
              sharedCatalog.list(listRequest.params, { requireComplete }),
            )
          : undefined;
      timing.counts.sharedRows = sharedThreads?.length ?? 0;
      if (!sharedStoreOwner) {
        await this.#refreshSubagentListStatuses(records, listRequest, placementById);
      }
      const skipOfficial = requireComplete || (this.#options.externalOnly && origin !== "client");
      const officialGeneration = this.#officialRuntimeScope.owner.generation;
      const autoStateDbOnly = skipOfficial
        ? false
        : await this.#officialStateDbProbe.canUseStateDbOnly(officialGeneration);
      const result = await timing.measure("aggregate", () =>
        aggregateThreadList({
          query: listRequest,
          records,
          officialImportTimes,
          ...(sharedThreads ? { sharedThreads } : {}),
          ...(origin === "client" ? { timing } : {}),
          ...(skipOfficial
            ? {}
            : {
                officialRemainderCache: this.#officialThreadListRemainderCache,
                autoStateDbOnly,
                hasLegacyOfficialRollouts: () => this.#officialStateDbProbe.hasLegacyRollouts(),
                onStateDbFallback: () =>
                  this.#officialStateDbProbe.markFallback(officialGeneration),
              }),
          runtimeFor: (threadId) =>
            sharedStoreOwner?.listRuntimeState(threadId) ?? this.#listRuntimeState(threadId),
          placementOf: (threadId) => placementById.get(threadId),
          isHiddenFromSidebar: sidebar.isHiddenFromSidebar,
          requestOfficialPage: async (params) => {
            if (skipOfficial) return { data: [], nextCursor: null, backwardsCursor: null };
            let official;
            try {
              official = officialThreadListPageFromResponse(
                await (this.#options.externalOnly
                  ? this.#requestOfficial("thread/list", params)
                  : this.#officialRuntime.request("thread/list", params)),
              );
            } catch (error) {
              // Native Codex is optional for the shared external service. An
              // unavailable binary must not hide external rows; protocol errors
              // remain visible instead of being silently converted to an empty list.
              if (
                this.#options.externalOnly &&
                origin === "client" &&
                error instanceof OfficialAdmissionError &&
                error.code === "unavailable"
              ) {
                timing.counts.officialUnavailable++;
                return { data: [], nextCursor: null, backwardsCursor: null };
              }
              throw error;
            }
            return { ...official, data: sidebar.attachOfficial(official.data) };
          },
        }),
      );
      timing.counts.returnedRows = result.data.length;
      if (sharedStoreOwner && sharedCatalog) {
        sharedCatalog.rememberKnown(
          result.data.flatMap((row) =>
            row.modelProvider === "codexhost" && typeof row.id === "string" ? [row.id] : [],
          ),
        );
      }
      await this.#writer.json(
        rpcEnvelope(request, { result: requireComplete ? { ...result, complete: true } : result }),
      );
      ok = true;
    } catch (error) {
      if (error instanceof OfficialThreadListError) {
        await this.#writer.json(rpcEnvelope(request, { error: error.rpcError }));
        return;
      }
      await this.#writer.json(rpcError(request, -32082, "Thread list aggregation failed"));
      this.#diagnose(error);
    } finally {
      if (origin === "client")
        timing.report(request.id, listRequest, ok, (line) => this.#diagnose(line));
    }
  }

  #readListSidebarContext() {
    return readThreadListSidebarContext({
      readOfficialRoleSnapshots: () => this.#repository.listOfficialRoleSnapshots(),
      ensureGroupVisibility: () => this.#groups.ensureSidebarVisibilityIndex(),
      isHiddenFromSidebar: (id) =>
        this.#schedules.isHiddenFromSidebar(id) || this.#groups.isHiddenFromSidebar(id),
      overlayOfficialRows: (rows) =>
        overlayDelegatedOfficialRows(rows, this.#options.delegatedThreadActivity),
    });
  }

  #activeSharedExternalStoreOwner():
    NonNullable<AppServerHostOptions["sharedExternalStoreOwner"]> | undefined {
    const owner = this.#options.sharedExternalStoreOwner;
    return owner && !owner.isClosed() ? owner : undefined;
  }

  async #readSharedStoreCatalog(
    owner: NonNullable<AppServerHostOptions["sharedExternalStoreOwner"]>,
  ): Promise<LocalThreadCatalog> {
    const [records, storedPlacements] = await Promise.all([
      this.#repository.listSummaries(),
      this.#repository.listSectionPlacements(),
    ]);
    const officialImportTimes = await readOfficialImportTimes(
      this.#officialRuntimeScope.permanentHome,
      records,
    );
    return {
      records,
      placements: owner.projectSectionPlacements(storedPlacements),
      officialImportTimes,
    };
  }

  async #localThreadCatalog(requireComplete = false): Promise<LocalThreadCatalog> {
    const local = await this.#readLocalThreadCatalog();
    return this.#excludeSharedThreadCopies(local, requireComplete);
  }

  async #readLocalThreadCatalog(rawPlacements = false): Promise<LocalThreadCatalog> {
    const [records, storedPlacements] = await Promise.all([
      this.#repository.listSummaries(),
      this.#repository.listSectionPlacements(),
    ]);
    // Matched against every local record, so a shared-owned Thread still hides its official import.
    const officialImportTimes = await readOfficialImportTimes(
      this.#officialRuntimeScope.permanentHome,
      records,
    );
    // Ordinary catalog reads do not wait for native section pagination.
    const placements = rawPlacements
      ? storedPlacements
      : this.#sectionDefinitions.project(storedPlacements);
    return { records, placements, officialImportTimes };
  }

  /**
   * The shared Host owns the canonical row even when the query excludes it.
   * A viewer's Mapping Store can still hold a copy from before sharing.
   */
  async #excludeSharedThreadCopies(
    local: LocalThreadCatalog,
    requireComplete: boolean,
  ): Promise<LocalThreadCatalog> {
    const shared = this.#options.sharedThreads;
    if (!shared) return local;
    const { records, placements } = local;
    const ids = [...new Set([...records, ...placements].map((entry) => entry.hostThreadId))];
    const sharedOwners = new Map<string, string>();
    try {
      for (let offset = 0; offset < ids.length; offset += THREAD_OWNERSHIP_LIST_MAX_LENGTH) {
        const owners = await shared.ownership(
          ids.slice(offset, offset + THREAD_OWNERSHIP_LIST_MAX_LENGTH),
          requireComplete,
        );
        for (const [id, harnessId] of owners) sharedOwners.set(id, harnessId);
      }
    } catch (error) {
      if (requireComplete) throw error;
      // Without the shared Host the local store is the only catalog left.
      this.#diagnose(error);
      return local;
    }
    if (sharedOwners.size === 0) return local;
    return {
      records: records.filter((record) => !sharedOwners.has(record.hostThreadId)),
      placements: placements.filter((placement) => !sharedOwners.has(placement.hostThreadId)),
      officialImportTimes: local.officialImportTimes,
      sharedOwners,
    };
  }

  #threadStatusActive(thread: ExternalThread): boolean {
    return externalThreadActive(thread, this.#hasRunningSubagents(thread.id));
  }

  async #refreshSubagentListStatuses(
    records: readonly StoredThreadSummaryV1[],
    query: DecodedThreadListRequest,
    placementById: ReadonlyMap<string, StoredSectionPlacementV1>,
  ): Promise<void> {
    if (
      query.parentThreadId === null &&
      query.ancestorThreadId === null &&
      !query.sourceKinds?.some((kind) => kind === "subAgent" || kind === "subAgentThreadSpawn")
    ) {
      return;
    }
    const candidates = filterExternalThreadListRecords({
      records,
      query,
      runtimeFor: (threadId) => this.#listRuntimeState(threadId),
      placementOf: (threadId) => placementById.get(threadId),
    }).filter((record) => {
      if (!record.subagent) return false;
      const currentStatus = this.#subagentThreadStatuses.get(record.hostThreadId);
      const hasLiveObserver = Boolean(
        this.#runningSubagentsByParent
          .get(record.subagent.parentHostThreadId)
          ?.has(record.hostThreadId),
      );
      return currentStatus !== "active" || !hasLiveObserver;
    });
    if (candidates.length === 0) return;
    const byId = new Map(records.map((record) => [record.hostThreadId, record]));
    await Promise.all(
      candidates.map(async (record) => {
        const subagent = record.subagent;
        if (!subagent) return;
        const readStatus = this.#externalAdapters.get(record.harnessId)?.subagents?.readStatus;
        if (!readStatus) return;
        const parentRef =
          this.#externalRuntime.get(subagent.parentHostThreadId)?.record.nativeSessionRef ??
          byId.get(subagent.parentHostThreadId)?.nativeSessionRef;
        if (!parentRef) return;
        const previousStatus = this.#subagentThreadStatuses.get(record.hostThreadId);
        try {
          const status = await readStatus({
            parent: parentRef,
            nativeSubagentId: subagent.nativeSubagentId,
            cwd: record.cwd,
          });
          if (this.#subagentThreadStatuses.get(record.hostThreadId) !== previousStatus) return;
          if (status === "running" || status === "pending") {
            await this.#setSubagentThreadStatus(record.hostThreadId, "active");
          } else if (
            previousStatus === "active" &&
            (status === "completed" || status === "failed" || status === "interrupted")
          ) {
            await this.#setSubagentThreadStatus(record.hostThreadId, "idle");
          }
        } catch {
          // Best-effort status check; fall back to cached or idle state on error.
        }
      }),
    );
  }

  #isDelegationChildThread(threadId: string): Promise<boolean> {
    const cached = this.#delegationChildMembership.get(threadId);
    if (cached) return cached;
    const parsed = hostThreadIdSchema.safeParse(threadId);
    if (!parsed.success) return Promise.resolve(false);
    const pending = this.#repository.getDelegationByChild(parsed.data).then(
      (delegation) => delegation !== null,
      () => false,
    );
    this.#delegationChildMembership.set(threadId, pending);
    return pending;
  }

  #pendingDelegatedKindForExternalThread(
    thread: ExternalThread,
  ): DelegatedThreadPendingKind | undefined {
    for (const pending of this.#pendingDesktopApprovals.values()) {
      if (pending.thread === thread) return "approval";
    }
    for (const pending of this.#pendingDesktopQuestions.values()) {
      if (pending.thread === thread) return "question";
    }
    if (this.#questions.read(thread.id).length > 0) return "question";
    return undefined;
  }

  #bumpDelegatedActivitySeq(threadId: string): number {
    const next = (this.#delegatedActivitySeq.get(threadId) ?? 0) + 1;
    this.#delegatedActivitySeq.set(threadId, next);
    return next;
  }

  #clearDelegatedActivity(threadId: string): void {
    this.#bumpDelegatedActivitySeq(threadId);
    this.#delegatedActivityOwned.delete(threadId);
    this.#options.delegatedThreadActivity?.clear(threadId, this);
  }

  #closeDelegatedActivity(): void {
    this.#delegatedActivityClosed = true;
    this.#unsubscribeDelegatedThreadActivity();
    this.#unsubscribeDelegatedThreadActivity = () => {};
    for (const threadId of [...this.#delegatedActivityOwned]) {
      this.#clearDelegatedActivity(threadId);
    }
  }

  #publishDelegatedActivity(
    threadId: string,
    state: {
      readonly running: boolean;
      readonly pendingKind?: DelegatedThreadPendingKind | undefined;
    },
  ): void {
    if (this.#closeRequested || this.#delegatedActivityClosed) return;
    this.#options.delegatedThreadActivity?.update(threadId, state, this);
    if (state.running || state.pendingKind !== undefined)
      this.#delegatedActivityOwned.add(threadId);
    else this.#delegatedActivityOwned.delete(threadId);
  }

  /** Publish this Host's live delegated-child state for sibling Host connections. */
  #syncDelegatedThreadActivity(thread: ExternalThread): void {
    const activity = this.#options.delegatedThreadActivity;
    if (!activity || this.#closeRequested || this.#delegatedActivityClosed) return;
    const seq = this.#bumpDelegatedActivitySeq(thread.id);
    void this.#isDelegationChildThread(thread.id).then((delegated) => {
      if (
        !delegated ||
        this.#closeRequested ||
        this.#delegatedActivityClosed ||
        this.#delegatedActivitySeq.get(thread.id) !== seq ||
        this.#externalRuntime.get(thread.id) !== thread
      ) {
        return;
      }
      const running = this.#threadStatusActive(thread);
      const pendingKind = running ? this.#pendingDelegatedKindForExternalThread(thread) : undefined;
      this.#publishDelegatedActivity(thread.id, {
        running,
        ...(pendingKind === undefined ? {} : { pendingKind }),
      });
    });
  }

  #officialPendingKindForThread(threadId: string): DelegatedThreadPendingKind | undefined {
    let best: DelegatedThreadPendingKind | undefined;
    for (const entry of this.#officialPendingInteractionKinds.values()) {
      if (entry.threadId !== threadId) continue;
      if (entry.kind === "approval") return "approval";
      if (entry.kind === "plan-review" || best === undefined) best = entry.kind;
    }
    if (best !== undefined) return best;
    if (
      !this.#options.externalOnly &&
      this.#asyncQuestions.interactions(threadId, this.#asyncQuestionPrefix()).length > 0
    ) {
      return "question";
    }
    return this.#client.nativePendingInteractionKind(threadId);
  }

  /** Publish this Host's live official delegated-child state for sibling Host connections. */
  #syncOfficialDelegatedActivity(threadId: string): void {
    const activity = this.#options.delegatedThreadActivity;
    if (!activity || this.#closeRequested || this.#delegatedActivityClosed) return;
    const seq = this.#bumpDelegatedActivitySeq(threadId);
    void this.#isDelegationChildThread(threadId).then((delegated) => {
      if (
        !delegated ||
        this.#closeRequested ||
        this.#delegatedActivityClosed ||
        this.#delegatedActivitySeq.get(threadId) !== seq
      ) {
        return;
      }
      const pendingKind = this.#officialPendingKindForThread(threadId);
      const running =
        pendingKind !== undefined ||
        this.#hasActiveOrPendingOfficialTurn(threadId) ||
        this.#officialRuntimeScope.owner.hasActiveTurn(threadId);
      this.#publishDelegatedActivity(threadId, {
        running,
        ...(pendingKind === undefined ? {} : { pendingKind }),
      });
    });
  }

  /** Fold pending interactions into the published activeThread flags without changing the Turn. */
  #syncActiveFlagsForThread(thread: ExternalThread): void {
    if (!this.#threadStatusActive(thread)) return;
    const nextFlags = this.#activeFlagsForThread(thread);
    const currentStatus = thread.thread.status;
    const currentFlags =
      isRecord(currentStatus) &&
      currentStatus.type === "active" &&
      Array.isArray(currentStatus.activeFlags)
        ? currentStatus.activeFlags
        : null;
    if (
      currentFlags !== null &&
      currentFlags.length === nextFlags.length &&
      nextFlags.every((flag, index) => currentFlags[index] === flag)
    )
      return;
    void this.#setThreadStatus(thread, { type: "active", activeFlags: nextFlags }).catch(
      (error: unknown) => this.#diagnose(error),
    );
  }

  #listRuntimeState(threadId: string): ExternalThreadListRuntimeState | null {
    const subagentStatus = this.#subagentThreadStatuses.get(threadId);
    if (subagentStatus) return { running: subagentStatus === "active" };
    const thread = this.#externalRuntime.get(threadId);
    if (!thread) {
      const shared = this.#options.delegatedThreadActivity?.get(threadId);
      if (shared !== undefined) {
        return {
          running: true,
          ...(shared.pendingKind === undefined
            ? {}
            : { activeFlags: delegatedThreadActiveFlags(shared) }),
        };
      }
      const preview = this.#externalRuntime.detachedPreview(threadId);
      return preview ? { running: false, loaded: false, preview } : null;
    }
    const running = this.#threadStatusActive(thread);
    return {
      running,
      ...activePreviewFields(thread),
      ...(running ? { activeFlags: this.#activeFlagsForThread(thread) } : {}),
      hasSubmittedTurn:
        !thread.unsubmittedPrewarm &&
        (thread.activeTurnId !== null || thread.projectedTerminalTurnId !== null),
    };
  }

  async #sectionThreadCatalog(
    query: DecodedThreadListRequest,
    mode: "complete" | "native-fallback" | "best-effort",
    definitions?: ReadonlyMap<string, StoredThreadSection> | "official-unavailable",
  ): Promise<{
    placements: StoredSectionPlacementV1[];
    externalRows: Map<string, JsonObject>;
    attachOfficialRows?: (rows: readonly JsonObject[]) => JsonObject[];
    complete?: false;
  }> {
    const sharedStoreOwner = this.#activeSharedExternalStoreOwner();
    const shared = this.#options.sharedThreads;
    const [initialLocal, sidebar] = await Promise.all([
      this.#readLocalThreadCatalog(true),
      this.#readListSidebarContext(),
    ]);
    let local = initialLocal;
    let sharedPlacements: StoredSectionPlacementV1[] = [];
    let sharedThreads: readonly JsonObject[] = [];
    if (shared && !sharedStoreOwner) {
      const requireComplete = mode !== "best-effort";
      try {
        [local, sharedPlacements, sharedThreads] = await Promise.all([
          this.#excludeSharedThreadCopies(local, requireComplete),
          shared.placements(true),
          shared.list(query.params, { requireComplete }),
        ]);
      } catch (error) {
        if (mode === "complete") throw error;
        this.#diagnose(error);
        return { placements: [], externalRows: new Map(), complete: false };
      }
    }
    const { records, placements: localPlacements } = local;
    const placementById = new Map<string, StoredSectionPlacementV1>();
    for (const placement of localPlacements) placementById.set(placement.hostThreadId, placement);
    for (const placement of sharedPlacements) placementById.set(placement.hostThreadId, placement);
    const placements = await this.#projectSectionPlacements(
      [...placementById.values()],
      definitions,
    );
    placementById.clear();
    for (const placement of placements) placementById.set(placement.hostThreadId, placement);
    const externalRows = new Map(
      externalThreadListEntries({
        records,
        query,
        runtimeFor: (threadId) =>
          sharedStoreOwner?.listRuntimeState(threadId) ?? this.#listRuntimeState(threadId),
        placementOf: (threadId) => placementById.get(threadId),
        isHiddenFromSidebar: sidebar.isHiddenFromSidebar,
      }).map((entry) => [String(entry.thread.id), entry.thread]),
    );
    for (const thread of sharedThreads) {
      const id = String(thread.id);
      // Older owners may still return the stored mirror. The section order is
      // built from the same definitions as the row fields.
      externalRows.set(
        id,
        sidebar.markHidden({ ...thread, ...threadSectionFields(placementById.get(id)) }),
      );
    }
    if (sharedStoreOwner && shared) {
      shared.rememberKnown(externalRows.keys());
    }
    return { placements, externalRows, attachOfficialRows: sidebar.attachOfficial };
  }

  /** `section_position` lists merge External section placements into the official order. */
  async #listSectionThreads(
    request: JsonRpcRequest,
    frame: Buffer<ArrayBufferLike>,
    query: DecodedThreadListRequest,
  ): Promise<void> {
    try {
      const catalog = await this.#sectionThreadCatalog(query, "best-effort");
      const page = await listSectionThreads({
        query,
        ...catalog,
        requestOfficial: (method, params) => this.#requestOfficial(method, params),
      });
      if (!page) {
        await this.#forwardOfficialRequest(request, frame);
        return;
      }
      await this.#writer.json(rpcEnvelope(request, { result: page }));
    } catch (error) {
      if (error instanceof OfficialThreadListError) {
        await this.#writer.json(rpcEnvelope(request, { error: error.rpcError }));
        return;
      }
      await this.#writer.json(rpcError(request, -32082, "Thread list aggregation failed"));
      this.#diagnose(error);
    }
  }

  #runSectionOperation<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#sectionOperations.then(run);
    this.#sectionOperations = next.catch(() => undefined);
    return next;
  }

  async #readOfficialSectionDefinitions(): Promise<Map<string, StoredThreadSection>> {
    let generation: number | undefined;
    const definitions = new Map<string, StoredThreadSection>();
    const owner = this.#officialRuntimeScope.owner;
    for await (const section of officialThreadSections(async (method, params) => {
      const response = await this.#requestOfficial(method, params);
      generation ??= owner.generation;
      if (generation !== owner.generation)
        throw new Error("Official generation changed while listing Thread sections");
      return response;
    }))
      definitions.set(section.id, section);
    return definitions;
  }

  async #readSectionDefinitions(): Promise<Map<string, StoredThreadSection>> {
    const [definitions, localDefinitions] = await Promise.all([
      this.#readOfficialSectionDefinitions(),
      this.#repository.listSectionDefinitions(),
    ]);
    for (const section of localDefinitions) {
      if (section.id !== PINNED_THREAD_SECTION_ID && !definitions.has(section.id)) {
        definitions.set(section.id, section);
      }
    }
    return definitions;
  }

  async #readAvailableSectionDefinitions(): Promise<{
    definitions: Map<string, StoredThreadSection>;
    officialAvailable: boolean;
    officialSectionIds: Set<string>;
    localSectionIds: Set<string>;
  }> {
    const localDefinitions = await this.#repository.listSectionDefinitions();
    const localSectionIds = new Set<string>(
      localDefinitions
        .filter((section) => section.id !== PINNED_THREAD_SECTION_ID)
        .map((section) => section.id),
    );
    try {
      const officialDefinitions = await this.#readOfficialSectionDefinitions();
      this.#lastOfficialSectionsUnavailableReason = undefined;
      const officialSectionIds = new Set<string>(officialDefinitions.keys());
      const definitions = new Map<string, StoredThreadSection>(officialDefinitions);
      for (const section of localDefinitions) {
        if (section.id !== PINNED_THREAD_SECTION_ID && !definitions.has(section.id)) {
          definitions.set(section.id, section);
        }
      }
      return { definitions, officialAvailable: true, officialSectionIds, localSectionIds };
    } catch (error) {
      if (!isOfficialRuntimeUnavailableError(error)) throw error;
      const reason = officialStartupReason(error);
      if (this.#lastOfficialSectionsUnavailableReason !== reason) {
        this.#lastOfficialSectionsUnavailableReason = reason;
        this.#diagnose(error);
      }
      const definitions = new Map<string, StoredThreadSection>();
      for (const section of localDefinitions) {
        if (section.id !== PINNED_THREAD_SECTION_ID) definitions.set(section.id, section);
      }
      return {
        definitions,
        officialAvailable: false,
        officialSectionIds: new Set<string>(),
        localSectionIds,
      };
    }
  }

  async #projectSectionPlacements(
    placements: StoredSectionPlacementV1[],
    definitions?: ReadonlyMap<string, StoredThreadSection> | "official-unavailable",
  ): Promise<StoredSectionPlacementV1[]> {
    if (!placements.some(({ section }) => section.id !== PINNED_THREAD_SECTION_ID))
      return placements;
    if (definitions === "official-unavailable") {
      return this.#sectionDefinitions.project(placements);
    }
    if (!definitions) {
      try {
        definitions = await this.#readSectionDefinitions();
      } catch {
        // Never treat an unavailable or incomplete list as evidence of deletion.
        return this.#sectionDefinitions.project(placements);
      }
    }
    return this.#sectionDefinitions.project(placements, definitions);
  }

  #scheduleSectionReconciliation(): void {
    if (
      this.#closeRequested ||
      this.#desktopInputEnded ||
      (!this.#options.externalOnly && this.#options.sharedThreads?.options.delegateCreates)
    )
      return;
    this.#dispatchDesktopRequest(() =>
      this.#desktopRequests.run(undefined, () =>
        this.#runSectionOperation(async () => {
          await this.#reconcileSectionPlacements({ notifyClients: true });
        }),
      ),
    );
  }

  #updateSectionReconcileRetry(pending: boolean): void {
    if (!pending) {
      clearTimeout(this.#sectionReconcileTimer);
      this.#sectionReconcileTimer = undefined;
      this.#sectionReconcileDelay = SECTION_RECONCILE_RETRY_MS;
    } else if (!this.#sectionReconcileTimer && !this.#closeRequested && !this.#desktopInputEnded) {
      this.#sectionReconcileTimer = setTimeout(() => {
        this.#sectionReconcileTimer = undefined;
        this.#scheduleSectionReconciliation();
      }, this.#sectionReconcileDelay);
      this.#sectionReconcileTimer.unref();
      this.#sectionReconcileDelay = Math.min(
        this.#sectionReconcileDelay * 2,
        SECTION_RECONCILE_MAX_RETRY_MS,
      );
    }
  }

  /** Runs on the MappingStore owner, inside the same serial boundary as moves. */
  async #reconcileSectionPlacements({
    readOnly = false,
    refreshEmpty = false,
    confirmed,
    notifyClients = false,
  }: {
    readOnly?: boolean;
    refreshEmpty?: boolean;
    confirmed?: { id: string; section: StoredThreadSection | null };
    notifyClients?: boolean;
  } = {}): Promise<boolean> {
    let placements: StoredSectionPlacementV1[] | undefined;
    let previous: StoredSectionPlacementV1[] | undefined;
    let projected: StoredSectionPlacementV1[] | undefined;
    let pending = false;
    try {
      placements = await this.#repository.listSectionPlacements();
      if (
        !refreshEmpty &&
        !confirmed &&
        !placements.some(({ section }) => section.id !== PINNED_THREAD_SECTION_ID)
      )
        return false;
      previous = this.#sectionDefinitions.project(placements);
      if (confirmed) this.#sectionDefinitions.confirm(confirmed.id, confirmed.section);
      const definitions = await this.#readSectionDefinitions();
      this.#sectionDefinitions.replace(definitions);
      projected = this.#sectionDefinitions.project(placements);
      if (!readOnly && projected !== placements)
        await this.#repository.replaceSectionPlacements(projected);
      return false;
    } catch (error) {
      this.#diagnose(error);
      if (!placements && confirmed)
        this.#sectionDefinitions.confirm(confirmed.id, confirmed.section);
      if (placements) projected ??= this.#sectionDefinitions.project(placements);
      if (officialStartupReason(error) === "no compatible Codex executable found") {
        pending = false;
      } else {
        const localIds = new Set(
          (await this.#repository.listSectionDefinitions().catch(() => [])).map(({ id }) => id),
        );
        pending =
          !placements ||
          placements.some(
            ({ section }) => section.id !== PINNED_THREAD_SECTION_ID && !localIds.has(section.id),
          );
      }
      return pending;
    } finally {
      if (!readOnly) this.#updateSectionReconcileRetry(pending);
      if (notifyClients && previous && projected && !sameProjectedSections(previous, projected)) {
        await this.#publishSectionsChanged();
      }
    }
  }

  async #publishSectionsChanged(): Promise<void> {
    this.clientEvents.sectionsChanged();
    if (this.#options.externalOnly) {
      await this.#writer
        .json({ method: SHARED_SECTIONS_CHANGED_METHOD, params: {} })
        .catch((error: unknown) => this.#diagnose(error));
    }
  }

  async #handleSectionMutation(request: JsonRpcRequest, operation: SectionMutation): Promise<void> {
    const contract = CLIENT_THREAD_SECTION_MUTATIONS[operation];
    const native = request.method !== contract.method;
    const raw = requestObject(request);
    const parsed = native ? undefined : contract.params.safeParse(raw);
    if (parsed?.success === false || raw.sectionId === PINNED_THREAD_SECTION_ID) {
      await this.#writer.json(rpcError(request, -32602, "Invalid custom Thread section change"));
      return;
    }
    const params = parsed?.data ?? raw;
    const shared = this.#options.externalOnly ? undefined : this.#options.sharedThreads;
    if (shared?.options.delegateCreates) {
      try {
        const reply = await shared.request(request.method, params);
        await this.#writer.json(rpcEnvelope(request, { ...reply, id: request.id }));
      } catch (error) {
        this.#diagnose(error);
        try {
          this.#sectionDefinitions.replace(await this.#readSectionDefinitions());
        } catch (refreshError) {
          this.#diagnose(refreshError);
        }
        await this.#publishSectionsChanged();
        await this.#writeUnknownSectionMutation(request, native);
      }
      return;
    }

    await this.#runSectionOperation(async () => {
      const replyConfirmedLocal = async (
        sectionId: string,
        section: StoredThreadSection | null,
      ): Promise<void> => {
        this.#sectionDefinitions.confirm(sectionId, section);
        await this.#publishSectionsChanged();
        const syncPending = shared ? await this.#refreshSharedSectionPlacements(shared) : false;
        const result: ClientThreadSectionMutationResult = {
          status: "confirmed",
          sectionId,
          section,
          syncPending,
        };
        const nativeResult: JsonObject = section === null ? {} : { section };
        await this.#writer.json(rpcEnvelope(request, { result: native ? nativeResult : result }));
      };

      const paramRecord = params as JsonObject;
      if (!native && operation === "update" && typeof raw.sectionId === "string" && raw.sectionId) {
        const existingLocal = (await this.#repository.listSectionDefinitions()).find(
          (entry) => entry.id === raw.sectionId,
        );
        if (existingLocal) {
          const nextName = typeof paramRecord.name === "string" ? paramRecord.name.trim() : "";
          const appearance = parseOptionalSectionAppearance(
            Object.hasOwn(paramRecord, "appearance") ? paramRecord.appearance : undefined,
          );
          if (!nextName || !appearance.ok) {
            await this.#writer.json(
              rpcError(request, -32602, "Invalid custom Thread section change"),
            );
            return;
          }
          const updated = await this.#repository.updateSectionDefinition(existingLocal.id, {
            name: nextName,
            ...(appearance.value !== undefined ? { appearance: appearance.value } : {}),
          });
          if (updated) {
            await replyConfirmedLocal(updated.id, updated);
            return;
          }
        }
      }

      if (!native && operation === "delete" && typeof raw.sectionId === "string" && raw.sectionId) {
        if (await this.#repository.deleteSectionDefinition(raw.sectionId)) {
          await replyConfirmedLocal(raw.sectionId, null);
          return;
        }
      }

      let reply: JsonObject | undefined;
      let sentToOfficial = false;
      try {
        reply = await this.#requestOfficial(`threadSection/${operation}`, params, true, () => {
          sentToOfficial = true;
        });
      } catch (error) {
        if (
          !native &&
          operation === "create" &&
          !sentToOfficial &&
          isOfficialRuntimeUnavailableError(error)
        ) {
          const nextName = typeof paramRecord.name === "string" ? paramRecord.name.trim() : "";
          const appearance = parseOptionalSectionAppearance(
            Object.hasOwn(paramRecord, "appearance") ? paramRecord.appearance : undefined,
          );
          if (!nextName || !appearance.ok) {
            await this.#writer.json(
              rpcError(request, -32602, "Invalid custom Thread section change"),
            );
            return;
          }
          const created = await this.#repository.createSectionDefinition({
            id: randomUUID(),
            name: nextName,
            appearance: appearance.value ?? null,
          });
          await replyConfirmedLocal(created.id, created);
          return;
        }
        this.#diagnose(error);
      }
      if (
        reply &&
        !Object.hasOwn(reply, "result") &&
        jsonRpcErrorSchema.safeParse(reply.error).success
      ) {
        await this.#writer.json(rpcEnvelope(request, { ...reply, id: request.id }));
        return;
      }
      const section =
        operation === "delete" || !isRecord(reply?.result)
          ? null
          : officialSectionDefinition(reply.result.section);
      const sectionId = operation === "create" ? section?.id : raw.sectionId;
      if (
        !reply ||
        Object.hasOwn(reply, "error") ||
        !isRecord(reply.result) ||
        typeof sectionId !== "string" ||
        !sectionId ||
        sectionId === PINNED_THREAD_SECTION_ID ||
        (operation !== "delete" && section?.id !== sectionId)
      ) {
        // A new snapshot cannot attribute the result of this particular write.
        await this.#reconcileSectionPlacements({ refreshEmpty: true });
        if (shared) await this.#refreshSharedSectionPlacements(shared);
        await this.#publishSectionsChanged();
        await this.#writeUnknownSectionMutation(request, native);
        return;
      }

      let syncPending = await this.#reconcileSectionPlacements({
        confirmed: { id: sectionId, section },
      });
      await this.#publishSectionsChanged();
      if (shared) {
        // This Desktop has a separate local store and may also show shared rows.
        syncPending = (await this.#refreshSharedSectionPlacements(shared)) || syncPending;
      }
      const result: ClientThreadSectionMutationResult = {
        status: "confirmed",
        sectionId,
        section,
        syncPending,
      };
      await this.#writer.json(
        rpcEnvelope(request, native ? { ...reply, id: request.id } : { result }),
      );
    });
  }

  async #refreshSharedSectionPlacements(shared: SharedThreadBridge): Promise<boolean> {
    try {
      const reply = await shared.request(SHARED_SECTIONS_RECONCILE_METHOD, {});
      return (
        reply.error !== undefined || !isRecord(reply.result) || reply.result.syncPending !== false
      );
    } catch (error) {
      this.#diagnose(error);
      return true;
    }
  }

  #writeUnknownSectionMutation(request: JsonRpcRequest, native: boolean): Promise<void> {
    return this.#writer.json(
      native
        ? rpcError(
            request,
            -32093,
            "Native section change outcome is unknown; do not retry automatically",
          )
        : rpcEnvelope(request, { result: { status: "unknown" } }),
    );
  }

  async #handleThreadPins(request: JsonRpcRequest): Promise<void> {
    const change =
      request.method === "codexhost/thread/pins/set"
        ? clientThreadPinParamsSchema.safeParse(request.params)
        : undefined;
    const move =
      request.method === "codexhost/thread/pins/reorder"
        ? clientThreadPinReorderSchema.safeParse(request.params)
        : undefined;
    if ((change && !change.success) || (move && !move.success)) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread pin parameters"));
      return;
    }
    try {
      await this.#waitForPlugins();
      const threadIds = await this.#runSectionOperation(async () => {
        if (change?.success) return this.#threadPins.set(change.data.threadId, change.data.pinned);
        if (!move?.success) return this.#threadPins.list();
        const { threadId } = move.data;
        return this.#threadPins.reorder(move.data, async (nativeMoved) => {
          this.clientEvents.changed(threadId, "codexhost/thread/pins/changed");
          await this.#publishSectionsChanged();
          // Native Codex only announces moves that change its own subsequence.
          if (!nativeMoved) {
            await this.#writer.json({
              method: "thread/section/changed",
              params: { threadId, sectionId: PINNED_THREAD_SECTION_ID },
            });
          }
        });
      });
      await this.#writer.json(rpcEnvelope(request, { result: { threadIds } }));
      if (change?.success)
        this.clientEvents.changed(change.data.threadId, "codexhost/thread/pins/changed");
    } catch (error) {
      this.#diagnose(error);
      await this.#writer.json(rpcError(request, -32081, errorMessage(error)));
    }
  }

  async #handleCustomSectionMove(request: JsonRpcRequest): Promise<void> {
    const parsed = clientThreadSectionMoveSchema.safeParse(request.params);
    if (!parsed.success || parsed.data.sectionId === PINNED_THREAD_SECTION_ID) {
      await this.#writer.json(rpcError(request, -32602, "Invalid custom Thread section move"));
      return;
    }
    const { threadId, sectionId, beforeThreadId, expectedSourceSectionId } = parsed.data;
    if (typeof beforeThreadId === "string" && (sectionId === null || beforeThreadId === threadId)) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread section anchor"));
      return;
    }
    const shared = this.#options.sharedThreads;
    if (shared?.options.delegateCreates && !this.#options.externalOnly) {
      // This viewer shares the owner's official backend and MappingStore.
      try {
        const reply = await shared.request(request.method, {
          threadId,
          sectionId,
          ...(beforeThreadId === undefined ? {} : { beforeThreadId }),
          ...(expectedSourceSectionId === undefined ? {} : { expectedSourceSectionId }),
        });
        await this.#writer.json(rpcEnvelope(request, { ...reply, id: request.id }));
      } catch (error) {
        await this.#writer.json(rpcError(request, -32090, errorMessage(error)));
      }
      return;
    }
    await this.#runSectionOperation(async () => {
      const ownerError = rpcError(
        request,
        -32078,
        "Complete Thread section order is unavailable across owners",
      );
      const readParams = { threadId, includeTurns: false };
      let remote: JsonObject | null | undefined;
      try {
        remote = await shared?.route({ id: request.id, method: "thread/read", params: readParams });
      } catch (error) {
        this.#diagnose(error);
        await this.#writer.json(ownerError);
        return;
      }
      const location = remote ? undefined : await this.#locateExternalThread(threadId);
      if (location && (await this.#writeResolutionError(request, location))) return;
      const movingExternal = location?.kind === "external";
      let placements: StoredSectionPlacementV1[] | undefined;
      let destination: StoredThreadSection | undefined;
      let currentSectionId: string | null;
      let skipOfficialOrder: ((sectionId: string) => boolean) | undefined;
      let preserveSourceAnchors = false;
      if (movingExternal) {
        const { record } = location;
        placements = await this.#repository.listSectionPlacements();
        const placement = placements.find((entry) => entry.hostThreadId === threadId);
        currentSectionId = placement?.section.id ?? null;
        if (
          record.archived ||
          record.subagent !== undefined ||
          record.attachedToThreadId !== undefined ||
          currentSectionId === PINNED_THREAD_SECTION_ID
        ) {
          await this.#writer.json(
            rpcError(request, -32078, "An active, unpinned top-level Thread is required"),
          );
          return;
        }
        if (placement || sectionId !== null) {
          const { definitions, officialAvailable, officialSectionIds, localSectionIds } =
            await this.#readAvailableSectionDefinitions();
          skipOfficialOrder = (id) => !officialAvailable || !officialSectionIds.has(id);
          preserveSourceAnchors =
            !officialAvailable &&
            currentSectionId !== null &&
            !localSectionIds.has(currentSectionId);
          if (
            placement &&
            officialAvailable &&
            this.#sectionDefinitions.project([placement], definitions).length === 0
          )
            currentSectionId = null;
          if (sectionId !== null) {
            destination = definitions.get(sectionId);
            if (!destination) {
              await this.#writer.json(rpcError(request, -32602, "Thread section does not exist"));
              return;
            }
          }
        }
      } else {
        let current: JsonObject;
        try {
          current = remote ?? (await this.#requestOfficial("thread/read", readParams));
        } catch (error) {
          if (isOfficialRuntimeUnavailableError(error)) {
            this.#diagnose(error);
            await this.#writer.json(
              rpcError(request, -32081, "Native Thread sections are unavailable"),
            );
            return;
          }
          throw error;
        }
        const thread = (current.result as JsonObject | undefined)?.thread;
        if (
          !isRecord(thread) ||
          thread.id !== threadId ||
          thread.archived === true ||
          typeof thread.parentThreadId === "string" ||
          (isRecord(thread.section) && thread.section.id === PINNED_THREAD_SECTION_ID)
        ) {
          await this.#writer.json(
            remote
              ? ownerError
              : rpcError(request, -32078, "An active, unpinned Codex Thread is required"),
          );
          return;
        }
        currentSectionId =
          isRecord(thread.section) && typeof thread.section.id === "string"
            ? thread.section.id
            : null;
      }
      const pending =
        currentSectionId === sectionId && !remote && !movingExternal
          ? this.#pendingSectionMoves.get(threadId)
          : undefined;
      const recovery =
        pending?.sectionId === sectionId &&
        (beforeThreadId === undefined || pending.beforeThreadId === beforeThreadId) &&
        (expectedSourceSectionId === undefined ||
          pending.sourceSectionId === expectedSourceSectionId)
          ? pending
          : undefined;
      if (
        !recovery &&
        expectedSourceSectionId !== undefined &&
        expectedSourceSectionId !== currentSectionId
      ) {
        await this.#writer.json(
          rpcError(request, -32078, "Thread no longer belongs to its drag source section"),
        );
        return;
      }
      if (
        !recovery &&
        currentSectionId === sectionId &&
        (beforeThreadId === undefined || sectionId === null)
      ) {
        await this.#writer.json(rpcEnvelope(request, { result: {} }));
        return;
      }
      if (remote) {
        await this.#writer.json(ownerError);
        return;
      }
      if (shared) {
        try {
          const foreign = await shared.placements(true);
          if (
            foreign.some(
              ({ section, hostThreadId }) =>
                section.id === (recovery?.sourceSectionId ?? currentSectionId) ||
                section.id === sectionId ||
                hostThreadId === beforeThreadId ||
                hostThreadId === threadId,
            ) ||
            (typeof beforeThreadId === "string" &&
              (shared.knowsTreeOwner(beforeThreadId) ||
                (await shared.ownership([beforeThreadId])).has(beforeThreadId)))
          ) {
            await this.#writer.json(ownerError);
            return;
          }
        } catch (error) {
          this.#diagnose(error);
          await this.#writer.json(ownerError);
          return;
        }
      }
      if (recovery) {
        await this.#finishPartialSectionMove(
          request,
          threadId,
          recovery.recover,
          recovery.nativeConfirmed,
        );
        return;
      }
      if (!movingExternal && sectionId !== null) {
        destination = (await this.#readOfficialSectionDefinitions()).get(sectionId);
        if (!destination) {
          await this.#writer.json(rpcError(request, -32602, "Thread section does not exist"));
          return;
        }
      }
      placements ??= await this.#repository.listSectionPlacements();
      await this.#moveThreadSection(
        request,
        { threadId, sectionId, beforeThreadId: beforeThreadId ?? null },
        {
          currentSectionId,
          placements,
          movingExternal,
          ...(destination ? { destination } : {}),
          ...(skipOfficialOrder ? { skipOfficialOrder } : {}),
          ...(preserveSourceAnchors ? { preserveSourceAnchors: true } : {}),
        },
      );
    });
  }

  async #moveThreadSection(
    request: JsonRpcRequest,
    move: DecodedThreadSectionMoveRequest,
    custom?: {
      currentSectionId: string | null;
      placements: StoredSectionPlacementV1[];
      movingExternal: boolean;
      destination?: StoredThreadSection;
      skipOfficialOrder?: (sectionId: string) => boolean;
      preserveSourceAnchors?: boolean;
    },
  ): Promise<void> {
    try {
      let movingExternal = custom?.movingExternal;
      if (movingExternal === undefined) {
        const location = await this.#locateExternalThread(move.threadId);
        if (await this.#writeResolutionError(request, location)) return;
        movingExternal = location.kind === "external";
      }
      const [records, placements, localDefinitionsList] = await Promise.all([
        this.#repository.listSummaries(),
        custom?.placements ?? this.#repository.listSectionPlacements(),
        !custom && movingExternal
          ? this.#repository.listSectionDefinitions()
          : Promise.resolve<StoredThreadSection[]>([]),
      ]);
      const localDefinitions =
        localDefinitionsList.length > 0
          ? new Map(localDefinitionsList.map((section) => [section.id, section]))
          : undefined;
      const skipOfficialOrder =
        custom?.skipOfficialOrder ??
        (movingExternal
          ? (sectionId: string) =>
              (localDefinitions?.has(sectionId) ?? false) ||
              this.#officialRuntimeScope.gate.phase !== "ready"
          : undefined);
      const outcome = await moveThreadSection({
        move,
        ...(custom ? { custom } : {}),
        movingExternal,
        externalThreadIds: new Set(records.map((record) => record.hostThreadId)),
        placements,
        ...(localDefinitions ? { localDefinitions } : {}),
        ...(skipOfficialOrder ? { skipOfficialOrder } : {}),
        ...(custom?.preserveSourceAnchors ? { preserveSourceAnchors: true } : {}),
        requestOfficial: (method, params) => this.#requestOfficial(method, params),
        savePlacements: async (next) => {
          await this.#repository.replaceSectionPlacements(next);
          if (movingExternal && move.sectionId !== null) {
            const saved = next.find(({ hostThreadId }) => hostThreadId === move.threadId);
            if (saved) this.#sectionDefinitions.confirm(saved.section.id, saved.section);
          }
        },
        now: new Date(),
      });
      if (outcome.kind === "moved" && outcome.persistError !== undefined)
        this.#diagnose(outcome.persistError);
      if (outcome.kind === "forward") {
        // Keep the serial section boundary until native persistence is confirmed.
        let response: JsonObject;
        try {
          response = await this.#requestOfficial(request.method, requestObject(request));
        } catch (error) {
          this.#diagnose(error);
          await this.#finishPartialSectionMove(request, move.threadId, outcome.confirm, false);
          return;
        }
        await this.#writer.json(rpcEnvelope(request, { ...response, id: request.id }));
        if (response.error) return;
        this.#pendingSectionMoves.delete(move.threadId);
      } else if (outcome.kind === "error") {
        await this.#writer.json(rpcEnvelope(request, { error: outcome.error }));
        return;
      } else if (outcome.kind === "unchanged") {
        await this.#writer.json(rpcEnvelope(request, { result: {} }));
        return;
      } else if (outcome.kind === "needs-readback") {
        this.#diagnose(outcome.cause);
        this.#pendingSectionMoves.set(move.threadId, {
          sectionId: move.sectionId,
          sourceSectionId: custom?.currentSectionId,
          beforeThreadId: move.beforeThreadId,
          recover: outcome.recover,
          nativeConfirmed: outcome.nativeConfirmed,
        });
        await this.#finishPartialSectionMove(
          request,
          move.threadId,
          outcome.recover,
          outcome.nativeConfirmed,
        );
        return;
      } else {
        this.#pendingSectionMoves.delete(move.threadId);
        if (custom) await this.#publishSectionsChanged();
        await this.#writer.json(rpcEnvelope(request, { result: {} }));
      }
      if (!custom) {
        this.clientEvents.changed(move.threadId, "codexhost/thread/tree/changed");
        await this.#publishSectionsChanged();
      }
    } catch (error) {
      await this.#writer.json(rpcError(request, -32081, "Thread section could not be moved"));
      this.#diagnose(error);
    }
  }

  async #finishPartialSectionMove(
    request: JsonRpcRequest,
    threadId: string,
    recover: (
      loadPlacements: () => Promise<readonly StoredSectionPlacementV1[]>,
    ) => Promise<boolean>,
    nativeConfirmed: boolean,
  ): Promise<void> {
    const recovered = await recover(() => this.#repository.listSectionPlacements()).catch(
      (error: unknown) => {
        this.#diagnose(error);
        return false;
      },
    );
    if (recovered) this.#pendingSectionMoves.delete(threadId);
    await this.#publishSectionsChanged();
    await this.#writer.json(
      recovered
        ? rpcEnvelope(request, { result: {} })
        : rpcError(
            request,
            -32081,
            nativeConfirmed
              ? "Native Thread moved, but external section order could not be saved; refresh before retrying"
              : "Native Thread move outcome is unknown; refresh before retrying",
          ),
    );
  }

  async #externalSectionFields(threadId: string) {
    const placement = (await this.#repository.listSectionPlacements()).find(
      (entry) => entry.hostThreadId === threadId,
    );
    return threadSectionFields(placement && this.#sectionDefinitions.project([placement])[0]);
  }

  /** Cached External Thread projections predate section moves; responses read the placement. */
  async #withExternalSection(thread: JsonObject): Promise<JsonObject> {
    return typeof thread.id === "string"
      ? { ...thread, ...(await this.#externalSectionFields(thread.id)) }
      : thread;
  }

  async #setExternalThreadArchived(
    request: JsonRpcRequest,
    location: Extract<ExternalThreadLocation, { kind: "external" }>,
    archived: boolean,
  ): Promise<void> {
    if (!archived) {
      this.#externalRuntime.idleRelease.cancelArchivedRelease(location.record.hostThreadId);
    }
    const updated = await this.#persistExternalThreadRecord(
      request,
      location,
      (hostThreadId) => this.#repository.setArchived(hostThreadId, archived),
      "External Thread archive state could not be persisted",
      // A loaded Thread whose deferred native Session never arrived (its first Turn
      // failed first) is still on Desktop's list and must remain archivable.
      true,
    );
    if (!updated) return;
    await this.#writer.json(
      rpcEnvelope(request, { result: archived ? {} : { thread: updated.thread } }),
    );
    await this.#writer.json({
      method: archived ? "thread/archived" : "thread/unarchived",
      params: { threadId: updated.record.hostThreadId },
    });
    if (archived) {
      if (location.thread) this.#externalRuntime.idleRelease.releaseArchived(location.thread);
      void this.#uiCardsHost.expireArchived(updated.record.hostThreadId);
    }
  }

  async #updateExternalThreadMetadata(
    request: JsonRpcRequest,
    location: Extract<ExternalThreadLocation, { kind: "external" }>,
    update: DecodedThreadMetadataUpdateRequest,
  ): Promise<void> {
    if (update.unsupportedFields.length > 0) {
      await this.#writer.json(
        rpcError(
          request,
          -32078,
          `External Thread metadata fields are unsupported: ${update.unsupportedFields.join(", ")}`,
        ),
      );
      return;
    }
    if (typeof update.projectId === "string" && !(await this.#projectExists(update.projectId))) {
      await this.#writer.json(rpcError(request, -32602, "Project is unavailable"));
      return;
    }
    const patch = {
      ...(update.projectId !== undefined ? { projectId: update.projectId } : {}),
      ...(update.daybreakEnabled !== undefined ? { daybreakEnabled: update.daybreakEnabled } : {}),
      ...(update.gitInfo !== undefined ? { gitInfo: update.gitInfo } : {}),
    };
    const previousProjectId = location.record.projectId ?? null;
    const updated = await this.#persistExternalThreadRecord(
      request,
      location,
      (hostThreadId) => this.#repository.updateMetadata(hostThreadId, patch),
      "External Thread metadata could not be persisted",
      true,
    );
    if (!updated) return;
    await this.#writer.json(rpcEnvelope(request, { result: { thread: updated.thread } }));
    const projectId = updated.record.projectId ?? null;
    if (projectId !== previousProjectId) {
      await this.#writer.json({
        method: "thread/project/updated",
        params: { threadId: updated.record.hostThreadId, projectId },
      });
    }
  }

  #readProject(projectId: string): Promise<{ exists: boolean; rootPaths: string[] }> {
    return this.#requestOfficial("project/read", { projectId }).then(
      (response) => parseOfficialProjectReadResponse(projectId, response),
      () => ({ exists: false, rootPaths: [] }),
    );
  }

  #projectExists(projectId: string): Promise<boolean> {
    return this.#readProject(projectId).then((project) => project.exists);
  }

  #readProjectRootPaths(projectId: string): Promise<string[]> {
    return this.#readProject(projectId).then((project) => project.rootPaths);
  }

  async #listDelegationNativeProjects() {
    if (!this.#options.externalOnly && !this.#officialRuntime.hasProtocolInitialization()) {
      return undefined;
    }
    return listNativeProjects({
      request: async (method, params) => {
        const reply = await this.#requestOfficial(method, params);
        if (isRecord(reply.error)) {
          const code = typeof reply.error.code === "number" ? reply.error.code : -32000;
          const message =
            typeof reply.error.message === "string" ? reply.error.message : "Native request failed";
          return { error: { code, message } };
        }
        return { result: reply.result ?? null };
      },
    });
  }

  /** Clear External assignments to a project official Codex reported as deleted. */
  async #clearDeletedProjectAssignments(projectId: string): Promise<void> {
    const records = await this.#repository.listSummaries();
    for (const record of records) {
      if (record.projectId !== projectId) continue;
      // A concurrent Desktop update may have reassigned the Thread since the listing.
      const updated = await this.#repository.updateMetadata(
        record.hostThreadId,
        { projectId: null },
        { ifProjectId: projectId },
      );
      if (updated.projectId !== undefined) continue;
      const loaded = this.#externalRuntime.get(updated.hostThreadId);
      if (loaded) this.#syncLoadedExternalThread(loaded, updated);
      await this.#writer.json({
        method: "thread/project/updated",
        params: { threadId: updated.hostThreadId, projectId: null },
      });
    }
  }

  #syncLoadedExternalThread(thread: ExternalThread, record: StoredThreadRecordV1): JsonObject {
    const running = this.#threadStatusActive(thread);
    const projected = externalThreadValue({
      record,
      turns: [],
      sessionId: thread.sessionId,
      running,
      ...(running ? { activeFlags: this.#activeFlagsForThread(thread) } : {}),
    });
    thread.record = record;
    thread.thread = { ...thread.thread, ...projected, turns: thread.thread.turns ?? [] };
    return projected;
  }

  async #persistExternalThreadRecord(
    request: JsonRpcRequest,
    location: Extract<ExternalThreadLocation, { kind: "external" }>,
    write: (hostThreadId: StoredThreadRecordV1["hostThreadId"]) => Promise<StoredThreadRecordV1>,
    failureMessage: string,
    allowProvisional = false,
  ): Promise<{ record: StoredThreadRecordV1; thread: JsonObject } | null> {
    const hasNativeSession =
      location.record.state === "ready" && location.record.nativeSessionRef !== undefined;
    const hasDeferredPendingContext =
      location.record.state === "creating" &&
      location.record.nativeSessionRef === undefined &&
      (location.record.pendingInjectedText?.length ?? 0) > 0;
    // Host metadata may precede a Harness's deferred native Session while the
    // loaded Thread owns the provisional record or pending context is persisted.
    if (!hasNativeSession && !hasDeferredPendingContext && !(allowProvisional && location.thread)) {
      await this.#writer.json(rpcError(request, -32079, "External Native Session is unavailable"));
      return null;
    }
    const sessionId =
      location.thread?.sessionId ??
      (await this.#repository.sessionTreeId(location.record).catch(() => null));
    if (!sessionId) {
      await this.#writer.json(
        rpcError(request, -32081, "External Thread metadata could not be projected"),
      );
      return null;
    }
    let record: StoredThreadRecordV1;
    try {
      record = await write(location.record.hostThreadId);
    } catch {
      await this.#writer.json(rpcError(request, -32081, failureMessage));
      return null;
    }
    const projected = location.thread
      ? this.#syncLoadedExternalThread(location.thread, record)
      : externalThreadValue({ record, turns: [], sessionId, loaded: false });
    return { record, thread: await this.#withExternalSection(projected) };
  }

  async #handleConsoleOpen(request: JsonRpcRequest): Promise<void> {
    if (!consoleOpenParamsSchema.safeParse(request.params ?? {}).success) {
      await this.#writer.json(rpcError(request, -32602, "Console params must be empty"));
      return;
    }
    const opener = this.#options.consoleOpener;
    if (!opener) {
      await this.#writer.json(
        rpcError(request, -32090, "The codexhost console is available on the local Host only"),
      );
      return;
    }
    try {
      const result = consoleOpenResultSchema.parse(await opener.open());
      await this.#writer.json(rpcEnvelope(request, { result }));
    } catch (error) {
      await this.#writer.json(rpcError(request, -32092, errorMessage(error).slice(0, 500)));
    }
  }

  async #handleWebOpen(request: JsonRpcRequest): Promise<void> {
    const parsed = webOpenParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Web open params"));
      return;
    }
    const opener = this.#options.webOpener;
    if (!opener) {
      await this.#writer.json(
        rpcError(request, -32090, "Web can be opened on the local Host only"),
      );
      return;
    }
    try {
      const result = webOpenResultSchema.parse(await opener.open(parsed.data));
      await this.#writer.json(rpcEnvelope(request, { result }));
    } catch (error) {
      await this.#writer.json(rpcError(request, -32092, errorMessage(error).slice(0, 500)));
    }
  }

  async #handleDesktopShellOpen(request: JsonRpcRequest): Promise<void> {
    if (!desktopShellOpenParamsSchema.safeParse(request.params ?? {}).success) {
      await this.#writer.json(rpcError(request, -32602, "Desktop shell params must be empty"));
      return;
    }
    const opener = this.#options.desktopShellOpener;
    if (!opener) {
      await this.#writer.json(
        rpcError(request, -32090, "The CodexHost window can be opened on the local Host only"),
      );
      return;
    }
    try {
      const result = desktopShellOpenResultSchema.parse(await opener.open());
      await this.#writer.json(rpcEnvelope(request, { result }));
    } catch (error) {
      await this.#writer.json(rpcError(request, -32092, errorMessage(error).slice(0, 500)));
    }
  }

  async #handleUpdateRequest(request: JsonRpcRequest): Promise<void> {
    await this.#writer.json(
      await handleHostUpdateRequest(
        this.#options.updateCoordinator,
        request,
        () => this.runningThreadIds().length,
        this.#preferences,
        (snapshot) => this.#applyHarnessPreferences(snapshot),
        () => this.runningTasks(),
        this.#updateRecovery?.runner,
      ),
    );
  }

  async #inspectHarness(request: JsonRpcRequest): Promise<void> {
    const params = harnessInspectParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Harness inspection params"));
      return;
    }
    if (params.data.harnessId === "codex") {
      try {
        let { inspection } = await this.#inspectOfficialDelegationTarget({
          harnessId: params.data.harnessId,
          ...(params.data.cwd ? { cwd: params.data.cwd } : {}),
        });
        if (inspection.status === "ready") {
          const modes = await readOfficialCodexPermissionModes({
            ...(params.data.cwd ? { cwd: params.data.cwd } : {}),
            requestOfficial: (method, requestParams) =>
              this.#requestOfficial(method, requestParams),
          });
          inspection = harnessInspectionSchema.parse({
            ...inspection,
            capabilities: {
              configuration: {
                ...inspection.capabilities.configuration,
                selectPermissionMode: modes.length > 0,
              },
              history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
            },
            ...(modes.length ? { permissionModes: { modes, defaultModeId: modes[0]?.id } } : {}),
          });
        }
        await this.#writer.json(
          rpcEnvelope(request, { result: jsonValueSchema.parse(inspection) }),
        );
      } catch (error) {
        const notInstalled = error instanceof OfficialAdmissionError;
        await this.#writer.json(
          rpcEnvelope(request, {
            result: {
              status: notInstalled ? "notInstalled" : "error",
              error: {
                code: "unavailable",
                message: errorMessage(error),
                retryable: !notInstalled,
              },
            },
          }),
        );
      } finally {
        if (params.data.refresh) {
          this.#codexEngine.invalidate();
          this.#memberHarnessInspector?.invalidate(params.data.harnessId);
          this.clientEvents.harnessInspectionChanged(params.data.harnessId);
        }
      }
      return;
    }
    const inspectInput = {
      ...(params.data.cwd ? { cwd: params.data.cwd } : {}),
      ...(params.data.refresh !== undefined ? { refresh: params.data.refresh } : {}),
      ...(params.data.purpose ? { purpose: params.data.purpose } : {}),
      ...(params.data.credentialAccess ? { credentialAccess: params.data.credentialAccess } : {}),
    };
    let inspection: unknown;
    let isCurrent = () => false;
    try {
      await this.#waitForPlugins();
      const harnessId = params.data.harnessId as ExternalHarnessId;
      const adapter = this.#externalAdapters.get(harnessId);
      if (!adapter) {
        await this.#writer.json(
          rpcError(request, -32077, `Harness '${params.data.harnessId}' is unavailable`),
        );
        return;
      }
      isCurrent = () => this.#externalAdapters.get(harnessId) === adapter;
      const availabilityCache = this.#options.availabilityCache;
      // A Harness that probes by starting its native CLI declares the budget it needs; the
      // cache default is shorter than such a cold start.
      const availabilityRequest =
        adapter.availabilityTimeoutMs === undefined
          ? params.data
          : { ...params.data, timeoutMs: adapter.availabilityTimeoutMs };
      if (isLoadTimeoutPlaceholder(adapter)) {
        // A connection-local loadTimeout placeholder must not write into the shared cache
        // (nor read another connection's answer); return this connection's own placeholder.
        inspection = await adapter.inspect(inspectInput);
      } else {
        inspection =
          params.data.purpose === "availability" && availabilityCache
            ? await availabilityCache.inspect(availabilityRequest, (refresh) =>
                adapter.inspect(refresh ? { ...inspectInput, refresh } : inspectInput),
              )
            : await this.#probeCache.inspect(
                params.data,
                () => adapter.inspect(inspectInput),
                (value) => {
                  if (!isCurrent()) return undefined;
                  const parsed = harnessInspectionSchema.safeParse(value);
                  return parsed.success && parsed.data.status === "ready" ? parsed.data : undefined;
                },
              );
      }
    } catch (error) {
      await this.#writer.json(
        rpcError(request, -32077, `Harness inspection failed: ${errorMessage(error)}`),
      );
      return;
    } finally {
      if (params.data.refresh && isCurrent()) {
        if (params.data.purpose === "availability" && this.#options.availabilityCache) {
          this.#probeCache.invalidateInspect(params.data.harnessId);
        }
        invalidateHarnessInstallationCache(params.data.harnessId);
        this.#memberHarnessInspector?.invalidate(params.data.harnessId);
        this.clientEvents.harnessInspectionChanged(params.data.harnessId);
      }
    }
    if (!isCurrent()) {
      await this.#writer.json(rpcError(request, -32077, "Harness is unavailable"));
      return;
    }
    const validated = harnessInspectionSchema.safeParse(inspection);
    if (!validated.success) {
      await this.#writer.json(
        rpcError(request, -32077, "Harness inspection returned an invalid result"),
      );
      return;
    }
    if (validated.data.status === "ready" && params.data.purpose !== "availability") {
      this.#externalRuntime.noteHistoryCapabilities(
        params.data.harnessId as ExternalHarnessId,
        validated.data.capabilities.history,
      );
    }
    await this.#writer.json(
      rpcEnvelope(request, { result: jsonValueSchema.parse(validated.data) }),
    );
  }

  async #openHarnessWebUi(request: JsonRpcRequest): Promise<void> {
    const params = harnessWebUiOpenParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Harness Web UI params"));
      return;
    }
    await this.#waitForPlugins();
    const adapter = [...this.#externalAdapters].find(
      ([harnessId]) => harnessId === params.data.harnessId,
    )?.[1];
    const webUi = adapter?.webUi;
    if (!webUi) {
      await this.#writer.json(rpcError(request, -32092, "Harness Web UI is unavailable"));
      return;
    }
    try {
      const result = await webUi.open();
      if (!result.ok) {
        await this.#writer.json(rpcError(request, -32092, "Harness Web UI could not be opened"));
        return;
      }
      await this.#writer.json(
        rpcEnvelope(request, { result: harnessWebUiOpenResultSchema.parse({}) }),
      );
    } catch {
      await this.#writer.json(rpcError(request, -32092, "Harness Web UI could not be opened"));
    }
  }

  async #handleSessionImport(request: JsonRpcRequest): Promise<void> {
    await this.#waitForPlugins();
    this.#sessionImportRequests ??= new SessionImportRequests({
      adapters: this.#externalAdapters,
      descriptors: () => this.#pluginDescriptors,
      repository: this.#repository,
      diagnose: (error) => this.#diagnose(error),
      environment: this.#options.environment ?? process.env,
      adoptPreparedSession: (record, session) =>
        this.#externalRuntime.adoptImported(record, session),
    });
    const response = await this.#sessionImportRequests.handle(request);
    await this.#writer.json(rpcEnvelope(request, response.body));
    if (response.importedThread) await this.#notifyExternalThreadStarted(response.importedThread);
  }

  async #handleThreadTreeRead(request: JsonRpcRequest): Promise<JsonObject> {
    const localReply = await this.#threadTree.handle(request);
    if (localReply.error !== undefined || !this.#options.sharedThreads) return localReply;
    const params = clientThreadTreeReadParamsSchema.safeParse(request.params ?? {});
    if (!params.success || params.data.includeHandoffs !== true) return localReply;
    if (!isRecord(localReply.result)) return localReply;
    try {
      const sharedHandoffs = await this.#options.sharedThreads.readHandoffs();
      const localHandoffs = isRecord(localReply.result.handoffs) ? localReply.result.handoffs : {};
      return rpcEnvelope(request, {
        result: {
          ...localReply.result,
          handoffs: Object.fromEntries([
            ...Object.entries(sharedHandoffs),
            ...Object.entries(localHandoffs),
          ]),
        },
      });
    } catch (error) {
      return rpcError(request, -32090, errorMessage(error));
    }
  }

  async #delegationLineage(threadId: HostThreadId): Promise<"local" | "peer" | "unverified"> {
    const visited = new Set<string>();
    let current: HostThreadId | undefined = threadId;
    for (let depth = 0; depth < 64 && current; depth += 1) {
      if (visited.has(current)) return "unverified";
      visited.add(current);
      if (isPeerOrigin(current)) return "peer";
      const delegation = await this.#repository.getDelegationByChild(current);
      current = delegation?.parentHostThreadId;
    }
    return current === undefined ? "local" : "unverified";
  }

  #hasNativeSubagentSource(thread: Record<string, unknown>): boolean {
    if (typeof thread.parentThreadId === "string" && thread.parentThreadId.length > 0) return true;
    const source = isRecord(thread.source) ? thread.source : undefined;
    const subAgent =
      source && isRecord(source.subAgent)
        ? source.subAgent
        : source && isRecord(source.subagent)
          ? source.subagent
          : undefined;
    const spawn =
      subAgent && isRecord(subAgent.thread_spawn)
        ? subAgent.thread_spawn
        : subAgent && isRecord(subAgent.threadSpawn)
          ? subAgent.threadSpawn
          : undefined;
    return Boolean(
      spawn &&
      ((typeof spawn.parent_thread_id === "string" && spawn.parent_thread_id.length > 0) ||
        (typeof spawn.parentThreadId === "string" && spawn.parentThreadId.length > 0)),
    );
  }

  async #readAttachableThreadInfo(
    threadId: HostThreadId,
  ): Promise<
    | { ok: true; kind: "external" | "native"; sectionId: string | null }
    | { ok: false; code: number; message: string }
  > {
    const record = await this.#repository.find(threadId);
    if (record) {
      if (record.archived) {
        return {
          ok: false,
          code: -32078,
          message: "Archived Threads cannot be moved in the tree.",
        };
      }
      if (record.subagent) {
        return {
          ok: false,
          code: -32078,
          message: "Native subagent Threads cannot be moved in the tree.",
        };
      }
      if (record.attachedToThreadId) {
        return {
          ok: false,
          code: -32078,
          message: "Side Chat Threads cannot be moved in the tree.",
        };
      }
      const placements = await this.#repository.listSectionPlacements();
      const sectionId =
        placements.find((entry) => entry.hostThreadId === threadId)?.section.id ?? null;
      return { ok: true, kind: "external", sectionId };
    }
    let response: JsonObject;
    try {
      response = await this.#requestOfficial("thread/read", { threadId, includeTurns: false });
    } catch (error) {
      if (isOfficialRuntimeUnavailableError(error)) {
        return { ok: false, code: -32081, message: "Native Threads are unavailable." };
      }
      throw error;
    }
    const thread = (response.result as JsonObject | undefined)?.thread;
    if (!isRecord(thread) || thread.id !== threadId) {
      return { ok: false, code: -32078, message: "Thread was not found." };
    }
    if (isArchivedOfficialThread(thread)) {
      return { ok: false, code: -32078, message: "Archived Threads cannot be moved in the tree." };
    }
    if (this.#hasNativeSubagentSource(thread)) {
      return {
        ok: false,
        code: -32078,
        message: "Native subagent Threads cannot be moved in the tree.",
      };
    }
    if (typeof thread.attachedToThreadId === "string" && thread.attachedToThreadId.length > 0) {
      return {
        ok: false,
        code: -32078,
        message: "Side Chat Threads cannot be moved in the tree.",
      };
    }
    const section = isRecord(thread.section) ? thread.section : null;
    const sectionId = typeof section?.id === "string" ? section.id : null;
    return { ok: true, kind: "native", sectionId };
  }

  async #validateAttachDelegationEndpoint(
    endpointId: HostThreadId,
  ): Promise<{ ok: true } | { ok: false; code: number; message: string }> {
    const delegation = await this.#repository.getDelegationByChild(endpointId);
    if (!delegation) return { ok: true };
    const lineage = await this.#delegationLineage(delegation.parentHostThreadId);
    if (lineage === "unverified") {
      return { ok: false, code: -32078, message: "Cannot verify delegation lineage." };
    }
    if (lineage === "peer") {
      return {
        ok: false,
        code: -32078,
        message: "Remote peer-originated Threads cannot be moved.",
      };
    }
    if (delegation.status === "creating") {
      return {
        ok: false,
        code: -32078,
        message: "Delegated Thread is still starting; retry once ready.",
      };
    }
    return { ok: true };
  }

  async #clearCustomSectionForAttach(
    threadId: HostThreadId,
    sectionId: string,
    movingExternal: boolean,
  ): Promise<boolean> {
    const [records, placements, localDefinitionsList] = await Promise.all([
      this.#repository.listSummaries(),
      this.#repository.listSectionPlacements(),
      movingExternal
        ? this.#repository.listSectionDefinitions()
        : Promise.resolve<StoredThreadSection[]>([]),
    ]);
    const localDefinitions =
      localDefinitionsList.length > 0
        ? new Map(localDefinitionsList.map((section) => [section.id, section]))
        : undefined;
    const skipOfficialOrder = movingExternal
      ? (id: string) =>
          (localDefinitions?.has(id) ?? false) || this.#officialRuntimeScope.gate.phase !== "ready"
      : undefined;
    const preserveSourceAnchors =
      movingExternal &&
      this.#officialRuntimeScope.gate.phase !== "ready" &&
      !(localDefinitions?.has(sectionId) ?? false);
    const outcome = await moveThreadSection({
      move: { threadId, sectionId: null, beforeThreadId: null },
      custom: { currentSectionId: sectionId },
      movingExternal,
      externalThreadIds: new Set(records.map((record) => record.hostThreadId)),
      placements,
      ...(localDefinitions ? { localDefinitions } : {}),
      ...(skipOfficialOrder ? { skipOfficialOrder } : {}),
      ...(preserveSourceAnchors ? { preserveSourceAnchors: true } : {}),
      requestOfficial: (method, params) => this.#requestOfficial(method, params),
      savePlacements: (next) => this.#repository.replaceSectionPlacements(next),
      now: new Date(),
    });
    if (outcome.kind === "unchanged") return false;
    if (outcome.kind === "error") {
      throw new Error(String(outcome.error.message));
    }
    if (outcome.kind === "forward") {
      const response = await this.#requestOfficial("thread/section/move", {
        threadId,
        sectionId: null,
      });
      if (response.error) throw new Error(errorMessage(response.error));
      this.#pendingSectionMoves.delete(threadId);
      return true;
    }
    if (outcome.kind === "needs-readback") {
      const recovered = await outcome
        .recover(() => this.#repository.listSectionPlacements())
        .catch(() => false);
      if (!recovered) {
        throw new Error("Section move outcome is unknown; refresh before retrying", {
          cause: outcome.cause,
        });
      }
      this.#pendingSectionMoves.delete(threadId);
      return true;
    }
    if (outcome.persistError !== undefined) this.#diagnose(outcome.persistError);
    this.#pendingSectionMoves.delete(threadId);
    return true;
  }

  async #handleThreadTreeAttach(request: JsonRpcRequest): Promise<JsonObject> {
    const parsed = clientThreadTreeAttachParamsSchema.safeParse(request.params ?? {});
    if (
      !parsed.success ||
      isSyntheticOrigin(parsed.data.threadId) ||
      isSyntheticOrigin(parsed.data.parentThreadId)
    ) {
      return rpcError(request, -32602, "Invalid Thread attach parameters.");
    }
    const { threadId, parentThreadId } = parsed.data;
    const setPlacement = this.#repository.setThreadTreePlacement?.bind(this.#repository);
    if (!setPlacement) {
      return rpcError(request, -32601, "Host does not support attaching Threads.");
    }
    try {
      return await this.#runSectionOperation(async () => {
        const [childInfo, parentInfo, childDelegationCheck, parentDelegationCheck] =
          await Promise.all([
            this.#readAttachableThreadInfo(threadId),
            this.#readAttachableThreadInfo(parentThreadId),
            this.#validateAttachDelegationEndpoint(threadId),
            this.#validateAttachDelegationEndpoint(parentThreadId),
          ]);
        if (!childInfo.ok) return rpcError(request, childInfo.code, childInfo.message);
        if (!parentInfo.ok) return rpcError(request, parentInfo.code, parentInfo.message);
        if (!childDelegationCheck.ok) {
          return rpcError(request, childDelegationCheck.code, childDelegationCheck.message);
        }
        if (!parentDelegationCheck.ok) {
          return rpcError(request, parentDelegationCheck.code, parentDelegationCheck.message);
        }

        let pinnedIds: string[];
        try {
          pinnedIds = await this.#threadPins.list({ forceRefresh: true });
        } catch (error) {
          if (
            childInfo.kind !== "external" ||
            parentInfo.kind !== "external" ||
            !isOfficialRuntimeUnavailableError(error)
          ) {
            throw error;
          }
          // An absent native runtime must not block attaching pure External Threads.
          const [records, placements] = await Promise.all([
            this.#repository.listSummaries(),
            this.#repository.listSectionPlacements(),
          ]);
          pinnedIds = externalPinIds(records, placements);
        }
        const previousPlacement =
          (await this.#repository.getThreadTreePlacement?.(threadId)) ?? null;
        const isPinned =
          childInfo.sectionId === PINNED_THREAD_SECTION_ID || pinnedIds.includes(threadId);
        const customSectionId =
          !isPinned && childInfo.sectionId !== null ? childInfo.sectionId : null;
        const previousPinPlacements =
          isPinned && childInfo.kind === "external"
            ? await this.#repository.listSectionPlacements()
            : null;

        // Write manual placement FIRST while pin/section still masks the child; if placement
        // fails (cycle or I/O), pin and custom section stay untouched. If unpin/unsection
        // subsequently fails, roll back the local placement and any committed unpin cleanly.
        const { placed, previousParentThreadId } = await setPlacement(threadId, parentThreadId);

        let unpinned = false;
        let sectionCleared = false;
        try {
          if (isPinned) {
            await this.#threadPins.set(threadId, false);
            unpinned = true;
          } else if (customSectionId !== null) {
            sectionCleared = await this.#clearCustomSectionForAttach(
              threadId,
              customSectionId,
              childInfo.kind === "external",
            );
          }
        } catch (sectionError) {
          if (placed) {
            try {
              if (previousPlacement) {
                await setPlacement(threadId, previousPlacement.parentThreadId);
              } else {
                await this.#repository.removeThreadTreePlacement?.(threadId);
              }
            } catch (rollbackError) {
              this.#diagnose(rollbackError);
              this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
            }
          }
          if (isPinned && !unpinned) {
            await this.#restorePinAfterAttachRollback(
              threadId,
              childInfo.kind === "external",
              previousPinPlacements,
            );
          }
          throw sectionError;
        }

        if (unpinned) {
          this.clientEvents.changed(threadId, "codexhost/thread/pins/changed");
        }
        if (sectionCleared) {
          await this.#publishSectionsChanged();
        }
        const attached = placed || unpinned || sectionCleared;
        if (attached) {
          this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
        }
        return rpcEnvelope(request, {
          result: {
            attached,
            parentThreadId,
            previousParentThreadId,
          },
        });
      });
    } catch (error) {
      if (error instanceof MappingStoreError && error.code === "MAPPING_CONFLICT") {
        return rpcError(
          request,
          -32078,
          "Cannot attach a Thread under itself or one of its descendants.",
        );
      }
      this.#diagnose(error);
      return rpcError(request, -32603, errorMessage(error));
    }
  }

  async #restorePinAfterAttachRollback(
    threadId: HostThreadId,
    isExternal: boolean,
    previousPinPlacements: readonly StoredSectionPlacementV1[] | null,
  ): Promise<void> {
    try {
      if (isExternal) {
        if (!previousPinPlacements) return;
        const currentPlacements = await this.#repository.listSectionPlacements();
        const stillPinned = currentPlacements.some(
          (entry) =>
            entry.hostThreadId === threadId && entry.section.id === PINNED_THREAD_SECTION_ID,
        );
        if (stillPinned) return;
        await this.#repository.replaceSectionPlacements([...previousPinPlacements]);
        bumpSectionMutationEpoch();
        this.#threadPins.invalidate();
        this.clientEvents.changed(threadId, "codexhost/thread/pins/changed");
        this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
        return;
      }
      const response = await this.#requestOfficial("thread/read", {
        threadId,
        includeTurns: false,
      });
      if (response.error) {
        this.clientEvents.changed(threadId, "codexhost/thread/pins/changed");
        this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
        return;
      }
      const thread = (response.result as JsonObject | undefined)?.thread;
      const section = isRecord(thread) && isRecord(thread.section) ? thread.section : null;
      if (section?.id === PINNED_THREAD_SECTION_ID) return;
      await this.#threadPins.set(threadId, true);
      this.clientEvents.changed(threadId, "codexhost/thread/pins/changed");
      this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
    } catch (pinRollbackError) {
      this.#diagnose(pinRollbackError);
      this.clientEvents.changed(threadId, "codexhost/thread/pins/changed");
      this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
    }
  }

  async #handleThreadTreeDetach(request: JsonRpcRequest): Promise<JsonObject> {
    const parsed = clientThreadTreeDetachParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success || isSyntheticOrigin(parsed.data.threadId)) {
      return rpcError(request, -32602, "Invalid Thread detach parameters.");
    }
    const { threadId } = parsed.data;
    try {
      return await this.#runSectionOperation(async () => {
        const record = await this.#repository.find(threadId);
        if (record?.subagent) {
          return rpcError(request, -32078, "Native subagent Threads cannot be detached.");
        }
        const [delegation, placement] = await Promise.all([
          this.#repository.getDelegationByChild(threadId),
          this.#repository.getThreadTreePlacement?.(threadId) ?? Promise.resolve(null),
        ]);
        if (!delegation && !placement) {
          return rpcEnvelope(request, {
            result: { detached: false, previousParentThreadId: null },
          });
        }
        if (delegation) {
          const lineage = await this.#delegationLineage(delegation.parentHostThreadId);
          if (lineage === "unverified") {
            return rpcError(request, -32078, "Cannot verify delegation lineage.");
          }
          if (lineage === "peer") {
            return rpcError(request, -32078, "Remote peer-originated Threads cannot be detached.");
          }
          if (delegation.status === "creating") {
            return rpcError(
              request,
              -32078,
              "Delegated Thread is still starting; retry once ready.",
            );
          }
        }
        const hasLiveDelegationParent =
          delegation !== null && !isSyntheticOrigin(delegation.parentHostThreadId);
        if (!hasLiveDelegationParent && !placement) {
          return rpcEnvelope(request, {
            result: { detached: false, previousParentThreadId: null },
          });
        }
        const removedPlacement = placement
          ? await this.#repository.removeThreadTreePlacement?.(threadId)
          : null;
        const detachedDelegation = hasLiveDelegationParent
          ? await this.#repository.detachDelegation(delegation.delegationId)
          : false;
        if (!removedPlacement && !detachedDelegation) {
          return rpcEnvelope(request, {
            result: { detached: false, previousParentThreadId: null },
          });
        }
        this.clientEvents.changed(threadId, "codexhost/thread/tree/changed");
        return rpcEnvelope(request, {
          result: {
            detached: true,
            previousParentThreadId:
              removedPlacement?.parentThreadId ??
              (hasLiveDelegationParent ? delegation.parentHostThreadId : null),
          },
        });
      });
    } catch (error) {
      this.#diagnose(error);
      return rpcError(request, -32603, errorMessage(error));
    }
  }

  async #readSharedThreadHandoff(threadId: HostThreadId): Promise<ThreadHandoffMetadata | null> {
    const shared = this.#options.sharedThreads;
    if (!shared) return null;
    try {
      return await shared.readThreadHandoff(threadId);
    } catch (error) {
      this.#diagnose(error);
      return null;
    }
  }

  async #inspectThread(request: JsonRpcRequest): Promise<void> {
    const params = threadInspectionParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread inspection params"));
      return;
    }
    const location = await this.#locateExternalThread(params.data.threadId);
    if (location.kind === "error") {
      await this.#writer.json(rpcError(request, location.error.code, location.error.message));
      return;
    }
    let handoff = (await this.#repository.getThreadHandoff(params.data.threadId)) ?? undefined;
    const snapshot =
      location.kind === "official"
        ? await this.#repository.getOfficialRoleSnapshot(params.data.threadId)
        : location.record.roleSnapshot;
    const roleFields = snapshot ? { roleSnapshot: snapshot } : {};
    if (location.kind === "official") {
      if (!handoff) {
        handoff = (await this.#readSharedThreadHandoff(params.data.threadId)) ?? undefined;
      }
      const supportsThreadReferences =
        params.data.includeReferenceCapability === true &&
        (await nativeThreadSupportsReferences({
          codexHome: this.#officialRuntimeScope.permanentHome,
          threadId: params.data.threadId,
          readThread: () =>
            this.#officialRuntime.request("thread/read", {
              threadId: params.data.threadId,
              includeTurns: false,
            }),
        }));
      const inspection = threadInspectionSchema.parse({
        owner: "codex",
        locked: true,
        ...roleFields,
        ...(supportsThreadReferences ? { supportsThreadReferences: true } : {}),
        ...(handoff ? { handoff } : {}),
      });
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(inspection) }));
      return;
    }
    const thread = location.thread;
    if (thread) {
      const threadUsage = await this.#threadUsage(thread);
      const sessionCatalog = thread.session.modelCatalog?.();
      const saved = decodeExternalTransportSelection(thread.harnessId, thread.transportModelId);
      const effectiveModel =
        thread.stateObserver.state.effectiveModel ?? thread.requestedModel ?? saved?.model;
      const effectiveThinkingOptionId =
        thread.stateObserver.state.effectiveThinkingOptionId ??
        (sameHarnessModelRef(effectiveModel, saved?.model) ? saved?.thinkingOptionId : undefined);
      const effectivePermissionModeId =
        thread.stateObserver.state.effectivePermissionModeId ?? saved?.permissionModeId;
      const inspection = threadInspectionSchema.parse({
        owner: "external",
        harnessId: thread.harnessId,
        transportModelId: thread.transportModelId,
        ...(effectiveModel ? { effectiveModel } : {}),
        ...(thread.stateObserver.state.resolvedModelLabel
          ? { resolvedModelLabel: thread.stateObserver.state.resolvedModelLabel }
          : {}),
        ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
        ...(thread.stateObserver.state.availableThinkingOptions
          ? {
              availableThinkingOptions: thread.stateObserver.state.availableThinkingOptions,
            }
          : {}),
        ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
        ...(sessionCatalog ? { catalog: sessionCatalog } : {}),
        history: thread.session.capabilities.history,
        ...(thread.session.capabilities.nativeAutoTitle === true ? { nativeAutoTitle: true } : {}),
        ...roleFields,
        ...(threadUsage ? { usage: threadUsage } : {}),
        ...(handoff ? { handoff } : {}),
        locked: true,
      });
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(inspection) }));
      return;
    }
    // Cold Threads inspect persisted metadata without waking a released Native Session.
    const harnessId = location.record.harnessId as ExternalHarnessId;
    const saved = await this.#storedThreadSelection(location.record);
    const suspended = this.#externalPrewarms.getSuspended(location.record.hostThreadId);
    const effectiveModel = suspended?.requestedModel ?? saved?.model;
    const effectiveThinkingOptionId =
      suspended?.requestedThinkingOptionId ?? saved?.thinkingOptionId;
    const effectivePermissionModeId =
      suspended?.requestedPermissionModeId ?? saved?.permissionModeId;
    const threadUsage = this.#persistedThreadUsage(location.record);
    const history = location.record.subagent
      ? COLD_HISTORY_CAPABILITIES
      : await this.#resolveColdHistoryCapabilities(
          harnessId,
          location.record.cwd,
          params.data.awaitHistoryCapabilities === true,
        );
    const inspection = threadInspectionSchema.parse({
      owner: "external",
      harnessId: location.record.harnessId,
      transportModelId: location.record.transportModelId,
      ...(effectiveModel ? { effectiveModel } : {}),
      ...(effectiveThinkingOptionId ? { effectiveThinkingOptionId } : {}),
      ...(effectivePermissionModeId ? { effectivePermissionModeId } : {}),
      history,
      ...roleFields,
      ...(threadUsage ? { usage: threadUsage } : {}),
      ...(handoff ? { handoff } : {}),
      locked: true,
    });
    await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(inspection) }));
  }

  /** Passive display gets conservative capabilities after a short budget; `wait` does not. */
  async #resolveColdHistoryCapabilities(
    harnessId: ExternalHarnessId,
    cwd: string,
    wait: boolean,
  ): Promise<HarnessSessionCapabilities["history"]> {
    const cached = this.#externalRuntime.knownHistoryCapabilities(harnessId);
    if (cached) return cached;
    let pending = this.#coldHistoryLookups.get(harnessId);
    if (!pending) {
      pending = Promise.resolve()
        .then(async () => {
          await this.#waitForPlugins();
          const known = this.#externalRuntime.knownHistoryCapabilities(harnessId);
          if (known) return known;
          const adapter = this.#externalAdapters.get(harnessId);
          if (!adapter) return undefined;
          const inspection = await adapter.inspect(cwd ? { cwd } : {});
          if (this.#externalAdapters.get(harnessId) !== adapter) return undefined;
          const validated = harnessInspectionSchema.safeParse(inspection);
          if (!validated.success || validated.data.status !== "ready") return undefined;
          this.#externalRuntime.noteHistoryCapabilities(
            harnessId,
            validated.data.capabilities.history,
          );
          this.clientEvents.harnessInspectionChanged(harnessId);
          return validated.data.capabilities.history;
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.#coldHistoryLookups.get(harnessId) === pending) {
            this.#coldHistoryLookups.delete(harnessId);
          }
        });
      this.#coldHistoryLookups.set(harnessId, pending);
    }
    if (wait) return (await pending) ?? COLD_HISTORY_CAPABILITIES;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const capabilities = await Promise.race([
        pending,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), COLD_HISTORY_LOOKUP_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      return capabilities ?? COLD_HISTORY_CAPABILITIES;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #inspectThreadUsage(request: JsonRpcRequest): Promise<void> {
    const params = threadUsageInspectionParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread Usage inspection params"));
      return;
    }
    const location = await this.#locateExternalThread(params.data.threadId);
    if (location.kind === "error") {
      await this.#writer.json(rpcError(request, location.error.code, location.error.message));
      return;
    }
    if (location.kind === "official" && params.data.refresh !== undefined) {
      await this.#writer.json(
        rpcError(request, -32602, "Exact Usage refresh is only available for External Threads"),
      );
      return;
    }
    const inspector = createHostRollupInspector({
      observed: this.#observedSessionUsage,
      repository: this.#repository,
      prices: this.#modelPrices,
      locateChild: async (childId) => {
        const childLoc = await this.#locateExternalThread(childId);
        if (childLoc.kind !== "external") return { kind: childLoc.kind };
        const snap = childLoc.thread?.usageMeter.snapshotRequests();
        const fallbackUsage = childLoc.thread
          ? await this.#threadUsage(childLoc.thread)
          : this.#persistedThreadUsage(childLoc.record);
        return {
          kind: "external",
          requests: snap?.requests,
          metered: Boolean(snap?.metered),
          complete: Boolean(snap?.complete),
          fallbackUsage,
        };
      },
    });
    const result = await runThreadUsageInspection(params.data, location.kind, {
      inspector,
      waitForPlugins: () => this.#waitForPlugins(),
      currentCodexAccountId: () => this.#currentCodexAccountId(),
      refreshOfficialRateLimits: (id) => this.#refreshOfficialRateLimits(id),
      officialAccountCredits: (id) => this.#officialAccountCredits(id),
      inspectExternal: async (_threadId, refresh) => {
        if (location.kind !== "external") throw new Error("Expected external thread");
        const { thread, record } = location;
        const session = thread?.session;
        if (thread && refresh === "exact" && typeof session?.refreshUsage === "function") {
          const refreshUsage = session.refreshUsage;
          void this.#refreshExternalThreadUsage(thread, () => refreshUsage.call(session));
        }
        if (!thread) await this.#waitForPlugins();
        const snap = thread?.usageMeter.snapshotRequests();
        return {
          usage: thread ? await this.#threadUsage(thread) : this.#persistedThreadUsage(record),
          selfRequests: snap?.requests,
          selfMetered: Boolean(snap?.metered),
          selfComplete: Boolean(snap?.complete),
          session,
          adapter: this.#externalAdapters.get(
            (thread?.harnessId ?? record.harnessId) as ExternalHarnessId,
          ),
        };
      },
    });
    await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
  }

  #refreshExternalThreadUsage(thread: ExternalThread, refresh: () => Promise<void>): Promise<void> {
    return this.#externalRuntime.idleRelease
      .runOperation(
        thread.id,
        async () => {
          if (this.#externalRuntime.get(thread.id) !== thread) return;
          await refresh();
        },
        { touch: false },
      )
      .catch((error: unknown) => this.#diagnose(error));
  }

  #persistedThreadUsage(record: StoredThreadRecordV1): HostUsage | null {
    try {
      return persistedThreadUsage(record);
    } catch (error) {
      this.#diagnose(error);
      return null;
    }
  }

  #refreshOfficialRateLimits(accountId: string, force = false) {
    return this.#officialRateLimits.refresh(
      accountId,
      async () => this.#officialRuntime.request("account/rateLimits/read", {}),
      force,
    );
  }

  #officialAccountCredits(accountId: string | undefined): AccountCreditsSnapshot | null {
    if (!accountId) return null;
    const resetCredits = this.#officialRateLimits.getResetCredits(accountId);
    return (
      projectCodexRateLimitSnapshotToCredits(
        this.#officialRateLimits.getSnapshot(accountId),
        resetCredits,
      ) ?? projectCodexRateLimitsToCredits(this.#officialRateLimits.get(accountId), resetCredits)
    );
  }

  async #listThreadOwnership(request: JsonRpcRequest, requireComplete = false): Promise<void> {
    const params = threadOwnershipListParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread ownership-list params"));
      return;
    }
    const includeRoleSnapshots = params.data.includeRoleSnapshots === true;
    try {
      const sharedDetails = includeRoleSnapshots
        ? await this.#options.sharedThreads?.ownershipDetails(
            params.data.threadIds,
            requireComplete,
          )
        : undefined;
      const shared = includeRoleSnapshots
        ? undefined
        : await this.#options.sharedThreads?.ownership(params.data.threadIds, requireComplete);
      const findRecord = async (threadId: HostThreadId) =>
        (await this.#repository.find(threadId)) ??
        this.#externalPrewarms.getSuspended(threadId)?.record ??
        this.#externalRuntime.get(threadId)?.record;
      const threads = await Promise.all(
        params.data.threadIds.map(async (threadId) => {
          if (includeRoleSnapshots) {
            const sharedEntry = sharedDetails?.get(threadId);
            if (sharedEntry?.owner === "external") return sharedEntry;
            const record = await findRecord(threadId);
            if (record) {
              return {
                threadId,
                owner: "external" as const,
                harnessId: record.harnessId,
                ...(record.roleSnapshot ? { roleSnapshot: record.roleSnapshot } : {}),
              };
            }
            const roleSnapshot =
              sharedEntry?.roleSnapshot ??
              (await this.#repository.getOfficialRoleSnapshot(threadId)) ??
              undefined;
            return {
              threadId,
              owner: "codex" as const,
              ...(roleSnapshot ? { roleSnapshot } : {}),
            };
          }
          const sharedHarness = shared?.get(threadId);
          if (sharedHarness)
            return { threadId, owner: "external" as const, harnessId: sharedHarness };
          const record = await findRecord(threadId);
          return record
            ? { threadId, owner: "external" as const, harnessId: record.harnessId }
            : { threadId, owner: "codex" as const };
        }),
      );
      const result = threadOwnershipListResultSchema.parse({ threads });
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
    } catch {
      await this.#writer.json(
        rpcError(request, -32081, "Thread ownership metadata could not be read"),
      );
    }
  }

  #matchesRelatedExternalThread(
    parent: StoredThreadRecordV1 | null,
    child: StoredThreadRecordV1,
    target: { parentId: string; kind: "subagent" | "sidechat" },
  ): boolean {
    if (child.ephemeral || target.parentId === child.hostThreadId) return false;
    const visibleParent =
      parent &&
      !parent.archived &&
      !parent.ephemeral &&
      !parent.subagent &&
      !parent.attachedToThreadId;
    if (target.kind === "sidechat") {
      // The Web facade separately verifies the visible parent when it is owned by Codex.
      return child.attachedToThreadId === target.parentId && (!parent || Boolean(visibleParent));
    }
    const childEligible =
      (child.state === "ready" && Boolean(child.nativeSessionRef)) ||
      child.turnMappings.length > 0 ||
      (child.state === "creating" && (child.pendingInjectedText?.length ?? 0) > 0);
    return Boolean(
      childEligible &&
      child.subagent?.parentHostThreadId === target.parentId &&
      visibleParent &&
      parent.state === "ready" &&
      parent.harnessId === child.harnessId &&
      parent.nativeSessionRef &&
      parent.nativeSessionRef.nativeSessionId === child.nativeSessionRef?.nativeSessionId,
    );
  }

  /**
   * Constrained read-only Host entry for Web's parent-scoped related-thread viewer.
   * Verifies external parent/child membership directly against the parent's current Native Session
   * and reads only already-loaded or no-resume cold snapshots — never calling `resolveExternalThread`
   * or `adapter.open({ kind: "resume" })`, and never exposing Side Chat turns with unknown boundaries.
   */
  async #readRelatedThreadForHost(request: JsonRpcRequest): Promise<void> {
    const parsed = relatedThreadHostReadParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid related-thread hostRead params"));
      return;
    }
    const params = parsed.data;
    try {
      const child = await this.#repository.find(params.childId);
      const parent = child ? await this.#repository.find(params.parentId) : null;
      const verified = child !== null && this.#matchesRelatedExternalThread(parent, child, params);
      if (params.mode === "verifyExternalRelation") {
        const result = relatedThreadHostReadResultSchema.parse({
          mode: params.mode,
          owner: child ? "external" : "codex",
          verified,
          ...(child ? { harnessId: child.harnessId } : {}),
          ...(child && params.kind === "sidechat"
            ? { inheritedBoundaryKnown: hasKnownSideChatBoundary(child) }
            : {}),
          ...(verified ? {} : { reason: child ? "relation-mismatch" : "not-external" }),
        });
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
        return;
      }
      if (!child || !verified) {
        await this.#writer.json(
          rpcError(request, -32602, "Related Thread relation is unavailable"),
        );
        return;
      }
      const unavailable = async (
        reason: "unknown-inherited-boundary" | "cold-read-unsupported",
      ) => {
        const result = relatedThreadHostReadResultSchema.parse({
          mode: "readHistory",
          owner: "external",
          bodyAvailable: false,
          reason,
          data: [],
          nextCursor: null,
        });
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      };
      if (!hasKnownSideChatBoundary(child)) {
        await unavailable("unknown-inherited-boundary");
        return;
      }
      await this.#waitForPlugins();
      const cold = await this.#externalRuntime.readCold(params.childId, {
        readOnlyProjection: true,
      });
      if (cold.kind === "error") {
        await this.#writeResolutionError(request, cold);
        return;
      }
      if (cold.kind === "official") {
        await this.#writer.json(rpcError(request, -32602, "Related Thread owner changed"));
        return;
      }
      if (cold.kind === "unsupported") {
        await unavailable("cold-read-unsupported");
        return;
      }
      const record = cold.kind === "cold" ? cold.record : cold.thread.record;
      const currentParent = await this.#repository.find(params.parentId);
      const currentChild = await this.#repository.find(params.childId);
      if (
        !currentChild ||
        !this.#matchesRelatedExternalThread(currentParent, currentChild, params) ||
        currentChild.nativeSessionRef?.nativeSessionId !==
          record.nativeSessionRef?.nativeSessionId ||
        currentChild.inheritedTurnCount !== record.inheritedTurnCount ||
        (cold.kind === "cold" && currentChild.revision !== record.revision)
      ) {
        await this.#writer.json(rpcError(request, -32602, "Related Thread relation changed"));
        return;
      }
      if (!hasKnownSideChatBoundary(record)) {
        await unavailable("unknown-inherited-boundary");
        return;
      }
      if (cold.kind === "loaded" && !cold.thread.hasLoadedHistory) {
        await unavailable("cold-read-unsupported");
        return;
      }
      const turns =
        cold.kind === "cold"
          ? ownTurns(record, cold.turns)
          : this.#externalHistoryTurns(cold.thread, true);
      const listParams: JsonObject = {
        sortDirection: "desc",
        itemsView: "full",
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.cursor !== undefined ? { cursor: params.cursor as JsonValue } : {}),
      };
      try {
        const page = listExternalTurns(turns, listParams);
        const result = relatedThreadHostReadResultSchema.parse({
          mode: "readHistory",
          owner: "external",
          bodyAvailable: true,
          ...(params.kind === "subagent" && cold.kind === "cold" && cold.observedSubagentModel
            ? { observedSubagentModel: cold.observedSubagentModel }
            : {}),
          data: page.data,
          nextCursor: page.nextCursor ?? null,
        });
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
      } catch (error) {
        await this.#writer.json(
          rpcError(
            request,
            error instanceof ExternalHistoryRequestError ? -32602 : -32076,
            error instanceof ExternalHistoryRequestError
              ? error.message
              : "External Thread read-only history projection failed",
          ),
        );
      }
    } catch (error) {
      await this.#writer.json(
        rpcError(request, -32081, `Related Thread hostRead failed: ${errorMessage(error)}`),
      );
    }
  }

  /** Read the same delivery decision that Desktop `turn/steer` will follow. */
  async #inspectThreadSteering(request: JsonRpcRequest): Promise<void> {
    const params = threadSteeringInspectParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread steering params"));
      return;
    }
    let delivery: "official" | "activeTurn" | "newTurn";
    try {
      const location = await this.#locateExternalThread(params.data.threadId);
      if (await this.#writeResolutionError(request, location)) return;
      const thread =
        location.kind === "external" ? this.#externalRuntime.get(params.data.threadId) : undefined;
      delivery =
        location.kind !== "external"
          ? "official"
          : thread
            ? await externalSteeringDelivery(thread, params.data.text)
            : "newTurn";
    } catch {
      await this.#writer.json(
        rpcError(request, -32081, "Thread steering metadata could not be read"),
      );
      return;
    }
    const result = threadSteeringInspectResultSchema.parse({ delivery });
    await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
  }

  async #inspectThreadCommands(request: JsonRpcRequest, origin: HostRequestOrigin): Promise<void> {
    const params = threadCommandsInspectParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(
        rpcError(request, -32602, "Invalid Thread command inspection params"),
      );
      return;
    }
    const location = await this.#locateExternalThread(params.data.threadId);
    if (await this.#writeResolutionError(request, location)) return;
    if (location.kind !== "external") {
      if (origin !== "client") {
        await this.#writer.json(rpcEnvelope(request, { result: { commands: [] } }));
        return;
      }
      let catalog: HarnessCommandCatalog;
      try {
        const metadata = await this.#readThreadMetadata(params.data.threadId);
        if (!metadata?.cwd) throw new Error("Codex Thread has no Skill workspace");
        const response = await this.#requestOfficial("skills/list", { cwds: [metadata.cwd] });
        if (isRecord(response.error)) throw new Error(String(response.error.message));
        catalog = nativeThreadCommands(isRecord(response.result) ? response.result : {});
      } catch (error) {
        this.#diagnose(error);
        catalog = nativeThreadCommands({ data: [] });
        catalog.warnings = [
          `Codex Skills unavailable: ${error instanceof Error ? error.message : String(error)}`,
        ];
      }
      await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(catalog) }));
      return;
    }
    // A loaded Session reports its live catalog (custom commands, skills). Never
    // open a Session only to read commands; unloaded Threads fall back to the
    // workspace cache, then the static catalog.
    const loaded = this.#externalRuntime.get(params.data.threadId);
    if (loaded) {
      const catalog = await this.#inspectLoadedCommands(loaded);
      if (catalog) {
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(catalog) }));
        return;
      }
    }
    await this.#writeHarnessCommandCatalog(
      request,
      location.record.harnessId,
      loaded?.cwd ?? location.record.cwd,
      params.data.threadId,
    );
  }

  /** Query the owning Host without creating a Thread or assigning a workspace. */
  async #inspectOfficialDraftSkills(request: JsonRpcRequest, cwd?: string): Promise<void> {
    let catalog;
    try {
      const response = await this.#requestOfficial("skills/list", { cwds: [cwd ?? os.homedir()] });
      if (isRecord(response.error)) throw new Error(String(response.error.message));
      catalog = nativeDraftSkillCommands(isRecord(response.result) ? response.result : {}, !cwd);
    } catch (error) {
      this.#diagnose(error);
      catalog = {
        ...nativeDraftSkillCommands({ data: [] }),
        warnings: [`Codex Skills unavailable: ${errorMessage(error)}`],
      };
    }
    await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(catalog) }));
  }

  /**
   * Catalog of a loaded Session, marked live or static. A live catalog is
   * remembered for its Harness and workspace so later drafts there can show it.
   */
  async #inspectLoadedCommands(thread: ExternalThread): Promise<HarnessCommandCatalog | null> {
    const adapter = this.#externalAdapters.get(thread.harnessId);
    if (!adapter || !thread.session.commands || this.#externalRuntime.get(thread.id) !== thread)
      return null;
    const catalog = await inspectLiveCommandCatalog(thread.session.commands);
    if (!catalog || this.#externalAdapters.get(thread.harnessId) !== adapter) return null;
    const staticCatalog = adapter.commandCatalog;
    if (
      catalog.source === "static" ||
      (staticCatalog && !isLiveCommandCatalog(catalog, staticCatalog))
    )
      return null;
    const live = { ...catalog, source: "live" as const };
    this.#liveCommandCache.remember(thread.harnessId, thread.cwd, live);
    return live;
  }

  async #writeHarnessCommandCatalog(
    request: JsonRpcRequest,
    harnessId: HarnessId,
    cwd?: string,
    inspectedThreadId?: string,
  ): Promise<void> {
    if (harnessId === "codex") {
      await this.#inspectOfficialDraftSkills(request, cwd);
      return;
    }
    await this.#waitForPlugins();
    const adapter = this.#externalAdapters.get(harnessId);
    if (!adapter) {
      await this.#writer.json(rpcError(request, -32077, `Harness '${harnessId}' is unavailable`));
      return;
    }
    let catalog: HarnessCommandCatalog;
    try {
      // `static` tells the Composer live commands exist but are not loaded
      // yet; Harnesses without live catalogs leave the source unset.
      catalog = harnessCommandCatalogSchema.parse({
        ...(adapter.commandCatalog ?? { commands: [] }),
        ...(adapter.liveCommandCatalog ? { source: "static" } : {}),
      });
    } catch {
      await this.#writer.json(rpcError(request, -32078, "Harness command catalog is invalid"));
      return;
    }
    if (cwd && adapter.liveCommandCatalog) {
      // Draft of a known workspace: a loaded Session there (a prewarmed draft
      // or an open Thread) or the last catalog seen for it. Never start one.
      for (const thread of this.#externalRuntime.values()) {
        if (thread.id === inspectedThreadId) continue;
        if (thread.harnessId !== harnessId || !sameWorkspace(thread.cwd, cwd)) continue;
        const live = await this.#inspectLoadedCommands(thread);
        if (live) {
          catalog = live;
          break;
        }
      }
      if (catalog.source === "static") {
        catalog = this.#liveCommandCache.lookup(harnessId, cwd) ?? catalog;
      }
    }
    await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(catalog) }));
  }

  async #executeThreadCommand(request: JsonRpcRequest): Promise<void> {
    const params = threadCommandExecuteParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread command parameters"));
      return;
    }
    const resolution = await this.#resolveExternalThread(params.data.threadId);
    if (await this.#writeResolutionError(request, resolution)) return;
    if (resolution.kind !== "external") {
      const { commandId, threadId } = params.data;
      const instructions =
        typeof params.data.arguments?.text === "string" ? params.data.arguments.text.trim() : "";
      if (commandId !== "compact" && commandId !== "review") {
        await this.#writer.json(rpcError(request, -32078, `Unknown Codex command ${commandId}`));
        return;
      }
      if (commandId === "compact" && instructions) {
        await this.#writer.json(
          rpcError(request, -32602, "Codex compact does not accept arguments"),
        );
        return;
      }
      const resumed = await this.#requestClientNative("thread/resume", {
        threadId,
        excludeTurns: true,
      });
      if ("error" in resumed) {
        await this.#writer.json(rpcEnvelope(request, resumed));
        return;
      }
      if (commandId === "review") {
        await this.#notifyGroupDirectInput(threadId);
      }
      const response = await this.#requestClientNative(
        commandId === "compact" ? "thread/compact/start" : "review/start",
        commandId === "compact"
          ? { threadId }
          : {
              threadId,
              target: instructions
                ? { type: "custom", instructions }
                : { type: "uncommittedChanges" },
              delivery: "inline",
            },
      );
      if ("error" in response) {
        await this.#writer.json(rpcEnvelope(request, response));
        return;
      }
      const result = isRecord(response.result) ? response.result : {};
      const turn = isRecord(result.turn) ? result.turn : {};
      await this.#writer.json(
        rpcEnvelope(request, {
          result: {
            accepted: true,
            ...(typeof turn.id === "string" ? { turnId: turn.id } : {}),
          },
        }),
      );
      this.clientEvents.changed(threadId, "thread/command/started");
      return;
    }
    const { commandId } = params.data;
    this.#dispatchDesktopReply(
      request,
      () =>
        this.#executeResolvedThreadCommand(request, resolution.thread, {
          select: ({ id }) => id === commandId,
          ...(params.data.arguments ? { arguments: params.data.arguments } : {}),
          ...(params.data.turnId ? { turnId: params.data.turnId } : {}),
          missing: {
            code: -32078,
            message: `External Harness does not expose command '${commandId}'`,
          },
          result: (turnId) =>
            jsonValueSchema.parse(
              threadCommandExecuteResultSchema.parse({ accepted: true, turnId }),
            ),
        }),
      resolution.thread.id,
    );
  }

  /** Runs Desktop's compact action through the Harness's native `/compact` command. */
  async #startExternalCompaction(request: JsonRpcRequest, threadId: string): Promise<void> {
    const resolution = await this.#resolveExternalThread(threadId);
    if (await this.#writeResolutionError(request, resolution)) return;
    if (resolution.kind !== "external") {
      await this.#writer.json(rpcError(request, -32078, "Thread is not externally owned"));
      return;
    }
    this.#dispatchDesktopReply(
      request,
      () =>
        this.#executeResolvedThreadCommand(request, resolution.thread, {
          select: ({ invocation }) => invocation === "/compact" || invocation === "/compress",
          missing: {
            code: -32076,
            message: `External Thread does not support ${request.method}`,
          },
          result: () => ({}),
        }),
      resolution.thread.id,
    );
  }

  async #executeResolvedThreadCommand(
    request: JsonRpcRequest,
    thread: ExternalThread,
    params: ExternalCommandRequest,
  ): Promise<void> {
    if (this.#externalThreadBusy(thread) || this.#pendingExternalCommandRequests.has(thread.id)) {
      await this.#writer.json(
        rpcError(request, -32072, "External Thread already has an active operation"),
      );
      return;
    }
    this.#pendingExternalCommandRequests.add(thread.id);
    try {
      const commands = thread.session.commands;
      if (!commands) {
        await this.#writer.json(
          rpcError(request, -32078, "External Harness does not expose commands"),
        );
        return;
      }
      let descriptor = commands.staticCatalog?.commands.find(params.select);
      if (!descriptor) {
        const catalog = await commands.list();
        if (!catalog.ok) {
          await this.#writer.json(rpcError(request, -32078, catalog.error.message));
          return;
        }
        descriptor = catalog.value.commands.find(params.select);
      }
      if (!descriptor) {
        await this.#writer.json(rpcError(request, params.missing.code, params.missing.message));
        return;
      }
      try {
        const started = await this.#beginExternalCommand(
          thread,
          descriptor,
          params.arguments,
          params.turnId,
        );
        try {
          await this.#writer.json(rpcEnvelope(request, { result: params.result(started.turnId) }));
        } finally {
          started.gate.resolve();
        }
      } catch (error) {
        this.#diagnose(error);
        await this.#writer.json(
          error instanceof ExternalCommandError || error instanceof ExternalSteerError
            ? rpcError(request, error.code, error.message)
            : rpcError(request, -32073, `External Harness command failed: ${errorMessage(error)}`),
        );
      }
    } finally {
      this.#pendingExternalCommandRequests.delete(thread.id);
    }
  }

  async #beginExternalCommand(
    thread: ExternalThread,
    descriptor: HarnessCommandDescriptor,
    arguments_: JsonObject | undefined,
    requestedTurnId?: HostTurnId,
    sourceHostId?: unknown,
    assertActive?: () => void,
    preserveGroupSticky = false,
    clientUserMessageId?: string,
    queuedStart?: QueuedStart,
  ): Promise<{ turnId: HostTurnId; turn: JsonObject; gate: TurnProjectionGate }> {
    if (!this.#externalAdapters.has(thread.harnessId)) {
      throw new ExternalCommandError(-32070, "Harness is unavailable");
    }
    const commands = thread.session.commands;
    if (!commands) {
      throw new ExternalCommandError(-32078, "External Harness does not expose commands");
    }
    if (!this.#externalSessionAvailable(thread)) {
      throw new ExternalCommandError(-32073, "External Thread is no longer available");
    }
    // Admission belongs to the caller. A steering replacement retains its
    // reservation until this command starts, after the old Turn has stopped.
    if (externalTurnAdmissionBusy(thread)) {
      throw new ExternalCommandError(
        -32072,
        "External Thread already has an active operation",
        true,
        "sessionBusy",
      );
    }
    const turnId = requestedTurnId ?? hostTurnIdSchema.parse(randomUUID());
    const { manualCompaction, argumentText, projection } = createExternalCommandProjection({
      threadId: thread.id,
      turnId,
      cwd: thread.cwd,
      harnessId: thread.harnessId,
      invocation: descriptor.invocation,
      arguments_,
    });
    const gate = turnProjectionGate();
    thread.admittingTurnId = turnId;
    thread.projectedTerminalTurnId = null;
    thread.projectedTurns.set(turnId, projection);
    thread.responseGates.set(turnId, gate);
    thread.ephemeralTurnIds.add(turnId);
    if (manualCompaction) this.#manualCompactionTurns.set(thread, turnId);
    else this.#manualCompactionTurns.delete(thread);

    const restoreExecutionHost = this.#setExecutionHost(thread, sourceHostId);
    try {
      if (thread.unsubmittedPrewarm && (await this.#externalRuntime.submitPrewarm(thread))) {
        await this.#notifyExternalThreadStarted(thread.thread);
      }
      if (queuedStart) await queuedStart.prepare();
      await this.#drainPendingAutonomousOutputs(thread);
      if (
        (await this.#sharedHarnessDisabled(thread.harnessId)) ||
        !this.#externalAdapters.has(thread.harnessId)
      ) {
        throw new ExternalCommandError(-32070, "Harness is unavailable");
      }
      if (!this.#externalSessionAvailable(thread)) {
        throw new ExternalCommandError(-32073, "External Thread is no longer available");
      }
      if (thread.running || thread.activeTurnId) {
        throw new ExternalCommandError(
          -32072,
          "External Thread already has an active operation",
          true,
          "sessionBusy",
        );
      }
      if (this.#updateShutdown.isAdmissionClosed()) {
        throw new ExternalSteerError(-32090, "CodexHost is stopping", true);
      }
      assertActive?.();
      if (!manualCompaction && !preserveGroupSticky) {
        this.#groups.clearStickyReply(thread.id);
      }
      queuedStart?.dispatch();
      const result = await commands.execute({
        turnId,
        commandId: descriptor.id,
        ...(arguments_ ? { arguments: arguments_ } : {}),
        ...this.#client.externalSuggestions.startOption(thread),
      });
      if (!result.ok)
        throw new ExternalCommandError(-32073, result.error.message, true, result.error.code);
      if (!this.#externalSessionAvailable(thread) || this.#outputLoopStates.get(thread)?.ended) {
        throw new ExternalCommandError(-32073, "External Thread is no longer available");
      }
      if (thread.admittingTurnId === turnId) thread.admittingTurnId = null;
      thread.running = true;
      thread.activeTurnId = turnId;
      thread.clientCommand = createExternalClientCommand(
        descriptor.invocation,
        projection.projector.snapshotTurn(),
        { manualCompaction, argumentText, clientUserMessageId },
      );
      return { turnId, turn: projection.projector.pendingTurn(), gate };
    } catch (error) {
      restoreExecutionHost();
      if (thread.admittingTurnId === turnId) thread.admittingTurnId = null;
      thread.projectedTurns.delete(turnId);
      thread.responseGates.delete(turnId);
      thread.ephemeralTurnIds.delete(turnId);
      if (this.#manualCompactionTurns.get(thread) === turnId)
        this.#manualCompactionTurns.delete(thread);
      gate.resolve();
      this.#signalActiveWorkChanged();
      throw error;
    }
  }

  async #selectOfficialThreadSettings(
    request: JsonRpcRequest,
    threadId: string,
    settings: JsonObject,
  ): Promise<void> {
    try {
      const resumed = await this.#requestOfficial("thread/resume", {
        threadId,
        excludeTurns: true,
      });
      if (isRecord(resumed.error)) {
        await this.#writer.json(rpcEnvelope(request, { error: resumed.error }));
        return;
      }
      const useUserReviewer =
        (settings.permissions === CODEX_WORKSPACE_PROFILE ||
          settings.permissions === CODEX_READ_ONLY_PROFILE ||
          settings.permissions === CODEX_DANGER_FULL_ACCESS_PROFILE) &&
        settings.approvalsReviewer === undefined &&
        isRecord(resumed.result) &&
        isAutomaticCodexReviewer(resumed.result.approvalsReviewer);
      const requirements = needsNativePermissionRequirements(settings, resumed.result)
        ? await this.#requestOfficial("configRequirements/read", {}).catch(() => undefined)
        : undefined;
      const { settings: effectiveSettings, autoFullAccessNever } =
        resolveNativePermissionUpdateSettings(
          useUserReviewer ? { ...settings, approvalsReviewer: "user" } : settings,
          resumed.result,
          requirements?.result,
        );
      let applied: JsonObject;
      try {
        applied = await updateNativeThreadSettings(
          (method, params) => this.#requestOfficial(method, params),
          this.#nativeSettingsNotifications,
          threadId,
          effectiveSettings,
          undefined,
          autoFullAccessNever ? { allowClampedApprovalPolicy: true } : undefined,
        );
      } catch (error) {
        if (!autoFullAccessNever) throw error;
        const fallbackSettings: JsonObject = { ...effectiveSettings };
        delete fallbackSettings.approvalPolicy;
        applied = await updateNativeThreadSettings(
          (method, params) => this.#requestOfficial(method, params),
          this.#nativeSettingsNotifications,
          threadId,
          fallbackSettings,
        );
      }
      await this.#writer.json(
        rpcEnvelope(request, { result: jsonValueSchema.parse(nativeThreadConfiguration(applied)) }),
      );
      this.clientEvents.changed(threadId, "thread/settings/updated");
    } catch (error) {
      await this.#writer.json(rpcError(request, -32078, errorMessage(error)));
    }
  }

  async #selectThreadModel(request: JsonRpcRequest): Promise<void> {
    const params = threadModelSelectParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Thread Model selection params"));
      return;
    }
    const resolution = await this.#resolveExternalThread(params.data.threadId);
    if (resolution.kind === "error") {
      await this.#writer.json(rpcError(request, resolution.error.code, resolution.error.message));
      return;
    }
    const thread = resolution.kind === "external" ? resolution.thread : undefined;
    if (!thread) {
      await this.#selectOfficialThreadSettings(
        request,
        params.data.threadId,
        officialCodexModelSelection(params.data.model),
      );
      return;
    }
    if (!thread.session.capabilities.configuration.selectModel) {
      await this.#writer.json(
        rpcError(request, -32078, "External Harness does not support Model selection"),
      );
      return;
    }
    await this.#withConfigurationSelect(thread.id, async () => {
      const beforeRevision = thread.stateObserver.revision;
      const currentModel = thread.stateObserver.state.effectiveModel;
      // The observer may start with a requested Model that the Session has not confirmed.
      const unchanged =
        sameHarnessModelRef(currentModel, params.data.model) &&
        (beforeRevision > 0 ||
          sameHarnessModelRef(currentModel, thread.session.initialState.effectiveModel));
      if (!unchanged) {
        const result = await thread.session.execute({
          type: "model.select",
          model: params.data.model,
        });
        if (!result.ok) {
          await this.#writer.json(rpcError(request, -32078, result.error.message));
          return;
        }
      }
      try {
        const state = unchanged
          ? thread.stateObserver.state
          : await thread.stateObserver.waitForChange(beforeRevision);
        const projected = harnessModelSelectionStateSchema.parse({
          ...(state.effectiveModel ? { effectiveModel: state.effectiveModel } : {}),
          ...(state.resolvedModelLabel ? { resolvedModelLabel: state.resolvedModelLabel } : {}),
          ...(state.effectiveThinkingOptionId
            ? { effectiveThinkingOptionId: state.effectiveThinkingOptionId }
            : {}),
          ...(state.availableThinkingOptions
            ? { availableThinkingOptions: state.availableThinkingOptions }
            : {}),
          ...(state.effectivePermissionModeId
            ? { effectivePermissionModeId: state.effectivePermissionModeId }
            : {}),
        });
        if (!projected.effectiveModel) {
          throw new Error("Harness Session did not report an effective Model");
        }
        // Reselecting the live Model does not confirm the fallback Thinking on disk.
        if (
          !thread.pendingStoredModel &&
          thread.pendingStoredThinkingOptionId &&
          sameHarnessModelRef(currentModel, projected.effectiveModel)
        ) {
          await this.#writer.json(
            rpcEnvelope(request, { result: jsonValueSchema.parse(projected) }),
          );
          return;
        }
        // Resume and Fork read the saved selection, so keep it on the confirmed Model
        // and update or clear Thinking so incompatible options are not replayed on Resume.
        const nextSelection = {
          ...(decodeExternalTransportSelection(thread.harnessId, thread.transportModelId) ?? {}),
          model: projected.effectiveModel,
          ...(projected.effectivePermissionModeId
            ? { permissionModeId: projected.effectivePermissionModeId }
            : {}),
        };
        if (projected.effectiveThinkingOptionId) {
          nextSelection.thinkingOptionId = projected.effectiveThinkingOptionId;
        } else {
          delete nextSelection.thinkingOptionId;
        }
        const transportModelId = encodeExternalTransportSelection(thread.harnessId, nextSelection);
        thread.preserveStoredModelOnFallback = false;
        thread.pendingStoredModel = undefined;
        thread.pendingStoredThinkingOptionId = undefined;
        thread.transportModelId = transportModelId;
        thread.requestedModel = projected.effectiveModel;
        if (projected.effectiveThinkingOptionId) {
          thread.requestedThinkingOptionId = projected.effectiveThinkingOptionId;
        } else {
          delete thread.requestedThinkingOptionId;
        }
        if (projected.effectivePermissionModeId) {
          thread.requestedPermissionModeId = projected.effectivePermissionModeId;
        }
        thread.thread = externalThreadValue({
          record: { ...thread.record, transportModelId },
          turns: thread.turns,
          sessionId: thread.sessionId,
          running: this.#threadStatusActive(thread),
          activeFlags: this.#activeFlagsForThread(thread),
        });
        // Resume restores the saved selection, so an unsaved change must not
        // be reported as a completed selection.
        try {
          thread.record = await this.#repository.setTransportModelId(
            thread.record.hostThreadId,
            transportModelId,
          );
        } catch (error) {
          this.#diagnose(error);
          await this.#writer.json(
            rpcError(
              request,
              -32078,
              `Model was applied but could not be saved: ${errorMessage(error)}`,
            ),
          );
          return;
        }
        thread.thread = externalThreadValue({
          record: thread.record,
          turns: thread.turns,
          sessionId: thread.sessionId,
          running: this.#threadStatusActive(thread),
          activeFlags: this.#activeFlagsForThread(thread),
        });
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(projected) }));
        this.clientEvents.changed(thread.id, "thread/settings/updated");
      } catch (error) {
        await this.#writer.json(
          rpcError(request, -32078, `Model state was not confirmed: ${errorMessage(error)}`),
        );
      }
    });
  }

  async #selectThreadThinking(request: JsonRpcRequest): Promise<void> {
    const params = threadThinkingSelectParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(
        rpcError(request, -32602, "Invalid Thread Thinking selection params"),
      );
      return;
    }
    const resolution = await this.#resolveExternalThread(params.data.threadId);
    if (resolution.kind === "error") {
      await this.#writer.json(rpcError(request, resolution.error.code, resolution.error.message));
      return;
    }
    const thread = resolution.kind === "external" ? resolution.thread : undefined;
    if (!thread) {
      await this.#selectOfficialThreadSettings(request, params.data.threadId, {
        effort: params.data.thinkingOptionId,
      });
      return;
    }
    if (!thread.session.capabilities.configuration.selectThinkingOption) {
      await this.#writer.json(
        rpcError(request, -32078, "External Harness does not support Thinking selection"),
      );
      return;
    }
    await this.#withConfigurationSelect(thread.id, async () => {
      const selection = await normalizeAdapterSelection(
        this.#externalAdapters.get(thread.harnessId),
        {
          model: thread.stateObserver.state.effectiveModel ?? thread.requestedModel,
          thinkingOptionId: params.data.thinkingOptionId,
        },
        thread.record.cwd,
        thread.session.modelCatalog?.(),
      );
      const beforeRevision = thread.stateObserver.revision;
      const thinkingOptionId = selection.thinkingOptionId ?? params.data.thinkingOptionId;
      const unchanged =
        thread.stateObserver.state.effectiveThinkingOptionId === thinkingOptionId &&
        (beforeRevision > 0 ||
          thread.session.initialState.effectiveThinkingOptionId === thinkingOptionId);
      if (!unchanged) {
        const result = await thread.session.execute({ type: "thinking.select", thinkingOptionId });
        if (!result.ok) {
          await this.#writer.json(rpcError(request, -32078, result.error.message));
          return;
        }
      }
      try {
        const state = unchanged
          ? thread.stateObserver.state
          : await thread.stateObserver.waitForChange(beforeRevision);
        const projected = harnessModelSelectionStateSchema.parse({
          ...(state.effectiveModel ? { effectiveModel: state.effectiveModel } : {}),
          ...(state.resolvedModelLabel ? { resolvedModelLabel: state.resolvedModelLabel } : {}),
          ...(state.effectiveThinkingOptionId
            ? { effectiveThinkingOptionId: state.effectiveThinkingOptionId }
            : {}),
          ...(state.availableThinkingOptions
            ? { availableThinkingOptions: state.availableThinkingOptions }
            : {}),
          ...(state.effectivePermissionModeId
            ? { effectivePermissionModeId: state.effectivePermissionModeId }
            : {}),
        });
        if (!projected.effectiveThinkingOptionId) {
          throw new Error("Harness Session did not report effective Thinking");
        }
        thread.requestedThinkingOptionId = projected.effectiveThinkingOptionId;
        if (projected.effectivePermissionModeId) {
          thread.requestedPermissionModeId = projected.effectivePermissionModeId;
        }
        const livePreviousSelection = decodeExternalTransportSelection(
          thread.harnessId,
          thread.transportModelId,
        );
        const storedSelection = decodeExternalTransportSelection(
          thread.harnessId,
          thread.record.transportModelId,
        );
        const preserveStoredModel =
          !!thread.pendingStoredModel || thread.preserveStoredModelOnFallback;
        if (!preserveStoredModel) thread.pendingStoredThinkingOptionId = undefined;
        const liveModel =
          projected.effectiveModel ??
          thread.requestedModel ??
          livePreviousSelection?.model ??
          storedSelection?.model;
        const liveTransportModelId = encodeExternalTransportSelection(thread.harnessId, {
          ...(livePreviousSelection ?? {}),
          ...(liveModel ? { model: liveModel } : {}),
          thinkingOptionId: projected.effectiveThinkingOptionId,
          ...(projected.effectivePermissionModeId
            ? { permissionModeId: projected.effectivePermissionModeId }
            : {}),
        });
        // When preserving an unavailable stored model on fallback, keep its stored model and
        // stored Thinking untouched; only merge a confirmed Permission Mode update if changed.
        const persistedTransportModelId = preserveStoredModel
          ? projected.effectivePermissionModeId
            ? encodeExternalTransportSelection(thread.harnessId, {
                ...storedSelection!,
                permissionModeId: projected.effectivePermissionModeId,
              })
            : thread.record.transportModelId
          : liveTransportModelId;
        thread.transportModelId = liveTransportModelId;
        if (!preserveStoredModel && liveModel) {
          thread.requestedModel = liveModel;
        }
        try {
          if (
            !preserveStoredModel ||
            persistedTransportModelId !== thread.record.transportModelId
          ) {
            thread.record = await this.#repository.setTransportModelId(
              thread.record.hostThreadId,
              persistedTransportModelId,
            );
          }
        } catch (error) {
          this.#diagnose(error);
          await this.#writer.json(
            rpcError(
              request,
              -32078,
              `Thinking was applied but could not be saved: ${errorMessage(error)}`,
            ),
          );
          return;
        } finally {
          thread.thread = externalThreadValue({
            record: { ...thread.record, transportModelId: liveTransportModelId },
            turns: thread.turns,
            sessionId: thread.sessionId,
            running: this.#threadStatusActive(thread),
            activeFlags: this.#activeFlagsForThread(thread),
          });
        }
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(projected) }));
        this.clientEvents.changed(thread.id, "thread/settings/updated");
      } catch (error) {
        await this.#writer.json(
          rpcError(request, -32078, `Thinking state was not confirmed: ${errorMessage(error)}`),
        );
      }
    });
  }

  async #selectThreadPermissionMode(request: JsonRpcRequest): Promise<void> {
    const params = threadPermissionModeSelectParamsSchema.safeParse(request.params);
    if (!params.success) {
      await this.#writer.json(
        rpcError(request, -32602, "Invalid Thread Permission Mode selection params"),
      );
      return;
    }
    const resolution = await this.#resolveExternalThread(params.data.threadId);
    if (resolution.kind === "error") {
      await this.#writer.json(rpcError(request, resolution.error.code, resolution.error.message));
      return;
    }
    const thread = resolution.kind === "external" ? resolution.thread : undefined;
    if (!thread) {
      await this.#selectOfficialThreadSettings(
        request,
        params.data.threadId,
        nativePermissionSettingsForMode(params.data.permissionModeId),
      );
      return;
    }
    if (!thread.session.capabilities.configuration.selectPermissionMode) {
      await this.#writer.json(
        rpcError(request, -32078, "External Harness does not support Permission Mode selection"),
      );
      return;
    }
    if (permissionModeFixedAtCreate(thread.session.capabilities.configuration)) {
      await this.#writer.json(
        rpcError(request, -32078, "Permission Mode is fixed at Session creation"),
      );
      return;
    }
    await this.#withConfigurationSelect(thread.id, async () => {
      const beforeRevision = thread.stateObserver.revision;
      const result = await thread.session.execute({
        type: "permissionMode.select",
        permissionModeId: params.data.permissionModeId,
      });
      if (!result.ok) {
        await this.#writer.json(rpcError(request, -32078, result.error.message));
        return;
      }
      try {
        const state = await thread.stateObserver.waitForChange(beforeRevision);
        const projected = harnessConfigurationStateSchema.parse({
          ...(state.effectiveModel ? { effectiveModel: state.effectiveModel } : {}),
          ...(state.resolvedModelLabel ? { resolvedModelLabel: state.resolvedModelLabel } : {}),
          ...(state.effectiveThinkingOptionId
            ? { effectiveThinkingOptionId: state.effectiveThinkingOptionId }
            : {}),
          ...(state.availableThinkingOptions
            ? { availableThinkingOptions: state.availableThinkingOptions }
            : {}),
          ...(state.effectivePermissionModeId
            ? { effectivePermissionModeId: state.effectivePermissionModeId }
            : {}),
        });
        if (!projected.effectivePermissionModeId) {
          throw new Error("Harness Session did not report its current Permission Mode");
        }
        thread.requestedPermissionModeId = projected.effectivePermissionModeId;
        const livePreviousSelection = decodeExternalTransportSelection(
          thread.harnessId,
          thread.transportModelId,
        );
        const storedSelection = decodeExternalTransportSelection(
          thread.harnessId,
          thread.record.transportModelId,
        );
        const liveModel =
          projected.effectiveModel ?? thread.requestedModel ?? livePreviousSelection?.model;
        const liveTransportModelId = encodeExternalTransportSelection(thread.harnessId, {
          ...livePreviousSelection,
          ...(liveModel ? { model: liveModel } : {}),
          ...(projected.effectiveThinkingOptionId
            ? { thinkingOptionId: projected.effectiveThinkingOptionId }
            : {}),
          permissionModeId: projected.effectivePermissionModeId,
        });
        const persistedTransportModelId = encodeExternalTransportSelection(thread.harnessId, {
          ...storedSelection,
          permissionModeId: projected.effectivePermissionModeId,
        });
        thread.transportModelId = liveTransportModelId;
        this.#confirmStoredSelection(thread, state);
        // Resume restores the saved selection, so an unsaved change must not
        // be reported as a completed selection.
        try {
          thread.record = await this.#repository.setTransportModelId(
            thread.record.hostThreadId,
            persistedTransportModelId,
          );
        } catch (error) {
          this.#diagnose(error);
          await this.#writer.json(
            rpcError(
              request,
              -32078,
              `Permission Mode was applied but could not be saved: ${errorMessage(error)}`,
            ),
          );
          return;
        } finally {
          thread.thread = externalThreadValue({
            record: { ...thread.record, transportModelId: liveTransportModelId },
            turns: thread.turns,
            sessionId: thread.sessionId,
            running: this.#threadStatusActive(thread),
            activeFlags: this.#activeFlagsForThread(thread),
          });
        }
        await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse(projected) }));
        this.clientEvents.changed(thread.id, "thread/settings/updated");
      } catch (error) {
        await this.#writer.json(
          rpcError(
            request,
            -32078,
            `Permission Mode state was not confirmed: ${errorMessage(error)}`,
          ),
        );
      }
    });
  }

  async #withConfigurationSelect<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
    this.#activeConfigurationSelects.set(
      threadId,
      (this.#activeConfigurationSelects.get(threadId) ?? 0) + 1,
    );
    try {
      return await operation();
    } finally {
      const remaining = (this.#activeConfigurationSelects.get(threadId) ?? 1) - 1;
      if (remaining > 0) this.#activeConfigurationSelects.set(threadId, remaining);
      else this.#activeConfigurationSelects.delete(threadId);
    }
  }

  #confirmStoredSelection(thread: ExternalThread, state: ExternalThread["stateObserver"]["state"]) {
    if (
      thread.pendingStoredModel &&
      sameHarnessModelRef(state.effectiveModel, thread.pendingStoredModel)
    ) {
      thread.pendingStoredModel = undefined;
      thread.preserveStoredModelOnFallback = false;
    }
    if (
      !thread.pendingStoredModel &&
      state.effectiveThinkingOptionId === thread.pendingStoredThinkingOptionId
    ) {
      thread.pendingStoredThinkingOptionId = undefined;
    }
  }

  async #persistObservedConfiguration(
    thread: ExternalThread,
    state: ExternalThread["stateObserver"]["state"],
  ): Promise<void> {
    const storedSelection = decodeExternalTransportSelection(
      thread.harnessId,
      thread.record.transportModelId,
    );
    const liveSelection = decodeExternalTransportSelection(
      thread.harnessId,
      thread.transportModelId,
    );
    const wasPreserving = thread.pendingStoredModel || thread.pendingStoredThinkingOptionId;
    this.#confirmStoredSelection(thread, state);
    const previousSelection =
      wasPreserving && !thread.pendingStoredModel && !thread.pendingStoredThinkingOptionId
        ? (storedSelection ?? liveSelection)
        : (liveSelection ?? storedSelection);
    const effectiveModel =
      state.effectiveModel ?? thread.requestedModel ?? previousSelection?.model;
    if (!effectiveModel && !state.effectiveThinkingOptionId) return;
    const nextSelection = {
      ...(previousSelection ?? {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(state.effectiveThinkingOptionId
        ? { thinkingOptionId: state.effectiveThinkingOptionId }
        : {}),
      ...(state.effectivePermissionModeId
        ? { permissionModeId: state.effectivePermissionModeId }
        : {}),
    };
    if (
      !sameHarnessModelRef(effectiveModel, previousSelection?.model) &&
      !state.effectiveThinkingOptionId
    ) {
      delete nextSelection.thinkingOptionId;
    }
    const previousLiveTransportModelId = thread.transportModelId;
    const previousRecordTransportModelId = thread.record.transportModelId;
    const transportModelId = encodeExternalTransportSelection(thread.harnessId, nextSelection);
    const persistedTransportModelId =
      thread.pendingStoredModel || thread.pendingStoredThinkingOptionId
        ? encodeExternalTransportSelection(thread.harnessId, {
            ...storedSelection,
            ...(state.effectivePermissionModeId
              ? { permissionModeId: state.effectivePermissionModeId }
              : {}),
          })
        : transportModelId;
    if (
      persistedTransportModelId === previousRecordTransportModelId &&
      transportModelId === previousLiveTransportModelId
    )
      return;
    if (persistedTransportModelId !== previousRecordTransportModelId) {
      try {
        const record = await this.#repository.setTransportModelId(
          thread.record.hostThreadId,
          persistedTransportModelId,
        );
        if (
          this.#externalRuntime.get(thread.id) !== thread ||
          thread.transportModelId !== previousLiveTransportModelId ||
          thread.record.transportModelId !== previousRecordTransportModelId
        )
          return;
        thread.record = record;
      } catch (error) {
        this.#diagnose(error);
        return;
      }
    }
    thread.transportModelId = transportModelId;
    if (effectiveModel) thread.requestedModel = effectiveModel;
    if (nextSelection.thinkingOptionId) {
      thread.requestedThinkingOptionId = nextSelection.thinkingOptionId;
    } else {
      delete thread.requestedThinkingOptionId;
    }
    if (nextSelection.permissionModeId) {
      thread.requestedPermissionModeId = nextSelection.permissionModeId;
    }
    thread.thread = externalThreadValue({
      record: { ...thread.record, transportModelId },
      turns: thread.turns,
      sessionId: thread.sessionId,
      running: this.#threadStatusActive(thread),
      activeFlags: this.#activeFlagsForThread(thread),
    });
  }

  async #startExternalThread(
    request: JsonRpcRequest,
    harnessId: ExternalHarnessId,
    role?: AgentRole,
    group?: {
      title: string;
      storedModel: boolean;
      projectlessWorkspace?: StoredThreadRecordV1["projectlessWorkspace"];
      reply: (value: JsonObject) => Promise<void>;
    },
    inheritedRoleModel = false,
  ): Promise<void> {
    const write = group?.reply ?? ((value) => this.#writer.json(value));
    await this.#waitForPlugins();
    const adapter = this.#externalAdapters.get(harnessId);
    if (!adapter) {
      this.#routeObservationTracker.rejectCreate(request.id);
      await write(rpcError(request, -32070, `External Harness '${harnessId}' is unavailable`));
      return;
    }
    const params = requestObject(request);
    const route = decodeCreateRoute(request);
    // Renderer-side prewarms mark the request; main-process prewarms can mark only the Model.
    const prewarm = params[EXTERNAL_THREAD_PREWARM_PARAM] === true || route?.prewarm === true;
    const project = storedThreadMetadataV1Schema.shape.projectId.safeParse(
      params.projectId ?? undefined,
    );
    if (
      !project.success ||
      (project.data !== undefined && params.projectlessWorkspace !== undefined)
    ) {
      this.#routeObservationTracker.rejectCreate(request.id);
      await write(rpcError(request, -32602, "Invalid project choice"));
      return;
    }
    const projectId = project.data;
    let cwd = params.cwd;
    let projectlessWorkspace: StoredThreadRecordV1["projectlessWorkspace"] =
      group?.projectlessWorkspace;
    if (
      params.attachedToThreadId !== undefined &&
      (params.projectlessWorkspace !== undefined || projectlessWorkspace !== undefined)
    ) {
      this.#routeObservationTracker.rejectCreate(request.id);
      await write(rpcError(request, -32602, "Invalid attachedToThreadId option"));
      return;
    }
    if (params.projectlessWorkspace !== undefined) {
      const choice = clientProjectlessWorkspaceSchema.safeParse(params.projectlessWorkspace);
      if (!choice.success || cwd !== undefined || params.ephemeral === true) {
        this.#routeObservationTracker.rejectCreate(request.id);
        await write(rpcError(request, -32602, "Invalid projectless workspace choice"));
        return;
      }
      try {
        const allocated = await allocateProjectlessWorkspace(
          this.#options.environment ?? process.env,
          choice.data.prompt ?? "",
        );
        cwd = allocated.cwd;
        projectlessWorkspace = {
          workspaceRoot: allocated.workspaceRoot,
          outputDirectory: allocated.outputDirectory,
        };
      } catch (error) {
        this.#routeObservationTracker.rejectCreate(request.id);
        await write(rpcEnvelope(request, { error: projectlessWorkspaceAllocationError(error) }));
        return;
      }
    }
    if (typeof cwd !== "string" || cwd.length === 0) {
      this.#routeObservationTracker.rejectCreate(request.id);
      await write(
        rpcError(request, -32602, `External Harness '${harnessId}' thread/start requires cwd`),
      );
      return;
    }
    let projectRootPaths: string[] | undefined;
    if (projectId !== undefined) {
      const projectInfo = await this.#readProject(projectId);
      if (!projectInfo.exists) {
        this.#routeObservationTracker.rejectCreate(request.id);
        await write(rpcError(request, -32602, "Project is unavailable"));
        return;
      }
      projectRootPaths = projectInfo.rootPaths;
    }
    let attachedToThreadId: HostThreadId | undefined;
    if (params.attachedToThreadId !== undefined) {
      const parsedParent = hostThreadIdSchema.safeParse(params.attachedToThreadId);
      if (
        !parsedParent.success ||
        prewarm ||
        params.ephemeral === true ||
        params.historyMode !== "paginated" ||
        projectId !== undefined ||
        projectlessWorkspace !== undefined
      ) {
        this.#routeObservationTracker.rejectCreate(request.id);
        await write(rpcError(request, -32602, "Invalid attachedToThreadId option"));
        return;
      }
      const externalParent = await this.#repository.find(parsedParent.data);
      if (
        externalParent &&
        (externalParent.archived ||
          externalParent.ephemeral ||
          externalParent.subagent ||
          externalParent.attachedToThreadId)
      ) {
        this.#routeObservationTracker.rejectCreate(request.id);
        await write(rpcError(request, -32602, "attachedToThreadId requires a visible parent"));
        return;
      }
      attachedToThreadId = parsedParent.data;
    }

    const external = route && route.harnessId !== "codex" ? route : undefined;
    const requestedPermissionModeId = external?.permissionModeId;
    // Direct Model commands may encode session parameters that only the native Adapter can apply.
    const stored = group ? group.storedModel : inheritedRoleModel;
    const selection =
      stored || external?.thinkingOptionId
        ? await normalizeAdapterSelection(adapter, external ?? {}, cwd, undefined, stored)
        : external;
    const requestedModel = stored ? selection?.model : external?.model;
    const requestedThinkingOptionId = selection?.thinkingOptionId;
    const transportModelId =
      !sameHarnessModelRef(requestedModel, external?.model) ||
      requestedThinkingOptionId !== external?.thinkingOptionId
        ? encodeExternalTransportSelection(harnessId, {
            ...(requestedModel ? { model: requestedModel } : {}),
            ...(requestedThinkingOptionId ? { thinkingOptionId: requestedThinkingOptionId } : {}),
            ...(requestedPermissionModeId ? { permissionModeId: requestedPermissionModeId } : {}),
          })
        : (external?.transportModelId ?? transportModelIdForHarness(harnessId));
    const storedRoots = storedRuntimeWorkspaceRoots(cwd, projectId, params.runtimeWorkspaceRoots);
    const recordInput = createExternalThreadRecordInput({
      harnessId: adapter.harnessId,
      cwd,
      transportModelId,
      ...(projectId === undefined ? {} : { projectId }),
      ...(storedRoots ? { runtimeWorkspaceRoots: storedRoots } : {}),
      ...(projectlessWorkspace ? { projectlessWorkspace } : {}),
      ...(attachedToThreadId ? { attachedToThreadId, inheritedTurnCount: 0 } : {}),
      ephemeral: params.ephemeral === true,
      historyMode: params.historyMode === "paginated" ? "paginated" : "legacy",
      ...(group ? { title: group.title } : {}),
      ...(role ? roleThreadStartup(role) : {}),
    });
    let record: StoredThreadRecordV1;
    try {
      record = await this.#repository.createProvisional(recordInput);
    } catch {
      this.#routeObservationTracker.rejectCreate(request.id);
      await write(rpcError(request, -32081, "External Thread could not be persisted"));
      return;
    }

    const sessionResult = await adapter.open({
      kind: "create",
      cwd,
      ...additionalDirectoriesParam(adapter, cwd, params.runtimeWorkspaceRoots, projectRootPaths),
      ...(prewarm ? { prewarm: true } : {}),
      environment: threadDelegationEnvironment(
        this.#options.environment ?? process.env,
        record.hostThreadId,
      ),
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(requestedThinkingOptionId ? { thinkingOptionId: requestedThinkingOptionId } : {}),
      ...(requestedPermissionModeId ? { permissionModeId: requestedPermissionModeId } : {}),
    });
    if (!sessionResult.ok) {
      this.#routeObservationTracker.rejectCreate(request.id);
      await this.#repository.removeProvisional(record.hostThreadId).catch(() => undefined);
      const mapped = mapExternalThreadHarnessError(sessionResult.error, "create");
      await write(rpcError(request, mapped.code, mapped.message));
      return;
    }
    const session = sessionResult.value;
    await this.#externalRuntime.idleRelease.runOperation(record.hostThreadId, async () => {
      try {
        if (session.initialState.nativeRef && !prewarm) {
          record = await this.#repository.commitNative(
            record.hostThreadId,
            session.initialState.nativeRef,
          );
        } else {
          // Project membership may have changed while the Harness was opening.
          const current = await this.#repository.find(record.hostThreadId);
          if (!current) throw new Error("Missing provisional External Thread");
          record = current;
        }
        const thread = externalThreadValue({
          record,
          turns: [],
          sessionId: record.hostThreadId,
        });
        const externalThread = this.#registerExternalThread({
          openDirectories: additionalDirectoriesParam(
            adapter,
            cwd,
            params.runtimeWorkspaceRoots,
            projectRootPaths,
          ).additionalDirectories,
          record,
          session,
          unsubmittedPrewarm: prewarm,
          sessionId: record.hostThreadId,
          thread,
          turns: [],
          ...(requestedModel ? { requestedModel } : {}),
          ...(requestedThinkingOptionId ? { requestedThinkingOptionId } : {}),
          ...(requestedPermissionModeId ? { requestedPermissionModeId } : {}),
        });
        if (prewarm) {
          this.#externalPrewarms.register(externalThread);
        }
        this.#routeObservationTracker.bindCreatedThread(request.id, externalThread.id);
        await write(
          rpcEnvelope(request, {
            result: {
              thread,
              model: transportModelId,
              modelProvider: "codexhost",
              cwd,
              approvalPolicy:
                typeof params.approvalPolicy === "string" ? params.approvalPolicy : "never",
              approvalsReviewer: "user",
              sandbox: sandboxResult(params),
              reasoningEffort: "medium",
              serviceTier: "flex",
              multiAgentMode: "explicitRequestOnly",
              activePermissionProfile: null,
              runtimeWorkspaceRoots: Array.isArray(params.runtimeWorkspaceRoots)
                ? params.runtimeWorkspaceRoots
                : [],
              instructionSources: [],
            },
          }),
        );
        // Draft prewarms remain provisional even when the Harness already has
        // an identity. Only user submission may publish them to Desktop history.
        // Role Threads with deferred native identity are already visible in thread/list
        // via pendingInjectedText and must announce thread/started immediately.
        if (
          !prewarm &&
          (record.state === "ready" || (record.pendingInjectedText?.length ?? 0) > 0)
        ) {
          await this.#notifyExternalThreadStarted(thread);
        }
        if (attachedToThreadId && record.ephemeral !== true) {
          this.#client.noteExternalThread(externalThread.id);
          this.#client.clientEvents.relatedThreadsChanged(
            attachedToThreadId,
            "sidechat",
            externalThread.id,
          );
        }
      } catch {
        this.#externalRuntime.remove(record.hostThreadId);
        this.#routeObservationTracker.forgetThread(record.hostThreadId);
        await session.close().catch(() => undefined);
        await this.#repository.removeProvisional(record.hostThreadId).catch(() => undefined);
        await write(rpcError(request, -32081, "External Thread could not be persisted"));
      }
    });
  }

  #registerExternalThread(input: {
    openDirectories?: readonly string[] | undefined;
    record: StoredThreadRecordV1;
    session: HarnessSession;
    sessionId: string;
    thread: JsonObject;
    turns: JsonObject[];
    requestedModel?: HarnessModelRef;
    requestedThinkingOptionId?: HarnessThinkingOptionId;
    requestedPermissionModeId?: HarnessPermissionModeId;
    unsubmittedPrewarm?: boolean;
  }): ExternalThread {
    return this.#externalRuntime.register(input);
  }

  async #locateExternalThread(threadId: string): Promise<ExternalThreadLocation> {
    const location = await this.#externalRuntime.locate(threadId);
    if (location.kind === "external") {
      this.#client.noteExternalThread(threadId);
      return location;
    }
    if (location.kind === "official") {
      const suspended = this.#externalPrewarms.getSuspended(threadId);
      if (suspended) {
        this.#client.noteExternalThread(threadId);
        return { kind: "external", record: suspended.record, thread: null };
      }
    }
    return location;
  }

  async #resolveExternalThread(
    threadId: string,
    options?: {
      skipInitialSnapshot?: boolean;
      cwd?: string;
      runtimeWorkspaceRoots?: readonly string[];
      recreateEmptySessionOnNotFound?: boolean;
    },
  ): Promise<ExternalThreadResolution> {
    const initialRestoreError = await this.#restoreSuspendedPrewarmIfNeeded(
      threadId,
      options?.runtimeWorkspaceRoots,
    );
    if (initialRestoreError) return initialRestoreError;
    const location = await this.#locateExternalThread(threadId);
    if (location.kind !== "external") return location;
    const lateRestoreError = await this.#restoreSuspendedPrewarmIfNeeded(
      threadId,
      options?.runtimeWorkspaceRoots,
    );
    if (lateRestoreError) return lateRestoreError;
    await this.#waitForPlugins();
    const resolved = await this.#externalRuntime.resolve(threadId, options);
    if (resolved.kind !== "error" || !this.#externalPrewarms.isSuspended(threadId)) return resolved;
    // Directory changes may have suspended an unsubmitted draft under the same lifecycle lock.
    // Rebuild only after that lock is released; a failed rebuild retains the draft for retry.
    const restoreError = await this.#restoreSuspendedPrewarmIfNeeded(
      threadId,
      options?.runtimeWorkspaceRoots,
    );
    return restoreError ?? this.#externalRuntime.resolve(threadId, options);
  }

  async #restoreSuspendedPrewarmIfNeeded(
    threadId: string,
    requestedRoots?: readonly string[],
  ): Promise<Extract<ExternalThreadResolution, { kind: "error" }> | undefined> {
    if (!this.#externalPrewarms.isSuspended(threadId)) return undefined;
    const restored = await this.#externalPrewarms.restore(threadId, (draft) =>
      this.#restoreSuspendedPrewarm(draft, requestedRoots),
    );
    return restored && !restored.ok ? { kind: "error", error: restored.error } : undefined;
  }

  /**
   * Rebuild an idle-reclaimed draft under the Thread ID the client still holds, with the Model,
   * Thinking and Permission Mode it had selected, so the first submission does not fail.
   */
  async #restoreSuspendedPrewarm(
    draft: SuspendedPrewarmDraft,
    requestedRoots?: readonly string[],
  ): Promise<PrewarmRestoreResult> {
    await this.#waitForPlugins();
    const adapter = this.#externalAdapters.get(draft.harnessId);
    if (!adapter) {
      return {
        ok: false,
        error: { code: -32070, message: `External Harness '${draft.harnessId}' is unavailable` },
      };
    }
    let record: StoredThreadRecordV1;
    try {
      record = await this.#repository.createProvisional(
        createExternalThreadRecordInput(prewarmRestoreRecordFields(draft.record, requestedRoots)),
      );
    } catch (error) {
      this.#diagnose(error);
      return {
        ok: false,
        error: { code: -32081, message: "External Thread could not be persisted" },
      };
    }
    const runtimeRoots = await resolveExternalRuntimeRoots(adapter, record, requestedRoots, (id) =>
      this.#readProjectRootPaths(id),
    );
    const opened = await adapter.open({
      kind: "create",
      cwd: record.cwd,
      ...additionalDirectoriesParam(adapter, record.cwd, runtimeRoots),
      prewarm: true,
      environment: threadDelegationEnvironment(
        this.#options.environment ?? process.env,
        record.hostThreadId,
      ),
      ...prewarmOpenSelectionFields(draft),
    });
    if (!opened.ok) {
      await this.#repository.removeProvisional(record.hostThreadId).catch(() => undefined);
      return { ok: false, error: mapExternalThreadHarnessError(opened.error, "create") };
    }
    const session = opened.value;
    try {
      const thread = await this.#externalRuntime.idleRelease.runOperation(
        record.hostThreadId,
        async () => {
          const current = await this.#repository.find(record.hostThreadId);
          if (!current) throw new Error("Missing provisional External Thread");
          return this.#registerExternalThread({
            openDirectories: additionalDirectoriesParam(adapter, record.cwd, runtimeRoots)
              .additionalDirectories,
            record: current,
            session,
            unsubmittedPrewarm: true,
            sessionId: current.hostThreadId,
            thread: externalThreadValue({
              record: current,
              turns: [],
              sessionId: current.hostThreadId,
            }),
            turns: [],
            ...prewarmRequestedSelectionFields(draft),
          });
        },
      );
      return { ok: true, thread };
    } catch (error) {
      this.#diagnose(error);
      this.#externalRuntime.remove(record.hostThreadId);
      await session.close().catch(() => undefined);
      await this.#repository.removeProvisional(record.hostThreadId).catch(() => undefined);
      return {
        ok: false,
        error: { code: -32081, message: "External Thread could not be persisted" },
      };
    }
  }

  async #readColdExternalThread(threadId: string): Promise<ExternalThreadColdRead> {
    const suspended = this.#externalPrewarms.getSuspended(threadId);
    if (suspended && !this.#externalRuntime.get(threadId)) {
      return this.#readSuspendedPrewarm(suspended);
    }
    const location = await this.#locateExternalThread(threadId);
    if (location.kind !== "external") return location;
    const lateSuspended = this.#externalPrewarms.getSuspended(threadId);
    if (lateSuspended && !this.#externalRuntime.get(threadId)) {
      return this.#readSuspendedPrewarm(lateSuspended);
    }
    await this.#waitForPlugins();
    return this.#externalRuntime.readCold(threadId);
  }

  #readSuspendedPrewarm(suspended: SuspendedPrewarmDraft): ExternalThreadColdRead {
    this.#client.noteExternalThread(suspended.threadId);
    return {
      kind: "cold",
      record: suspended.record,
      sessionId: suspended.threadId,
      thread: externalThreadValue({
        record: suspended.record,
        turns: [],
        sessionId: suspended.threadId,
      }),
      turns: [],
      historicalPlans: new Map(),
      persistentPlan: false,
      configuration: {
        ...(suspended.requestedModel ? { effectiveModel: suspended.requestedModel } : {}),
        ...(suspended.requestedThinkingOptionId
          ? { effectiveThinkingOptionId: suspended.requestedThinkingOptionId }
          : {}),
        ...(suspended.requestedPermissionModeId
          ? { effectivePermissionModeId: suspended.requestedPermissionModeId }
          : {}),
      },
    };
  }

  async #writeResolutionError(
    request: JsonRpcRequest,
    resolution: ExternalThreadLocation | ExternalThreadResolution | ExternalThreadColdRead,
  ): Promise<boolean> {
    if (resolution.kind !== "error") return false;
    await this.#writer.json(rpcError(request, resolution.error.code, resolution.error.message));
    return true;
  }

  /** Refresh history before Desktop acts on native Turn boundaries. */
  #refreshExternalThread(
    thread: ExternalThread,
    options?: { preserveUpdatedAt?: boolean },
  ): Promise<ExternalThreadRpcError | null> {
    return this.#externalRuntime.refresh(thread, options);
  }

  #markExternalHistoryRead(thread: ExternalThread, turns: JsonObject[]): void {
    this.#externalRuntime.markSteeredHistoryRead(thread.id, turns);
  }

  async #forkExternalThreadFromRenderer(request: JsonRpcRequest): Promise<void> {
    const parsed = externalThreadForkParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "External Fork request is invalid"));
      return;
    }
    const resolution = await this.#resolveExternalThread(parsed.data.threadId);
    if (await this.#writeResolutionError(request, resolution)) return;
    if (resolution.kind !== "external") {
      await this.#writer.json(rpcError(request, -32078, "Thread is not externally owned"));
      return;
    }
    const result = await executeExternalThreadFork({
      source: resolution.thread,
      fork: {
        threadId: parsed.data.threadId,
        lastTurnId: parsed.data.lastTurnId,
        excludeTurns: true,
      },
      adapters: this.#externalAdapters,
      repository: this.#repository,
      runtime: this.#externalRuntime,
      environment: this.#options.environment ?? process.env,
    });
    if (!result.ok) {
      await this.#writer.json(rpcError(request, result.error.code, result.error.message));
      return;
    }
    await this.#writer.json(
      rpcEnvelope(request, {
        result: externalThreadForkResultSchema.parse({ threadId: result.derived.id }),
      }),
    );
    await this.#notifyExternalThreadStarted(result.thread);
    if (
      typeof result.thread.attachedToThreadId === "string" &&
      result.derived.record.ephemeral !== true
    ) {
      this.#client.noteExternalThread(result.derived.id);
      this.#client.clientEvents.relatedThreadsChanged(
        result.thread.attachedToThreadId,
        "sidechat",
        result.derived.id,
      );
    }
  }

  #harnessDisplayLabel(harnessId: HarnessId): string {
    if (harnessId === "codex") return "Codex";
    return (
      this.#pluginDescriptors.find((descriptor) => descriptor.id === harnessId)?.name ?? harnessId
    );
  }

  async #handoffThread(request: JsonRpcRequest): Promise<void> {
    const parsed = threadHandoffParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Thread handoff request is invalid"));
      return;
    }
    const execution = await this.#executeHandoff(parsed.data);
    if (!execution.ok) {
      await this.#writer.json(rpcError(request, execution.error.code, execution.error.message));
      return;
    }
    await this.#writer.json(
      rpcEnvelope(request, { result: jsonValueSchema.parse(execution.result) }),
    );
    this.clientEvents.changed(execution.result.threadId, "codexhost/thread/tree/changed");
    if (execution.externalStartedThread) {
      await this.#notifyExternalThreadStarted(execution.externalStartedThread);
    } else if (execution.officialStartedThread) {
      if (execution.officialStartedResult) {
        this.#client.observeNativeThreadStarted(execution.officialStartedResult);
      }
      this.clientEvents.changed(execution.result.threadId, "thread/start");
      if (this.#options.externalOnly) {
        await this.#writer.json({
          method: "thread/started",
          emittedAtMs: Date.now(),
          params: { thread: { ...execution.officialStartedThread, turns: [] } },
        });
      }
    }
  }

  async #executeHandoff(params: ThreadHandoffParams): ReturnType<typeof executeThreadHandoff> {
    // A Group seat keeps its own Role identity, so a Role handoff never moves a seat.
    const targetsRole = params.targetRoleSlug !== undefined;
    if (
      targetsRole &&
      (params.rebindGroupMembers === true || params.expectedGroupMember !== undefined)
    ) {
      return {
        ok: false,
        error: { code: -32602, message: "A Role handoff cannot update a Group Chat seat" },
      };
    }
    await this.#waitForPlugins();
    const shouldRebindGroups =
      !targetsRole &&
      params.rebindGroupMembers !== false &&
      !this.#options.sharedThreads?.options.delegateCreates;
    // Older clients (<= v0.35.1) parse `codexhost/thread/handoff` results with `.strict()`,
    // accepting only `{ threadId, handoff }`. Still rebind group seats by default and emit
    // `GROUPS_CHANGED_EVENT`, but only include the new result fields when the caller opted in
    // via the new request parameters.
    const clientSupportsGroupRebindResult =
      params.rebindGroupMembers !== undefined || params.expectedGroupMember !== undefined;
    let releaseGroupHandoffGuard: () => void = () => {};
    if (
      !this.#options.sharedThreads?.options.delegateCreates &&
      (shouldRebindGroups || params.expectedGroupMember !== undefined)
    ) {
      try {
        releaseGroupHandoffGuard = await this.#groups.beginGroupHandoffGuard({
          sourceThreadId: params.sourceThreadId,
          expectedGroupMember: params.expectedGroupMember,
          rebindGroupMembers: shouldRebindGroups,
        });
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        const message = rawMessage.trim() || "Group member handoff precondition failed";
        return { ok: false, error: { code: -32000, message } };
      }
    }
    let watches: Awaited<ReturnType<DelegationControlRegistry["beginWatchRebind"]>> | undefined;
    try {
      const registry = this.#options.watchRebindRegistry;
      if (params.rebindWatches && !registry) {
        return {
          ok: false,
          error: { code: -32000, message: "Watch rebind registry is unavailable" },
        };
      }
      const execution = await executeThreadHandoff({
        ...(params.rebindWatches && registry
          ? {
              beginWatchRebind: async () => {
                watches = await registry.beginWatchRebind(params.sourceThreadId);
                return watches.items;
              },
            }
          : {}),
        ...(shouldRebindGroups
          ? {
              resolveHandoffTargetContext: (source) =>
                this.#groups.resolveHandoffTargetContext({
                  sourceThreadId: source.sourceThreadId,
                  sourceCwd: source.sourceCwd,
                  expectedGroupMember: params.expectedGroupMember,
                }),
            }
          : {}),
        params,
        adapters: this.#externalAdapters,
        repository: this.#repository,
        runtime: this.#externalRuntime,
        environment: this.#options.environment ?? process.env,
        getRole: (slug) => this.#roles.get(slug),
        harnessLabel: (harnessId) => this.#harnessDisplayLabel(harnessId),
        locateExternalThread: (threadId) => this.#locateExternalThread(threadId),
        resolveExternalThread: (threadId) => this.#resolveExternalThread(threadId),
        refreshExternalThread: (thread) => this.#refreshExternalThread(thread),
        externalHistoryTurns: (thread) => this.#externalHistoryTurns(thread),
        registerExternalThread: (input) => this.#registerExternalThread(input),
        requestOfficial: (method, params) => this.#requestOfficial(method, params),
        diagnose: (error) => this.#diagnose(error),
      });
      if (!execution.ok) return execution;
      // Align with active watch carry-over: only regular latest-turn handoffs take over the
      // source Thread's direct delegated children; historical cut-points and Role handoffs do not.
      const isLatestTurnHandoff =
        execution.result.handoff.boundaryTurnNumber === execution.result.handoff.totalTurns;
      if (!targetsRole && isLatestTurnHandoff) {
        await reparentDelegationsAfterHandoff({
          repository: this.#repository,
          sourceThreadId: params.sourceThreadId,
          targetThreadId: execution.result.threadId,
          targetHarnessId: execution.result.handoff.targetHarnessId,
          diagnose: (error) => this.#diagnose(error),
        });
      }
      let result = execution.result;
      if (shouldRebindGroups) {
        try {
          const rebindOutcome = await this.#groups.rebindThreadsForHandoff({
            sourceThreadId: params.sourceThreadId,
            targetThread: {
              threadId: execution.result.threadId,
              harnessId: execution.result.handoff.targetHarnessId,
              cwd: execution.targetCwd,
              sourceCwd: execution.sourceCwd,
            },
            expectedGroupMember: params.expectedGroupMember,
          });
          if (
            clientSupportsGroupRebindResult &&
            (rebindOutcome.reboundGroups.length > 0 || rebindOutcome.failures.length > 0)
          ) {
            result = {
              ...execution.result,
              ...(rebindOutcome.reboundGroups.length > 0
                ? { reboundGroups: rebindOutcome.reboundGroups }
                : {}),
              ...(rebindOutcome.failures.length > 0
                ? { groupRebindFailures: rebindOutcome.failures }
                : {}),
            };
          } else if (!clientSupportsGroupRebindResult && rebindOutcome.failures.length > 0) {
            for (const failure of rebindOutcome.failures) {
              this.#diagnose(
                new Error(
                  `Group member rebind failed after handoff${failure.roomId ? ` (${failure.roomId})` : ""}: ${failure.message}`,
                ),
              );
            }
          }
        } catch (error) {
          this.#diagnose(error);
          if (clientSupportsGroupRebindResult) {
            const rawMessage = error instanceof Error ? error.message : String(error);
            result = {
              ...execution.result,
              groupRebindFailures: [
                {
                  ...(params.expectedGroupMember
                    ? {
                        roomId: params.expectedGroupMember.roomId,
                        memberId: params.expectedGroupMember.memberId,
                      }
                    : {}),
                  message:
                    rawMessage.trim() || "Failed to update group member binding after handoff.",
                },
              ],
            };
          }
        }
      }
      if (watches) {
        try {
          result = { ...result, ...(await watches.apply(result.threadId)) };
        } catch (error) {
          this.#diagnose(error);
          result = {
            ...result,
            watchRebindFailures: [{ message: errorMessage(error).trim() || "Watch rebind failed" }],
          };
        }
      }
      return { ...execution, result };
    } finally {
      for (const release of [watches?.release, releaseGroupHandoffGuard]) {
        try {
          await release?.();
        } catch (error) {
          this.#diagnose(error);
        }
      }
    }
  }

  async #forkExternalThread(
    request: JsonRpcRequest,
    source: ExternalThread,
    fork: DecodedThreadForkRequest,
  ): Promise<void> {
    const result = await executeExternalThreadFork({
      source,
      fork,
      adapters: this.#externalAdapters,
      repository: this.#repository,
      runtime: this.#externalRuntime,
      environment: this.#options.environment ?? process.env,
    });
    if (!result.ok) {
      await this.#writer.json(rpcError(request, result.error.code, result.error.message));
      return;
    }
    const params: JsonObject = {
      ...(fork.sandbox ? { sandbox: fork.sandbox } : {}),
    };
    await this.#writer.json(
      rpcEnvelope(request, {
        result: threadForkResult(result.responseThread, {
          model: result.derived.transportModelId,
          cwd: result.derived.cwd,
          ...(fork.runtimeWorkspaceRoots
            ? { runtimeWorkspaceRoots: fork.runtimeWorkspaceRoots }
            : {}),
          ...(fork.approvalPolicy ? { approvalPolicy: fork.approvalPolicy } : {}),
          sandbox: sandboxResult(params),
          ...(fork.serviceTier ? { serviceTier: fork.serviceTier } : {}),
        }),
      }),
    );
    await this.#notifyExternalThreadStarted(result.thread);
    if (
      typeof result.thread.attachedToThreadId === "string" &&
      result.derived.record.ephemeral !== true
    ) {
      this.#client.noteExternalThread(result.derived.id);
      this.#client.clientEvents.relatedThreadsChanged(
        result.thread.attachedToThreadId,
        "sidechat",
        result.derived.id,
      );
    }
  }

  async #notifyExternalThreadStarted(thread: JsonObject): Promise<void> {
    // As in native Codex, an attached Side Chat is never announced as a started Thread, including
    // when its Native identity arrives later. Desktop knows it from the fork response; the
    // announcement would list it as an ordinary conversation.
    if (typeof thread.attachedToThreadId === "string") return;
    const { id } = thread;
    if (typeof id !== "string" || this.#announcedExternalThreadIds.has(id)) return;
    this.#announcedExternalThreadIds.add(id);
    try {
      await this.#writer.json({
        method: "thread/started",
        emittedAtMs: Date.now(),
        params: { thread: { ...thread, turns: [] } },
      });
    } catch (error) {
      this.#announcedExternalThreadIds.delete(id);
      throw error;
    }
  }

  async #revertExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    revert: DecodedThreadRevertRequest,
  ): Promise<void> {
    if (thread.record.historyMode !== "paginated") {
      await this.#writer.json(
        rpcError(request, -32602, "External thread/revert requires paginated history"),
      );
      return;
    }
    const result = await executeExternalThreadRollback({
      derived: thread,
      rollback: { threadId: revert.threadId, numTurns: 1 },
      expectedLastTurnId: revert.beforeTurnId,
      adapters: this.#externalAdapters,
      repository: this.#repository,
      runtime: this.#externalRuntime,
      environment: this.#options.environment ?? process.env,
    });
    if (!result.ok) {
      await this.#writer.json(rpcError(request, result.error.code, result.error.message));
      return;
    }
    await this.#writer.json(rpcEnvelope(request, { result: threadRevertResult(result.thread) }));
    await this.#writer.json({ method: "thread/reverted", params: { threadId: thread.id } });
  }

  async #rewindExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    rewind: DecodedThreadRevertRequest,
  ): Promise<void> {
    if (thread.record.historyMode !== "paginated") {
      await this.#writer.json(
        rpcError(request, -32602, "External codexhost/thread/rewind requires paginated history"),
      );
      return;
    }
    const result = await executeExternalThreadRollback({
      derived: thread,
      rollback: { threadId: rewind.threadId, numTurns: 1 },
      rewindBeforeTurnId: rewind.beforeTurnId,
      hasQueuedItems: (threadId) => this.#externalQueue.has(threadId),
      adapters: this.#externalAdapters,
      repository: this.#repository,
      runtime: this.#externalRuntime,
      environment: this.#options.environment ?? process.env,
    });
    if (!result.ok) {
      await this.#writer.json(rpcError(request, result.error.code, result.error.message));
      return;
    }
    await this.#writer.json(rpcEnvelope(request, { result: threadRevertResult(result.thread) }));
    await this.#writer.json({ method: "thread/reverted", params: { threadId: thread.id } });
  }

  async #rollbackExternalThread(
    request: JsonRpcRequest,
    derived: ExternalThread,
    rollback: DecodedThreadRollbackRequest,
  ): Promise<void> {
    const result = await executeExternalThreadRollback({
      derived,
      rollback,
      adapters: this.#externalAdapters,
      repository: this.#repository,
      runtime: this.#externalRuntime,
      environment: this.#options.environment ?? process.env,
    });
    if (!result.ok) {
      await this.#writer.json(rpcError(request, result.error.code, result.error.message));
      return;
    }
    await this.#writer.json(
      rpcEnvelope(request, {
        result: threadRollbackResult(await this.#withExternalSection(result.thread)),
      }),
    );
  }

  async #setExternalThreadName(
    request: JsonRpcRequest,
    location: Extract<ExternalThreadLocation, { kind: "external" }>,
    name: JsonValue | undefined,
  ): Promise<void> {
    if (typeof name !== "string" || name.length === 0) {
      await this.#writer.json(
        rpcError(request, -32602, "External Thread name must be a non-empty string"),
      );
      return;
    }
    const automatic = requestObject(request)[THREAD_NAME_AUTO_SOURCE_PARAM];
    if (automatic !== undefined && automatic !== "generated" && automatic !== "fallback") {
      await this.#writer.json(rpcError(request, -32602, "Invalid automatic Thread title source"));
      return;
    }
    const ifUnnamed = automatic !== undefined;
    const source =
      automatic === "fallback"
        ? "prompt-fallback"
        : automatic === "generated"
          ? "generated"
          : "user";
    if (ifUnnamed && !canOverwriteTitleSource(location.record, source)) {
      await this.#writer.json(rpcEnvelope(request, { result: {} }));
      return;
    }
    let record: StoredThreadRecordV1;
    try {
      record = await this.#repository.setTitle(location.record.hostThreadId, name, {
        ifUnnamed,
        source,
      });
    } catch {
      await this.#writer.json(
        rpcError(request, -32081, "External Thread title could not be persisted"),
      );
      return;
    }
    if (ifUnnamed && record.title !== name) {
      await this.#writer.json(rpcEnvelope(request, { result: {} }));
      return;
    }
    if (location.thread) {
      location.thread.record = record;
      location.thread.thread.name = name;
      if (!ifUnnamed) location.thread.thread.updatedAt = unixSeconds();
    }
    await this.#writer.json(rpcEnvelope(request, { result: {} }));
    await this.#writer.json({
      method: "thread/name/updated",
      params: { threadId: location.record.hostThreadId, threadName: name },
    });
  }

  async #deleteExternalThread(
    request: JsonRpcRequest,
    location: Extract<ExternalThreadLocation, { kind: "external" }>,
    mode: "check" | "delete",
  ): Promise<void> {
    const { hostThreadId: threadId } = location.record;
    const checkOnly = mode === "check";
    // Any listed Side Chat (ready or deferred with injected context) must be deleted first.
    const attached = (await this.#repository.listSummaries()).find(
      (record) =>
        record.attachedToThreadId === threadId &&
        (record.state === "ready" || isDeferredPendingRecord(record)),
    );
    if (attached) {
      const message = `Cannot delete a Thread while attached Thread ${attached.hostThreadId} exists`;
      await this.#writer.json(rpcError(request, -32602, message));
      return;
    }
    try {
      const ready = () =>
        !location.record.attachedToThreadId ||
        (!this.#externalQueue.has(threadId) &&
          !this.#externalSteering.hasPending(threadId) &&
          !this.#pendingExternalCommandRequests.has(threadId));
      // Run both guards under the lifecycle lock, including the final check before release.
      if (!(await this.#externalRuntime.deleteThread(threadId, ready, checkOnly))) {
        const message = "Stop the Side Chat and clear queued messages before deleting it";
        await this.#writer.json(rpcError(request, -32072, message));
        return;
      }
    } catch (error) {
      if (!checkOnly && !(error instanceof ExternalSessionReleaseError) && location.thread)
        await this.#resolveThreadInteractions(location.thread);
      await this.#writer.json(
        error instanceof ExternalSessionReleaseError
          ? rpcError(request, -32075, error.message)
          : rpcError(request, -32081, "External Thread could not be removed"),
      );
      return;
    }
    if (checkOnly) {
      await this.#writer.json(rpcEnvelope(request, { result: { ready: true } }));
      return;
    }
    this.#externalPrewarms.forget(threadId);
    this.#announcedExternalThreadIds.delete(threadId);
    if (location.thread) await this.#resolveThreadInteractions(location.thread);
    this.#routeObservationTracker.forgetThread(threadId);
    this.#externalQueue.clear(threadId);
    this.#queuedTurnStarts.delete(threadId);
    await this.#writer.json(
      rpcEnvelope(request, { result: request.method === "thread/delete" ? {} : { deleted: true } }),
    );
    await this.#writer.json({
      method: "thread/deleted",
      params: { threadId },
    });
    await this.#forgetDeletedThread(threadId).catch((error: unknown) => this.#diagnose(error));
  }

  async #readExternalThreadMetadata(
    request: JsonRpcRequest,
    location: Extract<ExternalThreadLocation, { kind: "external" }>,
  ): Promise<void> {
    try {
      const thread = {
        ...(location.thread
          ? { ...location.thread.thread, ...activePreviewFields(location.thread), turns: [] }
          : externalThreadValue({
              record: location.record,
              turns: [],
              sessionId: await this.#repository.sessionTreeId(location.record),
              fallbackPreview: this.#externalRuntime.detachedPreview(location.record.hostThreadId),
            })),
        ...(await this.#externalSectionFields(location.record.hostThreadId)),
      };
      await this.#writer.json(rpcEnvelope(request, { result: { thread } }));
      if (location.thread) await this.#replayExternalUsage(location.thread);
    } catch {
      await this.#writer.json(
        rpcError(request, -32081, "External Thread metadata could not be read"),
      );
    }
  }

  async #readExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    includeTurns: boolean,
    historyFresh: boolean,
  ): Promise<void> {
    if (includeTurns && thread.record.historyMode === "paginated") {
      await this.#writer.json(
        rpcError(request, -32602, "Paginated External Threads require thread/turns/list"),
      );
      return;
    }
    if (includeTurns && !thread.running && !thread.admittingTurnId && !historyFresh) {
      const refreshed = await this.#refreshExternalThread(thread, { preserveUpdatedAt: true });
      if (refreshed) {
        await this.#writer.json(rpcError(request, refreshed.code, refreshed.message));
        return;
      }
    }
    const readTurns = includeTurns ? [...this.#externalHistoryTurns(thread)] : [];
    await this.#writer.json(
      rpcEnvelope(request, {
        result: {
          thread: {
            ...thread.thread,
            ...activePreviewFields(thread),
            ...(await this.#externalSectionFields(thread.record.hostThreadId)),
            turns: readTurns,
          },
        },
      }),
    );
    if (includeTurns) {
      this.#markExternalHistoryRead(thread, readTurns);
      await this.#replayExternalPlan(thread);
    }
    await this.#replayExternalUsage(thread);
  }

  async #readColdExternalThreadReply(
    request: JsonRpcRequest,
    cold: Extract<ExternalThreadColdRead, { kind: "cold" }>,
  ): Promise<void> {
    if (cold.record.historyMode === "paginated") {
      await this.#writer.json(
        rpcError(request, -32602, "Paginated External Threads require thread/turns/list"),
      );
      return;
    }
    const readTurns = ownTurns(cold.record, cold.turns);
    await this.#writer.json(
      rpcEnvelope(request, {
        result: {
          thread: {
            ...cold.thread,
            ...(await this.#externalSectionFields(cold.record.hostThreadId)),
            turns: readTurns,
          },
        },
      }),
    );
    this.#externalRuntime.markSteeredHistoryRead(cold.record.hostThreadId, readTurns, {
      allowCold: true,
    });
    if (cold.persistentPlan) {
      const update = historicalPlanUpdate(
        cold.record.hostThreadId,
        readTurns,
        cold.historicalPlans,
      );
      if (update) await this.#writer.json(update);
    }
  }

  async #listColdExternalHistory(
    request: JsonRpcRequest,
    cold: Extract<ExternalThreadColdRead, { kind: "cold" }>,
    params: JsonObject,
  ): Promise<void> {
    try {
      const turns = ownTurns(cold.record, cold.turns);
      const result =
        request.method === "thread/turns/list"
          ? listExternalTurns(turns, params)
          : listExternalItems(turns, params);
      await this.#writer.json(rpcEnvelope(request, { result }));
      if (request.method === "thread/turns/list") {
        this.#externalRuntime.markSteeredHistoryRead(cold.record.hostThreadId, result.data, {
          allowCold: true,
        });
      }
    } catch (error) {
      await this.#writer.json(
        rpcError(
          request,
          error instanceof ExternalHistoryRequestError ? -32602 : -32076,
          error instanceof ExternalHistoryRequestError
            ? error.message
            : "External Thread history projection failed",
        ),
      );
    }
  }

  async #listExternalHistory(
    request: JsonRpcRequest,
    thread: ExternalThread,
    params: JsonObject,
    historyFresh: boolean,
  ): Promise<void> {
    const headPage = params.cursor === null || params.cursor === undefined;
    const requiresRefresh =
      (request.method === "thread/turns/list" && headPage) ||
      (request.method === "thread/items/list" &&
        !thread.historyHydrated &&
        (headPage || (isRecord(params.cursor) && params.cursor.type === "item")));
    if (!thread.running && !thread.admittingTurnId && !historyFresh && requiresRefresh) {
      const refreshed = await this.#refreshExternalThread(thread, { preserveUpdatedAt: true });
      if (refreshed) {
        await this.#writer.json(rpcError(request, refreshed.code, refreshed.message));
        return;
      }
    }
    try {
      const turns = this.#externalHistoryTurns(thread);
      const result =
        request.method === "thread/turns/list"
          ? listExternalTurns(turns, params)
          : listExternalItems(turns, params);
      await this.#writer.json(rpcEnvelope(request, { result }));
      if (request.method === "thread/turns/list") {
        this.#markExternalHistoryRead(thread, result.data);
      }
    } catch (error) {
      await this.#writer.json(
        rpcError(
          request,
          error instanceof ExternalHistoryRequestError ? -32602 : -32076,
          error instanceof ExternalHistoryRequestError
            ? error.message
            : "External Thread history projection failed",
        ),
      );
    }
  }

  async #searchColdExternalThreadOccurrences(
    request: JsonRpcRequest,
    cold: Extract<ExternalThreadColdRead, { kind: "cold" }>,
  ): Promise<void> {
    await this.#writeExternalThreadSearchResult(
      request,
      cold.record.hostThreadId,
      ownTurns(cold.record, cold.turns),
    );
  }

  async #searchExternalThreadOccurrences(
    request: JsonRpcRequest,
    thread: ExternalThread,
    historyFresh: boolean,
  ): Promise<void> {
    if (!thread.hasLoadedHistory && (thread.running || thread.admittingTurnId)) {
      await this.#writer.json(
        rpcError(request, -32076, "External Thread history is not loaded; retry search"),
      );
      return;
    }
    const params = requestObject(request);
    const hasCursor = typeof params.cursor === "string" && params.cursor.length > 0;
    if (
      !thread.running &&
      !thread.admittingTurnId &&
      !historyFresh &&
      !(hasCursor && thread.hasLoadedHistory)
    ) {
      const refreshed = await this.#refreshExternalThread(thread, { preserveUpdatedAt: true });
      if (refreshed) {
        await this.#writer.json(rpcError(request, refreshed.code, refreshed.message));
        return;
      }
    }
    await this.#writeExternalThreadSearchResult(
      request,
      thread.id,
      this.#externalHistoryTurns(thread, true),
    );
  }

  async #writeExternalThreadSearchResult(
    request: JsonRpcRequest,
    threadId: string,
    turns: readonly JsonObject[],
  ): Promise<void> {
    try {
      const result = searchExternalThreadOccurrences(threadId, turns, requestObject(request));
      await this.#writer.json(rpcEnvelope(request, { result }));
    } catch (error: unknown) {
      await this.#writer.json(
        rpcError(
          request,
          error instanceof ExternalThreadSearchRequestError ? -32602 : -32076,
          error instanceof ExternalThreadSearchRequestError
            ? error.message
            : "External Thread search failed",
        ),
      );
    }
  }

  async #resumeExternalThread(
    request: JsonRpcRequest,
    thread: ExternalThread,
    params: JsonObject,
    historyFresh: boolean,
  ): Promise<void> {
    if (!thread.running && !thread.admittingTurnId && !historyFresh) {
      const refreshed = await this.#refreshExternalThread(thread);
      if (refreshed) {
        await this.#writer.json(rpcError(request, refreshed.code, refreshed.message));
        return;
      }
    }
    const turns = [...this.#externalHistoryTurns(thread)];
    const responseThread = {
      ...(await this.#withExternalSection(thread.thread)),
      ...activePreviewFields(thread),
      turns: params.excludeTurns === true ? [] : turns,
    };
    const result = threadForkResult(responseThread, {
      model: thread.transportModelId,
      cwd: thread.cwd,
      runtimeWorkspaceRoots: Array.isArray(params.runtimeWorkspaceRoots)
        ? params.runtimeWorkspaceRoots.filter((value): value is string => typeof value === "string")
        : [],
      approvalPolicy: typeof params.approvalPolicy === "string" ? params.approvalPolicy : "never",
      sandbox: sandboxResult(params),
      ...(typeof params.serviceTier === "string" ? { serviceTier: params.serviceTier } : {}),
    });
    try {
      if (
        params.initialTurnsPage !== undefined &&
        params.initialTurnsPage !== null &&
        !isRecord(params.initialTurnsPage)
      ) {
        throw new ExternalHistoryRequestError("initialTurnsPage must be an object");
      }
      const initialPageParams = isRecord(params.initialTurnsPage)
        ? (params.initialTurnsPage as JsonObject)
        : null;
      const initialTurnsPage = initialPageParams
        ? listExternalTurns(turns, initialPageParams)
        : null;
      const paginated = thread.record.historyMode === "paginated";
      const turnsBackwardsCursor = paginated
        ? listExternalTurns(turns, { limit: 1, itemsView: "notLoaded" }).backwardsCursor
        : null;
      const itemsBackwardsCursor = paginated
        ? listExternalItems(turns, { limit: 1, sortDirection: "desc" }).backwardsCursor
        : null;
      await this.#writer.json(
        rpcEnvelope(request, {
          result: {
            ...result,
            initialTurnsPage,
            turnsBackwardsCursor,
            itemsBackwardsCursor,
          },
        }),
      );
      if (params.excludeTurns !== true) this.#markExternalHistoryRead(thread, turns);
      else if (initialTurnsPage) this.#markExternalHistoryRead(thread, initialTurnsPage.data);
    } catch (error) {
      await this.#writer.json(
        rpcError(
          request,
          error instanceof ExternalHistoryRequestError ? -32602 : -32076,
          error instanceof ExternalHistoryRequestError
            ? error.message
            : "External Thread history projection failed",
        ),
      );
      return;
    }
    await this.#replayExternalPlan(thread);
  }

  #externalHistoryTurns(thread: ExternalThread, forClient = false): JsonObject[] {
    const publishedSummaries = this.#publishedSummariesFor(thread);
    const turns = ownTurns(thread.record, thread.turns).map((turn) => {
      const projector = thread.projectedTurns.get((turn as { id: HostTurnId }).id)?.projector;
      const projected = projector
        ? this.#withBackgroundItems(turn, projector, undefined, publishedSummaries)
        : turn;
      return this.#keepPublishedReasoningSummariesIn(projected, publishedSummaries);
    });
    if (!thread.activeTurnId || (forClient && thread.ephemeralTurnIds.has(thread.activeTurnId)))
      return turns;
    const active = thread.projectedTurns.get(thread.activeTurnId);
    return active
      ? [...turns, forClient ? active.projector.snapshotTurn() : active.projector.pendingTurn()]
      : turns;
  }

  /** Overlay open Items for reads, or fold settled output into the cached Turn. */
  #withBackgroundItems(
    turn: JsonObject,
    projector: CodexTurnProjector,
    settledWireItemId?: HostItemId,
    publishedSummaries?: PublishedSummaryStore,
  ): JsonObject {
    const foreground = projector.foregroundWireItems();
    const background = projector.backgroundWireItems();
    const remaining = new Map(
      settledWireItemId === undefined ? projector.openDetachedWireItems() : [],
    );
    if (settledWireItemId === undefined) {
      for (const id of background.keys()) remaining.delete(id);
    } else {
      const settled = foreground.get(settledWireItemId);
      if (settled) remaining.set(settledWireItemId, settled);
    }
    const projectionText = (id: HostItemId, item: JsonObject): string | null =>
      item.type === "reasoning" ? projector.reasoningText(id) : backgroundItemText(item);
    // Reads can overlay open text, but only cache it once all detached Items settle.
    const liveItems =
      settledWireItemId !== undefined && projector.hasOpenDetachedItems
        ? []
        : [...background]
            .map(([id, item]) => ({ id, item, text: projectionText(id, item) }))
            .filter(({ text }) => text !== "");
    if (remaining.size === 0 && liveItems.length === 0) return turn;

    const items = (turn as { items: JsonObject[] }).items.map((item) => {
      const id = (item as { id: HostItemId }).id;
      const live = remaining.get(id);
      if (!live) return item;
      remaining.delete(id);
      return live;
    });
    const historicalCount = items.length;
    const consumedEnd = new Map<string, number>();
    const foregroundText = new Map<string, string>();
    for (const [id, item] of foreground) {
      const text = projectionText(id, item);
      if (typeof item.type === "string" && text !== null) {
        foregroundText.set(item.type, (foregroundText.get(item.type) ?? "") + text);
      }
    }
    for (const [index, { id, item: live, text: liveText }] of liveItems.entries()) {
      if (liveText === null || typeof live.type !== "string") {
        items.push(live);
        continue;
      }
      const aligned = alignBackgroundTextRun(
        items,
        historicalCount,
        live.type,
        liveText,
        consumedEnd.get(live.type) ?? 0,
        foregroundText.get(live.type) ?? "",
        {
          allowPartialTail: index === liveItems.length - 1 && items.length === historicalCount,
          complete: !projector.hasOpenDetachedItem(id),
          ...(publishedSummaries ? { publishedSummaries } : {}),
        },
      );
      if (aligned === null) {
        // A retained projector may revisit an Item already folded into the cache.
        if (!items.some((item) => item.id === live.id)) items.push(live);
        continue;
      }
      consumedEnd.set(live.type, aligned);
    }
    const merged = publishedSummaries
      ? this.#keepPublishedReasoningSummaries([...items, ...remaining.values()], publishedSummaries)
      : [...items, ...remaining.values()];
    if (turn.status === "completed") {
      const last = merged.at(-1);
      if (
        last &&
        last.type === "agentMessage" &&
        last.phase == null &&
        typeof last.text === "string" &&
        last.text.trim().length > 0 &&
        background.has(last.id as HostItemId)
      ) {
        return {
          ...turn,
          items: merged.map((item, index) =>
            index === merged.length - 1 ? { ...item, phase: "final_answer" } : item,
          ),
        };
      }
    }
    return { ...turn, items: merged };
  }

  #publishedSummariesFor(thread: ExternalThread): PublishedSummaryStore {
    let published = this.#publishedReasoningSummaries.get(thread);
    if (!published) {
      published = new Map<string, readonly string[]>();
      this.#publishedReasoningSummaries.set(thread, published);
    }
    return published;
  }

  #keepPublishedReasoningSummariesIn(
    turn: JsonObject,
    publishedSummaries: PublishedSummaryStore,
  ): JsonObject {
    const items = Array.isArray(turn.items) ? (turn.items as JsonObject[]) : [];
    return { ...turn, items: this.#keepPublishedReasoningSummaries(items, publishedSummaries) };
  }

  /**
   * Keeps every Reasoning summary append-only across reads. A live overlay is
   * not written back to the cached Turn, and a settled Item replaces it with the
   * projection recomputed from its full text, which can be shorter than what a
   * read already showed. Publish the recorded parts in that case and record what
   * this read publishes for the next one.
   */
  #keepPublishedReasoningSummaries(
    items: JsonObject[],
    publishedSummaries: PublishedSummaryStore,
  ): JsonObject[] {
    return items.map((item) => {
      if (item.type !== "reasoning" || typeof item.id !== "string") return item;
      const summary = Array.isArray(item.summary)
        ? item.summary.filter((part): part is string => typeof part === "string")
        : [];
      const published = publishedSummaries.get(item.id);
      const kept =
        published?.length && !summary.join("\n\n").startsWith(published.join("\n\n"))
          ? [...published]
          : summary;
      if (kept.length > 0) publishedSummaries.set(item.id, kept);
      if (kept === summary) return item;
      return { ...item, summary: kept };
    });
  }

  #externalThreadBusy(thread: ExternalThread): boolean {
    return externalTurnAdmissionBusy(thread) || this.#externalSteering.hasPending(thread.id);
  }

  #externalThreadActive(thread: ExternalThread): boolean {
    return thread.running || this.#externalSteering.hasActiveReplacement(thread.id);
  }

  #externalSessionAvailable(thread: ExternalThread): boolean {
    return (
      !this.#closeRequested &&
      !thread.sessionUnavailable &&
      this.#externalRuntime.get(thread.id) === thread
    );
  }

  async #startDelegatedExternalTurn(
    thread: ExternalThread,
    text: string,
    requestedTurnId: string,
    sourceHostId?: string,
    beforeGroupStart?: () => void,
    automaticDelivery = false,
  ): Promise<void> {
    if (!this.#externalAdapters.has(thread.harnessId)) {
      throw new DelegationControlError("HARNESS_NOT_FOUND", "Harness is unavailable");
    }
    if (this.#externalThreadBusy(thread)) {
      throw new DelegationControlError("THREAD_BUSY", "External Thread already has an active Turn");
    }
    this.#options.productTelemetry?.recordHarness(thread.harnessId);
    const turnId = hostTurnIdSchema.parse(requestedTurnId);
    const startedAtMs = Date.now();
    const projection: ProjectedTurn = {
      startedAtMs,
      projector: new CodexTurnProjector({
        threadId: thread.id,
        turnId,
        cwd: thread.cwd,
        startedAtMs,
        initialInput: [{ type: "text", text }],
      }),
    };
    const gate = turnProjectionGate();
    thread.admittingTurnId = turnId;
    thread.projectedTerminalTurnId = null;
    thread.projectedTurns.set(turnId, projection);
    thread.responseGates.set(turnId, gate);
    const restoreExecutionHost = this.#setExecutionHost(thread, sourceHostId);
    try {
      const stored = await this.#repository.find(thread.id);
      await this.#drainPendingAutonomousOutputs(thread);
      const handoffPreview =
        beforeGroupStart &&
        (stored?.releasedInjectedTexts ?? 0) === 0 &&
        (stored?.pendingInjectedText?.length ?? 0) > 0
          ? (await this.#repository.getThreadHandoff(thread.id))?.preview
          : undefined;
      if (!this.#externalSessionAvailable(thread)) {
        throw new Error("External Harness Session is no longer available");
      }
      if (thread.running || thread.activeTurnId) {
        throw new DelegationControlError(
          "THREAD_BUSY",
          "External Thread already has an active Turn",
        );
      }
      const compactedRole = await this.#resolveCompactedRole(thread.id, stored);
      let injected = beforeGroupStart
        ? withRoleOnlyInjectedText(stored, text, { handoffPreview })
        : uiCardsBridge.externalFirstTurnUiCardsText(
            stored,
            await this.#rewriteExternalDelegationMentions(text),
            this.#options.externalOnly === true,
            this.#options.environment,
            false,
            compactedRole.envelope ? [compactedRole.envelope] : undefined,
          );
      if (beforeGroupStart && compactedRole.envelope)
        injected = prependCompactedRoleInjectedText(injected, compactedRole.envelope);
      if (
        (await this.#sharedHarnessDisabled(thread.harnessId)) ||
        !this.#externalAdapters.has(thread.harnessId)
      ) {
        throw new DelegationControlError("HARNESS_NOT_FOUND", "Harness is unavailable");
      }
      beforeGroupStart?.();
      if (!beforeGroupStart && !automaticDelivery) {
        this.#groups.clearStickyReply(thread.id);
      }
      const result = await thread.session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: injected.text }],
      });
      if (!result.ok) {
        if (result.error.code === "sessionBusy") {
          throw new DelegationControlError("THREAD_BUSY", result.error.message);
        }
        throw new Error(result.error.message);
      }
      if (!this.#externalSessionAvailable(thread) || this.#outputLoopStates.get(thread)?.ended) {
        throw new Error("External Harness Session is no longer available");
      }
      if (compactedRole.token > 0) this.#roleCompactions.clear(thread.id, compactedRole.token);
      if (thread.admittingTurnId === turnId) thread.admittingTurnId = null;
      thread.running = true;
      thread.activeTurnId = turnId;
      this.#syncDelegatedThreadActivity(thread);
      gate.resolve();
      await this.#releaseInjectedText(thread, turnId, injected);
    } catch (error) {
      restoreExecutionHost();
      if (thread.admittingTurnId === turnId) thread.admittingTurnId = null;
      thread.projectedTurns.delete(turnId);
      thread.responseGates.delete(turnId);
      gate.resolve();
      this.#signalActiveWorkChanged();
      throw error;
    }
  }

  async #injectExternalThreadItems(
    request: JsonRpcRequest,
    location: Extract<ExternalThreadLocation, { kind: "external" }>,
  ): Promise<void> {
    let record = location.record;
    if (this.#externalPrewarms.isSuspended(record.hostThreadId)) {
      const resolution = await this.#resolveExternalThread(record.hostThreadId);
      if (await this.#writeResolutionError(request, resolution)) return;
      if (resolution.kind !== "external") {
        await this.#writer.json(
          rpcError(request, -32079, "External Native Session is unavailable"),
        );
        return;
      }
      record = resolution.thread.record;
    }
    const error = await holdInjectedItems({
      request,
      record,
      repository: this.#repository,
      runtime: this.#externalRuntime,
    });
    await this.#writer.json(
      error ? rpcError(request, error.code, error.message) : rpcEnvelope(request, { result: {} }),
    );
  }

  async #releaseInjectedText(
    thread: ExternalThread,
    turnId: HostTurnId,
    injected: InjectedTurnText,
  ): Promise<void> {
    try {
      await releaseInjectedText({ thread, turnId, injected, repository: this.#repository });
    } catch (error) {
      // The Turn already has the text. A held copy can repeat it once; it is never lost.
      this.#diagnose(error, "Injected items could not be released");
    }
  }

  async #startExternalTurn(request: JsonRpcRequest, thread: ExternalThread): Promise<void> {
    this.#options.productTelemetry?.recordHarness(thread.harnessId);
    const context = requestObject(request).additionalContext;
    if (isRecord(context) && Object.hasOwn(context, THREAD_STEERING_CONTEXT_PARAM)) {
      await this.#steerExternalTurn(request, thread, true);
      return;
    }
    if (
      (await this.#sharedHarnessDisabled(thread.harnessId)) ||
      !this.#externalAdapters.has(thread.harnessId)
    ) {
      await this.#writer.json(rpcError(request, -32070, "Harness is unavailable"));
      return;
    }
    const params = requestObject(request);
    if (typeof params.model === "string") {
      let route: ReturnType<typeof decodeCreateRoute>;
      try {
        route = decodeCreateRoute({ id: request.id, method: "thread/start", params });
      } catch (error) {
        await this.#writer.json(rpcError(request, -32602, errorMessage(error)));
        return;
      }
      if (route?.harnessId !== "codex" && route?.harnessId !== thread.harnessId) {
        await this.#writer.json(
          rpcError(request, -32602, "Turn Model carrier does not belong to the Thread Harness"),
        );
        return;
      }
    }
    if (isInputlessInterruptedTaskResume(params)) {
      await this.#writer.json(rpcError(request, -32078, EXTERNAL_RESUME_INTERRUPTED_UNSUPPORTED));
      return;
    }
    let text: string;
    try {
      params.input = await materializeExternalImages(
        resolveExternalTurnInput(params),
        this.#options.environment ?? process.env,
      );
      text = requestText(params);
    } catch (error) {
      await this.#writer.json(rpcError(request, -32602, errorMessage(error)));
      return;
    }
    const clientRequest = String(request.id).startsWith(this.#clientRequestPrefix);
    const queueRequested = clientRequest && params.delivery === "queue";
    if (
      queueRequested &&
      (this.#externalThreadBusy(thread) ||
        this.#pendingExternalCommandRequests.has(thread.id) ||
        this.#externalQueue.has(thread.id))
    ) {
      try {
        if (thread.record.attachedToThreadId && !this.#externalSessionAvailable(thread))
          throw new ExternalQueueError(-32072, "Side Chat is unavailable");
        const queuedSubmission = this.#externalQueue.add(
          thread.id,
          requestInput(params),
          typeof params.clientUserMessageId === "string" ? params.clientUserMessageId : undefined,
          requestPresentationInput(params),
          threadReferenceSourceHost(params),
        );
        await this.#publishExternalQueue(thread.id);
        await this.#writer.json(
          rpcEnvelope(request, { result: { queued: true, queuedSubmission } }),
        );
        if (!this.#externalThreadBusy(thread) && !this.#externalQueue.isPaused(thread.id))
          void this.#startNextQueuedExternalTurn(thread);
      } catch (error) {
        await this.#writer.json(rpcError(request, -32072, errorMessage(error)));
      }
      return;
    }
    if (this.#externalThreadBusy(thread) || this.#pendingExternalCommandRequests.has(thread.id)) {
      await this.#writer.json(
        rpcError(request, -32072, "External Thread already has an active Turn"),
      );
      return;
    }
    this.#updateRecovery?.noteExternalTurnStart(thread.id);
    try {
      const sourceHostId = threadReferenceSourceHost(params);
      const started =
        params.turnTrigger === RESUME_INTERRUPTED_TASK_TRIGGER
          ? await this.#beginExternalTurn(thread, text, { sourceHostId, hideInput: true })
          : await this.#beginExternalInputTurn(
              thread,
              text,
              undefined,
              typeof params.clientUserMessageId === "string"
                ? params.clientUserMessageId
                : undefined,
              clientRequest,
              sourceHostId,
              false,
              clientRequest ? "client" : "desktop",
            );
      try {
        await this.#writer.json(rpcEnvelope(request, { result: { turn: started.turn } }));
      } finally {
        started.gate.resolve();
      }
    } catch (error) {
      await this.#writer.json(
        rpcError(
          request,
          error instanceof ExternalSteerError || error instanceof ExternalCommandError
            ? error.code
            : -32073,
          errorMessage(error),
        ),
      );
    }
  }

  async #publishExternalQueue(threadId: string): Promise<void> {
    this.clientEvents.changed(threadId, "codexhost/thread/queue/updated");
    await this.#writer.json({ method: "thread/queue/changed", params: { threadId } });
  }

  async #drainPendingAutonomousOutputs(thread: ExternalThread): Promise<void> {
    if (!thread.session.capabilities.autonomousTurns?.observe) return;
    const state = this.#outputLoopStates.get(thread);
    if (!state) return;
    while (!state.ended) {
      if (state.processing) {
        await state.processing.catch(() => undefined);
        continue;
      }
      const delivered = state.delivered;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!state.processing && state.delivered === delivered) break;
    }
  }

  async #waitForAutonomousOccupation(
    thread: ExternalThread,
    autonomousBefore: number,
  ): Promise<boolean> {
    const occupied = () =>
      thread.running ||
      thread.activeTurnId !== null ||
      thread.autonomousTurnSequence !== autonomousBefore;
    if (occupied()) return true;
    const state = this.#outputLoopStates.get(thread);
    if (!state) return false;
    while (!occupied() && !state.ended) {
      if (state.processing) {
        await state.processing.catch(() => undefined);
        continue;
      }
      const delivered = state.delivered;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!state.processing && state.delivered === delivered) break;
    }
    return occupied();
  }

  async #handleQueuedStartFailure(
    thread: ExternalThread,
    autonomousBefore: number,
    error: unknown,
    source: "automatic" | "manual" | "send-now",
  ): Promise<void> {
    if (
      isUnacceptedSessionBusyError(error) &&
      (await this.#waitForAutonomousOccupation(thread, autonomousBefore))
    ) {
      // A failed or cancelled autonomous Turn can still pause the queue during projection.
      const loopState = this.#outputLoopStates.get(thread);
      while (loopState?.processing) await loopState.processing.catch(() => undefined);
      // The queue may have been reordered during admission. Recheck its current head and guards.
      void this.#startNextQueuedExternalTurn(thread);
      return;
    }
    // Manual starts take over a skipped advance only after an autonomous Turn ends.
    // Send-now also pauses ordinary dispatch failures, but not queue validation errors.
    if (
      source !== "automatic" &&
      (this.#externalThreadBusy(thread) ||
        this.#externalQueue.isPaused(thread.id) ||
        (thread.autonomousTurnSequence === autonomousBefore &&
          (source === "manual" || error instanceof ExternalQueueError)))
    )
      return;
    this.#diagnose(error, "Queued External Turn failed to start");
    const reason = error instanceof ExternalSteerOutcomeUnknownError ? "outcome-unknown" : "failed";
    if (this.#externalQueue.pause(thread.id, reason)) {
      await this.#publishExternalQueue(thread.id).catch((failure) => this.#diagnose(failure));
    }
    if (!this.#externalThreadBusy(thread) && this.#externalQueue.isPaused(thread.id)) {
      this.#notifyThreadIdle(thread.id);
    }
  }

  async #startNextQueuedExternalTurn(
    thread: ExternalThread,
    expectedItemId?: string,
  ): Promise<void> {
    // An autonomous Turn can finish while a refused start is still being persisted.
    // Only the original caller can judge that refusal against the pre-start sequence.
    if (
      this.#closeRequested ||
      this.#externalRuntime.get(thread.id) !== thread ||
      this.#queuedTurnStarts.has(thread.id) ||
      this.#externalThreadBusy(thread) ||
      this.#pendingExternalCommandRequests.has(thread.id) ||
      this.#externalQueue.isPaused(thread.id) ||
      !this.#externalQueue.canStartAutomatically(thread.id)
    )
      return;
    const next = this.#externalQueue.head(thread.id);
    if (!next || (expectedItemId !== undefined && next.id !== expectedItemId)) return;
    const autonomousBefore = thread.autonomousTurnSequence;
    try {
      const started = await this.#startQueuedExternalTurn(thread, next.id, () => {
        if (
          thread.autonomousTurnSequence !== autonomousBefore ||
          this.#externalQueue.isPaused(thread.id)
        ) {
          throw new ExternalSteerError(
            -32072,
            "External Thread already has an active Turn",
            true,
            "sessionBusy",
          );
        }
      });
      started.gate.resolve();
    } catch (error) {
      await this.#handleQueuedStartFailure(thread, autonomousBefore, error, "automatic");
    }
  }

  async #handleStoredQueueRequest(request: JsonRpcRequest, threadId: string): Promise<void> {
    const params = requestObject(request);
    try {
      if (request.method === "thread/queue/list") {
        const result = this.#externalQueue.list(threadId, params);
        await this.#writer.json(rpcEnvelope(request, { result }));
        return;
      }
      if (request.method !== "thread/queue/delete")
        throw new ExternalQueueError(-32601, "Unsupported External Thread queue method");
      const itemId = params.queuedSubmissionId;
      if (typeof itemId !== "string" || !itemId)
        throw new ExternalQueueError(-32602, "Queued submission identity is required");
      this.#assertQueuedExternalItemUnclaimed(threadId, itemId);
      const deleted = this.#externalQueue.delete(threadId, itemId);
      if (deleted) await this.#publishExternalQueue(threadId);
      await this.#writer.json(rpcEnvelope(request, { result: { deleted } }));
      const thread = this.#externalRuntime.get(threadId);
      if (
        deleted &&
        (!thread || !this.#externalThreadBusy(thread)) &&
        (!this.#externalQueue.canStartAutomatically(threadId) ||
          this.#externalQueue.isPaused(threadId))
      ) {
        this.#notifyThreadIdle(threadId);
      }
    } catch (error) {
      if (!(error instanceof ExternalQueueError)) throw error;
      await this.#writer.json(rpcError(request, error.code, error.message));
    }
  }

  async #handleExternalQueueRequest(
    request: JsonRpcRequest,
    thread: ExternalThread,
  ): Promise<void> {
    const params = requestObject(request);
    const itemId =
      typeof params.queuedSubmissionId === "string"
        ? params.queuedSubmissionId
        : request.method === "thread/queue/start" && params.queuedSubmissionId == null
          ? this.#externalQueue.head(thread.id)?.id
          : undefined;
    try {
      if (request.method === "thread/queue/add") {
        params.input = await materializeExternalImages(
          requestInput(params),
          this.#options.environment ?? process.env,
        );
        requestText(params);
        if (thread.record.attachedToThreadId && !this.#externalSessionAvailable(thread))
          throw new ExternalQueueError(-32072, "Side Chat is unavailable");
        const startIfEmpty =
          params[THREAD_QUEUE_START_IF_EMPTY_PARAM] === true &&
          !this.#externalThreadBusy(thread) &&
          !this.#pendingExternalCommandRequests.has(thread.id) &&
          !this.#externalQueue.has(thread.id);
        const queuedSubmission = this.#externalQueue.add(
          thread.id,
          requestInput(params),
          typeof params.clientUserMessageId === "string" ? params.clientUserMessageId : undefined,
          requestPresentationInput(params),
          threadReferenceSourceHost(params),
        );
        await this.#publishExternalQueue(thread.id);
        await this.#writer.json(
          rpcEnvelope(request, {
            result: { queuedSubmission: nativeQueuedSubmission(queuedSubmission) },
          }),
        );
        if (startIfEmpty) {
          void this.#startNextQueuedExternalTurn(thread, queuedSubmission.id);
          return;
        }
        const lastTurn = thread.turns.at(-1);
        if (
          thread.projectedTerminalTurnId === lastTurn?.id &&
          lastTurn?.status === "completed" &&
          isRecord(thread.thread.status) &&
          thread.thread.status.type === "idle"
        )
          void this.#startNextQueuedExternalTurn(thread);
        return;
      }
      if (request.method === "thread/queue/reorder") {
        const ids = params.queuedSubmissionIds;
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
          throw new ExternalSteerError(-32602, "Queued submission order is invalid");
        if (!this.#externalQueue.reorder(thread.id, ids as string[]))
          throw new ExternalSteerError(-32072, "Queued messages changed before reordering");
        await this.#publishExternalQueue(thread.id);
        await this.#writer.json(rpcEnvelope(request, { result: {} }));
        return;
      }
      if (!itemId) throw new ExternalSteerError(-32602, "Queued submission identity is required");
      if (request.method === "thread/queue/update") {
        params.input = await materializeExternalImages(
          requestInput(params),
          this.#options.environment ?? process.env,
        );
        requestText(params);
        this.#assertQueuedExternalItemUnclaimed(thread.id, itemId);
        const queuedSubmission = this.#externalQueue.update(
          thread.id,
          itemId,
          requestInput(params),
          requestPresentationInput(params),
        );
        if (!queuedSubmission) throw new ExternalSteerError(-32072, "Queued message not found");
        await this.#publishExternalQueue(thread.id);
        await this.#writer.json(
          rpcEnvelope(request, {
            result: { queuedSubmission: nativeQueuedSubmission(queuedSubmission) },
          }),
        );
        return;
      }
      if (request.method === "thread/queue/start") {
        if (this.#externalThreadBusy(thread))
          throw new ExternalSteerError(-32072, "External Thread already has an active Turn");
        const autonomousBefore = thread.autonomousTurnSequence;
        const started = await this.#startQueuedExternalTurn(thread, itemId).catch(
          async (error: unknown) => {
            await this.#handleQueuedStartFailure(thread, autonomousBefore, error, "manual");
            throw error;
          },
        );
        try {
          await this.#writer.json(rpcEnvelope(request, { result: { turn: started.turn } }));
        } finally {
          started.gate.resolve();
        }
        return;
      }
      throw new ExternalSteerError(-32601, "Unsupported External Thread queue method");
    } catch (error) {
      await this.#writer.json(
        rpcError(
          request,
          error instanceof ExternalSteerError || error instanceof ExternalCommandError
            ? error.code
            : error instanceof ExternalQueueError
              ? error.code
              : -32072,
          errorMessage(error),
        ),
      );
    }
  }

  #assertQueuedExternalItemUnclaimed(threadId: string, itemId: string): void {
    if (
      this.#queuedTurnStarts.get(threadId)?.itemId === itemId &&
      this.#externalQueue.find(threadId, itemId)
    )
      throw new ExternalQueueError(-32072, "Queued message is already starting");
  }

  async #startQueuedExternalTurn(
    thread: ExternalThread,
    itemId: string,
    assertActive?: () => void,
  ): Promise<{ turnId: HostTurnId; turn: JsonObject; gate: TurnProjectionGate }> {
    const active = this.#queuedTurnStarts.get(thread.id);
    if (active) {
      if (active.itemId !== itemId)
        throw new ExternalSteerError(-32072, "Another queued message is already starting");
      return active.result;
    }
    if (this.#externalThreadBusy(thread) || this.#pendingExternalCommandRequests.has(thread.id))
      throw new ExternalSteerError(
        -32072,
        "External Thread already has an active Turn",
        true,
        "sessionBusy",
      );
    const item = this.#externalQueue.find(thread.id, itemId);
    if (!item) throw new ExternalSteerError(-32072, "Queued message not found");
    const result = (async () => {
      const guard = this.#externalQueue.guardStart(thread.id, itemId);
      const started = await this.#beginExternalInputTurn(
        thread,
        requestText({ input: item.input }),
        assertActive,
        item.clientUserMessageId,
        true,
        item.sourceHostId,
        false,
        undefined,
        guard,
      ).catch(async (error: unknown) => {
        const refused =
          (error instanceof ExternalSteerError || error instanceof ExternalCommandError) &&
          error.notStarted;
        if (!(await guard.failed(refused))) throw error;
        this.#externalQueue.pause(thread.id, "outcome-unknown");
        await this.#publishExternalQueue(thread.id).catch((failure) => this.#diagnose(failure));
        throw new ExternalSteerOutcomeUnknownError(error);
      });
      this.#externalQueue.resume(thread.id);
      if (this.#externalQueue.delete(thread.id, item.id))
        await this.#publishExternalQueue(thread.id).catch((error) => this.#diagnose(error));
      return started;
    })();
    this.#queuedTurnStarts.set(thread.id, { itemId, result });
    try {
      return await result;
    } finally {
      if (this.#queuedTurnStarts.get(thread.id)?.result === result)
        this.#queuedTurnStarts.delete(thread.id);
    }
  }

  async #sendQueuedExternalTurnNow(request: JsonRpcRequest, thread: ExternalThread): Promise<void> {
    const params = requestObject(request);
    const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
    if (!itemId) {
      await this.#writer.json(rpcError(request, -32602, "Queued message identity is required"));
      return;
    }
    const item = this.#externalQueue.find(thread.id, itemId);
    if (!item) {
      await this.#writer.json(rpcError(request, -32072, "Queued message not found"));
      return;
    }
    let queued: ReturnType<ExternalThreadQueue["takeSteered"]>;
    let idleStartSequence: number | undefined;
    const restore = () => {
      if (!queued) return false;
      this.#externalQueue.restore(thread.id, queued);
      queued = undefined;
      return true;
    };
    try {
      this.#assertQueuedExternalItemUnclaimed(thread.id, itemId);
      if (thread.admittingTurnId !== null) {
        throw new ExternalQueueError(-32072, "External Thread is already starting a Turn");
      }
      if (this.#externalThreadBusy(thread)) {
        queued = this.#externalQueue.takeSteered(thread.id, item.clientUserMessageId, item.input);
        if (!queued) throw new ExternalQueueError(-32072, "Queued message not found");
      } else {
        idleStartSequence = thread.autonomousTurnSequence;
      }
      const started = queued
        ? await this.#externalSteering.run(
            thread,
            {
              expectedTurnId: thread.activeTurnId,
              input: item.input,
              clientUserMessageId: item.clientUserMessageId,
            },
            (text, assertActive) =>
              this.#beginExternalInputTurn(
                thread,
                text,
                assertActive,
                item.clientUserMessageId,
                true,
                item.sourceHostId ?? this.#executionHosts.get(thread),
              ),
            (input) => this.#insertExternalInput(thread, input),
            () => {
              if (restore())
                void this.#publishExternalQueue(thread.id).catch((error) => this.#diagnose(error));
            },
            () => this.#externalQueue.flush(thread.id),
          )
        : await this.#startQueuedExternalTurn(thread, item.id);
      idleStartSequence = undefined;
      if (queued) {
        this.#externalQueue.acceptSteered(thread.id, queued);
        queued = undefined;
        this.#externalQueue.resume(thread.id);
        await this.#publishExternalQueue(thread.id).catch((error) => this.#diagnose(error));
      }
      try {
        await this.#writer.json(
          rpcEnvelope(request, { result: { sent: true, turnId: started.turnId } }),
        );
      } finally {
        started.gate.resolve();
      }
    } catch (error) {
      if (error instanceof ExternalSteerOutcomeUnknownError) {
        if (queued) queued.automaticStartAllowed = false;
        else this.#externalQueue.preventAutomaticStart(thread.id, item.id);
      }
      if (idleStartSequence !== undefined) {
        await this.#handleQueuedStartFailure(thread, idleStartSequence, error, "send-now");
      } else {
        const restored = restore();
        const paused =
          error instanceof ExternalSteerOutcomeUnknownError
            ? this.#externalQueue.pause(thread.id, "outcome-unknown")
            : !(error instanceof ExternalQueueError) &&
              !thread.running &&
              !thread.activeTurnId &&
              !thread.admittingTurnId &&
              this.#externalQueue.pause(thread.id, "failed");
        if (restored || paused)
          await this.#publishExternalQueue(thread.id).catch((failure) => this.#diagnose(failure));
      }
      await this.#writer.json(
        rpcError(
          request,
          error instanceof ExternalSteerError ||
            error instanceof ExternalCommandError ||
            error instanceof ExternalQueueError
            ? error.code
            : -32073,
          errorMessage(error),
        ),
      );
    }
  }

  /** `thread send --steer` uses the same steering operation as Desktop. */
  async #steerDelegatedExternalTurn(
    thread: ExternalThread,
    text: string,
    sourceHostId?: string,
    automaticDelivery = false,
  ): Promise<string> {
    if (
      (await this.#sharedHarnessDisabled(thread.harnessId)) ||
      !this.#externalAdapters.has(thread.harnessId)
    ) {
      throw new DelegationControlError("HARNESS_NOT_FOUND", "Harness is unavailable");
    }
    if (this.#externalSteering.hasPending(thread.id) || !thread.running || !thread.activeTurnId) {
      throw new DelegationControlError("THREAD_BUSY", "Thread is not ready for steering");
    }
    try {
      const started = await this.#externalSteering.run(
        thread,
        { expectedTurnId: thread.activeTurnId, input: [{ type: "text", text }] },
        (replacementText, assertActive) =>
          this.#beginExternalInputTurn(
            thread,
            replacementText,
            assertActive,
            undefined,
            true,
            sourceHostId ?? this.#executionHosts.get(thread),
            automaticDelivery,
          ),
        (input) => this.#insertExternalInput(thread, input, automaticDelivery),
      );
      started.gate.resolve();
      return started.turnId;
    } catch (error) {
      // The public send contract keeps `notStarted` only when the input was proven not taken.
      if (error instanceof ExternalSteerError) {
        throw new DelegationControlError(
          "DELEGATION_FAILED",
          error.message,
          error.notStarted ? { notStarted: true } : undefined,
        );
      }
      throw error;
    } finally {
      this.#signalActiveWorkChanged();
    }
  }

  async #prepareExternalSteerParams(request: JsonRpcRequest, asStart = false): Promise<JsonObject> {
    let params = requestObject(request);
    const context = params.additionalContext;
    if (isRecord(context) && Object.hasOwn(context, THREAD_STEERING_CONTEXT_PARAM)) {
      const marker = threadSteeringContextSchema.safeParse(context[THREAD_STEERING_CONTEXT_PARAM]);
      if (
        !marker.success ||
        marker.data.clientUserMessageId !== params.clientUserMessageId ||
        (asStart && marker.data.delivery !== "newTurn")
      )
        throw new ExternalSteerError(-32602, "Invalid native steering preparation context");
      if (!asStart && params.expectedTurnId !== marker.data.expectedTurnId)
        throw new ExternalSteerError(-32074, "Native steering target changed before submission");
      params = {
        ...params,
        expectedTurnId: marker.data.expectedTurnId,
        [THREAD_STEER_DELIVERY_PARAM]: marker.data.delivery,
      };
    }
    try {
      return {
        ...params,
        input: await materializeExternalImages(
          resolveExternalTurnInput(params),
          this.#options.environment ?? process.env,
        ),
      };
    } catch (error) {
      throw new ExternalSteerError(-32602, errorMessage(error));
    }
  }

  async #replayExternalSteer(request: JsonRpcRequest, threadId: string): Promise<boolean> {
    const { additionalContext, clientUserMessageId } = requestObject(request);
    const asStart = request.method === "turn/start";
    if (
      asStart &&
      (!isRecord(additionalContext) ||
        !Object.hasOwn(additionalContext, THREAD_STEERING_CONTEXT_PARAM))
    ) {
      return false;
    }
    if (!this.#externalSteering.hasReceipt(threadId, clientUserMessageId)) return false;
    if ((await this.#locateExternalThread(threadId)).kind !== "external") return false;
    try {
      const params = await this.#prepareExternalSteerParams(request, asStart);
      const receipt = this.#externalSteering.receipt(threadId, params);
      if (!receipt) return false;
      this.#dispatchDesktopReply(
        request,
        async () => {
          try {
            await this.#writeExternalSteerResult(request, await receipt);
          } catch (error) {
            await this.#writeExternalSteerError(request, error);
          }
        },
        threadId,
      );
    } catch (error) {
      await this.#writeExternalSteerError(request, error);
    }
    return true;
  }

  async #writeExternalSteerResult(
    request: JsonRpcRequest,
    started: ExternalSteerStarted,
  ): Promise<void> {
    try {
      let result: JsonObject;
      if (request.method === "turn/start") {
        if (started.delivery !== "newTurn")
          throw new ExternalSteerError(
            -32602,
            "External steering message identity was reused with different delivery",
          );
        result = { turn: started.turn };
      } else {
        result = { turnId: started.turnId, delivery: started.delivery };
      }
      await this.#writer.json(rpcEnvelope(request, { result }));
    } finally {
      started.gate.resolve();
    }
  }

  #writeExternalSteerError(request: JsonRpcRequest, error: unknown): Promise<void> {
    // Only the group-aware peer opts in. Legacy clients keep the original JSON-RPC errors.
    if (
      requestObject(request)[THREAD_STEER_CONFIRM_PARAM] === true &&
      error instanceof ExternalSteerError
    ) {
      if (error instanceof ExternalSteerOutcomeUnknownError || error.notStarted) {
        return this.#writer.json(
          rpcEnvelope(request, {
            result: { delivery: error.notStarted ? "rejected" : "unconfirmed" },
          }),
        );
      }
    }
    return this.#writer.json(
      rpcError(
        request,
        error instanceof ExternalSteerError ||
          error instanceof ExternalCommandError ||
          error instanceof ExternalQueueError
          ? error.code
          : -32074,
        errorMessage(error),
      ),
    );
  }

  async #steerExternalTurn(
    request: JsonRpcRequest,
    thread: ExternalThread,
    asStart = false,
  ): Promise<void> {
    const params = requestObject(request);
    if (
      !asStart &&
      params[THREAD_STEER_STRICT_TARGET_PARAM] !== true &&
      String(request.id).startsWith(this.#clientRequestPrefix) &&
      !this.#externalSteering.hasReceipt(thread.id, params.clientUserMessageId) &&
      (!thread.running || !thread.activeTurnId || this.#externalSteering.hasPending(thread.id))
    ) {
      // DSH treats Steer as best-effort. If its live steering window has
      // closed, preserve the input in the canonical queue instead of failing.
      const queuedRequest = jsonRpcRequestSchema.parse({
        id: request.id,
        method: "turn/start",
        params: { ...params, delivery: "queue" },
      });
      await this.#startExternalTurn(queuedRequest, thread);
      return;
    }
    let queued: ReturnType<ExternalThreadQueue["takeSteered"]>;
    let accepted = false;
    try {
      const params = await this.#prepareExternalSteerParams(request, asStart);
      if (
        params[THREAD_STEER_CONFIRM_PARAM] === true &&
        (params[THREAD_STEER_STRICT_TARGET_PARAM] !== true ||
          params[THREAD_STEER_DELIVERY_PARAM] !== "activeTurn" ||
          !(await canConfirmGroupSteer(thread, false)))
      ) {
        throw new ExternalSteerError(-32074, "Native group steering is unavailable", true);
      }
      const startingId = this.#queuedTurnStarts.get(thread.id)?.itemId;
      if (
        startingId &&
        typeof params.clientUserMessageId === "string" &&
        this.#externalQueue.find(thread.id, startingId)?.clientUserMessageId ===
          params.clientUserMessageId
      )
        this.#assertQueuedExternalItemUnclaimed(thread.id, startingId);
      queued = this.#externalQueue.takeSteered(thread.id, params.clientUserMessageId, params.input);
      const started = await this.#externalSteering.run(
        thread,
        params,
        (text, assertActive) =>
          this.#beginExternalInputTurn(
            thread,
            text,
            assertActive,
            typeof params.clientUserMessageId === "string" ? params.clientUserMessageId : undefined,
            String(request.id).startsWith(this.#clientRequestPrefix),
            queued
              ? (queued.sourceHostId ?? this.#executionHosts.get(thread))
              : threadReferenceSourceHost(params),
          ),
        (input) =>
          this.#insertExternalInput(
            thread,
            params[THREAD_STEER_CONFIRM_PARAM] === true ? { ...input, group: {} } : input,
          ),
        // Only a steered canonical queue entry owns a replay; a plain Desktop steer has none.
        queued
          ? (() => {
              const entry = queued;
              return () => {
                this.#externalQueue.restore(thread.id, entry);
                queued = undefined;
                void this.#publishExternalQueue(thread.id).catch((error) => this.#diagnose(error));
              };
            })()
          : undefined,
        queued ? () => this.#externalQueue.flush(thread.id) : undefined,
      );
      accepted = true;
      if (queued) {
        this.#externalQueue.acceptSteered(thread.id, queued);
        // A notification failure cannot turn an accepted input into a failed delivery.
        await this.#publishExternalQueue(thread.id).catch((error) => this.#diagnose(error));
      }
      await this.#writeExternalSteerResult(request, started);
    } catch (error) {
      if (queued && !accepted) {
        if (error instanceof ExternalSteerOutcomeUnknownError) queued.automaticStartAllowed = false;
        this.#externalQueue.restore(thread.id, queued);
        if (error instanceof ExternalSteerOutcomeUnknownError)
          this.#externalQueue.pause(thread.id, "outcome-unknown");
        else if (
          !thread.running &&
          !thread.activeTurnId &&
          !thread.admittingTurnId &&
          !this.#externalQueue.isPaused(thread.id)
        )
          this.#externalQueue.pause(thread.id, "failed");
        await this.#publishExternalQueue(thread.id).catch((failure) => this.#diagnose(failure));
      }
      await this.#writeExternalSteerError(request, error);
    } finally {
      this.#signalActiveWorkChanged();
    }
  }

  /** Native same-Turn input; `insertNativeSteer` owns the delivery and its fallback signal. */
  async #insertExternalInput(
    thread: ExternalThread,
    input: NativeSteerInput,
    preserveGroupSticky = false,
  ): Promise<{ turnId: HostTurnId; gate: TurnProjectionGate }> {
    if (!this.#externalAdapters.has(thread.harnessId)) {
      throw new ExternalSteerError(-32070, "Harness is unavailable");
    }
    await insertNativeSteer(thread, input, {
      rewriteMentions: async (text) => {
        const rewritten = input.group ? text : await this.#rewriteExternalDelegationMentions(text);
        if (await this.#sharedHarnessDisabled(thread.harnessId)) {
          throw new ExternalSteerError(-32070, "Harness is unavailable");
        }
        return rewritten;
      },
      beforeExecute: () => {
        if (!this.#externalAdapters.has(thread.harnessId)) {
          throw new ExternalSteerError(-32070, "Harness is unavailable");
        }
        if (!preserveGroupSticky) this.#groups.clearStickyReply(thread.id);
      },
      project: async (turnId, item, clientUserMessageId) => {
        // A later accepted 1:1 steer makes even a previously group-steered Turn private.
        if (!preserveGroupSticky)
          this.#groups.clearStickyReply(thread.id, { steerActiveTurn: true, turnId });
        const projection = projectedTurn(thread, turnId);
        if (clientUserMessageId) {
          projection.projector.bindUserMessageClientId(item.itemId, clientUserMessageId);
        }
        await this.#projectHarnessOutput(thread, {
          kind: "event",
          event: { type: "item.started", turnId, item },
        });
        await this.#projectHarnessOutput(thread, {
          kind: "event",
          event: {
            type: "item.completed",
            turnId,
            snapshot: { item, outcome: { status: "succeeded" } },
          },
        });
      },
      diagnose: (error) => this.#diagnose(error),
    });
    return {
      turnId: input.turnId,
      gate: { promise: Promise.resolve(), resolve: () => undefined },
    };
  }

  /** Keep command restoration and dispatch identical for start and steer submissions. */
  async #beginExternalInputTurn(
    thread: ExternalThread,
    inputText: string,
    assertActive?: () => void,
    clientUserMessageId?: string,
    publishInput = false,
    sourceHostId?: unknown,
    preserveGroupSticky = false,
    origin?: HostRequestOrigin,
    queuedStart?: QueuedStart,
  ): Promise<{ turnId: HostTurnId; turn: JsonObject; gate: TurnProjectionGate }> {
    if (!this.#externalAdapters.has(thread.harnessId))
      throw new ExternalSteerError(-32070, "Harness is unavailable");
    const text = restoreHarnessCommandMentions(inputText);
    const commands = thread.session.commands;
    const turnOptions = {
      clientUserMessageId,
      publishInput,
      sourceHostId,
      assertActive,
      preserveGroupSticky,
      origin,
      queuedStart,
    };
    if (!commands || !isExternalCommandCandidate(text)) {
      assertActive?.();
      return this.#beginExternalTurn(thread, text, turnOptions);
    }
    this.#pendingExternalCommandRequests.add(thread.id);
    let busyRefusal = false;
    try {
      const adapter = this.#externalAdapters.get(thread.harnessId);
      const command = await resolveExternalCommand(commands, text, {
        liveCatalogPending: (catalog) =>
          adapter?.liveCommandCatalog === true &&
          !isLiveCommandCatalog(catalog, adapter.commandCatalog ?? { commands: [] }),
      });
      assertActive?.();
      if (!command) {
        this.#pendingExternalCommandRequests.delete(thread.id);
        return await this.#beginExternalTurn(thread, text, turnOptions);
      }
      return await this.#beginExternalCommand(
        thread,
        command.descriptor,
        command.arguments,
        undefined,
        sourceHostId,
        assertActive,
        preserveGroupSticky,
        clientUserMessageId,
        queuedStart,
      );
    } catch (error) {
      busyRefusal = isUnacceptedSessionBusyError(error);
      if (
        error instanceof ExternalCommandError ||
        error instanceof ExternalSteerError ||
        error instanceof ExternalQueueError
      )
        throw error;
      this.#diagnose(error);
      throw new ExternalCommandError(
        -32073,
        `External Harness command failed: ${errorMessage(error)}`,
      );
    } finally {
      this.#pendingExternalCommandRequests.delete(thread.id);
      if (
        !busyRefusal &&
        !thread.running &&
        !thread.activeTurnId &&
        !thread.admittingTurnId &&
        this.#externalQueue.pause(thread.id, "failed")
      )
        await this.#publishExternalQueue(thread.id);
    }
  }

  /** Apply context before native execution; a rejected start restores the prior identity. */
  #setExecutionHost(thread: ExternalThread, sourceHostId: unknown): () => void {
    const previousHostId = this.#executionHosts.get(thread);
    if (
      typeof sourceHostId === "string" &&
      sourceHostId.length > 0 &&
      sourceHostId.length <= 1024 &&
      !/[\u0000-\u0020\u007f]/u.test(sourceHostId)
    ) {
      this.#executionHosts.set(thread, sourceHostId);
    } else {
      this.#executionHosts.delete(thread);
    }
    return () => {
      if (previousHostId === undefined) this.#executionHosts.delete(thread);
      else this.#executionHosts.set(thread, previousHostId);
    };
  }

  /**
   * Desktop renders the input of its own `turn/start` locally. Other starts (Host-only clients
   * and queued follow-ups) need the user message projected with the Turn.
   */
  async #beginExternalTurn(
    thread: ExternalThread,
    text: string,
    {
      clientUserMessageId,
      publishInput,
      sourceHostId,
      assertActive,
      preserveGroupSticky,
      hideInput = false,
      origin,
      queuedStart,
    }: {
      clientUserMessageId?: string | undefined;
      publishInput?: boolean;
      sourceHostId?: unknown;
      assertActive?: (() => void) | undefined;
      preserveGroupSticky?: boolean;
      hideInput?: boolean;
      origin?: HostRequestOrigin | undefined;
      queuedStart?: QueuedStart | undefined;
    },
  ): Promise<{
    turnId: HostTurnId;
    turn: JsonObject;
    gate: TurnProjectionGate;
  }> {
    if (!this.#externalSessionAvailable(thread)) {
      throw new ExternalSteerError(-32073, "External Thread is no longer available");
    }
    if (externalTurnAdmissionBusy(thread) || this.#pendingExternalCommandRequests.has(thread.id)) {
      throw new ExternalSteerError(
        -32072,
        "External Thread already has an active Turn",
        true,
        "sessionBusy",
      );
    }
    const turnId = hostTurnIdSchema.parse(randomUUID());
    const startedAtMs = Date.now();
    const input = hideInput ? [] : [{ type: "text" as const, text }];
    const projection: ProjectedTurn = {
      startedAtMs,
      projector: new CodexTurnProjector({
        threadId: thread.id,
        turnId,
        cwd: thread.cwd,
        startedAtMs,
        snapshotInput: input,
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
        ...(this.#options.externalOnly || publishInput ? { initialInput: input } : {}),
      }),
    };
    const gate = turnProjectionGate();
    thread.admittingTurnId = turnId;
    thread.projectedTerminalTurnId = null;
    thread.projectedTurns.set(turnId, projection);
    thread.responseGates.set(turnId, gate);

    const restoreExecutionHost = this.#setExecutionHost(thread, sourceHostId);
    try {
      if (thread.unsubmittedPrewarm && (await this.#externalRuntime.submitPrewarm(thread))) {
        await this.#notifyExternalThreadStarted(thread.thread);
      }
      const stored = await this.#repository.find(thread.id);
      const compactedRole = hideInput
        ? { token: 0 }
        : await this.#resolveCompactedRole(thread.id, stored);
      const injected = await prepareExternalTurnInjection({
        stored,
        text: await this.#rewriteExternalDelegationMentions(text),
        allowUiCards: publishInput === true || this.#options.externalOnly === true,
        hideInput,
        origin,
        threadId: thread.id,
        threadTurnsLength: thread.turns.length,
        hasDelegationParent: async (id) => Boolean(await this.#repository.getDelegationByChild(id)),
        roleCompactionPrefix: compactedRole.envelope,
        environment: this.#options.environment ?? process.env,
      });
      if (queuedStart) await queuedStart.prepare();
      await this.#drainPendingAutonomousOutputs(thread);
      if (
        (await this.#sharedHarnessDisabled(thread.harnessId)) ||
        !this.#externalAdapters.has(thread.harnessId)
      ) {
        throw new ExternalSteerError(-32070, "Harness is unavailable");
      }
      if (!this.#externalSessionAvailable(thread)) {
        throw new ExternalSteerError(-32073, "External Thread is no longer available");
      }
      if (thread.running || thread.activeTurnId) {
        throw new ExternalSteerError(
          -32072,
          "External Thread already has an active Turn",
          true,
          "sessionBusy",
        );
      }
      // Capture only the visible first input, before Harness output or steering can add Items.
      if (
        !hideInput &&
        thread.session.capabilities.nativeAutoTitle === true &&
        thread.record.preview === undefined &&
        thread.record.turnMappings.length === 0 &&
        thread.turns.length === 0
      ) {
        const preview = firstUserMessagePreview([projection.projector.snapshotTurn()]);
        if (preview) projection.pendingPreview = preview;
      }
      if (this.#updateShutdown.isAdmissionClosed()) {
        throw new ExternalSteerError(-32090, "CodexHost is stopping", true);
      }
      assertActive?.();
      if (!preserveGroupSticky) {
        this.#groups.clearStickyReply(thread.id);
      }
      queuedStart?.dispatch();
      const result = await thread.session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: injected.text }],
        ...this.#client.externalSuggestions.startOption(thread),
      });
      if (!result.ok)
        throw new ExternalSteerError(-32073, result.error.message, true, result.error.code);
      if (!this.#externalSessionAvailable(thread) || this.#outputLoopStates.get(thread)?.ended) {
        throw new ExternalSteerError(-32073, "External Thread is no longer available");
      }
      if (compactedRole.token > 0) this.#roleCompactions.clear(thread.id, compactedRole.token);
      if (thread.admittingTurnId === turnId) thread.admittingTurnId = null;
      thread.running = true;
      thread.activeTurnId = turnId;
      if (hideInput) await this.#releaseInjectedText(thread, turnId, injected);
      else void this.#releaseInjectedText(thread, turnId, injected);
      return { turnId, turn: projection.projector.pendingTurn(), gate };
    } catch (error) {
      restoreExecutionHost();
      if (thread.admittingTurnId === turnId) thread.admittingTurnId = null;
      thread.projectedTurns.delete(turnId);
      thread.responseGates.delete(turnId);
      gate.resolve();
      this.#signalActiveWorkChanged();
      throw error;
    }
  }

  /**
   * Desktop's "stop all background terminals". An unloaded Thread has no
   * Session and therefore no background terminals; a loaded Harness that
   * cannot stop them, or a failed stop, is an error rather than success.
   */
  async #cleanExternalBackgroundTerminals(
    request: JsonRpcRequest,
    threadId: string,
  ): Promise<void> {
    const thread = this.#externalRuntime.get(threadId);
    if (!thread) {
      await this.#writer.json(rpcEnvelope(request, { result: {} }));
      return;
    }
    if (!thread.session.stopBackgroundWork) {
      await this.#writer.json(
        rpcError(
          request,
          -32076,
          "External Harness does not support stopping background terminals",
        ),
      );
      return;
    }
    const result = await thread.session.stopBackgroundWork();
    if (!result.ok) {
      await this.#writer.json(rpcError(request, -32083, result.error.message));
      return;
    }
    await this.#writer.json(rpcEnvelope(request, { result: {} }));
  }

  async #interruptExternalTurn(
    request: JsonRpcRequest,
    thread: ExternalThread,
    requestedTurnId: JsonValue | undefined,
  ): Promise<void> {
    if (typeof requestedTurnId === "string")
      this.#externalSteering.interrupt(thread.id, requestedTurnId);
    if (
      typeof requestedTurnId !== "string" ||
      !thread.running ||
      thread.activeTurnId !== requestedTurnId
    ) {
      await this.#writer.json(
        rpcError(request, -32074, "External turn/interrupt must reference the active Turn"),
      );
      return;
    }
    const turnId = thread.activeTurnId;
    this.#groups.markTurnInterrupted(thread.id, turnId);
    const cancellationGate = turnProjectionGate();
    const gate: TurnProjectionGate = {
      promise: Promise.all([
        thread.responseGates.get(turnId)?.promise ?? Promise.resolve(),
        cancellationGate.promise,
      ]).then(() => undefined),
      resolve: cancellationGate.resolve,
    };
    thread.responseGates.set(turnId, gate);
    const result = await thread.session.execute({ type: "turn.cancel", turnId });
    if (!result.ok) {
      try {
        await this.#writer.json(rpcError(request, -32074, result.error.message));
      } finally {
        gate.resolve();
      }
      return;
    }
    try {
      await this.#writer.json(rpcEnvelope(request, { result: {} }));
    } finally {
      gate.resolve();
    }
  }

  async #consumeHarnessOutputs(thread: ExternalThread): Promise<void> {
    const loopState = { processing: null as Promise<void> | null, delivered: 0, ended: false };
    this.#outputLoopStates.set(thread, loopState);
    try {
      for await (const output of thread.session.outputs) {
        loopState.delivered += 1;
        const passiveTelemetry =
          !thread.running &&
          !thread.activeTurnId &&
          !thread.admittingTurnId &&
          isPassiveTelemetryOutput(output);
        const task = this.#externalRuntime.idleRelease.consumeOutput(
          thread,
          () => this.#projectHarnessOutput(thread, output),
          passiveTelemetry ? { touch: false } : undefined,
        );
        loopState.processing = task;
        try {
          await task;
        } finally {
          if (loopState.processing === task) loopState.processing = null;
        }
      }
      // Even an idle Session cannot deliver the next Turn's events after EOF.
      thread.sessionUnavailable = true;
      thread.stateObserver.fault(new Error("External Harness output ended"));
    } catch (error) {
      this.#externalRuntime.idleRelease.outputFailed(thread);
      this.#diagnose(
        error,
        `External Harness output failed (harnessId=${thread.harnessId}, threadId=${thread.id})`,
      );
      this.#externalSteering.fault(thread.id, new Error(errorMessage(error)));
      await settleExternalOutputFailure(
        thread,
        error,
        (output) => this.#projectHarnessOutput(thread, output),
        (failure) => this.#diagnose(failure),
      );
    } finally {
      loopState.processing = null;
      loopState.ended = true;
      this.#externalSteering.fault(
        thread.id,
        new Error("External Harness output ended before replacement"),
      );
      const needsSettlement = thread.running || thread.activeTurnId !== null;
      const openDetached = hasOpenDetachedItems(thread);
      // A readonly Subagent or detached Item can outlive the Turn without ever
      // ending its own output stream. Settle both when the parent stream ends.
      if (
        !this.#closeRequested &&
        (needsSettlement || openDetached || this.#hasRunningSubagents(thread.id))
      ) {
        if (needsSettlement || openDetached) {
          if (needsSettlement) {
            // Retire Subagents before projecting failure so the parent can go idle.
            await this.#retireRunningSubagents(thread);
          }
          // A Session that died (for example a Harness subagent that was killed
          // natively) can end its output stream without a terminal Turn or detached
          // Item event. Without settling here the Thread stays busy/active forever.
          await settleExternalOutputFailure(
            thread,
            new Error(
              needsSettlement
                ? "External Harness output ended before the active Turn settled"
                : "External Harness output ended before detached work settled",
            ),
            (output) => this.#projectHarnessOutput(thread, output),
            (failure) => this.#diagnose(failure),
          );
        }
        // Completed Turn projections can remain for late background output;
        // only active work should prevent the final status cleanup.
        if (!thread.running && !thread.activeTurnId) {
          await this.#retireSubagentsAfterFailure(thread);
          if (thread.record.subagent) {
            await this.#setSubagentThreadStatus(thread.id, "idle");
            // The parent Session may be gone too and will never emit a status
            // event, so clear the parent's running-subagent entry here —
            // otherwise #hasActiveWork() stays true and disconnect() waits
            // forever on the stale child registration.
            this.#trackRunningSubagent(
              thread.record.subagent.parentHostThreadId,
              thread.id,
              "idle",
            );
          } else if (
            !this.#threadStatusActive(thread) &&
            isRecord(thread.thread.status) &&
            thread.thread.status.type === "active"
          ) {
            // The Turn projection may have kept the Thread active for a since-retired Subagent or detached Item.
            await this.#setThreadStatus(thread, { type: "idle" });
          }
        }
        this.#signalActiveWorkChanged();
        // Subagent cleanup alone does not pause or start queued work. Only an
        // unfinished Turn needs the fallback, unless its failure already paused the queue.
        if (
          needsSettlement &&
          !this.#externalQueue.isPaused(thread.id) &&
          this.#externalQueue.pause(thread.id, "outcome-unknown")
        ) {
          await this.#publishExternalQueue(thread.id);
        }
      }
      // Clean EOF while idle with a detached-owner shared question must still retire
      // the question so Desktop clears its indicator/alert and idle release is not blocked.
      if (!this.#closeRequested) {
        await this.#retireSharedQuestions(thread);
      }
    }
  }

  async #projectHarnessOutput(thread: ExternalThread, output: HarnessOutput): Promise<void> {
    if (output.kind === "interaction") {
      if (output.interaction.type === "approval") {
        await this.#projectApproval(thread, output.interaction);
      } else {
        await this.#projectQuestion(thread, output.interaction);
      }
      return;
    }
    let event = output.event;
    if (event.type === "turn.autonomous.completed") {
      let turn: JsonObject | undefined;
      try {
        if (thread.unsubmittedPrewarm && (await this.#externalRuntime.submitPrewarm(thread))) {
          await this.#notifyExternalThreadStarted(thread.thread);
        }
        turn = await this.#externalRuntime.appendAutonomousTurn(thread, event.snapshot);
      } catch (error) {
        // The committed native Turn can be recovered by a history read. It does not own the
        // foreground Turn or the output stream.
        this.#diagnose(
          error,
          `External autonomous Turn could not be recorded (threadId=${thread.id})`,
        );
        return;
      }
      const foregroundActive = thread.running || thread.activeTurnId !== null;
      if (!turn) {
        // A concurrent native-history read may already have installed this Turn.
        const installed = this.#externalRuntime.findInstalledAutonomousTurn(thread, event.snapshot);
        const installedTurnId =
          installed && typeof installed.id === "string" && installed.id.length > 0
            ? installed.id
            : undefined;
        if (installed && installedTurnId !== undefined) {
          if (foregroundActive) {
            this.clientEvents.changed(thread.id, "item/completed");
          } else {
            this.clientEvents.changed(
              thread.id,
              "turn/completed",
              installedTurnId,
              installed.status,
            );
          }
          if (installed.status === "completed") {
            const delegation = await this.#repository.getDelegationByChild(thread.id);
            if (!delegation) this.#recordStarCompletedTurn();
          }
          this.#groups.turnCompleted(
            thread.id,
            installedTurnId,
            () =>
              installed.status === "completed" && Array.isArray(installed.items)
                ? groupFinalText(installed.items)
                : undefined,
            extractGroupTurnCompletion(installed),
          );
        } else if (!foregroundActive) {
          this.clientEvents.changed(thread.id, "turn/completed");
        }
        if (!thread.activeTurnId && !this.#threadStatusActive(thread)) {
          this.#notifyThreadIdle(thread.id);
        }
        return;
      }
      const threadId = thread.id;
      const turnId = hostTurnIdSchema.parse(turn.id);
      const items = Array.isArray(turn.items) ? turn.items : [];
      await this.#notifyExternalThreadStarted(thread.thread);
      if (foregroundActive) {
        // Do not emit turn/started or turn/completed while a foreground Turn is active,
        // or clients prematurely clear running state before the foreground Turn finishes.
        this.clientEvents.changed(threadId, "item/completed");
      } else {
        await this.#writer.json({
          method: "turn/started",
          params: {
            threadId,
            turn: {
              ...turn,
              items: items.filter((item) => isRecord(item) && item.type === "userMessage"),
              status: "inProgress",
              completedAt: null,
              durationMs: null,
            },
          },
        });
        for (const item of items) {
          if (isRecord(item) && item.type === "userMessage") continue;
          await this.#writer.json({ method: "item/started", params: { threadId, turnId, item } });
          await this.#writer.json({ method: "item/completed", params: { threadId, turnId, item } });
        }
        await this.#writer.json({ method: "turn/completed", params: { threadId, turn } });
      }
      if (turn.status === "completed") {
        const delegation = await this.#repository.getDelegationByChild(threadId);
        if (!delegation) this.#recordStarCompletedTurn();
      }
      this.#groups.turnCompleted(
        threadId,
        turnId,
        () =>
          turn.status === "completed" && Array.isArray(turn.items)
            ? groupFinalText(turn.items)
            : undefined,
        extractGroupTurnCompletion(turn),
      );
      if (!thread.activeTurnId && !this.#threadStatusActive(thread)) {
        this.#notifyThreadIdle(thread.id);
      }
      return;
    }
    if (thread.sessionUnavailable && "turnId" in event) {
      const projector = thread.projectedTurns.get(event.turnId)?.projector;
      if (!projector) return;
      // Completed Turns still own background output and any open detached Items.
      if (
        projector.completed &&
        event.type !== "item.background.started" &&
        event.type !== "interaction.closed" &&
        !(
          event.type === "item.started" &&
          event.item.type === "fileChange" &&
          (event.item.sourceItemIds?.some((itemId) => projector.hasOpenDetachedItem(itemId)) ??
            false)
        ) &&
        !(event.type === "item.updated" && projector.hasOpenDetachedItem(event.itemId)) &&
        !(
          event.type === "item.completed" &&
          projector.hasOpenDetachedItem(event.snapshot.item.itemId)
        )
      ) {
        return;
      }
    }
    if (this.#meterTurnTiming(thread, event)) await this.#notifyThreadUsage(thread);
    if (event.type === "item.started" && event.item.type === "subagentDelegation") {
      event = {
        ...event,
        item: {
          ...event.item,
          subagents: await Promise.all(
            event.item.subagents.map((subagent) =>
              this.#materializeSubagent(thread, subagent).catch(() => subagent),
            ),
          ),
        },
      };
    }
    if (event.type === "item.updated" && event.update.type === "subagents.replace") {
      event = {
        ...event,
        update: {
          ...event.update,
          subagents: await Promise.all(
            event.update.subagents.map((subagent) =>
              this.#materializeSubagent(thread, subagent).catch(() => subagent),
            ),
          ),
        },
      };
    }
    if (event.type === "item.completed" && event.snapshot.item.type === "subagentDelegation") {
      event = {
        ...event,
        snapshot: {
          ...event.snapshot,
          item: {
            ...event.snapshot.item,
            subagents: await Promise.all(
              event.snapshot.item.subagents.map((subagent) =>
                this.#materializeSubagent(thread, subagent).catch(() => subagent),
              ),
            ),
          },
        },
      };
    }
    if (event.type === "turn.suggestion") {
      if (!this.#externalThreadBusy(thread) && !this.#externalQueue.has(thread.id))
        this.#client.externalSuggestions.suggested(thread.id, event.turnId, event.text);
      return;
    }
    if (event.type === "session.title.changed") {
      if (
        this.#externalRuntime.get(thread.id) !== thread ||
        thread.record.state !== "ready" ||
        !canOverwriteTitleSource(thread.record, "native") ||
        typeof event.title !== "string" ||
        !event.title.trim()
      )
        return;
      try {
        const record = await this.#repository.setTitle(thread.id, event.title, {
          ifUnnamed: true,
          source: "native",
        });
        if (record.title !== event.title) return;
        thread.record = record;
        thread.thread.name = record.title;
        await this.#writer.json({
          method: "thread/name/updated",
          params: { threadId: thread.id, threadName: record.title },
        });
      } catch (error) {
        this.#diagnose(error, "External Session title could not be persisted");
      }
      return;
    }
    if (event.type === "session.state.changed") {
      try {
        if (event.state.nativeRef) {
          const nativeRef = thread.record.nativeSessionRef ?? thread.stateObserver.state.nativeRef;
          if (
            nativeRef &&
            (nativeRef.harnessId !== event.state.nativeRef.harnessId ||
              nativeRef.nativeSessionId !== event.state.nativeRef.nativeSessionId)
          ) {
            throw new Error("External Session changed Native identity");
          }
          if (!thread.record.nativeSessionRef && !thread.unsubmittedPrewarm) {
            thread.record = await this.#repository.commitNative(thread.id, event.state.nativeRef);
            await this.#notifyExternalThreadStarted(thread.thread);
          }
        }
        thread.stateObserver.update(event.state);
        if (!thread.unsubmittedPrewarm && !this.#activeConfigurationSelects.has(thread.id)) {
          await this.#persistObservedConfiguration(thread, event.state);
        }
        this.clientEvents.changed(thread.id, "codexhost/thread/configuration/updated");
      } catch (error) {
        thread.persistenceError = error instanceof Error ? error : new Error(errorMessage(error));
        thread.stateObserver.fault(thread.persistenceError);
        this.#diagnose("External Session state could not be persisted");
      }
      return;
    }
    if (event.type === "session.accountCredits.changed") {
      if (this.#externalRuntime.get(thread.id) !== thread) return;
      this.clientEvents.changed(thread.id, THREAD_USAGE_UPDATED_METHOD);
      await this.#writer.json({
        method: THREAD_USAGE_UPDATED_METHOD,
        params: { threadId: thread.id },
      });
      return;
    }
    if (event.type === "session.usage.changed") {
      if (this.#externalRuntime.get(thread.id) !== thread) return;
      this.#externalRuntime.noteUsageChanged(thread, event.usage, {
        ...(event.observedForTurnId ? { observedForTurnId: event.observedForTurnId } : {}),
      });
      if (event.usage === null) {
        thread.usageTurnId = null;
        await this.#notifyThreadUsage(thread);
        return;
      }
      const turnId = event.observedForTurnId
        ? this.#isKnownExternalTurn(thread, event.observedForTurnId)
          ? event.observedForTurnId
          : null
        : (thread.activeTurnId ?? this.#latestCompletedTurnId(thread));
      thread.usageTurnId = turnId;
      if (turnId) {
        await waitForTurnResponse(thread, turnId);
        await this.#writeExternalUsage(thread, turnId);
      }
      await this.#notifyThreadUsage(thread);
      return;
    }
    if (
      event.type === "usage.request" ||
      event.type === "usage.request.timing" ||
      event.type === "usage.history"
    ) {
      if (this.#externalRuntime.get(thread.id) !== thread) return;
      if (event.type === "usage.request.timing") {
        if (!thread.usageMeter.recordRequestTiming(event.timing, event.turnId)) return;
      } else if (event.type === "usage.request") {
        const changed = thread.usageMeter.recordRequest(event.request, thread.activeTurnId);
        // Replayed history is announced once by the following usage.history.
        if (!changed || event.request.historical === true) return;
        this.#externalRuntime.noteUsageRequest(thread);
      } else {
        thread.usageMeter.recordHistory(event.complete);
        this.#externalRuntime.noteUsageHistory(thread, event.complete);
      }
      await this.#notifyThreadUsage(thread);
      return;
    }
    if (event.type === "subagent.transcript.changed") {
      const nativeSubagentId = event.nativeSubagentId;
      const record = await this.#repository.findSubagent(
        thread.id,
        nativeSubagentId,
        thread.record.nativeSessionRef?.nativeSessionId ?? null,
      );
      if (record) await this.#refreshOpenSubagentThread(record.hostThreadId, false);
      return;
    }
    if (event.type === "subagent.state.changed") {
      const nativeSubagentId = event.nativeSubagentId;
      const record = await this.#repository.findSubagent(
        thread.id,
        nativeSubagentId,
        thread.record.nativeSessionRef?.nativeSessionId ?? null,
      );
      if (!record) return;
      const status = event.status === "pending" || event.status === "running" ? "active" : "idle";
      this.#trackRunningSubagent(thread.id, record.hostThreadId, status);
      await this.#setSubagentThreadStatus(record.hostThreadId, status);
      if (!thread.activeTurnId && !this.#threadStatusActive(thread)) {
        await this.#setThreadStatus(thread, { type: "idle" });
      }
      return;
    }
    if (event.type === "session.faulted") {
      await this.#retireSharedQuestions(thread);
      this.#externalSteering.fault(thread.id, new Error(event.error.message));
      thread.stateObserver.fault(new Error(event.error.message));
      this.#externalRuntime.markSessionUnavailable(thread);
      if (this.#externalQueue.pause(thread.id, "outcome-unknown"))
        await this.#publishExternalQueue(thread.id);
      this.#diagnose(`${thread.harnessId} Harness Session faulted: ${event.error.message}`);
      for (const [turnId, { projector }] of [...thread.projectedTurns]) {
        if (turnId === thread.admittingTurnId) continue;
        for (const failure of projector.failureEvents(event.error)) {
          await this.#projectHarnessOutput(thread, { kind: "event", event: failure });
        }
      }
      await this.#retireSubagentsAfterFailure(thread);
      // Idle Threads must not keep a dead Session; the next open restores from disk.
      if (
        !thread.running &&
        !thread.activeTurnId &&
        !thread.admittingTurnId &&
        !this.#hasRunningSubagents(thread.id) &&
        !thread.session.hasBackgroundWork?.()
      ) {
        // Do not await: discard drains this outputTask. Runtime synchronously admits the
        // cleanup to its Thread lifecycle barrier so resolve/refresh cannot bypass it.
        void this.#externalRuntime.discardUnavailableIdle(thread);
      }
      return;
    }

    if (event.type === "interaction.closed") {
      await this.#questions.closeWhere(
        (request) =>
          request.threadId === thread.id && request.nativeInteractionId === event.interactionId,
      );
    }
    await this.#turnProjection.project(thread, event);
  }

  async #materializeSubagent(
    parent: ExternalThread,
    subagent: HostSubagentState,
  ): Promise<HostSubagentState> {
    if (!subagent.nativeSubagentId || !parent.record.nativeSessionRef) return subagent;
    const status =
      subagent.status === "pending" || subagent.status === "running" ? "active" : "idle";
    const record = await this.#repository.materializeSubagent(parent.record, subagent);
    if (!record) return subagent;
    this.#client.noteExternalThread(record.hostThreadId);
    if (this.#subagentThreadStatuses.has(record.hostThreadId)) {
      this.#trackRunningSubagent(parent.id, record.hostThreadId, status);
      await this.#setSubagentThreadStatus(record.hostThreadId, status);
      return { ...subagent, subagentId: record.hostThreadId };
    }
    const thread = externalThreadValue({
      record,
      turns: [],
      sessionId: parent.sessionId,
      running: status === "active",
    });
    this.#subagentThreadStatuses.set(record.hostThreadId, status);
    this.#trackRunningSubagent(parent.id, record.hostThreadId, status);
    await this.#notifyExternalThreadStarted(thread);
    this.#client.clientEvents.relatedThreadsChanged(parent.id, "subagent", record.hostThreadId);
    return { ...subagent, subagentId: record.hostThreadId };
  }

  async #refreshOpenSubagentThread(threadId: string, terminal = true): Promise<void> {
    await this.#desktopRequests.run(threadId, async () => {
      await this.#refreshOpenSubagentThreadBody(threadId, terminal);
    });
  }

  async #refreshOpenSubagentThreadBody(threadId: string, terminal: boolean): Promise<void> {
    const child = this.#externalRuntime.get(threadId);
    if (!child) {
      // Unloaded subagents can still be followed via read-only cold reads on Web.
      this.#client.clientEvents.changed(threadId, "item/updated");
      return;
    }
    const previousItems = new Map(
      child.turns.flatMap((turn) =>
        Array.isArray(turn.items)
          ? turn.items.flatMap((item) =>
              isRecord(item) && typeof item.id === "string"
                ? ([[item.id, JSON.stringify(item)]] as const)
                : [],
            )
          : [],
      ),
    );
    const refreshed = await this.#refreshExternalThread(child);
    if (refreshed) {
      this.#diagnose(refreshed.message);
      return;
    }
    const emittedAtMs = Date.now();
    for (const turn of child.turns) {
      if (typeof turn.id !== "string" || !Array.isArray(turn.items)) continue;
      const changedItems = turn.items.filter(
        (item): item is JsonObject =>
          isRecord(item) &&
          typeof item.id === "string" &&
          previousItems.get(item.id) !== JSON.stringify(item),
      );
      if (changedItems.length > 0) {
        await this.#writer.json({
          method: "turn/started",
          emittedAtMs,
          params: {
            threadId,
            turn: {
              ...turn,
              status: "inProgress",
              completedAt: null,
              durationMs: null,
            },
          },
        });
      }
      for (const item of changedItems) {
        await this.#writer.json({
          method: "item/started",
          emittedAtMs,
          params: {
            threadId,
            turnId: turn.id,
            startedAtMs: emittedAtMs,
            item,
          },
        });
        await this.#writer.json({
          method: "item/completed",
          emittedAtMs,
          params: {
            threadId,
            turnId: turn.id,
            completedAtMs: emittedAtMs,
            item,
          },
        });
      }
      if (terminal) {
        await this.#writer.json({
          method: "turn/completed",
          emittedAtMs,
          params: { threadId, turn },
        });
      }
    }
  }

  #trackRunningSubagent(
    parentThreadId: string,
    childThreadId: string,
    status: "active" | "idle",
  ): void {
    let running = this.#runningSubagentsByParent.get(parentThreadId);
    if (status === "active") {
      if (!running) {
        running = new Set();
        this.#runningSubagentsByParent.set(parentThreadId, running);
      }
      const sizeBefore = running.size;
      running.add(childThreadId);
      if (running.size !== sizeBefore) this.#signalActiveWorkChanged();
      return;
    }
    if (!running) return;
    running.delete(childThreadId);
    if (running.size === 0) this.#runningSubagentsByParent.delete(parentThreadId);
    this.#signalActiveWorkChanged();
  }

  #hasRunningSubagents(parentThreadId: string): boolean {
    return (this.#runningSubagentsByParent.get(parentThreadId)?.size ?? 0) > 0;
  }

  async #isNativeSubagentStillRunning(
    parent: ExternalThread,
    childThreadId: string,
  ): Promise<boolean> {
    const readStatus = this.#externalAdapters.get(parent.harnessId)?.subagents?.readStatus;
    const parentRef = parent.record.nativeSessionRef;
    if (!readStatus || !parentRef) return false;
    const childRecord =
      this.#externalRuntime.get(childThreadId)?.record ??
      (await this.#repository.find(childThreadId).catch(() => null));
    const nativeSubagentId = childRecord?.subagent?.nativeSubagentId;
    if (!nativeSubagentId) return false;
    try {
      const status = await readStatus({
        parent: parentRef,
        nativeSubagentId,
        cwd: childRecord.cwd,
      });
      return status === "running" || status === "pending";
    } catch {
      return false;
    }
  }

  /** Retire every running Subagent of a Thread whose Session died or was replaced. */
  async #retireRunningSubagents(parent: ExternalThread): Promise<void> {
    const running = this.#runningSubagentsByParent.get(parent.id);
    if (!running) return;
    const canReadStatus = Boolean(
      this.#externalAdapters.get(parent.harnessId)?.subagents?.readStatus &&
      parent.record.nativeSessionRef,
    );
    for (const childThreadId of [...running]) {
      this.#trackRunningSubagent(parent.id, childThreadId, "idle");
      const stillRunning = canReadStatus
        ? await this.#isNativeSubagentStillRunning(parent, childThreadId)
        : false;
      if (!stillRunning) {
        await this.#setSubagentThreadStatus(childThreadId, "idle");
      }
    }
  }

  async #retireSubagentsAfterFailure(thread: ExternalThread): Promise<void> {
    // Failure projection can register running Subagents from the Item ledger.
    if (!this.#hasRunningSubagents(thread.id)) return;
    await this.#retireRunningSubagents(thread);
    if (!thread.activeTurnId && !this.#threadStatusActive(thread)) {
      await this.#setThreadStatus(thread, { type: "idle" });
    }
  }

  async #setSubagentThreadStatus(threadId: string, status: "active" | "idle"): Promise<void> {
    const previousStatus = this.#subagentThreadStatuses.get(threadId);
    const child = this.#externalRuntime.get(threadId);
    if (child) {
      child.running = status === "active";
      if (status === "idle") child.historyHydrated = false;
      child.thread = externalThreadValue({
        record: child.record,
        turns: child.turns,
        sessionId: child.sessionId,
        running: child.running,
        activeFlags: this.#activeFlagsForThread(child),
      });
    }
    if (status === "idle" && previousStatus === "active") {
      for (const [index, waitMs] of SUBAGENT_TERMINAL_REFRESH_DELAYS_MS.entries()) {
        if (waitMs > 0) await delay(waitMs);
        await this.#refreshOpenSubagentThread(
          threadId,
          index === SUBAGENT_TERMINAL_REFRESH_DELAYS_MS.length - 1,
        );
      }
    }
    if (previousStatus === status) return;
    this.#subagentThreadStatuses.set(threadId, status);
    this.#signalActiveWorkChanged();
    this.#client.noteExternalThread(threadId);
    await this.#writer.json({
      method: "thread/status/changed",
      emittedAtMs: Date.now(),
      params: {
        threadId,
        status: status === "active" ? { type: "active", activeFlags: [] } : { type: "idle" },
      },
    });
    const parentId =
      child?.record.subagent?.parentHostThreadId ??
      (await this.#repository.find(threadId).catch(() => null))?.subagent?.parentHostThreadId;
    if (parentId) {
      this.#client.clientEvents.relatedThreadsChanged(parentId, "subagent", threadId);
    }
    if (status === "idle") this.#notifyThreadIdle(threadId);
  }

  async #projectApproval(
    thread: ExternalThread,
    interaction: HostApprovalInteraction,
  ): Promise<void> {
    const projection = projectedTurn(thread, interaction.turnId);
    await waitForTurnResponse(thread, interaction.turnId);
    let result: CodexApprovalProjection;
    try {
      result = projection.projector.projectApproval(
        interaction,
        this.#pluginDescriptors.find(({ id }) => id === thread.harnessId)?.name ??
          this.#pluginDescriptors.find(({ id }) => id === thread.harnessId)?.name ??
          thread.harnessId,
      );
    } catch (error) {
      this.#diagnose(error);
      thread.ignoredInteractionIds.add(interaction.interactionId);
      const denied = await this.#denyApproval(thread, interaction);
      if (!denied) thread.ignoredInteractionIds.delete(interaction.interactionId);
      return;
    }
    for (const message of result.messages) await this.#writer.json(message);

    const requestId = this.#allocateApprovalRequestId();
    const pending: PendingDesktopApproval = {
      thread,
      interaction,
      projection: result.approvalRequest,
    };
    this.#pendingDesktopApprovals.set(requestId, pending);
    this.#syncActiveFlagsForThread(thread);
    this.#syncDelegatedThreadActivity(thread);
    try {
      await this.#writer.json({ id: requestId, ...result.approvalRequest.request });
    } catch (error) {
      this.#pendingDesktopApprovals.delete(requestId);
      await this.#denyApproval(thread, interaction);
      throw error;
    }
  }

  async #handleDesktopApprovalResponse(value: JsonValue): Promise<boolean> {
    if (!isRecord(value) || !isHostApprovalRequestId(value.id)) return false;
    const requestId = value.id;
    const pending = this.#pendingDesktopApprovals.get(requestId);
    if (!pending) return true;
    return this.#externalRuntime.idleRelease.runOperation(pending.thread.id, async () => {
      if (
        this.#externalRuntime.get(pending.thread.id) !== pending.thread ||
        this.#externalRuntime.idleRelease.failure(pending.thread)
      )
        return true;
      if (this.#pendingDesktopApprovals.get(requestId) !== pending) return true;
      await this.#resolveDesktopApproval(pending.interaction.interactionId, pending.thread);

      let response: HostApprovalResponse;
      try {
        response =
          "error" in value
            ? pending.projection.denyResponse
            : pending.projection.parseResponse(value.result);
      } catch (error) {
        this.#diagnose(error);
        response = pending.projection.denyResponse;
      }
      const result = await pending.thread.session.execute({
        type: "interaction.respond",
        interactionId: pending.interaction.interactionId,
        response,
      });
      if (!result.ok && result.error.code !== "invalidState") {
        this.#diagnose(`Approval response failed: ${result.error.message}`);
        const cancelled = await pending.thread.session.execute({
          type: "turn.cancel",
          turnId: pending.interaction.turnId,
        });
        if (!cancelled.ok && cancelled.error.code !== "invalidState") {
          this.#diagnose(`Approval fail-closed cancellation failed: ${cancelled.error.message}`);
        }
      }
      return true;
    });
  }

  async #denyApproval(
    thread: ExternalThread,
    interaction: HostApprovalInteraction,
  ): Promise<boolean> {
    const denyActions = interaction.actions.filter(({ effect }) => effect === "deny");
    if (denyActions.length !== 1) {
      const cancelled = await thread.session.execute({
        type: "turn.cancel",
        turnId: interaction.turnId,
      });
      if (!cancelled.ok) {
        this.#diagnose(`Unsupported Approval cancellation failed: ${cancelled.error.message}`);
      }
      return cancelled.ok;
    }
    const action = denyActions[0];
    if (!action) return false;
    const denied = await thread.session.execute({
      type: "interaction.respond",
      interactionId: interaction.interactionId,
      response: { type: "approval", actionId: action.id },
    });
    if (!denied.ok) {
      this.#diagnose(`Unsupported Approval denial failed: ${denied.error.message}`);
    }
    return denied.ok;
  }

  async #resolveThreadInteractions(thread: ExternalThread): Promise<void> {
    for (const pending of [...this.#pendingDesktopApprovals.values()]) {
      if (pending.thread === thread)
        await this.#resolveDesktopApproval(pending.interaction.interactionId, thread);
    }
    let retiredShared = false;
    for (const [requestId, pending] of [...this.#pendingDesktopQuestions.entries()]) {
      if (pending.thread !== thread) continue;
      if (pending.shared) {
        if (pending.timeout) clearTimeout(pending.timeout);
        this.#pendingDesktopQuestions.delete(requestId);
        retiredShared = true;
      } else {
        await this.#resolveDesktopQuestion(pending.interaction.interactionId, thread);
      }
    }
    if (retiredShared) await this.#notifySharedQuestionsChanged(thread, false);
    await this.#questions.closeWhere((request) => request.threadId === thread.id);
    this.#syncActiveFlagsForThread(thread);
    this.#syncDelegatedThreadActivity(thread);
  }

  async #resolveDesktopApproval(
    interactionId: HostInteractionId,
    thread: ExternalThread,
  ): Promise<void> {
    for (const [requestId, pending] of this.#pendingDesktopApprovals) {
      if (pending.thread !== thread || pending.interaction.interactionId !== interactionId)
        continue;
      this.#pendingDesktopApprovals.delete(requestId);
      this.#syncActiveFlagsForThread(pending.thread);
      this.#syncDelegatedThreadActivity(pending.thread);
      await this.#writer.json({
        method: "serverRequest/resolved",
        params: { threadId: pending.thread.id, requestId },
      });
    }
  }

  #allocateApprovalRequestId(): HostApprovalRequestId {
    if (this.#nextApprovalRequestId < HOST_APPROVAL_REQUEST_ID_MIN) {
      throw new Error("Host Approval Request ID namespace is exhausted");
    }
    const requestId = this.#nextApprovalRequestId;
    this.#nextApprovalRequestId -= 1;
    return requestId;
  }

  async #retireSharedQuestions(
    thread: ExternalThread,
    turnId?: HostTurnId,
    preserveDetached = false,
    syncStatus = false,
  ): Promise<void> {
    let retired = false;
    for (const [requestId, pending] of [...this.#pendingDesktopQuestions.entries()]) {
      if (
        pending.shared &&
        pending.thread === thread &&
        (turnId === undefined || pending.interaction.turnId === turnId)
      ) {
        if (
          preserveDetached &&
          turnId !== undefined &&
          this.#hasOpenDetachedQuestionOwner(thread, pending.interaction)
        )
          continue;
        if (pending.timeout) clearTimeout(pending.timeout);
        this.#pendingDesktopQuestions.delete(requestId);
        retired = true;
      }
    }
    if (retired) {
      this.#syncDelegatedThreadActivity(thread);
      await this.#notifySharedQuestionsChanged(thread, syncStatus);
    }
  }

  async #closeTurnQuestions(
    thread: ExternalThread,
    turnId: HostTurnId,
    preserveDetached: boolean,
  ): Promise<void> {
    await this.#questions.closeWhere((request) => {
      if (request.threadId !== thread.id || request.turnId !== turnId) return false;
      const interaction = request.client?.interaction;
      return !(
        preserveDetached &&
        interaction &&
        this.#hasOpenDetachedQuestionOwner(thread, interaction)
      );
    });
    this.#syncActiveFlagsForThread(thread);
    this.#syncDelegatedThreadActivity(thread);
  }

  #hasOpenDetachedQuestionOwner(
    thread: ExternalThread,
    interaction: Pick<HostQuestionInteraction, "turnId" | "itemId">,
  ): boolean {
    if (!interaction.itemId) return false;
    return (
      thread.projectedTurns
        .get(interaction.turnId)
        ?.projector.hasOpenDetachedTool(interaction.itemId) ?? false
    );
  }

  #pendingSharedQuestionsForThread(thread: ExternalThread): PendingDesktopQuestion[] {
    if (thread.sessionUnavailable || this.#externalRuntime.idleRelease.failure(thread)) return [];
    const now = Date.now();
    return [...this.#pendingDesktopQuestions.values()].filter(
      (pending) =>
        pending.shared &&
        pending.thread === thread &&
        (pending.interaction.turnId === thread.activeTurnId ||
          this.#hasOpenDetachedQuestionOwner(thread, pending.interaction)) &&
        (!Number.isFinite(Date.parse(pending.interaction.expiresAt ?? "")) ||
          Date.parse(pending.interaction.expiresAt ?? "") > now),
    );
  }

  #activeFlagsForThread(thread: ExternalThread): ExternalThreadActiveFlag[] {
    const flags = new Set<ExternalThreadActiveFlag>();
    if ([...this.#pendingDesktopApprovals.values()].some((pending) => pending.thread === thread))
      flags.add("waitingOnApproval");
    if (
      this.#pendingSharedQuestionsForThread(thread).length > 0 ||
      [...this.#pendingDesktopQuestions.values()].some((pending) => pending.thread === thread) ||
      this.#questions.read(thread.id).length > 0
    )
      flags.add("waitingOnUserInput");
    return [...flags];
  }

  #sharedQuestionsUpdatedPayload(thread: ExternalThread) {
    const title =
      (typeof thread.thread.name === "string" && thread.thread.name.trim()) ||
      thread.record.title?.trim() ||
      undefined;
    return threadQuestionsUpdatedParamsSchema.parse({
      threadId: thread.id,
      ...(title ? { threadTitle: title } : {}),
      questions: this.#pendingSharedQuestionsForThread(thread).map((pending) =>
        summarizeSharedQuestion(pending.interaction),
      ),
    });
  }

  async #notifySharedQuestionsChanged(thread: ExternalThread, syncStatus = true): Promise<void> {
    this.clientEvents.changed(thread.id, THREAD_QUESTIONS_UPDATED_METHOD);
    const payload = this.#sharedQuestionsUpdatedPayload(thread);
    try {
      await this.#writer.json({
        method: THREAD_QUESTIONS_UPDATED_METHOD,
        params: jsonValueSchema.parse(payload),
      });
      if (!syncStatus || !this.#threadStatusActive(thread)) return;
      // Recompute flags after awaiting writer backpressure so an expired/retired question
      // cannot re-apply a stale waitingOnUserInput flag.
      const nextFlags = this.#activeFlagsForThread(thread);
      const currentStatus = thread.thread.status;
      const currentFlags =
        isRecord(currentStatus) &&
        currentStatus.type === "active" &&
        Array.isArray(currentStatus.activeFlags)
          ? currentStatus.activeFlags
          : null;
      if (
        !currentFlags ||
        currentFlags.length !== nextFlags.length ||
        currentFlags.some((flag, index) => flag !== nextFlags[index])
      ) {
        await this.#setThreadStatus(thread, { type: "active", activeFlags: nextFlags });
      }
    } catch (error) {
      // Desktop alert/status delivery is best-effort and must not fail accepted answers
      // or block expiry cancellation when the Desktop stdout stream has closed.
      this.#diagnose(error);
    }
  }

  async #handleSharedQuestionsPending(request: JsonRpcRequest): Promise<void> {
    const parsed = threadQuestionsPendingParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid pending Questions params"));
      return;
    }
    const threads = [];
    const seenThreadIds = new Set<string>();
    for (const thread of this.#externalRuntime.values()) {
      const payload = this.#sharedQuestionsUpdatedPayload(thread);
      if (payload.questions.length > 0) {
        threads.push(payload);
        seenThreadIds.add(payload.threadId);
      }
    }
    if (this.#options.sharedThreads) {
      try {
        for (const peerEntry of await this.#options.sharedThreads.pendingSharedQuestions()) {
          if (peerEntry.questions.length > 0 && !seenThreadIds.has(peerEntry.threadId)) {
            threads.push(peerEntry);
            seenThreadIds.add(peerEntry.threadId);
          }
        }
      } catch (error) {
        this.#diagnose(error);
        await this.#writer.json(
          rpcError(request, -32081, "Shared pending Questions snapshot is unavailable"),
        );
        return;
      }
    }
    await this.#writer.json(rpcEnvelope(request, { result: jsonValueSchema.parse({ threads }) }));
  }

  async #handleSharedQuestionRequest(request: JsonRpcRequest): Promise<void> {
    const responding = request.method === THREAD_QUESTION_RESPOND_METHOD;
    const parsed = (
      responding ? threadQuestionRespondParamsSchema : threadQuestionsListParamsSchema
    ).safeParse(request.params);
    if (!parsed.success) {
      await this.#writer.json(rpcError(request, -32602, "Invalid Question params"));
      return;
    }
    const { threadId } = parsed.data;
    const thread = this.#externalRuntime.get(threadId);
    const pendingQuestions = () => (thread ? this.#pendingSharedQuestionsForThread(thread) : []);
    if (!responding) {
      const questions = pendingQuestions().map((pending) => sharedQuestion(pending.interaction));
      await this.#writer.json(
        rpcEnvelope(request, { result: jsonValueSchema.parse({ questions }) }),
      );
      return;
    }
    const params = threadQuestionRespondParamsSchema.parse(parsed.data);
    try {
      await this.#respondSharedQuestion(params);
      await this.#writer.json(rpcEnvelope(request, { result: { accepted: true } }));
    } catch (error) {
      await this.#writer.json(rpcError(request, -32602, errorMessage(error)));
    }
  }

  async #respondSharedQuestion(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly interactionId: string;
    readonly answers: Record<string, string[]>;
    readonly cancelled: boolean;
  }): Promise<void> {
    const { threadId } = params;
    const thread = this.#externalRuntime.get(threadId);
    const pendingQuestions = () => (thread ? this.#pendingSharedQuestionsForThread(thread) : []);
    await this.#externalRuntime.idleRelease.runOperation(threadId, async () => {
      const pending = pendingQuestions().find(
        ({ interaction }) =>
          interaction.interactionId === params.interactionId &&
          interaction.turnId === params.turnId,
      );
      if (
        !thread ||
        this.#externalRuntime.get(threadId) !== thread ||
        thread.sessionUnavailable ||
        this.#externalRuntime.idleRelease.failure(thread) ||
        !pending ||
        pending.responding
      ) {
        throw new Error("Question is no longer pending on this Thread and Turn");
      }
      const response = {
        type: "question" as const,
        answers: params.answers,
        cancelled: params.cancelled,
      };
      validateSharedQuestionResponse(pending.interaction, response);
      pending.responding = true;
      let result;
      try {
        result = await thread.session.execute({
          type: "interaction.respond",
          interactionId: pending.interaction.interactionId,
          response,
        });
      } catch (error) {
        // Delivery is ambiguous; never permit a second write of the same answer.
        await this.#retireDesktopQuestion(pending.interaction.interactionId, thread);
        throw error;
      }
      if (!result.ok) {
        pending.responding = false;
        if (result.error.code === "invalidState")
          await this.#retireDesktopQuestion(pending.interaction.interactionId, thread);
        throw new Error(result.error.message);
      }
      await this.#retireDesktopQuestion(pending.interaction.interactionId, thread);
      if (!response.cancelled) {
        this.#recordLocalGroupQuestionAnswer({
          threadId: thread.id,
          requestId: pending.interaction.interactionId,
          turnId: pending.interaction.turnId,
          allowSticky: false,
          items: extractHostQuestionAnswerItems(pending.interaction, response),
        });
      }
    });
  }

  async #projectQuestion(
    thread: ExternalThread,
    interaction: HostQuestionInteraction,
  ): Promise<void> {
    const projection = projectedTurn(thread, interaction.turnId);
    await waitForTurnResponse(thread, interaction.turnId);
    let result: CodexQuestionProjection;
    const shared = usesSharedQuestionCard(interaction);
    try {
      if (shared) sharedQuestion(interaction);
      result = projection.projector.projectQuestion(
        interaction,
        hostItemIdSchema.parse(randomUUID()),
      );
    } catch (error) {
      this.#diagnose(error);
      thread.ignoredInteractionIds.add(interaction.interactionId);
      const cancelled = await thread.session.execute({
        type: "interaction.respond",
        interactionId: interaction.interactionId,
        response: { type: "question", answers: {}, cancelled: true },
      });
      if (!cancelled.ok) {
        thread.ignoredInteractionIds.delete(interaction.interactionId);
        this.#diagnose(`Unsupported Question cancellation failed: ${cancelled.error.message}`);
      }
      return;
    }
    for (const message of result.messages) await this.#writer.json(message);

    const requestId = this.#allocateQuestionRequestId();
    if (shared) {
      const expiresAtMs = interaction.expiresAt ? Date.parse(interaction.expiresAt) : Number.NaN;
      const timeoutMs = Number.isFinite(expiresAtMs) ? Math.max(0, expiresAtMs - Date.now()) : null;
      const pending: PendingDesktopQuestion = {
        shared,
        responding: false,
        thread,
        interaction,
        projection: result.questionRequest,
        timeout: null,
      };
      if (timeoutMs !== null) {
        pending.timeout = setTimeout(() => {
          void this.#cancelExpiredQuestion(requestId).catch((error) => this.#diagnose(error));
        }, timeoutMs);
      }
      this.#pendingDesktopQuestions.set(requestId, pending);
      this.#syncActiveFlagsForThread(thread);
      this.#syncDelegatedThreadActivity(thread);
      // Shared questions have one owner/surface; never also publish a native single-choice card.
      await this.#notifySharedQuestionsChanged(thread, true);
      return;
    }
    this.#questions.register({
      requestId,
      threadId: thread.id,
      harnessId: thread.harnessId,
      turnId: interaction.turnId,
      nativeInteractionId: interaction.interactionId,
      client: { thread, interaction, projection: result.questionRequest },
      ...(interaction.expiresAt ? { expiresAt: interaction.expiresAt } : {}),
      request: result.questionRequest.request.params as JsonObject,
      respond: async (reply) => {
        if (
          this.#externalRuntime.get(thread.id) !== thread ||
          this.#externalRuntime.idleRelease.failure(thread)
        ) {
          throw new DelegationControlError(
            "QUESTION_NOT_PENDING",
            "Question Thread is no longer active",
          );
        }
        let response;
        try {
          response =
            "error" in reply
              ? { type: "question" as const, answers: {}, cancelled: true as const }
              : result.questionRequest.parseResponse(reply.result);
        } catch (error) {
          this.#diagnose(error);
          response = { type: "question" as const, answers: {}, cancelled: true as const };
        }
        const submitted = await thread.session.execute({
          type: "interaction.respond",
          interactionId: interaction.interactionId,
          response,
        });
        if (submitted.ok) {
          if (!response.cancelled) {
            this.#recordLocalGroupQuestionAnswer({
              threadId: thread.id,
              requestId,
              turnId: interaction.turnId,
              allowSticky: false,
              items: extractHostQuestionAnswerItems(interaction, response),
            });
          }
          return;
        }
        const code =
          submitted.error.code === "invalidState"
            ? "QUESTION_NOT_PENDING"
            : submitted.error.code === "invalidRequest"
              ? "INVALID_ARGUMENT"
              : "DELEGATION_FAILED";
        throw new DelegationControlError(code, submitted.error.message);
      },
    });
    this.#syncActiveFlagsForThread(thread);
    this.#syncDelegatedThreadActivity(thread);
    try {
      await this.#writer.json({ id: requestId, ...result.questionRequest.request });
    } catch (error) {
      await this.#questions.close(requestId, false);
      await thread.session
        .execute({
          type: "interaction.respond",
          interactionId: interaction.interactionId,
          response: { type: "question", answers: {}, cancelled: true },
        })
        .catch(() => undefined);
      throw error;
    }
  }

  async #handleDesktopQuestionResponse(value: JsonValue, fromClient = false): Promise<boolean> {
    if (!isRecord(value) || !isHostQuestionRequestId(value.id)) return false;
    const requestId = value.id;
    const pending = this.#pendingDesktopQuestions.get(requestId);
    if (!pending) return true;
    if (pending.shared) {
      if (!fromClient) return true;
      const response = pending.projection.parseResponse(value.result);
      await this.#respondSharedQuestion({
        threadId: pending.thread.id,
        turnId: pending.interaction.turnId,
        interactionId: pending.interaction.interactionId,
        answers: response.answers,
        cancelled: response.cancelled === true,
      });
      return true;
    }
    return this.#externalRuntime.idleRelease.runOperation(pending.thread.id, async () => {
      if (
        this.#externalRuntime.get(pending.thread.id) !== pending.thread ||
        this.#externalRuntime.idleRelease.failure(pending.thread)
      )
        return true;
      if (this.#pendingDesktopQuestions.get(requestId) !== pending) return true;
      await this.#resolveDesktopQuestion(pending.interaction.interactionId, pending.thread);
      if (pending.timeout) clearTimeout(pending.timeout);

      let response;
      try {
        response =
          "error" in value
            ? { type: "question" as const, answers: {}, cancelled: true as const }
            : pending.projection.parseResponse(value.result);
      } catch (error) {
        this.#diagnose(error);
        response = { type: "question" as const, answers: {}, cancelled: true as const };
      }
      const result = await pending.thread.session.execute({
        type: "interaction.respond",
        interactionId: pending.interaction.interactionId,
        response,
      });
      if (!result.ok && result.error.code !== "invalidState") {
        this.#diagnose(`Question response failed: ${result.error.message}`);
      }
      return true;
    });
  }

  async #cancelExpiredQuestion(requestId: HostQuestionRequestId): Promise<void> {
    const pending = this.#pendingDesktopQuestions.get(requestId);
    if (!pending) return;
    await this.#externalRuntime.idleRelease.runOperation(pending.thread.id, async () => {
      if (this.#pendingDesktopQuestions.get(requestId) !== pending) return;
      if (
        this.#externalRuntime.get(pending.thread.id) !== pending.thread ||
        this.#externalRuntime.idleRelease.failure(pending.thread)
      )
        return;
      await this.#resolveDesktopQuestion(pending.interaction.interactionId, pending.thread);
      if (pending.responding) return;
      const result = await pending.thread.session.execute({
        type: "interaction.respond",
        interactionId: pending.interaction.interactionId,
        response: { type: "question", answers: {}, cancelled: true },
      });
      if (!result.ok && result.error.code !== "invalidState") {
        this.#diagnose(`Question expiry failed: ${result.error.message}`);
      }
    });
  }

  async #retireDesktopQuestion(
    interactionId: HostInteractionId,
    thread: ExternalThread,
  ): Promise<void> {
    let retiredShared = false;
    for (const [requestId, pending] of this.#pendingDesktopQuestions) {
      if (pending.thread !== thread || pending.interaction.interactionId !== interactionId)
        continue;
      if (pending.timeout) clearTimeout(pending.timeout);
      this.#pendingDesktopQuestions.delete(requestId);
      if (pending.shared) retiredShared = true;
    }
    if (retiredShared) await this.#notifySharedQuestionsChanged(thread, true);
  }

  async #resolveDesktopQuestion(
    interactionId: HostInteractionId,
    thread: ExternalThread,
  ): Promise<void> {
    let resolvedShared = false;
    for (const [requestId, pending] of this.#pendingDesktopQuestions) {
      if (pending.thread !== thread || pending.interaction.interactionId !== interactionId)
        continue;
      if (pending.timeout) clearTimeout(pending.timeout);
      this.#pendingDesktopQuestions.delete(requestId);
      if (pending.shared) {
        resolvedShared = true;
        continue;
      }
      await this.#writer.json({
        method: "serverRequest/resolved",
        params: { threadId: pending.thread.id, requestId },
      });
    }
    if (resolvedShared) {
      this.#syncDelegatedThreadActivity(thread);
      await this.#notifySharedQuestionsChanged(thread, true);
    } else {
      this.#syncActiveFlagsForThread(thread);
      this.#syncDelegatedThreadActivity(thread);
    }
  }

  #allocateQuestionRequestId(): HostQuestionRequestId {
    if (this.#nextQuestionRequestId < HOST_QUESTION_REQUEST_ID_MIN) {
      throw new Error("Host Question Request ID namespace is exhausted");
    }
    const requestId = this.#nextQuestionRequestId;
    this.#nextQuestionRequestId -= 1;
    return requestId;
  }

  async #setThreadStatus(thread: ExternalThread, status: ExternalThreadStatus): Promise<void> {
    const effective: ExternalThreadStatus =
      status.type === "active"
        ? {
            type: "active",
            activeFlags: [
              ...new Set([...status.activeFlags, ...this.#activeFlagsForThread(thread)]),
            ],
          }
        : status;
    thread.thread.status = effective;
    this.#syncDelegatedThreadActivity(thread);
    await this.#writer.json({
      method: "thread/status/changed",
      emittedAtMs: Date.now(),
      params: { threadId: thread.id, status: effective },
    });
    if (effective.type === "idle") this.#notifyThreadIdle(thread.id);
  }

  #latestCompletedTurnId(thread: ExternalThread): HostTurnId | null {
    const parsed = hostTurnIdSchema.safeParse(thread.turns.at(-1)?.id);
    return parsed.success ? parsed.data : null;
  }

  #isKnownExternalTurn(thread: ExternalThread, turnId: HostTurnId): boolean {
    return thread.projectedTurns.has(turnId) || thread.turns.some((turn) => turn.id === turnId);
  }

  /** Native snapshot plus Host-derived metering; metering faults never hide native fields. */
  async #threadUsage(thread: ExternalThread): Promise<HostUsage | null> {
    try {
      const usage = deriveExternalThreadUsage(thread, await this.#modelPrices.lookup());
      // An unpriced model may have been listed since the price table was fetched.
      if (usage?.unpricedModels?.length) this.#modelPrices.missing();
      return usage;
    } catch (error) {
      this.#diagnose(error);
      return nativeUsageForPublication(thread.latestUsage);
    }
  }

  #usageNotificationTargets(ids: Iterable<string>): Promise<string[]> {
    return collectHostUsageNotificationTargets(ids, this.#observedSessionUsage, this.#repository);
  }

  async #notifyThreadUsage(thread: ExternalThread): Promise<void> {
    for (const threadId of await this.#usageNotificationTargets([thread.id]))
      await this.#writer.json({ method: THREAD_USAGE_UPDATED_METHOD, params: { threadId } });
  }

  /** Host-observed Turn timing; returns true when a derived metric changed. */
  #meterTurnTiming(thread: ExternalThread, event: HostEvent): boolean {
    if (this.#externalRuntime.get(thread.id) !== thread) return false;
    return thread.usageMeter.observeTurn(event);
  }

  /** On reconnect Desktop needs the active plan again. Only persistent plans outlive a Turn. */
  async #replayExternalPlan(thread: ExternalThread): Promise<void> {
    if (
      thread.session.capabilities.persistentPlan !== true &&
      (!thread.activeTurnId || thread.livePlan?.turnId !== thread.activeTurnId)
    )
      return;
    const update = thread.livePlan
      ? { method: "turn/plan/updated", params: thread.livePlan }
      : historicalPlanUpdate(
          thread.id,
          ownTurns(thread.record, thread.turns),
          thread.historicalPlans,
        );
    if (update) await this.#writer.json(update);
  }

  async #replayExternalUsage(thread: ExternalThread): Promise<void> {
    const latestTurnId = this.#latestCompletedTurnId(thread);
    if (!latestTurnId || !thread.latestUsage) return;
    thread.usageTurnId = latestTurnId;
    await this.#writeExternalUsage(thread, latestTurnId);
  }

  async #writeExternalUsage(thread: ExternalThread, turnId: HostTurnId): Promise<void> {
    const usage = thread.latestUsage;
    if (!usage || this.#externalRuntime.get(thread.id) !== thread) return;
    const projection = projectCodexThreadUsage({ threadId: thread.id, turnId, usage });
    if (!projection) return;
    await waitForTurnResponse(thread, turnId);
    if (
      this.#externalRuntime.get(thread.id) !== thread ||
      thread.latestUsage !== usage ||
      thread.usageTurnId !== turnId
    ) {
      return;
    }
    await this.#writer.json(projection);
  }

  #dispatchDesktopRequest(run: () => Promise<void>, threadId?: string): void {
    try {
      const task = threadId ? this.#externalRuntime.idleRelease.runOperation(threadId, run) : run();
      void task.catch((error) => this.#diagnose(error));
    } catch (error) {
      this.#diagnose(error);
    }
  }

  #diagnose(error: unknown, context?: string): void {
    this.#options.diagnosticOutput.write(
      `codexhost Host Runtime: ${formatHostDiagnostic(error, context)}\n`,
    );
  }
}
