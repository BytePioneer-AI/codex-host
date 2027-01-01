/** RPC client for CodexHost Artifacts V1 Wave 1 endpoints and local export URLs. */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  ARTIFACT_ERROR_CODES,
  ARTIFACTS_CHANGED_WEB_EVENT,
  ARTIFACTS_DELETE_METHOD,
  ARTIFACTS_DIFF_VERSIONS_METHOD,
  ARTIFACTS_GET_MANIFEST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_LIST_VERSIONS_METHOD,
  ARTIFACTS_PURGE_DELETED_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_RENAME_METHOD,
  ARTIFACTS_RESTORE_DELETED_METHOD,
  ARTIFACTS_RESTORE_VERSION_METHOD,
  ARTIFACTS_UPDATE_USER_EDIT_METHOD,
  type ArtifactDetail,
  type ArtifactDiffResult,
  type ArtifactKind,
  type ArtifactListEventsForScopeResult,
  type ArtifactListResult,
  type ArtifactListVersionsResult,
  type ArtifactManifest,
  type ArtifactReadFileResult,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";

export const ARTIFACTS_CHANGED_EVENTS = [ARTIFACTS_CHANGED_WEB_EVENT, "artifacts-changed"] as const;

export interface ArtifactsChangedEventPayload {
  readonly artifactId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly roomId?: string | undefined;
  readonly hostId?: string | undefined;
  readonly reason?: string | undefined;
}

export class ArtifactsApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ArtifactsApiError";
  }

  get isVersionConflict(): boolean {
    return this.code === ARTIFACT_ERROR_CODES.VERSION_CONFLICT;
  }

  get conflictLatestVersion(): number | undefined {
    if (!this.isVersionConflict || typeof this.details !== "object" || this.details === null) {
      return undefined;
    }
    const record = this.details as Record<string, unknown>;
    const candidate = record.latestVersion ?? record.headVersion ?? record.currentVersion;
    return typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1
      ? candidate
      : undefined;
  }
}

export function isArtifactsVersionConflict(error: unknown): error is ArtifactsApiError {
  return error instanceof ArtifactsApiError && error.isVersionConflict;
}

export function normalizeHostId(hostId: string | undefined): string | undefined {
  const trimmed = hostId?.trim();
  if (!trimmed || trimmed === "local") return undefined;
  return trimmed;
}

export async function callArtifactsRpc<T>(
  method: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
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
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    const status = response.status;
    let serverCode: string | undefined;
    let serverMessage: string | undefined;
    try {
      const body = (await response.json()) as {
        result?: { ok?: boolean; error?: { code?: unknown; message?: unknown } };
        error?: { code?: unknown; message?: unknown } | string;
        message?: unknown;
      };
      const rpcErr = body.result?.ok === false ? body.result.error : undefined;
      if (typeof rpcErr?.code === "string" && rpcErr.code.trim().length > 0) {
        serverCode = rpcErr.code.trim();
      }
      if (typeof rpcErr?.message === "string" && rpcErr.message.trim().length > 0) {
        serverMessage = rpcErr.message.trim();
      } else if (typeof body.error === "string" && body.error.trim().length > 0) {
        serverMessage = body.error.trim();
      } else if (
        typeof body.error === "object" &&
        body.error !== null &&
        typeof body.error.message === "string" &&
        body.error.message.trim().length > 0
      ) {
        serverMessage = body.error.message.trim();
      } else if (typeof body.message === "string" && body.message.trim().length > 0) {
        serverMessage = body.message.trim();
      }
    } catch {
      /* ignore non-JSON HTTP error bodies */
    }
    const code =
      serverCode ??
      (status === 401 || status === 403
        ? "gateway/access-denied"
        : status === 408 || status === 429 || status >= 500
          ? "gateway/http"
          : "gateway/http-error");
    const statusLabel = `HTTP ${String(status)}`;
    throw new ArtifactsApiError(
      serverMessage !== undefined ? `${statusLabel}: ${serverMessage}` : statusLabel,
      code,
    );
  }

  let envelope: {
    result?:
      | { ok: true; value: unknown }
      | { ok: false; error: { message: string; code: string; details?: unknown } };
  };
  try {
    envelope = (await response.json()) as typeof envelope;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ArtifactsApiError(
        "Invalid artifacts RPC JSON response.",
        "gateway/invalid-response",
      );
    }
    throw error;
  }

  if (!envelope.result) {
    throw new ArtifactsApiError("Invalid artifacts RPC envelope.", "gateway/invalid-response");
  }
  if (!envelope.result.ok) {
    const { message, code, details } = envelope.result.error;
    throw new ArtifactsApiError(message, code, details);
  }
  return envelope.result.value as T;
}

