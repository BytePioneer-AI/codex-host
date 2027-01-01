export { hasInlineJsxScript, isReactWebEntryPath } from "./artifact-jsx-detect.js";

export const ARTIFACTS_CAPABILITY = "artifactsV1";
export const ARTIFACT_EVENT_SOURCE_KIND = "codexhost-artifact-event";
export const ARTIFACTS_CHANGED_WEB_EVENT = "codexhost/artifacts-changed";

export const ARTIFACT_LINK_SCHEME = "codexhost:";
export const ARTIFACT_LINK_PREFIX = "codexhost://artifact/";
export const ARTIFACT_ID_PATTERN = /^art_[0-9A-HJKMNP-TV-Z]{26}$/u;
export const ARTIFACT_EVENT_ID_PATTERN = /^aev_[0-9A-HJKMNP-TV-Z]{26}$/u;
export const ARTIFACT_COMMENT_ID_PATTERN = /^cmt_[0-9A-HJKMNP-TV-Z]{26}$/u;
export const ARTIFACT_REPLY_ID_PATTERN = /^cmr_[0-9A-HJKMNP-TV-Z]{26}$/u;

export const ARTIFACT_KINDS = ["document", "diagram", "web", "data", "image"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const ARTIFACT_USER_CREATE_KINDS = ["document", "diagram", "web"] as const;
export type ArtifactUserCreateKind = (typeof ARTIFACT_USER_CREATE_KINDS)[number];

const ARTIFACT_KIND_BY_EXTENSION: Readonly<Record<string, ArtifactKind>> = {
  ".md": "document",
  ".markdown": "document",
  ".pdf": "document",
  ".docx": "document",
  ".pptx": "document",
  ".mmd": "diagram",
  ".mermaid": "diagram",
  ".svg": "diagram",
  ".excalidraw": "diagram",
  ".html": "web",
  ".htm": "web",
  ".jsx": "web",
  ".tsx": "web",
  ".csv": "data",
  ".tsv": "data",
  ".xlsx": "data",
  ".xls": "data",
  ".json": "data",
  ".yaml": "data",
  ".yml": "data",
  ".toml": "data",
  ".xml": "data",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
  ".gif": "image",
};

const BINARY_ARTIFACT_EXTENSIONS = new Set([
  ".pdf",
  ".docx",
  ".pptx",
  ".xlsx",
  ".xls",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
]);

function extractLowerArtifactExtension(relPath: string): string {
  const trimmed = relPath.trim();
  if (trimmed.length === 0) return "";
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
  const dotIndex = base.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === base.length - 1) return "";
  return base.slice(dotIndex).toLowerCase();
}

/** Infer an ArtifactKind from a relative or local file path extension. */
export function inferArtifactKindFromPath(relPath: string): ArtifactKind | null {
  const ext = extractLowerArtifactExtension(relPath);
  return ARTIFACT_KIND_BY_EXTENSION[ext] ?? null;
}

/** Return true when a file path extension denotes a binary (non-UTF-8 text) artifact format. */
export function isBinaryArtifactPath(relPath: string): boolean {
  const ext = extractLowerArtifactExtension(relPath);
  return BINARY_ARTIFACT_EXTENSIONS.has(ext);
}

export const ARTIFACT_AUTHOR_KINDS = ["agent", "user", "sync", "promote"] as const;
export type ArtifactAuthorKind = (typeof ARTIFACT_AUTHOR_KINDS)[number];

export const ARTIFACT_STREAM_ACTIONS = ["created", "updated", "restored", "promoted"] as const;
export type ArtifactStreamAction = (typeof ARTIFACT_STREAM_ACTIONS)[number];

export const ARTIFACT_COMMENT_STATUSES = ["draft", "sent", "resolved"] as const;
export type ArtifactCommentStatus = (typeof ARTIFACT_COMMENT_STATUSES)[number];

export const ARTIFACT_ANCHOR_STATUSES = ["active", "stale"] as const;
export type ArtifactAnchorStatus = (typeof ARTIFACT_ANCHOR_STATUSES)[number];

