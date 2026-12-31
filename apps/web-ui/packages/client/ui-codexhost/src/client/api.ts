/** Thin client for the CodexHost server's `codexhost/*` RPC methods. */
import { getRelayV2Global } from "@deepseek-ai/dsh-client-store";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  DELEGATION_HOST_HARNESSES_METHOD,
  DELEGATION_REMOTE_HOSTS_METHOD,
  RELAY_MIGRATE_TO_V2_METHOD,
  REMOTE_PEERS_METHODS,
} from "@codexhost/shared-contracts/remote-peers";
import {
  CODEX_INSTALLATION_METHOD,
  CODEX_RESET_CREDITS_CONSUME_METHOD,
  DROPPED_FOLDER_RESOLVE_METHOD,
  GITHUB_STAR_ADD_METHOD,
  ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
  ANNUAL_REPORT_PROMPT_GET_METHOD,
  GITHUB_STAR_PROMPT_ACTION_METHOD,
  GITHUB_STAR_PROMPT_GET_METHOD,
  HARNESS_INSTALLATION_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  PROJECTLESS_WORKSPACE_SET_METHOD,
  RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD,
  RELEASE_ANNOUNCEMENT_GET_METHOD,
  VOICE_CONFIG_GET_METHOD,
  VOICE_CONFIG_SET_METHOD,
  VOICE_PREPARE_METHOD,
  VOICE_INPUT_BUTTON_SET_METHOD,
  VOICE_LOCAL_MODEL_STATUS_METHOD,
  VOICE_LOCAL_MODEL_DOWNLOAD_METHOD,
  VOICE_LOCAL_MODEL_CANCEL_METHOD,
  VOICE_LOCAL_MODEL_REMOVE_METHOD,
} from "@codexhost/shared-contracts/constants";
import type {
  AnnualReportPromptGetParams,
  AnnualReportPromptGetResult,
  CodexAccountListResult,
  CodexAccountUsageResult,
  CodexInstallationState,
  CodexInstallationTask,
  CodexResetCreditsConsumeResult,
  DelegationHostHarnessesResult,
  DelegationRemoteHostsResult,
  DroppedFolderResolveParams,
  DroppedFolderResolveResult,
  GitHubStarPromptActionParams,
  GitHubStarPromptState,
  GitHubStarState,
  HarnessAccountInspectResult,
  HarnessAccountSourceListResult,
  HarnessCommandCatalog,
  HarnessInspection,
  HarnessInstallationState,
  HarnessInstallationTask,
  HarnessPluginListResult,
  HarnessSessionImportCandidate,
  HarnessSessionImportResult,
  HarnessSessionImportSourcesResult,
  HarnessSessionListParams,
  HarnessSessionListResult,
  ProjectlessWorkspaceSettings,
  ReleaseAnnouncementGetParams,
  ReleaseAnnouncementGetResult,
  RelayMigrateToV2Params,
  RelayMigrateToV2Result,
  RemotePeerAddParams,
  RemotePeerBindAccountParams,
  RemotePeerBindAccountResult,
  RemotePeerCreateDirResult,
  RemotePeerCreateWorkspaceParams,
  RemotePeerDeleteWorkspaceParams,
  RemotePeerEnableRelayParams,
  RemotePeerEnableRelayResult,
  RemotePeerListDirsResult,
  RemotePeerPairingReport,
  RemotePeerRemoveResult,
  RemotePeerRenameWorkspaceParams,
  RemotePeerSetLocalNameResult,
  RemotePeerSwitchTargetResult,
  RemotePeerSyncLinksParams,
  RemotePeerSyncMeshParams,
  RemotePeerTestParams,
  RemotePeerTestResult,
  RemotePeerUpdateParams,
  RemotePeerUpgradeParams,
  RemotePeerUpgradeResult,
  RemotePeerWorkspaceMutationResult,
  SkillsListResult,
  ThreadCommandExecuteResult,
  ThreadHandoffExpectedGroupMember,
  ThreadHandoffGroupRebindFailure,
  ThreadHandoffInFlightWatch,
  ThreadHandoffMetadata,
  ThreadHandoffReboundGroup,
  ThreadHandoffReboundWatch,
  ThreadHandoffWatchRebindFailure,
  UpdateCheckResult,
  VoiceConfigSnapshot,
  VoiceConfigUpdateParams,
  VoiceLocalModelStatus,
  VoiceStatusResult,
  VoiceTranscribeResult,
  WebAccessRouteKind,
  WebAccessState,
  WebBackgroundState,
  WebFileDiff,
  WebRelaySelfUpdateResult,
  WebRelayState,
  WebRelayV2Node,
  WebTailscaleState,
  WebThreadMarkdownResult,
  WebThreadTreeAttachResult,
  WebThreadTreeDetachResult,
} from "@codexhost/shared-contracts";

import type { RestoredQueuedMessage } from "@deepseek-ai/dsh-client-ui-conversation/client";
import { composerSuggestionsEnabled } from "./composer-suggestions.ts";
import type { DesktopScreenshotProgress } from "./desktop-screenshot.ts";
import type { MobileApnsPreferences } from "./shell-notifications.ts";
import { compactRelaySettings, type WebRelaySetSettings } from "./relay-v2-link.ts";
import {
  parseRemotePeerEditableResult,
  parseRemotePeerListResultWithSsh,
  parseRemotePeerSummaryWithSsh,
  parseSshInstallResult,
  parseSshListConfigHostsResult,
  parseSshTestResult,
  REMOTE_PEER_SSH_METHODS,
  type RemotePeerEditableResult,
  type RemotePeerSshConnectParams,
  type RemotePeerSshRespondAuthParams,
  type RemotePeerSummaryWithSsh,
} from "./ssh-peer-contracts.ts";
import {
  DESKTOP_SCREENSHOT_DISPLAYS_PATH,
  DESKTOP_SCREENSHOT_PATH,
  DESKTOP_SCREENSHOT_TIME_HEADER,
  isDesktopScreenshotError,
  parseDesktopScreenshotDisplaysResponse,
  type DesktopScreenshotDisplay,
} from "@codexhost/shared-contracts/desktop-screenshot";

export type ImportSource = HarnessSessionImportSourcesResult["harnesses"][number];
export type ImportCandidate = HarnessSessionImportCandidate;

