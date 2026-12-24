/**
 * Hub-side read-only remote Git proxy for SSH and Remote Peer workspaces.
 *
 * Wraps the six read-only `codexhost/git/*` RPC methods on `RpcRegistry` without modifying
 * `web-git.ts`: local sessions delegate unchanged to `WebGit`, while remote sessions route
 * exclusively to the authorized Peer or SSH endpoint and never fall back to local paths.
 */

import { randomUUID } from "node:crypto";
import {
  REMOTE_PEER_HOST_ID_PREFIX,
  WEB_GIT_ERROR_CODES,
  WEB_GIT_METHODS,
  webGitBranchesParamsSchema,
  webGitCommitFilesParamsSchema,
  webGitDiffParamsSchema,
  webGitLogParamsSchema,
  webGitReadonlySchemas,
  webGitReposParamsSchema,
  webGitStatusParamsSchema,
  type GitRemoteCapabilities,
  type GitWorkspaceTransport,
  type WebGitReadonlyMethod,
  type WebGitReadonlyParams,
  type WebGitReadonlyResult,
  type WebGitReposResult,
  type WebGitStatusResult,
} from "@codexhost/shared-contracts";
import type { z } from "zod";
import { isDesktopSshHost } from "./desktop-ssh-files.ts";
import {
  DEFAULT_MAX_PEER_GIT_RESPONSE_BYTES,
  PEER_GIT_READONLY_HEADER,
  sanitizeRemoteGitErrorMessage,
  type PeerGitReadonlyBackend,
} from "./peer-git-readonly-http.ts";
import { peerOutboundFetch } from "./peer-outbound-proxy.ts";
import {
  isRemoteWorkspaceScopeId,
  type PeerWorkspaceFileEndpoint,
} from "./remote-peer-workspace-files.ts";
import { remoteSessionIdentity } from "./remote-sessions.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcContext, type RpcRegistry } from "./transport.ts";

export interface RemoteGitReadonlySessionResolver {
  resolveDraftCanonicalId(sessionId: string): {
    readonly isDraft: boolean;
    readonly canonicalId?: string;
    readonly hostId?: string;
  };
  peerClient(hostId: string): PeerWorkspaceFileEndpoint | undefined;
  fileEndpoint?(hostId: string, threadId: string): Promise<PeerWorkspaceFileEndpoint | undefined>;
  isRemoteHostOffline?(hostId: string): boolean;
}

export interface RemoteGitReadonlyOptions {
  /** Separate capability switches for SSH and Remote Peer transports. */
  readonly capabilities?: {
    readonly ssh?: boolean | undefined;
    readonly remotePeer?: boolean | undefined;
  };
  readonly rpcTimeoutMs?: number | undefined;
  readonly maxResponseBytes?: number | undefined;
  readonly maxConcurrentPerPeer?: number | undefined;
  readonly maxConcurrentTotal?: number | undefined;
}

type ResolvedRemoteGitTarget =
  | {
      readonly kind: "peer";
      readonly peer: PeerWorkspaceFileEndpoint;
      readonly hostId: string;
      readonly threadId: string;
      readonly transport: "ssh" | "remote-peer";
    }
  | {
      readonly kind: "error";
      readonly code: string;
      readonly message: string;
      readonly details: Record<string, unknown>;
    };

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONCURRENT_PER_PEER = 8;
const DEFAULT_MAX_CONCURRENT_TOTAL = 24;
const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_CONTROL_PREFIX = "remote-control:";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNestedRemoteThreadId(threadId: string): boolean {
  return (
    threadId.startsWith(REMOTE_SESSION_PREFIX) ||
    threadId.startsWith(REMOTE_CONTROL_PREFIX) ||
    threadId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)
  );
}

class ResponseTooLargeError extends Error {
  constructor() {
    super("Remote Git response exceeded size limit");
  }
}