export const ARTIFACT_SHARE_PROVIDERS = ["official", "cloudflare_byo"] as const;
export type ArtifactShareProvider = (typeof ARTIFACT_SHARE_PROVIDERS)[number];

export const ARTIFACT_SHARE_ACCESS_MODES = ["public", "code"] as const;
export type ArtifactShareAccessMode = (typeof ARTIFACT_SHARE_ACCESS_MODES)[number];

export const ARTIFACT_SHARE_ACCESS_CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
export const ARTIFACT_SHARE_ACCESS_CODE_DEFAULT_LENGTH = 4;
export const ARTIFACT_SHARE_ACCESS_CODE_MIN_LENGTH = 4;
export const ARTIFACT_SHARE_ACCESS_CODE_MAX_LENGTH = 16;

const ARTIFACT_SHARE_ACCESS_CODE_PATTERN = /^[a-z0-9]{4,16}$/u;

/** Normalize and validate an artifact share access code (4-16 lowercase alphanumeric chars). */
export function normalizeArtifactShareAccessCode(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/[\s-]+/gu, "").toLowerCase();
  if (!ARTIFACT_SHARE_ACCESS_CODE_PATTERN.test(normalized)) return null;
  return normalized;
}

/** Generate a 4-character unambiguous lowercase access code using unbiased crypto sampling. */
export function generateArtifactShareAccessCode(): string {
  const alphabet = ARTIFACT_SHARE_ACCESS_CODE_ALPHABET;
  const length = ARTIFACT_SHARE_ACCESS_CODE_DEFAULT_LENGTH;
  const maxUnbiased = Math.floor(256 / alphabet.length) * alphabet.length;
  const cryptoObj = globalThis.crypto;
  let out = "";
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const buf = new Uint8Array(length * 2);
    while (out.length < length) {
      cryptoObj.getRandomValues(buf);
      for (let i = 0; i < buf.length && out.length < length; i += 1) {
        const byte = buf[i]!;
        if (byte < maxUnbiased) {
          out += alphabet[byte % alphabet.length]!;
        }
      }
    }
    return out;
  }
  while (out.length < length) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)]!;
  }
  return out;
}

export const ARTIFACT_SHARE_TTL_OPTIONS = [7, 30] as const;
export type ArtifactShareTtlDays = (typeof ARTIFACT_SHARE_TTL_OPTIONS)[number];

export const ARTIFACT_OPEN_LOCAL_MODES = ["open", "reveal"] as const;
export type ArtifactOpenLocalMode = (typeof ARTIFACT_OPEN_LOCAL_MODES)[number];

export const ARTIFACT_TITLE_MAX_CHARS = 120;
export const ARTIFACT_EXCERPT_MAX_CHARS = 200;
export const ARTIFACT_NOTE_MAX_CHARS = 200;
export const ARTIFACT_COMMENT_MAX_CHARS = 4_000;
export const ARTIFACT_PATH_MAX_CHARS = 256;
export const ARTIFACT_INLINE_FILE_MAX_BYTES = 1_572_864; // 1.5 MiB within 2 MiB control envelope
export const ARTIFACT_DISK_FILE_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const ARTIFACT_VERSION_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS = 4 * 1024 * 1024; // 4 MiB rendered vector SVG payload
export const ARTIFACT_VERSION_MAX_FILES = 128;
export const ARTIFACT_MAX_PATCHES_PER_UPDATE = 50;
export const ARTIFACT_TRASH_RETENTION_DAYS = 30;
export const ARTIFACT_DEFAULT_LIST_LIMIT = 50;
export const ARTIFACT_MAX_LIST_LIMIT = 200;

export const ARTIFACT_ANNOTATIONS_OPEN = "<artifact-annotations>";
export const ARTIFACT_ANNOTATIONS_CLOSE = "</artifact-annotations>";