/** A failed RPC, keeping the server's error code for callers that treat some codes specially. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details: unknown,
  ) {
    super(message);
  }
}

async function call<T>(
  method: string,
  args: Record<string, unknown>,
  options?: { readonly signal?: AbortSignal; readonly keepalive?: boolean },
): Promise<T> {
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method,
      payload: { args },
    }),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result:
      | { ok: true; value: T }
      | { ok: false; error: { message: string; code: string; details?: unknown } };
  };
  if (!envelope.result.ok) {
    const { message, code, details } = envelope.result.error;
    throw new ApiError(message, code, details);
  }
  return envelope.result.value;
}

export const realtimeVoiceApi = {
  start: (sessionId: string, voiceSessionId: string, sdp: string) =>
    call<{ sdp: string }>("codexhost/realtimeVoice/start", { sessionId, voiceSessionId, sdp }),
  stop: (sessionId: string, voiceSessionId: string) =>
    call("codexhost/realtimeVoice/stop", { sessionId, voiceSessionId }, { keepalive: true }),
};

export class HostRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

const HOST_RPC_DEDUPE_METHODS = new Set<string>([
  "codexhost/update/check",
  GITHUB_STAR_PROMPT_GET_METHOD,
  PROJECTLESS_WORKSPACE_GET_METHOD,
  RELEASE_ANNOUNCEMENT_GET_METHOD,
  "codexhost/account/list",
  "codexhost/account/usage/inspect",
  "codexhost/harness/accounts/sources",
  "codexhost/harness/accounts/inspect",
  "codexhost/harness/plugins/list",
  HARNESS_INSTALLATION_METHOD,
  CODEX_INSTALLATION_METHOD,
]);

interface InFlightHostRpc {
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
  callers: number;
}

const inFlightHostRpcs = new Map<string, InFlightHostRpc>();

function stableHostRpcKey(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableHostRpcKey(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableHostRpcKey(v)}`).join(",")}}`;
}

function hostRpcDedupeKey(method: string, params: Record<string, unknown>): string | null {
  if (!HOST_RPC_DEDUPE_METHODS.has(method)) return null;
  if (params.refresh === true || params.force === true) return null;
  if (
    (method === HARNESS_INSTALLATION_METHOD || method === CODEX_INSTALLATION_METHOD) &&
    params.action !== "check"
  ) {
    return null;
  }
  return `${method}\0${stableHostRpcKey(params)}`;
}

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

async function fetchHostRpc<T>(
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  failureMessage: string,
  priority: "high" | "low" | "auto",
): Promise<T> {
  const init: RequestInit & { priority?: "high" | "low" | "auto" } = {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
    signal,
    // Keep background status/quota/CLI polling below user-driven navigation and script loads on HTTP/1.1.
    priority,
  };
  const response = await fetch("api/ch/v1/rpc", init);
  let reply: {
    result?: T;
    error?: { code?: number; message?: string; data?: unknown };
  } | null = null;
  try {
    reply = (await response.json()) as {
      result?: T;
      error?: { code?: number; message?: string; data?: unknown };
    };
  } catch {
    reply = null;
  }
  if (!response.ok || !reply || reply.error) {
    throw new HostRpcError(
      reply?.error?.message ?? (response.ok ? failureMessage : `HTTP ${String(response.status)}`),
      typeof reply?.error?.code === "number" ? reply.error.code : undefined,
      reply?.error?.data,
    );
  }
  return reply.result as T;
}

async function callHostRpc<T>(
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
  failureMessage: string,
  priority: "high" | "low" | "auto" = "low",
): Promise<T> {
  if (signal.aborted) {
    throw abortReasonOf(signal);
  }
  const dedupeKey = hostRpcDedupeKey(method, params);
  if (dedupeKey === null) {
    return fetchHostRpc<T>(method, params, signal, failureMessage, priority);
  }
  let entry = inFlightHostRpcs.get(dedupeKey);
  if (!entry) {
    const controller = new AbortController();
    const created: InFlightHostRpc = {
      controller,
      promise: Promise.resolve(),
      callers: 0,
    };
    const promise = fetchHostRpc<T>(
      method,
      params,
      controller.signal,
      failureMessage,
      priority,
    ).finally(() => {
      if (inFlightHostRpcs.get(dedupeKey) === created) {
        inFlightHostRpcs.delete(dedupeKey);
      }
    });
    Object.assign(created, { promise });
    entry = created;
    inFlightHostRpcs.set(dedupeKey, entry);
  }
  const active = entry;
  active.callers += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      active.callers -= 1;
      if (active.callers <= 0) {
        if (inFlightHostRpcs.get(dedupeKey) === active) {
          inFlightHostRpcs.delete(dedupeKey);
        }
        active.controller.abort(signal.reason);
      }
      reject(abortReasonOf(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    active.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value as T);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function checkHostUpdate(
  signal: AbortSignal,
  options?: { readonly force?: boolean },
): Promise<UpdateCheckResult> {
  return callHostRpc<UpdateCheckResult>(
    "codexhost/update/check",
    options?.force ? { force: true } : {},
    signal,
    "Update check failed",
  );
}

export const githubStarApi = {
  getPromptState: async (signal: AbortSignal): Promise<GitHubStarPromptState> =>
    callHostRpc<GitHubStarPromptState>(
      GITHUB_STAR_PROMPT_GET_METHOD,
      {},
      signal,
      "GitHub Star status failed",
    ),
  starRepository: async (signal: AbortSignal): Promise<GitHubStarState> =>
    callHostRpc<GitHubStarState>(GITHUB_STAR_ADD_METHOD, {}, signal, "GitHub Star action failed"),
  sendPromptAction: async (
    action: GitHubStarPromptActionParams["action"],
    signal: AbortSignal,
  ): Promise<GitHubStarPromptState> =>
    callHostRpc<GitHubStarPromptState>(
      GITHUB_STAR_PROMPT_ACTION_METHOD,
      { action },
      signal,
      "GitHub Star prompt action failed",
    ),
};

export const projectlessWorkspaceApi = {
  get: async (signal: AbortSignal): Promise<ProjectlessWorkspaceSettings> =>
    callHostRpc<ProjectlessWorkspaceSettings>(
      PROJECTLESS_WORKSPACE_GET_METHOD,
      {},
      signal,
      "Projectless workspace settings failed",
    ),
  set: async (root: string | null, signal: AbortSignal): Promise<ProjectlessWorkspaceSettings> =>
    callHostRpc<ProjectlessWorkspaceSettings>(
      PROJECTLESS_WORKSPACE_SET_METHOD,
      { root },
      signal,
      "Projectless workspace setting could not be saved",
    ),
};

export const opsStripApi = {
  listCodexAccounts: async (signal: AbortSignal): Promise<CodexAccountListResult> =>
    callHostRpc<CodexAccountListResult>(
      "codexhost/account/list",
      {},
      signal,
      "Codex account list failed",
    ),
  refreshCodexAccounts: async (signal: AbortSignal): Promise<CodexAccountListResult> =>
    callHostRpc<CodexAccountListResult>(
      "codexhost/account/refresh",
      {},
      signal,
      "Codex account refresh failed",
    ),
  inspectCodexAccountUsage: async (
    accountId: string,
    signal: AbortSignal,
    refresh?: boolean,
  ): Promise<CodexAccountUsageResult> =>
    callHostRpc<CodexAccountUsageResult>(
      "codexhost/account/usage/inspect",
      refresh ? { accountId, refresh: true } : { accountId },
      signal,
      "Codex account usage inspect failed",
    ),
  consumeCodexResetCredit: async (
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<CodexResetCreditsConsumeResult> =>
    callHostRpc<CodexResetCreditsConsumeResult>(
      CODEX_RESET_CREDITS_CONSUME_METHOD,
      { idempotencyKey },
      signal,
      "Codex reset credit consume failed",
      "high",
    ),
  listHarnessAccountSources: async (signal: AbortSignal): Promise<HarnessAccountSourceListResult> =>
    callHostRpc<HarnessAccountSourceListResult>(
      "codexhost/harness/accounts/sources",
      {},
      signal,
      "Harness account sources failed",
    ),
  inspectHarnessAccount: async (
    harnessId: string,
    signal: AbortSignal,
    refresh?: boolean,
    allowCredentialRefresh?: boolean,
  ): Promise<HarnessAccountInspectResult> =>
    callHostRpc<HarnessAccountInspectResult>(
      "codexhost/harness/accounts/inspect",
      {
        harnessId,
        ...(refresh ? { refresh: true } : {}),
        ...(allowCredentialRefresh === false ? { allowCredentialRefresh: false } : {}),
      },
      signal,
      "Harness account inspect failed",
    ),
  listHarnessPlugins: async (signal: AbortSignal): Promise<HarnessPluginListResult> =>
    callHostRpc<HarnessPluginListResult>(
      "codexhost/harness/plugins/list",
      {},
      signal,
      "Harness plugin list failed",
    ),
  checkHarnessInstallation: async (
    harnessId: string,
    signal: AbortSignal,
  ): Promise<HarnessInstallationState> =>
    callHostRpc<HarnessInstallationState>(
      HARNESS_INSTALLATION_METHOD,
      { harnessId, action: "check" },
      signal,
      "Harness installation check failed",
    ),
  startHarnessUpdate: async (
    harnessId: string,
    confirmedVersion: string | undefined,
    signal: AbortSignal,
  ): Promise<HarnessInstallationTask> =>
    callHostRpc<HarnessInstallationTask>(
      `${HARNESS_INSTALLATION_METHOD}/start`,
      {
        harnessId,
        action: "update",
        ...(confirmedVersion ? { confirmedVersion } : {}),
      },
      signal,
      "Harness update start failed",
      "high",
    ),
  getHarnessUpdateStatus: async (
    taskId: string,
    signal: AbortSignal,
  ): Promise<HarnessInstallationTask> =>
    callHostRpc<HarnessInstallationTask>(
      `${HARNESS_INSTALLATION_METHOD}/status`,
      { taskId },
      signal,
      "Harness update status failed",
      "auto",
    ),
  updateHarnessInstallationDirect: async (
    harnessId: string,
    confirmedVersion: string | undefined,
    signal: AbortSignal,
  ): Promise<HarnessInstallationState> =>
    callHostRpc<HarnessInstallationState>(
      HARNESS_INSTALLATION_METHOD,
      {
        harnessId,
        action: "update",
        ...(confirmedVersion ? { confirmedVersion } : {}),
      },
      signal,
      "Harness update failed",
      "high",
    ),
  checkCodexInstallation: async (signal: AbortSignal): Promise<CodexInstallationState> =>
    callHostRpc<CodexInstallationState>(
      CODEX_INSTALLATION_METHOD,
      { action: "check" },
      signal,
      "Codex installation check failed",
    ),
  startCodexUpdate: async (signal: AbortSignal): Promise<CodexInstallationTask> =>
    callHostRpc<CodexInstallationTask>(
      `${CODEX_INSTALLATION_METHOD}/start`,
      { action: "update" },
      signal,
      "Codex update start failed",
      "high",
    ),
  getCodexUpdateStatus: async (
    taskId: string,
    signal: AbortSignal,
  ): Promise<CodexInstallationTask> =>
    callHostRpc<CodexInstallationTask>(
      `${CODEX_INSTALLATION_METHOD}/status`,
      { taskId },
      signal,
      "Codex update status failed",
      "auto",
    ),
  updateCodexInstallationDirect: async (signal: AbortSignal): Promise<CodexInstallationState> =>
    callHostRpc<CodexInstallationState>(
      CODEX_INSTALLATION_METHOD,
      { action: "update" },
      signal,
      "Codex update failed",
      "high",
    ),
};

export async function getReleaseAnnouncement(
  signal: AbortSignal,
  params: ReleaseAnnouncementGetParams = {},
): Promise<ReleaseAnnouncementGetResult> {
  return callHostRpc<ReleaseAnnouncementGetResult>(
    RELEASE_ANNOUNCEMENT_GET_METHOD,
    params as Record<string, unknown>,
    signal,
    "Release announcement check failed",
    "low",
  );
}

export async function acknowledgeReleaseAnnouncement(version: string) {
  const response = await fetch("api/ch/v1/rpc", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: RELEASE_ANNOUNCEMENT_ACKNOWLEDGE_METHOD,
      params: { version },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const reply = (await response.json()) as {
    error?: { message?: string };
  };
  if (reply.error)
    throw new Error(reply.error.message ?? "Release announcement acknowledge failed");
}

export async function getAnnualReportPrompt(
  signal: AbortSignal,
  params: AnnualReportPromptGetParams = {},
): Promise<AnnualReportPromptGetResult> {
  const response = await fetch("api/ch/v1/rpc", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: ANNUAL_REPORT_PROMPT_GET_METHOD,
      params,
    }),
    signal,
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const reply = (await response.json()) as {
    result?: AnnualReportPromptGetResult;
    error?: { message?: string };
  };
  if (reply.error) throw new Error(reply.error.message ?? "Annual report prompt check failed");
  return reply.result as AnnualReportPromptGetResult;
}

export async function acknowledgeAnnualReportPrompt(year: number): Promise<void> {
  const response = await fetch("api/ch/v1/rpc", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      method: ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
      params: { year },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const reply = (await response.json()) as {
    error?: { message?: string };
  };
  if (reply.error)
    throw new Error(reply.error.message ?? "Annual report prompt acknowledge failed");
}

const voiceStatusListeners = new Set<() => void>();

function notifyVoiceStatusChanged(): void {
  for (const listener of [...voiceStatusListeners]) {
    try {
      listener();
    } catch {
      // Ignore individual subscriber errors.
    }
  }
}

const LOCAL_MODEL_BUSY_STATES = new Set<VoiceLocalModelStatus["state"]>([
  "downloading",
  "cancelling",
  "removing",
]);
const LOCAL_MODEL_POLL_MS = 2_000;
const LOCAL_MODEL_POLL_MAX_TICKS = 900;
const LOCAL_MODEL_POLL_MAX_FAILURES = 10;
/** After repeated poll failures, wait this long before resuming status checks. */
const LOCAL_MODEL_POLL_RESUME_MS = 30_000;
let localModelPollTimer: ReturnType<typeof setInterval> | null = null;
let localModelPollResumeTimer: ReturnType<typeof setTimeout> | null = null;
let localModelPollFailures = 0;
let localModelPollTicks = 0;
/** True while a busy local model task is being watched (even during a paused poll). */
let localModelTracking = false;

