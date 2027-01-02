import { statSync } from "node:fs";
import path from "node:path";
import type {
  AgentCapabilities,
  ClientSideConnection,
  DeleteSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  McpServer,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import type { AcpProcess } from "./acp-process.js";
import { GenericAcpError } from "./generic-acp-errors.js";
import type { AcpSessionRouter } from "./session-router.js";

export const MAX_ADDITIONAL_DIRECTORIES = 32;
const DEFAULT_SESSION_OP_TIMEOUT_MS = 60_000;
const DEFAULT_DELETE_TIMEOUT_MS = 30_000;
const MAX_SESSION_ID_LENGTH = 512;

export type AcpSessionOpsTransport = Pick<AcpProcess, "bounded"> & {
  readonly connection: Pick<
    ClientSideConnection,
    "loadSession" | "resumeSession" | "unstable_forkSession" | "deleteSession"
  >;
};

export interface ValidateAdditionalDirectoriesOptions {
  readonly maxCount?: number;
}

export interface LoadAcpSessionParams {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers?: readonly McpServer[];
  readonly additionalDirectories?: readonly string[];
  /** Optional agent capabilities to preflight `loadSession` and `additionalDirectories`. */
  readonly capabilities?: AgentCapabilities;
  readonly _meta?: Record<string, unknown> | null;
}

export interface LoadAcpSessionResult {
  readonly response: LoadSessionResponse;
  readonly replayNotifications: readonly SessionNotification[];
  readonly replayOverflow: boolean;
}

export interface ResumeAcpSessionParams {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers?: readonly McpServer[];
  readonly additionalDirectories?: readonly string[];
  readonly _meta?: Record<string, unknown> | null;
}

export interface ForkAcpSessionParams {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mcpServers?: readonly McpServer[];
  readonly additionalDirectories?: readonly string[];
  readonly _meta?: Record<string, unknown> | null;
}

function assertValidSessionId(sessionId: string, operation: string): string {
  if (
    typeof sessionId !== "string" ||
    sessionId.trim().length === 0 ||
    sessionId.length > MAX_SESSION_ID_LENGTH ||
    sessionId.includes("\0")
  ) {
    throw new GenericAcpError("invalidRequest", `ACP ${operation} requires a valid sessionId`);
  }
  return sessionId;
}

function assertAbsoluteCwd(cwd: string, operation: string): string {
  if (
    typeof cwd !== "string" ||
    cwd.trim().length === 0 ||
    cwd.includes("\0") ||
    !path.isAbsolute(cwd.trim())
  ) {
    throw new GenericAcpError(
      "invalidRequest",
      `ACP ${operation} requires an absolute working directory path`,
    );
  }
  return path.resolve(cwd.trim());
}

/**
 * Validates ACP `additionalDirectories`: every entry must be an absolute path
 * pointing to an existing directory, deduplicated in order, within `maxCount`.
 */
export function validateAdditionalDirectories(
  dirs: readonly string[] | undefined,
  options: ValidateAdditionalDirectoriesOptions = {},
): string[] {
  if (!dirs || dirs.length === 0) return [];
  const maxCount = options.maxCount ?? MAX_ADDITIONAL_DIRECTORIES;
  if (!Number.isSafeInteger(maxCount) || maxCount < 1) {
    throw new GenericAcpError("invalidRequest", "additionalDirectories maxCount must be positive");
  }
  if (dirs.length > maxCount) {
    throw new GenericAcpError(
      "invalidRequest",
      `additionalDirectories exceeds maximum limit of ${maxCount}`,
    );
  }
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const entry of dirs) {
    if (typeof entry !== "string" || entry.trim().length === 0 || entry.includes("\0")) {
      throw new GenericAcpError(
        "invalidRequest",
        "additionalDirectories entries must be non-empty paths without NUL bytes",
      );
    }
    const trimmed = entry.trim();
    if (!path.isAbsolute(trimmed)) {
      throw new GenericAcpError(
        "invalidRequest",
        `additionalDirectory must be an absolute path: "${entry}"`,
      );
    }
    const resolved = path.resolve(trimmed);
    let isDirectory = false;
    try {
      isDirectory = statSync(resolved).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new GenericAcpError(
        "invalidRequest",
        `additionalDirectory does not exist or is not a directory: "${entry}"`,
      );
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      validated.push(resolved);
    }
  }
  return validated;
}

function resolveAdditionalDirectoriesForRequest(
  dirs: readonly string[] | undefined,
  capabilities: AgentCapabilities | undefined,
  enforceCapability: boolean,
): string[] | undefined {
  if (!dirs || dirs.length === 0) return undefined;
  const validated = validateAdditionalDirectories(dirs);
  if (validated.length === 0) return undefined;
  if (enforceCapability && capabilities?.sessionCapabilities?.additionalDirectories == null) {
    throw new GenericAcpError(
      "unsupported",
      "ACP agent does not advertise sessionCapabilities.additionalDirectories",
    );
  }
  return validated;
}

/**
 * Loads an existing ACP session under `router.startReplay()`, capturing all replayed
 * `session/update` notifications and returning `{ response, replayNotifications, replayOverflow }`.
 */
