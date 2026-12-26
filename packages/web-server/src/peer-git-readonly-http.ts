/**
 * Peer-side read-only Git HTTP endpoint (`POST /api/peer/v1/git/rpc`), called after auth and
 * same-origin gates in `peer-v1-http.ts`.
 *
 * Strictly restricts queries to the six read-only Git methods, confines repositories to
 * workspace-discovered repos (excluding manually added local repos), guards against symlink
 * escapes on working-tree diffs, bounds request/response payloads, and forces read-only flags.
 */

import { constants as fsConstants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  isValidGitRelativePath,
  REMOTE_PEER_HOST_ID_PREFIX,
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  WEB_GIT_READONLY_METHODS,
  webGitReadonlySchemas,
  type GitDiffScope,
  type WebGitBranchesResult,
  type WebGitCommitFilesResult,
  type WebGitDiffResult,
  type WebGitLogResult,
  type WebGitReadonlyMethod,
  type WebGitReposResult,
  type WebGitStatusResult,
} from "@codexhost/shared-contracts";
import { RpcError } from "./transport.ts";
import { CONTROL_CHAR_PATTERN, isInsideRoot, sanitizeGitOutput } from "./web-git-worktree.ts";

export const PEER_GIT_READONLY_HEADER = "x-codexhost-peer-git-readonly";
export const MAX_PEER_GIT_REQUEST_BYTES = 64 * 1024;
export const DEFAULT_MAX_PEER_GIT_RESPONSE_BYTES = 4 * 1024 * 1024;

export const PEER_GIT_READONLY_METHODS: ReadonlySet<string> = new Set(WEB_GIT_READONLY_METHODS);
const ALL_WEB_GIT_METHODS: ReadonlySet<string> = new Set(Object.values(WEB_GIT_METHODS));
const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_CONTROL_PREFIX = "remote-control:";
const DRAFT_PREFIX = "draft-";

