import {
  HARNESS_PREFERENCES_UPDATED_EVENT,
  rendererHarnessPreferences,
} from "./renderer-harness-preferences.js";
import { createRemoteConnectionsControl } from "./remote-connections-control.js";
import { installRendererQuestions } from "./renderer-questions.js";
import { installRendererQuestionAlerts } from "./renderer-question-alerts.js";
import {
  readNativeManagerThreadRunning,
  readRendererThreadRunning,
} from "./renderer-thread-running.js";
import { isOrbitComposer, orbitComposerKind } from "./renderer-composer-kind.js";
import { handleRemoteConnectionsRequest } from "./remote-connections-request.js";
import {
  GROUPS_LIST_METHOD,
  THREAD_TREE_ATTACH_METHOD,
  ROLES_AVATAR_METHOD,
  ROLES_LIST_METHOD,
  catalogModelForRef,
  harnessModelRefFromKey,
  parseRoleModelRef,
  sameHarnessModelRef,
  decodeHarnessPluginRoute,
  harnessIdSchema,
  permissionModeFixedAtCreate,
  type GroupsListResult,
  type HarnessCommandDescriptor,
  type HarnessEnablementGetResult,
  type HarnessInspection,
  type HarnessPluginDescriptor,
  type HarnessModelCatalog,
  type HarnessModelRef,
  type HarnessModelSelectionState,
  type HarnessPermissionModeCatalog,
  type HarnessPermissionModeId,
  type HarnessPermissionModeScope,
  type HarnessThinkingOptionId,
  type HostThreadId,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type AgentRole,
  type ThreadInspection,
  type ThreadRoleSnapshot,
  type ThreadUsageInspection,
  type ThreadUsageSnapshot,
  type CodexhostError,
} from "@codexhost/shared-contracts";

import {
  DEFAULT_RENDERER_AGENTS,
  DraftAgentController,
  isPickerAgentSelectable,
  type PickerAgentAvailability,
  type ComposerAgentPhase,
  type ExternalRendererAgent,
  type RendererAgent,
  type RendererAgentAvailability,
} from "./agent-selection-state.js";
import {
  CODEX_COMPOSER_SELECTOR,
  EDITOR_SELECTOR,
  composerForEditor,
  composerForElement,
  composerButtonsWithin,
  disposeComposerAgentControl,
  refreshSendButton,
  editorForElement,
  eventElement,
  isComposerInputIntent,
  isComposerSubmissionKey,
  mountComposerAgentControl,
  reconcileComposerNativeControls,
  renderComposerAgentControl,
  sendButtonWithin,
  type ComposerAgentControl,
  type ExternalModelControlView,
  type ExternalPermissionModeControlView,
} from "./renderer-composer-dom.js";
import {
  hasNativeComposerRequest,
  NATIVE_COMPOSER_REQUEST_ATTRIBUTES,
} from "./renderer-composer-request.js";
import {
  rendererHarnessMessages,
  rendererLiveCommandsPendingNotice,
} from "./renderer-harness-localization.js";
import {
  installReasoningTranscriptSoftWrap,
  TRANSCRIPT_ITEM_SELECTOR,
} from "./renderer-transcript-dom.js";
import { installReasoningTranscriptLiveOutput } from "./renderer-reasoning-live-output.js";
import { RendererCodexAccountState } from "./renderer-codex-account-state.js";
import {
  createRendererCodexUsageGate,
  type RendererCodexUsageGate,
  type RendererCodexUsageGateStatus,
} from "./renderer-codex-usage-gate.js";
import {
  createRendererNativeProviderUsageBanner,
  type RendererNativeProviderUsageBanner,
} from "./renderer-native-provider-usage-banner.js";
import {
  createRendererNativeDraftWorkspaceStore,
  createRendererNativeInferenceRoute,
  type RendererNativeDraftComposer,
  type RendererNativeInferenceRoute,
} from "./renderer-native-inference-route.js";
import {
  decodeAntigravityTransportModelId,
  decodeClaudeTransportModelId,
  decodeDeepSeekHarnessTransportModelId,
  decodeGrokTransportModelId,
  decodeOmpTransportModelId,
  decodeOpenCodeTransportModelId,
  decodePiTransportModelId,
  findComposerModelTarget,
  threadIdFromComposerModelTarget,
  waitForRendererDraftPrewarmPolicy,
  type ApplyRendererDraftAgent,
  type LockedComposerSelection,
  type RendererAdapterStatus,
} from "./versioned-renderer-adapter.js";
import type { RendererModelClient } from "./renderer-model-client.js";
import { RendererMethodUnavailableError } from "./renderer-request-sender.js";
import { thinkingOptionsForModel } from "./renderer-model-picker.js";
import { readClaudePermissionModePreference } from "./renderer-permission-mode-preference.js";
import { isPermissionModeControlReady } from "./renderer-permission-mode-picker.js";
import {
  readNewThreadAgentPreference,
  rendererNewThreadPreferenceStorage,
  readNewThreadExternalConfigurationPreference,
  writeNewThreadAgentPreference,
  writeNewThreadExternalConfigurationPreference,
} from "./renderer-new-thread-preference.js";
import {
  installRendererSidebarAgentIcons,
  BrowserSidebarAgentIconDom,
  SIDEBAR_THREAD_ROW_SELECTOR,
  type SidebarThreadRole,
} from "./renderer-sidebar-agent-icons.js";
import {
  rendererHarnessCommandExecutesDirectly,
  routeRendererHarnessCommandSelection,
} from "./renderer-harness-command-claim.js";
import { installRendererSettingsLifecycle } from "./renderer-settings-lifecycle.js";
import {
  installDesktopSurfacesLifecycle,
  type DesktopSurfacesLifecycleControl,
} from "./desktop-surfaces-lifecycle.js";
import type { PickerSettingsEntry } from "./renderer-agent-picker.js";
import { rendererSettingsMessages } from "./settings/localization.js";
import { installRendererSidebarThreadState } from "./renderer-sidebar-thread-state.js";
import { createRendererUsageStatisticsSource } from "./renderer-usage-statistics-source.js";
import { createRendererSkillLibrary, type RendererSkillContext } from "./renderer-skill-library.js";
import { installRendererSkillReferences } from "./renderer-skill-reference.js";
import {
  publishBuiltinRoleAvatars,
  resolveBuiltinRoleAvatarUrl,
} from "./renderer-builtin-role-avatars.js";
import { isSafeRoleAvatarDataUrl } from "./renderer-delegation-role-mention.js";
import {
  DELEGATION_MENTION_MENU_SELECTOR,
  DELEGATION_MENTION_STYLE_SELECTOR,
  installRendererDelegationMention,
  type RendererDelegationMentionControl,
} from "./renderer-delegation-mention.js";
import { compatibleRendererPluginPresentation, rendererAgentLabel } from "./renderer-agent-icon.js";
import {
  createNativeScheduleWorkspaceThread,
  findScopedDraftModelBinding,
  isNativeProjectThreadCreator,
  seedScopedDraftRoleSettings,
  type ScopedDraftRoleSettings,
} from "@codexhost/desktop-control/renderer-bindings";
import { loadCodexNativeServices } from "./codex-native-services.js";
import { createDesktopThreadUnreadWatcher } from "./codex-thread-unread.js";
import {
  loadSidebarCatalog,
  sidebarCatalogForWindow,
  reconcileRemoteSidebarThread,
  observeRemoteSidebarClosures,
} from "./remote-sidebar-history.js";
import {
  codexPagePath,
  openCodexDraft,
  openCodexSchedules,
  openCodexThread,
} from "./codex-schedule-navigation.js";
import {
  createDesktopGroupsRelay,
  createDesktopTreeRelay,
  openLocalExtensionThread,
} from "./desktop-extension-api.js";
import { installDesktopExtensionHost } from "./desktop-extension-host.js";
import { createDesktopExtensionWidgetHost } from "./desktop-extension-widget-host.js";
import { openRendererThread } from "./renderer-fork-control.js";
import {
  checkingCodexSnapshot,
  codexSnapshotFromStatus,
  inspectCodexConnection,
} from "./codex-connection-status.js";
import type {
  RendererConnectionCodexSnapshot,
  RendererConnectionDiagnostics,
  RendererConnectionSnapshot,
} from "./settings/pages.js";

export async function openLocalDesktopThread(
  threadId: HostThreadId,
  signal: AbortSignal,
  openNative: (threadId: string, signal: AbortSignal) => Promise<void> = (id, abortSignal) =>
    openCodexThread(id, abortSignal, window),
  openFallback: (
    threadId: HostThreadId,
    options: { hostId: string; signal: AbortSignal },
  ) => Promise<void> = openRendererThread,
): Promise<void> {
  signal.throwIfAborted();
  try {
    await openNative(threadId, signal);
    return;
  } catch (error) {
    if (signal.aborted) throw error;
  }
  await openFallback(threadId, { hostId: "local", signal });
}

const EMPTY_PLUGINS: readonly HarnessPluginDescriptor[] = [];
type HarnessAvailability = Partial<Record<ExternalRendererAgent, RendererAgentAvailability>>;
type HarnessAvailabilityErrors = Partial<Record<ExternalRendererAgent, CodexhostError | undefined>>;
type HarnessWebUiAvailability = Record<ExternalRendererAgent, boolean>;

function isRetryableHarnessAvailability(
  availability: RendererAgentAvailability | undefined,
  error: CodexhostError | undefined,
): boolean {
  return (
    availability !== undefined &&
    availability !== "ready" &&
    availability !== "notInstalled" &&
    error?.retryable === true
  );
}

export function retryableHarnessAvailabilityAgents(
  availability: HarnessAvailability,
  errors: HarnessAvailabilityErrors,
): ExternalRendererAgent[] {
  return Object.keys(availability).filter((agent) =>
    isRetryableHarnessAvailability(availability[agent], errors[agent]),
  );
}

export function passiveHarnessAvailabilityAgents(
  availability: HarnessAvailability,
  errors: HarnessAvailabilityErrors,
): ExternalRendererAgent[] {
  return Object.keys(availability).filter(
    (agent) =>
      availability[agent] === "checking" ||
      isRetryableHarnessAvailability(availability[agent], errors[agent]),
  );
}

/** Last known availability stays visible while inspect or retry is in flight. */
export function harnessAvailabilityDuringInspect(
  current: RendererAgentAvailability | undefined,
): RendererAgentAvailability {
  return current ?? "checking";
}

export function shouldRefreshCodexAccountsForAdapterState(
  state: RendererAdapterStatus["state"],
): boolean {
  return state === "ready";
}

export { resolveCurrentCodexAccountId } from "./renderer-codex-account-state.js";

interface HostHarnessAvailabilityState {
  plugins: readonly HarnessPluginDescriptor[] | null;
  directoryClient: RendererModelClient | null;
  directoryError?: Error;
  enablement?: HarnessEnablementGetResult;
  queuedDirectory?: { client: RendererModelClient; promise: Promise<void> };
  changedDirectoryIds: Map<string, symbol>;
  codex: RendererConnectionCodexSnapshot | null;
  codexRequest: Promise<void> | null;
  codexAccounts: RendererCodexAccountState | null;
  availability: HarnessAvailability;
  errors: HarnessAvailabilityErrors;
  webUi: HarnessWebUiAvailability;
  requestGeneration: number;
  request: {
    client: RendererModelClient;
    promise: Promise<void>;
    force: boolean;
    credentialAccess?: "retry";
  } | null;
  retryTimer: number | null;
  retryAttempt: number;
  /** Host notification that background revalidation changed a cached inspection. */
  unsubscribeInspectionChanged: (() => void) | null;
}

interface HarnessAvailabilityObservation {
  refresh: boolean;
  forcedRefresh: boolean;
  credentialAccess?: "retry";
  isCurrent: () => boolean;
}

const rendererUsageRefreshDelays = [250, 500, 1000, 2000, 4000, 8000] as const;

/** Desktop-internal environments are not connectable Hosts. */
export function isListedConnectionHost(hostId: string): boolean {
  return hostId !== "durable" && !hostId.startsWith("env_e_");
}

export function refreshConnectionHosts(
  hostIds: Iterable<string>,
  refreshHost: (hostId: string) => Promise<void>,
  pendingHost?: (hostId: string) => Promise<void> | undefined,
): Promise<void> {
  return Promise.all(
    [...hostIds].map(async (hostId) => {
      // Mutation readback must not reuse an observation started before the mutation.
      // Drain it even if it failed; the new inspection owns the resulting status.
      if (pendingHost) await pendingHost(hostId)?.catch(() => undefined);
      await refreshHost(hostId);
    }),
  ).then(() => undefined);
}

export function rendererUsageRefreshDelay(attempt: number): number {
  const index = Math.max(0, Math.min(Math.trunc(attempt), rendererUsageRefreshDelays.length - 1));
  return rendererUsageRefreshDelays[index] ?? rendererUsageRefreshDelays[0];
}

/** A missing snapshot gets one bounded backoff pass, regardless of its shape. */
export function canScheduleExternalThreadUsageRefresh(attempt: number): boolean {
  return attempt < rendererUsageRefreshDelays.length;
}

/** Empty notifications do not restart the bounded retry pass. */
export function hasExternalThreadUsageEvidence(
  update: Pick<ThreadUsageInspection, "usage" | "accountCredits" | "accountBalance">,
): boolean {
  // Account quota alone must not restart a Thread usage retry pass.
  return update.usage !== null;
}

/** Retry quota only when the Host confirms that this source supplies it. */
export function shouldRetryExternalThreadUsage(
  accountCreditsSupported: boolean,
  usage: ThreadUsageSnapshot | null,
  accountCredits: AccountCreditsSnapshot | null = null,
  accountBalance: AccountBalanceSnapshot | null = null,
): boolean {
  return (
    usage === null ||
    (accountCreditsSupported && accountCredits === null && accountBalance === null)
  );
}

export function shouldReloadExternalCatalogAfterAvailabilityRefresh(
  previous: RendererAgentAvailability | undefined,
  next: RendererAgentAvailability,
  configurationReady: boolean,
  explicitRefresh = false,
): boolean {
  // A foreground inspection may already have loaded this catalog while the
  // initial background discovery was queued. Do not blank it a second time.
  const initialDiscoveryReady = previous === "checking" && next === "ready";
  return explicitRefresh || (!initialDiscoveryReady && previous !== next) || !configurationReady;
}

// Unique per rejected Model or Thinking choice, so the picker shows its notice
// again when the user repeats a choice that Host rejects with the same message.
let nextModelSelectionErrorId = 0;

function isExternalConfigurationReadyView(
  modelView: ExternalModelControlView,
  permissionModeView: ExternalPermissionModeControlView,
): boolean {
  return (
    modelView.status !== "selecting" &&
    catalogModelForRef(modelView.catalog, modelView.selected) !== undefined &&
    isPermissionModeControlReady(permissionModeView)
  );
}

function isExternalConfigurationStable(
  modelView: ExternalModelControlView,
  permissionModeView: ExternalPermissionModeControlView,
): boolean {
  return (
    (modelView.status === "empty" && isPermissionModeControlReady(permissionModeView)) ||
    isExternalConfigurationReadyView(modelView, permissionModeView)
  );
}

export interface RendererBindingProbeStatus {
  version: 2;
  mountedComposers: number;
  enabledAgents: RendererAgent[];
  availability: HarnessAvailability;
  selections: Array<{
    composerId: string;
    agent: RendererAgent;
    phase: ComposerAgentPhase;
  }>;
  adapter: RendererAdapterStatus;
}

export interface RendererBindingProbeOptions {
  enabledAgents?: readonly RendererAgent[];
  defaultAgent?: RendererAgent;
}

type OpenAdapterHandoff = (
  composer: Element,
  targetHarnessId?: string,
  anchor?: HTMLElement,
) => boolean;

export interface RendererBindingProbeApi {
  remoteConnections(request: unknown): Promise<unknown>;
  status(): RendererBindingProbeStatus;
  currentThreadId(): string | null;
  lockedSelection(): LockedComposerSelection | null;
  setAdapter(
    status: RendererAdapterStatus,
    dispose?: () => void,
    applyAgent?: ApplyRendererDraftAgent,
    modelControl?: RendererModelClient | null,
    openHandoff?: OpenAdapterHandoff,
    canOpenHandoff?: (composer: Element, hostId?: string | null) => boolean,
  ): void;
  dispose(): void;
}

declare global {
  interface Window {
    __codexhostRendererBindingProbeV1?: RendererBindingProbeApi;
  }
}

export type ComposerOwnershipStatus = "not-required" | "loading" | "ready" | "error";

export interface RestoredThreadOwnership {
  agent: RendererAgent;
  model?: HarnessModelRef;
  thinkingOptionId?: HarnessThinkingOptionId;
  permissionModeId?: HarnessPermissionModeId;
}

function selectableThinkingOptionId(
  state: HarnessModelSelectionState,
): HarnessThinkingOptionId | undefined {
  return state.effectiveThinkingOptionId &&
    state.availableThinkingOptions?.some(({ id }) => id === state.effectiveThinkingOptionId)
    ? state.effectiveThinkingOptionId
    : undefined;
}

export function draftThinkingOptionForModel(
  catalog: HarnessModelCatalog,
  model: HarnessModelRef,
  requested: HarnessThinkingOptionId | undefined,
): HarnessThinkingOptionId | undefined {
  const options = thinkingOptionsForModel(catalog, model);
  const firstSupported = catalogModelForRef(catalog, model)?.supportedThinkingOptionIds?.[0];
  return (
    options.find(({ id }) => id === requested)?.id ??
    options.find(({ id }) => id === catalog.defaultThinkingOptionId)?.id ??
    firstSupported
  );
}

export function retainedThinkingOptionIdForModel(
  catalog: HarnessModelCatalog,
  model: HarnessModelRef,
  resolved: HarnessThinkingOptionId | undefined,
  previous: HarnessThinkingOptionId | undefined,
): HarnessThinkingOptionId | undefined {
  if (resolved) return resolved;
  // Models without thinking selection must not erase the previously chosen
  // thinking option, so it can be restored when switching back to a model
  // that supports it.
  return thinkingOptionsForModel(catalog, model).length === 0 ? previous : undefined;
}

export function draftPermissionMode(
  catalog: HarnessPermissionModeCatalog,
  requested: HarnessPermissionModeId | undefined,
): HarnessPermissionModeId {
  return (
    catalog.modes.find(({ id }) => id === requested)?.id ??
    catalog.modes.find(({ id }) => id === catalog.defaultModeId)?.id ??
    catalog.defaultModeId
  );
}

export function lockedPermissionMode(
  catalog: HarnessPermissionModeCatalog,
  effective: HarnessPermissionModeId | undefined,
  carrier: HarnessPermissionModeId | undefined,
): HarnessPermissionModeId | undefined {
  const restored = effective ?? carrier;
  if (restored && !catalog.modes.some(({ id }) => id === restored)) {
    throw new Error("Existing Thread Permission Mode is absent from the current Catalog");
  }
  return restored;
}

export function permissionModeSelectionLocked(input: {
  phase: ComposerAgentPhase;
  permissionModeScope?: HarnessPermissionModeScope;
}): boolean {
  return input.phase === "locked" && permissionModeFixedAtCreate(input);
}

export function shouldPersistNewThreadConfigurationSelection(
  phase: ComposerAgentPhase,
  hasRole = false,
): boolean {
  return phase === "draft" && !hasRole;
}

