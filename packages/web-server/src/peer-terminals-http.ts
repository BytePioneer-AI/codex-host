/** Peer terminal HTTP & WebSocket endpoints (`/api/peer/v1/terminals/rpc` & `/api/peer/v1/terminals/mux`), called after auth and same-origin gates. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import {
  createDshStreamUplink,
  type DshStreamUplink,
} from "@codexhost/dsh-web-backend/stream-input";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts";
import type { StreamSink } from "./transport.ts";

export const PEER_TERMINALS_HEADER = "x-codexhost-peer-terminals";
export const PEER_TERMINALS_MUX_PATH = "/api/peer/v1/terminals/mux";
export const PEER_WORKSPACE_TERMINAL_PREFIX = "peer-workspace:";

export function isPeerTerminalsEnabled(dsh: PeerTerminalsDsh | undefined): dsh is PeerTerminalsDsh {
  return Boolean(dsh) && process.env.CODEXHOST_DISABLE_PEER_TERMINALS !== "1";
}

export interface LocalTerminalWorkspaceResolverDeps {
  listLocalWorkspaces(): readonly {
    readonly remote?: unknown;
    readonly workspaceId: string;
    readonly path: string;
  }[];
  terminalWorkspaceRoot(scopeId: string): string | undefined;
  ensureLocalWorkspaceRoot(scopeId: string, signal?: AbortSignal): Promise<unknown>;
}

export function createLocalTerminalWorkspaceResolver(deps: LocalTerminalWorkspaceResolverDeps): {
  resolve(scopeId: string): string | undefined;
  ensure(scopeId: string, signal?: AbortSignal): Promise<string | undefined>;
} {
  const resolve = (scopeId: string): string | undefined => {
    const peerWorkspace = parsePeerWorkspaceTerminalScope(scopeId);
    if (peerWorkspace !== undefined) {
      if (process.env.CODEXHOST_DISABLE_PEER_TERMINALS === "1") return undefined;
      return deps
        .listLocalWorkspaces()
        .find((w) => !w.remote && w.workspaceId === peerWorkspace.workspaceId)?.path;
    }
    return deps.terminalWorkspaceRoot(scopeId);
  };
  const ensure = async (scopeId: string, signal?: AbortSignal): Promise<string | undefined> => {
    const existing = resolve(scopeId);
    if (existing !== undefined) return existing;
    if (parsePeerWorkspaceTerminalScope(scopeId) !== undefined) return undefined;
    await deps.ensureLocalWorkspaceRoot(scopeId, signal);
    return deps.terminalWorkspaceRoot(scopeId);
  };
  return { resolve, ensure };
}

export function upgradePeerTerminalsMux(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  upgradeCredential: unknown,
  wss: WebSocketServer,
  deps: Pick<PeerTerminalsDeps, "dsh" | "resolveTerminalWorkspaceRoot"> & {
    onUpgrade: (ws: WebSocket) => void;
  },
): void {
  if (upgradeCredential === undefined) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!isPeerTerminalsEnabled(deps.dsh)) {
    socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const dsh = deps.dsh;
  wss.handleUpgrade(request, socket, head, (ws) => {
    deps.onUpgrade(ws);
    attachPeerTerminalsMux(ws, {
      enabled: true,
      dsh,
      resolveTerminalWorkspaceRoot: deps.resolveTerminalWorkspaceRoot,
    });
  });
}

export const PEER_TERMINAL_RPC_METHODS = new Set<string>([
  "terminal/environment",
  "terminal/shells",
  "terminal/list",
  "terminal/create",
  "terminal/rename",
  "terminal/close",
]);

export const PEER_TERMINAL_STREAM_ENDPOINTS = new Set<string>([
  "terminal/attach",
  "terminal/retain",
]);

const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_CONTROL_PREFIX = "remote-control:";
const MAX_RPC_BODY_BYTES = 1024 * 1024;
const STREAM_INPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_DOWNLINK_BUFFERED_BYTES = 2 * 1024 * 1024;
const PEER_WORKSPACE_SCOPE_PATTERN =
  /^peer-workspace:([a-zA-Z0-9_.:-]{1,128}):([a-zA-Z0-9_-]{1,128})$/u;

export function terminalScopeField(method: string): "agentId" | "sessionId" {
  return method === "terminal/list" || method === "terminal/retain" ? "sessionId" : "agentId";
}

export function formatPeerWorkspaceTerminalScope(
  workspaceId: string,
  draftKey: string,
): string | undefined {
  const scope = `${PEER_WORKSPACE_TERMINAL_PREFIX}${workspaceId}:${draftKey}`;
  return PEER_WORKSPACE_SCOPE_PATTERN.test(scope) ? scope : undefined;
}

export function parsePeerWorkspaceTerminalScope(
  scopeId: string,
): { readonly workspaceId: string; readonly draftKey: string } | undefined {
  const match = PEER_WORKSPACE_SCOPE_PATTERN.exec(scopeId);
  if (!match?.[1] || !match[2]) return undefined;
  return { workspaceId: match[1], draftKey: match[2] };
}

export function isNestedRemoteTerminalScope(scopeId: string): boolean {
  return (
    scopeId.startsWith(REMOTE_SESSION_PREFIX) ||
    scopeId.startsWith(REMOTE_CONTROL_PREFIX) ||
    scopeId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)
  );
}

export interface PeerTerminalsDsh {
  handleApiRequest(
    request: IncomingMessage,
    body: string,
    response: ServerResponse,
  ): Promise<boolean>;
  stream(endpoint: string, args: Record<string, unknown>, sink: StreamSink): boolean;
}

export interface PeerTerminalsDeps {
  readonly enabled: boolean;
  readonly dsh?: PeerTerminalsDsh | undefined;
  readonly maxDownlinkBufferedBytes?: number | undefined;
  resolveTerminalWorkspaceRoot(
    scopeId: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> | string | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendTypertError(
  response: ServerResponse,
  rpcId: string,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
  status = 200,
): void {
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  const payload = Buffer.from(
    JSON.stringify({
      type: "server-response",
      rpcId,
      result: { ok: false, error: { code, message, details } },
    }),
  );
  response
    .writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(payload.byteLength),
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      [PEER_TERMINALS_HEADER]: "1",
    })
    .end(payload);
}

async function readBoundedRpcBody(
  request: IncomingMessage,
  response: ServerResponse,
  signal: AbortSignal,
): Promise<string | undefined> {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_RPC_BODY_BYTES) {
    sendTypertError(
      response,
      "invalid-request",
      "gateway/bad-request",
      "Request body too large",
      {},
      413,
    );
    request.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (signal.aborted) return undefined;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_RPC_BODY_BYTES) {
      sendTypertError(
        response,
        "invalid-request",
        "gateway/bad-request",
        "Request body too large",
        {},
        413,
      );
      request.resume();
      return undefined;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Handle `POST /api/peer/v1/terminals/rpc` on the Peer node.
 * Whitelists only unary `terminal/*` methods, validates local session/workspace ownership,
 * rejects nested remote IDs (single-hop enforcement), and delegates to local DSH.
 */
