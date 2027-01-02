/** Wave 2, 3, and 4 RPC wrappers: UI Card promote, annotations, workspace sync, and sharing. */
import {
  ARTIFACTS_AGENT_POLICY_APPLY_METHOD,
  ARTIFACTS_AGENT_POLICY_SCAN_METHOD,
  ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_DELETE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  ARTIFACTS_COMMENTS_REPLY_METHOD,
  ARTIFACTS_COMMENTS_RESOLVE_METHOD,
  ARTIFACTS_COMMENTS_UPDATE_DRAFT_METHOD,
  ARTIFACTS_IMPORT_WORKSPACE_BATCH_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
  ARTIFACTS_SCAN_SESSIONS_METHOD,
  ARTIFACTS_SHARE_LIST_METHOD,
  ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACTS_SHARE_REVOKE_METHOD,
  ARTIFACTS_SHARE_STATUS_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
  ARTIFACTS_SHARE_UPDATE_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  type ArtifactAgentPolicyApplyResult,
  type ArtifactAgentPolicyScanResult,
  type ArtifactCommentAnchor,
  type ArtifactCommentRecord,
  type ArtifactCommentStatus,
  type ArtifactCommentTargetScope,
  type ArtifactCommentsListResult,
  type ArtifactDetail,
  type ArtifactImportBatchItem,
  type ArtifactImportWorkspaceBatchResult,
  type ArtifactListBySourceUiCardsResult,
  type ArtifactPolicyAgentId,
  type ArtifactPromoteFromUiCardResult,
  type ArtifactScanSessionsResult,
  type ArtifactShareAccessMode,
  type ArtifactShareOfficialProfile,
  type ArtifactShareProvider,
  type ArtifactShareProviderConfigSummary,
  type ArtifactSharePublishResult,
  type ArtifactShareRecord,
  type ArtifactShareStatusResult,
  type ArtifactShareTtlDays,
  type ArtifactWorkspaceSyncAction,
  type ArtifactWorkspaceSyncResult,
} from "@codexhost/shared-contracts/artifacts";
import { callArtifactsRpc, normalizeHostId } from "./artifacts-api.ts";

/* ==================== Manual User Creation ==================== */

export const ARTIFACTS_CREATE_USER_METHOD = "codexhost/artifacts/createUser";

export const DEFAULT_BLANK_MARKDOWN_CONTENT = "# 未命名文档\n\n";

export const DEFAULT_BLANK_EXCALIDRAW_CONTENT =
  '{"type":"excalidraw","version":2,"source":"codexhost","elements":[],"appState":{"viewBackgroundColor":"#ffffff","currentItemFontFamily":2,"currentItemRoughness":1},"files":{}}';

export interface CreateUserArtifactParams {
  readonly kind: "document" | "diagram";
  readonly title: string;
  readonly entryPath?: string | undefined;
  readonly content: string;
  readonly projectPath?: string | null | undefined;
  readonly note?: string | undefined;
}

