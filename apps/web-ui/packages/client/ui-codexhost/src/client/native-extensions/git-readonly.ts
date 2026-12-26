/**
 * Typed read-only Git API (`api.git`) for Web native extensions.
 *
 * Strictly restricts all calls to `WEB_GIT_READONLY_METHODS`, validates parameters and responses
 * against `@codexhost/shared-contracts`, enforces extension abort lifecycles and read-only
 * flags, and exposes separate SSH vs Remote Peer transport capabilities.
 */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  WEB_GIT_READONLY_METHODS,
  gitWorkspaceTransportSchema,
  webGitReadonlySchemas,
  type GitRemoteCapabilities,
  type GitWorkspaceTransport,
  type JsonObject,
  type WebExtensionGitApi,
  type WebExtensionGitCapabilities,
  type WebExtensionGitRequestOptions,
  type WebGitReadonlyMethod,
  type WebGitReadonlyParams,
  type WebGitReadonlyResult,
  type WebGitReposResult,
  type WebGitStatusResult,
} from "@codexhost/shared-contracts";

const READONLY_METHOD_SET: ReadonlySet<string> = new Set(WEB_GIT_READONLY_METHODS);

const DEFAULT_REMOTE_CAPABILITIES: GitRemoteCapabilities = {
  ssh: { supported: true, readOnly: true },
  remotePeer: { supported: true, readOnly: true },
};

const DISABLED_REMOTE_CAPABILITIES: GitRemoteCapabilities = {
  ssh: { supported: false, readOnly: true },
  remotePeer: { supported: false, readOnly: true },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    "aborted" in value &&
    typeof (value as AbortSignal).aborted === "boolean" &&
    typeof (value as AbortSignal).addEventListener === "function"
  );
}

function cloneData<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

function extractTransport(details: unknown): GitWorkspaceTransport | undefined {
  if (!isPlainObject(details)) return undefined;
  const parsed = gitWorkspaceTransportSchema.safeParse(details.transport);
  return parsed.success ? parsed.data : undefined;
}

function extractReason(details: unknown): string | undefined {
  if (!isPlainObject(details)) return undefined;
  return typeof details.reason === "string" && details.reason.length > 0
    ? details.reason
    : undefined;
}

function toJsonDetails(details: unknown): JsonObject | undefined {
  if (!isPlainObject(details)) return undefined;
  try {
    return JSON.parse(JSON.stringify(details)) as JsonObject;
  } catch {
    return undefined;
  }
}

/** Structured read-only Git error preserving `git/*` codes, unavailable reasons, and transport. */
export class WebExtensionGitError extends Error {
  readonly code: string;
  readonly reason?: string | undefined;
  readonly transport?: GitWorkspaceTransport | undefined;
  readonly details?: JsonObject | undefined;

