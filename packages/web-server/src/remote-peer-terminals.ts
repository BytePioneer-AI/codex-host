/** Hub-side remote peer terminal identity resolution, unary RPC proxy, and bidirectional WebSocket stream relay. */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket } from "ws";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts";
import { openPeerWebSocket, peerOutboundFetch } from "./peer-outbound-proxy.ts";
import type { PeerHostClient } from "./peer-host-client.ts";
import {
  formatPeerWorkspaceTerminalScope,
  isNestedRemoteTerminalScope,
  PEER_TERMINAL_RPC_METHODS,
  PEER_TERMINAL_STREAM_ENDPOINTS,
  PEER_TERMINALS_HEADER,
  PEER_WORKSPACE_TERMINAL_PREFIX,
  terminalScopeField,
} from "./peer-terminals-http.ts";
import { remoteSessionIdentity } from "./remote-sessions.ts";
import type { StreamSink } from "./transport.ts";

export type PeerTerminalEndpoint = Pick<PeerHostClient, "record" | "state" | "manifest"> &
  Partial<Pick<PeerHostClient, "outboundFetchOptions" | "httpOrigin">>;

export interface RemoteTerminalSessionResolver {
  resolveDraftCanonicalId(sessionId: string): {
    readonly isDraft: boolean;
    readonly canonicalId?: string;
    readonly hostId?: string;
    readonly projectId?: string;
  };
  resolveBoundDraftsForCanonicalId?(canonicalId: string): readonly {
    readonly draftId: string;
    readonly hostId: string;
    readonly projectId: string;
  }[];
  peerClient(hostId: string): PeerTerminalEndpoint | undefined;
}

export interface RemotePeerTerminalsOptions {
  readonly rpcTimeoutMs?: number;
  readonly wsHandshakeTimeoutMs?: number;
  readonly maxJsonResponseBytes?: number;
  readonly maxConcurrentRpcPerPeer?: number;
  readonly maxConcurrentRpcTotal?: number;
  readonly maxConcurrentStreamsPerPeer?: number;
  readonly maxConcurrentStreamsTotal?: number;
  readonly pingIntervalMs?: number;
  readonly pingMaxMissed?: number;
}

export type ResolvedRemoteTerminalTarget =
  | { readonly kind: "local" }
  | {
      readonly kind: "peer";
      readonly peer: PeerTerminalEndpoint;
      readonly hostId: string;
      readonly peerScopeId: string;
      readonly fallbackDraftScopes: readonly string[];
    }
  | {
      readonly kind: "error";
      readonly code: string;
      readonly message: string;
      readonly details: Record<string, unknown>;
    };

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_RPC_PER_PEER = 8;
const DEFAULT_MAX_CONCURRENT_RPC_TOTAL = 24;
const DEFAULT_MAX_CONCURRENT_STREAMS_PER_PEER = 24;
const DEFAULT_MAX_CONCURRENT_STREAMS_TOTAL = 64;
const DEFAULT_PING_INTERVAL_MS = 20_000;
const DEFAULT_PING_MAX_MISSED = 2;
const MAX_TRACKED_DRAFT_TERMINALS = 512;
const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_DRAFT_PREFIX = "web-remote:draft-";
const REMOTE_CONTROL_PREFIX = "remote-control:";

function peerCredentialFingerprint(peer: PeerTerminalEndpoint): string {
  return `${peer.record.origin}\0${peer.record.token}`;
}

function formatDraftSessionScope(draftSessionId: string, projectId: string): string | undefined {
  const draftSuffix = draftSessionId.startsWith(REMOTE_DRAFT_PREFIX)
    ? draftSessionId.slice(REMOTE_DRAFT_PREFIX.length)
    : draftSessionId.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 64);
  return formatPeerWorkspaceTerminalScope(projectId, draftSuffix);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRemoteTerminalScopeId(scopeId: unknown): scopeId is string {
  return (
    typeof scopeId === "string" &&
    (scopeId.startsWith(REMOTE_SESSION_PREFIX) || scopeId.startsWith(REMOTE_CONTROL_PREFIX))
  );
}

