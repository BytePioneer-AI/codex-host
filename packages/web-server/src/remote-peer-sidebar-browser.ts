/**
 * Hub-side Remote Peer sidebar browser session routing and authenticated WebSocket stream relay.
 *
 * Routes `/api/sidebar-browser` tab connections belonging to remote sessions to the owning Remote
 * Peer's `WS /api/peer/v1/sidebar-browser` via `openPeerWebSocket` (reusing direct, SSH tunnel,
 * and Relay v2 transports with SSRF and proxy enforcement). Never falls back silently to Hub's
 * local `SidebarBrowser` when a remote peer is offline, disabled, unsupported, or disconnected.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { REMOTE_PEER_HOST_ID_PREFIX } from "@codexhost/shared-contracts";
import {
  SIDEBAR_BROWSER_PATH,
  SIDEBAR_BROWSER_SESSION_PARAM,
  SIDEBAR_BROWSER_TAB_PARAM,
  isSidebarBrowserRemoteSessionId,
  isSidebarBrowserTabKey,
  parseSidebarBrowserClientMessage,
  parseSidebarBrowserControlState,
  parseSidebarBrowserSelectPopup,
  type SidebarBrowserHostMessage,
  type SidebarBrowserHostUnavailableReason,
  type SidebarBrowserUnavailableMessage,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { AccessAuth } from "./auth.ts";
import type { PeerHostClient } from "./peer-host-client.ts";
import { openPeerWebSocket } from "./peer-outbound-proxy.ts";
import {
  PEER_SIDEBAR_BROWSER_PATH,
  PeerSidebarBrowserServer,
} from "./peer-sidebar-browser-server.ts";
import type { RequestTrust } from "./request-trust.ts";
import {
  createSidebarBrowserMainStack,
  type SidebarBrowserStack,
} from "./sidebar-browser-bridge.ts";
import { remoteSessionIdentity } from "./remote-sessions.ts";

export type PeerSidebarBrowserEndpoint = Pick<PeerHostClient, "record" | "state" | "manifest"> &
  Partial<Pick<PeerHostClient, "outboundFetchOptions" | "httpOrigin">>;

export interface RemoteSidebarBrowserResolver {
  resolveDraftCanonicalId(sessionId: string): {
    readonly isDraft: boolean;
    readonly canonicalId?: string;
    readonly hostId?: string;
    readonly projectId?: string;
  };
  peerClient(hostId: string): PeerSidebarBrowserEndpoint | undefined;
}

export interface RemotePeerSidebarBrowserOptions {
  readonly wsHandshakeTimeoutMs?: number;
  readonly maxConcurrentStreamsPerPeer?: number;
  readonly maxConcurrentStreamsTotal?: number;
  readonly pingIntervalMs?: number;
  readonly pingMaxMissed?: number;
}

export type ResolvedSidebarBrowserTarget =
  | { readonly kind: "local" }
  | {
      readonly kind: "peer";
      readonly peer: PeerSidebarBrowserEndpoint;
      readonly hostId: string;
      readonly hostName: string;
    }
  | {
      readonly kind: "unavailable";
      readonly reason: SidebarBrowserHostUnavailableReason;
      readonly hostId?: string;
      readonly hostName?: string;
      readonly retriable: boolean;
    };

const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CONCURRENT_STREAMS_PER_PEER = 8;
const DEFAULT_MAX_CONCURRENT_STREAMS_TOTAL = 32;
const DEFAULT_PING_INTERVAL_MS = 20_000;
const DEFAULT_PING_MAX_MISSED = 2;
const MAX_BROWSER_PAYLOAD_BYTES = 128 * 1024;
const MAX_SESSION_ID_LENGTH = 2048;
const MAX_PRECONNECT_MESSAGES = 64;
const MAX_PRECONNECT_BYTES = 64 * 1024;
const UPLINK_HARD_LIMIT = 2 * 1024 * 1024;
const MAX_UPSTREAM_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_UPSTREAM_TEXT_BYTES = 1024 * 1024;
const DOWNLINK_HIGH_WATER_MARK = 4 * 1024 * 1024;
const DOWNLINK_HARD_LIMIT = 16 * 1024 * 1024;
const PASSTHROUGH_TEXT_TYPES = new Set(["state", "editable", "open"]);

interface ActivePeerStream {
  readonly terminate: (reason: SidebarBrowserHostUnavailableReason, retriable: boolean) => void;
  readonly credentialFingerprint: string;
}

function peerCredentialFingerprint(peer: PeerSidebarBrowserEndpoint): string {
  return `${peer.record.origin}\0${peer.record.token}`;
}

function peerDisplayName(peer: PeerSidebarBrowserEndpoint, hostId: string): string {
  const name = peer.record.name.trim();
  if (name.length > 0) return name;
  const host = peer.manifest?.hostname?.trim();
  if (host && host.length > 0) return host;
  return hostId;
}

function toWebSocketOrigin(httpOrigin: string): string {
  const url = new URL(httpOrigin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

function opaquePeerTabKey(rawTabKey: string): string {
  const digest = createHash("sha256")
    .update("codexhost-hub-sidebar-browser-tab-v1\0")
    .update(rawTabKey)
    .digest("hex")
    .slice(0, 32);
  return `h-${digest}`;
}

function isNestedRemoteThreadId(threadId: string | undefined): boolean {
  if (threadId === undefined) return false;
  return (
    isSidebarBrowserRemoteSessionId(threadId) || threadId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)
  );
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sanitizeCloseReason(reason: Buffer | string): string {
  const raw = typeof reason === "string" ? reason : reason.toString("utf8");
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  const trimmed = cleaned.trim();
  let result = "";
  let bytes = 0;
  for (const ch of trimmed) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > 123) break;
    result += ch;
    bytes += chBytes;
  }
  return result;
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${String(status)} ${reason}\r\nConnection: close\r\n\r\n`);
  }
}

function sendJson(
  ws: WebSocket,
  message: SidebarBrowserHostMessage | SidebarBrowserUnavailableMessage,
): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

function parseSessionFromRequest(url: URL): {
  readonly tabKey: string | null;
  readonly sessionId: string | undefined;
  readonly duplicateParams?: boolean;
} {
  const allTabs = url.searchParams.getAll(SIDEBAR_BROWSER_TAB_PARAM);
  const allSessions = url.searchParams.getAll(SIDEBAR_BROWSER_SESSION_PARAM);
  if (allTabs.length > 1 || allSessions.length > 1) {
    return { tabKey: null, sessionId: undefined, duplicateParams: true };
  }
  const tabKey = allTabs[0] ?? null;
  const explicitSession = allSessions[0] ?? null;
  if (explicitSession !== null && explicitSession !== "") {
    return { tabKey, sessionId: explicitSession };
  }
  // Fallback for cached clients that omit `session`: recover remote prefix from `<sessionId>:<tabId>`.
  if (tabKey !== null && isSidebarBrowserRemoteSessionId(tabKey)) {
    const lastColon = tabKey.lastIndexOf(":");
    return {
      tabKey,
      sessionId: lastColon > 0 ? tabKey.slice(0, lastColon) : tabKey,
    };
  }
  return { tabKey, sessionId: undefined };
}

export class RemotePeerSidebarBrowser {
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BROWSER_PAYLOAD_BYTES,
  });
  private readonly wsHandshakeTimeoutMs: number;
  private readonly maxConcurrentStreamsPerPeer: number;
  private readonly maxConcurrentStreamsTotal: number;
  private readonly pingIntervalMs: number;
  private readonly pingMaxMissed: number;
  private readonly activeStreamsByPeer = new Map<string, Set<ActivePeerStream>>();
  private activeStreamsTotal = 0;
  private closed = false;

  constructor(
    private readonly resolver: RemoteSidebarBrowserResolver,
    options: RemotePeerSidebarBrowserOptions = {},
  ) {
    this.wsHandshakeTimeoutMs = options.wsHandshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
    this.maxConcurrentStreamsPerPeer =
      options.maxConcurrentStreamsPerPeer ?? DEFAULT_MAX_CONCURRENT_STREAMS_PER_PEER;
    this.maxConcurrentStreamsTotal =
      options.maxConcurrentStreamsTotal ?? DEFAULT_MAX_CONCURRENT_STREAMS_TOTAL;
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.pingMaxMissed = Math.max(1, options.pingMaxMissed ?? DEFAULT_PING_MAX_MISSED);
  }

  /** Resolve whether a sidebar browser session targets local Hub, a connected Peer, or is unavailable. */
  resolveTarget(sessionId: string | null | undefined): ResolvedSidebarBrowserTarget {
    if (sessionId === null || sessionId === undefined || sessionId === "") {
      return { kind: "local" };
    }
    if (sessionId.startsWith("remote-control:")) {
      return { kind: "unavailable", reason: "unsupported-host", retriable: false };
    }

    const draft = this.resolver.resolveDraftCanonicalId(sessionId);
    let hostId: string | undefined;
    let threadId: string | undefined;

    if (draft.isDraft) {
      if (draft.canonicalId) {
        try {
          const identity = remoteSessionIdentity(draft.canonicalId);
          if (!identity) {
            return { kind: "unavailable", reason: "unsupported-host", retriable: false };
          }
          hostId = identity.hostId;
          threadId = identity.threadId;
        } catch {
          return { kind: "unavailable", reason: "unsupported-host", retriable: false };
        }
      } else if (draft.hostId) {
        hostId = draft.hostId;
      } else if (isSidebarBrowserRemoteSessionId(sessionId)) {
        return { kind: "unavailable", reason: "unsupported-host", retriable: false };
      } else {
        return { kind: "local" };
      }
    } else if (isSidebarBrowserRemoteSessionId(sessionId)) {
      try {
        const identity = remoteSessionIdentity(sessionId);
        if (!identity) {
          return { kind: "unavailable", reason: "unsupported-host", retriable: false };
        }
        hostId = identity.hostId;
        threadId = identity.threadId;
      } catch {
        return { kind: "unavailable", reason: "unsupported-host", retriable: false };
      }
    } else {
      return { kind: "local" };
    }

    if (!hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX) || isNestedRemoteThreadId(threadId)) {
      return { kind: "unavailable", reason: "unsupported-host", hostId, retriable: false };
    }

    const peer = this.resolver.peerClient(hostId);
    if (!peer) {
      return { kind: "unavailable", reason: "peer-disabled", hostId, retriable: false };
    }
    const hostName = peerDisplayName(peer, hostId);
    if (!peer.record.enabled) {
      return { kind: "unavailable", reason: "peer-disabled", hostId, hostName, retriable: false };
    }
    if (peer.state !== "connected") {
      return { kind: "unavailable", reason: "peer-offline", hostId, hostName, retriable: true };
    }
    if (peer.manifest?.capabilities?.sidebarBrowser !== 1) {
      return {
        kind: "unavailable",
        reason: "peer-unsupported",
        hostId,
        hostName,
        retriable: false,
      };
    }

    return { kind: "peer", peer, hostId, hostName };
  }

  /**
   * Intercept `/api/sidebar-browser` upgrades owned by remote sessions.
   * Returns `false` for local sessions and WebRTC signaling connections so Hub's local
   * `SidebarBrowser` handles them unchanged. Returns `true` for all remote sessions (including
   * auth failures and unavailable/unsupported targets) so they never silently fall back to Hub.
   */
  tryUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    auth: AccessAuth | undefined,
  ): boolean {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://local");
    } catch {
      return false;
    }
    const { tabKey, sessionId, duplicateParams } = parseSessionFromRequest(url);
    if (duplicateParams) {
      const credential = auth?.admitUpgrade(request, socket, true);
      if (auth !== undefined && credential === undefined) return true;
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }
    // Page-level WebRTC signaling (no `tab` query param) always belongs to Hub's DirectSession.
    if (tabKey === null || sessionId === undefined) return false;

    const resolved = this.resolveTarget(sessionId);
    if (resolved.kind === "local") return false;

    const credential = auth?.admitUpgrade(request, socket, true);
    if (auth !== undefined && credential === undefined) return true;

    if (this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return true;
    }

    if (!isSidebarBrowserTabKey(tabKey) || sessionId.length > MAX_SESSION_ID_LENGTH) {
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }

    if (resolved.kind === "unavailable") {
      this.upgradeUnavailable(request, socket, head, resolved);
      return true;
    }

    const peerSet = this.activeStreamsByPeer.get(resolved.hostId);
    const peerCount = peerSet?.size ?? 0;
    if (
      peerCount >= this.maxConcurrentStreamsPerPeer ||
      this.activeStreamsTotal >= this.maxConcurrentStreamsTotal
    ) {
      this.upgradeUnavailable(request, socket, head, {
        kind: "unavailable",
        reason: "peer-busy",
        hostId: resolved.hostId,
        hostName: resolved.hostName,
        retriable: true,
      });
      return true;
    }

    try {
      this.wss.handleUpgrade(request, socket, head, (browserWs) => {
        browserWs.on("error", () => {});
        if (this.closed) {
          browserWs.close(1001, "Server shutting down");
          return;
        }
        this.relayStream(browserWs, resolved, tabKey);
      });
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
    }
    return true;
  }

  /** Terminate all active sidebar browser relays for a peer (e.g. offline, removed, or disabled). */
  dropPeer(
    hostId: string,
    reason: SidebarBrowserHostUnavailableReason = "peer-disconnected",
    retriable = true,
  ): void {
    const set = this.activeStreamsByPeer.get(hostId);
    if (!set) return;
    for (const entry of [...set]) {
      try {
        entry.terminate(reason, retriable);
      } catch {
        // Ignore teardown errors during peer drop.
      }
    }
  }

  /** Drop active streams if a peer was removed, disabled, disconnected, or had credentials rotated. */
  syncPeer(hostId: string): void {
    const set = this.activeStreamsByPeer.get(hostId);
    if (!set || set.size === 0) return;
    const peer = this.resolver.peerClient(hostId);
    if (!peer?.record.enabled) {
      this.dropPeer(hostId, "peer-disabled", false);
      return;
    }
    if (peer.state !== "connected") {
      this.dropPeer(hostId, "peer-disconnected", true);
      return;
    }
    if (peer.manifest?.capabilities?.sidebarBrowser !== 1) {
      this.dropPeer(hostId, "peer-unsupported", false);
      return;
    }
    const currentFingerprint = peerCredentialFingerprint(peer);
    for (const entry of [...set]) {
      if (entry.credentialFingerprint !== currentFingerprint) {
        try {
          entry.terminate("peer-disabled", false);
        } catch {
          // Ignore teardown errors during credential rotation.
        }
      }
    }
  }

  /** Close all active relays and the internal WebSocketServer on Hub shutdown. */
  close(): void {
    this.closed = true;
    for (const hostId of [...this.activeStreamsByPeer.keys()]) {
      this.dropPeer(hostId, "peer-disconnected", true);
    }
    this.wss.close();
  }

  private registerStream(
    hostId: string,
    credentialFingerprint: string,
    terminate: (reason: SidebarBrowserHostUnavailableReason, retriable: boolean) => void,
  ): (() => void) | undefined {
    const peerSet = this.activeStreamsByPeer.get(hostId);
    const peerCount = peerSet?.size ?? 0;
    if (
      peerCount >= this.maxConcurrentStreamsPerPeer ||
      this.activeStreamsTotal >= this.maxConcurrentStreamsTotal
    ) {
      return undefined;
    }
    const set = peerSet ?? new Set<ActivePeerStream>();
    if (!peerSet) this.activeStreamsByPeer.set(hostId, set);
    const entry: ActivePeerStream = { terminate, credentialFingerprint };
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

  private upgradeUnavailable(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    target: Extract<ResolvedSidebarBrowserTarget, { readonly kind: "unavailable" }>,
  ): void {
    try {
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        ws.on("error", () => {});
        sendJson(ws, {
          type: "unavailable",
          reason: target.reason,
          ...(target.hostId === undefined ? {} : { hostId: target.hostId }),
          ...(target.hostName === undefined ? {} : { hostName: target.hostName }),
          retriable: target.retriable,
        });
        ws.close(1000);
      });
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
    }
  }

  private relayStream(
    browserWs: WebSocket,
    target: Extract<ResolvedSidebarBrowserTarget, { readonly kind: "peer" }>,
    rawTabKey: string,
  ): void {
    const connectAbort = new AbortController();
    let upstreamWs: WebSocket | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    let browserAlive = true;
    let upstreamMissedPongs = 0;
    let upstreamOpened = false;
    let inFlightBrowserSends = 0;
    let pendingBinaryFrame: Buffer | undefined;
    let closed = false;
    let releaseStream: (() => void) | undefined;
    const preconnectQueue: string[] = [];
    let preconnectBytes = 0;

    const cleanup = (
      unavailable?: {
        readonly reason: SidebarBrowserHostUnavailableReason;
        readonly retriable: boolean;
      },
      browserClose?: { readonly code: number; readonly reason: string },
    ): void => {
      if (closed) return;
      closed = true;
      if (pingTimer !== undefined) {
        clearInterval(pingTimer);
        pingTimer = undefined;
      }
      connectAbort.abort();
      preconnectQueue.length = 0;
      pendingBinaryFrame = undefined;
      releaseStream?.();
      releaseStream = undefined;

      const upstream = upstreamWs;
      upstreamWs = undefined;
      if (upstream !== undefined) {
        try {
          if (upstream.readyState === WebSocket.OPEN) {
            upstream.close(1000);
          } else if (upstream.readyState === WebSocket.CONNECTING) {
            upstream.terminate();
          }
        } catch {
          // Ignore upstream teardown errors.
        }
      }

      if (browserWs.readyState === WebSocket.OPEN) {
        try {
          if (unavailable !== undefined) {
            sendJson(browserWs, {
              type: "unavailable",
              reason: unavailable.reason,
              hostId: target.hostId,
              hostName: target.hostName,
              retriable: unavailable.retriable,
            });
            browserWs.close(1000);
          } else if (browserClose !== undefined) {
            browserWs.close(browserClose.code, browserClose.reason);
          } else {
            browserWs.close(1000);
          }
        } catch {
          // Ignore browser teardown errors.
        }
      } else if (browserWs.readyState === WebSocket.CONNECTING) {
        browserWs.terminate();
      }
    };

    browserWs.on("pong", () => {
      browserAlive = true;
    });
    browserWs.on("close", () => cleanup());
    browserWs.on("error", () => cleanup());

    releaseStream = this.registerStream(
      target.hostId,
      peerCredentialFingerprint(target.peer),
      (reason, retriable) => {
        cleanup({ reason, retriable });
      },
    );
    if (!releaseStream) {
      cleanup({ reason: "peer-busy", retriable: true });
      return;
    }

    sendJson(browserWs, {
      type: "host",
      scope: "remote-peer",
      hostId: target.hostId,
      hostName: target.hostName,
      directAllowed: false,
    });

    browserWs.on("message", (data, isBinary) => {
      if (closed || isBinary) return;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawDataToBuffer(data).toString("utf8"));
      } catch {
        return;
      }
      const message = parseSidebarBrowserClientMessage(parsedJson);
      if (message === undefined) return;
      // Never forward Hub-local WebRTC direct transport bindings to a remote Peer.
      if (message.type === "transport") return;

      const serialized = JSON.stringify(message);
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (upstreamOpened && upstreamWs?.readyState === WebSocket.OPEN) {
        if (upstreamWs.bufferedAmount + bytes > UPLINK_HARD_LIMIT) {
          cleanup({ reason: "peer-disconnected", retriable: true });
          return;
        }
        upstreamWs.send(serialized);
        return;
      }
      // Drop transient pointer hover noise before upstream finishes handshake.
      if (message.type === "mouse" && message.action === "move") return;
      if (
        preconnectQueue.length >= MAX_PRECONNECT_MESSAGES ||
        preconnectBytes + bytes > MAX_PRECONNECT_BYTES
      ) {
        cleanup({ reason: "peer-disconnected", retriable: true });
        return;
      }
      preconnectQueue.push(serialized);
      preconnectBytes += bytes;
    });

    void (async () => {
      try {
        const targetOrigin = target.peer.httpOrigin?.() ?? target.peer.record.origin;
        const wsOrigin = toWebSocketOrigin(targetOrigin);
        const peerTabKey = opaquePeerTabKey(rawTabKey);
        const upstreamUrl = `${wsOrigin}${PEER_SIDEBAR_BROWSER_PATH}?${SIDEBAR_BROWSER_TAB_PARAM}=${encodeURIComponent(peerTabKey)}`;
        const ws = await openPeerWebSocket(upstreamUrl, {
          headers: {
            authorization: `Bearer ${target.peer.record.token}`,
          },
          signal: connectAbort.signal,
          handshakeTimeoutMs: this.wsHandshakeTimeoutMs,
          maxPayload: MAX_UPSTREAM_FRAME_BYTES,
          ...target.peer.outboundFetchOptions?.(),
        });
        if (closed) {
          // Attach an error handler before terminating a CONNECTING socket so ws never emits an unhandled error.
          ws.on("error", () => {});
          try {
            if (ws.readyState === WebSocket.OPEN) ws.close(1000);
            else ws.terminate();
          } catch {
            // Ignore.
          }
          return;
        }
        upstreamWs = ws;
        ws.on("error", () => {
          if (!closed) {
            cleanup({
              reason: upstreamOpened ? "peer-disconnected" : "peer-connect-failed",
              retriable: true,
            });
          }
        });

        ws.on("pong", () => {
          upstreamMissedPongs = 0;
        });

        ws.once("open", () => {
          if (closed) {
            ws.close(1000);
            return;
          }
          upstreamOpened = true;
          for (const queued of preconnectQueue.splice(0)) {
            if (ws.readyState !== WebSocket.OPEN) break;
            if (ws.bufferedAmount + Buffer.byteLength(queued, "utf8") > UPLINK_HARD_LIMIT) {
              cleanup({ reason: "peer-disconnected", retriable: true });
              return;
            }
            ws.send(queued);
          }
          preconnectBytes = 0;

          pingTimer = setInterval(
            () => {
              if (closed) return;
              if (!browserAlive) {
                browserWs.terminate();
                cleanup();
                return;
              }
              if (upstreamMissedPongs >= this.pingMaxMissed) {
                cleanup({ reason: "peer-disconnected", retriable: true });
                return;
              }
              browserAlive = false;
              upstreamMissedPongs += 1;
              try {
                if (browserWs.readyState === WebSocket.OPEN) browserWs.ping();
                if (ws.readyState === WebSocket.OPEN) ws.ping();
              } catch {
                cleanup({ reason: "peer-disconnected", retriable: true });
              }
            },
            Math.max(250, this.pingIntervalMs),
          );
          pingTimer.unref?.();
        });

        const forwardToBrowser = (
          payload: Buffer | string,
          byteLength: number,
          binary: boolean,
        ): void => {
          // Coalesce excess binary video frames instead of calling ws.pause() so ping/pong
          // control frames continue flowing normally on both sides of the relay.
          if (
            binary &&
            inFlightBrowserSends > 0 &&
            browserWs.bufferedAmount > DOWNLINK_HIGH_WATER_MARK
          ) {
            pendingBinaryFrame = payload as Buffer;
            return;
          }
          if (browserWs.bufferedAmount + byteLength > DOWNLINK_HARD_LIMIT) {
            cleanup({ reason: "peer-disconnected", retriable: true });
            return;
          }
          inFlightBrowserSends += 1;
          browserWs.send(payload, { binary }, (error) => {
            inFlightBrowserSends = Math.max(0, inFlightBrowserSends - 1);
            if (error) {
              cleanup();
              return;
            }
            if (
              !closed &&
              pendingBinaryFrame !== undefined &&
              browserWs.readyState === WebSocket.OPEN &&
              browserWs.bufferedAmount <= DOWNLINK_HIGH_WATER_MARK
            ) {
              const nextFrame = pendingBinaryFrame;
              pendingBinaryFrame = undefined;
              forwardToBrowser(nextFrame, nextFrame.byteLength, true);
            }
          });
        };

        ws.on("message", (data, isBinary) => {
          if (closed || browserWs.readyState !== WebSocket.OPEN) return;
          const bytes = rawDataToBuffer(data);
          if (isBinary) {
            if (bytes.byteLength > MAX_UPSTREAM_FRAME_BYTES) {
              cleanup({ reason: "peer-disconnected", retriable: true });
              return;
            }
            forwardToBrowser(bytes, bytes.byteLength, true);
            return;
          }
          if (bytes.byteLength > MAX_UPSTREAM_TEXT_BYTES) {
            cleanup({ reason: "peer-disconnected", retriable: true });
            return;
          }
          const text = bytes.toString("utf8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            return;
          }
          if (
            typeof parsed !== "object" ||
            parsed === null ||
            Array.isArray(parsed) ||
            typeof (parsed as { type?: unknown }).type !== "string"
          ) {
            return;
          }
          const messageType = (parsed as { type: string }).type;
          if (PASSTHROUGH_TEXT_TYPES.has(messageType)) {
            forwardToBrowser(text, bytes.byteLength, false);
            return;
          }
          if (messageType === "control-state" || messageType === "select-popup") {
            const validated =
              messageType === "control-state"
                ? parseSidebarBrowserControlState(parsed)
                : parseSidebarBrowserSelectPopup(parsed);
            if (!validated) return;
            const serialized = JSON.stringify(validated);
            forwardToBrowser(serialized, Buffer.byteLength(serialized, "utf8"), false);
          }
        });

        ws.once("unexpected-response", (_req, res) => {
          const status = res.statusCode ?? 0;
          res.resume();
          if (status === 404 || status === 501 || status === 503) {
            cleanup({ reason: "peer-unsupported", retriable: false });
          } else if (status === 401 || status === 403) {
            cleanup({ reason: "peer-auth-failed", retriable: false });
          } else if (status === 429) {
            cleanup({ reason: "peer-busy", retriable: true });
          } else {
            cleanup({ reason: "peer-connect-failed", retriable: true });
          }
        });

        ws.once("close", (code, reason) => {
          if (closed) return;
          if (code === 1013) {
            cleanup(undefined, { code: 1013, reason: sanitizeCloseReason(reason) });
            return;
          }
          cleanup({
            reason: upstreamOpened ? "peer-disconnected" : "peer-connect-failed",
            retriable: true,
          });
        });
      } catch {
        if (!closed) {
          cleanup({ reason: "peer-connect-failed", retriable: true });
        }
      }
    })();
  }
}

