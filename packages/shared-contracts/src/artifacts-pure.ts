export const ARTIFACTS_CAPABILITY = "artifactsV1";
export const ARTIFACT_EVENT_SOURCE_KIND = "codexhost-artifact-event";
export const ARTIFACTS_CHANGED_WEB_EVENT = "codexhost/artifacts-changed";

export const ARTIFACT_LINK_SCHEME = "codexhost:";
export const ARTIFACT_LINK_PREFIX = "codexhost://artifact/";
export const ARTIFACT_ID_PATTERN = /^art_[0-9A-HJKMNP-TV-Z]{26}$/u;
export const ARTIFACT_EVENT_ID_PATTERN = /^aev_[0-9A-HJKMNP-TV-Z]{26}$/u;

export const ARTIFACT_KINDS = ["document", "diagram", "web"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const ARTIFACT_AUTHOR_KINDS = ["agent", "user", "sync", "promote"] as const;
export type ArtifactAuthorKind = (typeof ARTIFACT_AUTHOR_KINDS)[number];

export const ARTIFACT_STREAM_ACTIONS = ["created", "updated", "restored", "promoted"] as const;
export type ArtifactStreamAction = (typeof ARTIFACT_STREAM_ACTIONS)[number];

export const ARTIFACT_TITLE_MAX_CHARS = 120;
export const ARTIFACT_EXCERPT_MAX_CHARS = 200;
export const ARTIFACT_NOTE_MAX_CHARS = 200;
export const ARTIFACT_PATH_MAX_CHARS = 256;
export const ARTIFACT_INLINE_FILE_MAX_BYTES = 1_572_864; // 1.5 MiB within 2 MiB control envelope
export const ARTIFACT_DISK_FILE_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const ARTIFACT_VERSION_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const ARTIFACT_VERSION_MAX_FILES = 128;
export const ARTIFACT_MAX_PATCHES_PER_UPDATE = 50;
export const ARTIFACT_TRASH_RETENTION_DAYS = 30;
export const ARTIFACT_DEFAULT_LIST_LIMIT = 50;
export const ARTIFACT_MAX_LIST_LIMIT = 200;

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
} as const;

export type ArtifactErrorCode = (typeof ARTIFACT_ERROR_CODES)[keyof typeof ARTIFACT_ERROR_CODES];

export const ARTIFACTS_LIST_METHOD = "codexhost/artifacts/list";
export const ARTIFACTS_GET_METHOD = "codexhost/artifacts/get";
export const ARTIFACTS_GET_MANIFEST_METHOD = "codexhost/artifacts/getManifest";
export const ARTIFACTS_READ_FILE_METHOD = "codexhost/artifacts/readFile";
export const ARTIFACTS_LIST_VERSIONS_METHOD = "codexhost/artifacts/listVersions";
export const ARTIFACTS_DIFF_VERSIONS_METHOD = "codexhost/artifacts/diffVersions";
export const ARTIFACTS_UPDATE_USER_EDIT_METHOD = "codexhost/artifacts/updateUserEdit";
export const ARTIFACTS_RENAME_METHOD = "codexhost/artifacts/rename";
export const ARTIFACTS_RESTORE_VERSION_METHOD = "codexhost/artifacts/restoreVersion";
export const ARTIFACTS_DELETE_METHOD = "codexhost/artifacts/delete";
export const ARTIFACTS_RESTORE_DELETED_METHOD = "codexhost/artifacts/restoreDeleted";
export const ARTIFACTS_PURGE_DELETED_METHOD = "codexhost/artifacts/purgeDeleted";
export const ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD = "codexhost/artifacts/events/listForScope";

export const ARTIFACTS_RPC_METHODS = [
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_DIFF_VERSIONS_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  ARTIFACTS_RENAME_METHOD,
  ARTIFACTS_RESTORE_VERSION_METHOD,
  ARTIFACTS_DELETE_METHOD,
  ARTIFACTS_RESTORE_DELETED_METHOD,
  ARTIFACTS_PURGE_DELETED_METHOD,
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
] as const;

export type ArtifactsRpcMethod = (typeof ARTIFACTS_RPC_METHODS)[number];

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