  constructor(
    message: string,
    code: string,
    options?: {
      readonly reason?: string | undefined;
      readonly transport?: GitWorkspaceTransport | undefined;
      readonly details?: JsonObject | undefined;
    },
  ) {
    super(message);
    this.name = "WebExtensionGitError";
    this.code = code;
    if (options?.reason !== undefined) this.reason = options.reason;
    if (options?.transport !== undefined) this.transport = options.transport;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export type WebExtensionGitRpcTransport = <M extends WebGitReadonlyMethod>(
  method: M,
  params: WebGitReadonlyParams<M>,
  signal?: AbortSignal,
) => Promise<WebGitReadonlyResult<M>>;

function validateReadonlyParams<M extends WebGitReadonlyMethod>(
  method: M,
  params: unknown,
): WebGitReadonlyParams<M> {
  if (!READONLY_METHOD_SET.has(method)) {
    throw new WebExtensionGitError(
      `Method "${String(method)}" is not permitted on the read-only Git API.`,
      WEB_GIT_ERROR_CODES.remoteUnsupported,
      { reason: "remote-unsupported" },
    );
  }
  const parsed = webGitReadonlySchemas[method].params.safeParse(params);
  if (!parsed.success) {
    const firstPath = parsed.error.issues[0]?.path[0];
    const code =
      firstPath === "path" || firstPath === "repoPath"
        ? WEB_GIT_ERROR_CODES.invalidPath
        : WEB_GIT_ERROR_CODES.invalidRequest;
    const message = parsed.error.issues[0]?.message ?? "Invalid Git request parameters.";
    throw new WebExtensionGitError(message, code);
  }
  return parsed.data as WebGitReadonlyParams<M>;
}

/** Default same-origin transport for read-only `POST api/codexhost/git/*` Typert RPCs. */
export async function callWebExtensionGitRpc<M extends WebGitReadonlyMethod>(
  method: M,
  params: WebGitReadonlyParams<M>,
  signal?: AbortSignal,
): Promise<WebGitReadonlyResult<M>> {
  const validatedParams = validateReadonlyParams(method, params);
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: randomUUID(),
      method,
      payload: { args: validatedParams },
    }),
    ...(signal === undefined ? {} : { signal }),
  });

  let envelope:
    | {
        result?:
          | { ok: true; value: unknown }
          | { ok: false; error: { code?: string; message?: string; details?: unknown } };
      }
    | undefined;
  try {
    envelope = (await response.json()) as typeof envelope;
  } catch (error) {
    if (signal?.aborted) {
      signal.throwIfAborted();
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw error;
    }
    if (response.status === 401 || response.status === 403) {
      throw new WebExtensionGitError(
        `HTTP ${String(response.status)}`,
        WEB_GIT_ERROR_CODES.permissionDenied,
        { reason: "permission-denied" },
      );
    }
    throw new WebExtensionGitError(
      response.ok ? `Invalid Git RPC response for ${method}` : `HTTP ${String(response.status)}`,
      WEB_GIT_ERROR_CODES.commandFailed,
    );
  }

  if (envelope?.result && envelope.result.ok === false) {
    const err = envelope.result.error;
    const code =
      typeof err?.code === "string" && err.code.length > 0
        ? err.code
        : WEB_GIT_ERROR_CODES.commandFailed;
    const details = toJsonDetails(err?.details);
    throw new WebExtensionGitError(err?.message ?? code, code, {
      reason: extractReason(err?.details),
      transport: extractTransport(err?.details),
      details,
    });
  }

  if (!response.ok || !envelope?.result || envelope.result.ok !== true) {
    if (response.status === 401 || response.status === 403) {
      throw new WebExtensionGitError(
        `HTTP ${String(response.status)}`,
        WEB_GIT_ERROR_CODES.permissionDenied,
        { reason: "permission-denied" },
      );
    }
    throw new WebExtensionGitError(
      `HTTP ${String(response.status)}`,
      WEB_GIT_ERROR_CODES.commandFailed,
    );
  }

  const parsedResult = webGitReadonlySchemas[method].result.safeParse(envelope.result.value);
  if (!parsedResult.success) {
    throw new WebExtensionGitError(
      `Invalid Git RPC result for ${method}.`,
      WEB_GIT_ERROR_CODES.commandFailed,
    );
  }
  return parsedResult.data as WebGitReadonlyResult<M>;
}

function freezeCapabilities(transports: GitRemoteCapabilities): WebExtensionGitCapabilities {
  return Object.freeze({
    readOnly: true as const,
    transports: Object.freeze({
      ssh: Object.freeze({ supported: Boolean(transports.ssh.supported), readOnly: true as const }),
      remotePeer: Object.freeze({
        supported: Boolean(transports.remotePeer.supported),
        readOnly: true as const,
      }),
    }),
    operations: Object.freeze([...WEB_GIT_READONLY_METHODS]),
  });
}

function normalizeGitError(error: unknown): never {
  if (error instanceof WebExtensionGitError) throw error;
  if (error instanceof Error && error.name === "AbortError") throw error;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    const record = error as { code: string; message?: unknown; details?: unknown };
    throw new WebExtensionGitError(
      typeof record.message === "string" && record.message.length > 0
        ? record.message
        : record.code,
      record.code,
      {
        reason: extractReason(record.details),
        transport: extractTransport(record.details),
        details: toJsonDetails(record.details),
      },
    );
  }
  throw error;
}