export function restoredThreadOwnership(inspection: ThreadInspection): RestoredThreadOwnership {
  if (inspection.owner === "codex") return { agent: "codex" };
  const route = decodeHarnessPluginRoute(inspection.transportModelId);
  if (route) {
    if (route.harnessId !== inspection.harnessId)
      throw new Error("Thread plugin identity mismatch");
    const model = inspection.effectiveModel ?? route.model;
    const thinkingOptionId =
      inspection.availableThinkingOptions !== undefined
        ? selectableThinkingOptionId(inspection)
        : (inspection.effectiveThinkingOptionId ?? route.thinkingOptionId);
    const permissionModeId = inspection.effectivePermissionModeId ?? route.permissionModeId;
    return {
      agent: inspection.harnessId,
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  // Read-only compatibility for Threads created before the shared plugin carrier.
  if (inspection.harnessId === "pi") {
    const transportSelection = decodePiTransportModelId(inspection.transportModelId);
    if (!transportSelection) {
      throw new Error("Pi Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? transportSelection.model;
    const thinkingOptionId =
      selectableThinkingOptionId(inspection) ?? transportSelection.thinkingOptionId;
    return {
      agent: "pi",
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(inspection.effectivePermissionModeId
        ? { permissionModeId: inspection.effectivePermissionModeId }
        : {}),
    };
  }
  if (inspection.harnessId === "grok") {
    const transportSelection = decodeGrokTransportModelId(inspection.transportModelId);
    if (!transportSelection) {
      throw new Error("Grok Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? transportSelection.model;
    const thinkingOptionId =
      selectableThinkingOptionId(inspection) ?? transportSelection.thinkingOptionId;
    const permissionModeId =
      inspection.effectivePermissionModeId ?? transportSelection.permissionModeId;
    return {
      agent: "grok",
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (inspection.harnessId === "omp") {
    const transportSelection = decodeOmpTransportModelId(inspection.transportModelId);
    if (!transportSelection) throw new Error("OMP Thread reported an incompatible transport Model");
    const model = inspection.effectiveModel ?? transportSelection.model;
    const thinkingOptionId =
      selectableThinkingOptionId(inspection) ?? transportSelection.thinkingOptionId;
    const permissionModeId =
      inspection.effectivePermissionModeId ?? transportSelection.permissionModeId;
    return {
      agent: "omp",
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (inspection.harnessId === "claude-code") {
    const transportSelection = decodeClaudeTransportModelId(inspection.transportModelId);
    if (!transportSelection) {
      throw new Error("Claude Code Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? transportSelection.model;
    const thinkingOptionId =
      selectableThinkingOptionId(inspection) ?? transportSelection.thinkingOptionId;
    const permissionModeId =
      inspection.effectivePermissionModeId ?? transportSelection.permissionModeId;
    return {
      agent: "claude-code",
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (inspection.harnessId === "deepseek-harness") {
    const transportSelection = decodeDeepSeekHarnessTransportModelId(inspection.transportModelId);
    if (!transportSelection) {
      throw new Error("DeepSeek Harness Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? transportSelection.model;
    const permissionModeId =
      inspection.effectivePermissionModeId ?? transportSelection.permissionModeId;
    return {
      agent: "deepseek-harness",
      ...(model ? { model } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (inspection.harnessId === "opencode") {
    const transportSelection = decodeOpenCodeTransportModelId(inspection.transportModelId);
    if (!transportSelection) {
      throw new Error("OpenCode Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? transportSelection.model;
    const thinkingOptionId =
      selectableThinkingOptionId(inspection) ?? transportSelection.thinkingOptionId;
    const permissionModeId =
      inspection.effectivePermissionModeId ?? transportSelection.permissionModeId;
    return {
      agent: "opencode",
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (inspection.harnessId === "antigravity") {
    const transportSelection = decodeAntigravityTransportModelId(inspection.transportModelId);
    if (!transportSelection) {
      throw new Error("Antigravity Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? transportSelection.model;
    const thinkingOptionId =
      selectableThinkingOptionId(inspection) ?? transportSelection.thinkingOptionId;
    const permissionModeId =
      inspection.effectivePermissionModeId ?? transportSelection.permissionModeId;
    return {
      agent: "antigravity",
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (
    inspection.harnessId === "kiro-cli" ||
    inspection.harnessId === "codebuddy" ||
    inspection.harnessId === "workbuddy" ||
    inspection.harnessId === "cursor-cli"
  ) {
    const route = decodeHarnessPluginRoute(inspection.transportModelId);
    if (!route || route.harnessId !== inspection.harnessId) {
      throw new Error("Plugin Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? route.model;
    const thinkingOptionId =
      inspection.harnessId === "cursor-cli"
        ? undefined
        : inspection.availableThinkingOptions !== undefined
          ? selectableThinkingOptionId(inspection)
          : (inspection.effectiveThinkingOptionId ?? route.thinkingOptionId);
    const permissionModeId = inspection.effectivePermissionModeId ?? route.permissionModeId;
    return {
      agent: inspection.harnessId,
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (inspection.harnessId === "hermes") {
    // Hermes rides the shared harness-plugin route; effective configuration
    // comes from the Thread inspection, not a Harness-specific codec.
    return {
      agent: "hermes",
      ...(inspection.effectiveModel ? { model: inspection.effectiveModel } : {}),
      ...(inspection.effectivePermissionModeId
        ? { permissionModeId: inspection.effectivePermissionModeId }
        : {}),
    };
  }
  if (inspection.harnessId === "qoder" || inspection.harnessId === "qoder-cn") {
    const route = decodeHarnessPluginRoute(inspection.transportModelId);
    if (!route || route.harnessId !== inspection.harnessId) {
      throw new Error("Harness Thread reported an incompatible transport Model");
    }
    const model = inspection.effectiveModel ?? route.model;
    const thinkingOptionId =
      inspection.availableThinkingOptions !== undefined
        ? selectableThinkingOptionId(inspection)
        : (inspection.effectiveThinkingOptionId ?? route.thinkingOptionId);
    const permissionModeId = inspection.effectivePermissionModeId ?? route.permissionModeId;
    return {
      agent: inspection.harnessId,
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  if (inspection.harnessId === "kimi-code" || inspection.harnessId === "zcode") {
    const route = decodeHarnessPluginRoute(inspection.transportModelId);
    if (!route || route.harnessId !== inspection.harnessId) {
      throw new Error(`${inspection.harnessId} Thread reported an incompatible transport Model`);
    }
    const model = inspection.effectiveModel ?? route.model;
    const thinkingOptionId =
      inspection.availableThinkingOptions !== undefined
        ? selectableThinkingOptionId(inspection)
        : (inspection.effectiveThinkingOptionId ?? route.thinkingOptionId);
    const permissionModeId = inspection.effectivePermissionModeId ?? route.permissionModeId;
    return {
      agent: inspection.harnessId,
      ...(model ? { model } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(permissionModeId ? { permissionModeId } : {}),
    };
  }
  throw new Error("Thread owner is not a Renderer Agent");
}

export function isOwnershipSubmissionBlocked(status: ComposerOwnershipStatus): boolean {
  return status === "loading" || status === "error";
}

interface MountedComposer {
  composer: Element;
  composerId: string;
  control: ComposerAgentControl;
  codexUsageGate: RendererCodexUsageGate;
  codexUsageBanner: RendererNativeProviderUsageBanner;
  modelTarget: readonly unknown[] | null;
  modelView: ExternalModelControlView;
  permissionModeView: ExternalPermissionModeControlView;
  ownershipStatus: ComposerOwnershipStatus;
  roleSnapshot: ThreadRoleSnapshot | null;
  threadConfiguration: HarnessModelSelectionState | undefined;
  /** Catalog from the live Session. It can name a Model the Adapter inspection does not list. */
  sessionCatalog: HarnessModelCatalog | undefined;
  usage: ThreadUsageSnapshot | null;
  accountCredits: AccountCreditsSnapshot | null;
  accountBalance: AccountBalanceSnapshot | null;
  accountCreditsSupported: boolean;
  hostId: string | null;
  usageRequestGeneration: number;
  draftUsageClient: RendererModelClient | null;
  commandRequestGeneration: number;
  nativeInferenceRoute: RendererNativeInferenceRoute;
  handoffAvailable: boolean;
  appliedDraftKey?: string | null;
}

interface MountedCatalogRequest {
  client: RendererModelClient;
  hostId: string;
  agent: ExternalRendererAgent;
  generation: number;
  refreshing?: true;
}

interface PendingComposerReplacement {
  source: MountedComposer;
  sourceModelTarget: readonly unknown[] | null;
}

type SubmissionTrigger = "click" | "enter" | "submit";

export function shouldTransferComposerState(
  sourceTarget: readonly unknown[] | null,
  replacementTarget: readonly unknown[] | null,
  sourcePhase: ComposerAgentPhase,
  submissionPending = false,
): boolean {
  if (!sourceTarget || !replacementTarget) return false;
  if (
    sourceTarget.length === replacementTarget.length &&
    sourceTarget.every((value, index) => value === replacementTarget[index])
  ) {
    return true;
  }
  return (
    (sourcePhase === "locked" || submissionPending) &&
    sourceTarget[0] === "default" &&
    replacementTarget[0] === "conversation"
  );
}

export function isLateConversationTarget(
  mountedTarget: readonly unknown[] | null,
  currentTarget: readonly unknown[] | null,
): boolean {
  if (currentTarget?.[0] !== "conversation") return false;
  if (mountedTarget === null) return true;
  if (mountedTarget?.[0] === "default") return true;
  if (mountedTarget?.[0] !== "conversation") return false;
  return (
    mountedTarget.length !== currentTarget.length ||
    mountedTarget.some((value, index) => value !== currentTarget[index])
  );
}

export function lateConversationTargetResolution(
  mountedTarget: readonly unknown[] | null,
  currentTarget: readonly unknown[] | null,
  sourcePhase: ComposerAgentPhase,
  submissionPending = false,
): "none" | "transfer" | "inspect" {
  if (!isLateConversationTarget(mountedTarget, currentTarget)) return "none";
  return mountedTarget?.[0] === "default" && (sourcePhase === "locked" || submissionPending)
    ? "transfer"
    : "inspect";
}

export function scopedComposerTarget(
  target: readonly unknown[] | null,
  hostId: string | null,
): readonly unknown[] | null {
  if (target?.[0] !== "conversation" || !hostId) return target;
  return ["conversation", target[1], hostId];
}

export function isComposerModelWriteAllowed(target: readonly unknown[] | null): boolean {
  return target?.[0] === "default";
}

export function applyComposerModelWrite(
  target: readonly unknown[] | null,
  write: () => boolean,
): boolean {
  if (target?.[0] === "conversation") return true;
  if (!isComposerModelWriteAllowed(target)) return false;
  return write();
}

function isDelegationMentionMutationNode(node: Node): boolean {
  return (
    node instanceof Element &&
    (node.matches(DELEGATION_MENTION_MENU_SELECTOR) ||
      node.matches(DELEGATION_MENTION_STYLE_SELECTOR) ||
      node.closest(DELEGATION_MENTION_MENU_SELECTOR) !== null)
  );
}

export function mutationMayAffectComposer(mutation: MutationRecord): boolean {
  const target =
    mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
  if (!target) return true;
  if (isDelegationMentionMutationNode(target)) return false;
  if (
    mutation.type === "childList" &&
    (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0) &&
    [...mutation.addedNodes, ...mutation.removedNodes].every(isDelegationMentionMutationNode)
  )
    return false;
  // Identity changes are lifecycle events even after the marker is removed.
  if (
    mutation.type === "attributes" &&
    (mutation.attributeName === "data-codex-composer-root" ||
      NATIVE_COMPOSER_REQUEST_ATTRIBUTES.some((attribute) => attribute === mutation.attributeName))
  )
    return true;
  if (
    mutation.type === "attributes" &&
    (mutation.attributeName === "aria-label" || mutation.attributeName === "type")
  )
    return target.closest(CODEX_COMPOSER_SELECTOR) !== null;
  // Ignore ordinary typing, but not native request surfaces replacing rich-text content.
  if (mutation.type !== "attributes" && editorForElement(target)) {
    return (
      mutation.type === "childList" &&
      [...mutation.addedNodes, ...mutation.removedNodes].some(
        (node) => node instanceof Element && hasNativeComposerRequest(node),
      )
    );
  }
  if (target.closest(CODEX_COMPOSER_SELECTOR)) return true;
  if (mutation.type === "characterData") return false;
  if (
    !target.closest(
      `${TRANSCRIPT_ITEM_SELECTOR}, [data-turn-key], [data-content-search-turn-key], .thread-scroll-container, [data-app-action-sidebar-scroll], [data-app-action-sidebar-section], ${SIDEBAR_THREAD_ROW_SELECTOR}`,
    )
  )
    return true;
  // Transcript/sidebar updates do not change Composer ownership. Still handle
  // actual Composer insertion/removal and visibility changes of their ancestors.
  if (mutation.type === "attributes") return target.querySelector(CODEX_COMPOSER_SELECTOR) !== null;
  return (
    mutation.type === "childList" &&
    [...mutation.addedNodes, ...mutation.removedNodes].some(
      (node) =>
        node instanceof Element &&
        (node.matches(CODEX_COMPOSER_SELECTOR) || node.querySelector(CODEX_COMPOSER_SELECTOR)),
    )
  );
}

function mutationMayChangeComposerTarget(mutation: MutationRecord): boolean {
  const target =
    mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
  return !target || editorForElement(target) === null;
}

function catalogWithConfigurationState(
  catalog: HarnessModelCatalog,
  model: HarnessModelRef,
  state: HarnessModelSelectionState,
): HarnessModelCatalog {
  if (!state.availableThinkingOptions) return catalog;
  const selectedModel = catalogModelForRef(catalog, model);
  if (!selectedModel) return catalog;
  const supportedThinkingOptionIds = state.availableThinkingOptions.map(({ id }) => id);
  const models = catalog.models.map((candidate) => {
    const normalized = { ...candidate };
    delete normalized.supportedThinkingOptionIds;
    return candidate === selectedModel ? { ...normalized, supportedThinkingOptionIds } : normalized;
  });
  const normalized = {
    ...catalog,
    models,
    defaultModel: model,
    thinkingOptions: state.availableThinkingOptions,
  };
  if (state.effectiveThinkingOptionId) {
    normalized.defaultThinkingOptionId = state.effectiveThinkingOptionId;
  } else {
    delete normalized.defaultThinkingOptionId;
  }
  return normalized;
}

function hasUsableModelCatalog(
  catalog: HarnessModelCatalog | undefined,
): catalog is HarnessModelCatalog {
  return catalog !== undefined && catalog.models.length > 0;
}

function appendCatalogModel(
  models: HarnessModelCatalog["models"],
  thinkingOptions: HarnessModelCatalog["thinkingOptions"],
  thinkingById: Map<string, HarnessModelCatalog["thinkingOptions"][number]>,
  source: HarnessModelCatalog,
  entry: HarnessModelCatalog["models"][number],
): void {
  for (const id of entry.supportedThinkingOptionIds ?? []) {
    if (thinkingById.has(id)) continue;
    const opt = source.thinkingOptions.find((candidate) => candidate.id === id);
    if (opt) {
      thinkingOptions.push(opt);
      thinkingById.set(id, opt);
    }
  }
  models.push({
    ...entry,
    ...(entry.supportedThinkingOptionIds
      ? {
          supportedThinkingOptionIds: entry.supportedThinkingOptionIds.filter((id) =>
            thinkingById.has(id),
          ),
        }
      : {}),
  });
}

function mergeInspectedAndSessionCatalog(
  inspected: HarnessModelCatalog | undefined,
  session: HarnessModelCatalog | undefined,
  activeModel?: HarnessModelRef,
  preserveExtraFromSession?: (entry: HarnessModelCatalog["models"][number]) => boolean,
): HarnessModelCatalog | undefined {
  if (!hasUsableModelCatalog(inspected)) {
    return hasUsableModelCatalog(session) ? session : undefined;
  }
  if (!hasUsableModelCatalog(session)) {
    return inspected;
  }
  const thinkingOptions =
    inspected.thinkingOptions.length > 0
      ? [...inspected.thinkingOptions]
      : [...session.thinkingOptions];
  const thinkingById = new Map(thinkingOptions.map((option) => [option.id, option]));
  const defaultThinkingOptionId =
    inspected.thinkingOptions.length > 0
      ? inspected.defaultThinkingOptionId
      : session.defaultThinkingOptionId;
  const thinkingOptionsScope =
    inspected.thinkingOptions.length > 0
      ? inspected.thinkingOptionsScope
      : session.thinkingOptionsScope;
  const models = inspected.models.map((model) => {
    if (
      inspected.thinkingOptions.length === 0 &&
      session.thinkingOptions.length > 0 &&
      model.supportedThinkingOptionIds === undefined
    ) {
      const sessionMatch = catalogModelForRef(session, model.ref);
      if (sessionMatch?.supportedThinkingOptionIds) {
        return { ...model, supportedThinkingOptionIds: sessionMatch.supportedThinkingOptionIds };
      }
    }
    return model;
  });
  if (activeModel && !catalogModelForRef({ ...inspected, models, thinkingOptions }, activeModel)) {
    const activeEntry = catalogModelForRef(session, activeModel);
    if (activeEntry) {
      appendCatalogModel(models, thinkingOptions, thinkingById, session, activeEntry);
    }
  }
  if (preserveExtraFromSession) {
    for (const entry of session.models) {
      if (
        preserveExtraFromSession(entry) &&
        !catalogModelForRef({ ...inspected, models, thinkingOptions }, entry.ref)
      ) {
        appendCatalogModel(models, thinkingOptions, thinkingById, session, entry);
      }
    }
  }
  return {
    ...inspected,
    models,
    thinkingOptions,
    ...(defaultThinkingOptionId ? { defaultThinkingOptionId } : {}),
    ...(thinkingOptionsScope ? { thinkingOptionsScope } : {}),
  };
}

function sessionSupportsThinkingSelection(
  catalog: HarnessModelCatalog,
  configuration: HarnessModelSelectionState | undefined,
): boolean {
  return (
    catalog.thinkingOptions.length > 0 || (configuration?.availableThinkingOptions?.length ?? 0) > 0
  );
}

async function inspectThreadModelCatalog(
  client: RendererModelClient,
  threadId: HostThreadId,
  agent: ExternalRendererAgent,
): Promise<HarnessModelCatalog | undefined> {
  const inspection = await client.inspectThread({ threadId });
  if (inspection.owner !== "external" || inspection.harnessId !== agent) {
    throw new Error("Thread inspection did not confirm the current Harness");
  }
  return inspection.catalog;
}

export function installRendererBindingProbe(
  options: RendererBindingProbeOptions = {},
): RendererBindingProbeApi {
  const existing = window.__codexhostRendererBindingProbeV1;
  if (existing) return existing;

  const enabledAgents = [...new Set(options.enabledAgents ?? DEFAULT_RENDERER_AGENTS)];
  const controller = new DraftAgentController<Element>({
    enabledAgents,
    ...(options.defaultAgent ? { defaultAgent: options.defaultAgent } : {}),
  });
  const mountedByComposer = new Map<Element, MountedComposer>();
  // composerId belongs to the logical draft and survives DOM replacement.
  const pendingDefaultPreferences = new Map<string, boolean>();
  const catalogRequests = new WeakMap<MountedComposer, MountedCatalogRequest>();
  const harnessAvailabilityRechecks = new Map<string, number>();
  /**
   * Availability observations that reach the Adapter, per Host and Harness. A cached
   * reread after a Host change notification must neither replace nor overtake them.
   */
  const harnessAvailabilityRefreshes = new Map<
    string,
    { inFlight: number; started: number; rereadPending: boolean }
  >();
  const draftUsageRequests = new WeakMap<
    MountedComposer,
    { client: RendererModelClient | null; generation: number; pending: boolean }
  >();
  const pendingReplacements = new Map<Element, PendingComposerReplacement>();
  let disposed = false;
  const disposeReasoningSoftWrap = installReasoningTranscriptSoftWrap(document);
  const disposeReasoningLiveOutput = installReasoningTranscriptLiveOutput(window, document);
  let scanScheduled = false;
  let refreshTargetsOnNextScan = false;
  let adapterDispose: (() => void) | null = null;
  let applyAdapterAgent: ApplyRendererDraftAgent | null = null;
  let canOpenAdapterHandoff: ((composer: Element, hostId?: string | null) => boolean) | null = null;
  let openAdapterHandoff: OpenAdapterHandoff | null = null;
  let modelControl: RendererModelClient | null = null;
  let scanComposerHostIds: Map<Element, string | null> | null = null;
  const rawModelHostId = (composer?: Element): string | null => {
    if (!modelControl) return null;
    if (composer && scanComposerHostIds) {
      if (scanComposerHostIds.has(composer)) return scanComposerHostIds.get(composer) ?? null;
      const hostId = modelControl.currentHostId ? modelControl.currentHostId(composer) : "local";
      scanComposerHostIds.set(composer, hostId);
      return hostId;
    }
    return modelControl.currentHostId ? modelControl.currentHostId(composer) : "local";
  };
  const activeModelHostId = (composer?: Element): string | null => {
    const hostId = rawModelHostId(composer);
    return hostId === "durable" ? null : hostId;
  };
  const controllerTarget = (target: readonly unknown[] | null, hostId: string | null) =>
    scopedComposerTarget(target, hostId);
  const usageSubscriptions = new Map<
    string,
    { client: RendererModelClient; dispose: () => void }
  >();
  const usageNotificationDispose = (): void => {
    for (const subscription of usageSubscriptions.values()) subscription.dispose();
    usageSubscriptions.clear();
  };
  const mountedForSidebarThread = (input: {
    hostId: string;
    threadId: string | null;
    draftId: string | null;
  }): MountedComposer | null => {
    for (const mounted of mountedByComposer.values()) {
      const target = mounted.modelTarget;
      const matchesDraft =
        target?.[0] === "default" && input.draftId !== null && target[1] === input.draftId;
      const matchesConversation =
        target?.[0] === "conversation" &&
        input.threadId !== null &&
        target[1] === input.threadId &&
        mounted.ownershipStatus === "ready";
      if (!matchesDraft && !matchesConversation) continue;
      // Route validation walks the committed React tree. Only a row matching a
      // mounted Composer needs it; unrelated sidebar rows cannot use local state.
      const mountedHostId = activeModelHostId(mounted.composer);
      if (input.hostId !== mountedHostId) return null;
      return mounted;
    }
    return null;
  };
  const localAgentForSidebarThread = (input: {
    hostId: string;
    threadId: string | null;
    draftId: string | null;
  }): RendererAgent | null => {
    const mounted = mountedForSidebarThread(input);
    return mounted ? controller.get(mounted.composer).agent : null;
  };
  const localRoleForSidebarThread = (input: {
    hostId: string;
    threadId: string | null;
    draftId: string | null;
  }): ThreadRoleSnapshot | null | undefined => {
    const mounted = mountedForSidebarThread(input);
    if (!mounted) return undefined;
    return mounted.modelTarget?.[0] === "conversation" ? mounted.roleSnapshot : null;
  };
  let cachedPickerRoles: readonly AgentRole[] = [];
  let pickerRolesInFlight: Promise<void> | null = null;
  const customRoleAvatarUrls = new Map<string, string | null>();
  const customRoleAvatarInFlight = new Map<string, Promise<void>>();
  const remoteCustomRoleAvatarUrls = new Map<string, string | null>();
  const remoteCustomRoleAvatarInFlight = new Map<string, Promise<void>>();
  const resolveDesktopRoleAvatar = (avatar: string): string => {
    if (avatar.startsWith("custom:")) {
      return customRoleAvatarUrls.get(avatar) ?? "";
    }
    return resolveBuiltinRoleAvatarUrl(avatar, window);
  };
  const syncCustomRoleAvatarsGlobal = (): void => {
    const next: Record<string, string> = {};
    for (const [key, url] of customRoleAvatarUrls) {
      if (url) next[key] = url;
    }
    (
      window as unknown as {
        __codexhostCustomRoleAvatarsV1?: Readonly<Record<string, string>>;
      }
    ).__codexhostCustomRoleAvatarsV1 = next;
  };
  publishBuiltinRoleAvatars(window);
  (
    window as unknown as {
      __codexhostDesktopRoleAvatarUrlV1?: (avatar: string) => string;
    }
  ).__codexhostDesktopRoleAvatarUrlV1 = resolveDesktopRoleAvatar;
  let fetchCustomRoleAvatarForHost: (hostId: string, avatar: string) => void = () => undefined;
  const resolveSidebarRole = (
    hostId: string,
    snapshot: ThreadRoleSnapshot | undefined,
  ): SidebarThreadRole | undefined => {
    if (!snapshot) return undefined;
    const live =
      hostId === "local"
        ? cachedPickerRoles.find((role) => role.slug === snapshot.slug)
        : undefined;
    const name = live?.name ?? snapshot.name;
    const avatar = live?.avatar ?? snapshot.avatar;
    const accentColor = live?.accentColor ?? snapshot.accentColor;
    let avatarUrl = "";
    if (avatar.startsWith("custom:")) {
      const cached =
        hostId === "local"
          ? customRoleAvatarUrls.get(avatar)
          : remoteCustomRoleAvatarUrls.get(`${hostId}::${avatar}`);
      if (cached === undefined) {
        fetchCustomRoleAvatarForHost(hostId, avatar);
      } else if (cached) {
        avatarUrl = cached;
      }
    } else {
      avatarUrl = resolveBuiltinRoleAvatarUrl(avatar, window);
    }
    return {
      slug: snapshot.slug,
      name,
      avatar,
      accentColor,
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  };
  const sidebarThreadState = installRendererSidebarThreadState();
  const catalogForWindow = sidebarCatalogForWindow(() => loadSidebarCatalog(window));
  const sidebarDom = new BrowserSidebarAgentIconDom(document);
  const sidebarAgentIcons = installRendererSidebarAgentIcons({
    dom: sidebarDom,
    checkRemotePlaceholder(hostId, threadId, cwd) {
      const current = () => window.__codexhostHostRoutingV1?.forHost(hostId)?.manager;
      const manager = current();
      if (!manager || !("kind" in manager) || manager.kind !== "main-process-rpc") return;
      return reconcileRemoteSidebarThread(
        manager,
        { hostId, threadId },
        cwd,
        catalogForWindow,
        () => !disposed && current() === manager,
      );
    },
    getClient: (hostId) => modelClientForHost(hostId),
    getPlugins: (hostId) => {
      if (hostId === "durable") return undefined;
      const state = hostHarnessAvailabilityState(hostId);
      const client = modelClientForHost(hostId);
      // Sidebar ownership is enough to discover this Host's artwork; opening a Composer
      // must not be required. Keep directory requests deduplicated and client-scoped.
      if (
        client &&
        (state.directoryClient !== client || (!state.plugins && !state.directoryError))
      ) {
        void refreshHarnessAvailabilityForHost(hostId);
      }
      return state.directoryClient === client
        ? state.plugins?.map((plugin) => pluginForHost(hostId, plugin.id) ?? plugin)
        : undefined;
    },
    getLocalAgent: localAgentForSidebarThread,
    getLocalRole: localRoleForSidebarThread,
    resolveRole: resolveSidebarRole,
  });
  const stopSidebarClosures = observeRemoteSidebarClosures(
    window,
    sidebarAgentIcons.remoteThreadClosed,
  );
  let connectionDiagnostics: RendererConnectionDiagnostics | null = null;
  const remoteConnections = createRemoteConnectionsControl(window, modelClientForHost);
  const usageStatistics = createRendererUsageStatisticsSource({
    routing: () => window.__codexhostHostRoutingV1,
    listConnections: () => remoteConnections.ssh.list(),
    disposed: () => disposed,
  });
  let desktopSurfaces: DesktopSurfacesLifecycleControl | null = null;
  let groupsRelay: ReturnType<typeof createDesktopGroupsRelay> | null = null;
  const settingsLifecycle = installRendererSettingsLifecycle(window, {
    harnessSchedules: {
      openSchedules: (signal) => openCodexSchedules(signal),
    },
    getRemoteConnections: () => remoteConnections,
    getUpdateClient: () => modelControl,
    getAccountClient: () => modelControl,
    getConnectionDiagnostics: () => connectionDiagnostics,
    getLoadedSessionsClient: () => modelClientForHost("local"),
    getDesktopExtensionsClient: () => modelClientForHost("local"),
    getMobileWebClient: () => modelClientForHost("local"),
    getDelegationClient: () => modelClientForHost("local"),
    requestUsageStatistics: usageStatistics.request,
    usageStatisticsHosts: usageStatistics.hosts,
    getSessionImportClient: (requestedHostId) => {
      const hostId = requestedHostId ?? activeModelHostId();
      if (!hostId) return null;
      const client = modelClientForHost(hostId);
      const sources = client?.listSessionImportSources;
      const list = client?.listHarnessSessions;
      const importSession = client?.importHarnessSession;
      if (!sources || !list || !importSession) return null;
      return {
        hostId,
        listSessionImportSources: () => sources(),
        listHarnessSessions: (input) => list(input),
        importHarnessSession: (input) => importSession(input),
      };
    },
    openImportedThread: (threadId, signal, hostId) =>
      openRendererThread(threadId, { hostId: hostId ?? "local", signal }),
    onLocaleChange() {
      widgets.syncLocale();
      desktopSurfaces?.setLocale(settingsLifecycle.locale);
      void refreshPickerRoles();
      applyPickerSettingsEntry();
      for (const mounted of mountedByComposer.values()) renderMounted(mounted);
    },
    onOpenChange(open) {
      if (open) desktopSurfaces?.close();
    },
    onUpdateStateChange() {
      applyPickerSettingsEntry();
    },
  });
  const buildPickerSettingsEntry = (): PickerSettingsEntry => {
    const messages = rendererSettingsMessages(settingsLifecycle.locale);
    const { updateAvailable, updateReadyVersion, latestVersion } =
      settingsLifecycle.updateState ?? {
        updateAvailable: false,
        updateReadyVersion: null,
        latestVersion: null,
      };
    const updateLabel = updateAvailable
      ? updateReadyVersion
        ? messages.updateReadyTooltip.replace("{version}", updateReadyVersion)
        : latestVersion
          ? messages.updateFallbackVersionAvailable.replace("{version}", latestVersion)
          : messages.updateAvailable
      : null;
    return {
      label: messages.settingsButtonTitle,
      updateLabel,
      onOpen: () => {
        desktopSurfaces?.close();
        settingsLifecycle.openSettings?.(updateAvailable ? "updates" : undefined);
      },
    };
  };
  const applyPickerSettingsEntry = (control?: ComposerAgentControl): void => {
    const entry = buildPickerSettingsEntry();
    if (control) {
      control.picker.setSettingsEntry?.(entry);
      return;
    }
    for (const mounted of mountedByComposer.values()) {
      mounted.control.picker.setSettingsEntry?.(entry);
    }
  };
  const applyPickerRoles = (control?: ComposerAgentControl, hostId?: string | null): void => {
    if (!control) {
      for (const mounted of mountedByComposer.values())
        applyPickerRoles(mounted.control, mounted.hostId);
      return;
    }
    const onSelectRole = (roleSlug: string): void => {
      const role = cachedPickerRoles.find(({ slug }) => slug === roleSlug);
      if (!role) return;
      void desktopSurfaces?.openRoleDraft(role).catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        console.warn("Could not open Desktop role", { roleSlug, error });
        control.picker.showSwitchFailure();
      });
    };
    const onManageRoles = (): void => {
      desktopSurfaces?.open("roles");
    };
    control.picker.setRoles?.(
      hostId === "local" ? cachedPickerRoles : [],
      onSelectRole,
      onManageRoles,
    );
  };
  fetchCustomRoleAvatarForHost = (hostId: string, avatar: string): void => {
    if (!avatar.startsWith("custom:")) return;
    const client = modelClientForHost(hostId);
    if (!client?.sendDesktopSurfaceRequest) return;
    if (hostId === "local") {
      if (customRoleAvatarUrls.has(avatar) || customRoleAvatarInFlight.has(avatar)) return;
      const request = client
        .sendDesktopSurfaceRequest<{ dataUrl?: string | null }>(ROLES_AVATAR_METHOD, { avatar })
        .then((result) => {
          if (disposed) return;
          const dataUrl = isSafeRoleAvatarDataUrl(result?.dataUrl) ? result.dataUrl : null;
          customRoleAvatarUrls.set(avatar, dataUrl);
          syncCustomRoleAvatarsGlobal();
          applyPickerRoles();
          delegationMention?.syncStyles();
          delegationMention?.refresh();
          sidebarAgentIcons.refreshRoles();
          for (const mounted of mountedByComposer.values()) {
            if (mounted.roleSnapshot) renderMounted(mounted);
          }
        })
        .catch((error) => {
          if (!disposed && error instanceof RendererMethodUnavailableError) {
            customRoleAvatarUrls.set(avatar, null);
          }
        })
        .finally(() => {
          if (customRoleAvatarInFlight.get(avatar) === request) {
            customRoleAvatarInFlight.delete(avatar);
          }
        });
      customRoleAvatarInFlight.set(avatar, request);
      return;
    }
    const key = `${hostId}::${avatar}`;
    if (remoteCustomRoleAvatarUrls.has(key) || remoteCustomRoleAvatarInFlight.has(key)) return;
    const request = client
      .sendDesktopSurfaceRequest<{ dataUrl?: string | null }>(ROLES_AVATAR_METHOD, { avatar })
      .then((result) => {
        if (disposed) return;
        const dataUrl = isSafeRoleAvatarDataUrl(result?.dataUrl) ? result.dataUrl : null;
        remoteCustomRoleAvatarUrls.set(key, dataUrl);
        sidebarAgentIcons.refreshRoles();
        for (const mounted of mountedByComposer.values()) {
          if (mounted.hostId === hostId && mounted.roleSnapshot) renderMounted(mounted);
        }
      })
      .catch((error) => {
        if (!disposed && error instanceof RendererMethodUnavailableError) {
          remoteCustomRoleAvatarUrls.set(key, null);
        }
      })
      .finally(() => {
        if (remoteCustomRoleAvatarInFlight.get(key) === request) {
          remoteCustomRoleAvatarInFlight.delete(key);
        }
      });
    remoteCustomRoleAvatarInFlight.set(key, request);
  };
  const ensureCustomRoleAvatarsLoaded = (roles: readonly AgentRole[]): void => {
    const activeCustomAvatars = new Set<string>(
      roles.map((role) => role.avatar).filter((avatar) => avatar.startsWith("custom:")),
    );
    let pruned = false;
    for (const key of [...customRoleAvatarUrls.keys()]) {
      if (!activeCustomAvatars.has(key)) {
        customRoleAvatarUrls.delete(key);
        pruned = true;
      }
    }
    if (pruned) syncCustomRoleAvatarsGlobal();
    for (const avatar of activeCustomAvatars) {
      fetchCustomRoleAvatarForHost("local", avatar);
    }
  };
  const refreshPickerRoles = (): Promise<void> => {
    if (pickerRolesInFlight) return pickerRolesInFlight;
    const client = modelClientForHost("local");
    if (!client?.sendDesktopSurfaceRequest) return Promise.resolve();
    const request = client
      .sendDesktopSurfaceRequest<{ roles: readonly AgentRole[] }>(ROLES_LIST_METHOD, {
        locale: settingsLifecycle.locale,
      })
      .then((result) => {
        if (disposed) return;
        cachedPickerRoles = Array.isArray(result?.roles) ? result.roles : [];
        applyPickerRoles();
        delegationMention?.syncStyles();
        delegationMention?.refresh();
        sidebarAgentIcons.refreshRoles();
        for (const mounted of mountedByComposer.values()) {
          if (mounted.roleSnapshot) renderMounted(mounted);
        }
        ensureCustomRoleAvatarsLoaded(cachedPickerRoles);
      })
      .catch(() => {
        // Keep previously loaded Roles when Host is momentarily unavailable.
      })
      .finally(() => {
        if (pickerRolesInFlight === request) pickerRolesInFlight = null;
      });
    pickerRolesInFlight = request;
    return request;
  };
  desktopSurfaces = installDesktopSurfacesLifecycle(window, {
    getClient: () => modelClientForHost("local"),
    setGroupMemberProjectExclusions: sidebarThreadState.setGroupMemberProjectExclusions,
    refreshGroupProjectFilter: sidebarThreadState.refreshGroupProjectFilter,
    getLocale: () => settingsLifecycle.locale,
    getWorkspaceRoots: () => [...draftWorkspaces.values()],
    openThread: (threadId, signal) => openLocalDesktopThread(threadId, signal),
    openRoleDraft: (role, signal) => openRoleDraft(role, signal),
    onBeforeOpen: () => settingsLifecycle.close(),
    onRolesUpdated: () => {
      void refreshPickerRoles();
    },
  });
  const widgets = createDesktopExtensionWidgetHost({
    document,
    getClient: () => modelClientForHost("local"),
    getLocale: () => settingsLifecycle.locale,
  });
  let adapterStatus: RendererAdapterStatus = {
    state: "installing",
    reason: "installing",
    modelUpdates: 0,
    hook: null,
  };
  const createHostHarnessAvailabilityState = (): HostHarnessAvailabilityState => ({
    plugins: null,
    directoryClient: null,
    changedDirectoryIds: new Map(),
    codex: null,
    codexRequest: null,
    codexAccounts: null,
    availability: {},
    errors: {},
    webUi: {},
    requestGeneration: 0,
    request: null,
    retryTimer: null,
    retryAttempt: 0,
    unsubscribeInspectionChanged: null,
  });
  const harnessAvailabilityByHost = new Map<string, HostHarnessAvailabilityState>();
  const codexAccountLoads = new WeakMap<RendererCodexAccountState, Promise<void>>();
  const hostHarnessAvailabilityState = (hostId: string): HostHarnessAvailabilityState => {
    let state = harnessAvailabilityByHost.get(hostId);
    if (!state) {
      state = createHostHarnessAvailabilityState();
      harnessAvailabilityByHost.set(hostId, state);
    }
    return state;
  };
  function pluginForHost(hostId: string, agent: string): HarnessPluginDescriptor | undefined {
    const plugin = hostHarnessAvailabilityState(hostId).plugins?.find(({ id }) => id === agent);
    const reference =
      hostId === "local"
        ? undefined
        : hostHarnessAvailabilityState("local").plugins?.find(({ id }) => id === agent);
    return compatibleRendererPluginPresentation(plugin, reference);
  }
  function syncDesktopSurfaceHarnessPlugins(): void {
    const byId = new Map<string, HarnessPluginDescriptor>();
    for (const [hostId, state] of harnessAvailabilityByHost) {
      if (hostId === "local") continue;
      for (const plugin of state.plugins ?? []) {
        if (!byId.has(plugin.id)) byId.set(plugin.id, plugin);
      }
    }
    for (const plugin of hostHarnessAvailabilityState("local").plugins ?? []) {
      byId.set(plugin.id, plugin);
    }
    desktopSurfaces?.syncHarnessPlugins([...byId.values()]);
  }
  const codexAccountsForHost = (hostId: string | null): RendererCodexAccountState | null => {
    if (!hostId) return null;
    const client = modelClientForHost(hostId);
    if (!client) return null;
    const state = hostHarnessAvailabilityState(hostId);
    if (state.codexAccounts?.client !== client) {
      state.codexAccounts?.dispose();
      state.codexAccounts = new RendererCodexAccountState(client, () => {
        queueMicrotask(() => {
          if (disposed || hostHarnessAvailabilityState(hostId).codexAccounts?.client !== client)
            return;
          for (const mounted of mountedByComposer.values()) {
            if (mounted.hostId !== hostId) continue;
            renderMounted(mounted);
            if (controller.get(mounted.composer).agent === "codex") void refreshDraftUsage(mounted);
          }
        });
      });
    }
    return state.codexAccounts;
  };
  const composerCodexAccounts = (composer: Element): RendererCodexAccountState | null =>
    codexAccountsForHost(mountedByComposer.get(composer)?.hostId ?? null);
  let activeAvailabilityHostId = "local";
  const activeHarnessAvailabilityState = (): HostHarnessAvailabilityState =>
    hostHarnessAvailabilityState(activeAvailabilityHostId);
  const connectionListeners = new Set<() => void>();
  const publishConnectionStatus = (): void => {
    for (const listener of connectionListeners) listener();
  };
  const availabilityRetryDelays = [500, 1000, 2000, 4000, 8000] as const;
  const usageRefreshTimers = new Map<Element, number>();
  const usageRefreshAttempts = new Map<Element, number>();

  // Re-read requests that settle while a retained root cannot be classified.
  const ownershipRecovery = new WeakMap<MountedComposer, number>();
  const modelRecovery = new WeakMap<MountedComposer, number>();
  const isRetainedComposer = (mounted: MountedComposer): boolean =>
    mounted.composer.isConnected &&
    mounted.composer.matches(CODEX_COMPOSER_SELECTOR) &&
    mountedByComposer.get(mounted.composer) === mounted;

  const isMountedComposer = (composer: Element): boolean =>
    composer.isConnected &&
    composer.matches(CODEX_COMPOSER_SELECTOR) &&
    !hasNativeComposerRequest(composer) &&
    orbitComposerKind(composer) === "codex" &&
    mountedByComposer.has(composer);

  const isCurrentModelRequest = (mounted: MountedComposer, generation: number): boolean =>
    isMountedComposer(mounted.composer) &&
    mountedByComposer.get(mounted.composer) === mounted &&
    controller.isCurrentModelRequest(mounted.composer, generation);

  const isCurrentOwnershipRequest = (mounted: MountedComposer, generation: number): boolean =>
    isMountedComposer(mounted.composer) &&
    mountedByComposer.get(mounted.composer) === mounted &&
    controller.isCurrentOwnershipRequest(mounted.composer, generation);

  const finishModelRequest = (mounted: MountedComposer, generation: number): void => {
    if (isCurrentModelRequest(mounted, generation)) {
      renderMounted(mounted);
    } else if (
      isRetainedComposer(mounted) &&
      controller.isCurrentModelRequest(mounted.composer, generation) &&
      orbitComposerKind(mounted.composer) === "unknown"
    ) {
      modelRecovery.set(mounted, generation);
      scheduleScan();
    }
  };

  let questions: ReturnType<typeof installRendererQuestions> | null = null;
  let questionAlerts: ReturnType<typeof installRendererQuestionAlerts> | null = null;
  const notifySubmission = (composer: Element, trigger: SubmissionTrigger): void => {
    const mounted = mountedByComposer.get(composer);
    if (mounted) pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
    const state = controller.recordSubmission(composer);
    // Follow-ups in an existing Thread must not change which Agent a new Thread starts with.
    const remembersDraft = shouldPersistNewThreadConfigurationSelection(
      state.phase,
      Boolean(draftRoleBinding(mounted?.modelTarget ?? null)),
    );
    const preferenceStorage = rendererNewThreadPreferenceStorage(activeModelHostId(composer));
    if (remembersDraft) writeNewThreadAgentPreference(state.agent, preferenceStorage);
    if (remembersDraft && state.agent !== "codex") {
      const model = controller.modelForAgent(composer, state.agent);
      if (model) {
        writeNewThreadExternalConfigurationPreference(
          state.agent,
          model,
          controller.thinkingOptionForAgent(composer, state.agent),
          controller.permissionModeForAgent(composer, state.agent),
          preferenceStorage,
        );
      }
    }
    window.dispatchEvent(
      new CustomEvent("codexhost:renderer-submission", {
        detail: {
          composerId: state.composerId,
          agent: state.agent,
          trigger,
        },
      }),
    );
    questions?.notifyActivity?.();
  };

  const showCodexUsageGateStatus = (
    mounted: MountedComposer,
    status: RendererCodexUsageGateStatus,
  ): void => {
    mounted.codexUsageBanner.update(status === "bypassed");
    const title =
      status === "unsupported"
        ? rendererHarnessMessages(settingsLifecycle.locale).codexUsageGateUnavailable
        : "";
    if (mounted.control.root.title !== title) mounted.control.root.title = title;
  };

  const composerClient = (mounted: MountedComposer): RendererModelClient | null =>
    mounted.hostId ? modelClientForHost(mounted.hostId) : null;
  const composerAvailability = (mounted: MountedComposer) => {
    if (!mounted.hostId) return {};
    const state = hostHarnessAvailabilityState(mounted.hostId);
    const agent = controller.get(mounted.composer).agent;
    return state.plugins && agent !== "codex" && !state.plugins.some(({ id }) => id === agent)
      ? { ...state.availability, [agent]: "unavailable" as const }
      : state.availability;
  };
  const pickerAvailability = (
    mounted: MountedComposer,
  ): Partial<Record<string, PickerAgentAvailability>> => {
    const availability = composerAvailability(mounted);
    if (!mounted.hostId) return availability;
    const { errors } = hostHarnessAvailabilityState(mounted.hostId);
    // Selectable is not runnable: submission still needs a confirmed model and permission mode.
    return {
      ...availability,
      ...Object.fromEntries(
        Object.entries(errors)
          .filter(([, error]) => error?.code === "credentialAccessRequired")
          .map(([agent]) => [agent, "credentialAccessRequired" as const]),
      ),
    };
  };
  const composerAdapterState = (mounted: MountedComposer): RendererAdapterStatus["state"] => {
    const manager = mounted.hostId
      ? window.__codexhostHostRoutingV1?.forHost(mounted.hostId)?.manager
      : null;
    const needsRpcSteering =
      manager != null && "kind" in manager && manager.kind === "main-process-rpc";
    return composerClient(mounted) && (!needsRpcSteering || window.__codexhostRpcSteeringV1)
      ? "ready"
      : "installing";
  };

  /**
   * Workspace of each Host's current draft, published by the draft prewarm
   * (the only place Desktop names it). External Harness drafts ask the Host
   * for live commands and skills; native Codex quota isolation separately
   * requires a workspace confirmed for this Composer's current draft identity.
   */
  const draftWorkspaces = new Map<string, string>();
  const draftRoles = new Map<
    string,
    {
      role: AgentRole;
      configurationPending: boolean;
      nativeSettings?: ScopedDraftRoleSettings | undefined;
    }
  >();
  const nativeDraftWorkspaces = createRendererNativeDraftWorkspaceStore();
  const draftIdFromComposerModelTarget = (target: readonly unknown[] | null): string | null =>
    target?.[0] === "default" && typeof target[1] === "string" && target[1].length > 0
      ? target[1]
      : null;
  const draftRoleBinding = (target: readonly unknown[] | null) => {
    const draftId = draftIdFromComposerModelTarget(target);
    return draftId ? draftRoles.get(draftId) : undefined;
  };
  const clearDraftRole = (target: readonly unknown[] | null, restoreNative = true): boolean => {
    const draftId = draftIdFromComposerModelTarget(target);
    const binding = draftRoleBinding(target);
    if (!draftId || !binding) return false;
    draftRoles.delete(draftId);
    const policy = window.__codexhostHostRoutingV1?.forHost("local")?.policy;
    if (policy?.scopedCreation) policy.selectRole(draftId, null);
    if (restoreNative) binding.nativeSettings?.restore();
    return true;
  };
  const applyDraftRole = (
    composer: Element,
    draftId: string,
    role: AgentRole | null,
    settingsUpdate?: {
      previous?: ScopedDraftRoleSettings | undefined;
      restoredDefaults?: Record<string, unknown> | undefined;
    },
  ): ScopedDraftRoleSettings | undefined => {
    const policy = window.__codexhostHostRoutingV1?.forComposer(composer)?.policy;
    if (policy?.hostId !== "local" || !policy.scopedCreation)
      throw new Error("Local Renderer draft routing is unavailable");
    const nativeRole = settingsUpdate && role?.harnessId === "codex" ? role : null;
    const needsSettings = nativeRole && (nativeRole.model || nativeRole.thinkingOptionId);
    const binding =
      role && (needsSettings || policy.requiresCreationMode)
        ? findScopedDraftModelBinding(composer, draftId)
        : null;
    if (role && policy.requiresCreationMode && !binding?.creationModes?.length)
      throw new Error("Native draft submission mode is unavailable");
    if (needsSettings && !binding) throw new Error("Native Codex draft settings are unavailable");
    policy.selectRole(draftId, role ? { slug: role.slug } : null, binding?.creationModes);
    if (binding && nativeRole) {
      return seedScopedDraftRoleSettings(
        { ...binding, modelSettings: settingsUpdate?.restoredDefaults ?? binding.modelSettings },
        nativeRole.model ? parseRoleModelRef(nativeRole.model) : undefined,
        nativeRole.thinkingOptionId,
        settingsUpdate?.previous,
      );
    }
    settingsUpdate?.previous?.restore();
    return undefined;
  };
  const activeNativeDraftComposers = (): RendererNativeDraftComposer[] =>
    [...mountedByComposer.values()].map((mounted) => ({
      composer: mounted.composer,
      hostId: threadIdFromComposerModelTarget(mounted.modelTarget)
        ? null
        : activeModelHostId(mounted.composer),
      draftId: draftIdFromComposerModelTarget(mounted.modelTarget),
    }));
  {
    const published: unknown = Reflect.get(window, "__codexhostDraftWorkspacesV1");
    if (typeof published === "object" && published !== null) {
      for (const [hostId, cwd] of Object.entries(published)) {
        if (typeof cwd === "string" && cwd.length > 0) draftWorkspaces.set(hostId, cwd);
      }
    }
  }
  const composerHandoffAvailable = (composer: Element, hostId?: string | null): boolean =>
    Boolean(openAdapterHandoff && canOpenAdapterHandoff?.(composer, hostId));
  const renderMounted = (mounted: MountedComposer): void => {
    if (!isMountedComposer(mounted.composer)) return;
    restorePendingDraftPreference(mounted);
    const hostId = mounted.hostId;
    const previousPicker = mounted.control.picker;
    mounted.control.setPlugins(
      hostId
        ? (hostHarnessAvailabilityState(hostId).plugins ?? EMPTY_PLUGINS).map(
            (plugin) => pluginForHost(hostId, plugin.id) ?? plugin,
          )
        : EMPTY_PLUGINS,
    );
    if (mounted.control.picker !== previousPicker) {
      applyPickerRoles(mounted.control, hostId);
      applyPickerSettingsEntry(mounted.control);
    }
    const accounts = composerCodexAccounts(mounted.composer);
    const currentCodexAccount = accounts?.accounts.find(
      ({ accountId }) => accountId === accounts.readyAccountId,
    );
    const catalogRequest = catalogRequests.get(mounted);
    const refreshing =
      catalogRequest?.refreshing &&
      controller.isCurrentModelRequest(mounted.composer, catalogRequest.generation);
    const handoffAvailable = composerHandoffAvailable(
      mounted.composer,
      rawModelHostId(mounted.composer),
    );
    mounted.handoffAvailable = handoffAvailable;
    const role =
      (hostId === "local" ? draftRoleBinding(mounted.modelTarget)?.role : undefined) ??
      mounted.roleSnapshot;
    const mountedRole = hostId && role ? resolveSidebarRole(hostId, role) : undefined;
    const externalSubmissionReady = renderComposerAgentControl(
      mounted.control,
      controller.get(mounted.composer),
      composerAdapterState(mounted),
      controller.isSwitching(mounted.composer) || mounted.ownershipStatus === "loading",
      pickerAvailability(mounted),
      refreshing ? { ...mounted.modelView, refreshing } : mounted.modelView,
      mounted.permissionModeView,
      mounted.usage,
      mounted.accountCredits,
      settingsLifecycle.locale,
      currentCodexAccount ?? null,
      mounted.ownershipStatus === "error",
      mounted.accountBalance,
      handoffAvailable,
      mountedRole,
    );
    const nativeTargetResolved =
      mounted.modelTarget?.[0] === "default" || mounted.modelTarget?.[0] === "conversation";
    const nativeEligible =
      nativeTargetResolved &&
      controller.get(mounted.composer).agent === "codex" &&
      mounted.ownershipStatus !== "loading" &&
      mounted.ownershipStatus !== "error" &&
      !controller.isSwitching(mounted.composer);
    const nativeThreadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    if (nativeThreadId) nativeDraftWorkspaces.delete(mounted.composer);
    const nativeDraftScope = nativeThreadId
      ? null
      : nativeDraftWorkspaces.resolve({
          composer: mounted.composer,
          hostId: activeModelHostId(mounted.composer),
          draftId: draftIdFromComposerModelTarget(mounted.modelTarget),
        });
    const nativeSubmissionReady = mounted.nativeInferenceRoute.update(
      composerClient(mounted),
      nativeThreadId,
      nativeEligible,
      nativeDraftScope,
    );
    showCodexUsageGateStatus(
      mounted,
      mounted.codexUsageGate.update(externalSubmissionReady || nativeSubmissionReady),
    );
    if (mounted.control.usage) {
      mounted.control.usage.onOpen = () => {
        void refreshThreadUsage(
          mounted,
          controller.get(mounted.composer).agent === "codex" ? undefined : "exact",
        );
      };
    }
  };

  let delegationMention: RendererDelegationMentionControl | null = null;
  const skillContext = (editor: HTMLElement): RendererSkillContext | null => {
    const composer = composerForElement(editor);
    const mounted = composer ? mountedByComposer.get(composer) : undefined;
    if (
      !mounted ||
      !editor.isContentEditable ||
      controller.get(mounted.composer).agent === "codex" ||
      isOwnershipSubmissionBlocked(mounted.ownershipStatus)
    )
      return null;
    const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    const hostId = threadId ? mounted.hostId : activeModelHostId(mounted.composer);
    if (hostId !== "local") return null;
    const client = modelClientForHost(hostId);
    if (!client) return null;
    const cwd = draftWorkspaces.get(hostId);
    return { client, params: threadId ? { threadId } : cwd ? { cwd } : {} };
  };
  const skillLibrary = createRendererSkillLibrary({
    context: skillContext,
    locale: () => settingsLifecycle.locale,
    changed: () => delegationMention?.refresh(),
  });
  const disposeSkillReferences = installRendererSkillReferences(
    document,
    (editor) => skillContext(editor) !== null,
  );
  /**
   * `keepCurrent` refreshes in place (the `#` menu reopening) instead of
   * clearing first, so an open menu never flickers empty.
   */
  const refreshCommands = async (
    mounted: MountedComposer,
    { keepCurrent = false }: { keepCurrent?: boolean } = {},
  ): Promise<void> => {
    const generation = ++mounted.commandRequestGeneration;
    const agent = controller.get(mounted.composer).agent;
    const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    const hostId = threadId ? mounted.hostId : activeModelHostId(mounted.composer);
    const requestControl = modelControl;
    const client = modelClientForHostFrom(requestControl, hostId);
    if (!keepCurrent || agent === "codex") mounted.control.harnessCommands.setCommands([]);
    if (agent === "codex" || !client) return;
    try {
      // A Thread's loaded Session reports its live catalog (custom commands,
      // skills); the Host falls back to the static Adapter catalog otherwise.
      const catalog = threadId
        ? await client.inspectThreadCommands({ threadId })
        : await client.inspectHarnessCommands({
            harnessId: harnessIdSchema.parse(agent),
            ...(hostId && draftWorkspaces.has(hostId) ? { cwd: draftWorkspaces.get(hostId) } : {}),
          });
      if (
        disposed ||
        mountedByComposer.get(mounted.composer) !== mounted ||
        mounted.commandRequestGeneration !== generation ||
        requestControl !== modelControl ||
        (threadIdFromComposerModelTarget(mounted.modelTarget)
          ? mounted.hostId
          : activeModelHostId(mounted.composer)) !== hostId ||
        controller.get(mounted.composer).agent !== agent
      )
        return;
      mounted.control.harnessCommands.setCommands(
        catalog.commands,
        threadIdFromComposerModelTarget(mounted.modelTarget) !== null,
        catalog.source,
      );
      delegationMention?.refresh();
    } catch {
      // Keep the entry unavailable. Never open a Session as a catalog fallback.
    }
  };

  const executeCommand = async (
    mounted: MountedComposer,
    command: HarnessCommandDescriptor,
  ): Promise<void> => {
    const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    if (!threadId || !modelControl || controller.get(mounted.composer).agent === "codex") return;
    if (isHarnessDirectoryUnsupported(mounted.hostId)) return;
    const client = composerClient(mounted);
    if (!client) return;
    mounted.control.harnessCommands.setExecuting(command.id);
    try {
      await client.executeThreadCommand({ threadId, commandId: command.id });
    } catch (error) {
      console.error(
        "codexhost Harness command failed",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      mounted.control.harnessCommands.setExecuting(null);
    }
  };

  const selectCommand = (mounted: MountedComposer, command: HarnessCommandDescriptor): void => {
    const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    if (!modelControl || controller.get(mounted.composer).agent === "codex") return;
    if (!threadId && rendererHarnessCommandExecutesDirectly(command)) return;
    const editor = mounted.composer.querySelector<HTMLElement>(EDITOR_SELECTOR);
    if (
      routeRendererHarnessCommandSelection(editor, command, () => {
        void executeCommand(mounted, command);
      })
    ) {
      return;
    }
    console.error("codexhost Harness command could not claim the current Composer editor");
  };

  const applyThreadUsageUpdate = (hostId: string, update: ThreadUsageInspection): void => {
    for (const mounted of mountedByComposer.values()) {
      if (
        mounted.hostId !== hostId ||
        threadIdFromComposerModelTarget(mounted.modelTarget) !== update.threadId
      )
        continue;
      mounted.usageRequestGeneration += 1;
      mounted.usage = update.usage;
      mounted.accountCredits = update.accountCredits ?? null;
      mounted.accountBalance = update.accountBalance ?? null;
      if (update.accountCreditsSupported !== undefined)
        mounted.accountCreditsSupported = update.accountCreditsSupported;
      if (hasExternalThreadUsageEvidence(update)) usageRefreshAttempts.delete(mounted.composer);
      renderMounted(mounted);
    }
  };

  /**
   * A Thread Composer also starts in the draft phase until its owner is read, and stays there
   * when that read fails. Only a new-Thread draft has draft usage to load.
   */
  function isDraftUsageComposer(mounted: MountedComposer): boolean {
    return (
      controller.get(mounted.composer).phase === "draft" &&
      !controller.isSwitching(mounted.composer) &&
      !controller.isSubmissionPending(mounted.composer) &&
      !threadIdFromComposerModelTarget(mounted.modelTarget)
    );
  }

  const refreshDraftUsage = async (mounted: MountedComposer): Promise<void> => {
    if (!isDraftUsageComposer(mounted)) return;
    const agent = controller.get(mounted.composer).agent;
    const accounts = agent === "codex" ? composerCodexAccounts(mounted.composer) : null;
    const accountId = accounts?.readyAccountId;
    const client = composerClient(mounted);
    const hostId = mounted.hostId;
    const previous = draftUsageRequests.get(mounted);
    if (
      agent !== "codex" &&
      previous?.pending &&
      previous.client === client &&
      previous.generation === mounted.usageRequestGeneration
    )
      return;
    const generation = ++mounted.usageRequestGeneration;
    const request = { client, generation, pending: true };
    draftUsageRequests.set(mounted, request);
    mounted.draftUsageClient = null;
    mounted.usage = null;
    mounted.accountCredits = null;
    mounted.accountBalance = null;
    mounted.accountCreditsSupported = false;
    renderMounted(mounted);
    const isCurrent = (): boolean =>
      !disposed &&
      mounted.hostId === hostId &&
      composerClient(mounted) === client &&
      mounted.composer.isConnected &&
      mountedByComposer.get(mounted.composer) === mounted &&
      mounted.usageRequestGeneration === generation &&
      controller.get(mounted.composer).agent === agent &&
      isDraftUsageComposer(mounted);
    try {
      if (!client) return;
      if (agent === "codex") {
        if (!accountId || !client.inspectCodexAccountUsage) return;
        const result = await client.inspectCodexAccountUsage({ accountId });
        if (
          !isCurrent() ||
          composerCodexAccounts(mounted.composer) !== accounts ||
          accounts?.readyAccountId !== accountId ||
          result.accountId !== accountId
        )
          return;
        mounted.usage = result.usage;
        mounted.accountCredits = result.accountCredits ?? null;
      } else {
        if (!client.inspectHarnessAccount) return;
        const result = await client.inspectHarnessAccount({
          harnessId: harnessIdSchema.parse(agent),
        });
        if (!isCurrent() || result.harnessId !== agent) return;
        mounted.accountCredits = result.account?.credits ?? null;
      }
      mounted.draftUsageClient = client;
      renderMounted(mounted);
    } catch {
      // Unknown quota stays empty instead of retaining another Account or Harness's values.
    } finally {
      request.pending = false;
    }
  };

  const refreshThreadUsage = async (mounted: MountedComposer, refresh?: "exact"): Promise<void> => {
    const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    if (!threadId) {
      await refreshDraftUsage(mounted);
      return;
    }
    if (!modelControl) {
      mounted.usage = null;
      mounted.accountCredits = null;
      mounted.accountBalance = null;
      usageRefreshAttempts.delete(mounted.composer);
      renderMounted(mounted);
      return;
    }
    const hostId = mounted.hostId;
    const client = composerClient(mounted);
    if (!client) return;
    const generation = ++mounted.usageRequestGeneration;
    try {
      const result = await client.inspectThreadUsage({
        threadId,
        ...(refresh ? { refresh } : {}),
      });
      if (
        disposed ||
        mountedByComposer.get(mounted.composer) !== mounted ||
        !mounted.composer.isConnected ||
        mounted.usageRequestGeneration !== generation ||
        mounted.hostId !== hostId ||
        composerClient(mounted) !== client ||
        threadIdFromComposerModelTarget(mounted.modelTarget) !== threadId ||
        result.threadId !== threadId
      ) {
        return;
      }
      mounted.usage = result.usage;
      mounted.accountCredits = result.accountCredits ?? null;
      mounted.accountBalance = result.accountBalance ?? null;
      mounted.accountCreditsSupported = result.accountCreditsSupported ?? false;
      if (
        result.usage !== null &&
        (!mounted.accountCreditsSupported || result.accountCredits || result.accountBalance)
      ) {
        usageRefreshAttempts.delete(mounted.composer);
      }
      renderMounted(mounted);
      if (
        shouldRetryExternalThreadUsage(
          mounted.accountCreditsSupported,
          result.usage,
          result.accountCredits ?? null,
          result.accountBalance ?? null,
        )
      ) {
        scheduleThreadUsageRefresh(mounted);
      }
    } catch (error) {
      if (
        mountedByComposer.get(mounted.composer) === mounted &&
        mounted.usageRequestGeneration === generation
      ) {
        renderMounted(mounted);
        if (
          !(error instanceof RendererMethodUnavailableError) &&
          shouldRetryExternalThreadUsage(mounted.accountCreditsSupported, null, null)
        ) {
          scheduleThreadUsageRefresh(mounted);
        }
      }
    }
  };

  const scheduleThreadUsageRefresh = (mounted: MountedComposer): void => {
    if (usageRefreshTimers.has(mounted.composer)) return;
    const attempt = usageRefreshAttempts.get(mounted.composer) ?? 0;
    if (!canScheduleExternalThreadUsageRefresh(attempt)) return;
    usageRefreshAttempts.set(mounted.composer, attempt + 1);
    const timer = window.setTimeout(() => {
      usageRefreshTimers.delete(mounted.composer);
      void refreshThreadUsage(mounted);
    }, rendererUsageRefreshDelay(attempt));
    usageRefreshTimers.set(mounted.composer, timer);
  };

  const isExternalConfigurationReady = (mounted: MountedComposer): boolean => {
    const current = controller.get(mounted.composer);
    if (current.agent === "codex") return true;
    return (
      !isHarnessDirectoryUnsupported(mounted.hostId) &&
      composerAdapterState(mounted) === "ready" &&
      isExternalConfigurationReadyView(mounted.modelView, mounted.permissionModeView)
    );
  };

  const clearDraftPrewarm = async (composer: Element): Promise<void> => {
    const policy = await waitForRendererDraftPrewarmPolicy(window, composer);
    await policy.clear();
  };

  const clearHostAppliedDraftKeys = (hostId: string | null, except?: MountedComposer): void => {
    for (const candidate of mountedByComposer.values()) {
      if (candidate !== except && candidate.hostId === hostId) {
        candidate.appliedDraftKey = null;
      }
    }
  };

  const applyDraftAgentCarrier = (
    composer: Element,
    agent: RendererAgent,
    options?: {
      reuseApplied?: boolean;
      onNativeDefaultsRestored?: (defaults: Record<string, unknown>) => void;
    },
  ): boolean => {
    if (isOrbitComposer(composer)) return false;
    const mounted = mountedByComposer.get(composer);
    if (agent !== "codex" && isHarnessDirectoryUnsupported(mounted?.hostId)) return false;
    const model = controller.modelForAgent(composer, agent);
    const hasConcreteModel = model !== undefined;
    const deferPrewarm =
      agent !== "codex" && draftRoleBinding(mounted?.modelTarget ?? null)?.role.harnessId === agent;
    const thinkingOptionId =
      agent !== "codex" && hasConcreteModel
        ? controller.thinkingOptionForAgent(composer, agent)
        : undefined;
    const permissionModeId =
      agent !== "codex" && hasConcreteModel
        ? controller.permissionModeForAgent(composer, agent)
        : undefined;
    const carrierKey = mounted
      ? JSON.stringify([
          mounted.modelTarget,
          mounted.hostId,
          agent,
          model?.id ?? null,
          model?.serviceTier ?? null,
          thinkingOptionId ?? null,
          permissionModeId ?? null,
          deferPrewarm,
        ])
      : null;
    if (
      options?.reuseApplied &&
      mounted &&
      carrierKey !== null &&
      mounted.appliedDraftKey === carrierKey
    ) {
      return true;
    }
    const args = [agent, model, thinkingOptionId, permissionModeId, composer] as const;
    const onNativeDefaultsRestored = options?.onNativeDefaultsRestored;
    const applied =
      (deferPrewarm || onNativeDefaultsRestored
        ? applyAdapterAgent?.(...args, { deferPrewarm, onNativeDefaultsRestored })
        : applyAdapterAgent?.(...args)) ?? agent === "codex";
    if (mounted) {
      clearHostAppliedDraftKeys(mounted.hostId, mounted);
      mounted.appliedDraftKey = applied ? carrierKey : null;
    }
    return applied;
  };

  const applyExternalConfiguration = (
    mounted: MountedComposer,
    agent: Exclude<RendererAgent, "codex">,
    model: HarnessModelRef,
    thinkingOptionId?: HarnessThinkingOptionId,
    permissionModeId?: HarnessPermissionModeId,
  ): boolean => {
    if (isHarnessDirectoryUnsupported(mounted.hostId)) return false;
    clearHostAppliedDraftKeys(mounted.hostId);
    const args = [agent, model, thinkingOptionId, permissionModeId, mounted.composer] as const;
    return applyComposerModelWrite(mounted.modelTarget, () => {
      const applied =
        draftRoleBinding(mounted.modelTarget)?.role.harnessId === agent
          ? applyAdapterAgent?.(...args, { deferPrewarm: true })
          : applyAdapterAgent?.(...args);
      return applied ?? false;
    });
  };

  const loadThreadOwnership = async (mounted: MountedComposer): Promise<void> => {
    if (!isMountedComposer(mounted.composer)) return;
    ownershipRecovery.delete(mounted);
    modelRecovery.delete(mounted);
    const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    if (!threadId) {
      mounted.ownershipStatus = "not-required";
      mounted.roleSnapshot = null;
      return;
    }
    const requestModelControl = modelControl;
    const requestHostId = activeModelHostId(mounted.composer);
    const client = modelClientForHostFrom(requestModelControl, requestHostId);
    const generation = controller.beginOwnershipRequest(mounted.composer);
    const usageGeneration = mounted.usageRequestGeneration;
    mounted.ownershipStatus = "loading";
    mounted.roleSnapshot = null;
    renderMounted(mounted);
    try {
      if (!client || !requestHostId) throw new Error("Thread ownership control is unavailable");
      mounted.hostId = requestHostId;
      const inspection = await client.inspectThread({ threadId });
      if (
        !isCurrentOwnershipRequest(mounted, generation) ||
        mountedByComposer.get(mounted.composer) !== mounted ||
        threadIdFromComposerModelTarget(mounted.modelTarget) !== threadId ||
        mounted.hostId !== requestHostId ||
        modelControl !== requestModelControl ||
        activeModelHostId(mounted.composer) !== requestHostId
      ) {
        return;
      }
      const { agent, model, thinkingOptionId, permissionModeId } =
        restoredThreadOwnership(inspection);
      if (mounted.usageRequestGeneration === usageGeneration) {
        mounted.usage = inspection.owner === "external" ? (inspection.usage ?? null) : null;
      }
      const restored = controller.restore(
        mounted.composer,
        agent,
        model,
        thinkingOptionId,
        permissionModeId,
      );
      if (!restored) {
        throw new Error("Thread owner could not be applied to the Composer");
      }
      mounted.ownershipStatus = "ready";
      mounted.roleSnapshot = inspection.roleSnapshot ?? null;
      if (agent !== "codex") {
        if (inspection.owner !== "external") {
          throw new Error("External Thread inspection did not include configuration");
        }
        mounted.sessionCatalog = inspection.catalog;
        mounted.threadConfiguration = {
          ...(inspection.effectiveModel ? { effectiveModel: inspection.effectiveModel } : {}),
          ...(inspection.resolvedModelLabel
            ? { resolvedModelLabel: inspection.resolvedModelLabel }
            : {}),
          ...(inspection.effectiveThinkingOptionId
            ? { effectiveThinkingOptionId: inspection.effectiveThinkingOptionId }
            : {}),
          ...(inspection.availableThinkingOptions
            ? { availableThinkingOptions: inspection.availableThinkingOptions }
            : {}),
          ...(inspection.effectivePermissionModeId
            ? { effectivePermissionModeId: inspection.effectivePermissionModeId }
            : {}),
        };
        mounted.modelView = { status: "loading" };
        mounted.permissionModeView = { status: "loading" };
        void loadExternalCatalog(mounted);
      } else {
        mounted.threadConfiguration = undefined;
        mounted.sessionCatalog = undefined;
        mounted.modelView = { status: "idle" };
        mounted.permissionModeView = { status: "idle" };
      }
    } catch {
      if (!isCurrentOwnershipRequest(mounted, generation)) return;
      mounted.ownershipStatus = "error";
    } finally {
      if (isCurrentOwnershipRequest(mounted, generation)) {
        renderMounted(mounted);
        if (mounted.ownershipStatus !== "error") void refreshCommands(mounted);
        sidebarAgentIcons.refresh();
        // Ownership can already contain Usage, but only usage inspection tells
        // us whether this (possibly unknown) plugin also supplies account quota.
        if (mounted.ownershipStatus !== "error") void refreshThreadUsage(mounted);
      } else if (
        isRetainedComposer(mounted) &&
        controller.isCurrentOwnershipRequest(mounted.composer, generation) &&
        orbitComposerKind(mounted.composer) === "unknown"
      ) {
        ownershipRecovery.set(mounted, generation);
        scheduleScan();
      }
    }
  };

  const refreshMountedConversationTarget = (mounted: MountedComposer): boolean => {
    const currentTarget = findComposerModelTarget(mounted.composer);
    const resolution = lateConversationTargetResolution(
      mounted.modelTarget,
      currentTarget,
      controller.get(mounted.composer).phase,
      controller.isSubmissionPending(mounted.composer),
    );
    if (resolution === "none") return false;

    const previousTarget = mounted.modelTarget;
    const nextHostId = activeModelHostId(mounted.composer);
    const nextControllerTarget = controllerTarget(currentTarget, nextHostId);
    mounted.modelTarget = currentTarget;
    mounted.hostId = nextHostId;
    const rebound =
      resolution === "transfer"
        ? controller.transfer(mounted.composer, mounted.composer, nextControllerTarget)
        : controller.rebindConversation(mounted.composer, nextControllerTarget) !== null;
    if (!rebound) {
      mounted.ownershipStatus = "error";
      renderMounted(mounted);
      return true;
    }
    const roleCreated =
      threadIdFromComposerModelTarget(currentTarget) && clearDraftRole(previousTarget, false);
    if (resolution === "transfer") {
      if (roleCreated) {
        void loadThreadOwnership(mounted);
        return true;
      }
      mounted.ownershipStatus = "ready";
      renderMounted(mounted);
      if (shouldRetryExternalThreadUsage(mounted.accountCreditsSupported, null, null)) {
        scheduleThreadUsageRefresh(mounted);
      }
    } else {
      mounted.composerId = controller.get(mounted.composer).composerId;
      mounted.modelView = { status: "idle" };
      mounted.permissionModeView = { status: "idle" };
      mounted.threadConfiguration = undefined;
      mounted.sessionCatalog = undefined;
      mounted.ownershipStatus = "loading";
      mounted.roleSnapshot = null;
      mounted.usage = null;
      mounted.accountCredits = null;
      mounted.accountBalance = null;
      mounted.usageRequestGeneration += 1;
      usageRefreshAttempts.delete(mounted.composer);
      if (previousTarget?.[0] === "conversation") renderMounted(mounted);
      void loadThreadOwnership(mounted);
    }
    sidebarAgentIcons.refresh();
    return true;
  };

  const loadExternalCatalog = async (
    mounted: MountedComposer,
    credentialAccess?: "allow",
    refresh = false,
  ): Promise<void> => {
    if (!isMountedComposer(mounted.composer)) return;
    modelRecovery.delete(mounted);
    void refreshCommands(mounted);
    const state = controller.get(mounted.composer);
    if (state.agent === "codex") return;
    const agent = state.agent;
    const requestModelControl = modelControl;
    const isDraft = !threadIdFromComposerModelTarget(mounted.modelTarget);
    const requestHostId = isDraft ? activeModelHostId(mounted.composer) : mounted.hostId;
    if (!requestHostId) {
      mounted.modelView = {
        status: "waitingForAdapter",
        thinkingSelectionSupported: false,
      };
      mounted.permissionModeView = { status: "idle" };
      renderMounted(mounted);
      return;
    }
    if (isDraft) mounted.hostId = requestHostId;
    const pending = catalogRequests.get(mounted);
    if (
      pending?.refreshing &&
      pending.agent === agent &&
      pending.hostId === requestHostId &&
      pending.client === composerClient(mounted) &&
      isCurrentModelRequest(mounted, pending.generation)
    )
      return;
    const hostState = hostHarnessAvailabilityState(requestHostId);
    if (!hostState.plugins) void refreshHarnessAvailabilityForHost(requestHostId);
    const availability =
      hostState.availability[agent] ?? (hostState.plugins ? "unavailable" : "checking");
    const hasSessionCatalog = !isDraft && hasUsableModelCatalog(mounted.sessionCatalog);
    // The selected Harness inspection already validates availability. Waiting
    // for its background discovery first would defeat interactive scheduling.
    if (
      !hasSessionCatalog &&
      availability !== "ready" &&
      availability !== "checking" &&
      !(credentialAccess && hostState.errors[agent]?.code === "credentialAccessRequired")
    ) {
      mounted.modelView = {
        status: composerAdapterState(mounted) === "ready" ? "error" : "waitingForAdapter",
        thinkingSelectionSupported: false,
        ...(availability ? { error: `${agent} runtime is ${availability}` } : {}),
      };
      mounted.permissionModeView = { status: "idle" };
      renderMounted(mounted);
      return;
    }
    mounted.modelView = {
      status: composerAdapterState(mounted) === "ready" ? "loading" : "waitingForAdapter",
      thinkingSelectionSupported: false,
    };
    mounted.permissionModeView = { status: "idle" };
    renderMounted(mounted);
    if (!composerClient(mounted)) return;
    const generation = controller.beginModelRequest(mounted.composer);
    let catalogRequest: MountedCatalogRequest | undefined;
    try {
      if (!requestModelControl || !requestHostId) {
        throw new Error("External configuration control is unavailable");
      }
      const client = modelClientForHostFrom(requestModelControl, requestHostId);
      if (!client) {
        throw new Error(`Renderer Model request manager is unavailable for Host ${requestHostId}`);
      }
      catalogRequest = { client, hostId: requestHostId, agent, generation };
      catalogRequests.set(mounted, catalogRequest);
      const isCurrentCatalogRequest = (): boolean =>
        isCurrentModelRequest(mounted, generation) &&
        controller.get(mounted.composer).agent === agent &&
        mounted.hostId === requestHostId &&
        modelControl === requestModelControl &&
        modelClientForHostFrom(requestModelControl, requestHostId) === client &&
        activeModelHostId(mounted.composer) === requestHostId;
      let readyInspection: Extract<HarnessInspection, { status: "ready" }> | undefined;
      let inspectionError: Error | undefined;
      const shouldInspectHarness =
        !hasSessionCatalog ||
        refresh ||
        Boolean(credentialAccess) ||
        availability === "ready" ||
        availability === "checking";
      if (shouldInspectHarness) {
        try {
          const inspection = await client.inspectHarness({
            harnessId: harnessIdSchema.parse(agent),
            ...(refresh ? { refresh: true } : {}),
            ...(credentialAccess ? { credentialAccess } : {}),
          });
          if (!isCurrentCatalogRequest()) return;
          if (credentialAccess) {
            hostState.availability = { ...hostState.availability, [agent]: inspection.status };
            hostState.errors[agent] =
              inspection.status === "ready"
                ? undefined
                : {
                    code: inspection.error.code,
                    message: inspection.error.message,
                    retryable: inspection.error.retryable,
                  };
            hostState.webUi[agent] =
              requestHostId === "local" &&
              inspection.status === "ready" &&
              inspection.webUi?.open === true;
            publishConnectionStatus();
            for (const candidate of mountedByComposer.values())
              if (candidate !== mounted && candidate.hostId === requestHostId)
                renderMounted(candidate);
          }
          if (inspection.status === "ready") {
            readyInspection = inspection;
          } else {
            inspectionError = new Error(inspection.error.message);
          }
        } catch (error) {
          if (!isCurrentCatalogRequest()) return;
          inspectionError = error instanceof Error ? error : new Error(String(error));
        }
      }
      const current = controller.get(mounted.composer);
      const lockedSessionCatalog =
        current.phase === "locked" && hasUsableModelCatalog(mounted.sessionCatalog)
          ? mounted.sessionCatalog
          : undefined;
      if (!readyInspection && !lockedSessionCatalog) {
        throw (
          inspectionError ??
          new Error(hostState.errors[agent]?.message ?? `${agent} runtime is ${availability}`)
        );
      }
      const roleBinding = draftRoleBinding(mounted.modelTarget);
      const initialRole =
        roleBinding?.configurationPending && roleBinding.role.harnessId === agent
          ? roleBinding.role
          : undefined;
      const previousModel = controller.modelForAgent(mounted.composer, agent);
      const modelCatalog =
        !refresh && current.phase === "locked" && mounted.sessionCatalog
          ? mounted.sessionCatalog
          : (mergeInspectedAndSessionCatalog(
              readyInspection?.catalog,
              current.phase === "locked" ? mounted.sessionCatalog : undefined,
              previousModel,
            ) ?? readyInspection!.catalog);
      const previousModelAvailable =
        previousModel !== undefined &&
        catalogModelForRef(modelCatalog, previousModel) !== undefined;
      const preferredConfiguration =
        current.phase === "draft" && (initialRole || !previousModelAvailable)
          ? readNewThreadExternalConfigurationPreference(
              agent,
              modelCatalog,
              readyInspection?.permissionModes,
              rendererNewThreadPreferenceStorage(mounted.hostId),
            )
          : undefined;
      const previousPermissionModeId = controller.permissionModeForAgent(mounted.composer, agent);
      const permissionModeLock =
        readyInspection &&
        permissionModeSelectionLocked({
          phase: current.phase,
          permissionModeScope: readyInspection.capabilities.configuration.permissionModeScope,
        })
          ? {
              selectionLocked: true as const,
              selectionLockedReason: rendererHarnessMessages(settingsLifecycle.locale)
                .permissionModeFixedAtCreate,
            }
          : {};
      let selectedPermissionModeId: HarnessPermissionModeId | undefined;
      if (readyInspection?.capabilities.configuration.selectPermissionMode) {
        const permissionModes = readyInspection.permissionModes;
        if (!permissionModes) {
          throw new Error("External Harness omitted its Permission Mode catalog");
        }
        mounted.permissionModeView = {
          status: "loading",
          catalog: permissionModes,
          ...permissionModeLock,
        };
        const restoredPermissionModeId =
          current.phase === "locked"
            ? lockedPermissionMode(
                permissionModes,
                mounted.threadConfiguration?.effectivePermissionModeId,
                previousPermissionModeId,
              )
            : undefined;
        const preferredPermissionModeId =
          preferredConfiguration?.permissionModeId ??
          (agent === "claude-code" && mounted.hostId === "local"
            ? readClaudePermissionModePreference(permissionModes)
            : undefined);
        selectedPermissionModeId = draftPermissionMode(
          permissionModes,
          restoredPermissionModeId ?? previousPermissionModeId ?? preferredPermissionModeId,
        );
        mounted.permissionModeView = {
          status: "loading",
          catalog: permissionModes,
          selected: selectedPermissionModeId,
          ...permissionModeLock,
        };
      } else {
        mounted.permissionModeView = { status: "unsupported" };
      }

      const selectModelSupported = readyInspection
        ? readyInspection.capabilities.configuration.selectModel
        : true;
      const selectThinkingSupported = readyInspection
        ? readyInspection.capabilities.configuration.selectThinkingOption
        : sessionSupportsThinkingSelection(modelCatalog, mounted.threadConfiguration);
      if (!selectModelSupported || modelCatalog.models.length === 0) {
        mounted.modelView = {
          status: "empty",
          catalog: modelCatalog,
          thinkingSelectionSupported: false,
        };
        if (selectedPermissionModeId && mounted.permissionModeView.catalog) {
          controller.setExternalPermissionMode(mounted.composer, agent, selectedPermissionModeId);
          mounted.permissionModeView = {
            status: "ready",
            catalog: mounted.permissionModeView.catalog,
            selected: selectedPermissionModeId,
            ...permissionModeLock,
          };
        }
        return;
      }
      if (current.phase === "locked" && previousModel && !previousModelAvailable) {
        mounted.modelView = {
          status: "error",
          catalog: modelCatalog,
          selected: previousModel,
          thinkingSelectionSupported: selectThinkingSupported,
          error: "Existing Thread Model is absent from the current Catalog",
        };
        if (selectedPermissionModeId && mounted.permissionModeView.catalog) {
          mounted.permissionModeView = {
            status: "ready",
            catalog: mounted.permissionModeView.catalog,
            selected: selectedPermissionModeId,
            ...permissionModeLock,
          };
        }
        return;
      }

      const roleModel = initialRole?.model ? parseRoleModelRef(initialRole.model) : undefined;
      if (roleModel && !catalogModelForRef(modelCatalog, roleModel)) {
        mounted.modelView = {
          status: "error",
          catalog: modelCatalog,
          thinkingSelectionSupported: selectThinkingSupported,
          error: `Role Model '${roleModel.id}' is absent from the current Catalog`,
        };
        if (selectedPermissionModeId && mounted.permissionModeView.catalog) {
          controller.setExternalPermissionMode(mounted.composer, agent, selectedPermissionModeId);
          mounted.permissionModeView = {
            status: "ready",
            catalog: mounted.permissionModeView.catalog,
            selected: selectedPermissionModeId,
            ...permissionModeLock,
          };
        }
        return;
      }
      const selected =
        roleModel ??
        (!initialRole && previousModelAvailable
          ? previousModel
          : (preferredConfiguration?.model ??
            modelCatalog.defaultModel ??
            (lockedSessionCatalog ? modelCatalog.models[0]?.ref : undefined)));
      if (!selected) throw new Error("External Harness did not report its default Model");
      const effectiveCatalog =
        current.phase === "locked" && mounted.threadConfiguration
          ? catalogWithConfigurationState(modelCatalog, selected, mounted.threadConfiguration)
          : modelCatalog;
      const previousThinkingOptionId = controller.thinkingOptionForAgent(mounted.composer, agent);
      const requestedThinkingOptionId = initialRole
        ? (initialRole.thinkingOptionId ??
          (sameHarnessModelRef(preferredConfiguration?.model, selected)
            ? preferredConfiguration?.thinkingOptionId
            : undefined))
        : previousModelAvailable
          ? previousThinkingOptionId
          : preferredConfiguration?.thinkingOptionId;
      const selectedThinkingOptionId = selectThinkingSupported
        ? draftThinkingOptionForModel(effectiveCatalog, selected, requestedThinkingOptionId)
        : undefined;
      if (
        current.phase === "draft" &&
        (initialRole ||
          !sameHarnessModelRef(previousModel, selected) ||
          previousThinkingOptionId !== selectedThinkingOptionId ||
          previousPermissionModeId !== selectedPermissionModeId)
      ) {
        if (
          !applyExternalConfiguration(
            mounted,
            agent,
            selected,
            selectedThinkingOptionId,
            selectedPermissionModeId,
          )
        ) {
          throw new Error("External configuration could not be applied to the Composer");
        }
        try {
          await clearDraftPrewarm(mounted.composer);
        } catch (error) {
          if (isCurrentModelRequest(mounted, generation)) {
            applyDraftAgentCarrier(mounted.composer, agent);
          }
          throw error;
        }
        if (!isCurrentModelRequest(mounted, generation)) return;
      }
      controller.setExternalModel(mounted.composer, agent, selected);
      controller.setExternalThinkingOption(mounted.composer, agent, selectedThinkingOptionId);
      if (selectedPermissionModeId) {
        controller.setExternalPermissionMode(mounted.composer, agent, selectedPermissionModeId);
      }
      if (roleBinding && initialRole) roleBinding.configurationPending = false;
      mounted.modelView = {
        status: "ready",
        catalog: effectiveCatalog,
        selected,
        ...(selectedThinkingOptionId ? { selectedThinkingOptionId } : {}),
        ...(mounted.threadConfiguration?.resolvedModelLabel
          ? { resolvedModelLabel: mounted.threadConfiguration.resolvedModelLabel }
          : {}),
        thinkingSelectionSupported: selectThinkingSupported,
      };
      if (selectedPermissionModeId && mounted.permissionModeView.catalog) {
        mounted.permissionModeView = {
          status: "ready",
          catalog: mounted.permissionModeView.catalog,
          selected: selectedPermissionModeId,
          ...permissionModeLock,
        };
      }
    } catch (error) {
      if (!isCurrentModelRequest(mounted, generation)) return;
      const selected = controller.modelForAgent(mounted.composer, agent);
      const selectedThinkingOptionId = controller.thinkingOptionForAgent(mounted.composer, agent);
      const selectedPermissionModeId = controller.permissionModeForAgent(mounted.composer, agent);
      const message = error instanceof Error ? error.message : String(error);
      mounted.modelView = {
        status: "error",
        ...(mounted.modelView.catalog ? { catalog: mounted.modelView.catalog } : {}),
        ...(selected ? { selected } : {}),
        ...(selectedThinkingOptionId ? { selectedThinkingOptionId } : {}),
        thinkingSelectionSupported: false,
        error: message,
      };
      if (
        mounted.permissionModeView.status !== "unsupported" &&
        mounted.permissionModeView.status !== "idle"
      ) {
        mounted.permissionModeView = {
          status: "error",
          ...(mounted.permissionModeView.catalog
            ? { catalog: mounted.permissionModeView.catalog }
            : {}),
          ...(selectedPermissionModeId ? { selected: selectedPermissionModeId } : {}),
          error: message,
        };
      }
    } finally {
      if (catalogRequest && catalogRequests.get(mounted) === catalogRequest) {
        catalogRequests.delete(mounted);
      }
      finishModelRequest(mounted, generation);
    }
  };

  /**
   * Retry a failed first catalog whose Harness availability is not ready. Only
   * this Harness is rechecked, so an observation already in flight for the Host
   * cannot absorb the retry, and the Composer shows loading until it settles.
   */
  const recheckFailedHarnessCatalog = async (
    mounted: MountedComposer,
    hostId: string,
    agent: string,
  ): Promise<void> => {
    const client = composerClient(mounted);
    if (!client) return;
    const state = hostHarnessAvailabilityState(hostId);
    if (state.plugins && !state.plugins.some(({ id }) => id === agent)) return;
    const loadingView: MountedComposer["modelView"] = {
      status: "loading",
      thinkingSelectionSupported: false,
    };
    mounted.modelView = loadingView;
    renderMounted(mounted);
    const key = `${hostId}\u0000${agent}`;
    const recheck = (harnessAvailabilityRechecks.get(key) ?? 0) + 1;
    harnessAvailabilityRechecks.set(key, recheck);
    beginHarnessAvailabilityRefresh(hostId, agent);
    const lockedThreadId =
      controller.get(mounted.composer).phase === "locked"
        ? threadIdFromComposerModelTarget(mounted.modelTarget)
        : undefined;
    const sessionCatalogPromise = lockedThreadId
      ? inspectThreadModelCatalog(client, lockedThreadId, agent).catch(() => undefined)
      : Promise.resolve(undefined);
    let status: RendererAgentAvailability = "error";
    let nextError: CodexhostError | undefined;
    let webUiAvailable = false;
    try {
      const inspection = await client.inspectHarness({
        harnessId: harnessIdSchema.parse(agent),
        refresh: true,
        purpose: "availability",
        credentialAccess: "retry",
      });
      status = inspection.status === "ready" ? "ready" : inspection.status;
      webUiAvailable =
        hostId === "local" && inspection.status === "ready" && inspection.webUi?.open === true;
      if (inspection.status !== "ready") {
        const error = inspection.error;
        nextError = {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
          ...(error.stage ? { stage: error.stage } : {}),
          ...(error.durationMs !== undefined ? { durationMs: error.durationMs } : {}),
          ...(error.stderrTail ? { stderrTail: error.stderrTail } : {}),
        };
      }
    } catch (error) {
      nextError = {
        code: error instanceof RendererMethodUnavailableError ? "unavailable" : "internalError",
        message: error instanceof Error ? error.message : String(error),
        retryable: !(error instanceof RendererMethodUnavailableError),
        stage: "request",
      };
    }
    const refreshedSessionCatalog = await sessionCatalogPromise;
    const current =
      !disposed &&
      harnessAvailabilityRechecks.get(key) === recheck &&
      modelClientForHost(hostId) === client;
    if (current) {
      state.errors[agent] = nextError;
      state.availability = { ...state.availability, [agent]: status };
      state.webUi = { ...state.webUi, [agent]: webUiAvailable };
      publishConnectionStatus();
    }
    endHarnessAvailabilityRefresh(state, hostId, client, agent);
    // Something else (a Harness switch, a newer load) already replaced the loading view.
    if (mounted.modelView !== loadingView || !isMountedComposer(mounted.composer)) return;
    if (
      lockedThreadId &&
      refreshedSessionCatalog !== undefined &&
      threadIdFromComposerModelTarget(mounted.modelTarget) === lockedThreadId &&
      controller.get(mounted.composer).agent === agent
    ) {
      mounted.sessionCatalog = refreshedSessionCatalog;
    }
    // Not ready: the load settles the Composer back on a pressable error unless
    // this locked Thread returned a usable native session catalog.
    void loadExternalCatalog(mounted, undefined, current && status === "ready");
  };

  const refreshExternalModels = async (mounted: MountedComposer): Promise<void> => {
    const { agent } = controller.get(mounted.composer);
    const hostId = mounted.hostId;
    const client = composerClient(mounted);
    const requestControl = modelControl;
    if (agent === "codex" || !hostId || !client) return;
    const matchesTarget = (candidate: MountedComposer): boolean =>
      isMountedComposer(candidate.composer) &&
      mountedByComposer.get(candidate.composer) === candidate &&
      candidate.hostId === hostId &&
      activeModelHostId(candidate.composer) === hostId &&
      modelControl === requestControl &&
      composerClient(candidate) === client &&
      controller.get(candidate.composer).agent === agent &&
      !controller.isSwitching(candidate.composer);
    if (
      matchesTarget(mounted) &&
      mounted.modelView.status === "error" &&
      mounted.modelView.catalog === undefined
    ) {
      // The first load failed, so there is no catalog to refresh. Load it again;
      // a Harness whose availability that failure marked unready is rechecked first.
      // Refresh so an Adapter that cached the failed inspection inspects again.
      const availability = hostHarnessAvailabilityState(hostId).availability[agent];
      if (availability === "ready" || availability === "checking") {
        const lockedThreadId =
          controller.get(mounted.composer).phase === "locked"
            ? threadIdFromComposerModelTarget(mounted.modelTarget)
            : undefined;
        if (lockedThreadId) {
          const loadingView: MountedComposer["modelView"] = {
            status: "loading",
            thinkingSelectionSupported: false,
          };
          mounted.modelView = loadingView;
          renderMounted(mounted);
          const sessionCatalog = await inspectThreadModelCatalog(
            client,
            lockedThreadId,
            agent,
          ).catch(() => undefined);
          if (mounted.modelView !== loadingView || !matchesTarget(mounted)) return;
          if (
            sessionCatalog !== undefined &&
            threadIdFromComposerModelTarget(mounted.modelTarget) === lockedThreadId
          ) {
            mounted.sessionCatalog = sessionCatalog;
          }
        }
        void loadExternalCatalog(mounted, undefined, true);
      } else {
        void recheckFailedHarnessCatalog(mounted, hostId, agent);
      }
      return;
    }
    const canRefresh = (candidate: MountedComposer): boolean =>
      matchesTarget(candidate) &&
      candidate.modelView.catalog !== undefined &&
      (candidate.modelView.status === "ready" || candidate.modelView.status === "error");
    const active = catalogRequests.get(mounted);
    if (
      !canRefresh(mounted) ||
      (active?.refreshing && isCurrentModelRequest(mounted, active.generation))
    )
      return;

    const targets = new Map<MountedComposer, MountedCatalogRequest>();
    for (const candidate of mountedByComposer.values()) {
      if (!canRefresh(candidate)) continue;
      const request: MountedCatalogRequest = {
        client,
        hostId,
        agent,
        // Observe invalidation without invalidating an outstanding selection.
        generation: controller.modelRequestGeneration(candidate.composer),
        refreshing: true,
      };
      targets.set(candidate, request);
      catalogRequests.set(candidate, request);
      renderMounted(candidate);
    }
    const harnessInspection = client.inspectHarness({
      harnessId: harnessIdSchema.parse(agent),
      refresh: true,
      credentialAccess: "retry",
    });
    await Promise.all(
      [...targets].map(async ([candidate, request]) => {
        const isCurrent = () =>
          catalogRequests.get(candidate) === request &&
          matchesTarget(candidate) &&
          isCurrentModelRequest(candidate, request.generation);
        try {
          let inspection: HarnessInspection | undefined;
          let inspectionError: string | undefined;
          try {
            inspection = await harnessInspection;
          } catch (error) {
            inspectionError = error instanceof Error ? error.message : String(error);
          }
          if (!isCurrent()) return;
          const readyInspection = inspection?.status === "ready" ? inspection : undefined;
          const locked = controller.get(candidate.composer).phase === "locked";
          const threadId = locked
            ? threadIdFromComposerModelTarget(candidate.modelTarget)
            : undefined;
          let modelCatalog = readyInspection?.catalog;
          let sessionCatalogEmpty = false;
          if (threadId) {
            const previousSessionCatalog = candidate.sessionCatalog;
            const sessionCatalog = await inspectThreadModelCatalog(client, threadId, agent).catch(
              () => undefined,
            );
            if (!isCurrent() || threadIdFromComposerModelTarget(candidate.modelTarget) !== threadId)
              return;
            if (sessionCatalog !== undefined) {
              candidate.sessionCatalog = sessionCatalog;
            }
            const sessionCatalogUpdatedWithExtraModels =
              readyInspection !== undefined &&
              hasUsableModelCatalog(sessionCatalog) &&
              previousSessionCatalog !== undefined &&
              JSON.stringify(previousSessionCatalog) !== JSON.stringify(sessionCatalog) &&
              sessionCatalog.models.some(
                (model) => !catalogModelForRef(readyInspection.catalog, model.ref),
              );
            const merged = sessionCatalogUpdatedWithExtraModels
              ? sessionCatalog
              : mergeInspectedAndSessionCatalog(
                  readyInspection?.catalog,
                  sessionCatalog,
                  candidate.modelView.selected,
                );
            if (merged) {
              modelCatalog = merged;
            } else if (!readyInspection && sessionCatalog !== undefined) {
              sessionCatalogEmpty = true;
            }
          }
          if (!modelCatalog) {
            if (sessionCatalogEmpty) {
              const hostState = hostHarnessAvailabilityState(hostId);
              const availability =
                hostState.availability[agent] ?? (hostState.plugins ? "unavailable" : "checking");
              const message =
                (inspection && inspection.status !== "ready"
                  ? inspection.error.message
                  : inspectionError) ??
                hostState.errors[agent]?.message ??
                `${agent} runtime is ${availability}`;
              const { selected, selectedThinkingOptionId } = candidate.modelView;
              candidate.modelView = {
                status: "error",
                ...(selected ? { selected } : {}),
                ...(selectedThinkingOptionId ? { selectedThinkingOptionId } : {}),
                thinkingSelectionSupported: false,
                error: message,
              };
            }
            return;
          }
          const thinkingSelectionSupported = readyInspection
            ? readyInspection.capabilities.configuration.selectThinkingOption
            : sessionSupportsThinkingSelection(modelCatalog, candidate.threadConfiguration);
          // A catalog refresh does not write the Composer's confirmed selection.
          const { selected, selectedThinkingOptionId, resolvedModelLabel } = candidate.modelView;
          const missingModel = locked && selected && !catalogModelForRef(modelCatalog, selected);
          const catalog =
            selected && candidate.threadConfiguration
              ? catalogWithConfigurationState(modelCatalog, selected, candidate.threadConfiguration)
              : modelCatalog;
          candidate.modelView = {
            ...(missingModel
              ? {
                  status: "error",
                  error: "Existing Thread Model is absent from the current Catalog",
                }
              : { status: "ready" }),
            catalog,
            ...(selected ? { selected } : {}),
            ...(selectedThinkingOptionId ? { selectedThinkingOptionId } : {}),
            ...(resolvedModelLabel ? { resolvedModelLabel } : {}),
            thinkingSelectionSupported,
          };
        } catch {
          // Keep the usable catalog when the Host could not refresh it.
        } finally {
          if (catalogRequests.get(candidate) === request) {
            catalogRequests.delete(candidate);
            finishModelRequest(candidate, request.generation);
          }
        }
      }),
    );
  };

  const selectExternalModel = async (mounted: MountedComposer, modelId: string): Promise<void> => {
    if (isHarnessDirectoryUnsupported(mounted.hostId)) return;
    controller.clearPendingSubmission(mounted.composer);
    const current = controller.get(mounted.composer);
    if (current.agent === "codex") return;
    const agent = current.agent;
    const catalog = mounted.modelView.catalog;
    const selected = harnessModelRefFromKey(modelId);
    if (!catalog || !catalogModelForRef(catalog, selected) || !modelControl) return;
    const previousModel = controller.modelForAgent(mounted.composer, agent);
    const previousThinking = controller.thinkingOptionForAgent(mounted.composer, agent);
    const previousPermissionModeId = controller.permissionModeForAgent(mounted.composer, agent);
    const supportsThinkingSelection = mounted.modelView.thinkingSelectionSupported === true;
    const generation = controller.beginModelRequest(mounted.composer);
    const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
    const hostId = mounted.hostId;
    const requestControl = modelControl;
    const client = composerClient(mounted);
    const isCurrent = () =>
      isCurrentModelRequest(mounted, generation) &&
      controller.get(mounted.composer).agent === agent &&
      (current.phase === "draft" ||
        (threadIdFromComposerModelTarget(mounted.modelTarget) === threadId &&
          mounted.hostId === hostId &&
          activeModelHostId(mounted.composer) === hostId &&
          modelControl === requestControl &&
          composerClient(mounted) === client));
    let confirmedCatalog = catalog;
    mounted.modelView = {
      status: "selecting",
      catalog,
      selected: previousModel ?? selected,
      ...(previousThinking ? { selectedThinkingOptionId: previousThinking } : {}),
      thinkingSelectionSupported: supportsThinkingSelection,
    };
    renderMounted(mounted);
    try {
      let effectiveModel: HarnessModelRef;
      let effectiveThinkingOptionId: HarnessThinkingOptionId | undefined;
      let effectiveCatalog: HarnessModelCatalog;
      let resolvedModelLabel: string | undefined;
      if (current.phase === "draft") {
        effectiveModel = selected;
        effectiveThinkingOptionId = supportsThinkingSelection
          ? draftThinkingOptionForModel(catalog, selected, previousThinking)
          : undefined;
        effectiveCatalog = catalog;
        if (
          !applyExternalConfiguration(
            mounted,
            agent,
            effectiveModel,
            effectiveThinkingOptionId,
            previousPermissionModeId,
          )
        ) {
          throw new Error("External Model configuration could not be applied to the Composer");
        }
        try {
          await clearDraftPrewarm(mounted.composer);
        } catch (error) {
          if (previousModel && isCurrentModelRequest(mounted, generation)) {
            applyExternalConfiguration(
              mounted,
              agent,
              previousModel,
              previousThinking,
              previousPermissionModeId,
            );
          }
          throw error;
        }
        if (!isCurrentModelRequest(mounted, generation)) return;
      } else {
        if (!threadId) {
          throw new Error("External Thread identity is unavailable for Model selection");
        }
        if (!client) throw new Error("Thread Host is unavailable");
        const state = await client.selectThreadModel({ threadId, model: selected });
        if (!isCurrent()) return;
        if (!state.effectiveModel) {
          throw new Error("External Harness did not confirm an effective Model");
        }
        effectiveModel = state.effectiveModel;
        const previousSessionCatalog = mounted.sessionCatalog;
        const sessionCatalog = await inspectThreadModelCatalog(client, threadId, agent);
        if (!isCurrent()) return;
        mounted.sessionCatalog = sessionCatalog;
        confirmedCatalog =
          mergeInspectedAndSessionCatalog(
            sessionCatalog,
            catalog,
            effectiveModel,
            (entry) => !catalogModelForRef(previousSessionCatalog, entry.ref),
          ) ?? catalog;
        if (!catalogModelForRef(confirmedCatalog, effectiveModel)) {
          throw new Error("External Harness activated a Model outside the current catalog");
        }
        effectiveThinkingOptionId = supportsThinkingSelection
          ? selectableThinkingOptionId(state)
          : undefined;
        effectiveCatalog = supportsThinkingSelection
          ? catalogWithConfigurationState(confirmedCatalog, effectiveModel, state)
          : confirmedCatalog;
        resolvedModelLabel = state.resolvedModelLabel;
        const effectivePermissionModeId =
          state.effectivePermissionModeId ?? previousPermissionModeId;
        if (
          !applyExternalConfiguration(
            mounted,
            agent,
            effectiveModel,
            effectiveThinkingOptionId,
            effectivePermissionModeId,
          )
        ) {
          throw new Error("Confirmed external Model could not be applied to the Composer");
        }
        mounted.threadConfiguration = state;
      }
      if (!isCurrentModelRequest(mounted, generation)) return;
      controller.setExternalModel(mounted.composer, agent, effectiveModel);
      const roleBinding = draftRoleBinding(mounted.modelTarget);
      if (roleBinding) roleBinding.configurationPending = false;
      controller.setExternalThinkingOption(
        mounted.composer,
        agent,
        retainedThinkingOptionIdForModel(
          effectiveCatalog,
          effectiveModel,
          effectiveThinkingOptionId,
          previousThinking,
        ),
      );
      const effectivePermissionModeId =
        mounted.threadConfiguration?.effectivePermissionModeId ?? previousPermissionModeId;
      if (effectivePermissionModeId) {
        controller.setExternalPermissionMode(mounted.composer, agent, effectivePermissionModeId);
      }
      if (shouldPersistNewThreadConfigurationSelection(current.phase, Boolean(roleBinding))) {
        writeNewThreadExternalConfigurationPreference(
          agent,
          effectiveModel,
          effectiveThinkingOptionId,
          effectivePermissionModeId,
          rendererNewThreadPreferenceStorage(mounted.hostId),
        );
      }
      mounted.modelView = {
        status: "ready",
        catalog: effectiveCatalog,
        selected: effectiveModel,
        ...(effectiveThinkingOptionId
          ? { selectedThinkingOptionId: effectiveThinkingOptionId }
          : {}),
        ...(resolvedModelLabel ? { resolvedModelLabel } : {}),
        thinkingSelectionSupported: supportsThinkingSelection,
      };
    } catch (error) {
      if (!isCurrent()) return;
      if (previousModel) {
        applyExternalConfiguration(
          mounted,
          agent,
          previousModel,
          previousThinking,
          previousPermissionModeId,
        );
      }
      mounted.modelView = {
        status: "error",
        catalog: confirmedCatalog,
        ...(previousModel ? { selected: previousModel } : {}),
        ...(previousThinking ? { selectedThinkingOptionId: previousThinking } : {}),
        thinkingSelectionSupported: supportsThinkingSelection,
        error: error instanceof Error ? error.message : String(error),
        selectionRejected: "model",
        selectionErrorId: ++nextModelSelectionErrorId,
      };
    } finally {
      finishModelRequest(mounted, generation);
    }
  };

  const selectPermissionMode = async (
    mounted: MountedComposer,
    permissionModeId: string,
  ): Promise<void> => {
    if (isHarnessDirectoryUnsupported(mounted.hostId)) return;
    controller.clearPendingSubmission(mounted.composer);
    const current = controller.get(mounted.composer);
    if (current.agent === "codex") return;
    const agent = current.agent;
    const catalog = mounted.permissionModeView.catalog;
    const selectedPermissionModeId = catalog?.modes.find(({ id }) => id === permissionModeId)?.id;
    const model = controller.modelForAgent(mounted.composer, agent);
    if (
      !catalog ||
      !selectedPermissionModeId ||
      !model ||
      !modelControl ||
      mounted.permissionModeView.selectionLocked
    ) {
      return;
    }
    const previousPermissionModeId = controller.permissionModeForAgent(mounted.composer, agent);
    const thinkingOptionId = controller.thinkingOptionForAgent(mounted.composer, agent);
    const generation = controller.beginModelRequest(mounted.composer);
    mounted.permissionModeView = {
      status: "selecting",
      catalog,
      selected: previousPermissionModeId ?? selectedPermissionModeId,
    };
    renderMounted(mounted);
    try {
      let effectivePermissionModeId = selectedPermissionModeId;
      if (current.phase === "draft") {
        if (
          !applyExternalConfiguration(
            mounted,
            agent,
            model,
            thinkingOptionId,
            selectedPermissionModeId,
          )
        ) {
          throw new Error("Permission Mode could not be applied to the Composer");
        }
        try {
          await clearDraftPrewarm(mounted.composer);
        } catch (error) {
          if (isCurrentModelRequest(mounted, generation)) {
            applyExternalConfiguration(
              mounted,
              agent,
              model,
              thinkingOptionId,
              previousPermissionModeId,
            );
          }
          throw error;
        }
        if (!isCurrentModelRequest(mounted, generation)) return;
      } else {
        const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
        if (!threadId) {
          throw new Error("External Thread identity is unavailable for Permission Mode selection");
        }
        const client = composerClient(mounted);
        if (!client) throw new Error("Thread Host is unavailable");
        const state = await client.selectThreadPermissionMode({
          threadId,
          permissionModeId: selectedPermissionModeId,
        });
        if (composerClient(mounted) !== client) return;
        if (
          !isCurrentModelRequest(mounted, generation) ||
          controller.get(mounted.composer).agent !== agent
        ) {
          return;
        }
        if (
          !state.effectivePermissionModeId ||
          !catalog.modes.some(({ id }) => id === state.effectivePermissionModeId)
        ) {
          throw new Error("External Harness did not report a selectable Permission Mode");
        }
        effectivePermissionModeId = state.effectivePermissionModeId;
        if (
          !applyExternalConfiguration(
            mounted,
            agent,
            model,
            thinkingOptionId,
            effectivePermissionModeId,
          )
        ) {
          throw new Error("Confirmed Permission Mode could not be applied to the Composer");
        }
        mounted.threadConfiguration = state;
      }
      if (!isCurrentModelRequest(mounted, generation)) return;
      controller.setExternalPermissionMode(mounted.composer, agent, effectivePermissionModeId);
      if (
        shouldPersistNewThreadConfigurationSelection(
          current.phase,
          Boolean(draftRoleBinding(mounted.modelTarget)),
        )
      ) {
        writeNewThreadExternalConfigurationPreference(
          agent,
          model,
          thinkingOptionId,
          effectivePermissionModeId,
          rendererNewThreadPreferenceStorage(mounted.hostId),
        );
      }
      mounted.permissionModeView = {
        status: "ready",
        catalog,
        selected: effectivePermissionModeId,
      };
    } catch (error) {
      if (!isCurrentModelRequest(mounted, generation)) return;
      if (previousPermissionModeId) {
        applyExternalConfiguration(
          mounted,
          agent,
          model,
          thinkingOptionId,
          previousPermissionModeId,
        );
      }
      mounted.permissionModeView = {
        status: "error",
        catalog,
        ...(previousPermissionModeId ? { selected: previousPermissionModeId } : {}),
        error: error instanceof Error ? error.message : String(error),
        selectionRejected: true,
      };
    } finally {
      finishModelRequest(mounted, generation);
    }
  };

  const selectExternalThinking = async (
    mounted: MountedComposer,
    thinkingOptionId: string,
  ): Promise<void> => {
    if (isHarnessDirectoryUnsupported(mounted.hostId)) return;
    controller.clearPendingSubmission(mounted.composer);
    const current = controller.get(mounted.composer);
    if (current.agent === "codex") return;
    const agent = current.agent;
    const catalog = mounted.modelView.catalog;
    const model = controller.modelForAgent(mounted.composer, agent);
    const permissionModeId = controller.permissionModeForAgent(mounted.composer, agent);
    const selectedThinkingOptionId = catalog?.thinkingOptions.find(
      ({ id }) => id === thinkingOptionId,
    )?.id;
    const catalogModel = catalogModelForRef(catalog, model);
    if (
      !mounted.modelView.thinkingSelectionSupported ||
      !catalog ||
      !model ||
      !selectedThinkingOptionId ||
      !catalogModel?.supportedThinkingOptionIds?.includes(selectedThinkingOptionId)
    ) {
      return;
    }
    const previousThinking = controller.thinkingOptionForAgent(mounted.composer, agent);
    const generation = controller.beginModelRequest(mounted.composer);
    mounted.modelView = {
      status: "selecting",
      catalog,
      selected: model,
      ...(previousThinking ? { selectedThinkingOptionId: previousThinking } : {}),
      thinkingSelectionSupported: true,
    };
    renderMounted(mounted);
    try {
      let effectiveThinkingOptionId = selectedThinkingOptionId;
      let effectiveCatalog = catalog;
      if (current.phase === "draft") {
        if (
          !applyExternalConfiguration(
            mounted,
            agent,
            model,
            selectedThinkingOptionId,
            permissionModeId,
          )
        ) {
          throw new Error("External Thinking could not be applied to the Composer");
        }
        try {
          await clearDraftPrewarm(mounted.composer);
        } catch (error) {
          if (isCurrentModelRequest(mounted, generation)) {
            applyExternalConfiguration(mounted, agent, model, previousThinking, permissionModeId);
          }
          throw error;
        }
        if (!isCurrentModelRequest(mounted, generation)) return;
      } else {
        const threadId = threadIdFromComposerModelTarget(mounted.modelTarget);
        if (!threadId || !modelControl) {
          throw new Error("External Thread identity is unavailable for Thinking selection");
        }
        const client = composerClient(mounted);
        if (!client) throw new Error("Thread Host is unavailable");
        const state = await client.selectThreadThinking({
          threadId,
          thinkingOptionId: selectedThinkingOptionId,
        });
        if (composerClient(mounted) !== client) return;
        if (
          !isCurrentModelRequest(mounted, generation) ||
          controller.get(mounted.composer).agent !== agent
        ) {
          return;
        }
        if (state.effectiveModel && !sameHarnessModelRef(state.effectiveModel, model)) {
          throw new Error("External Harness changed Model during Thinking selection");
        }
        if (!state.effectiveThinkingOptionId) {
          throw new Error("External Harness did not confirm effective Thinking");
        }
        effectiveThinkingOptionId = state.effectiveThinkingOptionId;
        effectiveCatalog = catalogWithConfigurationState(catalog, model, state);
        if (
          !applyExternalConfiguration(
            mounted,
            agent,
            model,
            effectiveThinkingOptionId,
            state.effectivePermissionModeId ?? permissionModeId,
          )
        ) {
          throw new Error("Confirmed external Thinking could not be applied to the Composer");
        }
        mounted.threadConfiguration = state;
      }
      if (!isCurrentModelRequest(mounted, generation)) return;
      controller.setExternalThinkingOption(mounted.composer, agent, effectiveThinkingOptionId);
      const effectivePermissionModeId =
        mounted.threadConfiguration?.effectivePermissionModeId ?? permissionModeId;
      if (effectivePermissionModeId) {
        controller.setExternalPermissionMode(mounted.composer, agent, effectivePermissionModeId);
      }
      if (
        shouldPersistNewThreadConfigurationSelection(
          current.phase,
          Boolean(draftRoleBinding(mounted.modelTarget)),
        )
      ) {
        writeNewThreadExternalConfigurationPreference(
          agent,
          model,
          effectiveThinkingOptionId,
          effectivePermissionModeId,
          rendererNewThreadPreferenceStorage(mounted.hostId),
        );
      }
      mounted.modelView = {
        status: "ready",
        catalog: effectiveCatalog,
        selected: model,
        selectedThinkingOptionId: effectiveThinkingOptionId,
        thinkingSelectionSupported: true,
      };
    } catch (error) {
      if (!isCurrentModelRequest(mounted, generation)) return;
      applyExternalConfiguration(mounted, agent, model, previousThinking, permissionModeId);
      mounted.modelView = {
        status: "error",
        catalog,
        selected: model,
        ...(previousThinking ? { selectedThinkingOptionId: previousThinking } : {}),
        thinkingSelectionSupported: true,
        error: error instanceof Error ? error.message : String(error),
        selectionRejected: "thinking",
        selectionErrorId: ++nextModelSelectionErrorId,
      };
    } finally {
      finishModelRequest(mounted, generation);
    }
  };

  const switchComposerAgent = async (
    mounted: MountedComposer,
    agent: RendererAgent,
    credentialAccess?: "allow",
    onRoleReady?: (restoredDefaults?: Record<string, unknown>) => void,
  ): Promise<boolean> => {
    pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
    const availability = credentialAccess
      ? pickerAvailability(mounted)
      : composerAvailability(mounted);
    if (agent !== "codex" && !isPickerAgentSelectable(availability[agent])) {
      return false;
    }
    const state = controller.get(mounted.composer);
    if (state.phase !== "draft" || controller.isSwitching(mounted.composer)) return false;
    controller.clearPendingSubmission(mounted.composer);
    const composerId = state.composerId;
    for (const candidate of mountedByComposer.values()) {
      if (controller.get(candidate.composer).composerId !== composerId) continue;
      candidate.usageRequestGeneration += 1;
      candidate.usage = null;
      candidate.accountCredits = null;
      candidate.accountBalance = null;
      candidate.accountCreditsSupported = false;
      usageRefreshAttempts.delete(candidate.composer);
      const timer = usageRefreshTimers.get(candidate.composer);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        usageRefreshTimers.delete(candidate.composer);
      }
    }
    controller.invalidateModelRequests(mounted.composer);
    let restoredDefaults: Record<string, unknown> | undefined;
    const switching = controller.switchAgent(mounted.composer, agent, {
      reconfigure: Boolean(onRoleReady),
      applyAgent: (nextAgent) => {
        const applied = applyDraftAgentCarrier(
          mounted.composer,
          nextAgent,
          onRoleReady && nextAgent === "codex"
            ? {
                onNativeDefaultsRestored: (defaults) => {
                  restoredDefaults = defaults;
                },
              }
            : undefined,
        );
        if (!applied && credentialAccess && nextAgent === agent) {
          mounted.control.picker.showSwitchFailure();
        }
        return applied;
      },
      clearPrewarm: async () => {
        await clearDraftPrewarm(mounted.composer);
        onRoleReady?.(restoredDefaults);
      },
    });
    renderMounted(mounted);
    try {
      const switched = await switching;
      if (switched && controller.get(mounted.composer).agent !== "codex") {
        void loadExternalCatalog(mounted, credentialAccess);
      } else if (controller.get(mounted.composer).agent === "codex") {
        mounted.modelView = { status: "idle" };
        mounted.permissionModeView = { status: "idle" };
        void refreshCommands(mounted);
      }
      sidebarAgentIcons.refresh();
      return switched;
    } catch (error) {
      console.warn("Could not finish Desktop draft Agent switch", { agent, error });
      if (!onRoleReady) {
        adapterStatus = {
          ...adapterStatus,
          state: "unsupported",
          reason: "draft-prewarm-clear-failed",
          hook: null,
        };
      }
      return false;
    } finally {
      for (const candidate of mountedByComposer.values()) {
        if (controller.get(candidate.composer).composerId !== composerId) continue;
        renderMounted(candidate);
        void refreshDraftUsage(candidate);
      }
    }
  };

  async function openRoleDraft(role: AgentRole, signal: AbortSignal): Promise<void> {
    const currentDraft = (host: "local" | "other" = "local") => {
      for (const mounted of mountedByComposer.values()) {
        const { composer } = mounted;
        const hostId = activeModelHostId(composer);
        if (
          !isMountedComposer(composer) ||
          composer.closest('[data-app-shell-active-page="false"], [hidden]') ||
          !hostId ||
          (hostId === "local") !== (host === "local") ||
          codexPagePath(composer) !== "/"
        )
          continue;
        const target = findComposerModelTarget(composer);
        const draftId = draftIdFromComposerModelTarget(target);
        if (draftId && draftId === draftIdFromComposerModelTarget(mounted.modelTarget))
          return { mounted, draftId };
      }
      return null;
    };
    let draft = currentDraft();
    if (!draft) {
      if (currentDraft("other")) throw new Error("Desktop roles require a local Codex draft");
      await openCodexDraft(signal, window);
      const deadline = Date.now() + 5_000;
      while (!(draft = currentDraft()) && Date.now() < deadline) {
        signal.throwIfAborted();
        await new Promise<void>((resolve) => window.setTimeout(resolve, 25));
      }
    }
    signal.throwIfAborted();
    if (!draft) throw new Error("Codex did not open a local draft");
    const { mounted, draftId } = draft;
    const { composer } = mounted;
    const assertDraftActive = () => {
      signal.throwIfAborted();
      if (currentDraft()?.mounted !== mounted)
        throw new DOMException("The active Codex draft changed", "AbortError");
    };
    if (
      role.harnessId !== "codex" &&
      !isPickerAgentSelectable(pickerAvailability(mounted)[role.harnessId])
    ) {
      await refreshHarnessAvailabilityForHost("local");
      assertDraftActive();
    }
    if (controller.get(composer).phase !== "draft") throw new Error("Codex draft is already bound");
    pendingDefaultPreferences.set(controller.get(composer).composerId, false);
    const previousRole = draftRoles.get(draftId);
    const roleBinding: NonNullable<ReturnType<typeof draftRoleBinding>> = {
      role,
      configurationPending: role.harnessId !== "codex",
    };
    draftRoles.set(draftId, roleBinding);
    try {
      const ready = (restoredDefaults?: Record<string, unknown>) => {
        assertDraftActive();
        roleBinding.nativeSettings = applyDraftRole(composer, draftId, role, {
          previous: previousRole?.nativeSettings,
          restoredDefaults,
        });
      };
      if (!(await switchComposerAgent(mounted, role.harnessId, "allow", ready))) {
        assertDraftActive();
        throw new Error(`Could not select ${role.harnessId} for the role draft`);
      }
    } catch (error) {
      if (draftRoles.get(draftId) === roleBinding) {
        if (previousRole) draftRoles.set(draftId, previousRole);
        else draftRoles.delete(draftId);
        try {
          applyDraftRole(composer, draftId, previousRole?.role ?? null);
        } catch (rollbackError) {
          console.warn("Could not restore prior Desktop draft role binding", {
            draftId,
            rollbackError,
          });
        }
        roleBinding.nativeSettings?.restore();
        const agent = controller.get(composer).agent;
        applyDraftAgentCarrier(composer, agent);
        if (agent !== "codex" && mounted.modelView.status === "loading") {
          void loadExternalCatalog(mounted, "allow");
        } else {
          renderMounted(mounted);
        }
      }
      throw error;
    }
    renderMounted(mounted);
    if (!signal.aborted && currentDraft()?.mounted === mounted)
      composer.querySelector<HTMLElement>(EDITOR_SELECTOR)?.focus();
  }

  // A delayed initial snapshot may initialize only a pristine draft. User input,
  // explicit configuration and submission permanently take ownership of this draft.
  function restorePendingDraftPreference(mounted: MountedComposer): void {
    if (!pendingDefaultPreferences.get(controller.get(mounted.composer).composerId)) return;
    const state = controller.get(mounted.composer);
    const editor = mounted.composer.querySelector<HTMLElement>(EDITOR_SELECTOR);
    if (
      mounted.modelTarget?.[0] !== "default" ||
      state.phase !== "draft" ||
      controller.isSubmissionPending(mounted.composer) ||
      editor?.textContent?.trim()
    ) {
      pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
      return;
    }
    const hostId = activeModelHostId(mounted.composer);
    if (!hostId || !rendererHarnessPreferences(hostId)) return;
    const agent = readNewThreadAgentPreference(
      new Set(enabledAgents),
      rendererNewThreadPreferenceStorage(hostId),
    );
    if (agent && agent !== "codex" && composerAvailability(mounted)[agent] !== "ready") return;
    pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
    if (!agent) return;
    if (state.agent !== agent) void switchComposerAgent(mounted, agent);
    else if (agent !== "codex") {
      controller.clearConfiguration(mounted.composer);
      void loadExternalCatalog(mounted);
    }
  }

  const loadCodexAccountsForHost = (hostId: string | null): Promise<void> => {
    const accounts = codexAccountsForHost(hostId);
    if (!accounts) return Promise.resolve();
    const pending = codexAccountLoads.get(accounts);
    if (pending) return pending;
    const request = accounts
      .refresh()
      .then(() => {
        if (disposed || codexAccountsForHost(hostId) !== accounts) return;
        for (const mounted of mountedByComposer.values()) {
          if (mounted.hostId !== hostId) continue;
          renderMounted(mounted);
          if (controller.get(mounted.composer).agent === "codex") void refreshDraftUsage(mounted);
        }
      })
      .finally(() => {
        if (codexAccountLoads.get(accounts) === request) codexAccountLoads.delete(accounts);
      });
    codexAccountLoads.set(accounts, request);
    return request;
  };

  const loadCodexAccounts = async (): Promise<void> => {
    const hostIds = new Set([...mountedByComposer.values()].map((mounted) => mounted.hostId));
    await Promise.all([...hostIds].map(loadCodexAccountsForHost));
  };

  const openInstallPage = (hostId: string | null, agent: ExternalRendererAgent): void => {
    const plugin = hostId
      ? hostHarnessAvailabilityState(hostId).plugins?.find(({ id }) => id === agent)
      : undefined;
    const url =
      plugin?.links?.installation ?? plugin?.links?.documentation ?? plugin?.links?.website;
    if (url) window.open(url, "_blank", "noopener,noreferrer");
  };

  function resetHarnessAvailabilityRetry(hostId: string): void {
    const state = hostHarnessAvailabilityState(hostId);
    if (state.retryTimer !== null) {
      window.clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    state.retryAttempt = 0;
  }

  function scheduleHarnessAvailabilityRetry(hostId: string): void {
    const state = hostHarnessAvailabilityState(hostId);
    if (
      disposed ||
      state.retryTimer !== null ||
      state.retryAttempt >= availabilityRetryDelays.length
    ) {
      return;
    }
    const delay = availabilityRetryDelays[state.retryAttempt];
    state.retryAttempt += 1;
    state.retryTimer = window.setTimeout(() => {
      state.retryTimer = null;
      void refreshHarnessAvailabilityForHost(hostId, true, true);
    }, delay);
  }

  function modelClientForHostFrom(
    control: RendererModelClient | null,
    hostId: string | null,
  ): RendererModelClient | null {
    if (!control || !hostId || hostId === "durable") return null;
    if (control.clientForHost) return control.clientForHost(hostId);
    // Only legacy controls without Host identity are local. An explicit null
    // means unresolved ownership, never permission to send a local request.
    if (!control.currentHostId) return hostId === "local" ? control : null;
    return control.currentHostId() === hostId ? control : null;
  }

  function modelClientForHost(hostId: string): RendererModelClient | null {
    return modelClientForHostFrom(modelControl, hostId);
  }

  function currentHarnessDirectoryError(hostId: string | null | undefined): Error | undefined {
    if (!hostId) return undefined;
    const state = hostHarnessAvailabilityState(hostId);
    return state.directoryError && state.directoryClient === modelClientForHost(hostId)
      ? state.directoryError
      : undefined;
  }

  function isHarnessDirectoryUnsupported(hostId: string | null | undefined): boolean {
    return currentHarnessDirectoryError(hostId) instanceof RendererMethodUnavailableError;
  }

  /**
   * Inspect one Harness's availability and publish the answer while it is still current.
   * Refresh observations are tracked so a cached reread can neither overtake nor replace them.
   */
  async function observeHarnessAvailability(
    state: HostHarnessAvailabilityState,
    hostId: string,
    client: RendererModelClient,
    agent: string,
    observation: HarnessAvailabilityObservation,
  ): Promise<void> {
    if (!observation.refresh) {
      return inspectAndPublishHarnessAvailability(state, hostId, client, agent, observation);
    }
    beginHarnessAvailabilityRefresh(hostId, agent);
    try {
      await inspectAndPublishHarnessAvailability(state, hostId, client, agent, observation);
    } finally {
      endHarnessAvailabilityRefresh(state, hostId, client, agent);
    }
  }

  function beginHarnessAvailabilityRefresh(hostId: string, agent: string): void {
    const key = `${hostId}\u0000${agent}`;
    const refreshes = harnessAvailabilityRefreshes.get(key) ?? {
      inFlight: 0,
      started: 0,
      rereadPending: false,
    };
    refreshes.inFlight += 1;
    refreshes.started += 1;
    harnessAvailabilityRefreshes.set(key, refreshes);
  }

  /** A change reported while the refresh ran may postdate it, so reread once it has published. */
  function endHarnessAvailabilityRefresh(
    state: HostHarnessAvailabilityState,
    hostId: string,
    client: RendererModelClient,
    agent: string,
  ): void {
    const refreshes = harnessAvailabilityRefreshes.get(`${hostId}\u0000${agent}`);
    if (!refreshes) return;
    refreshes.inFlight -= 1;
    if (refreshes.inFlight > 0 || !refreshes.rereadPending) return;
    refreshes.rereadPending = false;
    rereadChangedHarnessAvailability(state, hostId, client, agent);
  }

  async function inspectAndPublishHarnessAvailability(
    state: HostHarnessAvailabilityState,
    hostId: string,
    client: RendererModelClient,
    agent: string,
    observation: HarnessAvailabilityObservation,
  ): Promise<void> {
    const { refresh, forcedRefresh, credentialAccess } = observation;
    const before = state.availability[agent];
    const recheckKey = `${hostId}\u0000${agent}`;
    const recheck = harnessAvailabilityRechecks.get(recheckKey);
    let status: RendererAgentAvailability = "error";
    let nextError: CodexhostError | undefined;
    let webUiAvailable = false;
    try {
      // Bulk discovery must not occupy the native interactive slots needed
      // to identify the visible Thread and load its selected configuration.
      // Availability only: the selected Harness loads its catalog through full inspection.
      const inspection = await client.inspectHarness(
        {
          harnessId: harnessIdSchema.parse(agent),
          refresh,
          purpose: "availability",
          ...(credentialAccess ? { credentialAccess } : {}),
        },
        { priority: "background" },
      );
      status = inspection.status === "ready" ? "ready" : inspection.status;
      webUiAvailable =
        hostId === "local" && inspection.status === "ready" && inspection.webUi?.open === true;
      if (inspection.status !== "ready") {
        const error = inspection.error;
        nextError = {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
          ...(error.stage ? { stage: error.stage } : {}),
          ...(error.durationMs !== undefined ? { durationMs: error.durationMs } : {}),
          ...(error.stderrTail ? { stderrTail: error.stderrTail } : {}),
        };
      }
    } catch (error) {
      status = "error";
      nextError = {
        code: error instanceof RendererMethodUnavailableError ? "unavailable" : "internalError",
        message: error instanceof Error ? error.message : String(error),
        retryable: !(error instanceof RendererMethodUnavailableError),
        stage: "request",
      };
    }
    if (!observation.isCurrent() || disposed || modelClientForHost(hostId) !== client) return;
    // A targeted recheck started after this observation owns the newer answer.
    if (harnessAvailabilityRechecks.get(recheckKey) !== recheck) return;
    const previousStatus = state.availability[agent];
    // A passive observation can finish after an interactive inspection authorized this Harness.
    if (
      before !== "ready" &&
      previousStatus === "ready" &&
      nextError?.code === "credentialAccessRequired"
    )
      return;
    state.errors[agent] = nextError;
    state.availability = { ...state.availability, [agent]: status };
    state.webUi = { ...state.webUi, [agent]: webUiAvailable };
    for (const mounted of mountedByComposer.values()) {
      if (mounted.hostId !== hostId) continue;
      const composerState = controller.get(mounted.composer);
      const pendingCatalog = catalogRequests.get(mounted);
      const loadingCurrentCatalog =
        pendingCatalog?.client === client &&
        pendingCatalog.hostId === hostId &&
        pendingCatalog.agent === agent &&
        isCurrentModelRequest(mounted, pendingCatalog.generation);
      const configurationStable = isExternalConfigurationStable(
        mounted.modelView,
        mounted.permissionModeView,
      );
      const keepSessionCatalogView =
        !forcedRefresh &&
        status !== "ready" &&
        composerState.phase === "locked" &&
        hasUsableModelCatalog(mounted.sessionCatalog) &&
        (configurationStable ||
          mounted.modelView.status === "selecting" ||
          mounted.permissionModeView.status === "selecting");
      if (
        composerState.agent === agent &&
        !keepSessionCatalogView &&
        (status !== "ready" || !loadingCurrentCatalog || forcedRefresh) &&
        shouldReloadExternalCatalogAfterAvailabilityRefresh(
          previousStatus,
          status,
          configurationStable,
          forcedRefresh,
        )
      ) {
        // A forced refresh must reach the Adapter for the catalog too, not only availability.
        void loadExternalCatalog(mounted, undefined, forcedRefresh);
      }
      renderMounted(mounted);
    }
    publishConnectionStatus();
  }

  /**
   * The Host's background revalidation replaced this Harness's cached availability.
   * Settled states (ready, notInstalled) are never polled, so reread the new entry.
   */
  function rereadChangedHarnessAvailability(
    state: HostHarnessAvailabilityState,
    hostId: string,
    client: RendererModelClient,
    agent: string,
  ): void {
    if (disposed || state.directoryClient !== client || !(agent in state.availability)) return;
    const recheckKey = `${hostId}\u0000${agent}`;
    const refreshes = harnessAvailabilityRefreshes.get(recheckKey);
    // A refresh in flight owns the fresher answer; the change may still postdate it.
    if (refreshes && refreshes.inFlight > 0) {
      refreshes.rereadPending = true;
      return;
    }
    // Supersede passive observations that may have read the entry before the Host replaced it.
    harnessAvailabilityRechecks.set(
      recheckKey,
      (harnessAvailabilityRechecks.get(recheckKey) ?? 0) + 1,
    );
    // A refresh started after this reread reaches the Adapter, so its answer is newer.
    const refreshesStarted = refreshes?.started ?? 0;
    const isCurrent = () =>
      state.directoryClient === client &&
      (harnessAvailabilityRefreshes.get(recheckKey)?.started ?? 0) === refreshesStarted;
    void inspectAndPublishHarnessAvailability(state, hostId, client, agent, {
      refresh: false,
      forcedRefresh: false,
      isCurrent,
    }).then(() => {
      // A Host request in flight schedules retries itself when it settles.
      if (disposed || !isCurrent() || state.request || state.directoryError) return;
      if (retryableHarnessAvailabilityAgents(state.availability, state.errors).length === 0) {
        resetHarnessAvailabilityRetry(hostId);
      } else {
        scheduleHarnessAvailabilityRetry(hostId);
      }
    });
  }

  function refreshCodexForHost(hostId: string, refresh = false): Promise<void> {
    if (hostId === "durable") return Promise.resolve();
    const state = hostHarnessAvailabilityState(hostId);
    const client = modelClientForHost(hostId);
    if (!client?.inspectCodexStatus) return Promise.resolve();
    if (state.codexRequest && !refresh) return state.codexRequest;
    if (refresh || !state.codex) {
      state.codex = checkingCodexSnapshot(state.codex);
      publishConnectionStatus();
    }
    const promise = inspectCodexConnection(client, refresh)
      .then((snapshot) => {
        if (disposed || modelClientForHost(hostId) !== client) return;
        if (snapshot) state.codex = snapshot;
      })
      .finally(() => {
        if (state.codexRequest === promise) state.codexRequest = null;
        if (!disposed) publishConnectionStatus();
      });
    state.codexRequest = promise;
    return promise;
  }

  function refreshHarnessAvailabilityForHost(
    hostId: string,
    refresh = false,
    retry = false,
    force = false,
    credentialAccess?: "retry",
    directoryChanged: boolean | string = false,
  ): Promise<void> {
    if (hostId === "durable") return Promise.resolve();
    const state = hostHarnessAvailabilityState(hostId);
    if (!retry && !directoryChanged && (force || !state.directoryError))
      resetHarnessAvailabilityRetry(hostId);
    const client = modelClientForHost(hostId);
    if (
      state.directoryClient === client &&
      state.directoryError instanceof RendererMethodUnavailableError
    )
      return Promise.resolve();
    if (!client) {
      const wasUnsupported = state.directoryError instanceof RendererMethodUnavailableError;
      state.directoryClient = null;
      state.unsubscribeInspectionChanged?.();
      state.unsubscribeInspectionChanged = null;
      if (wasUnsupported) {
        state.directoryError = new Error(`Renderer connection is unavailable for Host ${hostId}`);
      }
      // Disconnection invalidates outstanding observations even if no replacement
      // client exists yet. A late reply must not mark this Host ready again.
      if (state.request) {
        state.requestGeneration += 1;
        state.request = null;
      }
      if (
        wasUnsupported ||
        force ||
        [...mountedByComposer.values()].some((mounted) => mounted.hostId === hostId)
      ) {
        for (const agent of Object.keys(state.availability)) {
          state.availability[agent] = "error";
          state.errors[agent] = {
            code: "unavailable",
            message: `Renderer connection is unavailable for Host ${hostId}`,
            retryable: true,
            stage: "request",
          };
          state.webUi[agent] = false;
        }
        publishConnectionStatus();
        if (hostId === activeAvailabilityHostId) {
          for (const mounted of mountedByComposer.values()) renderMounted(mounted);
        }
      }
      scheduleHarnessAvailabilityRetry(hostId);
      return Promise.resolve();
    }
    if (state.directoryClient !== client) state.changedDirectoryIds.clear();
    if (typeof directoryChanged === "string") {
      state.changedDirectoryIds.set(directoryChanged, Symbol());
    }
    const directoryOnly =
      directoryChanged || (retry && state.directoryError && state.changedDirectoryIds.size > 0);
    if (directoryChanged && state.request?.client === client) {
      if (state.queuedDirectory?.client === client) return state.queuedDirectory.promise;
      const promise = state.request.promise
        .catch(() => undefined)
        .then(() => {
          if (state.queuedDirectory?.promise === promise) delete state.queuedDirectory;
          if (disposed || state.directoryClient !== client || modelClientForHost(hostId) !== client)
            return;
          return refreshHarnessAvailabilityForHost(hostId, false, false, true, undefined, true);
        });
      state.queuedDirectory = { client, promise };
      return promise;
    }
    // A credential retry must reach the Adapter; an observation started without it cannot stand in.
    if (
      state.request?.client === client &&
      (!force || state.request.force) &&
      (!credentialAccess || state.request.credentialAccess === credentialAccess)
    ) {
      return state.request.promise;
    }
    if (state.directoryClient !== client) {
      state.plugins = null;
      syncDesktopSurfaceHarnessPlugins();
      state.codex = null;
      state.codexRequest = null;
      state.availability = {};
      state.errors = {};
      state.webUi = {};
      delete state.enablement;
      state.directoryClient = client;
      state.unsubscribeInspectionChanged?.();
      state.unsubscribeInspectionChanged =
        client.subscribeHarnessInspectionChanged?.((agent, changed) => {
          if (changed)
            void refreshHarnessAvailabilityForHost(hostId, false, false, true, undefined, agent);
          else rereadChangedHarnessAvailability(state, hostId, client, agent);
        }) ?? null;
      if (state.directoryError) {
        delete state.directoryError;
        publishConnectionStatus();
      }
    }
    const generation = ++state.requestGeneration;
    const promise = (async () => {
      let changedDirectoryIds: Map<string, symbol> | undefined;
      const codexTask =
        !directoryOnly || !state.codex || state.codex.availability === "checking"
          ? refreshCodexForHost(hostId, refresh || (force && !directoryOnly))
          : undefined;
      if (!state.plugins || force || state.directoryError) {
        try {
          if (!client.listHarnessPlugins)
            throw new Error("This Host does not support Harness plugin discovery");
          const inventoryRequest = client.getHarnessEnablement?.().catch(() => state.enablement);
          const { plugins } = await client.listHarnessPlugins();
          const inventory = inventoryRequest ? await inventoryRequest : undefined;
          if (
            disposed ||
            generation !== state.requestGeneration ||
            modelClientForHost(hostId) !== client
          )
            return;
          if (inventory) state.enablement = inventory;
          else delete state.enablement;
          changedDirectoryIds = new Map(state.changedDirectoryIds);
          const previousPlugins = state.plugins;
          state.plugins = plugins.filter(
            ({ id, kind }) =>
              kind !== "usage" && (!options.enabledAgents || options.enabledAgents.includes(id)),
          );
          const activeIds = new Set(state.plugins.map(({ id }) => id));
          for (const { id } of previousPlugins ?? []) {
            if (activeIds.has(id)) continue;
            delete state.errors[id];
            delete state.webUi[id];
            const key = `${hostId}\u0000${id}`;
            harnessAvailabilityRechecks.set(key, (harnessAvailabilityRechecks.get(key) ?? 0) + 1);
            for (const mounted of mountedByComposer.values()) {
              if (mounted.hostId !== hostId) continue;
              const selection = controller.get(mounted.composer);
              if (selection.agent !== id) continue;
              controller.invalidateModelRequests(mounted.composer);
              if (selection.phase !== "locked") {
                controller.clearConfiguration(mounted.composer);
                const roleBinding = draftRoleBinding(mounted.modelTarget);
                if (roleBinding?.role.harnessId === id) roleBinding.configurationPending = true;
              }
              catalogRequests.delete(mounted);
              modelRecovery.delete(mounted);
              mounted.modelView = { status: "idle" };
              mounted.permissionModeView = { status: "idle" };
            }
          }
          delete state.directoryError;
          state.availability = Object.fromEntries(
            state.plugins.map(({ id }) => [id, state.availability[id] ?? "checking"]),
          );
          enabledAgents.splice(
            0,
            enabledAgents.length,
            "codex",
            ...new Set(
              [...harnessAvailabilityByHost.values()].flatMap(
                ({ plugins }) => plugins?.map(({ id }) => id) ?? [],
              ),
            ),
          );
          controller.setEnabledAgents(enabledAgents);
          sidebarAgentIcons.refresh();
          syncDesktopSurfaceHarnessPlugins();
          for (const mounted of mountedByComposer.values()) {
            if (mounted.hostId === hostId || hostId === "local") renderMounted(mounted);
          }
          publishConnectionStatus();
        } catch (error) {
          if (
            disposed ||
            generation !== state.requestGeneration ||
            modelClientForHost(hostId) !== client
          )
            return;
          state.directoryError = error instanceof Error ? error : new Error(String(error));
          if (state.directoryError instanceof RendererMethodUnavailableError) {
            resetHarnessAvailabilityRetry(hostId);
            state.plugins = null;
            state.availability = {};
            state.errors = {};
            state.webUi = {};
            sidebarAgentIcons.refresh();
            syncDesktopSurfaceHarnessPlugins();
            for (const mounted of mountedByComposer.values()) {
              if (mounted.hostId === hostId) renderMounted(mounted);
            }
          } else {
            scheduleHarnessAvailabilityRetry(hostId);
          }
          publishConnectionStatus();
          await codexTask;
          return;
        }
      }
      const agentsToInspect = new Set(
        force || directoryOnly
          ? (state.plugins ?? [])
              .filter(({ id }) => !directoryOnly || state.availability[id] === "checking")
              .map(({ id }) => id)
          : passiveHarnessAvailabilityAgents(state.availability, state.errors),
      );
      for (const { id } of state.plugins ?? []) {
        if (changedDirectoryIds?.has(id)) agentsToInspect.add(id);
      }
      await Promise.all([
        codexTask,
        ...[...agentsToInspect].map((agent) =>
          observeHarnessAvailability(state, hostId, client, agent, {
            refresh,
            forcedRefresh: refresh && force,
            ...(credentialAccess ? { credentialAccess } : {}),
            isCurrent: () => generation === state.requestGeneration,
          }),
        ),
      ]);
      if (generation !== state.requestGeneration || disposed) return;
      for (const [id, observed] of changedDirectoryIds ?? []) {
        if (state.changedDirectoryIds.get(id) === observed) state.changedDirectoryIds.delete(id);
      }
      if (retryableHarnessAvailabilityAgents(state.availability, state.errors).length === 0) {
        resetHarnessAvailabilityRetry(hostId);
      } else {
        scheduleHarnessAvailabilityRetry(hostId);
      }
    })();
    const request = {
      client,
      promise,
      force: force && !directoryChanged,
      ...(credentialAccess ? { credentialAccess } : {}),
    };
    state.request = request;
    void promise.then(
      () => {
        if (state.request === request) state.request = null;
      },
      () => {
        if (state.request === request) state.request = null;
      },
    );
    return promise;
  }

  const reloadMountedOwnershipForHost = (): boolean => {
    let changed = false;
    for (const mounted of mountedByComposer.values()) {
      const hostId = activeModelHostId(mounted.composer);
      if (!hostId || mounted.hostId === hostId) continue;
      changed = true;
      if (!threadIdFromComposerModelTarget(mounted.modelTarget)) {
        if (mounted.hostId === "local") clearDraftRole(mounted.modelTarget);
        controller.clearPendingSubmission(mounted.composer);
        controller.beginModelRequest(mounted.composer);
        controller.clearConfiguration(mounted.composer);
        mounted.hostId = hostId;
        applyPickerRoles(mounted.control, hostId);
        mounted.modelView = { status: "idle" };
        mounted.permissionModeView = { status: "idle" };
        mounted.usage = null;
        mounted.accountCredits = null;
        mounted.accountBalance = null;
        mounted.usageRequestGeneration += 1;
        const state = controller.get(mounted.composer);
        if (applyDraftAgentCarrier(mounted.composer, state.agent)) {
          void clearDraftPrewarm(mounted.composer).catch(() => undefined);
        }
        void loadExternalCatalog(mounted);
        if (state.agent === "codex") void loadCodexAccountsForHost(hostId);
        else void refreshDraftUsage(mounted);
        continue;
      }
      const target = controllerTarget(mounted.modelTarget, hostId);
      if (controller.rebindConversation(mounted.composer, target) === null) {
        mounted.ownershipStatus = "error";
        renderMounted(mounted);
        continue;
      }
      mounted.hostId = hostId;
      mounted.composerId = controller.get(mounted.composer).composerId;
      mounted.modelView = { status: "idle" };
      mounted.permissionModeView = { status: "idle" };
      mounted.threadConfiguration = undefined;
      mounted.sessionCatalog = undefined;
      mounted.ownershipStatus = "loading";
      mounted.roleSnapshot = null;
      mounted.usage = null;
      mounted.accountCredits = null;
      mounted.accountBalance = null;
      mounted.usageRequestGeneration += 1;
      usageRefreshAttempts.delete(mounted.composer);
      const timer = usageRefreshTimers.get(mounted.composer);
      if (timer !== undefined) {
        window.clearTimeout(timer);
        usageRefreshTimers.delete(mounted.composer);
      }
      renderMounted(mounted);
      void loadThreadOwnership(mounted);
    }
    if (changed) sidebarAgentIcons.refresh();
    return changed;
  };

  function reconcileHarnessAvailabilityHost(retryDraftUsage = false, steadyScan = false): void {
    // Settings lists observed Hosts even when multiple Composers make the
    // active route ambiguous. Requests still resolve each Host independently.
    if (!steadyScan) {
      for (const hostId of modelControl?.knownHostIds?.() ?? []) {
        if (isListedConnectionHost(hostId)) hostHarnessAvailabilityState(hostId);
      }
    }
    // Hidden/native Composers can belong to a different Host. Never rebind
    // every Thread to the globally selected Host when navigating between them.
    const hostChanged = reloadMountedOwnershipForHost();
    // Draft quota follows the concrete client, including connections without notifications.
    // It uses the same eligibility as refreshDraftUsage: a Composer that one refuses would
    // otherwise reload Accounts and rerender on every scan.
    for (const mounted of mountedByComposer.values()) {
      const client = composerClient(mounted);
      const request = draftUsageRequests.get(mounted);
      const state = controller.get(mounted.composer);
      if (
        isDraftUsageComposer(mounted) &&
        mounted.draftUsageClient !== client &&
        (!request ||
          request.client !== client ||
          request.generation !== mounted.usageRequestGeneration ||
          (retryDraftUsage && !request.pending))
      ) {
        if (state.agent === "codex") void loadCodexAccountsForHost(mounted.hostId);
        else void refreshDraftUsage(mounted);
      }
    }
    let connectionsChanged = false;
    for (const target of new Set([...mountedByComposer.values()].map((m) => m.hostId))) {
      if (!target) continue;
      const client = modelClientForHost(target);
      const previous = usageSubscriptions.get(target);
      if (previous?.client === client) continue;
      connectionsChanged ||= previous !== undefined;
      previous?.dispose();
      usageSubscriptions.delete(target);
      if (!client?.subscribeThreadUsage) continue;
      try {
        const dispose = client.subscribeThreadUsage((update) => {
          if (usageSubscriptions.get(target)?.client !== client) return;
          if (modelClientForHost(target) !== client) return;
          applyThreadUsageUpdate(target, update);
        });
        usageSubscriptions.set(target, { client, dispose });
        connectionsChanged = true;
      } catch {
        // A missing notification channel must not block request-based usage reads.
      }
    }
    // A reconnect can replace the client without changing the Composer's Host ID.
    if (connectionsChanged) sidebarAgentIcons.refresh();
    if (
      steadyScan &&
      adapterStatus.state === "ready" &&
      !hostChanged &&
      !connectionsChanged &&
      mountedByComposer.size > 0
    ) {
      let allResolved = true;
      const mountedHosts = new Set<string>();
      for (const mounted of mountedByComposer.values()) {
        if (mounted.hostId === null) {
          allResolved = false;
          break;
        }
        mountedHosts.add(mounted.hostId);
      }
      if (allResolved && mountedHosts.size === 1 && mountedHosts.has(activeAvailabilityHostId)) {
        return;
      }
    }
    const hostId = activeModelHostId();
    if (
      !hostId ||
      hostId === "durable" ||
      (hostId === activeAvailabilityHostId &&
        [...mountedByComposer.values()].every((mounted) => mounted.hostId !== null))
    )
      return;
    // The first Composer can mount before the route is ready. The availability
    // cache starts at "local", but that does not establish the Composer's Host.
    activeAvailabilityHostId = hostId;
    hostHarnessAvailabilityState(hostId);
    publishConnectionStatus();
    for (const mounted of mountedByComposer.values()) renderMounted(mounted);
    void refreshHarnessAvailabilityForHost(hostId);
  }

  const refreshHarnessAvailability = async (refresh = false, reconcile = true): Promise<void> => {
    if (reconcile) reconcileHarnessAvailabilityHost();
    const hostIds = new Set(["local", activeAvailabilityHostId]);
    for (const mounted of mountedByComposer.values()) {
      if (mounted.hostId && mounted.hostId !== "durable") hostIds.add(mounted.hostId);
    }
    await Promise.all(
      [...hostIds].map((hostId) => refreshHarnessAvailabilityForHost(hostId, refresh)),
    );
  };

  connectionDiagnostics = {
    snapshot(): RendererConnectionSnapshot {
      for (const hostId of modelControl?.knownHostIds?.() ?? []) {
        if (isListedConnectionHost(hostId)) hostHarnessAvailabilityState(hostId);
      }
      const hostIds = [
        "local",
        ...[...harnessAvailabilityByHost.keys()]
          .filter((hostId) => hostId !== "local" && isListedConnectionHost(hostId))
          .sort(),
      ];
      return {
        adapter: { ...adapterStatus },
        hosts: hostIds.map((hostId) => {
          const state = hostHarnessAvailabilityState(hostId);
          const directoryError = currentHarnessDirectoryError(hostId);
          return {
            hostId,
            active: hostId === activeAvailabilityHostId,
            ...(directoryError ? { directoryError: directoryError.message } : {}),
            ...(directoryError instanceof RendererMethodUnavailableError
              ? { directoryUnsupported: true as const }
              : {}),
            ...(state.codex ? { codex: state.codex } : {}),
            ...(state.enablement
              ? {
                  enablement: {
                    writable:
                      state.enablement.writable &&
                      state.directoryClient !== null &&
                      state.directoryClient === modelClientForHost(hostId),
                    harnesses: state.enablement.harnesses.filter(
                      ({ plugin }) =>
                        !options.enabledAgents || options.enabledAgents.includes(plugin.id),
                    ),
                  },
                }
              : {}),
            agents: (state.plugins ?? EMPTY_PLUGINS).map((plugin) => ({
              agent: plugin.id,
              plugin: pluginForHost(hostId, plugin.id) ?? plugin,
              availability: state.availability[plugin.id] ?? "checking",
              error: state.errors[plugin.id] ?? null,
              ...(state.webUi[plugin.id] ? { webUiAvailable: true as const } : {}),
            })),
          };
        }),
      };
    },
    refresh(hostId?: string, credentialAccess?: "retry"): Promise<void> {
      if (hostId !== undefined) {
        if (hostId === "durable") return Promise.resolve();
        return refreshConnectionHosts(
          [hostId],
          (target) =>
            refreshHarnessAvailabilityForHost(target, true, false, true, credentialAccess),
          (target) => hostHarnessAvailabilityState(target).request?.promise,
        );
      }
      reconcileHarnessAvailabilityHost();
      return refreshConnectionHosts(
        [...harnessAvailabilityByHost.keys()].filter(isListedConnectionHost),
        (target) => refreshHarnessAvailabilityForHost(target, true, false, true, credentialAccess),
        credentialAccess
          ? (target) => hostHarnessAvailabilityState(target).request?.promise
          : undefined,
      );
    },
    async setHarnessEnabled(hostId, agent, enabled) {
      const state = hostHarnessAvailabilityState(hostId);
      const client = modelClientForHost(hostId);
      if (
        !client?.setHarnessEnablement ||
        state.directoryClient !== client ||
        !state.enablement?.writable
      )
        return undefined;
      const result = await client.setHarnessEnablement({ harnessId: agent, enabled });
      if (state.directoryClient === client)
        await refreshHarnessAvailabilityForHost(hostId, false, false, true, undefined, agent);
      return result;
    },
    async installation(hostId, agent, action, confirmedVersion) {
      const client = isHarnessDirectoryUnsupported(hostId) ? null : modelClientForHost(hostId);
      if (!client?.installation)
        throw new Error("Harness version management is unavailable on this Host");
      return client.installation({
        harnessId: harnessIdSchema.parse(agent),
        action,
        ...(confirmedVersion === undefined ? {} : { confirmedVersion }),
      });
    },
    async harnessAuth(hostId, params) {
      const client = isHarnessDirectoryUnsupported(hostId) ? null : modelClientForHost(hostId);
      if (!client?.harnessAuth)
        throw new Error("Harness authentication is unavailable on this Host");
      return client.harnessAuth(params);
    },
    async refreshCodex(hostId) {
      await refreshCodexForHost(hostId, true);
    },
    async codexInstallation(hostId, action, confirmedVersion) {
      const client = isHarnessDirectoryUnsupported(hostId) ? null : modelClientForHost(hostId);
      if (!client?.codexInstallation)
        throw new Error("Codex version management is unavailable on this Host");
      const result = await client.codexInstallation({
        action,
        ...(confirmedVersion === undefined ? {} : { confirmedVersion }),
      });
      const state = hostHarnessAvailabilityState(hostId);
      state.codex = codexSnapshotFromStatus(result.status);
      publishConnectionStatus();
      return result;
    },
    async getLaunchSettings(hostId, agent) {
      const client = hostId === "local" ? modelClientForHost(hostId) : null;
      if (!client?.getHarnessLaunchSettings) throw new Error("Launch settings are unavailable");
      return client.getHarnessLaunchSettings({ harnessId: harnessIdSchema.parse(agent) });
    },
    async setLaunchSettings(hostId, agent, path) {
      const client =
        hostId === "local" && !isHarnessDirectoryUnsupported(hostId)
          ? modelClientForHost(hostId)
          : null;
      if (!client?.setHarnessLaunchSettings) throw new Error("Launch settings are unavailable");
      return client.setHarnessLaunchSettings({ harnessId: harnessIdSchema.parse(agent), path });
    },
    async openWebUi(hostId: string, agent: ExternalRendererAgent): Promise<void> {
      const state = hostHarnessAvailabilityState(hostId);
      const client = hostId === "local" ? modelClientForHost(hostId) : null;
      if (
        state.availability[agent] !== "ready" ||
        state.webUi[agent] !== true ||
        !client?.openHarnessWebUi
      ) {
        throw new Error("Harness Web UI is unavailable");
      }
      try {
        await client.openHarnessWebUi({ harnessId: harnessIdSchema.parse(agent) });
      } catch (error) {
        state.webUi = { ...state.webUi, [agent]: false };
        publishConnectionStatus();
        void refreshHarnessAvailabilityForHost(hostId, true, false, true).catch(() => undefined);
        throw error;
      }
    },
    subscribe(listener: () => void): () => void {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
  };

  const nativeScheduleControls = installRendererNativeScheduleControls(document, {
    getClient: () => modelClientForHost("local"),
    getAvailablePlugins: () => {
      const client = modelClientForHost("local");
      const state = hostHarnessAvailabilityState("local");
      if (!client || state.directoryClient !== client) return [];
      return (state.plugins ?? [])
        .filter(
          (plugin) =>
            plugin.kind !== "usage" &&
            (state.availability[plugin.id] === "ready" ||
              state.errors[plugin.id]?.code === "credentialAccessRequired"),
        )
        .map((plugin) => pluginForHost("local", plugin.id) ?? plugin);
    },
    subscribeAvailability: (listener) => {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    canRouteExternal: () =>
      window.__codexhostHostRoutingV1?.forHost("local")?.policy.scopedCreation === true,
    async createWorkspaceThread(input, signal) {
      const routing = window.__codexhostHostRoutingV1;
      const manager = routing?.forHost("local")?.manager;
      const create = await loadCodexNativeServices(window, isNativeProjectThreadCreator);
      signal.throwIfAborted();
      if (!routing || !manager || routing.forHost("local")?.manager !== manager || !create)
        throw new Error("Native workspace chat creation is unavailable. Reopen the task dialog.");
      return createNativeScheduleWorkspaceThread(document, routing, create, input, signal);
    },
    locale: () => settingsLifecycle.locale,
  });

  const mount = (composer: Element): void => {
    if (
      mountedByComposer.has(composer) ||
      !composer.isConnected ||
      hasNativeComposerRequest(composer) ||
      orbitComposerKind(composer) !== "codex" ||
      !composer.matches(CODEX_COMPOSER_SELECTOR)
    ) {
      return;
    }
    const allButtons = composerButtonsWithin(composer);
    const sendButton = sendButtonWithin(composer) ?? allButtons.at(-1) ?? null;
    if (!sendButton) return;
    const modelTarget = findComposerModelTarget(composer);
    const hostId = activeModelHostId(composer);
    const editor = composer.querySelector<HTMLElement>(EDITOR_SELECTOR);
    if (!editor) return;
    const state = controller.mount(
      composer,
      controllerTarget(modelTarget, hostId),
      modelTarget?.[0] === "default"
        ? (readNewThreadAgentPreference(undefined, rendererNewThreadPreferenceStorage(hostId)) ??
            options.defaultAgent ??
            "codex")
        : undefined,
    );
    const replacement = pendingReplacements.get(composer);
    const roleCreated =
      threadIdFromComposerModelTarget(modelTarget) &&
      clearDraftRole(replacement?.sourceModelTarget ?? null, false);
    const inherited = roleCreated ? undefined : replacement?.source;
    const control = mountComposerAgentControl(
      composer,
      state.composerId,
      sendButton,
      enabledAgents,
      (agent) => {
        const mounted = mountedByComposer.get(composer);
        if (!composer.isConnected || !mounted || controller.isSwitching(composer)) return;
        if (clearDraftRole(mounted.modelTarget)) renderMounted(mounted);
        void switchComposerAgent(mounted, agent, "allow");
      },
      (agent) => openInstallPage(activeModelHostId(composer), agent),
      () => {
        void loadCodexAccounts();
        void refreshPickerRoles();
      },
      (modelId) => {
        const mounted = mountedByComposer.get(composer);
        if (!composer.isConnected || !mounted) return;
        pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
        void selectExternalModel(mounted, modelId);
      },
      (thinkingOptionId) => {
        const mounted = mountedByComposer.get(composer);
        if (!composer.isConnected || !mounted) return;
        pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
        void selectExternalThinking(mounted, thinkingOptionId);
      },
      (permissionModeId) => {
        const mounted = mountedByComposer.get(composer);
        if (!composer.isConnected || !mounted) return;
        pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
        void selectPermissionMode(mounted, permissionModeId);
      },
      () => {
        // The button is the discoverable entry to the `#` menu.
        const editor = composer.querySelector<HTMLElement>(EDITOR_SELECTOR);
        if (editor) delegationMention?.openFor(editor);
      },
      () => {
        const mounted = mountedByComposer.get(composer);
        if (mounted) void refreshExternalModels(mounted);
      },
      (agent, anchor) => {
        if (!composer.isConnected) return;
        openAdapterHandoff?.(composer, agent, anchor);
      },
    );
    applyPickerRoles(control, hostId);
    applyPickerSettingsEntry(control);
    if (cachedPickerRoles.length === 0) void refreshPickerRoles();
    if (!pendingDefaultPreferences.has(state.composerId)) {
      pendingDefaultPreferences.set(
        state.composerId,
        modelTarget?.[0] === "default" &&
          !(hostId && rendererHarnessPreferences(hostId)) &&
          !editor.textContent?.trim(),
      );
    }
    const mounted: MountedComposer = {
      composer,
      composerId: state.composerId,
      control,
      codexUsageGate: createRendererCodexUsageGate(composer),
      codexUsageBanner: createRendererNativeProviderUsageBanner(composer),
      nativeInferenceRoute: createRendererNativeInferenceRoute(() => {
        if (!disposed && mountedByComposer.get(composer) === mounted && composer.isConnected) {
          renderMounted(mounted);
        }
      }),
      modelTarget,
      modelView: inherited?.modelView ?? { status: "idle" },
      permissionModeView: inherited?.permissionModeView ?? { status: "idle" },
      ownershipStatus: threadIdFromComposerModelTarget(modelTarget)
        ? inherited
          ? "ready"
          : "loading"
        : "not-required",
      roleSnapshot: inherited?.roleSnapshot ?? null,
      threadConfiguration: inherited?.threadConfiguration,
      sessionCatalog: inherited?.sessionCatalog,
      usage: inherited?.usage ?? null,
      accountCredits: inherited?.accountCredits ?? null,
      accountBalance: inherited?.accountBalance ?? null,
      accountCreditsSupported: inherited?.accountCreditsSupported ?? false,
      hostId: inherited?.hostId ?? hostId,
      usageRequestGeneration: 0,
      draftUsageClient: null,
      commandRequestGeneration: 0,
      handoffAvailable: false,
    };
    mountedByComposer.set(composer, mounted);
    if (isComposerModelWriteAllowed(modelTarget)) {
      applyDraftAgentCarrier(composer, state.agent);
    }
    renderMounted(mounted);
    sidebarAgentIcons.refresh();
    if (threadIdFromComposerModelTarget(modelTarget) && !inherited) {
      void loadThreadOwnership(mounted);
    } else if (
      threadIdFromComposerModelTarget(modelTarget) &&
      inherited &&
      shouldRetryExternalThreadUsage(
        mounted.accountCreditsSupported,
        mounted.usage,
        mounted.accountCredits,
        mounted.accountBalance,
      )
    ) {
      scheduleThreadUsageRefresh(mounted);
    } else if (
      state.agent !== "codex" &&
      !isExternalConfigurationStable(mounted.modelView, mounted.permissionModeView)
    ) {
      void loadExternalCatalog(mounted);
    }
    if (!threadIdFromComposerModelTarget(modelTarget)) {
      if (state.agent === "codex") void loadCodexAccountsForHost(mounted.hostId);
      else void refreshDraftUsage(mounted);
    }
    void refreshCommands(mounted);
  };

  const scan = (): void => {
    scanScheduled = false;
    const refreshTargets = refreshTargetsOnNextScan;
    refreshTargetsOnNextScan = false;
    if (disposed) return;
    scanComposerHostIds = new Map();
    let mountedSetChanged = false;
    try {
      settingsLifecycle.refresh();
      desktopSurfaces?.refresh();
      const transferredComposers = new Set<Element>();
      for (const [target, replacement] of pendingReplacements) {
        const sourceState = controller.get(replacement.source.composer);
        const replacementTarget = findComposerModelTarget(target);
        const replacementHostId = activeModelHostId(target);
        if (
          hasNativeComposerRequest(target) ||
          orbitComposerKind(target) !== "codex" ||
          !shouldTransferComposerState(
            replacement.sourceModelTarget,
            replacementTarget,
            sourceState.phase,
            controller.isSubmissionPending(replacement.source.composer),
          ) ||
          !controller.transfer(
            replacement.source.composer,
            target,
            controllerTarget(replacementTarget, replacementHostId),
          )
        ) {
          pendingReplacements.delete(target);
        } else {
          transferredComposers.add(replacement.source.composer);
        }
      }
      for (const [composer, mounted] of mountedByComposer) {
        const kind = orbitComposerKind(composer);
        if (
          !composer.isConnected ||
          hasNativeComposerRequest(composer) ||
          kind === "orbit" ||
          !composer.matches(CODEX_COMPOSER_SELECTOR) ||
          !mounted.control.root.isConnected
        ) {
          mounted.usageRequestGeneration += 1;
          usageRefreshAttempts.delete(composer);
          const timer = usageRefreshTimers.get(composer);
          if (timer !== undefined) {
            window.clearTimeout(timer);
            usageRefreshTimers.delete(composer);
          }
          mounted.codexUsageGate.dispose();
          mounted.codexUsageBanner.dispose();
          mounted.nativeInferenceRoute.dispose();
          nativeDraftWorkspaces.delete(composer);
          disposeComposerAgentControl(mounted.control);
          ownershipRecovery.delete(mounted);
          modelRecovery.delete(mounted);
          mountedByComposer.delete(composer);
          mountedSetChanged = true;
          controller.detach(composer, transferredComposers.has(composer));
          continue;
        }
        // Unknown roots retain state, but cannot derive targets or retry requests.
        if (kind === "unknown") continue;
        if (refreshTargets) refreshMountedConversationTarget(mounted);
        const ownershipGeneration = ownershipRecovery.get(mounted);
        const modelGeneration = modelRecovery.get(mounted);
        ownershipRecovery.delete(mounted);
        modelRecovery.delete(mounted);
        const recoverOwnership =
          ownershipGeneration !== undefined &&
          controller.isCurrentOwnershipRequest(composer, ownershipGeneration);
        const recoverModel =
          modelGeneration !== undefined &&
          controller.isCurrentModelRequest(composer, modelGeneration);
        if (
          recoverOwnership ||
          (recoverModel && threadIdFromComposerModelTarget(mounted.modelTarget))
        ) {
          void loadThreadOwnership(mounted);
        } else if (recoverModel) {
          void loadExternalCatalog(mounted);
        }
        const state = controller.get(composer);
        const hideCodexControls = controller.isSwitching(composer) || state.agent !== "codex";
        reconcileComposerNativeControls(mounted.control, hideCodexControls, hideCodexControls);
        showCodexUsageGateStatus(mounted, mounted.codexUsageGate.refresh());
        if (
          composerHandoffAvailable(composer, rawModelHostId(composer)) !== mounted.handoffAvailable
        ) {
          renderMounted(mounted);
        }
      }
      for (const editor of document.querySelectorAll(EDITOR_SELECTOR)) {
        const composer = composerForEditor(editor);
        if (composer && !mountedByComposer.has(composer)) {
          mount(composer);
          if (mountedByComposer.has(composer)) mountedSetChanged = true;
        }
      }
      const localState = hostHarnessAvailabilityState("local");
      if (
        localState.directoryClient !== modelClientForHost("local") ||
        (!localState.plugins && !localState.directoryError) ||
        Object.values(localState.availability).includes("checking")
      ) {
        void refreshHarnessAvailabilityForHost("local");
      }
      const steadyScan =
        !mountedSetChanged && adapterStatus.state === "ready" && mountedByComposer.size > 0;
      reconcileHarnessAvailabilityHost(false, steadyScan);
      if (
        [...mountedByComposer.values()].some(
          (mounted) =>
            (mounted.hostId !== null &&
              !hostHarnessAvailabilityState(mounted.hostId).plugins &&
              !hostHarnessAvailabilityState(mounted.hostId).directoryError) ||
            Object.values(composerAvailability(mounted)).includes("checking"),
        )
      ) {
        void refreshHarnessAvailability(false, false);
      }
      pendingReplacements.clear();
      questions?.refreshContext();
    } finally {
      scanComposerHostIds = null;
    }
  };

  const scheduleScan = (refreshTargets = false): void => {
    refreshTargetsOnNextScan ||= refreshTargets;
    if (scanScheduled || disposed) return;
    scanScheduled = true;
    requestAnimationFrame(scan);
  };

  const composerRootsWithin = (node: Node): Element[] => {
    if (node.nodeType !== Node.ELEMENT_NODE) return [];
    const element = node as Element;
    const roots = element.matches(CODEX_COMPOSER_SELECTOR) ? [element] : [];
    roots.push(...element.querySelectorAll(CODEX_COMPOSER_SELECTOR));
    return roots;
  };

  const transferReplacedComposers = (mutations: MutationRecord[]): void => {
    const replacements = new Map<Node, { removed: Set<Element>; added: Set<Element> }>();
    for (const mutation of mutations) {
      if (mutation.type !== "childList") continue;
      let replacement = replacements.get(mutation.target);
      if (!replacement) {
        replacement = { removed: new Set(), added: new Set() };
        replacements.set(mutation.target, replacement);
      }
      for (const removedNode of mutation.removedNodes) {
        for (const composer of mountedByComposer.keys()) {
          if (
            removedNode === composer ||
            (removedNode.nodeType === Node.ELEMENT_NODE &&
              (removedNode as Element).contains(composer))
          ) {
            replacement.removed.add(composer);
          }
        }
      }
      for (const addedNode of mutation.addedNodes) {
        for (const composer of composerRootsWithin(addedNode)) replacement.added.add(composer);
      }
    }
    for (const replacement of replacements.values()) {
      if (replacement.removed.size !== 1 || replacement.added.size !== 1) continue;
      const source = replacement.removed.values().next().value as Element;
      const target = replacement.added.values().next().value as Element;
      const mounted = mountedByComposer.get(source);
      if (source !== target && mounted) {
        pendingReplacements.set(target, {
          source: mounted,
          sourceModelTarget: mounted.modelTarget,
        });
      }
    }
  };

  const applyComposerAgent = (composer: Element, options?: { reuseApplied?: boolean }): boolean => {
    if (!isMountedComposer(composer)) return false;
    const state = controller.get(composer);
    const mounted = mountedByComposer.get(composer);
    if (mounted?.modelTarget?.[0] === "conversation") {
      return state.phase === "locked" && mounted.ownershipStatus === "ready";
    }
    // Native routing is cleared through the Composer's scoped prewarm policy.
    // A missing private Model binding must not disable native editing or sending.
    if (mounted && state.agent === "codex" && mounted.modelTarget === null) {
      return applyDraftAgentCarrier(composer, state.agent, options);
    }
    if (!mounted || !isComposerModelWriteAllowed(mounted.modelTarget)) return false;
    return applyComposerModelWrite(mounted.modelTarget, () =>
      applyDraftAgentCarrier(composer, state.agent, options),
    );
  };
  const blockEvent = (event: Event): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const prepareComposer = (composer: Element): boolean | null => {
    const mounted = mountedByComposer.get(composer);
    if (!mounted) return null;
    const current = controller.get(composer);
    if (controller.isSwitching(composer) || isOwnershipSubmissionBlocked(mounted.ownershipStatus)) {
      return false;
    }
    if (!isExternalConfigurationReady(mounted)) return false;
    if (current.agent === "codex" && mounted.modelTarget === null && !applyAdapterAgent)
      return false;
    if (current.phase === "locked") return true;
    if (!applyComposerAgent(composer)) return false;
    const draftId = draftIdFromComposerModelTarget(mounted.modelTarget);
    const role = draftRoleBinding(mounted.modelTarget)?.role;
    if (draftId && role) {
      try {
        applyDraftRole(composer, draftId, role);
      } catch (error) {
        console.warn("Could not bind Desktop role to first submission", {
          draftId,
          roleSlug: role.slug,
          error,
        });
        mounted.control.picker.showSwitchFailure();
        return false;
      }
    }
    controller.markSubmissionPending(composer);
    renderMounted(mounted);
    return true;
  };
  const composerForTarget = (target: EventTarget | null): Element | null => {
    const element = eventElement(target);
    const editor = element ? editorForElement(element) : null;
    const composer = editor ? composerForEditor(editor) : null;
    return composer && isMountedComposer(composer) ? composer : null;
  };
  const onBeforeInput = (event: InputEvent): void => {
    const composer = composerForTarget(event.target);
    if (!composer) return;
    controller.clearPendingSubmission(composer);
    const mounted = mountedByComposer.get(composer);
    if (mounted) pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
    if (mounted && isOwnershipSubmissionBlocked(mounted.ownershipStatus)) return;
    if (controller.isSwitching(composer) || !applyComposerAgent(composer, { reuseApplied: true }))
      blockEvent(event);
  };
  const onSubmit = (event: Event): void => {
    const element = eventElement(event.target);
    const candidate = element ? composerForElement(element) : null;
    const composer = candidate && isMountedComposer(candidate) ? candidate : null;
    if (!composer) return;
    const prepared = prepareComposer(composer);
    if (prepared === null) return;
    if (!prepared) {
      blockEvent(event);
      return;
    }
    notifySubmission(composer, "submit");
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const composer = isComposerInputIntent(event) ? composerForTarget(event.target) : null;
    const mounted = composer ? mountedByComposer.get(composer) : undefined;
    if (composer && controller.isSwitching(composer)) {
      blockEvent(event);
      return;
    }
    if (composer && mounted && isOwnershipSubmissionBlocked(mounted.ownershipStatus)) {
      if (isComposerSubmissionKey(event)) blockEvent(event);
      return;
    }
    if (composer && !applyComposerAgent(composer, { reuseApplied: true })) {
      blockEvent(event);
      return;
    }
    if (!isComposerSubmissionKey(event) || !composer) return;
    if (!prepareComposer(composer)) {
      blockEvent(event);
      return;
    }
    notifySubmission(composer, "enter");
  };
  const onClick = (event: MouseEvent): void => {
    const element = eventElement(event.target);
    const button = element?.closest<HTMLButtonElement>("button");
    if (!button) return;
    const candidate = composerForElement(button);
    const composer = candidate && isMountedComposer(candidate) ? candidate : null;
    const mounted = composer ? mountedByComposer.get(composer) : undefined;
    if (mounted) pendingDefaultPreferences.set(controller.get(mounted.composer).composerId, false);
    if (!composer || !mounted || refreshSendButton(mounted.control) !== button) return;
    if (!prepareComposer(composer)) {
      blockEvent(event);
      return;
    }
    notifySubmission(composer, "click");
  };

  const mutationObserver = new MutationObserver((mutations) => {
    const relevant = mutations.filter(mutationMayAffectComposer);
    if (relevant.length === 0) return;
    transferReplacedComposers(relevant);
    scheduleScan(relevant.some(mutationMayChangeComposerTarget));
  });
  const onHostRouteChange = (): void => {
    desktopSurfaces?.syncLocalHostClient();
    groupsRelay?.syncClient();
    // Reapply each draft's selection after its native connection changes.
    // Do this before rebinding Hosts: an old local draft is not a remote choice.
    for (const mounted of mountedByComposer.values()) {
      mounted.appliedDraftKey = null;
      const hostId = activeModelHostId(mounted.composer);
      if (
        hostId &&
        mounted.hostId === hostId &&
        !threadIdFromComposerModelTarget(mounted.modelTarget) &&
        controller.get(mounted.composer).agent !== "codex" &&
        !controller.isSwitching(mounted.composer) &&
        isExternalConfigurationStable(mounted.modelView, mounted.permissionModeView)
      ) {
        applyComposerAgent(mounted.composer);
      }
    }
    sidebarAgentIcons.refresh();
    questionAlerts?.refresh();
    reconcileHarnessAvailabilityHost();
    void loadCodexAccounts();
    void refreshHarnessAvailability();
    nativeDraftWorkspaces.clear();
    for (const mounted of mountedByComposer.values()) {
      const state = controller.get(mounted.composer);
      if (
        state.agent !== "codex" &&
        !threadIdFromComposerModelTarget(mounted.modelTarget) &&
        !isExternalConfigurationStable(mounted.modelView, mounted.permissionModeView)
      ) {
        void loadExternalCatalog(mounted);
      } else if (
        (state.agent === "codex" && !threadIdFromComposerModelTarget(mounted.modelTarget)) ||
        composerHandoffAvailable(mounted.composer, rawModelHostId(mounted.composer)) !==
          mounted.handoffAvailable
      ) {
        renderMounted(mounted);
      }
    }
  };
  const onAdapterStatus = () => {
    desktopSurfaces?.syncLocalHostClient();
    groupsRelay?.syncClient();
    publishConnectionStatus();
    if (shouldRefreshCodexAccountsForAdapterState(adapterStatus.state)) {
      reconcileHarnessAvailabilityHost();
      void loadCodexAccounts();
      sidebarAgentIcons.refresh();
      questionAlerts?.refresh();
      void refreshHarnessAvailabilityForHost("local");
      void refreshHarnessAvailability();
    }
    for (const mounted of mountedByComposer.values()) {
      mounted.appliedDraftKey = null;
      if (
        mounted.modelView.status === "waitingForAdapter" &&
        mounted.composer.isConnected &&
        composerClient(mounted)
      ) {
        applyComposerAgent(mounted.composer);
        void loadExternalCatalog(mounted);
      }
      renderMounted(mounted);
    }
  };
  mutationObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [
      "data-app-shell-active-page",
      "hidden",
      "aria-hidden",
      "aria-label",
      "type",
      "data-codex-composer-root",
      ...NATIVE_COMPOSER_REQUEST_ATTRIBUTES,
    ],
    characterData: true,
    childList: true,
    subtree: true,
  });
  document.addEventListener("beforeinput", onBeforeInput, true);
  document.addEventListener("submit", onSubmit, true);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("click", onClick, true);
  const onWindowFocus = (): void => {
    reconcileHarnessAvailabilityHost(true);
    void loadCodexAccounts();
    for (const mounted of mountedByComposer.values()) {
      if (
        mounted.hostId === activeModelHostId(mounted.composer) &&
        mounted.ownershipStatus === "error"
      ) {
        void loadThreadOwnership(mounted);
      }
    }
    const local = hostHarnessAvailabilityState("local");
    if (!local.plugins || Object.values(local.availability).some((status) => status !== "ready")) {
      void refreshHarnessAvailabilityForHost("local", true);
    }
    if (
      [...mountedByComposer.values()].some((mounted) =>
        Object.values(composerAvailability(mounted)).some((status) => status !== "ready"),
      )
    ) {
      void refreshHarnessAvailability(true);
    }
  };
  const onDraftWorkspace = (event: Event): void => {
    const detail: unknown = (event as CustomEvent).detail;
    if (typeof detail !== "object" || detail === null) return;
    const { hostId, cwd, draftId } = detail as {
      hostId?: unknown;
      cwd?: unknown;
      draftId?: unknown;
    };
    if (typeof hostId !== "string" || typeof cwd !== "string" || cwd.trim().length === 0) return;
    draftWorkspaces.set(hostId, cwd);
    nativeDraftWorkspaces.publish(
      {
        hostId,
        cwd,
        ...(typeof draftId === "string" && draftId.length > 0 ? { draftId } : {}),
      },
      activeNativeDraftComposers(),
    );
    delegationMention?.refresh();
    for (const mounted of mountedByComposer.values()) {
      if (
        !threadIdFromComposerModelTarget(mounted.modelTarget) &&
        activeModelHostId(mounted.composer) === hostId &&
        controller.get(mounted.composer).agent !== "codex"
      ) {
        void refreshCommands(mounted, { keepCurrent: true });
      } else if (
        !threadIdFromComposerModelTarget(mounted.modelTarget) &&
        activeModelHostId(mounted.composer) === hostId
      ) {
        // A Codex draft re-checks its inference route against the confirmed workspace.
        renderMounted(mounted);
      }
    }
  };
  const onPreferencesChanged = (): void => {
    for (const mounted of mountedByComposer.values()) renderMounted(mounted);
  };
  window.addEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, onPreferencesChanged);
  window.addEventListener("codexhost:draft-prewarm-policy-changed", onHostRouteChange);
  window.addEventListener("codexhost:draft-workspace", onDraftWorkspace);
  window.addEventListener("codexhost:renderer-adapter-status", onAdapterStatus);
  window.addEventListener("focus", onWindowFocus);
  const mentionContextForEditor = (
    editor: HTMLElement,
  ): {
    readonly hostId: string | null;
    readonly threadId: HostThreadId | null;
    readonly draftCwd: string | undefined;
    readonly scopeKey: string;
  } => {
    const composer = composerForElement(editor);
    const mounted = composer ? mountedByComposer.get(composer) : undefined;
    const threadId = mounted ? threadIdFromComposerModelTarget(mounted.modelTarget) : null;
    const hostId = mounted && threadId ? mounted.hostId : activeModelHostId(composer ?? undefined);
    if (threadId) {
      return {
        hostId,
        threadId,
        draftCwd: undefined,
        scopeKey: `${hostId ?? "local"}\0thread:${threadId}`,
      };
    }
    const draftId = mounted ? draftIdFromComposerModelTarget(mounted.modelTarget) : null;
    const draftCwd =
      mounted && composer
        ? nativeDraftWorkspaces.resolve({ composer, hostId, draftId })?.cwd
        : undefined;
    return {
      hostId,
      threadId: null,
      draftCwd,
      scopeKey: `${hostId ?? "local"}\0draft:${draftId ?? ""}\0${draftCwd ?? ""}`,
    };
  };
  const mentionHostIdForEditor = (editor: HTMLElement): string | null =>
    mentionContextForEditor(editor).hostId;
  delegationMention = installRendererDelegationMention(document, {
    readSkills: (editor) => skillLibrary.read(editor),
    onClose: () => skillLibrary.close(),
    onOpen: (editor) => {
      skillLibrary.open(editor);
      if (mentionHostIdForEditor(editor) === "local") void refreshPickerRoles();
      const composer = composerForElement(editor);
      const mounted = composer ? mountedByComposer.get(composer) : undefined;
      if (mounted && controller.get(mounted.composer).agent !== "codex") {
        void refreshCommands(mounted, { keepCurrent: true });
      }
    },
    readRoles: (editor) => {
      if (editor && mentionHostIdForEditor(editor) !== "local") return [];
      if (cachedPickerRoles.length === 0) return [];
      return cachedPickerRoles.map((role) => {
        const plugin = pluginForHost("local", role.harnessId);
        const avatarUrl = resolveDesktopRoleAvatar(role.avatar);
        return {
          slug: role.slug,
          name: role.name,
          description: role.description ?? "",
          harnessId: role.harnessId,
          harnessLabel: rendererAgentLabel(role.harnessId, plugin),
          avatar: role.avatar,
          ...(avatarUrl ? { avatarUrl } : {}),
        };
      });
    },
    readTargets: (editor) => {
      const composer = composerForElement(editor);
      const mounted = composer ? mountedByComposer.get(composer) : undefined;
      const availability = mounted ? composerAvailability(mounted) : {};
      return enabledAgents
        .filter((agent) => agent === "codex" || availability[agent] === "ready")
        .map((agent) => {
          const plugin = mounted?.hostId ? pluginForHost(mounted.hostId, agent) : undefined;
          return { agent, label: rendererAgentLabel(agent, plugin), ...(plugin ? { plugin } : {}) };
        });
    },
    readTargetScopeKey: (editor) => mentionContextForEditor(editor).scopeKey,
    inspectTarget: async (editor, target, inspectOptions) => {
      const context = mentionContextForEditor(editor);
      if (!context.hostId) throw new Error("Host unavailable");
      const client = modelClientForHost(context.hostId);
      if (!client) throw new Error("Host client unavailable");
      // Existing threads resolve their own cwd via `thread/read`; drafts use
      // only a confirmed per-draft workspace so another thread's cwd cannot leak.
      const cwd = context.threadId
        ? ((await client.readThreadCwd?.(context.threadId).catch(() => null)) ?? undefined)
        : context.draftCwd;
      return await client.inspectHarness({
        harnessId: harnessIdSchema.parse(target.agent),
        ...(cwd ? { cwd } : {}),
        ...(inspectOptions?.refresh ? { refresh: true } : {}),
      });
    },
    isComposerEditor: (editor) => {
      const composer = composerForElement(editor);
      return composer !== null && isMountedComposer(composer);
    },
    readLocale: () => settingsLifecycle.locale,
    // Desktop's own suggestion menu hugs the input card and covers the
    // top tray (workspace / branch bar), so anchor to the card when present.
    anchorForEditor: (editor) =>
      editor.closest("[data-composer-body]") ?? composerForElement(editor),
    readCommands: (editor) => {
      const composer = composerForElement(editor);
      const mounted = composer ? mountedByComposer.get(composer) : undefined;
      if (!mounted || controller.get(mounted.composer).agent === "codex") return null;
      const { commands, hasSession, executingCommandId, source } =
        mounted.control.harnessCommands.snapshot();
      // While a command runs, the ⌘ button is disabled too.
      if (executingCommandId !== null) return null;
      const messages = rendererHarnessMessages(settingsLifecycle.locale);
      const agent = controller.get(mounted.composer).agent;
      const pendingNotice =
        source === "static"
          ? rendererLiveCommandsPendingNotice(
              settingsLifecycle.locale,
              rendererAgentLabel(
                agent,
                mounted.hostId
                  ? hostHarnessAvailabilityState(mounted.hostId).plugins?.find(
                      ({ id }) => id === agent,
                    )
                  : undefined,
              ),
            )
          : null;
      if (commands.length === 0 && pendingNotice === null) return null;
      return {
        commands,
        pendingNotice,
        disabledReason: (command) =>
          !hasSession && rendererHarnessCommandExecutesDirectly(command)
            ? messages.commandRequiresConversation
            : null,
        select: (command) => selectCommand(mounted, command),
      };
    },
  });
  delegationMention.syncStyles();

  const connectedComposers = (): MountedComposer[] =>
    [...mountedByComposer.values()].filter(
      (mounted) => isMountedComposer(mounted.composer) && mounted.control.root.isConnected,
    );

  const readVisibleExternalComposer = () => {
    const visible = connectedComposers().filter(
      (mounted) =>
        controller.get(mounted.composer).agent !== "codex" &&
        !mounted.composer.closest('[hidden], [inert], [aria-hidden="true"]') &&
        mounted.composer.getClientRects().length > 0 &&
        window.getComputedStyle(mounted.composer).visibility === "visible",
    );
    const mounted = visible.length === 1 ? visible[0] : undefined;
    const threadId = mounted
      ? threadIdFromComposerModelTarget(findComposerModelTarget(mounted.composer))
      : null;
    const hostId = mounted?.hostId;
    return mounted && threadId && hostId ? { mounted, hostId, threadId } : null;
  };

  questions = installRendererQuestions(window, () => {
    const visible = readVisibleExternalComposer();
    const route = visible ? window.__codexhostHostRoutingV1?.forHost(visible.hostId) : null;
    return visible && route
      ? {
          hostId: visible.hostId,
          threadId: visible.threadId,
          composer: visible.mounted.composer,
          route: route.manager,
          ...(controller.isSubmissionPending(visible.mounted.composer) ||
          readNativeManagerThreadRunning(route.manager, visible.threadId) === true
            ? { active: true }
            : {}),
          isThreadRunning: () =>
            readRendererThreadRunning(window, route.manager, visible.hostId, visible.threadId),
        }
      : null;
  });

  questionAlerts = installRendererQuestionAlerts({
    ownerWindow: window,
    readRouting: () => window.__codexhostHostRoutingV1,
    readActiveThread: () => {
      const visible = readVisibleExternalComposer();
      return visible ? { hostId: visible.hostId, threadId: visible.threadId } : null;
    },
    onThreadQuestionsUpdated: (hostId, threadId) => {
      const visible = readVisibleExternalComposer();
      if (visible?.hostId === hostId && visible.threadId === threadId) {
        questions?.notifyActivity?.();
      }
    },
  });

  const treeRelay = createDesktopTreeRelay(
    (callback) => modelClientForHost("local")?.watchThreadTree?.(callback) ?? (() => undefined),
  );
  groupsRelay = createDesktopGroupsRelay(() => {
    const client = modelClientForHost("local");
    if (!client?.sendDesktopSurfaceRequest || !client.subscribeGroupsChanged) return null;
    return {
      identity: client,
      listGroups: () => client.sendDesktopSurfaceRequest!<GroupsListResult>(GROUPS_LIST_METHOD, {}),
      subscribeGroupsChanged: (listener) => client.subscribeGroupsChanged!(() => listener()),
    };
  });
  const unbindDesktopExtensions = installDesktopExtensionHost().bind({
    ready: () =>
      !disposed && window.__codexhostRendererBindingProbeV1?.status().adapter.state === "ready",
    sidebar: sidebarDom,
    watchTree: treeRelay.subscribe,
    async attachThread(threadId, parentThreadId) {
      const client = modelClientForHost("local");
      if (!client?.sendDesktopSurfaceRequest) throw new Error("Local Thread tree is unavailable");
      return client.sendDesktopSurfaceRequest(THREAD_TREE_ATTACH_METHOD, {
        threadId,
        parentThreadId,
      });
    },
    watchGroups: groupsRelay.subscribe,
    watchUnread: createDesktopThreadUnreadWatcher(window),
    describe: (id) => {
      const plugin = pluginForHost("local", id);
      return plugin
        ? { name: plugin.name, ...(plugin.icon ? { icon: plugin.icon } : {}) }
        : id === "codex"
          ? { name: "Codex" }
          : undefined;
    },
    openThread: (id, signal) =>
      openLocalExtensionThread(
        id,
        signal,
        sidebarDom.rows(),
        async (threadId) => {
          const client = modelClientForHost("local");
          if (client?.readDesktopThreadRoute) return client.readDesktopThreadRoute(threadId);
          return (await client?.hasDesktopThread?.(threadId)) === true;
        },
        (threadId, abortSignal, options) => openCodexThread(threadId, abortSignal, window, options),
      ),
    readAsset: async (id, path) => {
      const client = modelClientForHost("local");
      if (!client?.readHostExtensionAsset)
        throw new Error("Host extension assets RPC is unavailable");
      const asset = await client.readHostExtensionAsset({ id, path });
      return {
        mimeType: asset.mimeType,
        dataUrl: `data:${asset.mimeType};base64,${asset.base64}`,
      };
    },
    getSettings: async (id) => {
      const client = modelClientForHost("local");
      if (!client?.getHostExtensionSettings)
        throw new Error("Host extension settings RPC is unavailable");
      return (await client.getHostExtensionSettings({ id })).values;
    },
    setSettings: async (id, values) => {
      const client = modelClientForHost("local");
      if (!client?.getHostExtensionSettings || !client.setHostExtensionSettings)
        throw new Error("Host extension settings RPC is unavailable");
      const { settingsRevision } = await client.getHostExtensionSettings({ id });
      return (
        await client.setHostExtensionSettings({
          id,
          expectedSettingsRevision: settingsRevision,
          values: values as Record<string, never>,
        })
      ).values;
    },
    invokeBackend: async (id, method, params) => {
      const client = modelClientForHost("local");
      if (!client?.invokeHostExtensionBackend)
        throw new Error("Host extension backend RPC is unavailable");
      return (
        await client.invokeHostExtensionBackend({
          id,
          method,
          ...(params !== undefined ? { params: params as never } : {}),
        })
      ).result;
    },
  });
  const api: RendererBindingProbeApi = {
    remoteConnections: (request) => handleRemoteConnectionsRequest(remoteConnections, request),
    currentThreadId() {
      // The app routinely keeps several composer roots connected (hidden leftovers included), so
      // counting connected roots alone never yields exactly one. Pick the single visible root —
      // the conversation the user is looking at; fall back to a single connected root so the
      // one-composer layout behaves exactly as before.
      const connected = connectedComposers();
      if (connected.length === 0) return null;
      if (connected.length === 1 && connected[0]) {
        return threadIdFromComposerModelTarget(connected[0].modelTarget) ?? null;
      }
      const visible = connected.filter(
        (mounted) =>
          !mounted.composer.closest('[hidden], [inert], [aria-hidden="true"]') &&
          mounted.composer.getClientRects().length > 0 &&
          window.getComputedStyle(mounted.composer).visibility === "visible",
      );
      return visible.length === 1 && visible[0]
        ? (threadIdFromComposerModelTarget(visible[0].modelTarget) ?? null)
        : null;
    },
    status() {
      const selections = connectedComposers().map((mounted) => ({
        composerId: mounted.composerId,
        agent: controller.get(mounted.composer).agent,
        phase: controller.get(mounted.composer).phase,
      }));
      return {
        version: 2,
        mountedComposers: selections.length,
        enabledAgents: [...enabledAgents],
        availability: { ...activeHarnessAvailabilityState().availability },
        selections,
        adapter: { ...adapterStatus },
      };
    },
    lockedSelection() {
      const locked = connectedComposers()
        .map((mounted) => ({ mounted, state: controller.get(mounted.composer) }))
        .filter(({ state }) => state.phase === "locked");
      const entry = locked[0];
      if (locked.length !== 1 || !entry) return null;
      const { mounted, state: selection } = entry;
      const model = controller.modelForAgent(mounted.composer, selection.agent);
      const thinkingOptionId =
        selection.agent !== "codex"
          ? controller.thinkingOptionForAgent(mounted.composer, selection.agent)
          : undefined;
      const permissionModeId =
        selection.agent !== "codex"
          ? controller.permissionModeForAgent(mounted.composer, selection.agent)
          : undefined;
      return {
        composerId: selection.composerId,
        agent: selection.agent,
        phase: "locked",
        ...(model ? { model } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(permissionModeId ? { permissionModeId } : {}),
      };
    },
    setAdapter(status, dispose, applyAgent, nextModelControl, nextOpenHandoff, nextCanOpenHandoff) {
      usageNotificationDispose();
      adapterDispose?.();
      adapterDispose = dispose ?? null;
      applyAdapterAgent = applyAgent ?? null;
      openAdapterHandoff = nextOpenHandoff ?? null;
      canOpenAdapterHandoff = nextCanOpenHandoff ?? null;
      modelControl = nextModelControl ?? null;
      adapterStatus = status;
      widgets.refresh();
      treeRelay.reconnect();
      groupsRelay?.reconnect();
      publishConnectionStatus();
      const installedModelControl = modelControl;
      queueMicrotask(() => {
        if (disposed || modelControl !== installedModelControl) return;
        try {
          settingsLifecycle.refresh();
          desktopSurfaces?.refresh();
          void refreshPickerRoles();
          nativeScheduleControls.refresh();
        } catch {
          // Auxiliary settings UI must not affect Agent routing compatibility.
        }
      });
      for (const state of harnessAvailabilityByHost.values()) {
        state.requestGeneration += 1;
        state.request = null;
        state.codexAccounts?.dispose();
        state.unsubscribeInspectionChanged?.();
        if (state.retryTimer !== null) window.clearTimeout(state.retryTimer);
      }
      harnessAvailabilityByHost.clear();
      syncDesktopSurfaceHarnessPlugins();
      nativeDraftWorkspaces.clear();
      activeAvailabilityHostId = "local";
      sidebarAgentIcons.refresh();
      questionAlerts?.refresh();
      void refreshHarnessAvailabilityForHost("local");
      reconcileHarnessAvailabilityHost();
      void loadCodexAccounts();
      for (const mounted of mountedByComposer.values()) mounted.appliedDraftKey = null;
      const connected = connectedComposers();
      if (connected.length === 1) {
        const mounted = connected[0];
        if (mounted) {
          const state = controller.get(mounted.composer);
          if (!threadIdFromComposerModelTarget(mounted.modelTarget)) {
            mounted.hostId = activeModelHostId(mounted.composer);
          }
          if (
            threadIdFromComposerModelTarget(mounted.modelTarget) &&
            mounted.ownershipStatus !== "ready"
          ) {
            void loadThreadOwnership(mounted);
          } else if (state.agent !== "codex") {
            void loadExternalCatalog(mounted);
          } else if (isComposerModelWriteAllowed(mounted.modelTarget)) {
            applyComposerAgent(mounted.composer);
          }
        }
      }
      for (const mounted of mountedByComposer.values()) {
        renderMounted(mounted);
        void refreshCommands(mounted);
        if (controller.get(mounted.composer).agent !== "codex") void refreshDraftUsage(mounted);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      widgets.dispose();
      unbindDesktopExtensions();
      pendingDefaultPreferences.clear();
      customRoleAvatarUrls.clear();
      customRoleAvatarInFlight.clear();
      window.removeEventListener(HARNESS_PREFERENCES_UPDATED_EVENT, onPreferencesChanged);
      questions?.dispose();
      questionAlerts?.dispose();
      usageNotificationDispose();
      adapterDispose?.();
      adapterDispose = null;
      applyAdapterAgent = null;
      openAdapterHandoff = null;
      canOpenAdapterHandoff = null;
      modelControl = null;
      mutationObserver.disconnect();
      disposeReasoningSoftWrap();
      disposeReasoningLiveOutput();
      delegationMention?.dispose();
      skillLibrary.dispose();
      disposeSkillReferences();
      stopSidebarClosures();
      sidebarAgentIcons.dispose();
      sidebarThreadState.dispose();
      nativeScheduleControls.dispose();
      settingsLifecycle.dispose();
      desktopSurfaces?.dispose();
      document.removeEventListener("beforeinput", onBeforeInput, true);
      document.removeEventListener("submit", onSubmit, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("codexhost:draft-prewarm-policy-changed", onHostRouteChange);
      window.removeEventListener("codexhost:draft-workspace", onDraftWorkspace);
      window.removeEventListener("codexhost:renderer-adapter-status", onAdapterStatus);
      window.removeEventListener("focus", onWindowFocus);
      for (const state of harnessAvailabilityByHost.values()) {
        state.requestGeneration += 1;
        state.codexAccounts?.dispose();
        state.unsubscribeInspectionChanged?.();
        if (state.retryTimer !== null) window.clearTimeout(state.retryTimer);
      }
      harnessAvailabilityByHost.clear();
      for (const timer of usageRefreshTimers.values()) window.clearTimeout(timer);
      usageRefreshTimers.clear();
      for (const mounted of mountedByComposer.values()) {
        mounted.usageRequestGeneration += 1;
        usageRefreshAttempts.delete(mounted.composer);
        mounted.codexUsageGate.dispose();
        mounted.codexUsageBanner.dispose();
        mounted.nativeInferenceRoute.dispose();
        disposeComposerAgentControl(mounted.control);
      }
      for (const draftId of draftRoles.keys()) clearDraftRole(["default", draftId]);
      nativeDraftWorkspaces.clear();
      mountedByComposer.clear();
      pendingReplacements.clear();
      connectionListeners.clear();
      connectionDiagnostics = null;
      delete window.__codexhostRendererBindingProbeV1;
    },
  };
  window.__codexhostRendererBindingProbeV1 = api;
  scan();
  return api;
}
import { installRendererNativeScheduleControls } from "./renderer-native-schedule-controls.js";