function writeTypertError(
  response: ServerResponse,
  rpcId: string,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): void {
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  const payload = Buffer.from(
    JSON.stringify({
      type: "server-response",
      rpcId,
      result: {
        ok: false,
        error: { code, message, details },
      },
    }),
  );
  response
    .writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(payload.byteLength),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    })
    .end(payload);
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
      throw new Error("Remote peer response exceeded size limit");
    }
  }
  if (!upstream.body) return "";
  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += buf.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Remote peer response exceeded size limit");
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function attachBrowserDisconnectAbort(
  response: ServerResponse,
  request: IncomingMessage,
): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  const onResponseClose = () => {
    if (!response.writableEnded) controller.abort(new Error("Browser disconnected"));
  };
  const onRequestClose = () => {
    if (!request.complete && !response.writableEnded) {
      controller.abort(new Error("Browser request aborted"));
    }
  };
  response.once("close", onResponseClose);
  request.once("close", onRequestClose);
  return {
    controller,
    detach: () => {
      response.off("close", onResponseClose);
      request.off("close", onRequestClose);
    },
  };
}

function toWebSocketOrigin(httpOrigin: string): string {
  const url = new URL(httpOrigin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

export class RemotePeerTerminals {
  private readonly rpcTimeoutMs: number;
  private readonly wsHandshakeTimeoutMs: number;
  private readonly maxJsonResponseBytes: number;
  private readonly maxConcurrentRpcPerPeer: number;
  private readonly maxConcurrentRpcTotal: number;
  private readonly maxConcurrentStreamsPerPeer: number;
  private readonly maxConcurrentStreamsTotal: number;
  private readonly pingIntervalMs: number;
  private readonly pingMaxMissed: number;
  private readonly activeRpcByPeer = new Map<string, number>();
  private activeRpcTotal = 0;
  private readonly activeStreamsByPeer = new Map<
    string,
    Set<{ readonly terminate: () => void; readonly credentialFingerprint: string }>
  >();
  private activeStreamsTotal = 0;
  private readonly draftTerminalScopes = new Map<string, string>();

  constructor(
    private readonly resolver: RemoteTerminalSessionResolver,
    options: RemotePeerTerminalsOptions = {},
  ) {
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.wsHandshakeTimeoutMs = options.wsHandshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
    this.maxJsonResponseBytes = options.maxJsonResponseBytes ?? DEFAULT_MAX_JSON_RESPONSE_BYTES;
    this.maxConcurrentRpcPerPeer =
      options.maxConcurrentRpcPerPeer ?? DEFAULT_MAX_CONCURRENT_RPC_PER_PEER;
    this.maxConcurrentRpcTotal = options.maxConcurrentRpcTotal ?? DEFAULT_MAX_CONCURRENT_RPC_TOTAL;
    this.maxConcurrentStreamsPerPeer =
      options.maxConcurrentStreamsPerPeer ?? DEFAULT_MAX_CONCURRENT_STREAMS_PER_PEER;
    this.maxConcurrentStreamsTotal =
      options.maxConcurrentStreamsTotal ?? DEFAULT_MAX_CONCURRENT_STREAMS_TOTAL;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pingMaxMissed = Math.max(1, options.pingMaxMissed ?? DEFAULT_PING_MAX_MISSED);
  }

  private rememberDraftTerminal(hostId: string, terminalId: string, draftScopeId: string): void {
    if (!draftScopeId.startsWith(PEER_WORKSPACE_TERMINAL_PREFIX)) return;
    const key = `${hostId}\0${terminalId}`;
    this.draftTerminalScopes.delete(key);
    this.draftTerminalScopes.set(key, draftScopeId);
    while (this.draftTerminalScopes.size > MAX_TRACKED_DRAFT_TERMINALS) {
      const oldest = this.draftTerminalScopes.keys().next().value;
      if (oldest === undefined) break;
      this.draftTerminalScopes.delete(oldest);
    }
  }

  private forgetDraftTerminal(hostId: string, terminalId: string): void {
    this.draftTerminalScopes.delete(`${hostId}\0${terminalId}`);
  }

  private acquireRpcSlot(hostId: string): (() => void) | undefined {
    const peerCount = this.activeRpcByPeer.get(hostId) ?? 0;
    if (
      peerCount >= this.maxConcurrentRpcPerPeer ||
      this.activeRpcTotal >= this.maxConcurrentRpcTotal
    ) {
      return undefined;
    }
    this.activeRpcByPeer.set(hostId, peerCount + 1);
    this.activeRpcTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeRpcTotal = Math.max(0, this.activeRpcTotal - 1);
      const current = (this.activeRpcByPeer.get(hostId) ?? 1) - 1;
      if (current <= 0) this.activeRpcByPeer.delete(hostId);
      else this.activeRpcByPeer.set(hostId, current);
    };
  }

  private registerStream(
    hostId: string,
    credentialFingerprint: string,
    terminate: () => void,
  ): (() => void) | undefined {
    const peerSet = this.activeStreamsByPeer.get(hostId);
    const peerCount = peerSet?.size ?? 0;
    if (
      peerCount >= this.maxConcurrentStreamsPerPeer ||
      this.activeStreamsTotal >= this.maxConcurrentStreamsTotal
    ) {
      return undefined;
    }
    const set =
      peerSet ??
      new Set<{ readonly terminate: () => void; readonly credentialFingerprint: string }>();
    if (!peerSet) this.activeStreamsByPeer.set(hostId, set);
    const entry = { terminate, credentialFingerprint };
    set.add(entry);
    this.activeStreamsTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (set.delete(entry)) {
        this.activeStreamsTotal = Math.max(0, this.activeStreamsTotal - 1);
        if (set.size === 0) this.activeStreamsByPeer.delete(hostId);
      }
    };
  }

  /** Close all active terminal proxy streams for a specific peer (e.g., when removed or disabled). */
  dropPeer(hostId: string): void {
    const set = this.activeStreamsByPeer.get(hostId);
    if (!set) return;
    for (const entry of [...set]) {
      try {
        entry.terminate();
      } catch {
        // Ignore teardown errors during peer drop.
      }
    }
  }

  /**
   * Drop active terminal streams for a peer when it has been removed, disabled, disconnected,
   * or had its origin/token rotated.
   */
  syncPeer(hostId: string): void {
    const set = this.activeStreamsByPeer.get(hostId);
    if (!set || set.size === 0) return;
    const peer = this.resolver.peerClient(hostId);
    if (!peer || !peer.record.enabled || peer.state !== "connected") {
      this.dropPeer(hostId);
      return;
    }
    const currentFingerprint = peerCredentialFingerprint(peer);
    for (const entry of [...set]) {
      if (entry.credentialFingerprint !== currentFingerprint) {
        try {
          entry.terminate();
        } catch {
          // Ignore teardown errors during credential rotation.
        }
      }
    }
  }

  /** Close all active remote terminal proxy streams on Hub shutdown. */
  close(): void {
    for (const hostId of [...this.activeStreamsByPeer.keys()]) {
      this.dropPeer(hostId);
    }
    this.draftTerminalScopes.clear();
  }

  resolveTarget(sessionId: string, terminalId?: string): ResolvedRemoteTerminalTarget {
    if (!isRemoteTerminalScopeId(sessionId)) {
      return { kind: "local" };
    }
    if (sessionId.startsWith(REMOTE_CONTROL_PREFIX)) {
      return {
        kind: "error",
        code: "terminal/unavailable",
        message: "Sidebar terminal is not available for Codex Desktop remote sessions.",
        details: { reason: "unsupported-host" },
      };
    }

    let hostId: string;
    let peerScopeId: string;
    const fallbackDraftScopes: string[] = [];

    const parseIdentity = (id: string) => {
      try {
        return remoteSessionIdentity(id);
      } catch {
        return undefined;
      }
    };

    const draft = this.resolver.resolveDraftCanonicalId(sessionId);
    if (draft.isDraft) {
      if (draft.canonicalId) {
        const canonicalIdentity = parseIdentity(draft.canonicalId);
        if (!canonicalIdentity) {
          return {
            kind: "error",
            code: "terminal/unavailable",
            message: "Remote session identity is invalid.",
            details: { reason: "invalid-session" },
          };
        }
        hostId = canonicalIdentity.hostId;
        peerScopeId = canonicalIdentity.threadId;
        if (draft.projectId) {
          const draftScope = formatDraftSessionScope(sessionId, draft.projectId);
          if (draftScope) fallbackDraftScopes.push(draftScope);
        }
      } else if (draft.hostId && draft.projectId) {
        hostId = draft.hostId;
        const formatted = formatDraftSessionScope(sessionId, draft.projectId);
        if (!formatted) {
          return {
            kind: "error",
            code: "terminal/unavailable",
            message: "Remote workspace terminal scope is invalid.",
            details: { reason: "invalid-workspace" },
          };
        }
        peerScopeId = formatted;
      } else {
        return {
          kind: "error",
          code: "terminal/unavailable",
          message: "Select a remote workspace before opening a terminal.",
          details: { reason: "draft-unsubmitted" },
        };
      }
    } else {
      const identity = parseIdentity(sessionId);
      if (!identity) {
        return {
          kind: "error",
          code: "terminal/unavailable",
          message: "Remote session identity is invalid.",
          details: { reason: "invalid-session" },
        };
      }
      hostId = identity.hostId;
      peerScopeId = identity.threadId;
      const boundDrafts = this.resolver.resolveBoundDraftsForCanonicalId?.(sessionId) ?? [];
      for (const bound of boundDrafts) {
        if (bound.hostId !== hostId) continue;
        const draftScope = formatDraftSessionScope(bound.draftId, bound.projectId);
        if (draftScope && !fallbackDraftScopes.includes(draftScope)) {
          fallbackDraftScopes.push(draftScope);
        }
      }
    }

    if (terminalId) {
      const trackedDraftScope = this.draftTerminalScopes.get(`${hostId}\0${terminalId}`);
      if (trackedDraftScope && fallbackDraftScopes.includes(trackedDraftScope)) {
        peerScopeId = trackedDraftScope;
      }
    }

    if (!hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) {
      return {
        kind: "error",
        code: "terminal/unavailable",
        message: "Sidebar terminal is only available for Remote Peer hosts.",
        details: { reason: "unsupported-host", hostId },
      };
    }
    if (isNestedRemoteTerminalScope(peerScopeId)) {
      return {
        kind: "error",
        code: "terminal/unavailable",
        message: "Nested remote terminal access is not supported.",
        details: { reason: "nested-remote", hostId },
      };
    }

    const peer = this.resolver.peerClient(hostId);
    if (!peer || !peer.record.enabled) {
      return {
        kind: "error",
        code: "remote/offline",
        message: "Remote host is disabled or unavailable.",
        details: { reason: "peer-disabled", hostId },
      };
    }
    if (peer.state !== "connected") {
      return {
        kind: "error",
        code: "remote/offline",
        message: "Remote host is offline. Reconnect the remote host to open a terminal.",
        details: { reason: "peer-offline", hostId, state: peer.state },
      };
    }
    if (peer.manifest?.capabilities?.terminals !== 1) {
      return {
        kind: "error",
        code: "terminal/unavailable",
        message:
          "Remote host does not support remote sidebar terminals. Please upgrade codexhost on the remote host.",
        details: { reason: "upgrade-required", hostId },
      };
    }

    return { kind: "peer", peer, hostId, peerScopeId, fallbackDraftScopes };
  }

  private async callPeerTerminalRpc(
    peer: PeerTerminalEndpoint,
    parsed: Record<string, unknown>,
    payload: Record<string, unknown> | undefined,
    args: Record<string, unknown> | undefined,
    rpcId: string,
    method: string,
    field: "agentId" | "sessionId",
    peerScopeId: string,
    signal: AbortSignal,
  ): Promise<
    | {
        readonly ok: true;
        readonly envelope: {
          type: "server-response";
          rpcId: string;
          result: {
            ok: boolean;
            value?: unknown;
            error?: { code: string; message: string; details?: Record<string, unknown> };
          };
        };
      }
    | {
        readonly ok: false;
        readonly code: string;
        readonly message: string;
        readonly details?: Record<string, unknown>;
      }
  > {
    const rewrittenBody = JSON.stringify({
      ...parsed,
      rpcId,
      method,
      payload: {
        ...payload,
        args: {
          ...args,
          [field]: peerScopeId,
        },
      },
    });
    const targetOrigin = peer.httpOrigin?.() ?? peer.record.origin;
    const upstream = await peerOutboundFetch(`${targetOrigin}/api/peer/v1/terminals/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${peer.record.token}`,
        "content-type": "application/json",
      },
      body: rewrittenBody,
      redirect: "error",
      signal,
      ...peer.outboundFetchOptions?.(),
    });

    if (upstream.headers.get(PEER_TERMINALS_HEADER) !== "1") {
      await upstream.body?.cancel().catch(() => undefined);
      if (upstream.status === 404 || upstream.status === 501) {
        return {
          ok: false,
          code: "terminal/unavailable",
          message:
            "Remote host does not support remote sidebar terminals. Please upgrade codexhost on the remote host.",
          details: { reason: "upgrade-required" },
        };
      }
      if (upstream.status === 401 || upstream.status === 403) {
        return {
          ok: false,
          code: "remote/auth",
          message: "Remote host authentication failed for terminal access.",
        };
      }
      return {
        ok: false,
        code: "remote/unavailable",
        message: "Remote host returned an unexpected response for terminal request.",
      };
    }

    const rawText = await readBoundedText(upstream, this.maxJsonResponseBytes, signal);
    let envelope: unknown;
    try {
      envelope = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        code: "remote/unavailable",
        message: "Remote host returned malformed terminal RPC response.",
      };
    }
    if (!isTypertServerResponseEnvelope(envelope) || envelope.rpcId !== rpcId) {
      return {
        ok: false,
        code: "remote/unavailable",
        message: "Remote host returned an invalid terminal RPC envelope.",
      };
    }
    return { ok: true, envelope };
  }

  /**
   * Intercept unary DSH `terminal/*` RPCs for remote sessions before Hub's local DSH backend.
   * Returns false for local sessions or non-terminal methods.
   */
  async handleApiRequest(
    request: IncomingMessage,
    body: string,
    response: ServerResponse,
  ): Promise<boolean> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return false;
    }
    if (!isPlainObject(parsed)) return false;
    const method = parsed.method;
    if (typeof method !== "string" || !PEER_TERMINAL_RPC_METHODS.has(method)) return false;
    const payload = isPlainObject(parsed.payload) ? parsed.payload : undefined;
    const args = payload && isPlainObject(payload.args) ? payload.args : undefined;
    const field = terminalScopeField(method);
    const scopeId = args?.[field];
    if (!isRemoteTerminalScopeId(scopeId)) return false;

    const rpcId =
      typeof parsed.rpcId === "string" && parsed.rpcId.length > 0
        ? parsed.rpcId
        : "invalid-request";
    const terminalId = typeof args?.id === "string" && args.id.length > 0 ? args.id : undefined;
    const resolved = this.resolveTarget(scopeId, terminalId);
    if (resolved.kind === "local") return false;
    if (resolved.kind === "error") {
      writeTypertError(response, rpcId, resolved.code, resolved.message, resolved.details);
      return true;
    }

    const releaseSlot = this.acquireRpcSlot(resolved.hostId);
    if (!releaseSlot) {
      writeTypertError(
        response,
        rpcId,
        "remote/busy",
        "Too many concurrent remote terminal requests. Try again shortly.",
      );
      return true;
    }

    const { controller: browserAbort, detach } = attachBrowserDisconnectAbort(response, request);
    const timeoutAbort = new AbortController();
    const timer = setTimeout(
      () => timeoutAbort.abort(new Error("Remote peer terminal RPC timed out")),
      this.rpcTimeoutMs,
    );
    timer.unref?.();
    const combinedSignal = AbortSignal.any([browserAbort.signal, timeoutAbort.signal]);

    try {
      const primary = await this.callPeerTerminalRpc(
        resolved.peer,
        parsed,
        payload,
        args,
        rpcId,
        method,
        field,
        resolved.peerScopeId,
        combinedSignal,
      );
      if (browserAbort.signal.aborted || response.destroyed || response.writableEnded) return true;
      if (!primary.ok) {
        writeTypertError(response, rpcId, primary.code, primary.message, primary.details ?? {});
        return true;
      }

      const envelope = primary.envelope;
      if (envelope.result.ok) {
        if (
          method === "terminal/create" &&
          resolved.peerScopeId.startsWith(PEER_WORKSPACE_TERMINAL_PREFIX)
        ) {
          const createdId =
            terminalId ??
            (isPlainObject(envelope.result.value) && typeof envelope.result.value.id === "string"
              ? envelope.result.value.id
              : undefined);
          if (createdId) {
            this.rememberDraftTerminal(resolved.hostId, createdId, resolved.peerScopeId);
          }
        } else if (method === "terminal/close" && terminalId) {
          this.forgetDraftTerminal(resolved.hostId, terminalId);
        } else if (method === "terminal/list" && Array.isArray(envelope.result.value)) {
          if (resolved.peerScopeId.startsWith(PEER_WORKSPACE_TERMINAL_PREFIX)) {
            for (const item of envelope.result.value) {
              if (isPlainObject(item) && typeof item.id === "string" && item.id.length > 0) {
                this.rememberDraftTerminal(resolved.hostId, item.id, resolved.peerScopeId);
              }
            }
          } else if (resolved.fallbackDraftScopes.length > 0) {
            const merged: unknown[] = [...envelope.result.value];
            const seenIds = new Set<string>();
            for (const item of merged) {
              if (isPlainObject(item) && typeof item.id === "string") seenIds.add(item.id);
            }
            const extraResults = await Promise.all(
              resolved.fallbackDraftScopes.map(async (draftScope) => ({
                draftScope,
                res: await this.callPeerTerminalRpc(
                  resolved.peer,
                  parsed,
                  payload,
                  args,
                  `${rpcId}:draft`,
                  method,
                  field,
                  draftScope,
                  combinedSignal,
                ),
              })),
            );
            if (browserAbort.signal.aborted || response.destroyed || response.writableEnded) {
              return true;
            }
            for (const entry of extraResults) {
              if (!entry.res.ok) {
                writeTypertError(
                  response,
                  rpcId,
                  entry.res.code,
                  entry.res.message,
                  entry.res.details ?? {},
                );
                return true;
              }
              if (!entry.res.envelope.result.ok) {
                const err = entry.res.envelope.result.error;
                writeTypertError(
                  response,
                  rpcId,
                  err?.code ?? "remote/unavailable",
                  err?.message ?? "Failed to list draft terminals on remote host.",
                  err?.details ?? {},
                );
                return true;
              }
              if (!Array.isArray(entry.res.envelope.result.value)) {
                writeTypertError(
                  response,
                  rpcId,
                  "remote/unavailable",
                  "Remote host returned an invalid draft terminal list.",
                );
                return true;
              }
              for (const item of entry.res.envelope.result.value) {
                if (!isPlainObject(item) || typeof item.id !== "string" || item.id.length === 0) {
                  continue;
                }
                this.rememberDraftTerminal(resolved.hostId, item.id, entry.draftScope);
                if (!seenIds.has(item.id)) {
                  seenIds.add(item.id);
                  merged.push(item);
                }
              }
            }
            envelope.result.value = merged;
          }
        }
      }

      const out = Buffer.from(JSON.stringify(envelope));
      response
        .writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(out.byteLength),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        })
        .end(out);
      return true;
    } catch (error) {
      if (browserAbort.signal.aborted || response.destroyed || response.writableEnded) return true;
      if (timeoutAbort.signal.aborted) {
        writeTypertError(response, rpcId, "remote/timeout", "Remote terminal request timed out.");
        return true;
      }
      const message =
        error instanceof Error && error.message.includes("size limit")
          ? "Remote terminal response exceeded size limit."
          : "Failed to reach remote host for terminal request.";
      writeTypertError(response, rpcId, "remote/offline", message);
      return true;
    } finally {
      clearTimeout(timer);
      detach();
      releaseSlot();
    }
  }

  /**
   * Intercept `terminal/attach` and `terminal/retain` streams for remote sessions and relay them
   * over an authenticated outbound WebSocket to the target Peer's `/api/peer/v1/terminals/mux`.
   */
  handleStream(endpoint: string, args: Record<string, unknown>, sink: StreamSink): boolean {
    if (!PEER_TERMINAL_STREAM_ENDPOINTS.has(endpoint)) return false;
    const field = terminalScopeField(endpoint);
    const scopeId = args[field];
    if (!isRemoteTerminalScopeId(scopeId)) return false;

    const terminalId = typeof args.id === "string" && args.id.length > 0 ? args.id : undefined;
    const resolved = this.resolveTarget(scopeId, terminalId);
    if (resolved.kind === "local") return false;
    if (resolved.kind === "error") {
      sink.fail(resolved.code, resolved.message, resolved.details);
      return true;
    }
    if (terminalId && resolved.peerScopeId.startsWith(PEER_WORKSPACE_TERMINAL_PREFIX)) {
      this.rememberDraftTerminal(resolved.hostId, terminalId, resolved.peerScopeId);
    }

    const connectAbort = new AbortController();
    let upstreamWs: WebSocket | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let missedPongs = 0;
    let closed = false;
    let releaseStream: (() => void) | undefined;

    const upstreamStreamId = `peer-term-${randomUUID()}`;

    const cleanup = (sendCancel: boolean, forceTerminate = false): void => {
      if (closed) return;
      closed = true;
      if (pingTimer !== undefined) {
        clearInterval(pingTimer);
        pingTimer = undefined;
      }
      connectAbort.abort();
      releaseStream?.();
      releaseStream = undefined;
      if (upstreamWs !== undefined) {
        const ws = upstreamWs;
        upstreamWs = undefined;
        if (forceTerminate) {
          try {
            ws.terminate();
          } catch {
            // Ignore terminate errors during teardown.
          }
          return;
        }
        try {
          if (sendCancel && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "cancel", streamId: upstreamStreamId }));
          }
        } catch {
          // Ignore send errors while tearing down.
        }
        try {
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            ws.close(1000);
          }
        } catch {
          // Ignore close errors during teardown.
        }
      }
    };

    const failAndClose = (
      code: string,
      message: string,
      details: Record<string, unknown> = {},
      forceTerminate = false,
    ): void => {
      cleanup(false, forceTerminate);
      if (!sink.closed) sink.fail(code, message, details);
    };

    releaseStream = this.registerStream(
      resolved.hostId,
      peerCredentialFingerprint(resolved.peer),
      () => {
        failAndClose("remote/offline", "Remote host disconnected.", { hostId: resolved.hostId });
      },
    );
    if (!releaseStream) {
      sink.fail(
        "remote/busy",
        "Too many active remote terminal streams. Close an unused terminal and try again.",
      );
      return true;
    }

    sink.onClose(() => cleanup(true));

    const rewrittenArgs: Record<string, unknown> = {
      ...args,
      [field]: resolved.peerScopeId,
    };

    void (async () => {
      try {
        const targetOrigin = resolved.peer.httpOrigin?.() ?? resolved.peer.record.origin;
        const wsOrigin = toWebSocketOrigin(targetOrigin);
        const ws = await openPeerWebSocket(`${wsOrigin}/api/peer/v1/terminals/mux`, {
          headers: {
            authorization: `Bearer ${resolved.peer.record.token}`,
          },
          signal: connectAbort.signal,
          handshakeTimeoutMs: this.wsHandshakeTimeoutMs,
          ...resolved.peer.outboundFetchOptions?.(),
        });
        if (closed || sink.closed) {
          try {
            ws.close(1000);
          } catch {
            // Ignore.
          }
          return;
        }
        upstreamWs = ws;

        ws.once("open", () => {
          if (closed || sink.closed) {
            cleanup(false);
            return;
          }
          try {
            ws.send(
              JSON.stringify({
                type: "open",
                streamId: upstreamStreamId,
                endpoint,
                payload: { args: rewrittenArgs },
              }),
            );
          } catch {
            failAndClose("remote/offline", "Failed to open remote terminal stream.");
            return;
          }

          pingTimer = setInterval(() => {
            if (closed || sink.closed || ws.readyState !== ws.OPEN) return;
            if (missedPongs >= this.pingMaxMissed) {
              failAndClose(
                "remote/offline",
                "Remote terminal heartbeat timed out.",
                { reason: "heartbeat-timeout", hostId: resolved.hostId },
                true,
              );
              return;
            }
            missedPongs += 1;
            try {
              ws.send(JSON.stringify({ type: "ping", streamId: upstreamStreamId }));
            } catch {
              failAndClose(
                "remote/offline",
                "Remote terminal heartbeat failed.",
                { reason: "heartbeat-failed", hostId: resolved.hostId },
                true,
              );
            }
          }, this.pingIntervalMs);
          pingTimer.unref?.();

          if (endpoint === "terminal/attach" && sink.input) {
            const inputItems = sink.input.items;
            void (async () => {
              try {
                for await (const item of inputItems) {
                  if (closed || sink.closed || ws.readyState !== ws.OPEN) break;
                  ws.send(
                    JSON.stringify({
                      type: "item",
                      streamId: upstreamStreamId,
                      value: item,
                    }),
                  );
                }
                if (!closed && !sink.closed && ws.readyState === ws.OPEN) {
                  ws.send(JSON.stringify({ type: "end", streamId: upstreamStreamId }));
                }
              } catch {
                if (!closed && !sink.closed) {
                  failAndClose("remote/offline", "Remote terminal input relay failed.");
                }
              }
            })();
          }
        });

        ws.on("message", (data) => {
          if (closed || sink.closed) return;
          let msg: {
            type?: string;
            streamId?: string;
            value?: unknown;
            error?: { code?: string; message?: string; details?: Record<string, unknown> };
          };
          try {
            msg = JSON.parse(String(data)) as typeof msg;
          } catch {
            return;
          }
          if (!isPlainObject(msg) || msg.streamId !== upstreamStreamId) return;
          if (msg.type === "pong") {
            missedPongs = 0;
            return;
          }
          if (msg.type === "item") {
            sink.push(msg.value);
          } else if (msg.type === "end") {
            cleanup(false);
            if (!sink.closed) sink.end();
          } else if (msg.type === "error") {
            const err = isPlainObject(msg.error) ? msg.error : undefined;
            const code = typeof err?.code === "string" ? err.code : "remote/unavailable";
            const message =
              typeof err?.message === "string" ? err.message : "Remote terminal stream failed.";
            const details = isPlainObject(err?.details) ? err.details : {};
            failAndClose(code, message, details);
          }
        });

        ws.once("unexpected-response", (_req, res) => {
          const status = res.statusCode ?? 0;
          if (status === 404 || status === 501) {
            failAndClose(
              "terminal/unavailable",
              "Remote host does not support remote sidebar terminals. Please upgrade codexhost on the remote host.",
              { reason: "upgrade-required" },
            );
          } else if (status === 401 || status === 403) {
            failAndClose("remote/auth", "Remote host authentication failed for terminal stream.");
          } else if (status === 503) {
            failAndClose(
              "terminal/unavailable",
              "Remote peer terminals are disabled on this host.",
              { reason: "disabled" },
            );
          } else {
            failAndClose("remote/offline", "Remote host rejected terminal stream connection.");
          }
        });

        ws.once("error", () => {
          if (!closed && !sink.closed) {
            failAndClose("remote/offline", "Remote terminal stream connection failed.");
          }
        });

        ws.once("close", () => {
          if (!closed && !sink.closed) {
            failAndClose("remote/offline", "Remote terminal connection closed.");
          }
        });
      } catch {
        if (!closed && !sink.closed) {
          failAndClose("remote/offline", "Failed to connect to remote host for terminal stream.");
        }
      }
    })();

    return true;
  }
}