export interface CreateWebExtensionGitApiOptions {
  readonly extensionId: string;
  readonly signal: AbortSignal;
  readonly guard: () => void;
  readonly transport?: WebExtensionGitRpcTransport | undefined;
  readonly capabilities?: GitRemoteCapabilities | undefined;
}

/** Build the frozen, runtime-validated read-only `api.git` surface for one extension activation. */
export function createWebExtensionGitApi(
  options: CreateWebExtensionGitApiOptions,
): WebExtensionGitApi {
  const { extensionId, signal: extensionSignal, guard, transport } = options;
  const capabilities = freezeCapabilities(
    options.capabilities ??
      (transport === undefined ? DISABLED_REMOTE_CAPABILITIES : DEFAULT_REMOTE_CAPABILITIES),
  );

  const invoke = async <M extends WebGitReadonlyMethod>(
    method: M,
    rawParams: unknown,
    requestOptions?: WebExtensionGitRequestOptions,
  ): Promise<WebGitReadonlyResult<M>> => {
    guard();
    if (
      requestOptions !== undefined &&
      (typeof requestOptions !== "object" || requestOptions === null)
    ) {
      throw new WebExtensionGitError(
        `Web extension "${extensionId}" git request options must be an object.`,
        WEB_GIT_ERROR_CODES.invalidRequest,
      );
    }
    const callerSignal = requestOptions?.signal;
    if (callerSignal !== undefined && !isAbortSignal(callerSignal)) {
      throw new WebExtensionGitError(
        `Web extension "${extensionId}" git request signal must be an AbortSignal.`,
        WEB_GIT_ERROR_CODES.invalidRequest,
      );
    }
    if (callerSignal?.aborted) {
      callerSignal.throwIfAborted();
    }

    const validatedParams = validateReadonlyParams(method, rawParams);
    if (transport === undefined) {
      throw new WebExtensionGitError(
        "Read-only Git API transport is unavailable.",
        WEB_GIT_ERROR_CODES.remoteUnsupported,
        { reason: "remote-unsupported" },
      );
    }

    const combinedSignal =
      callerSignal !== undefined
        ? AbortSignal.any([extensionSignal, callerSignal])
        : extensionSignal;

    let rawResult: unknown;
    try {
      rawResult = await transport(method, validatedParams, combinedSignal);
    } catch (error) {
      normalizeGitError(error);
    }

    guard();
    const parsedResult = webGitReadonlySchemas[method].result.safeParse(rawResult);
    if (!parsedResult.success) {
      throw new WebExtensionGitError(
        `Invalid Git RPC result for ${method}.`,
        WEB_GIT_ERROR_CODES.commandFailed,
      );
    }

    const cloned = cloneData(parsedResult.data);
    if (method === WEB_GIT_METHODS.repos) {
      const reposResult = cloned as WebGitReposResult;
      return {
        ...reposResult,
        repos: reposResult.repos.map((repo) => ({
          ...repo,
          canWrite: false,
          removable: false,
        })),
      } as WebGitReadonlyResult<M>;
    }
    if (method === WEB_GIT_METHODS.status) {
      const statusResult = cloned as WebGitStatusResult;
      return {
        ...statusResult,
        canWrite: false,
      } as WebGitReadonlyResult<M>;
    }
    return cloned as WebGitReadonlyResult<M>;
  };

  return Object.freeze({
    capabilities,
    repos: (params, reqOptions) => invoke(WEB_GIT_METHODS.repos, params, reqOptions),
    status: (params, reqOptions) => invoke(WEB_GIT_METHODS.status, params, reqOptions),
    branches: (params, reqOptions) => invoke(WEB_GIT_METHODS.branches, params, reqOptions),
    log: (params, reqOptions) => invoke(WEB_GIT_METHODS.log, params, reqOptions),
    commitFiles: (params, reqOptions) => invoke(WEB_GIT_METHODS.commitFiles, params, reqOptions),
    diff: (params, reqOptions) => invoke(WEB_GIT_METHODS.diff, params, reqOptions),
  });
}