export interface PeerGitReadonlyBackend {
  discoverRepos(sessionId: string, signal?: AbortSignal): Promise<WebGitReposResult>;
  status(sessionId: string, signal?: AbortSignal, repoPath?: string): Promise<WebGitStatusResult>;
  branches(
    sessionId: string,
    signal?: AbortSignal,
    repoPath?: string,
  ): Promise<WebGitBranchesResult>;
  log(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly limit?: number | undefined;
      readonly skip?: number | undefined;
      readonly all?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitLogResult>;
  commitFiles(
    sessionId: string,
    rawSha: string,
    signal?: AbortSignal,
    repoPath?: string,
  ): Promise<WebGitCommitFilesResult>;
  diff(
    params: {
      readonly sessionId: string;
      readonly repoPath?: string | undefined;
      readonly path: string;
      readonly scope: GitDiffScope;
      readonly commitSha?: string | undefined;
      readonly force?: boolean | undefined;
    },
    signal?: AbortSignal,
  ): Promise<WebGitDiffResult>;
}

export interface PeerGitReadonlyDeps {
  readonly enabled: boolean;
  readonly webGit?: PeerGitReadonlyBackend | undefined;
  resolveWorkspaceRoot(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> | string | undefined;
  readonly maxResponseBytes?: number | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPermissionErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

function isDisallowedPeerThreadId(threadId: string): boolean {
  return (
    threadId.length === 0 ||
    threadId.length > 1024 ||
    CONTROL_CHAR_PATTERN.test(threadId) ||
    threadId.startsWith(REMOTE_SESSION_PREFIX) ||
    threadId.startsWith(REMOTE_CONTROL_PREFIX) ||
    threadId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) ||
    threadId.startsWith(DRAFT_PREFIX)
  );
}

/** Scrub credential fragments and control noise before returning errors across host boundaries. */
export function sanitizeRemoteGitErrorMessage(raw: string): string {
  const cleaned = sanitizeGitOutput(raw)
    .replace(/(https?:\/\/)([^/\s@?#]+)@/giu, "$1***@")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [redacted]")
    .trim();
  return cleaned.length > 512 ? `${cleaned.slice(0, 512)}…` : cleaned;
}

function emptyReadonlyStatus(reason?: string): WebGitStatusResult {
  return {
    isGitRepo: false,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    conflicted: [],
    stagedTotals: { additions: 0, deletions: 0 },
    unstagedTotals: { additions: 0, deletions: 0 },
    canWrite: false,
    ...(reason === undefined ? {} : { reason }),
  };
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  const payload = Buffer.from(JSON.stringify(body));
  response
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(payload.byteLength),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      [PEER_GIT_READONLY_HEADER]: "1",
    })
    .end(payload);
}

function sendNoWorkspaceResult(
  response: ServerResponse,
  rpcId: string,
  readonlyMethod: WebGitReadonlyMethod,
): void {
  if (readonlyMethod === WEB_GIT_METHODS.repos) {
    sendJson(response, {
      type: "server-response",
      rpcId,
      result: {
        ok: true,
        value: { repos: [], reason: "no-workspace" } satisfies WebGitReposResult,
      },
    });
    return;
  }
  if (readonlyMethod === WEB_GIT_METHODS.status) {
    sendJson(response, {
      type: "server-response",
      rpcId,
      result: { ok: true, value: emptyReadonlyStatus("no-workspace") },
    });
    return;
  }
  sendError(
    response,
    rpcId,
    WEB_GIT_ERROR_CODES.notRepo,
    "Current workspace is not a Git repository.",
    { reason: "no-workspace" },
  );
}

function sendError(
  response: ServerResponse,
  rpcId: string,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  status = 200,
): void {
  sendJson(
    response,
    {
      type: "server-response",
      rpcId,
      result: {
        ok: false,
        error: { code, message: sanitizeRemoteGitErrorMessage(message), details },
      },
    },
    status,
  );
}

async function readBoundedBody(
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
): Promise<string | undefined> {
  const declared = Number(request.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_PEER_GIT_REQUEST_BYTES) {
    sendError(
      response,
      "invalid-request",
      WEB_GIT_ERROR_CODES.invalidRequest,
      "Request body too large.",
      {},
      413,
    );
    request.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      if (signal.aborted) return undefined;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buf.byteLength;
      if (total > MAX_PEER_GIT_REQUEST_BYTES) {
        sendError(
          response,
          "invalid-request",
          WEB_GIT_ERROR_CODES.invalidRequest,
          "Request body too large.",
          {},
          413,
        );
        request.resume();
        return undefined;
      }
      chunks.push(buf);
    }
  } catch {
    if (signal.aborted || request.destroyed || response.destroyed || response.writableEnded) {
      return undefined;
    }
    sendError(
      response,
      "invalid-request",
      WEB_GIT_ERROR_CODES.invalidRequest,
      "Failed to read request body.",
      {},
      400,
    );
    return undefined;
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

async function verifyConfinedRepoFilePath(repoRoot: string, relPath: string): Promise<void> {
  if (!isValidGitRelativePath(relPath)) {
    throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Invalid repository file path.");
  }
  let realRepoRoot: string;
  try {
    realRepoRoot = await realpath(repoRoot);
  } catch (error) {
    if (isPermissionErrno(error)) {
      throw new RpcError(
        WEB_GIT_ERROR_CODES.permissionDenied,
        "Permission denied accessing remote repository.",
        { reason: "permission-denied" },
      );
    }
    throw new RpcError(WEB_GIT_ERROR_CODES.notRepo, "Remote repository is unavailable.");
  }

  const finalAbs = resolve(realRepoRoot, relPath);
  if (!isInsideRoot(realRepoRoot, finalAbs) || finalAbs === realRepoRoot) {
    throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Path escapes repository root.");
  }

  const segments = relPath.split("/");
  let current = realRepoRoot;
  for (const segment of segments) {
    current = resolve(current, segment);
    try {
      await lstat(current);
    } catch (error) {
      if (isPermissionErrno(error)) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.permissionDenied,
          "Permission denied accessing repository file.",
          { reason: "permission-denied" },
        );
      }
      // Deleted or non-existent working tree file (valid for staged/head diffs of deleted paths).
      break;
    }
    let resolvedReal: string;
    try {
      resolvedReal = await realpath(current);
    } catch (error) {
      if (isPermissionErrno(error)) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.permissionDenied,
          "Permission denied accessing repository file.",
          { reason: "permission-denied" },
        );
      }
      throw new RpcError(
        WEB_GIT_ERROR_CODES.invalidPath,
        "Path target escapes or is unreachable inside repository root.",
      );
    }
    if (!isInsideRoot(realRepoRoot, resolvedReal)) {
      throw new RpcError(WEB_GIT_ERROR_CODES.invalidPath, "Path target escapes repository root.");
    }
    if (resolvedReal !== realRepoRoot) {
      const relTarget = relative(realRepoRoot, resolvedReal).split(sep).join("/");
      if (!isValidGitRelativePath(relTarget)) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.invalidPath,
          "Path target resolves to a forbidden repository path.",
        );
      }
    }
  }
}