export const ARTIFACT_ERROR_CODES = {
  NOT_FOUND: "ARTIFACT_NOT_FOUND",
  VERSION_CONFLICT: "ARTIFACT_VERSION_CONFLICT",
  DELETED: "ARTIFACT_DELETED",
  PATCH_NOT_FOUND: "ARTIFACT_PATCH_NOT_FOUND",
  PATCH_AMBIGUOUS: "ARTIFACT_PATCH_AMBIGUOUS",
  INVALID_PATH: "ARTIFACT_INVALID_PATH",
  TOO_LARGE: "ARTIFACT_TOO_LARGE",
  INLINE_TOO_LARGE: "ARTIFACT_INLINE_TOO_LARGE",
  UNSUPPORTED_MEDIA_TYPE: "ARTIFACT_UNSUPPORTED_MEDIA_TYPE",
  PROMOTE_UNSUPPORTED: "ARTIFACT_PROMOTE_UNSUPPORTED",
  WORKSPACE_SYNC_CONFLICT: "WORKSPACE_SYNC_CONFLICT",
  WORKSPACE_SYNC_FORBIDDEN_PATH: "WORKSPACE_SYNC_FORBIDDEN_PATH",
  COMMENT_NOT_FOUND: "ARTIFACT_COMMENT_NOT_FOUND",
  SHARE_AUTH_REQUIRED: "SHARE_AUTH_REQUIRED",
  SHARE_DISABLED: "SHARE_DISABLED",
  SHARE_UNSUPPORTED_OPTION: "SHARE_UNSUPPORTED_OPTION",
  SHARE_PROVIDER_ERROR: "SHARE_PROVIDER_ERROR",
  LOCAL_OPEN_UNAVAILABLE: "ARTIFACT_LOCAL_OPEN_UNAVAILABLE",
} as const;

export type ArtifactErrorCode = (typeof ARTIFACT_ERROR_CODES)[keyof typeof ARTIFACT_ERROR_CODES];

export const ARTIFACTS_LIST_METHOD = "codexhost/artifacts/list";
export const ARTIFACTS_GET_METHOD = "codexhost/artifacts/get";
export const ARTIFACTS_GET_MANIFEST_METHOD = "codexhost/artifacts/getManifest";
export const ARTIFACTS_READ_FILE_METHOD = "codexhost/artifacts/readFile";
export const ARTIFACTS_LIST_VERSIONS_METHOD = "codexhost/artifacts/listVersions";
export const ARTIFACTS_DIFF_VERSIONS_METHOD = "codexhost/artifacts/diffVersions";
export const ARTIFACTS_CREATE_USER_METHOD = "codexhost/artifacts/createUser";
export const ARTIFACTS_UPDATE_USER_EDIT_METHOD = "codexhost/artifacts/updateUserEdit";
export const ARTIFACTS_RENAME_METHOD = "codexhost/artifacts/rename";
export const ARTIFACTS_RESTORE_VERSION_METHOD = "codexhost/artifacts/restoreVersion";
export const ARTIFACTS_DELETE_METHOD = "codexhost/artifacts/delete";
export const ARTIFACTS_RESTORE_DELETED_METHOD = "codexhost/artifacts/restoreDeleted";
export const ARTIFACTS_PURGE_DELETED_METHOD = "codexhost/artifacts/purgeDeleted";
export const ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD = "codexhost/artifacts/events/listForScope";

// Wave 2: HTML UI-Card static promote
export const ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD = "codexhost/artifacts/promoteFromUiCard";
export const ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD = "codexhost/artifacts/listBySourceUiCards";

// Wave 3: Comments & workspace .md sync
export const ARTIFACTS_COMMENTS_LIST_METHOD = "codexhost/artifacts/comments/list";
export const ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD = "codexhost/artifacts/comments/createDraft";
export const ARTIFACTS_COMMENTS_UPDATE_DRAFT_METHOD = "codexhost/artifacts/comments/updateDraft";
export const ARTIFACTS_COMMENTS_DELETE_DRAFT_METHOD = "codexhost/artifacts/comments/deleteDraft";
export const ARTIFACTS_COMMENTS_MARK_SENT_METHOD = "codexhost/artifacts/comments/markSent";
export const ARTIFACTS_COMMENTS_REPLY_METHOD = "codexhost/artifacts/comments/reply";
export const ARTIFACTS_COMMENTS_RESOLVE_METHOD = "codexhost/artifacts/comments/resolve";
export const ARTIFACTS_WORKSPACE_SYNC_METHOD = "codexhost/artifacts/workspaceSync";