async function readBoundedText(
  upstream: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const declared = upstream.headers.get("content-length");
  if (declared !== null) {
    const size = Number(declared);
    if (Number.isFinite(size) && size > maxBytes) {
      await upstream.body?.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
  }
  if (!upstream.body) return "";
  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError();
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function isTypertServerResponseEnvelope(value: unknown): value is {
  type: "server-response";
  rpcId: string;
  result: {
    ok: boolean;
    value?: unknown;
    error?: { code: string; message: string; details?: Record<string, unknown> };
  };
} {
  if (!isPlainObject(value)) return false;
  if (value.type !== "server-response" || typeof value.rpcId !== "string") return false;
  if (!isPlainObject(value.result) || typeof value.result.ok !== "boolean") return false;
  if (value.result.ok === false) {
    const err = value.result.error;
    if (!isPlainObject(err) || typeof err.code !== "string" || typeof err.message !== "string") {
      return false;
    }
  }
  return true;
}

function inferDraftTransport(
  hostId: string | undefined,
  peer?: PeerWorkspaceFileEndpoint,
): GitWorkspaceTransport | undefined {
  if (!hostId) return undefined;
  if (hostId.startsWith(REMOTE_CONTROL_PREFIX)) return "remote-control";
  if (isDesktopSshHost(hostId) || peer?.record.transportKind === "ssh") return "ssh";
  if (hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) return "remote-peer";
  return undefined;
}

function mapUpstreamErrorCode(code: string): string {
  if (code.startsWith("git/")) return code;
  if (code === "remote/auth-error") return WEB_GIT_ERROR_CODES.permissionDenied;
  if (code === "remote/offline") return WEB_GIT_ERROR_CODES.remoteOffline;
  if (code === "remote/timeout") return WEB_GIT_ERROR_CODES.timeout;
  if (code === "gateway/bad-request") return WEB_GIT_ERROR_CODES.invalidRequest;
  if (code === "gateway/lookup-not-found") return WEB_GIT_ERROR_CODES.permissionDenied;
  return WEB_GIT_ERROR_CODES.commandFailed;
}

export class RemoteGitReadonly {
  private readonly sshEnabled: boolean;
  private readonly remotePeerEnabled: boolean;
  private readonly rpcTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxConcurrentPerPeer: number;
  private readonly maxConcurrentTotal: number;
  private activeTotal = 0;
  private readonly activeByHost = new Map<string, number>();

  constructor(
    private readonly resolver: RemoteGitReadonlySessionResolver,
    private readonly localWebGit: PeerGitReadonlyBackend,
    options: RemoteGitReadonlyOptions = {},
  ) {
    this.sshEnabled = options.capabilities?.ssh ?? true;
    this.remotePeerEnabled = options.capabilities?.remotePeer ?? true;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_PEER_GIT_RESPONSE_BYTES;
    this.maxConcurrentPerPeer = options.maxConcurrentPerPeer ?? DEFAULT_MAX_CONCURRENT_PER_PEER;
    this.maxConcurrentTotal = options.maxConcurrentTotal ?? DEFAULT_MAX_CONCURRENT_TOTAL;
  }

  /** Explicit separate read-only capability declarations for SSH and Remote Peer transports. */
  getCapabilities(): GitRemoteCapabilities {
    return {
      ssh: { supported: this.sshEnabled, readOnly: true },
      remotePeer: { supported: this.remotePeerEnabled, readOnly: true },
    };
  }

  private acquireSlot(hostId: string): (() => void) | undefined {
    const peerCount = this.activeByHost.get(hostId) ?? 0;
    if (this.activeTotal >= this.maxConcurrentTotal || peerCount >= this.maxConcurrentPerPeer) {
      return undefined;
    }
    this.activeTotal += 1;
    this.activeByHost.set(hostId, peerCount + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeTotal = Math.max(0, this.activeTotal - 1);
      const next = (this.activeByHost.get(hostId) ?? 1) - 1;
      if (next <= 0) this.activeByHost.delete(hostId);
      else this.activeByHost.set(hostId, next);
    };
  }

  private async raceEndpointWithSignal<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (signal === undefined) return promise;
    if (signal.aborted) {
      // Prevent unhandled rejection if the shared tunnel promise settles later.
      promise.catch(() => undefined);
      throw signal.reason ?? new Error("Aborted");
    }
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = () => {
        promise.catch(() => undefined);
        rejectPromise(signal.reason ?? new Error("Aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolvePromise(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          rejectPromise(error);
        },
      );
    });
  }

  /**
   * Resolve a remote sessionId to an authorized connected SSH or Remote Peer endpoint, or a
   * structured error distinguishing offline, permission-denied, and unsupported states.
   */
  async resolveTarget(sessionId: string, signal?: AbortSignal): Promise<ResolvedRemoteGitTarget> {
    if (sessionId.startsWith(REMOTE_CONTROL_PREFIX)) {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.remoteUnsupported,
        message: "Remote Git inspection is not supported for Remote Control sessions.",
        details: { reason: "host-unsupported", transport: "remote-control" },
      };
    }

    const draft = this.resolver.resolveDraftCanonicalId(sessionId);
    let targetId = sessionId;
    if (draft.isDraft) {
      if (!draft.canonicalId) {
        const draftPeer = draft.hostId ? this.resolver.peerClient(draft.hostId) : undefined;
        const transport = inferDraftTransport(draft.hostId, draftPeer);
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.remoteUnsupported,
          message: "Send the first message to create the remote thread before inspecting Git.",
          details: {
            reason: "unsubmitted-draft",
            ...(transport !== undefined ? { transport } : {}),
          },
        };
      }
      targetId = draft.canonicalId;
    } else if (sessionId.startsWith(`${REMOTE_SESSION_PREFIX}draft-`)) {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.permissionDenied,
        message: "Unknown or expired remote draft session.",
        details: { reason: "permission-denied" },
      };
    }

    let identity: { hostId: string; threadId: string } | undefined;
    try {
      identity = remoteSessionIdentity(targetId);
    } catch {
      identity = undefined;
    }
    if (!identity || isNestedRemoteThreadId(identity.threadId)) {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.invalidRequest,
        message: "Invalid remote thread identity.",
        details: { reason: "invalid-identity" },
      };
    }

    if (isDesktopSshHost(identity.hostId)) {
      if (!this.sshEnabled || this.resolver.fileEndpoint === undefined) {
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.remoteUnsupported,
          message: "Read-only Git inspection over SSH is not enabled on this host.",
          details: { reason: "transport-disabled", transport: "ssh" },
        };
      }
      let endpoint: PeerWorkspaceFileEndpoint | undefined;
      try {
        endpoint = await this.raceEndpointWithSignal(
          this.resolver.fileEndpoint(identity.hostId, identity.threadId),
          signal,
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof RpcError) {
          if (error.code === "remote/auth-error") {
            return {
              kind: "error",
              code: WEB_GIT_ERROR_CODES.permissionDenied,
              message: "SSH host authentication failed.",
              details: { reason: "permission-denied", transport: "ssh" },
            };
          }
          if (error.code === "remote/offline" || error.code === "remote/connection-changed") {
            return {
              kind: "error",
              code: WEB_GIT_ERROR_CODES.remoteOffline,
              message: "Remote SSH host is offline. Reconnect and try again.",
              details: { reason: "remote-offline", transport: "ssh" },
            };
          }
          if (error.code === "remote/not-found") {
            if (this.resolver.isRemoteHostOffline?.(identity.hostId)) {
              return {
                kind: "error",
                code: WEB_GIT_ERROR_CODES.remoteOffline,
                message: "Remote SSH host is offline. Reconnect and try again.",
                details: { reason: "remote-offline", transport: "ssh" },
              };
            }
            return {
              kind: "error",
              code: WEB_GIT_ERROR_CODES.permissionDenied,
              message: "Unknown or unauthorized remote SSH session.",
              details: { reason: "permission-denied", transport: "ssh" },
            };
          }
        }
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.remoteOffline,
          message: "Remote SSH host is unavailable. Reconnect and try again.",
          details: { reason: "remote-offline", transport: "ssh" },
        };
      }
      if (!endpoint) {
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.remoteOffline,
          message: "Remote SSH host is unavailable.",
          details: { reason: "remote-offline", transport: "ssh" },
        };
      }
      if (endpoint.state === "auth-error") {
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.permissionDenied,
          message: "Remote SSH host rejected the access token.",
          details: { reason: "permission-denied", transport: "ssh" },
        };
      }
      if (!endpoint.record.enabled || endpoint.state !== "connected") {
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.remoteOffline,
          message: "Remote SSH host is offline. Reconnect and try again.",
          details: { reason: "remote-offline", transport: "ssh" },
        };
      }
      if (endpoint.manifest?.capabilities?.gitReadonly !== 1) {
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.remoteUnsupported,
          message:
            "Remote SSH host does not support read-only Git inspection. Please upgrade codexhost on the remote host.",
          details: { reason: "upgrade-required", transport: "ssh" },
        };
      }
      return {
        kind: "peer",
        peer: endpoint,
        hostId: identity.hostId,
        threadId: identity.threadId,
        transport: "ssh",
      };
    }

    if (!identity.hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.remoteUnsupported,
        message: "Remote Git inspection is only supported for connected SSH and Remote Peer hosts.",
        details: { reason: "host-unsupported" },
      };
    }

    const peer = this.resolver.peerClient(identity.hostId);
    if (!peer) {
      if (!this.remotePeerEnabled && !this.sshEnabled) {
        return {
          kind: "error",
          code: WEB_GIT_ERROR_CODES.remoteUnsupported,
          message: "Read-only remote Git inspection is not enabled on this host.",
          details: { reason: "transport-disabled", transport: "remote-peer" },
        };
      }
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.remoteOffline,
        message: "Remote peer is unavailable or has been removed.",
        details: { reason: "remote-offline", transport: "remote-peer" },
      };
    }

    const transport: "ssh" | "remote-peer" =
      peer.record.transportKind === "ssh" ? "ssh" : "remote-peer";
    if (transport === "ssh" ? !this.sshEnabled : !this.remotePeerEnabled) {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.remoteUnsupported,
        message:
          transport === "ssh"
            ? "Read-only Git inspection over SSH is not enabled on this host."
            : "Read-only Git inspection over Remote Peer is not enabled on this host.",
        details: { reason: "transport-disabled", transport },
      };
    }
    if (peer.state === "auth-error") {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.permissionDenied,
        message: "Remote peer authentication failed.",
        details: { reason: "permission-denied", transport },
      };
    }
    if (!peer.record.enabled || peer.state === "disabled") {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.remoteOffline,
        message: "Remote peer is disabled.",
        details: { reason: "remote-offline", transport },
      };
    }
    if (peer.state !== "connected") {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.remoteOffline,
        message: "Remote peer is offline. Reconnect and try again.",
        details: { reason: "remote-offline", transport },
      };
    }
    if (peer.manifest?.capabilities?.gitReadonly !== 1) {
      return {
        kind: "error",
        code: WEB_GIT_ERROR_CODES.remoteUnsupported,
        message:
          "Remote peer does not support read-only Git inspection. Please upgrade codexhost on the remote host.",
        details: { reason: "upgrade-required", transport },
      };
    }

    return {
      kind: "peer",
      peer,
      hostId: identity.hostId,
      threadId: identity.threadId,
      transport,
    };
  }

  async callRemote<M extends WebGitReadonlyMethod>(
    method: M,
    params: WebGitReadonlyParams<M>,
    signal?: AbortSignal,
  ): Promise<WebGitReadonlyResult<M>> {
    if (signal?.aborted) {
      throw new RpcError("gateway/cancelled", "Git request was cancelled.");
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(
      () => timeoutController.abort(new Error("Remote Git request timed out")),
      this.rpcTimeoutMs,
    );
    timer.unref();

    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    let releaseSlot: (() => void) | undefined;
    let resolvedTransport: GitWorkspaceTransport | undefined;

    try {
      const resolved = await this.resolveTarget(params.sessionId, combinedSignal);
      if (resolved.kind === "error") {
        throw new RpcError(resolved.code, resolved.message, resolved.details);
      }
      resolvedTransport = resolved.transport;

      releaseSlot = this.acquireSlot(resolved.hostId);
      if (!releaseSlot) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.commandFailed,
          "Too many concurrent remote Git requests. Try again shortly.",
          { reason: "remote-busy", transport: resolved.transport },
        );
      }

      const rpcId = randomUUID();

      const rewrittenArgs = {
        ...params,
        sessionId: resolved.threadId,
      };

      const targetOrigin = resolved.peer.httpOrigin?.() ?? resolved.peer.record.origin;
      const upstream = await peerOutboundFetch(`${targetOrigin}/api/peer/v1/git/rpc`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${resolved.peer.record.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "client-request",
          rpcId,
          method,
          payload: { args: rewrittenArgs },
        }),
        signal: combinedSignal,
        ...resolved.peer.outboundFetchOptions?.(),
      });

      if (upstream.status === 401 || upstream.status === 403) {
        await upstream.body?.cancel().catch(() => undefined);
        throw new RpcError(
          WEB_GIT_ERROR_CODES.permissionDenied,
          "Remote peer rejected access to Git inspection.",
          { reason: "permission-denied", transport: resolved.transport },
        );
      }

      if (
        (upstream.status === 404 && upstream.headers.get(PEER_GIT_READONLY_HEADER) !== "1") ||
        upstream.status === 501
      ) {
        await upstream.body?.cancel().catch(() => undefined);
        throw new RpcError(
          WEB_GIT_ERROR_CODES.remoteUnsupported,
          "Remote host does not support read-only Git inspection. Please upgrade codexhost on the remote host.",
          { reason: "upgrade-required", transport: resolved.transport },
        );
      }

      const text = await readBoundedText(upstream, this.maxResponseBytes, combinedSignal);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }

      if (!isTypertServerResponseEnvelope(json)) {
        const message =
          isPlainObject(json) && typeof json.error === "string"
            ? sanitizeRemoteGitErrorMessage(json.error)
            : `Remote peer returned HTTP ${String(upstream.status)}.`;
        throw new RpcError(
          upstream.status === 401 || upstream.status === 403
            ? WEB_GIT_ERROR_CODES.permissionDenied
            : WEB_GIT_ERROR_CODES.commandFailed,
          message,
          { transport: resolved.transport, httpStatus: upstream.status },
        );
      }

      const isPreParseErrorResponse =
        !json.result.ok &&
        (upstream.status >= 400 ||
          json.rpcId === "unavailable" ||
          json.rpcId === "invalid-request");

      if (!isPreParseErrorResponse && json.rpcId !== rpcId) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.commandFailed,
          "Remote peer returned a mismatched rpcId.",
          { transport: resolved.transport },
        );
      }

      if (!json.result.ok) {
        const err = json.result.error;
        if (!err) {
          throw new RpcError(
            WEB_GIT_ERROR_CODES.commandFailed,
            "Remote peer returned a malformed error envelope.",
            { transport: resolved.transport },
          );
        }
        throw new RpcError(
          mapUpstreamErrorCode(err.code),
          sanitizeRemoteGitErrorMessage(err.message),
          {
            ...(isPlainObject(err.details) ? err.details : {}),
            transport: resolved.transport,
          },
        );
      }

      const parsed = webGitReadonlySchemas[method].result.safeParse(json.result.value);
      if (!parsed.success) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.commandFailed,
          "Remote peer returned an invalid Git response.",
          { transport: resolved.transport },
        );
      }

      if (method === WEB_GIT_METHODS.repos) {
        const reposResult = parsed.data as WebGitReposResult;
        const filteredRepos = reposResult.repos
          .filter((repo) => repo.kind !== "manual")
          .map((repo) => ({ ...repo, canWrite: false, removable: false }));
        const defaultRepoRoot =
          reposResult.defaultRepoRoot !== undefined &&
          filteredRepos.some((repo) => repo.repoRoot === reposResult.defaultRepoRoot)
            ? reposResult.defaultRepoRoot
            : filteredRepos[0]?.repoRoot;
        const reason =
          filteredRepos.length === 0 ? (reposResult.reason ?? "not-repo") : reposResult.reason;
        const {
          defaultRepoRoot: _droppedDefault,
          reason: _droppedReason,
          ...restRepos
        } = reposResult;
        return {
          ...restRepos,
          repos: filteredRepos,
          ...(defaultRepoRoot !== undefined ? { defaultRepoRoot } : {}),
          ...(reason !== undefined ? { reason } : {}),
          transport: resolved.transport,
          remoteCapabilities: this.getCapabilities(),
        } as WebGitReadonlyResult<M>;
      }

      if (method === WEB_GIT_METHODS.status) {
        const statusResult = parsed.data as WebGitStatusResult;
        return {
          ...statusResult,
          canWrite: false,
          transport: resolved.transport,
        } as WebGitReadonlyResult<M>;
      }

      return parsed.data as WebGitReadonlyResult<M>;
    } catch (error) {
      const errorTransport =
        resolvedTransport ??
        (params.sessionId.includes("remote-ssh") ? ("ssh" as const) : undefined);
      if (signal?.aborted) {
        throw new RpcError("gateway/cancelled", "Git request was cancelled.");
      }
      if (error instanceof RpcError) throw error;
      if (error instanceof ResponseTooLargeError) {
        throw new RpcError(
          WEB_GIT_ERROR_CODES.commandFailed,
          "Remote Git response exceeded the maximum allowed size.",
          {
            reason: "response-too-large",
            ...(errorTransport === undefined ? {} : { transport: errorTransport }),
          },
        );
      }
      if (timeoutController.signal.aborted) {
        throw new RpcError(WEB_GIT_ERROR_CODES.timeout, "Remote Git request timed out.", {
          reason: "timeout",
          ...(errorTransport === undefined ? {} : { transport: errorTransport }),
        });
      }
      throw new RpcError(
        WEB_GIT_ERROR_CODES.remoteOffline,
        "Remote host is unreachable. Reconnect and try again.",
        {
          reason: "remote-offline",
          ...(errorTransport === undefined ? {} : { transport: errorTransport }),
        },
      );
    } finally {
      clearTimeout(timer);
      releaseSlot?.();
    }
  }

  /**
   * Register the six read-only Git methods on `RpcRegistry`, delegating local sessions to
   * `localWebGit` and routing remote sessions exclusively through `RemoteGitReadonly`.
   */
  register(rpc: RpcRegistry): void {
    const bindReadonly = <M extends WebGitReadonlyMethod, L extends z.ZodType>(
      method: M,
      localSchema: L,
      localHandler: (params: z.infer<L>, ctx: RpcContext) => Promise<unknown>,
    ): void => {
      rpc.register(method, async (args, ctx) => {
        const raw = requestOf(args);
        if (isPlainObject(raw) && isRemoteWorkspaceScopeId(raw.sessionId)) {
          const parsedRemote = webGitReadonlySchemas[method].params.safeParse(raw);
          if (!parsedRemote.success) {
            const firstPath = parsedRemote.error.issues[0]?.path[0];
            const code =
              firstPath === "path" || firstPath === "repoPath"
                ? WEB_GIT_ERROR_CODES.invalidPath
                : WEB_GIT_ERROR_CODES.invalidRequest;
            throw new RpcError(code, "Invalid Git request parameters.");
          }
          return this.callRemote(method, parsedRemote.data as WebGitReadonlyParams<M>, ctx.signal);
        }

        const parsedLocal = localSchema.safeParse(raw);
        if (!parsedLocal.success) {
          throw new RpcError(WEB_GIT_ERROR_CODES.invalidRequest, "Invalid Git request parameters.");
        }
        return localHandler(parsedLocal.data, ctx);
      });
    };

    bindReadonly(WEB_GIT_METHODS.repos, webGitReposParamsSchema, async (p, ctx) => {
      const result = await this.localWebGit.discoverRepos(p.sessionId, ctx.signal);
      return {
        ...result,
        transport: "local" as const,
        remoteCapabilities: this.getCapabilities(),
      };
    });
    bindReadonly(WEB_GIT_METHODS.status, webGitStatusParamsSchema, async (p, ctx) => {
      const result = await this.localWebGit.status(p.sessionId, ctx.signal, p.repoPath);
      return {
        ...result,
        transport: "local" as const,
      };
    });
    bindReadonly(WEB_GIT_METHODS.branches, webGitBranchesParamsSchema, (p, ctx) =>
      this.localWebGit.branches(p.sessionId, ctx.signal, p.repoPath),
    );
    bindReadonly(WEB_GIT_METHODS.log, webGitLogParamsSchema, (p, ctx) =>
      this.localWebGit.log(p, ctx.signal),
    );
    bindReadonly(WEB_GIT_METHODS.commitFiles, webGitCommitFilesParamsSchema, (p, ctx) =>
      this.localWebGit.commitFiles(p.sessionId, p.sha, ctx.signal, p.repoPath),
    );
    bindReadonly(WEB_GIT_METHODS.diff, webGitDiffParamsSchema, (p, ctx) =>
      this.localWebGit.diff(p, ctx.signal),
    );
  }
}