export interface CreateUserArtifactOptions {
  readonly hostId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export async function createUserArtifact(
  params: CreateUserArtifactParams,
  options?: CreateUserArtifactOptions,
): Promise<ArtifactDetail> {
  const hostId = normalizeHostId(options?.hostId);
  const entryPath = params.entryPath?.trim();
  const note = params.note?.trim();
  const projectPath =
    typeof params.projectPath === "string" ? params.projectPath.trim() : params.projectPath;
  return callArtifactsRpc<ArtifactDetail>(
    ARTIFACTS_CREATE_USER_METHOD,
    {
      kind: params.kind,
      title: params.title.trim(),
      ...(entryPath !== undefined && entryPath.length > 0 ? { entryPath } : {}),
      content: params.content,
      ...(projectPath !== undefined && projectPath !== "" ? { projectPath } : {}),
      ...(note !== undefined && note.length > 0 ? { note } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

/* ==================== Wave 2: HTML UI Card Promote ==================== */

export async function promoteFromUiCard(
  params: {
    readonly cardId: string;
    readonly title?: string | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactPromoteFromUiCardResult> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<ArtifactPromoteFromUiCardResult>(
    ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
    {
      cardId: params.cardId,
      ...(params.title !== undefined && params.title.trim().length > 0
        ? { title: params.title.trim() }
        : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function listArtifactsBySourceUiCards(
  cardIds: readonly string[],
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<ArtifactListBySourceUiCardsResult> {
  if (cardIds.length === 0) return { items: {} };
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<ArtifactListBySourceUiCardsResult>(
    ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
    {
      cardIds: [...cardIds],
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

/* ==================== Wave 3: Comments / Annotations ==================== */

export async function listArtifactComments(
  params: {
    readonly artifactId?: string | undefined;
    readonly status?: ArtifactCommentStatus | undefined;
    readonly targetScope?: ArtifactCommentTargetScope | undefined;
    readonly includeResolved?: boolean | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactCommentsListResult> {
  const hostId = normalizeHostId(params.hostId ?? params.targetScope?.hostId);
  return callArtifactsRpc<ArtifactCommentsListResult>(
    ARTIFACTS_COMMENTS_LIST_METHOD,
    {
      ...(params.artifactId !== undefined ? { artifactId: params.artifactId } : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
      ...(params.targetScope !== undefined
        ? {
            scopeKind: params.targetScope.scopeKind,
            ...(params.targetScope.threadId !== undefined
              ? { threadId: params.targetScope.threadId }
              : {}),
            ...(params.targetScope.roomId !== undefined
              ? { roomId: params.targetScope.roomId }
              : {}),
          }
        : {}),
      ...(params.includeResolved !== undefined ? { includeResolved: params.includeResolved } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function createArtifactCommentDraft(
  params: {
    readonly artifactId: string;
    readonly anchorVersion: number;
    readonly anchor: ArtifactCommentAnchor;
    readonly body: string;
    readonly targetScope?: ArtifactCommentTargetScope | null | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactCommentRecord> {
  const hostId = normalizeHostId(params.hostId);
  const raw = await callArtifactsRpc<{ comment?: ArtifactCommentRecord } | ArtifactCommentRecord>(
    ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
    {
      artifactId: params.artifactId,
      anchorVersion: params.anchorVersion,
      anchor: params.anchor,
      body: params.body,
      ...(params.targetScope !== undefined ? { targetScope: params.targetScope } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
  return "comment" in raw && raw.comment !== undefined
    ? raw.comment
    : (raw as ArtifactCommentRecord);
}

export async function updateArtifactCommentDraft(
  params: {
    readonly commentId: string;
    readonly body: string;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactCommentRecord> {
  const hostId = normalizeHostId(params.hostId);
  const raw = await callArtifactsRpc<{ comment?: ArtifactCommentRecord } | ArtifactCommentRecord>(
    ARTIFACTS_COMMENTS_UPDATE_DRAFT_METHOD,
    {
      commentId: params.commentId,
      body: params.body,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
  return "comment" in raw && raw.comment !== undefined
    ? raw.comment
    : (raw as ArtifactCommentRecord);
}

export async function deleteArtifactCommentDraft(
  commentId: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<{ readonly deleted: boolean }> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<{ readonly deleted: boolean }>(
    ARTIFACTS_COMMENTS_DELETE_DRAFT_METHOD,
    {
      commentId,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function markArtifactCommentsSent(
  params: {
    readonly commentIds: readonly string[];
    readonly targetScope?: ArtifactCommentTargetScope | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<{ readonly comments: readonly ArtifactCommentRecord[] }> {
  if (params.commentIds.length === 0) return { comments: [] };
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<{ readonly comments: readonly ArtifactCommentRecord[] }>(
    ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
    {
      commentIds: [...params.commentIds],
      ...(params.targetScope !== undefined ? { targetScope: params.targetScope } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function replyArtifactComment(
  params: {
    readonly commentId: string;
    readonly body: string;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactCommentRecord> {
  const hostId = normalizeHostId(params.hostId);
  const raw = await callArtifactsRpc<{ comment?: ArtifactCommentRecord } | ArtifactCommentRecord>(
    ARTIFACTS_COMMENTS_REPLY_METHOD,
    {
      commentId: params.commentId,
      body: params.body,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
  return "comment" in raw && raw.comment !== undefined
    ? raw.comment
    : (raw as ArtifactCommentRecord);
}

export async function resolveArtifactComment(
  params: {
    readonly commentId: string;
    readonly resolved: boolean;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactCommentRecord> {
  const hostId = normalizeHostId(params.hostId);
  const raw = await callArtifactsRpc<{ comment?: ArtifactCommentRecord } | ArtifactCommentRecord>(
    ARTIFACTS_COMMENTS_RESOLVE_METHOD,
    {
      commentId: params.commentId,
      resolved: params.resolved,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
  return "comment" in raw && raw.comment !== undefined
    ? raw.comment
    : (raw as ArtifactCommentRecord);
}

/* ==================== Wave 3: Workspace .md Sync ==================== */

export async function syncArtifactWorkspace(
  params: {
    readonly artifactId: string;
    readonly action: ArtifactWorkspaceSyncAction;
    readonly path?: string | undefined;
    readonly relPath?: string | undefined;
    readonly baseVersion?: number | undefined;
    readonly expectedDiskSha256?: string | null | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactWorkspaceSyncResult> {
  const hostId = normalizeHostId(params.hostId);
  const relPath = params.relPath ?? params.path;
  return callArtifactsRpc<ArtifactWorkspaceSyncResult>(
    ARTIFACTS_WORKSPACE_SYNC_METHOD,
    {
      artifactId: params.artifactId,
      action: params.action,
      ...(relPath !== undefined ? { relPath } : {}),
      ...(params.baseVersion !== undefined ? { baseVersion: params.baseVersion } : {}),
      ...(params.expectedDiskSha256 !== undefined
        ? { expectedDiskSha256: params.expectedDiskSha256 }
        : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

/* ==================== Wave 4: Online Sharing ==================== */

export async function getArtifactShareStatus(
  params?: { readonly artifactId?: string | undefined; readonly hostId?: string | undefined },
  signal?: AbortSignal,
): Promise<ArtifactShareStatusResult> {
  const hostId = normalizeHostId(params?.hostId);
  return callArtifactsRpc<ArtifactShareStatusResult>(
    ARTIFACTS_SHARE_STATUS_METHOD,
    {
      ...(params?.artifactId !== undefined ? { artifactId: params.artifactId } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function listArtifactShares(
  params?: {
    readonly artifactId?: string | undefined;
    readonly includeDeletedArtifacts?: boolean | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<{ readonly shares: readonly ArtifactShareRecord[] }> {
  const hostId = normalizeHostId(params?.hostId);
  return callArtifactsRpc<{ readonly shares: readonly ArtifactShareRecord[] }>(
    ARTIFACTS_SHARE_LIST_METHOD,
    {
      ...(params?.artifactId !== undefined ? { artifactId: params.artifactId } : {}),
      ...(params?.includeDeletedArtifacts !== undefined
        ? { includeDeletedArtifacts: params.includeDeletedArtifacts }
        : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function publishArtifactShare(
  params: {
    readonly artifactId: string;
    readonly version: number;
    readonly provider: ArtifactShareProvider;
    readonly accessMode?: ArtifactShareAccessMode | undefined;
    readonly accessCode?: string | undefined;
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
    readonly customSubdomain?: string | null | undefined;
    readonly customPath?: string | null | undefined;
    readonly renderedSvg?: string | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactSharePublishResult> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<ArtifactSharePublishResult>(
    ARTIFACTS_SHARE_PUBLISH_METHOD,
    {
      artifactId: params.artifactId,
      version: params.version,
      provider: params.provider,
      ...(params.accessMode !== undefined ? { accessMode: params.accessMode } : {}),
      ...(params.accessCode !== undefined ? { accessCode: params.accessCode } : {}),
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
      ...(params.customSubdomain !== undefined ? { customSubdomain: params.customSubdomain } : {}),
      ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
      ...(params.renderedSvg !== undefined ? { renderedSvg: params.renderedSvg } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function updateArtifactShare(
  params: {
    readonly artifactId: string;
    readonly version: number;
    readonly provider: ArtifactShareProvider;
    readonly remoteRef: string;
    readonly accessMode?: ArtifactShareAccessMode | undefined;
    readonly accessCode?: string | undefined;
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
    readonly resetAccessCode?: boolean | undefined;
    readonly customSubdomain?: string | null | undefined;
    readonly customPath?: string | null | undefined;
    readonly renderedSvg?: string | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactSharePublishResult> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<ArtifactSharePublishResult>(
    ARTIFACTS_SHARE_UPDATE_METHOD,
    {
      artifactId: params.artifactId,
      version: params.version,
      provider: params.provider,
      remoteRef: params.remoteRef,
      ...(params.accessMode !== undefined ? { accessMode: params.accessMode } : {}),
      ...(params.accessCode !== undefined ? { accessCode: params.accessCode } : {}),
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
      ...(params.resetAccessCode !== undefined ? { resetAccessCode: params.resetAccessCode } : {}),
      ...(params.customSubdomain !== undefined ? { customSubdomain: params.customSubdomain } : {}),
      ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
      ...(params.renderedSvg !== undefined ? { renderedSvg: params.renderedSvg } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

function unwrapOfficialProfile(raw: unknown): ArtifactShareOfficialProfile | null {
  const candidate =
    typeof raw === "object" && raw !== null && "profile" in raw
      ? (raw as { profile?: unknown }).profile
      : raw;
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  if (
    !Array.isArray(record.subdomains) ||
    typeof record.maxSubdomains !== "number" ||
    typeof record.activeShares !== "number" ||
    typeof record.maxShares !== "number" ||
    typeof record.usedBytes !== "number" ||
    typeof record.quotaBytes !== "number" ||
    typeof record.baseDomain !== "string"
  ) {
    return null;
  }
  return candidate as ArtifactShareOfficialProfile;
}

export async function getOfficialShareProfile(
  signal?: AbortSignal,
): Promise<ArtifactShareOfficialProfile> {
  const raw = await callArtifactsRpc<unknown>(ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD, {}, signal);
  const profile = unwrapOfficialProfile(raw);
  if (profile === null) {
    throw new Error("Invalid official share profile response.");
  }
  return profile;
}

export async function claimOfficialShareSubdomain(
  subdomain: string,
  signal?: AbortSignal,
): Promise<ArtifactShareOfficialProfile | null> {
  const raw = await callArtifactsRpc<unknown>(
    ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
    { subdomain: subdomain.trim().toLowerCase() },
    signal,
  );
  return unwrapOfficialProfile(raw);
}

export async function releaseOfficialShareSubdomain(
  subdomain: string,
  signal?: AbortSignal,
): Promise<ArtifactShareOfficialProfile | null> {
  const raw = await callArtifactsRpc<unknown>(
    ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
    { subdomain: subdomain.trim().toLowerCase() },
    signal,
  );
  return unwrapOfficialProfile(raw);
}

export async function revokeArtifactShare(
  params: {
    readonly artifactId: string;
    readonly provider: ArtifactShareProvider;
    readonly remoteRef: string;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<{ readonly revoked: boolean }> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<{ readonly revoked: boolean }>(
    ARTIFACTS_SHARE_REVOKE_METHOD,
    {
      artifactId: params.artifactId,
      provider: params.provider,
      remoteRef: params.remoteRef,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function getShareProviderConfig(
  signal?: AbortSignal,
): Promise<ArtifactShareProviderConfigSummary> {
  return callArtifactsRpc<ArtifactShareProviderConfigSummary>(
    ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD,
    {},
    signal,
  );
}

export async function setShareProviderConfig(
  params: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly subdomain?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactShareProviderConfigSummary> {
  return callArtifactsRpc<ArtifactShareProviderConfigSummary>(
    ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
    {
      provider: "cloudflare_byo",
      accountId: params.accountId.trim(),
      apiToken: params.apiToken.trim(),
      ...(params.subdomain !== undefined && params.subdomain.trim().length > 0
        ? { subdomain: params.subdomain.trim() }
        : {}),
    },
    signal,
  );
}

export async function clearShareProviderConfig(
  signal?: AbortSignal,
): Promise<ArtifactShareProviderConfigSummary> {
  return callArtifactsRpc<ArtifactShareProviderConfigSummary>(
    ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD,
    {},
    signal,
  );
}

/* ==================== Local Open / Reveal in Folder ==================== */

export const ARTIFACTS_OPEN_LOCAL_METHOD = "codexhost/artifacts/openLocal";
export const ARTIFACT_LOCAL_OPEN_UNAVAILABLE_CODE = "ARTIFACT_LOCAL_OPEN_UNAVAILABLE";

export type ArtifactOpenLocalMode = "open" | "reveal";

export interface ArtifactOpenLocalResult {
  readonly opened: true;
  readonly mode: ArtifactOpenLocalMode;
  readonly source: "workspace" | "materialized";
  readonly path: string;
}

const LOCAL_LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function canOpenArtifactLocally(hostId?: string): boolean {
  if (normalizeHostId(hostId) !== undefined) return false;
  if (typeof window === "undefined") return false;
  const loc = window.location;
  if (loc !== undefined && loc !== null) {
    const protocol = typeof loc.protocol === "string" ? loc.protocol.toLowerCase() : "";
    if (protocol === "file:") return true;
    const hostname = typeof loc.hostname === "string" ? loc.hostname.trim().toLowerCase() : "";
    if (LOCAL_LOOPBACK_HOSTNAMES.has(hostname)) return true;
  }
  const hasElectronProcess =
    typeof (
      window as { readonly process?: { readonly versions?: { readonly electron?: unknown } } }
    ).process?.versions?.electron === "string";
  const hasElectronUa =
    typeof navigator !== "undefined" &&
    typeof navigator.userAgent === "string" &&
    /\belectron\b/iu.test(navigator.userAgent);
  return hasElectronProcess || hasElectronUa;
}

export async function openArtifactLocal(
  artifactId: string,
  options?: {
    readonly version?: number | undefined;
    readonly path?: string | undefined;
    readonly mode?: ArtifactOpenLocalMode | undefined;
    readonly hostId?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ArtifactOpenLocalResult> {
  const hostId = normalizeHostId(options?.hostId);
  const path = options?.path?.trim();
  return callArtifactsRpc<ArtifactOpenLocalResult>(
    ARTIFACTS_OPEN_LOCAL_METHOD,
    {
      artifactId,
      ...(options?.version !== undefined ? { version: options.version } : {}),
      ...(path !== undefined && path.length > 0 ? { path } : {}),
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

const UNKNOWN_METHOD_CODES = new Set([
  "METHOD_NOT_FOUND",
  "method_not_found",
  "UNKNOWN_METHOD",
  "unknown_method",
  "NOT_IMPLEMENTED",
  "not_implemented",
  "-32601",
  "gateway/method-not-found",
  "rpc/method-not-found",
]);

export function isLocalOpenUnavailableError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const record = error as { readonly code?: unknown; readonly message?: unknown };
  const code = typeof record.code === "string" ? record.code.trim() : "";
  if (code === ARTIFACT_LOCAL_OPEN_UNAVAILABLE_CODE || UNKNOWN_METHOD_CODES.has(code)) {
    return true;
  }
  const message = typeof record.message === "string" ? record.message : "";
  if (message.includes(ARTIFACT_LOCAL_OPEN_UNAVAILABLE_CODE)) return true;
  return /\b(unknown method|method not found|not implemented|HTTP 404|HTTP 405|HTTP 501)\b/iu.test(
    message,
  );
}

export async function triggerArtifactLocalOpen(params: {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly path?: string | undefined;
  readonly mode?: ArtifactOpenLocalMode | undefined;
  readonly hostId?: string | undefined;
  readonly onFallbackDownload?: (() => void | Promise<void>) | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly labels: {
    readonly openedLocal: string;
    readonly revealedLocal?: string | undefined;
    readonly openLocalFailed: string;
  };
}): Promise<boolean> {
  const mode = params.mode ?? "open";
  try {
    await openArtifactLocal(params.artifactId, {
      version: params.version,
      path: params.path,
      mode,
      hostId: params.hostId,
    });
    params.onNotify?.(
      mode === "reveal"
        ? (params.labels.revealedLocal ?? params.labels.openedLocal)
        : params.labels.openedLocal,
      "success",
    );
    return true;
  } catch (error) {
    if (isLocalOpenUnavailableError(error) && params.onFallbackDownload !== undefined) {
      await params.onFallbackDownload();
      return false;
    }
    params.onNotify?.(params.labels.openLocalFailed);
    return false;
  }
}

/* ==================== Agent Policy & Historical Session Scanner ==================== */

export async function scanArtifactAgentPolicies(
  signal?: AbortSignal,
): Promise<ArtifactAgentPolicyScanResult> {
  return callArtifactsRpc<ArtifactAgentPolicyScanResult>(
    ARTIFACTS_AGENT_POLICY_SCAN_METHOD,
    {},
    signal,
  );
}

export async function applyArtifactAgentPolicies(
  input: {
    readonly enableAgentIds: readonly ArtifactPolicyAgentId[];
    readonly disableAgentIds?: readonly ArtifactPolicyAgentId[] | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactAgentPolicyApplyResult> {
  return callArtifactsRpc<ArtifactAgentPolicyApplyResult>(
    ARTIFACTS_AGENT_POLICY_APPLY_METHOD,
    {
      enableAgentIds: [...input.enableAgentIds],
      disableAgentIds: [...(input.disableAgentIds ?? [])],
    },
    signal,
  );
}

export async function scanHistoricalArtifactSessions(
  sinceDays?: number | null,
  signal?: AbortSignal,
): Promise<ArtifactScanSessionsResult> {
  return callArtifactsRpc<ArtifactScanSessionsResult>(
    ARTIFACTS_SCAN_SESSIONS_METHOD,
    sinceDays !== undefined && sinceDays !== null ? { sinceDays } : {},
    signal,
  );
}

export async function importArtifactWorkspaceBatch(
  items: readonly ArtifactImportBatchItem[],
  signal?: AbortSignal,
): Promise<ArtifactImportWorkspaceBatchResult> {
  return callArtifactsRpc<ArtifactImportWorkspaceBatchResult>(
    ARTIFACTS_IMPORT_WORKSPACE_BATCH_METHOD,
    { items: [...items] },
    signal,
  );
}