// Wave 4: Host-side share ledger persistence (no CASCADE delete with artifact trash)
export const ARTIFACTS_SHARES_LIST_METHOD = "codexhost/artifacts/shares/list";
export const ARTIFACTS_SHARES_UPSERT_METHOD = "codexhost/artifacts/shares/upsert";
export const ARTIFACTS_SHARES_REMOVE_METHOD = "codexhost/artifacts/shares/remove";

// Local open / reveal in OS default application or file manager
export const ARTIFACTS_OPEN_LOCAL_METHOD = "codexhost/artifacts/openLocal";

// Agent auto-bind policy & historical session scanner
export const ARTIFACTS_AGENT_POLICY_SCAN_METHOD = "codexhost/artifacts/agentPolicy/scan";
export const ARTIFACTS_AGENT_POLICY_APPLY_METHOD = "codexhost/artifacts/agentPolicy/apply";
export const ARTIFACTS_SCAN_SESSIONS_METHOD = "codexhost/artifacts/sessions/scan";
export const ARTIFACTS_IMPORT_WORKSPACE_BATCH_METHOD = "codexhost/artifacts/sessions/importBatch";

// Wave 4: Web-server exclusive sharing execution & provider credentials (never exposed to Agent CLI)
export const ARTIFACTS_SHARE_STATUS_METHOD = "codexhost/artifacts/share/status";
export const ARTIFACTS_SHARE_LIST_METHOD = "codexhost/artifacts/share/list";
export const ARTIFACTS_SHARE_PUBLISH_METHOD = "codexhost/artifacts/share/publish";
export const ARTIFACTS_SHARE_UPDATE_METHOD = "codexhost/artifacts/share/update";
export const ARTIFACTS_SHARE_REVOKE_METHOD = "codexhost/artifacts/share/revoke";
export const ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD = "codexhost/artifacts/share/officialProfile";
export const ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD = "codexhost/artifacts/share/subdomainClaim";
export const ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD =
  "codexhost/artifacts/share/subdomainRelease";
export const ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD =
  "codexhost/artifacts/share/providerConfigGet";
export const ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD =
  "codexhost/artifacts/share/providerConfigSet";
export const ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD =
  "codexhost/artifacts/share/providerConfigClear";

export const ARTIFACTS_RPC_METHODS = [
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_DIFF_VERSIONS_METHOD,
  ARTIFACTS_CREATE_USER_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  ARTIFACTS_RENAME_METHOD,
  ARTIFACTS_RESTORE_VERSION_METHOD,
  ARTIFACTS_DELETE_METHOD,
  ARTIFACTS_RESTORE_DELETED_METHOD,
  ARTIFACTS_PURGE_DELETED_METHOD,
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
  ARTIFACTS_PROMOTE_FROM_UI_CARD_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_COMMENTS_CREATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_UPDATE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_DELETE_DRAFT_METHOD,
  ARTIFACTS_COMMENTS_MARK_SENT_METHOD,
  ARTIFACTS_COMMENTS_REPLY_METHOD,
  ARTIFACTS_COMMENTS_RESOLVE_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACTS_SHARES_UPSERT_METHOD,
  ARTIFACTS_SHARES_REMOVE_METHOD,
  ARTIFACTS_OPEN_LOCAL_METHOD,
  ARTIFACTS_AGENT_POLICY_SCAN_METHOD,
  ARTIFACTS_AGENT_POLICY_APPLY_METHOD,
  ARTIFACTS_SCAN_SESSIONS_METHOD,
  ARTIFACTS_IMPORT_WORKSPACE_BATCH_METHOD,
] as const;