/**
 * Bundles local `SidebarBrowser`, Peer inbound `PeerSidebarBrowserServer`, and Hub outbound
 * `RemotePeerSidebarBrowser` wiring behind a single upgrade/lifecycle facade for `main.ts`.
 */
export function createSidebarBrowserEndpoints(resolver: RemoteSidebarBrowserResolver) {
  const remote = new RemotePeerSidebarBrowser(resolver);
  let localStack: SidebarBrowserStack | undefined;
  let peerServer: PeerSidebarBrowserServer | undefined;

  return {
    syncPeer: (hostId: string) => remote.syncPeer(hostId),
    dropPeer: (hostId: string, reason?: SidebarBrowserHostUnavailableReason, retriable?: boolean) =>
      remote.dropPeer(hostId, reason, retriable),
    async attachMainStack(
      ...args: Parameters<typeof createSidebarBrowserMainStack>
    ): Promise<SidebarBrowserStack> {
      const stack = await createSidebarBrowserMainStack(...args);
      localStack = stack;
      peerServer = new PeerSidebarBrowserServer({ sidebarBrowser: stack.browser });
      return stack;
    },
    tryUpgrade(
      path: string | undefined,
      request: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      trust: RequestTrust,
      auth: AccessAuth | undefined,
    ): boolean {
      if (path === SIDEBAR_BROWSER_PATH) {
        if (!remote.tryUpgrade(request, socket, head, auth)) {
          localStack?.browser.upgrade(request, socket, head, trust, auth);
        }
        return true;
      }
      if (path === PEER_SIDEBAR_BROWSER_PATH) {
        peerServer?.upgrade(request, socket, head, auth);
        return true;
      }
      return false;
    },
    async close(): Promise<void> {
      remote.close();
      peerServer?.close();
      await localStack?.close();
    },
  };
}
