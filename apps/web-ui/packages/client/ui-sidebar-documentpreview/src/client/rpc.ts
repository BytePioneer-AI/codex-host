/**
 * The paged read this type performs, bound to the Client Remote.
 *
 * Content is the consumer's business: the `file` resource carries metadata only,
 * and the text arrives here one page of lines at a time. The endpoint takes a
 * session and a workspace path while a tab carries a `dsh-resource://file/`
 * session address, so this module also owns that translation.
 */
import type { RemoteResult } from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  WorkspaceFileBytes,
  WorkspaceFileRange,
  WorkspaceFileText,
} from "@deepseek-ai/dsh-api-workspace-files/types";
import { parseFileAddress } from "@deepseek-ai/dsh-util-workspace-path";

/** The slice of the Client Remote this package calls. */
export interface WorkspaceFilesReadRemote {
  readonly workspaceFiles: {
    /**
     * Read one page of lines.
     * @param sessionId - the session whose workspace resolves `path`.
     * @param path - workspace path, absolute or relative to the workspace root.
     * @param range - 1-based start line; the Host's page cap applies when `limit` is absent.
     * @param signal - cancels the call.
     * @returns the page, or the failure the Host declares.
     */
    read(
      sessionId: SessionId,
      path: string,
      range: WorkspaceFileRange,
      signal?: AbortSignal,
    ): Promise<RemoteResult<WorkspaceFileText>>;
  };
}

/**
 * The read one page performs, injected so the face stays host-free.
 *
 * The session travels with the call because the endpoint resolves the workspace
 * root from it: the same path means different files in different sessions. A
 * Remote call does not reject: the result carries the failure.
 */
export type ReadWorkspaceFilePage = (
  sessionId: SessionId,
  path: string,
  offset: number,
  signal: AbortSignal,
) => Promise<RemoteResult<WorkspaceFileText>>;

/** The file one tab reads: the session the read runs under and the path handed to the Host. */
export interface SessionFile {
  /** The Session whose workspace resolves relative paths. */
  readonly sessionId: SessionId;
  /** The path the Host receives, absolute or relative to the addressed Session's workspace. */
  readonly path: string;
}

/**
 * The session and path one `dsh-resource://file/…` address names.
 *
 * A `session` address names its own session and a relative or absolute path, so
 * a tab addressed into another session reads from that session. An `absolute`
 * address carries no session and cannot be read here. The registry routes only
 * session-scoped `file` addresses to this type, so an address `parseFileAddress`
 * rejects or that carries no session is a programming error and throws.
 * @param address - a tab's `dsh-resource://file/…` address.
 * @returns the session and the path to hand the endpoint.
 */
export function hostFileOf(address: string): SessionFile {
  const parsed = parseFileAddress(address);
  if (parsed?.scope !== "session")
    throw new Error(`ui-sidebar-documentpreview: not a session file address "${address}"`);
  // The address is a string boundary: its id segment is the Session id it names.
  return { sessionId: parsed.sessionId as SessionId, path: parsed.path };
}

/**
 * Bind the paged read to one Remote face. The page length is the Host's
 * configured cap, so no `limit` travels.
 * @param remote - the Client Remote carrying the `workspaceFiles` namespace.
 * @returns the read the face performs.
 */
export function createReadPage(remote: WorkspaceFilesReadRemote): ReadWorkspaceFilePage {
  return (sessionId, path, offset, signal) =>
    remote.workspaceFiles.read(sessionId, path, { offset }, signal);
}

/** Document bytes borrowed read-only by renderers; copy before transferring to a Worker. */
export type DocumentFileBytes = WorkspaceFileBytes<Uint8Array<ArrayBuffer>>;

/**
 * Read a complete file through the Host endpoint.
 * @param file - Session and path decoded from the tab address.
 * @param signal - owning tab lifetime.
 * @returns complete native bytes, including declared failures.
 */
export type ReadDocumentBytes = (
  file: SessionFile,
  signal: AbortSignal,
) => Promise<RemoteResult<DocumentFileBytes>>;

export interface WorkspaceFileWriteRequest {
  readonly sessionId: SessionId;
  readonly path: string;
  readonly content: string;
  readonly expectedVersion?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly force?: boolean | undefined;
}

export interface WorkspaceFileWriteSuccess {
  readonly ok: true;
  readonly version: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export interface WorkspaceFileWriteConflict {
  readonly ok: false;
  readonly conflict: true;
  readonly currentVersion: string;
  readonly currentSha256: string;
  readonly currentContent?: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

export type WorkspaceFileWriteResult = WorkspaceFileWriteSuccess | WorkspaceFileWriteConflict;

export class WorkspaceFileWriteRpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "WorkspaceFileWriteRpcError";
  }
}

export type WriteWorkspaceFile = (
  request: WorkspaceFileWriteRequest,
  signal?: AbortSignal,
) => Promise<WorkspaceFileWriteResult>;

const WORKSPACE_FILE_WRITE_METHOD = "codexhost/workspaceFiles/write";

function nextRpcId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `wf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Create the browser RPC caller for `codexhost/workspaceFiles/write`. */
export function createWriteWorkspaceFile(): WriteWorkspaceFile {
  return async (request, signal) => {
    const response = await fetch(`api/${WORKSPACE_FILE_WRITE_METHOD}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      ...(signal ? { signal } : {}),
      body: JSON.stringify({
        type: "client-request",
        rpcId: nextRpcId(),
        method: WORKSPACE_FILE_WRITE_METHOD,
        payload: {
          args: {
            sessionId: request.sessionId,
            path: request.path,
            content: request.content,
            ...(request.expectedVersion !== undefined
              ? { expectedVersion: request.expectedVersion }
              : {}),
            ...(request.expectedSha256 !== undefined
              ? { expectedSha256: request.expectedSha256 }
              : {}),
            ...(request.force === true ? { force: true } : {}),
          },
        },
      }),
    });
    if (!response.ok) {
      throw new WorkspaceFileWriteRpcError(
        `HTTP ${String(response.status)}`,
        `http/${String(response.status)}`,
      );
    }
    const envelope = (await response.json()) as {
      result?:
        | { ok: true; value: WorkspaceFileWriteResult }
        | { ok: false; error: { code?: string; message?: string; details?: unknown } };
    };
    const result = envelope.result;
    if (!result) {
      throw new WorkspaceFileWriteRpcError("Invalid server response", "gateway/invalid");
    }
    if (!result.ok) {
      throw new WorkspaceFileWriteRpcError(
        result.error.message ?? "Write failed",
        result.error.code ?? "gateway/internal",
        result.error.details,
      );
    }
    return result.value;
  };
}
