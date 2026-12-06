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
}

export type ResolvedRemoteTerminalTarget =
  | { readonly kind: "local" }
  | {
      readonly kind: "peer";
      readonly peer: PeerTerminalEndpoint;
      readonly hostId: string;
      readonly peerScopeId: string;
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
const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_DRAFT_PREFIX = "web-remote:draft-";
const REMOTE_CONTROL_PREFIX = "remote-control:";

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
  private readonly activeRpcByPeer = new Map<string, number>();
  private activeRpcTotal = 0;
  private readonly activeStreamsByPeer = new Map<string, Set<() => void>>();
  private activeStreamsTotal = 0;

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

  private registerStream(hostId: string, terminate: () => void): (() => void) | undefined {
    const peerSet = this.activeStreamsByPeer.get(hostId);
    const peerCount = peerSet?.size ?? 0;
    if (
      peerCount >= this.maxConcurrentStreamsPerPeer ||
      this.activeStreamsTotal >= this.maxConcurrentStreamsTotal
    ) {
      return undefined;
    }
    const set = peerSet ?? new Set<() => void>();
    if (!peerSet) this.activeStreamsByPeer.set(hostId, set);
    set.add(terminate);
    this.activeStreamsTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (set.delete(terminate)) {
        this.activeStreamsTotal = Math.max(0, this.activeStreamsTotal - 1);
        if (set.size === 0) this.activeStreamsByPeer.delete(hostId);
      }
    };
  }

  /** Close all active terminal proxy streams for a specific peer (e.g., when removed or disabled). */
  dropPeer(hostId: string): void {
    const set = this.activeStreamsByPeer.get(hostId);
    if (!set) return;
    for (const terminate of [...set]) {
      try {
        terminate();
      } catch {
        // Ignore teardown errors during peer drop.
      }
    }
  }

  /** Close all active remote terminal proxy streams on Hub shutdown. */
  close(): void {
    for (const hostId of [...this.activeStreamsByPeer.keys()]) {
      this.dropPeer(hostId);
    }
  }

  resolveTarget(sessionId: string): ResolvedRemoteTerminalTarget {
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
      } else if (draft.hostId && draft.projectId) {
        hostId = draft.hostId;
        const draftSuffix = sessionId.startsWith(REMOTE_DRAFT_PREFIX)
          ? sessionId.slice(REMOTE_DRAFT_PREFIX.length)
          : sessionId.replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 64);
        const formatted = formatPeerWorkspaceTerminalScope(draft.projectId, draftSuffix);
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

    return { kind: "peer", peer, hostId, peerScopeId };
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
    const resolved = this.resolveTarget(scopeId);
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

    const rewrittenBody = JSON.stringify({
      ...parsed,
      rpcId,
      method,
      payload: {
        ...payload,
        args: {
          ...args,
          [field]: resolved.peerScopeId,
        },
      },
    });

    const { controller: browserAbort, detach } = attachBrowserDisconnectAbort(response, request);
    const timeoutAbort = new AbortController();
    const timer = setTimeout(
      () => timeoutAbort.abort(new Error("Remote peer terminal RPC timed out")),
      this.rpcTimeoutMs,
    );
    timer.unref?.();
    const combinedSignal = AbortSignal.any([browserAbort.signal, timeoutAbort.signal]);

    try {
      const targetOrigin = resolved.peer.httpOrigin?.() ?? resolved.peer.record.origin;
      const upstream = await peerOutboundFetch(`${targetOrigin}/api/peer/v1/terminals/rpc`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${resolved.peer.record.token}`,
          "content-type": "application/json",
        },
        body: rewrittenBody,
        redirect: "error",
        signal: combinedSignal,
        ...resolved.peer.outboundFetchOptions?.(),
      });

      if (browserAbort.signal.aborted || response.destroyed || response.writableEnded) return true;

      if (upstream.headers.get(PEER_TERMINALS_HEADER) !== "1") {
        await upstream.body?.cancel().catch(() => undefined);
        if (upstream.status === 404 || upstream.status === 501) {
          writeTypertError(
            response,
            rpcId,
            "terminal/unavailable",
            "Remote host does not support remote sidebar terminals. Please upgrade codexhost on the remote host.",
            { reason: "upgrade-required" },
          );
          return true;
        }
        if (upstream.status === 401 || upstream.status === 403) {
          writeTypertError(
            response,
            rpcId,
            "remote/auth",
            "Remote host authentication failed for terminal access.",
          );
          return true;
        }
        writeTypertError(
          response,
          rpcId,
          "remote/unavailable",
          "Remote host returned an unexpected response for terminal request.",
        );
        return true;
      }

      const rawText = await readBoundedText(upstream, this.maxJsonResponseBytes, combinedSignal);
      if (browserAbort.signal.aborted || response.destroyed || response.writableEnded) return true;

      let envelope: unknown;
      try {
        envelope = JSON.parse(rawText);
      } catch {
        writeTypertError(
          response,
          rpcId,
          "remote/unavailable",
          "Remote host returned malformed terminal RPC response.",
        );
        return true;
      }
      if (!isTypertServerResponseEnvelope(envelope) || envelope.rpcId !== rpcId) {
        writeTypertError(
          response,
          rpcId,
          "remote/unavailable",
          "Remote host returned an invalid terminal RPC envelope.",
        );
        return true;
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

    const resolved = this.resolveTarget(scopeId);
    if (resolved.kind === "local") return false;
    if (resolved.kind === "error") {
      sink.fail(resolved.code, resolved.message, resolved.details);
      return true;
    }

    const connectAbort = new AbortController();
    let upstreamWs: WebSocket | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    let releaseStream: (() => void) | undefined;

    const upstreamStreamId = `peer-term-${randomUUID()}`;

    const cleanup = (sendCancel: boolean): void => {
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
    ): void => {
      cleanup(false);
      if (!sink.closed) sink.fail(code, message, details);
    };

    releaseStream = this.registerStream(resolved.hostId, () => {
      failAndClose("remote/offline", "Remote host disconnected.", { hostId: resolved.hostId });
    });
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
            if (ws.readyState === ws.OPEN) {
              try {
                ws.send(JSON.stringify({ type: "ping", streamId: upstreamStreamId }));
              } catch {
                // Handled by socket close/error.
              }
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
          if (msg.type === "pong") return;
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