function unwrapSummary(raw: unknown): ArtifactSummary {
  if (
    typeof raw === "object" &&
    raw !== null &&
    "artifact" in raw &&
    typeof (raw as { artifact?: unknown }).artifact === "object" &&
    (raw as { artifact?: unknown }).artifact !== null
  ) {
    return (raw as { artifact: ArtifactSummary }).artifact;
  }
  return raw as ArtifactSummary;
}

export interface ListArtifactsParams {
  readonly hostId?: string | undefined;
  readonly kind?: ArtifactKind | undefined;
  readonly query?: string | undefined;
  readonly deletedOnly?: boolean | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
  readonly projectPath?: string | undefined;
  readonly originThreadId?: string | undefined;
  readonly originRoomId?: string | undefined;
}

export async function listArtifacts(
  params: ListArtifactsParams = {},
  signal?: AbortSignal,
): Promise<ArtifactListResult> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<ArtifactListResult>(
    ARTIFACTS_LIST_METHOD,
    {
      ...(hostId !== undefined ? { hostId } : {}),
      ...(params.kind !== undefined ? { kind: params.kind } : {}),
      ...(params.query !== undefined && params.query.trim().length > 0
        ? { query: params.query.trim() }
        : {}),
      ...(params.deletedOnly !== undefined ? { deletedOnly: params.deletedOnly } : {}),
      ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.projectPath !== undefined ? { projectPath: params.projectPath } : {}),
      ...(params.originThreadId !== undefined ? { originThreadId: params.originThreadId } : {}),
      ...(params.originRoomId !== undefined ? { originRoomId: params.originRoomId } : {}),
    },
    signal,
  );
}