export async function loadAcpSession(
  acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "loadSession">;
  },
  router: AcpSessionRouter,
  params: LoadAcpSessionParams,
  timeoutMs = DEFAULT_SESSION_OP_TIMEOUT_MS,
): Promise<LoadAcpSessionResult> {
  if (params.capabilities !== undefined && params.capabilities.loadSession !== true) {
    throw new GenericAcpError("unsupported", "ACP agent does not advertise loadSession capability");
  }
  const sessionId = assertValidSessionId(params.sessionId, "session/load");
  const cwd = assertAbsoluteCwd(params.cwd, "session/load");
  const additionalDirectories = resolveAdditionalDirectoriesForRequest(
    params.additionalDirectories,
    params.capabilities,
    params.capabilities !== undefined,
  );

  const request: LoadSessionRequest = {
    sessionId,
    cwd,
    mcpServers: params.mcpServers ? [...params.mcpServers] : [],
    ...(additionalDirectories ? { additionalDirectories } : {}),
    ...(params._meta !== undefined ? { _meta: params._meta } : {}),
  };

  const previousSessionId = router.sessionId;
  router.sessionId = sessionId;
  router.startReplay();
  try {
    const response = await acp.bounded(acp.connection.loadSession(request), timeoutMs);
    const replayOverflow = router.replayOverflow;
    const replayNotifications = router.takeReplay();
    return { response, replayNotifications, replayOverflow };
  } catch (error) {
    router.sessionId = previousSessionId;
    router.takeReplay();
    throw error;
  } finally {
    router.setIdle();
  }
}

/** Resumes an existing ACP session without history replay (`session/resume`). */
export async function resumeAcpSession(
  acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "resumeSession">;
  },
  capabilities: AgentCapabilities | undefined,
  params: ResumeAcpSessionParams,
  timeoutMs = DEFAULT_SESSION_OP_TIMEOUT_MS,
): Promise<ResumeSessionResponse> {
  if (capabilities?.sessionCapabilities?.resume == null) {
    throw new GenericAcpError(
      "unsupported",
      "ACP agent does not advertise session/resume capability",
    );
  }
  const sessionId = assertValidSessionId(params.sessionId, "session/resume");
  const cwd = assertAbsoluteCwd(params.cwd, "session/resume");
  const additionalDirectories = resolveAdditionalDirectoriesForRequest(
    params.additionalDirectories,
    capabilities,
    true,
  );

  const request: ResumeSessionRequest = {
    sessionId,
    cwd,
    ...(params.mcpServers !== undefined ? { mcpServers: [...params.mcpServers] } : {}),
    ...(additionalDirectories ? { additionalDirectories } : {}),
    ...(params._meta !== undefined ? { _meta: params._meta } : {}),
  };

  return acp.bounded(acp.connection.resumeSession(request), timeoutMs);
}

/**
 * Forks an existing ACP session (`unstable_forkSession`) and rejects responses that
 * omit a valid new `sessionId` or return the source `sessionId` unchanged.
 */
export async function forkAcpSession(
  acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "unstable_forkSession">;
  },
  capabilities: AgentCapabilities | undefined,
  params: ForkAcpSessionParams,
  timeoutMs = DEFAULT_SESSION_OP_TIMEOUT_MS,
): Promise<ForkSessionResponse> {
  if (capabilities?.sessionCapabilities?.fork == null) {
    throw new GenericAcpError(
      "unsupported",
      "ACP agent does not advertise session/fork capability",
    );
  }
  const sessionId = assertValidSessionId(params.sessionId, "session/fork");
  const cwd = assertAbsoluteCwd(params.cwd, "session/fork");
  const additionalDirectories = resolveAdditionalDirectoriesForRequest(
    params.additionalDirectories,
    capabilities,
    true,
  );

  const request: ForkSessionRequest = {
    sessionId,
    cwd,
    ...(params.mcpServers !== undefined ? { mcpServers: [...params.mcpServers] } : {}),
    ...(additionalDirectories ? { additionalDirectories } : {}),
    ...(params._meta !== undefined ? { _meta: params._meta } : {}),
  };

  const response = await acp.bounded(acp.connection.unstable_forkSession(request), timeoutMs);
  if (
    typeof response.sessionId !== "string" ||
    response.sessionId.trim().length === 0 ||
    response.sessionId.length > MAX_SESSION_ID_LENGTH
  ) {
    throw new GenericAcpError(
      "protocolError",
      "ACP session/fork did not return a valid new sessionId",
    );
  }
  if (response.sessionId === sessionId) {
    throw new GenericAcpError(
      "protocolError",
      `ACP session/fork returned the source sessionId "${sessionId}" instead of a new session`,
    );
  }
  return response;
}

/** Deletes an existing ACP session (`session/delete`). */
export async function deleteAcpSession(
  acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "deleteSession">;
  },
  capabilities: AgentCapabilities | undefined,
  sessionId: string,
  timeoutMs = DEFAULT_DELETE_TIMEOUT_MS,
): Promise<DeleteSessionResponse> {
  if (capabilities?.sessionCapabilities?.delete == null) {
    throw new GenericAcpError(
      "unsupported",
      "ACP agent does not advertise session/delete capability",
    );
  }
  const validId = assertValidSessionId(sessionId, "session/delete");
  return acp.bounded(acp.connection.deleteSession({ sessionId: validId }), timeoutMs);
}
