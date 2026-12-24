/** Browser-safe, Zod-free constants and helpers for confined read-only workspace file RPCs. */

export const WORKSPACE_FILES_CONTRACT_VERSION = 1 as const;

export const WORKSPACE_FILES_LIST_METHOD = "codexhost/workspace/files/list";
export const WORKSPACE_FILES_STAT_METHOD = "codexhost/workspace/files/stat";
export const WORKSPACE_FILES_READ_METHOD = "codexhost/workspace/files/read";

export const WORKSPACE_FILES_RPC_METHODS = [
  WORKSPACE_FILES_LIST_METHOD,
  WORKSPACE_FILES_STAT_METHOD,
  WORKSPACE_FILES_READ_METHOD,
] as const;

export type WorkspaceFilesRpcMethod = (typeof WORKSPACE_FILES_RPC_METHODS)[number];

export function isWorkspaceFilesRpcMethod(method: string): method is WorkspaceFilesRpcMethod {
  return (WORKSPACE_FILES_RPC_METHODS as readonly string[]).includes(method);
}

export const WORKSPACE_FILES_MAX_PATH_LENGTH = 4_096;
export const WORKSPACE_FILES_MAX_DIRECTORY_ENTRIES = 2_000;
export const WORKSPACE_FILES_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const WORKSPACE_FILES_MAX_TEXT_LINES = 5_000;
export const WORKSPACE_FILES_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const WORKSPACE_FILES_MAX_IMAGE_PIXELS = 64_000_000;

export const WORKSPACE_FILES_RASTER_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type WorkspaceFilesRasterMediaType = (typeof WORKSPACE_FILES_RASTER_MEDIA_TYPES)[number];

export const WORKSPACE_FILES_ERROR_REASONS = [
  "INVALID_PARAMS",
  "INVALID_PATH",
  "OUTSIDE_WORKSPACE",
  "NOT_FOUND",
  "NOT_DIRECTORY",
  "NOT_REGULAR_FILE",
  "SCOPE_NOT_FOUND",
  "WORKSPACE_UNAVAILABLE",
  "UNSUPPORTED",
  "ACCESS_DENIED",
  "CONCURRENT_CHANGE",
  "IO_ERROR",
] as const;

export type WorkspaceFilesErrorReason = (typeof WORKSPACE_FILES_ERROR_REASONS)[number];

export const WORKSPACE_FILES_FALLBACK_ACTIONS = ["open-external"] as const;
export type WorkspaceFilesFallbackAction = (typeof WORKSPACE_FILES_FALLBACK_ACTIONS)[number];

const WORKSPACE_FILES_ERROR_REASON_SET: ReadonlySet<string> = new Set(
  WORKSPACE_FILES_ERROR_REASONS,
);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Extract a structured workspace file error reason from a JSON-RPC or Host error payload. */
export function workspaceFilesErrorReasonOf(error: unknown): WorkspaceFilesErrorReason | undefined {
  const record = asRecord(error);
  if (!record) return undefined;
  const nestedError = asRecord(record.error);
  const candidates = [
    asRecord(record.data)?.reason,
    asRecord(record.details)?.reason,
    asRecord(nestedError?.data)?.reason,
    record.reason,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && WORKSPACE_FILES_ERROR_REASON_SET.has(candidate)) {
      return candidate as WorkspaceFilesErrorReason;
    }
  }
  return undefined;
}

/**
 * Detect legacy Hosts or Renderers that do not expose `codexhost/workspace/files/*`
 * (JSON-RPC `-32601` / Method not found, `RendererMethodUnavailableError`, or allowlist refusal).
 */
export function isUnsupportedWorkspaceFilesRpcError(error: unknown): boolean {
  if (workspaceFilesErrorReasonOf(error) !== undefined) return false;
  const record = asRecord(error);
  let code: unknown;
  if (record) {
    if (record.name === "RendererMethodUnavailableError") return true;
    const nestedError = asRecord(record.error);
    code = record.code ?? record.jsonRpcCode ?? nestedError?.code;
    if (code === -32601 || code === "-32601" || code === "rpc/method-not-found") {
      return true;
    }
    if (code !== undefined && code !== -32600 && code !== "-32600") {
      return false;
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof record?.message === "string"
        ? record.message
        : typeof asRecord(record?.error)?.message === "string"
          ? String(asRecord(record?.error)?.message)
          : typeof error === "string"
            ? error
            : "";
  return /(?:-32601|method not found|unknown method|unsupported method|unknown variant|unsupported desktop surface method|method is unavailable on the shared thread service|workspace file rpcs are unavailable|no handler for)/iu.test(
    message,
  );
}