export async function getArtifact(
  artifactId: string,
  options?: {
    readonly version?: number | undefined;
    readonly hostId?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ArtifactDetail> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<ArtifactDetail>(
    ARTIFACTS_GET_METHOD,
    {
      artifactId,
      ...(options?.version !== undefined ? { version: options.version } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function getArtifactManifest(
  artifactId: string,
  options?: {
    readonly version?: number | undefined;
    readonly hostId?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ArtifactManifest> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<ArtifactManifest>(
    ARTIFACTS_GET_MANIFEST_METHOD,
    {
      artifactId,
      ...(options?.version !== undefined ? { version: options.version } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function readArtifactFile(
  artifactId: string,
  options?: {
    readonly version?: number | undefined;
    readonly path?: string | undefined;
    readonly hostId?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ArtifactReadFileResult> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<ArtifactReadFileResult>(
    ARTIFACTS_READ_FILE_METHOD,
    {
      artifactId,
      ...(options?.version !== undefined ? { version: options.version } : {}),
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function listArtifactVersions(
  artifactId: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<ArtifactListVersionsResult> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<ArtifactListVersionsResult>(
    ARTIFACTS_LIST_VERSIONS_METHOD,
    {
      artifactId,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function diffArtifactVersions(
  artifactId: string,
  fromVersion: number,
  toVersion: number,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<ArtifactDiffResult> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<ArtifactDiffResult>(
    ARTIFACTS_DIFF_VERSIONS_METHOD,
    {
      artifactId,
      fromVersion,
      toVersion,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function updateArtifactUserEdit(
  params: {
    readonly artifactId: string;
    readonly baseVersion: number;
    readonly content: string;
    readonly path?: string | undefined;
    readonly note?: string | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactDetail> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<ArtifactDetail>(
    ARTIFACTS_UPDATE_USER_EDIT_METHOD,
    {
      artifactId: params.artifactId,
      baseVersion: params.baseVersion,
      content: params.content,
      ...(params.path !== undefined ? { path: params.path } : {}),
      ...(params.note !== undefined && params.note.trim().length > 0
        ? { note: params.note.trim() }
        : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export async function renameArtifact(
  artifactId: string,
  title: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<ArtifactSummary> {
  const hostId = normalizeHostId(options?.hostId);
  const raw = await callArtifactsRpc<unknown>(
    ARTIFACTS_RENAME_METHOD,
    {
      artifactId,
      title,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
  return unwrapSummary(raw);
}

export async function restoreArtifactVersion(
  artifactId: string,
  targetVersion: number,
  baseVersion: number,
  options?: {
    readonly note?: string | undefined;
    readonly hostId?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ArtifactDetail> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<ArtifactDetail>(
    ARTIFACTS_RESTORE_VERSION_METHOD,
    {
      artifactId,
      targetVersion,
      baseVersion,
      ...(options?.note !== undefined && options.note.trim().length > 0
        ? { note: options.note.trim() }
        : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function deleteArtifact(
  artifactId: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<ArtifactSummary> {
  const hostId = normalizeHostId(options?.hostId);
  const raw = await callArtifactsRpc<unknown>(
    ARTIFACTS_DELETE_METHOD,
    {
      artifactId,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
  return unwrapSummary(raw);
}

export async function restoreDeletedArtifact(
  artifactId: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<ArtifactSummary> {
  const hostId = normalizeHostId(options?.hostId);
  const raw = await callArtifactsRpc<unknown>(
    ARTIFACTS_RESTORE_DELETED_METHOD,
    {
      artifactId,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
  return unwrapSummary(raw);
}

export async function purgeDeletedArtifact(
  artifactId: string,
  options?: { readonly hostId?: string | undefined; readonly signal?: AbortSignal | undefined },
): Promise<{ readonly purged: boolean }> {
  const hostId = normalizeHostId(options?.hostId);
  return callArtifactsRpc<{ readonly purged: boolean }>(
    ARTIFACTS_PURGE_DELETED_METHOD,
    {
      artifactId,
      ...(hostId !== undefined ? { hostId } : {}),
    },
    options?.signal,
  );
}

export async function listArtifactEventsForScope(
  params: {
    readonly scopeKind: "thread" | "group";
    readonly threadId?: string | undefined;
    readonly roomId?: string | undefined;
    readonly limit?: number | undefined;
    readonly hostId?: string | undefined;
  },
  signal?: AbortSignal,
): Promise<ArtifactListEventsForScopeResult> {
  const hostId = normalizeHostId(params.hostId);
  return callArtifactsRpc<ArtifactListEventsForScopeResult>(
    ARTIFACTS_LIST_EVENTS_FOR_SCOPE_METHOD,
    {
      scopeKind: params.scopeKind,
      ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
      ...(params.roomId !== undefined ? { roomId: params.roomId } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(hostId !== undefined ? { hostId } : {}),
    },
    signal,
  );
}

export function buildArtifactExportUrl(params: {
  readonly artifactId: string;
  readonly version: number;
  readonly format: "md" | "html" | "zip";
  readonly hostId?: string | undefined;
}): string {
  const query = new URLSearchParams({
    version: String(params.version),
    format: params.format,
  });
  const hostId = normalizeHostId(params.hostId);
  if (hostId !== undefined) query.set("hostId", hostId);
  return `api/artifacts/${encodeURIComponent(params.artifactId)}/export?${query.toString()}`;
}

export function parseArtifactsChangedEvent(raw: unknown): ArtifactsChangedEventPayload {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  return {
    ...(typeof record.artifactId === "string" && record.artifactId.length > 0
      ? { artifactId: record.artifactId }
      : {}),
    ...(typeof record.threadId === "string" && record.threadId.length > 0
      ? { threadId: record.threadId }
      : {}),
    ...(typeof record.roomId === "string" && record.roomId.length > 0
      ? { roomId: record.roomId }
      : {}),
    ...(typeof record.hostId === "string" && record.hostId.length > 0
      ? { hostId: record.hostId }
      : {}),
    ...(typeof record.reason === "string" && record.reason.length > 0
      ? { reason: record.reason }
      : {}),
  };
}