async function assertNoInaccessibleGitMetadata(workspaceRoot: string): Promise<void> {
  let current = resolve(workspaceRoot);
  for (let depth = 0; depth < 64; depth++) {
    const gitEntry = join(current, ".git");
    try {
      const info = await lstat(gitEntry);
      const mode = info.isDirectory() ? fsConstants.R_OK | fsConstants.X_OK : fsConstants.R_OK;
      await access(gitEntry, mode);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EACCES" || code === "EPERM") {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.permissionDenied,
          "Git repository metadata is not accessible.",
          { reason: "permission-denied" },
        );
      }
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function discoverAllowedRemoteRepos(
  webGit: PeerGitReadonlyBackend,
  threadId: string,
  signal: AbortSignal,
): Promise<WebGitReposResult> {
  const discovered = await webGit.discoverRepos(threadId, signal);
  const repos = discovered.repos
    .filter((repo) => repo.kind !== "manual")
    .map((repo) => ({
      ...repo,
      canWrite: false,
      removable: false,
    }));
  if (
    repos.length === 0 &&
    discovered.reason !== "no-workspace" &&
    discovered.workspaceRoot !== undefined
  ) {
    await assertNoInaccessibleGitMetadata(discovered.workspaceRoot);
  }
  const defaultRepoRoot = repos[0]?.repoRoot;
  const reason =
    repos.length > 0
      ? undefined
      : discovered.reason === "no-workspace"
        ? "no-workspace"
        : "not-repo";
  return {
    ...(discovered.workspaceRoot !== undefined ? { workspaceRoot: discovered.workspaceRoot } : {}),
    repos,
    ...(defaultRepoRoot !== undefined ? { defaultRepoRoot } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

async function resolveAllowedRepoRoot(
  webGit: PeerGitReadonlyBackend,
  threadId: string,
  requestedRepoPath: string | undefined,
  signal: AbortSignal,
): Promise<
  | { readonly kind: "repo"; readonly repoRoot: string }
  | { readonly kind: "not-repo"; readonly reason: string }
> {
  const allowed = await discoverAllowedRemoteRepos(webGit, threadId, signal);
  if (requestedRepoPath === undefined) {
    if (allowed.defaultRepoRoot !== undefined) {
      return { kind: "repo", repoRoot: allowed.defaultRepoRoot };
    }
    return { kind: "not-repo", reason: allowed.reason ?? "not-repo" };
  }

  const directMatch = allowed.repos.find((entry) => entry.repoRoot === requestedRepoPath);
  if (directMatch !== undefined) {
    return { kind: "repo", repoRoot: directMatch.repoRoot };
  }

  if (
    allowed.repos.length === 0 ||
    !isAbsolute(requestedRepoPath) ||
    /^[\\/]{2}/u.test(requestedRepoPath)
  ) {
    throw new RpcError(
      WEB_GIT_ERROR_CODES.invalidPath,
      "Repository path is not accessible in this remote session.",
    );
  }

  let canonicalRequested: string;
  try {
    canonicalRequested = await realpath(requestedRepoPath);
  } catch {
    // Collapse all realpath failures (including EACCES/EPERM) to invalidPath to avoid leaking
    // existence or permission state of arbitrary host paths outside the allowed repository set.
    throw new RpcError(
      WEB_GIT_ERROR_CODES.invalidPath,
      "Repository path is not accessible in this remote session.",
    );
  }

  const matched = allowed.repos.find((entry) => entry.repoRoot === canonicalRequested);
  if (matched === undefined) {
    throw new RpcError(
      WEB_GIT_ERROR_CODES.invalidPath,
      "Repository path is not accessible in this remote session.",
    );
  }
  return { kind: "repo", repoRoot: matched.repoRoot };
}

async function handleReadonlyRpc(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerGitReadonlyDeps,
  signal: AbortSignal,
): Promise<void> {
  if (request.method !== "POST") {
    if (!response.destroyed && !response.writableEnded && !response.headersSent) {
      response
        .writeHead(405, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          [PEER_GIT_READONLY_HEADER]: "1",
        })
        .end("method not allowed");
    }
    request.resume();
    return;
  }

  if (!deps.enabled || !deps.webGit) {
    sendError(
      response,
      "unavailable",
      WEB_GIT_ERROR_CODES.remoteUnsupported,
      "Read-only remote Git inspection is unavailable on this peer.",
      { reason: "remote-unsupported" },
      503,
    );
    request.resume();
    return;
  }

  const rawBody = await readBoundedBody(request, response, signal);
  if (rawBody === undefined || signal.aborted || response.destroyed) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    sendError(
      response,
      "invalid-request",
      WEB_GIT_ERROR_CODES.invalidRequest,
      "Request body is not valid JSON.",
      {},
      400,
    );
    return;
  }
  if (!isPlainObject(parsed)) {
    sendError(
      response,
      "invalid-request",
      WEB_GIT_ERROR_CODES.invalidRequest,
      "Invalid client-request envelope.",
    );
    return;
  }

  const rpcId =
    typeof parsed.rpcId === "string" && parsed.rpcId.length > 0 && parsed.rpcId.length <= 256
      ? parsed.rpcId
      : "invalid-request";
  const method = parsed.method;
  if (parsed.type !== "client-request" || typeof method !== "string") {
    sendError(
      response,
      rpcId,
      WEB_GIT_ERROR_CODES.invalidRequest,
      "Invalid client-request envelope.",
    );
    return;
  }

  if (!PEER_GIT_READONLY_METHODS.has(method)) {
    if (ALL_WEB_GIT_METHODS.has(method)) {
      sendError(
        response,
        rpcId,
        WEB_GIT_ERROR_CODES.remoteUnsupported,
        "Write Git operations are not permitted on remote peer endpoints.",
        { reason: "remote-unsupported" },
      );
      return;
    }
    sendError(
      response,
      rpcId,
      WEB_GIT_ERROR_CODES.invalidRequest,
      "Method is not permitted on peer Git endpoint.",
    );
    return;
  }

  const readonlyMethod = method as WebGitReadonlyMethod;
  const payload = isPlainObject(parsed.payload) ? parsed.payload : undefined;
  const rawArgs = payload && isPlainObject(payload.args) ? payload.args : undefined;
  const validated = webGitReadonlySchemas[readonlyMethod].params.safeParse(rawArgs);
  if (!validated.success) {
    const firstPath = validated.error.issues[0]?.path[0];
    const code =
      firstPath === "path" || firstPath === "repoPath"
        ? WEB_GIT_ERROR_CODES.invalidPath
        : WEB_GIT_ERROR_CODES.invalidRequest;
    sendError(response, rpcId, code, "Invalid Git request parameters.");
    return;
  }

  const threadId = validated.data.sessionId;
  if (isDisallowedPeerThreadId(threadId)) {
    sendError(
      response,
      rpcId,
      WEB_GIT_ERROR_CODES.invalidRequest,
      "Invalid remote thread sessionId.",
    );
    return;
  }

  let workspaceRoot: string | undefined;
  try {
    workspaceRoot = await deps.resolveWorkspaceRoot(threadId, signal);
  } catch (error) {
    if (signal.aborted || response.destroyed) return;
    if (isPermissionErrno(error)) {
      sendError(
        response,
        rpcId,
        WEB_GIT_ERROR_CODES.permissionDenied,
        "Permission denied resolving remote session workspace.",
        { reason: "permission-denied" },
      );
      return;
    }
    workspaceRoot = undefined;
  }
  if (signal.aborted || response.destroyed) return;

  if (workspaceRoot === undefined) {
    sendError(
      response,
      rpcId,
      WEB_GIT_ERROR_CODES.permissionDenied,
      "Remote session workspace is unavailable or unauthorized.",
      { reason: "permission-denied" },
    );
    return;
  }

  if (workspaceRoot.length === 0) {
    sendNoWorkspaceResult(response, rpcId, readonlyMethod);
    return;
  }

  try {
    const info = await stat(workspaceRoot);
    if (!info.isDirectory()) {
      sendNoWorkspaceResult(response, rpcId, readonlyMethod);
      return;
    }
  } catch (error) {
    if (isPermissionErrno(error)) {
      sendError(
        response,
        rpcId,
        WEB_GIT_ERROR_CODES.permissionDenied,
        "Permission denied accessing remote workspace.",
        { reason: "permission-denied" },
      );
      return;
    }
    sendNoWorkspaceResult(response, rpcId, readonlyMethod);
    return;
  }

  const maxResponseBytes = deps.maxResponseBytes ?? DEFAULT_MAX_PEER_GIT_RESPONSE_BYTES;
  const webGit = deps.webGit;

  try {
    let value: unknown;
    switch (readonlyMethod) {
      case WEB_GIT_METHODS.repos: {
        value = await discoverAllowedRemoteRepos(webGit, threadId, signal);
        break;
      }
      case WEB_GIT_METHODS.status: {
        const params = validated.data as { sessionId: string; repoPath?: string };
        const resolved = await resolveAllowedRepoRoot(webGit, threadId, params.repoPath, signal);
        if (resolved.kind === "not-repo") {
          value = emptyReadonlyStatus(resolved.reason);
        } else {
          const rawStatus = await webGit.status(threadId, signal, resolved.repoRoot);
          value = { ...rawStatus, canWrite: false } satisfies WebGitStatusResult;
        }
        break;
      }
      case WEB_GIT_METHODS.branches: {
        const params = validated.data as { sessionId: string; repoPath?: string };
        const resolved = await resolveAllowedRepoRoot(webGit, threadId, params.repoPath, signal);
        if (resolved.kind === "not-repo") {
          throw new RpcError(
            WEB_GIT_ERROR_CODES.notRepo,
            "Current workspace is not a Git repository.",
            { reason: resolved.reason },
          );
        }
        value = await webGit.branches(threadId, signal, resolved.repoRoot);
        break;
      }
      case WEB_GIT_METHODS.log: {
        const params = validated.data as {
          sessionId: string;
          repoPath?: string;
          limit?: number;
          skip?: number;
          all?: boolean;
        };
        const resolved = await resolveAllowedRepoRoot(webGit, threadId, params.repoPath, signal);
        if (resolved.kind === "not-repo") {
          throw new RpcError(
            WEB_GIT_ERROR_CODES.notRepo,
            "Current workspace is not a Git repository.",
            { reason: resolved.reason },
          );
        }
        value = await webGit.log(
          {
            sessionId: threadId,
            repoPath: resolved.repoRoot,
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.skip !== undefined ? { skip: params.skip } : {}),
            ...(params.all !== undefined ? { all: params.all } : {}),
          },
          signal,
        );
        break;
      }
      case WEB_GIT_METHODS.commitFiles: {
        const params = validated.data as { sessionId: string; repoPath?: string; sha: string };
        const resolved = await resolveAllowedRepoRoot(webGit, threadId, params.repoPath, signal);
        if (resolved.kind === "not-repo") {
          throw new RpcError(
            WEB_GIT_ERROR_CODES.notRepo,
            "Current workspace is not a Git repository.",
            { reason: resolved.reason },
          );
        }
        value = await webGit.commitFiles(threadId, params.sha, signal, resolved.repoRoot);
        break;
      }
      case WEB_GIT_METHODS.diff: {
        const params = validated.data as {
          sessionId: string;
          repoPath?: string;
          path: string;
          scope: GitDiffScope;
          commitSha?: string;
          force?: boolean;
        };
        const resolved = await resolveAllowedRepoRoot(webGit, threadId, params.repoPath, signal);
        if (resolved.kind === "not-repo") {
          throw new RpcError(
            WEB_GIT_ERROR_CODES.notRepo,
            "Current workspace is not a Git repository.",
            { reason: resolved.reason },
          );
        }
        if (params.scope !== "commit") {
          await verifyConfinedRepoFilePath(resolved.repoRoot, params.path);
        }
        value = await webGit.diff(
          {
            sessionId: threadId,
            repoPath: resolved.repoRoot,
            path: params.path,
            scope: params.scope,
            ...(params.commitSha !== undefined ? { commitSha: params.commitSha } : {}),
            ...(params.force !== undefined ? { force: params.force } : {}),
          },
          signal,
        );
        break;
      }
    }

    if (signal.aborted || response.destroyed) return;

    const envelope = { type: "server-response", rpcId, result: { ok: true, value } };
    const serialized = Buffer.from(JSON.stringify(envelope));
    if (serialized.byteLength > maxResponseBytes) {
      if (readonlyMethod === WEB_GIT_METHODS.diff) {
        const diffVal = value as WebGitDiffResult;
        const boundedDiff: WebGitDiffResult = {
          path: diffVal.path,
          ...(diffVal.originalPath !== undefined ? { originalPath: diffVal.originalPath } : {}),
          status: diffVal.status,
          scope: diffVal.scope,
          ...(diffVal.commitSha !== undefined ? { commitSha: diffVal.commitSha } : {}),
          binary: diffVal.binary,
          tooLarge: true,
          totalLines: diffVal.totalLines,
          additions: diffVal.additions,
          deletions: diffVal.deletions,
          patch: "",
          truncatedReason: "Diff exceeds the remote transfer size limit.",
        };
        sendJson(response, {
          type: "server-response",
          rpcId,
          result: { ok: true, value: boundedDiff },
        });
        return;
      }
      sendError(
        response,
        rpcId,
        WEB_GIT_ERROR_CODES.commandFailed,
        "Remote Git response exceeded the maximum transfer size.",
        { reason: "response-too-large" },
      );
      return;
    }

    if (response.destroyed || response.writableEnded || response.headersSent) return;
    response
      .writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(serialized.byteLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        [PEER_GIT_READONLY_HEADER]: "1",
      })
      .end(serialized);
  } catch (error) {
    if (signal.aborted || response.destroyed || response.writableEnded) return;
    if (error instanceof RpcError) {
      sendError(
        response,
        rpcId,
        error.code,
        error.message,
        isPlainObject(error.details) ? error.details : {},
      );
      return;
    }
    if (isPermissionErrno(error)) {
      sendError(
        response,
        rpcId,
        WEB_GIT_ERROR_CODES.permissionDenied,
        "Permission denied executing remote Git query.",
        { reason: "permission-denied" },
      );
      return;
    }
    sendError(
      response,
      rpcId,
      WEB_GIT_ERROR_CODES.commandFailed,
      error instanceof Error ? error.message : "Remote Git query failed.",
    );
  }
}

export async function servePeerGitReadonly(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerGitReadonlyDeps,
): Promise<void> {
  const lifetime = new AbortController();
  const abort = (): void => {
    if (!response.writableEnded) lifetime.abort(new Error("Peer request connection closed"));
  };
  const onRequestClose = (): void => {
    if (!request.complete) abort();
  };
  response.once("close", abort);
  request.once("aborted", abort);
  request.once("close", onRequestClose);
  try {
    await handleReadonlyRpc(request, response, deps, lifetime.signal);
  } finally {
    response.off("close", abort);
    request.off("aborted", abort);
    request.off("close", onRequestClose);
  }
}