export async function servePeerTerminalsRpc(
  request: IncomingMessage,
  response: ServerResponse,
  deps: PeerTerminalsDeps,
): Promise<void> {
  if (request.method !== "POST") {
    sendTypertError(
      response,
      "invalid-request",
      "gateway/bad-request",
      "Method not allowed",
      {},
      405,
    );
    return;
  }

  const lifetime = new AbortController();
  const abort = () => {
    if (!response.writableEnded) lifetime.abort(new Error("Peer terminal request closed"));
  };
  const abortReq = () => {
    if (!request.complete) abort();
  };
  request.once("close", abortReq);
  response.once("close", abort);

  try {
    const body = await readBoundedRpcBody(request, response, lifetime.signal);
    if (body === undefined || lifetime.signal.aborted) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      sendTypertError(
        response,
        "invalid-request",
        "gateway/bad-request",
        "Invalid JSON body",
        {},
        400,
      );
      return;
    }
    if (!isPlainObject(parsed)) {
      sendTypertError(
        response,
        "invalid-request",
        "gateway/bad-request",
        "Invalid RPC envelope",
        {},
        400,
      );
      return;
    }
    const rpcId =
      typeof parsed.rpcId === "string" && parsed.rpcId.length > 0
        ? parsed.rpcId
        : "invalid-request";
    if (!deps.enabled || !deps.dsh) {
      sendTypertError(
        response,
        rpcId,
        "terminal/unavailable",
        "Remote peer terminals are disabled on this host.",
        { reason: "disabled" },
        503,
      );
      return;
    }
    const method = parsed.method;
    if (typeof method !== "string" || !PEER_TERMINAL_RPC_METHODS.has(method)) {
      sendTypertError(
        response,
        rpcId,
        "gateway/forbidden",
        "Method is not permitted on peer terminals endpoint",
        {},
        403,
      );
      return;
    }
    const payload = isPlainObject(parsed.payload) ? parsed.payload : undefined;
    const args = payload && isPlainObject(payload.args) ? payload.args : undefined;
    const field = terminalScopeField(method);
    const scopeId = args?.[field];
    if (typeof scopeId !== "string" || scopeId.trim().length === 0) {
      sendTypertError(response, rpcId, "gateway/bad-request", `${field} is required`, {}, 400);
      return;
    }
    if (isNestedRemoteTerminalScope(scopeId)) {
      sendTypertError(
        response,
        rpcId,
        "terminal/unavailable",
        "Nested remote terminal access is not supported.",
        { reason: "nested-remote" },
        400,
      );
      return;
    }
    const cwd = await deps.resolveTerminalWorkspaceRoot(scopeId, lifetime.signal);
    if (lifetime.signal.aborted || response.destroyed) return;
    if (!cwd) {
      sendTypertError(
        response,
        rpcId,
        "terminal/unavailable",
        "Terminal requires a known local session or registered workspace on the remote host.",
        { reason: "unknown-session" },
      );
      return;
    }

    response.setHeader(PEER_TERMINALS_HEADER, "1");
    const originalUrl = request.url;
    request.url = `/api/${method}`;
    let handled: boolean;
    try {
      handled = await deps.dsh.handleApiRequest(request, body, response);
    } finally {
      request.url = originalUrl;
    }
    if (!handled && !response.headersSent && !response.destroyed) {
      sendTypertError(
        response,
        rpcId,
        "gateway/service-unavailable",
        "Terminal service is unavailable on this peer.",
      );
    }
  } catch (error) {
    console.error("[remote-peers] /api/peer/v1/terminals/rpc failed:", error);
    sendTypertError(response, "invalid-request", "gateway/internal", "Peer terminal RPC failed");
  } finally {
    request.off("close", abortReq);
    response.off("close", abort);
  }
}