function clearLocalModelResumeTimer(): void {
  if (localModelPollResumeTimer !== null) {
    clearTimeout(localModelPollResumeTimer);
    localModelPollResumeTimer = null;
  }
}

/**
 * Stop watching the local model task. Used when the task settles or the page
 * is hidden; a paused poll resumes through the resume timer or `online`.
 */
function stopLocalModelPoll(): void {
  if (localModelPollTimer !== null) {
    clearInterval(localModelPollTimer);
    localModelPollTimer = null;
  }
  clearLocalModelResumeTimer();
  localModelTracking = false;
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", stopLocalModelPoll);
  window.addEventListener("online", () => {
    if (!localModelTracking) return;
    if (localModelPollTimer !== null) {
      localModelPollFailures = 0;
      return;
    }
    clearLocalModelResumeTimer();
    resumeLocalModelTracking();
  });
}

function startLocalModelPoll(): void {
  if (!localModelTracking || localModelPollTimer !== null) return;
  clearLocalModelResumeTimer();
  localModelPollTimer = setInterval(() => {
    localModelPollTicks += 1;
    if (localModelPollTicks > LOCAL_MODEL_POLL_MAX_TICKS) {
      stopLocalModelPoll();
      notifyVoiceStatusChanged();
      return;
    }
    void call<VoiceLocalModelStatus>(VOICE_LOCAL_MODEL_STATUS_METHOD, {}).then(
      (next) => {
        localModelPollFailures = 0;
        if (LOCAL_MODEL_BUSY_STATES.has(next.state)) return;
        stopLocalModelPoll();
        notifyVoiceStatusChanged();
      },
      () => {
        localModelPollFailures += 1;
        if (localModelPollFailures < LOCAL_MODEL_POLL_MAX_FAILURES) return;
        // Keep tracking: pause the fast poll and retry later so a download that
        // settles while the connection is down still refreshes the cached status.
        if (localModelPollTimer !== null) {
          clearInterval(localModelPollTimer);
          localModelPollTimer = null;
        }
        scheduleLocalModelResume();
      },
    );
  }, LOCAL_MODEL_POLL_MS);
}

