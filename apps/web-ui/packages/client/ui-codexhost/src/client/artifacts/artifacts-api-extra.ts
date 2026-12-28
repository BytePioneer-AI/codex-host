/** Wave 2, 3, and 4 RPC wrappers: UI Card promote, annotations, workspace sync, and sharing. */
import {
  ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_DELETE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  ARTIFACTS_COMMENTS_REPLY_METHOD,
  ARTIFACTS_COMMENTS_RESOLVE_METHOD,
  ARTIFACTS_COMMENTS_UPDATE_DRAFT_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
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
  type ArtifactCommentAnchor,
  type ArtifactCommentRecord,
  type ArtifactCommentStatus,
  type ArtifactCommentTargetScope,
  type ArtifactCommentsListResult,
  type ArtifactListBySourceUiCardsResult,
  type ArtifactPromoteFromUiCardResult,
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
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
    readonly customSubdomain?: string | null | undefined;
    readonly customPath?: string | null | undefined;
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
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
      ...(params.customSubdomain !== undefined ? { customSubdomain: params.customSubdomain } : {}),
      ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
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
    readonly ttlDays?: ArtifactShareTtlDays | undefined;
    readonly resetAccessCode?: boolean | undefined;
    readonly customSubdomain?: string | null | undefined;
    readonly customPath?: string | null | undefined;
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
      ...(params.ttlDays !== undefined ? { ttlDays: params.ttlDays } : {}),
      ...(params.resetAccessCode !== undefined ? { resetAccessCode: params.resetAccessCode } : {}),
      ...(params.customSubdomain !== undefined ? { customSubdomain: params.customSubdomain } : {}),
      ...(params.customPath !== undefined ? { customPath: params.customPath } : {}),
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
