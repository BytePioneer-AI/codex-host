/** HTTP RPC helpers for FilesBody workbench (Git status & bounded content search). */
import {
  WEB_GIT_METHODS,
  WORKSPACE_CONTENT_SEARCH_METHOD,
  type WebGitReposResult,
  type WebGitStatusResult,
  type WorkspaceContentSearchResult,
} from "@codexhost/shared-contracts";

export class WorkbenchRpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "WorkbenchRpcError";
  }
}

function nextRpcId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `rpc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function callWorkbenchRpc<T>(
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
      rpcId: nextRpcId(),
      method,
      payload: { args },
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    throw new WorkbenchRpcError(`HTTP ${String(response.status)}`, "gateway/http-error");
  }
  const envelope = (await response.json()) as {
    result?: { ok: true; value: T } | { ok: false; error: { message?: string; code?: string } };
  };
  if (!envelope.result) {
    throw new WorkbenchRpcError("Invalid RPC response", "gateway/invalid-response");
  }
  if (!envelope.result.ok) {
    throw new WorkbenchRpcError(
      envelope.result.error.message ?? "Request failed",
      envelope.result.error.code ?? "gateway/internal",
    );
  }
  return envelope.result.value;
}

export function fetchGitRepos(sessionId: string, signal?: AbortSignal): Promise<WebGitReposResult> {
  return callWorkbenchRpc<WebGitReposResult>(WEB_GIT_METHODS.repos, { sessionId }, signal);
}

export function fetchGitStatus(
  sessionId: string,
  signal?: AbortSignal,
  repoPath?: string,
): Promise<WebGitStatusResult> {
  return callWorkbenchRpc<WebGitStatusResult>(
    WEB_GIT_METHODS.status,
    repoPath === undefined ? { sessionId } : { sessionId, repoPath },
    signal,
  );
}

export function searchWorkspaceContentRpc(
  sessionId: string,
  query: string,
  signal?: AbortSignal,
): Promise<WorkspaceContentSearchResult> {
  return callWorkbenchRpc<WorkspaceContentSearchResult>(
    WORKSPACE_CONTENT_SEARCH_METHOD,
    { sessionId, query, maxResults: 50 },
    signal,
  );
}