function scheduleLocalModelResume(): void {
  if (localModelPollResumeTimer !== null || !localModelTracking) return;
  localModelPollResumeTimer = setTimeout(() => {
    localModelPollResumeTimer = null;
    resumeLocalModelTracking();
  }, LOCAL_MODEL_POLL_RESUME_MS);
}

/**
 * Re-check a tracked local model task after a pause or reconnect. The task may
 * have settled while unreachable, so one status call decides whether to keep
 * polling or refresh the cached voice status.
 */
function resumeLocalModelTracking(): void {
  if (localModelPollTimer !== null || !localModelTracking) return;
  void call<VoiceLocalModelStatus>(VOICE_LOCAL_MODEL_STATUS_METHOD, {}).then(
    (next) => {
      localModelPollFailures = 0;
      localModelPollTicks = 0;
      if (!LOCAL_MODEL_BUSY_STATES.has(next.state)) {
        localModelTracking = false;
        clearLocalModelResumeTimer();
        notifyVoiceStatusChanged();
        return;
      }
      startLocalModelPoll();
    },
    () => {
      scheduleLocalModelResume();
    },
  );
}

/**
 * Keep watching a local model task after the settings panel unmounts so the
 * cached voice status refreshes when the download or removal settles.
 */
function trackLocalModel(initial: VoiceLocalModelStatus): VoiceLocalModelStatus {
  if (!LOCAL_MODEL_BUSY_STATES.has(initial.state)) {
    stopLocalModelPoll();
    notifyVoiceStatusChanged();
    return initial;
  }
  localModelTracking = true;
  if (localModelPollTimer === null) {
    localModelPollFailures = 0;
    localModelPollTicks = 0;
    startLocalModelPoll();
  }
  return initial;
}

export const voiceApi = {
  status: async (): Promise<VoiceStatusResult> =>
    call<VoiceStatusResult>("codexhost/voice/status", { includeAudioFormat: true }),
  getConfig: async (): Promise<VoiceConfigSnapshot> =>
    call<VoiceConfigSnapshot>(VOICE_CONFIG_GET_METHOD, {}),
  setInputButtonHidden: async (hidden: boolean): Promise<VoiceConfigSnapshot> => {
    const saved = await call<VoiceConfigSnapshot>(VOICE_INPUT_BUTTON_SET_METHOD, { hidden });
    notifyVoiceStatusChanged();
    return saved;
  },
  localModel: {
    status: async (): Promise<VoiceLocalModelStatus> => {
      const status = await call<VoiceLocalModelStatus>(VOICE_LOCAL_MODEL_STATUS_METHOD, {});
      if (LOCAL_MODEL_BUSY_STATES.has(status.state) && localModelPollTimer === null) {
        trackLocalModel(status);
      }
      return status;
    },
    download: async (): Promise<VoiceLocalModelStatus> =>
      trackLocalModel(await call<VoiceLocalModelStatus>(VOICE_LOCAL_MODEL_DOWNLOAD_METHOD, {})),
    cancel: async (): Promise<VoiceLocalModelStatus> =>
      trackLocalModel(await call<VoiceLocalModelStatus>(VOICE_LOCAL_MODEL_CANCEL_METHOD, {})),
    remove: async (): Promise<VoiceLocalModelStatus> =>
      trackLocalModel(await call<VoiceLocalModelStatus>(VOICE_LOCAL_MODEL_REMOVE_METHOD, {})),
  },
  setConfig: async (input: VoiceConfigUpdateParams): Promise<VoiceConfigSnapshot> => {
    const saved = await call<VoiceConfigSnapshot>(
      VOICE_CONFIG_SET_METHOD,
      input as Record<string, unknown>,
    );
    notifyVoiceStatusChanged();
    return saved;
  },
  subscribeStatusChange: (listener: () => void): (() => void) => {
    voiceStatusListeners.add(listener);
    return () => {
      voiceStatusListeners.delete(listener);
    };
  },
  /** Best effort; transcription works without it. */
  prepare: (): void => {
    void call(VOICE_PREPARE_METHOD, {}).catch(() => undefined);
  },
  transcribe: async (audio: Blob, signal: AbortSignal): Promise<VoiceTranscribeResult> => {
    const response = await fetch("api/voice/transcribe", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": audio.type },
      body: audio,
      signal,
    });
    // Validation failures also return a typed result (e.g. HTTP 413).
    return (await response.json()) as VoiceTranscribeResult;
  },
};