/**
 * Attach the whitelisted peer terminal mux protocol to an authenticated WebSocket
 * (`/api/peer/v1/terminals/mux`). Only `terminal/attach` and `terminal/retain` are allowed.
 */
export function attachPeerTerminalsMux(socket: WebSocket, deps: PeerTerminalsDeps): void {
  const streams = new Map<
    string,
    { sink: StreamSink; inbox: DshStreamUplink; close: () => void }
  >();
  let socketClosed = false;
  const closeAllStreams = (): void => {
    if (socketClosed) return;
    socketClosed = true;
    for (const stream of [...streams.values()]) stream.close();
  };

  socket.on("error", (error) => {
    console.warn("[peer-terminals-mux] socket error:", error);
    closeAllStreams();
  });
  socket.on("close", closeAllStreams);

  if (!deps.enabled || !deps.dsh) {
    socket.close(1013, "Peer terminals unavailable");
    return;
  }
  const dsh = deps.dsh;
  const maxDownlinkBufferedBytes =
    deps.maxDownlinkBufferedBytes ?? DEFAULT_MAX_DOWNLINK_BUFFERED_BYTES;

  const send = (message: unknown): void => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };

  socket.on("message", (data) => {
    let message: {
      type?: string;
      streamId?: string;
      endpoint?: string;
      payload?: unknown;
      value?: unknown;
    };
    try {
      message = JSON.parse(String(data)) as typeof message;
    } catch {
      return;
    }
    if (!isPlainObject(message)) return;
    const streamId = typeof message.streamId === "string" ? message.streamId : "";
    if (message.type === "ping") {
      if (streamId.length > 0) send({ type: "pong", streamId });
      return;
    }
    if (message.type === "open") {
      if (!streamId) return;
      if (streams.has(streamId)) {
        streams.get(streamId)?.sink.fail("gateway/protocol", "Duplicate stream identity");
        return;
      }
      const endpoint = typeof message.endpoint === "string" ? message.endpoint : "";
      if (!PEER_TERMINAL_STREAM_ENDPOINTS.has(endpoint)) {
        send({
          type: "error",
          streamId,
          error: {
            code: "gateway/forbidden",
            message: "Stream endpoint is not permitted on peer terminals mux",
            details: {},
          },
        });
        return;
      }
      const payload = isPlainObject(message.payload) ? message.payload : undefined;
      const args = payload && isPlainObject(payload.args) ? payload.args : {};
      const field = terminalScopeField(endpoint);
      const scopeId = args[field];
      if (typeof scopeId !== "string" || scopeId.trim().length === 0) {
        send({
          type: "error",
          streamId,
          error: {
            code: "terminal/unavailable",
            message: "Invalid remote terminal session scope.",
            details: {},
          },
        });
        return;
      }
      if (isNestedRemoteTerminalScope(scopeId)) {
        send({
          type: "error",
          streamId,
          error: {
            code: "terminal/unavailable",
            message: "Nested remote terminal access is not supported.",
            details: { reason: "nested-remote" },
          },
        });
        return;
      }

      const inbox = createDshStreamUplink(STREAM_INPUT_BYTES, endpoint, (failure) => {
        sink.fail(failure.code, failure.message, failure.details);
      });
      const listeners: Array<() => void> = [];
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        streams.delete(streamId);
        void inbox.return();
        for (const listener of listeners.splice(0)) {
          try {
            listener();
          } catch (error) {
            console.error("[peer-terminals-mux] close listener failed", error);
          }
        }
      };
      const sink: StreamSink = {
        id: streamId,
        input: {
          items: inbox,
          window: {
            maxBytes: STREAM_INPUT_BYTES,
            frameOverheadBytes:
              Buffer.byteLength(JSON.stringify({ type: "item", streamId, value: null }), "utf8") -
              "null".length,
          },
        },
        get closed() {
          return closed;
        },
        push(value) {
          if (closed) return;
          if (socket.readyState !== socket.OPEN) {
            close();
            return;
          }
          const frame = JSON.stringify({ type: "item", streamId, value });
          const frameBytes = Buffer.byteLength(frame, "utf8");
          if (socket.bufferedAmount + frameBytes > maxDownlinkBufferedBytes) {
            close();
            if (socket.readyState === socket.OPEN) {
              try {
                socket.send(
                  JSON.stringify({
                    type: "error",
                    streamId,
                    error: {
                      code: "remote/slow-consumer",
                      message: "Remote terminal connection is too slow to keep up with output.",
                      details: { reason: "backpressure" },
                    },
                  }),
                );
              } catch {
                // Ignore send errors on saturated socket.
              }
            }
            return;
          }
          socket.send(frame);
        },
        end() {
          if (closed) return;
          send({ type: "end", streamId });
          close();
        },
        fail(code, errorMessage, details = {}) {
          if (closed) return;
          send({ type: "error", streamId, error: { code, message: errorMessage, details } });
          close();
        },
        onClose(listener) {
          if (closed) listener();
          else listeners.push(listener);
        },
      };
      streams.set(streamId, { sink, inbox, close });

      const resolveAbort = new AbortController();
      sink.onClose(() => resolveAbort.abort());
      void Promise.resolve(deps.resolveTerminalWorkspaceRoot(scopeId, resolveAbort.signal))
        .then((cwd) => {
          if (closed || resolveAbort.signal.aborted) return;
          if (!cwd) {
            sink.fail(
              "terminal/unavailable",
              "Terminal requires a known local session or registered workspace on the remote host.",
              { reason: "unknown-session" },
            );
            return;
          }
          if (!dsh.stream(endpoint, args, sink)) {
            sink.fail(
              "gateway/service-unavailable",
              "Terminal service is unavailable on this peer.",
            );
          }
        })
        .catch(() => {
          if (!closed) {
            sink.fail("gateway/internal", "Failed to open peer terminal stream.");
          }
        });
      return;
    }
    if (message.type === "item") {
      streams.get(streamId)?.inbox.push(message.value, Buffer.byteLength(String(data), "utf8"));
    } else if (message.type === "end") {
      streams.get(streamId)?.inbox.end();
    } else if (message.type === "cancel") {
      streams.get(streamId)?.close();
    }
  });
}