export const ARTIFACTS_WEB_SHARE_RPC_METHODS = [
  ARTIFACTS_SHARE_STATUS_METHOD,
  ARTIFACTS_SHARE_LIST_METHOD,
  ARTIFACTS_SHARE_PUBLISH_METHOD,
  ARTIFACTS_SHARE_UPDATE_METHOD,
  ARTIFACTS_SHARE_REVOKE_METHOD,
  ARTIFACTS_SHARE_OFFICIAL_PROFILE_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_CLAIM_METHOD,
  ARTIFACTS_SHARE_SUBDOMAIN_RELEASE_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_GET_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_SET_METHOD,
  ARTIFACTS_SHARE_PROVIDER_CONFIG_CLEAR_METHOD,
] as const;

export type ArtifactsRpcMethod = (typeof ARTIFACTS_RPC_METHODS)[number];
export type ArtifactsWebShareRpcMethod = (typeof ARTIFACTS_WEB_SHARE_RPC_METHODS)[number];

export interface ParsedArtifactLink {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly anchor?: string | undefined;
}

export function isValidArtifactId(value: string): boolean {
  return ARTIFACT_ID_PATTERN.test(value);
}

/** Parse a `codexhost://artifact/<artifactId>[?v=<N>][#<anchor>]` link. */
export function parseArtifactLink(rawUrl: string): ParsedArtifactLink | null {
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith(ARTIFACT_LINK_PREFIX)) return null;
  const rest = trimmed.slice(ARTIFACT_LINK_PREFIX.length);
  if (rest.length === 0) return null;

  let pathAndQuery = rest;
  let anchor: string | undefined;
  const hashIndex = rest.indexOf("#");
  if (hashIndex !== -1) {
    pathAndQuery = rest.slice(0, hashIndex);
    const rawAnchor = rest.slice(hashIndex + 1);
    if (rawAnchor.length > 0) {
      try {
        anchor = decodeURIComponent(rawAnchor);
      } catch {
        anchor = rawAnchor;
      }
    }
  }

  let idPart = pathAndQuery;
  let queryPart = "";
  const queryIndex = pathAndQuery.indexOf("?");
  if (queryIndex !== -1) {
    idPart = pathAndQuery.slice(0, queryIndex);
    queryPart = pathAndQuery.slice(queryIndex + 1);
  }

  if (!isValidArtifactId(idPart)) return null;

  let version: number | undefined;
  if (queryPart.length > 0) {
    const params = new URLSearchParams(queryPart);
    const rawVersion = params.get("v");
    if (rawVersion !== null) {
      if (!/^[1-9]\d*$/u.test(rawVersion)) return null;
      const parsed = Number.parseInt(rawVersion, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
      version = parsed;
    }
  }

  return {
    artifactId: idPart,
    ...(version !== undefined ? { version } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

export function formatArtifactLink(input: ParsedArtifactLink): string {
  if (!isValidArtifactId(input.artifactId)) {
    throw new Error(`Invalid artifactId: ${input.artifactId}`);
  }
  let url = `${ARTIFACT_LINK_PREFIX}${input.artifactId}`;
  if (input.version !== undefined && Number.isInteger(input.version) && input.version >= 1) {
    url += `?v=${input.version}`;
  }
  if (input.anchor && input.anchor.length > 0) {
    url += `#${encodeURIComponent(input.anchor)}`;
  }
  return url;
}

/** Validate and normalize a relative POSIX artifact path. Returns null when unsafe. */
export function normalizeArtifactRelPath(rawPath: string): string | null {
  if (
    typeof rawPath !== "string" ||
    rawPath.length === 0 ||
    rawPath.length > ARTIFACT_PATH_MAX_CHARS
  ) {
    return null;
  }
  if (rawPath.includes("\\") || rawPath.includes(":") || rawPath.includes("\0")) {
    return null;
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/")) return null;
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || segment.startsWith(".")) {
      return null;
    }
  }
  return segments.join("/");
}

export interface ArtifactFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly byteLength: number;
}

export interface ArtifactVersionSummary {
  readonly version: number;
  readonly authorKind: ArtifactAuthorKind;
  readonly authorId: string | null;
  readonly note: string | null;
  readonly restoredFromVersion: number | null;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly createdAt: string;
}

export interface ArtifactShareRecord {
  readonly artifactId: string;
  readonly provider: ArtifactShareProvider;
  readonly remoteRef: string;
  readonly shareUrl: string;
  readonly accountId: string | null;
  readonly titleSnapshot: string;
  readonly publishedVersion: number;
  readonly revision: number;
  readonly accessMode: ArtifactShareAccessMode;
  readonly expiresAt: string | null;
  readonly publishedAt: string;
  readonly updatedAt: string;
  readonly localArtifactDeleted?: boolean | undefined;
}

export interface ArtifactSummary {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly excerpt: string;
  readonly entryPath: string;
  readonly projectPath: string | null;
  readonly originThreadId: string | null;
  readonly originRoomId: string | null;
  readonly sourceUiCardId: string | null;
  readonly workspaceSyncPath: string | null;
  readonly headVersion: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly sentCommentCount?: number | undefined;
  readonly shares?: readonly ArtifactShareRecord[] | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export interface ArtifactManifest {
  readonly artifactId: string;
  readonly version: number;
  readonly entryPath: string;
  readonly files: readonly ArtifactFileEntry[];
  readonly totalBytes: number;
}

export interface ArtifactDetail {
  readonly artifact: ArtifactSummary;
  readonly version: ArtifactVersionSummary;
  readonly files: readonly ArtifactFileEntry[];
}

export interface ArtifactStreamEvent {
  readonly id: string;
  readonly artifactId: string;
  readonly version: number;
  readonly action: ArtifactStreamAction;
  readonly scopeKind: "thread" | "group";
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly anchorAfterItemId: string | null;
  readonly roomId: string | null;
  readonly groupSeq: number | null;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly summary: string | null;
  readonly deletedAt: string | null;
  readonly createdAt: string;
}

export interface ArtifactDiffFile {
  readonly path: string;
  readonly status: "added" | "removed" | "modified";
  readonly mediaType: string;
  readonly binary: boolean;
  readonly oldBytes: number;
  readonly newBytes: number;
  readonly additions: number;
  readonly deletions: number;
  readonly oldText?: string | undefined;
  readonly newText?: string | undefined;
  readonly truncated?: boolean | undefined;
}

export interface ArtifactDiffResult {
  readonly artifactId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly files: readonly ArtifactDiffFile[];
}

export interface ArtifactListResult {
  readonly items: readonly ArtifactSummary[];
  readonly nextCursor: string | null;
}

export interface ArtifactReadFileResult {
  readonly artifactId: string;
  readonly version: number;
  readonly path: string;
  readonly sha256: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly encoding: "utf8" | "base64";
  readonly content: string;
  readonly truncated: boolean;
}

export interface ArtifactListVersionsResult {
  readonly artifactId: string;
  readonly versions: readonly ArtifactVersionSummary[];
}

export interface ArtifactListEventsForScopeResult {
  readonly events: readonly ArtifactStreamEvent[];
}

export interface ArtifactPromoteFromUiCardResult {
  readonly created: boolean;
  readonly inTrash?: boolean | undefined;
  readonly artifact: ArtifactSummary;
  readonly containsCardBridgeCalls?: boolean | undefined;
}

export interface ArtifactListBySourceUiCardsResult {
  readonly items: Record<string, ArtifactSummary>;
}

export type ArtifactCommentAnchor =
  | {
      readonly kind: "document_text";
      readonly filePath: string;
      readonly headingSlug?: string | undefined;
      readonly quote: string;
      readonly prefix?: string | undefined;
      readonly suffix?: string | undefined;
      readonly lineStart?: number | undefined;
      readonly lineEnd?: number | undefined;
    }
  | {
      readonly kind: "web_element";
      readonly filePath: string;
      readonly selector: string;
      readonly tagName: string;
      readonly textExcerpt?: string | undefined;
      readonly rectRatio?:
        | { readonly x: number; readonly y: number; readonly w: number; readonly h: number }
        | undefined;
    }
  | {
      readonly kind: "diagram_region";
      readonly filePath: string;
      readonly nodeId?: string | undefined;
      readonly label?: string | undefined;
      readonly pointRatio?: { readonly x: number; readonly y: number } | undefined;
    }
  | {
      readonly kind: "general";
      readonly filePath?: string | undefined;
    };

export interface ArtifactCommentTargetScope {
  readonly hostId: string;
  readonly scopeKind: "thread" | "group";
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
}

export interface ArtifactCommentReply {
  readonly id: string;
  readonly authorKind: "user" | "agent";
  readonly authorId: string | null;
  readonly body: string;
  readonly createdAt: string;
}

export interface ArtifactCommentRecord {
  readonly id: string;
  readonly artifactId: string;
  readonly anchorVersion: number;
  readonly anchor: ArtifactCommentAnchor;
  readonly anchorStatus: ArtifactAnchorStatus;
  readonly body: string;
  readonly status: ArtifactCommentStatus;
  readonly targetScope: ArtifactCommentTargetScope | null;
  readonly sentAt: string | null;
  readonly resolvedAt: string | null;
  readonly resolvedBy: string | null;
  readonly replies: readonly ArtifactCommentReply[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ArtifactCommentsListResult {
  readonly comments: readonly ArtifactCommentRecord[];
}

export interface ArtifactAnnotationEnvelopeItem {
  readonly commentId: string;
  readonly artifactId: string;
  readonly artifactTitle: string;
  readonly version: number;
  readonly anchor: ArtifactCommentAnchor;
  readonly body: string;
}

/** Format a structured `<artifact-annotations>` payload appended to user messages. */
export function formatArtifactAnnotationsBlock(
  items: readonly ArtifactAnnotationEnvelopeItem[],
): string {
  if (items.length === 0) return "";
  const sanitized = items.map((item) => ({
    commentId: item.commentId,
    artifactId: item.artifactId,
    artifactTitle: item.artifactTitle.slice(0, ARTIFACT_TITLE_MAX_CHARS),
    version: item.version,
    anchor: item.anchor,
    body: item.body.slice(0, ARTIFACT_COMMENT_MAX_CHARS),
  }));
  return `${ARTIFACT_ANNOTATIONS_OPEN}\n${JSON.stringify(sanitized)}\n${ARTIFACT_ANNOTATIONS_CLOSE}`;
}

export type ArtifactWorkspaceSyncAction = "status" | "diff" | "bind" | "unbind" | "pull" | "push";
export type ArtifactWorkspaceSyncState =
  "unbound" | "synced" | "disk_ahead" | "artifact_ahead" | "diverged" | "missing";

export interface ArtifactWorkspaceSyncResult {
  readonly artifactId: string;
  readonly boundPath: string | null;
  readonly state: ArtifactWorkspaceSyncState;
  readonly headVersion: number;
  readonly artifactSha256: string | null;
  readonly diskSha256: string | null;
  readonly lastSyncedSha256: string | null;
  readonly diskExists: boolean;
  readonly oldText?: string | undefined;
  readonly newText?: string | undefined;
  readonly detail?: ArtifactDetail | undefined;
}

export const ARTIFACT_SHARE_CUSTOM_SUBDOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/u;
export const ARTIFACT_SHARE_CUSTOM_PATH_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
export const ARTIFACT_SHARE_CUSTOM_PATH_MAX_CHARS = 64;
export const ARTIFACT_SHARE_CUSTOM_PATH_MAX_SEGMENTS = 3;
export const ARTIFACT_SHARE_RESERVED_SUBDOMAINS: readonly string[] = [
  "www",
  "api",
  "app",
  "admin",
  "account",
  "accounts",
  "auth",
  "login",
  "oauth",
  "share",
  "shares",
  "share-api",
  "static",
  "assets",
  "cdn",
  "docs",
  "help",
  "support",
  "status",
  "mail",
  "smtp",
  "imap",
  "ftp",
  "ns1",
  "ns2",
  "chost",
  "codexhost",
  "bytepioneer",
  "system",
  "root",
  "localhost",
  "test",
  "staging",
  "dev",
  "preview",
  "blog",
  "home",
  "portal",
  "dashboard",
  "billing",
  "relay",
  "sync",
  "ws",
  "wss",
];

const RESERVED_SUBDOMAIN_SET = new Set<string>(ARTIFACT_SHARE_RESERVED_SUBDOMAINS);

/** Validate and normalize a custom official-share subdomain (3-32 lowercase DNS label, excluding reserved names). */
export function normalizeArtifactShareSubdomain(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  if (!ARTIFACT_SHARE_CUSTOM_SUBDOMAIN_PATTERN.test(normalized)) return null;
  if (normalized.startsWith("xn--")) return null;
  if (RESERVED_SUBDOMAIN_SET.has(normalized)) return null;
  return normalized;
}

/** Validate and normalize an optional custom path under a custom subdomain ("" = subdomain root). */
export function normalizeArtifactShareCustomPath(raw: string): string | null {
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^\/+|\/+$/gu, "");
  if (trimmed.length === 0) return "";
  if (trimmed.length > ARTIFACT_SHARE_CUSTOM_PATH_MAX_CHARS) return null;
  if (trimmed.includes("\\") || trimmed.includes(":") || trimmed.includes("\0")) return null;
  const segments = trimmed.split("/");
  if (segments.length > ARTIFACT_SHARE_CUSTOM_PATH_MAX_SEGMENTS) return null;
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      segment === "__chost_unlock" ||
      !ARTIFACT_SHARE_CUSTOM_PATH_SEGMENT_PATTERN.test(segment)
    ) {
      return null;
    }
  }
  return segments.join("/");
}

/** Derive a clean default URL path slug from an Artifact title (empty string if title has no ASCII letters/digits). */
export function slugifyArtifactSharePath(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
  return normalizeArtifactShareCustomPath(slug) ?? "";
}

export interface ArtifactShareOfficialProfile {
  readonly subdomains: readonly string[];
  readonly maxSubdomains: number;
  readonly activeShares: number;
  readonly maxShares: number;
  readonly usedBytes: number;
  readonly quotaBytes: number;
  readonly baseDomain: string;
}

export interface ArtifactShareProviderConfigSummary {
  readonly configured: boolean;
  readonly accountIdMasked: string | null;
  readonly tokenMasked: string | null;
  readonly subdomain: string | null;
  readonly updatedAt: string | null;
}

export interface ArtifactShareStatusResult {
  readonly authAvailable: boolean;
  readonly officialLoggedIn: boolean;
  readonly officialAccountEmail: string | null;
  readonly officialProfile?: ArtifactShareOfficialProfile | null | undefined;
  readonly cloudflareConfigured: boolean;
  readonly cloudflareConfig: ArtifactShareProviderConfigSummary;
  readonly shares: readonly ArtifactShareRecord[];
}

export interface ArtifactSharePublishResult {
  readonly share: ArtifactShareRecord;
  /** Returned once on initial creation or access-code reset; never persisted in plaintext. */
  readonly accessCode?: string | undefined;
}

export interface ArtifactCreateUserParams {
  readonly kind: ArtifactUserCreateKind;
  readonly title: string;
  readonly entryPath?: string | undefined;
  readonly content: string;
  readonly projectPath?: string | null | undefined;
  readonly note?: string | undefined;
}

export interface ArtifactOpenLocalParams {
  readonly artifactId: string;
  readonly version?: number | undefined;
  readonly path?: string | undefined;
  readonly mode?: ArtifactOpenLocalMode | undefined;
}

export interface ArtifactOpenLocalResult {
  readonly opened: true;
  readonly mode: ArtifactOpenLocalMode;
  readonly source: "workspace" | "materialized";
  readonly path: string;
}