/** Longest wait for response headers: the Host's 15s native capture plus network margin. */
const SCREENSHOT_HEADERS_TIMEOUT_MS = 25_000;
/** Longest silence while the image streams in. */
const SCREENSHOT_STALL_TIMEOUT_MS = 20_000;
/** Capture slots are released a moment after an aborted request closes; retry `busy` briefly. */
const SCREENSHOT_BUSY_RETRIES = 3;
const SCREENSHOT_BUSY_DELAY_MS = 500;

const delay = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });

export const desktopScreenshotApi = {
  listDisplays: async (signal: AbortSignal): Promise<readonly DesktopScreenshotDisplay[]> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await listDisplaysOnce(signal);
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.message === "busy" &&
          attempt < SCREENSHOT_BUSY_RETRIES
        ))
          throw error;
        await delay(SCREENSHOT_BUSY_DELAY_MS, signal);
      }
    }
  },
  capture: async (
    signal: AbortSignal,
    onProgress?: (progress: DesktopScreenshotProgress) => void,
    displayId?: string,
  ) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await captureOnce(signal, onProgress, displayId);
      } catch (error) {
        if (!(
          error instanceof Error &&
          error.message === "busy" &&
          attempt < SCREENSHOT_BUSY_RETRIES
        ))
          throw error;
        await delay(SCREENSHOT_BUSY_DELAY_MS, signal);
      }
    }
  },
};

async function listDisplaysOnce(signal: AbortSignal): Promise<readonly DesktopScreenshotDisplay[]> {
  const link = new AbortController();
  const forward = (): void => link.abort();
  signal.addEventListener("abort", forward, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    link.abort();
  }, SCREENSHOT_HEADERS_TIMEOUT_MS);
  try {
    const response = await fetch(DESKTOP_SCREENSHOT_DISPLAYS_PATH.slice(1), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      signal: link.signal,
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => undefined)) as
        { error?: unknown } | undefined;
      throw new Error(isDesktopScreenshotError(failure?.error) ? failure.error : "unavailable");
    }
    const parsed = parseDesktopScreenshotDisplaysResponse(await response.json().catch(() => null));
    if (parsed === undefined) throw new Error("capture-failed");
    return parsed.displays;
  } catch (error) {
    if (timedOut && !signal.aborted) throw new Error("timeout");
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", forward);
  }
}

/**
 * One capture request with a progress watchdog: a phone link that stalls
 * surfaces as `timeout` instead of an endless spinner.
 */
async function captureOnce(
  signal: AbortSignal,
  onProgress?: (progress: DesktopScreenshotProgress) => void,
  displayId?: string,
) {
  const link = new AbortController();
  const forward = (): void => link.abort();
  signal.addEventListener("abort", forward, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const watch = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      link.abort();
    }, ms);
  };
  try {
    watch(SCREENSHOT_HEADERS_TIMEOUT_MS);
    const response = await fetch(DESKTOP_SCREENSHOT_PATH.slice(1), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      ...(displayId === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ displayId }),
          }),
      signal: link.signal,
    });
    watch(SCREENSHOT_STALL_TIMEOUT_MS);
    if (!response.ok) {
      const failure = (await response.json().catch(() => undefined)) as
        { error?: unknown } | undefined;
      throw new Error(isDesktopScreenshotError(failure?.error) ? failure.error : "unavailable");
    }
    const capturedAt = response.headers.get(DESKTOP_SCREENSHOT_TIME_HEADER);
    if (
      response.headers.get("content-type") !== "image/png" ||
      capturedAt === null ||
      !Number.isFinite(Date.parse(capturedAt))
    )
      throw new Error("capture-failed");
    // Headers arrive only after the Host finished capturing, so everything from
    // here on is transfer time; report it so a slow link reads as progress.
    const length = Number(response.headers.get("content-length"));
    const total = Number.isFinite(length) && length > 0 ? length : undefined;
    onProgress?.({ loaded: 0, total });
    if (response.body === null) return { image: await response.blob(), capturedAt };
    const reader = response.body.getReader();
    const chunks: BlobPart[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      watch(SCREENSHOT_STALL_TIMEOUT_MS);
      chunks.push(value);
      loaded += value.length;
      onProgress?.({ loaded, total });
    }
    return { image: new Blob(chunks, { type: "image/png" }), capturedAt };
  } catch (error) {
    if (timedOut && !signal.aborted) throw new Error("timeout");
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", forward);
  }
}

/** The server's request-trust decision for the current session. */
export async function readWebAccessAuth(
  signal: AbortSignal,
): Promise<{ authenticated: boolean; local: boolean }> {
  const response = await fetch("api/auth/status", {
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (!response.ok) return { authenticated: false, local: false };
  const status = (await response.json()) as { authenticated?: unknown; local?: unknown };
  return {
    authenticated: status.authenticated === true,
    local: status.local === true,
  };
}

/** Whether this session is authenticated from this computer (used for local-only shortcuts). */
export async function isLocalWebAccess(signal: AbortSignal): Promise<boolean> {
  const status = await readWebAccessAuth(signal);
  return status.authenticated && status.local;
}

/**
 * Copy text via the async Clipboard API, falling back to `execCommand` on plain HTTP origins
 * where `navigator.clipboard` is unavailable.
 */
export async function copyText(text: string): Promise<void> {
  if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      if (typeof window !== "undefined" && window.isSecureContext) throw error;
    }
  }
  if (typeof document === "undefined" || document.body === null) {
    throw new Error("Clipboard unavailable");
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  try {
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    if (!document.execCommand("copy")) throw new Error("Clipboard copy rejected");
  } finally {
    textarea.remove();
  }
}

export const accessTokenApi = {
  projectLink: (workspaceId: string, id: string) =>
    call<{ url: string }>("codexhost/projectLink", { workspaceId, id }),
  revokeProjectLink: async (id: string): Promise<void> => {
    await call("codexhost/projectLinkRevoke", { id });
  },
  setProjectLinkRoute: async (route: WebAccessRouteKind | null): Promise<void> => {
    await call("codexhost/projectSharingSet", { route });
  },
  setProjectSharing: async (enabled: boolean): Promise<void> => {
    await call("codexhost/projectSharingSet", { enabled });
  },
  relay: async (enabled: boolean, settings?: WebRelaySetSettings): Promise<WebRelayState> =>
    call<WebRelayState>("codexhost/relaySet", { enabled, ...compactRelaySettings(settings) }),
  probeRelayNodes: async (options?: { force?: boolean }): Promise<WebRelayV2Node[]> =>
    call<WebRelayV2Node[]>("codexhost/relayProbeV2Nodes", options?.force ? { force: true } : {}),
  updateSelfHostedRelay: async (): Promise<WebRelaySelfUpdateResult> =>
    call<WebRelaySelfUpdateResult>("codexhost/relayUpdateSelfHosted", {}),
  migrateToV2: async (params: RelayMigrateToV2Params = {}): Promise<RelayMigrateToV2Result> =>
    call<RelayMigrateToV2Result>(
      RELAY_MIGRATE_TO_V2_METHOD,
      params as unknown as Record<string, unknown>,
    ),
  lan: (enabled: boolean) =>
    call<{ changed: boolean; restarting?: boolean }>("codexhost/lanSet", { enabled }),
  autostart: async (enabled: boolean): Promise<WebBackgroundState["autostart"]> =>
    call<WebBackgroundState["autostart"]>("codexhost/autostartSet", { enabled }),
  serve: async (enabled: boolean): Promise<{ state: WebTailscaleState; error?: string }> =>
    call<{ state: WebTailscaleState; error?: string }>("codexhost/tailscaleServeSet", { enabled }),
  get: async (): Promise<WebAccessState> =>
    call<WebAccessState>("codexhost/accessTokenGet", { includeProjectLinkRoute: true }),
  activeRoutes: (signal: AbortSignal) =>
    call<WebAccessRouteKind[]>("codexhost/accessRoutesGet", {}, { signal }),
  regenerate: async (): Promise<WebAccessState> => {
    const next = await call<WebAccessState>("codexhost/accessTokenRegenerate", {
      includeProjectLinkRoute: true,
    });
    const relayV2 = getRelayV2Global();
    if (
      typeof next.secret === "string" &&
      next.secret.length > 0 &&
      typeof relayV2?.updateCurrentHostKey === "function"
    ) {
      try {
        await relayV2.updateCurrentHostKey(next.secret);
      } catch {
        // Best-effort sync so rotated token state still propagates to the UI.
      }
    }
    return next;
  },
};

export const pushApi = {
  config: (endpoint?: string) =>
    call<{ publicKey: string; subscriptions: number; muteChildSessions: boolean }>(
      "codexhost/pushConfig",
      { endpoint },
    ),
  subscribe: (subscription: PushSubscriptionJSON, muteChildSessions?: boolean) =>
    call<{ subscribed: boolean }>("codexhost/pushSubscribe", {
      muteChildSessions,
      subscription,
      userAgent: navigator.userAgent,
    }),
  unsubscribe: (endpoint: string) =>
    call<{ subscribed: boolean }>("codexhost/pushUnsubscribe", { endpoint }),
  test: (endpoint: string) => call<{ sent: number }>("codexhost/pushTest", { endpoint }),
};

export const apnsApi = {
  register: (payload: {
    deviceId: string;
    alertToken?: string;
    pushToStartToken?: string;
    activityToken?: string;
    environment: "production" | "sandbox";
    gatewayUrl?: string;
    preferences: MobileApnsPreferences;
  }) =>
    call<{ registered: true; devices: number; hostId?: string }>("codexhost/apnsRegister", payload),
  unregister: (deviceId: string) =>
    call<{ registered: false; devices: number }>("codexhost/apnsUnregister", { deviceId }),
  test: (deviceId: string) =>
    call<{ sent: number; reason?: string }>("codexhost/apnsTest", { deviceId }),
};

export const importApi = {
  sources: async (): Promise<HarnessSessionImportSourcesResult> =>
    call<HarnessSessionImportSourcesResult>("codexhost/importSources", {}),
  candidates: async (request: HarnessSessionListParams): Promise<HarnessSessionListResult> =>
    call<HarnessSessionListResult>("codexhost/importCandidates", { request }),
  importSession: async (
    harnessId: string,
    nativeSessionId: string,
  ): Promise<HarnessSessionImportResult> =>
    call<HarnessSessionImportResult>("codexhost/import", {
      request: { harnessId, nativeSessionId },
    }),
};

export const interruptedTurnResumeApi = {
  async resume(sessionId: string, turnId: string): Promise<void> {
    await call("codexhost/resumeInterruptedTurn", { sessionId, turnId });
  },
};

/** Cumulative file diffs are scoped to one displayed Session and Turn. */
export const turnDiffsApi = {
  read: async (sessionId: string, turn: number, path?: string): Promise<WebFileDiff[]> =>
    (
      await call<{ diffs: WebFileDiff[] }>("codexhost/turnDiffs", {
        request: { sessionId, turn, ...(path === undefined ? {} : { path }) },
      })
    ).diffs,
};

/** Full chronological conversation transcript formatted as Markdown for clipboard export. */
export const threadMarkdownApi = {
  read: (sessionId: string): Promise<WebThreadMarkdownResult> =>
    call<WebThreadMarkdownResult>("codexhost/threadMarkdown", {
      request: { sessionId },
    }),
};

/** Attach or detach a Thread's parent in the sidebar tree. */
export const threadTreeApi = {
  attachParent: (sessionId: string, parentSessionId: string): Promise<WebThreadTreeAttachResult> =>
    call<WebThreadTreeAttachResult>("codexhost/attachThreadParent", {
      request: { sessionId, parentSessionId },
    }),
  detachParent: (sessionId: string): Promise<WebThreadTreeDetachResult> =>
    call<WebThreadTreeDetachResult>("codexhost/detachThreadParent", {
      request: { sessionId },
    }),
};

/** Edits address a displayed occurrence; the gateway resolves its native identity. */
export const sentMessageEditApi = {
  send: (sessionId: string, atSeq: number, text: string) =>
    call<{ status: "accepted" | "rejected" | "unconfirmed" | "reverted"; message?: string }>(
      "codexhost/editMessage",
      {
        request: { sessionId, atSeq, text, composerSuggestions: composerSuggestionsEnabled() },
      },
    ),
};

/** In-place rewind withdraws the target Turn (and later Turns) and returns its text for composer refill. */
export const messageRewindApi = {
  rewind: (sessionId: string, atSeq: number, rangeId: string) =>
    call<{
      status: "rewound" | "rejected" | "unconfirmed";
      reason?: "rangeChanged";
      text?: string;
      rpcId?: string;
      interrupted?: boolean;
      turnsRemoved?: number;
      message?: string;
    }>("codexhost/rewindMessage", { request: { sessionId, atSeq, rangeId } }),
};

/** Cross-Harness context handoff: creates a new target Thread with packaged context. */
export const handoffApi = {
  history: (sessionId: string, beforeTurn?: number) =>
    call<import("@codexhost/shared-contracts").ThreadHandoffHistoryPage>(
      "session/handoff/history",
      { request: { sessionId, ...(beforeTurn === undefined ? {} : { beforeTurn }) } },
    ),
  handoff: (request: {
    sessionId: string;
    atSeq?: number;
    targetHarnessId: string;
    targetModel?: string;
    targetThinkingOptionId?: string;
    targetRoleSlug?: string;
    rebindGroupMembers?: boolean;
    rebindWatches?: boolean;
    expectedGroupMember?: ThreadHandoffExpectedGroupMember;
  }) =>
    call<{
      sessionId: string;
      handoff: ThreadHandoffMetadata;
      reboundGroups?: ThreadHandoffReboundGroup[];
      groupRebindFailures?: ThreadHandoffGroupRebindFailure[];
      reboundWatches?: ThreadHandoffReboundWatch[];
      inFlightWatches?: ThreadHandoffInFlightWatch[];
      watchRebindFailures?: ThreadHandoffWatchRebindFailure[];
    }>("session/handoff", {
      request,
    }),
};

/** Mutates admitted queue entries by their stable host IDs. */
export const queueMessageEditApi = {
  takeForEdit: (sessionId: string, itemId: string, revision: string) =>
    call<RestoredQueuedMessage>("codexhost/editQueueItem", {
      request: { sessionId, itemId, revision },
    }),
  reorder: async (sessionId: string, itemIds: readonly string[]) => {
    await call("codexhost/reorderQueue", { request: { sessionId, itemIds } });
  },
};

/** Locate a folder dropped onto the composer on the Host running this Web server. */
export const droppedFolderApi = {
  resolve: async (request: DroppedFolderResolveParams): Promise<DroppedFolderResolveResult> =>
    call<DroppedFolderResolveResult>(DROPPED_FOLDER_RESOLVE_METHOD, {
      request,
    }),
};

export const skillLibraryApi = {
  list: async (sessionId: string): Promise<SkillsListResult> =>
    call<SkillsListResult>("codexhost/skills/list", { sessionId }),
};

/** A Thread's native catalog, or a draft's read-only catalog for its selected Harness and workspace. */
export const harnessCommandApi = {
  inspect: (sessionId: string) =>
    call<HarnessCommandCatalog>("codexhost/threadCommands", {
      request: { sessionId },
    }),
  execute: (sessionId: string, commandId: string) =>
    call<ThreadCommandExecuteResult>("codexhost/executeThreadCommand", {
      request: { sessionId, commandId },
    }),
};

function parseRemotePeerResult(value: unknown): { peer: RemotePeerSummaryWithSsh } {
  const candidate =
    value !== null && typeof value === "object" && "peer" in value
      ? (value as { peer: unknown }).peer
      : value;
  return { peer: parseRemotePeerSummaryWithSsh(candidate) };
}

function parseRemotePeerAddResult(value: unknown): {
  peer: RemotePeerSummaryWithSsh;
  pairing?: RemotePeerPairingReport;
} {
  const { peer } = parseRemotePeerResult(value);
  const rawPairing =
    value !== null && typeof value === "object" && "pairing" in value
      ? (value as { pairing?: RemotePeerPairingReport }).pairing
      : undefined;
  return rawPairing === undefined ? { peer } : { peer, pairing: rawPairing };
}

export type RemotePeerAvailabilityListener = (
  availability: readonly (readonly [string, boolean])[],
  options?: { readonly retryUnavailable?: boolean },
) => void;

let remotePeerAvailabilityListener: RemotePeerAvailabilityListener | undefined;
let remotePeersListRequestSeq = 0;
let remotePeersListAppliedSeq = 0;
let remotePeersRetryUnavailableMinSeq = 0;

/** Register the listener that syncs peer connectivity snapshots returned by `remotePeersApi.list()`. */
export function setRemotePeerAvailabilityListener(
  listener: RemotePeerAvailabilityListener | undefined,
): () => void {
  remotePeerAvailabilityListener = listener;
  return () => {
    if (remotePeerAvailabilityListener === listener) {
      remotePeerAvailabilityListener = undefined;
    }
  };
}

export const remotePeersApi = {
  list: async (options?: { refreshLatest?: boolean; retryUnavailable?: boolean }) => {
    const requestSeq = (remotePeersListRequestSeq += 1);
    if (options?.retryUnavailable && requestSeq > remotePeersRetryUnavailableMinSeq) {
      remotePeersRetryUnavailableMinSeq = requestSeq;
    }
    let result: ReturnType<typeof parseRemotePeerListResultWithSsh>;
    try {
      result = parseRemotePeerListResultWithSsh(
        await call<unknown>(
          REMOTE_PEERS_METHODS.list,
          options?.refreshLatest ? { refreshLatest: true } : {},
        ),
      );
    } catch (error) {
      if (remotePeersRetryUnavailableMinSeq === requestSeq) {
        remotePeersRetryUnavailableMinSeq = 0;
      }
      throw error;
    }
    if (requestSeq > remotePeersListAppliedSeq) {
      remotePeersListAppliedSeq = requestSeq;
      const retryUnavailable =
        remotePeersRetryUnavailableMinSeq > 0 && requestSeq >= remotePeersRetryUnavailableMinSeq;
      if (retryUnavailable) {
        remotePeersRetryUnavailableMinSeq = 0;
      }
      remotePeerAvailabilityListener?.(
        result.peers.map(
          (peer) => [peer.peerId, peer.enabled && peer.state === "connected"] as const,
        ),
        retryUnavailable ? { retryUnavailable: true } : undefined,
      );
    }
    return result;
  },
  getEditable: async (peerId: string): Promise<RemotePeerEditableResult> =>
    parseRemotePeerEditableResult(
      await call<unknown>(REMOTE_PEERS_METHODS.getEditable, { peerId }),
    ),
  setLocalName: async (name: string | null): Promise<RemotePeerSetLocalNameResult> =>
    call<RemotePeerSetLocalNameResult>(REMOTE_PEERS_METHODS.setLocalName, { name }),
  switchTarget: async (
    peerId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<RemotePeerSwitchTargetResult> =>
    call<RemotePeerSwitchTargetResult>(REMOTE_PEERS_METHODS.switchTarget, { peerId }, options),
  upgrade: async (input: RemotePeerUpgradeParams): Promise<RemotePeerUpgradeResult> =>
    call<RemotePeerUpgradeResult>(
      REMOTE_PEERS_METHODS.upgrade,
      input as unknown as Record<string, unknown>,
    ),
  add: async (input: RemotePeerAddParams) =>
    parseRemotePeerAddResult(await call<unknown>(REMOTE_PEERS_METHODS.add, input)),
  update: async (input: RemotePeerUpdateParams) =>
    parseRemotePeerResult(await call<unknown>(REMOTE_PEERS_METHODS.update, input)),
  remove: async (peerId: string): Promise<RemotePeerRemoveResult> =>
    call<RemotePeerRemoveResult>(REMOTE_PEERS_METHODS.remove, { peerId }),
  reconnect: async (peerId: string) =>
    parseRemotePeerResult(await call<unknown>(REMOTE_PEERS_METHODS.reconnect, { peerId })),
  test: async (input: RemotePeerTestParams): Promise<RemotePeerTestResult> =>
    call<RemotePeerTestResult>(REMOTE_PEERS_METHODS.test, input),
  syncMesh: async (input: RemotePeerSyncMeshParams): Promise<RemotePeerPairingReport> =>
    call<RemotePeerPairingReport>(REMOTE_PEERS_METHODS.syncMesh, input),
  syncLinks: async (input: RemotePeerSyncLinksParams): Promise<RemotePeerPairingReport> =>
    call<RemotePeerPairingReport>(REMOTE_PEERS_METHODS.syncLinks, input),
  enableRelay: async (input: RemotePeerEnableRelayParams): Promise<RemotePeerEnableRelayResult> =>
    call<RemotePeerEnableRelayResult>(REMOTE_PEERS_METHODS.enableRelay, input),
  bindAccount: async (
    input: RemotePeerBindAccountParams,
    signal?: AbortSignal,
  ): Promise<RemotePeerBindAccountResult> => {
    const timeout = AbortSignal.timeout(60_000);
    return call<RemotePeerBindAccountResult>(REMOTE_PEERS_METHODS.bindAccount, input, {
      keepalive: input.action === "cancel",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  },
  listSshConfigHosts: async () =>
    parseSshListConfigHostsResult(await call<unknown>(REMOTE_PEER_SSH_METHODS.listConfigHosts, {})),
  testSsh: async (input: RemotePeerSshConnectParams) =>
    parseSshTestResult(
      await call<unknown>(
        REMOTE_PEER_SSH_METHODS.test,
        input as unknown as Record<string, unknown>,
      ),
    ),
  addSsh: async (input: RemotePeerSshConnectParams) =>
    parseRemotePeerResult(
      await call<unknown>(REMOTE_PEER_SSH_METHODS.add, input as unknown as Record<string, unknown>),
    ),
  installSsh: async (input: RemotePeerSshConnectParams) =>
    parseSshInstallResult(
      await call<unknown>(
        REMOTE_PEER_SSH_METHODS.install,
        input as unknown as Record<string, unknown>,
      ),
    ),
  respondSshAuth: async (input: RemotePeerSshRespondAuthParams) => {
    await call<unknown>(
      REMOTE_PEER_SSH_METHODS.respondAuth,
      input as unknown as Record<string, unknown>,
    );
  },
  listDirs: async (peerId: string, path?: string): Promise<RemotePeerListDirsResult> =>
    call<RemotePeerListDirsResult>(
      REMOTE_PEERS_METHODS.listDirs,
      path === undefined ? { peerId } : { peerId, path },
    ),
  createDir: async (
    peerId: string,
    parentPath: string,
    name: string,
  ): Promise<RemotePeerCreateDirResult> =>
    call<RemotePeerCreateDirResult>(REMOTE_PEERS_METHODS.createDir, { peerId, parentPath, name }),
  createWorkspace: async (
    input: RemotePeerCreateWorkspaceParams,
  ): Promise<RemotePeerWorkspaceMutationResult> =>
    call<RemotePeerWorkspaceMutationResult>(REMOTE_PEERS_METHODS.createWorkspace, input),
  renameWorkspace: async (
    input: RemotePeerRenameWorkspaceParams,
  ): Promise<RemotePeerWorkspaceMutationResult> =>
    call<RemotePeerWorkspaceMutationResult>(REMOTE_PEERS_METHODS.renameWorkspace, input),
  deleteWorkspace: async (
    input: RemotePeerDeleteWorkspaceParams,
  ): Promise<RemotePeerWorkspaceMutationResult> =>
    call<RemotePeerWorkspaceMutationResult>(REMOTE_PEERS_METHODS.deleteWorkspace, input),
};

export const harnessInspectApi = {
  inspect: async (params: {
    harnessId: string;
    cwd?: string;
    hostId?: string;
    refresh?: boolean;
  }): Promise<HarnessInspection> =>
    call<HarnessInspection>("codexhost/harness/inspect", {
      harnessId: params.harnessId,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.hostId && params.hostId !== "local" ? { hostId: params.hostId } : {}),
      ...(params.refresh ? { refresh: true } : {}),
    }),
};

export const remoteDelegationApi = {
  remoteHosts: async (sessionHostId?: string): Promise<DelegationRemoteHostsResult> =>
    call<DelegationRemoteHostsResult>(DELEGATION_REMOTE_HOSTS_METHOD, {
      request: sessionHostId ? { sessionHostId } : {},
    }),
  hostHarnesses: async (hostId: string): Promise<DelegationHostHarnessesResult> =>
    call<DelegationHostHarnessesResult>(DELEGATION_HOST_HARNESSES_METHOD, {
      request: { hostId },
    }),
};
