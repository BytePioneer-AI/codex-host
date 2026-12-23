/**
 * Managed Relay v2 Peer transport: establishes a 1-RTT E2EE client session to a remote Peer via
 * `<relayUrl>/v2/connect/<hostId>` and exposes a local `127.0.0.1:0` HTTP/WebSocket loopback
 * bridge for `PeerHostClient` (`managedLoopbackPort`) and `PeerPortForwardClient`.
 */
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type ClientOptions, type RawData } from "ws";
import {
  completeClientHandshake,
  createClientHello,
  createResumeHello,
  decodePingAckPayload,
  decodePongAckPayload,
  encodePongAckPayload,
  MUX_ACK,
  MUX_HTTP_REQ_BODY,
  MUX_HTTP_REQ_END,
  MUX_HTTP_REQ_HEAD,
  MUX_HTTP_RES_BODY,
  MUX_HTTP_RES_END,
  MUX_HTTP_RES_HEAD,
  MUX_MAX_CHUNK_BYTES,
  MUX_PING,
  MUX_PONG,
  MUX_STREAM_RST,
  MUX_WS_BINARY,
  MUX_WS_BINARY_PART,
  MUX_WS_CLOSE,
  MUX_WS_MAX_MESSAGE_BYTES,
  MUX_WS_OPEN,
  MUX_WS_OPEN_OK,
  MUX_WS_TEXT,
  MUX_WS_TEXT_GZIP,
  MUX_WS_TEXT_GZIP_PART,
  MUX_WS_TEXT_PART,
  PACKET_RESUME_OK,
  PACKET_RESUME_REJECT,
  parseAndVerifyResumeOk,
  parseResumeReject,
  RELAY_V2_MAX_FRAME_BYTES,
  RELAY_V2_REPLAY_RING_BYTES,
  type RelayV2Cipher,
  RelayV2CryptoError,
  RelayV2ReplayRing,
  type MuxFrame,
} from "./remote-relay-v2/crypto.ts";
import {
  encodeWsMuxFrames,
  splitMuxChunks,
  WsFragmentAssembler,
} from "./remote-relay-v2/ws-fragments.ts";
import {
  buildRelayV2WsUrl,
  createRelayV2WsOptions,
  type RelayV2TransportMode,
} from "./remote-relay-v2/links.ts";
import {
  classifyRelayCloseFrame,
  classifyUnexpectedRelayHttpResponse,
  CLOSE_OFFLINE,
  CLOSE_UNAUTHORIZED,
  DEFAULT_LOCAL_HTTP_CONNECT_TIMEOUT_MS,
  DEFAULT_PRIMARY_TRANSIENT_RETRY_DELAY_MS,
  isSendableWsCloseCode,
  isTransientRelayDialError,
  rawDataToBuffer,
  RelayV2KeepaliveController,
  resolveDialAttemptTimeoutMs,
  resolvePeerRelayV2DialTransports,
  sanitizeLocalHeaders,
  toHttpPolicyUrl,
} from "./peer-relay-v2-dial.ts";
import {
  parsePeerUrl,
  PeerHostPolicyError,
  resolveAndValidatePeerHost,
  type PeerDnsLookup,
} from "./peer-host-store.ts";
import { RpcError } from "./transport.ts";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_FAILOVER_BUDGET_MS = 18_000;
const DEFAULT_FALLBACK_CANDIDATE_TIMEOUT_MS = 6_000;
const DEFAULT_RESUME_GRACE_MS = 25_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 20_000;
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 8_000;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const RESUME_FIRST_RECONNECT_DELAY_MS = 50;
const RESUME_MAX_RECONNECT_DELAY_MS = 2_000;
const MAX_RECONNECT_DELAY_MS = 10_000;
const MAX_PENDING_WS_FRAMES = 64;
const MUX_ACK_BATCH_FRAMES = 16;
const MUX_ACK_BATCH_BYTES = 64 * 1024;
const MUX_ACK_COALESCE_MS = 250;

interface PendingHttpStream {
  res: ServerResponse;
  headersSent: boolean;
  finished: boolean;
}

interface PendingWsStream {
  ws: WebSocket;
  opened: boolean;
  closed: boolean;
  pending: Array<{ kind: "text"; text: string } | { kind: "binary"; data: Buffer }>;
  rxAssembler: WsFragmentAssembler;
}

export interface PeerRelayV2TunnelOptions {
  readonly relayUrl: string;
  readonly hostId: string;
  readonly token: string;
  readonly pin?: string | undefined;
  readonly allowLoopback?: boolean | undefined;
  readonly dnsLookup?: PeerDnsLookup | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly failoverBudgetMs?: number | undefined;
  readonly resolveFallbackRelayUrls?:
    ((failedRelayUrl: string) => Promise<readonly string[]>) | undefined;
  readonly onRelayUrlChanged?: ((nextRelayUrl: string) => void) | undefined;
  readonly onConnectionStateChanged?: ((connected: boolean) => void) | undefined;
  readonly resumeGraceMs?: number | undefined;
  readonly replayRingMaxBytes?: number | undefined;
  readonly keepaliveIntervalMs?: number | undefined;
  readonly keepaliveTimeoutMs?: number | undefined;
  readonly transport?: RelayV2TransportMode | undefined;
  readonly localHttpConnectTimeoutMs?: number | undefined;
  readonly primaryRetryDelayMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly wsFactory?: ((url: string, options: ClientOptions) => WebSocket) | undefined;
}

export class PeerRelayV2Tunnel {
  private localServer: HttpServer | undefined;
  private localWss: WebSocketServer | undefined;
  private listeningPromise: Promise<number> | undefined;
  private boundPort: number | undefined;
  private activeRelayUrl: string;
  private preferredTransport: RelayV2TransportMode | undefined;
  private ws: WebSocket | undefined;
  private pendingWs: WebSocket | undefined;
  private cipher: RelayV2Cipher | undefined;
  private resumeKey: Buffer | undefined;
  private tunnelSessionId: string | undefined;
  private readonly outboundRing: RelayV2ReplayRing;
  private transportReady = false;
  private lastNotifiedConnected = false;
  private disconnectedAt = 0;
  private connectInFlight: Promise<void> | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private graceTimer: NodeJS.Timeout | undefined;
  private ackTimer: NodeJS.Timeout | undefined;
  private readonly keepalive: RelayV2KeepaliveController;
  private lastSentAckSeq = 0n;
  private unackedRecvFrames = 0;
  private unackedRecvBytes = 0;
  private backoffMs = INITIAL_RECONNECT_DELAY_MS;
  private nextStreamId = 1;
  private readonly httpStreams = new Map<number, PendingHttpStream>();
  private readonly wsStreams = new Map<number, PendingWsStream>();
  private closed = false;
  private authRejected = false;
  private readonly handshakeTimeoutMs: number;
  private readonly failoverBudgetMs: number;
  private readonly resumeGraceMs: number;
  private readonly localHttpConnectTimeoutMs: number;
  private readonly primaryRetryDelayMs: number;

  constructor(private readonly options: PeerRelayV2TunnelOptions) {
    this.activeRelayUrl = options.relayUrl;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.failoverBudgetMs = Math.max(200, options.failoverBudgetMs ?? DEFAULT_FAILOVER_BUDGET_MS);
    this.resumeGraceMs = Math.max(0, options.resumeGraceMs ?? DEFAULT_RESUME_GRACE_MS);
    this.localHttpConnectTimeoutMs = Math.max(
      50,
      options.localHttpConnectTimeoutMs ?? DEFAULT_LOCAL_HTTP_CONNECT_TIMEOUT_MS,
    );
    this.primaryRetryDelayMs = Math.max(
      0,
      options.primaryRetryDelayMs ?? DEFAULT_PRIMARY_TRANSIENT_RETRY_DELAY_MS,
    );
    this.outboundRing = new RelayV2ReplayRing(
      options.replayRingMaxBytes ?? RELAY_V2_REPLAY_RING_BYTES,
    );
    this.keepalive = new RelayV2KeepaliveController({
      intervalMs: Math.max(0, options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS),
      timeoutMs: Math.max(1, options.keepaliveTimeoutMs ?? DEFAULT_KEEPALIVE_TIMEOUT_MS),
      isActiveWs: (ws) =>
        !this.closed &&
        this.ws === ws &&
        this.transportReady &&
        ws.readyState === WebSocket.OPEN &&
        this.cipher !== undefined,
      preparePingAckSeq: () => {
        const recvSeq = this.currentLastRecvSeq();
        this.lastSentAckSeq = recvSeq;
        this.unackedRecvFrames = 0;
        this.unackedRecvBytes = 0;
        this.clearAckTimer();
        return recvSeq;
      },
      sendPingFrame: (payload) => this.sendMux({ type: MUX_PING, streamId: 0, payload }),
    });
  }

  get currentRelayUrl(): string {
    return this.activeRelayUrl;
  }

  livePort(): number | undefined {
    return this.closed ? undefined : this.boundPort;
  }

  get connected(): boolean {
    return (
      !this.closed &&
      this.transportReady &&
      this.ws?.readyState === WebSocket.OPEN &&
      this.cipher !== undefined
    );
  }

  private notifyConnectionState(): void {
    if (this.closed) return;
    const next = this.connected;
    if (next === this.lastNotifiedConnected) return;
    this.lastNotifiedConnected = next;
    this.options.onConnectionStateChanged?.(next);
  }

  private currentLastRecvSeq(): bigint {
    return this.cipher ? this.cipher.expectedRecvSequence - 1n : 0n;
  }

  private hasResumableSession(): boolean {
    if (!this.tunnelSessionId || !this.resumeKey || !this.cipher || this.resumeGraceMs <= 0) {
      return false;
    }
    if (this.disconnectedAt > 0 && Date.now() - this.disconnectedAt >= this.resumeGraceMs) {
      return false;
    }
    return true;
  }

  private clearGraceTimer(): void {
    if (this.graceTimer !== undefined) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
  }

  private clearAckTimer(): void {
    if (this.ackTimer !== undefined) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
  }

  private clearKeepaliveTimers(): void {
    this.keepalive.clear();
  }

  private armGraceTimer(): void {
    if (!this.disconnectedAt) {
      this.disconnectedAt = Date.now();
    }
    if (this.graceTimer !== undefined) return;
    const remaining = Math.max(0, this.resumeGraceMs - (Date.now() - this.disconnectedAt));
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (!this.transportReady && !this.closed) {
        this.clearResumeState();
        this.failActiveStreams("Relay v2 session resume timed out");
      }
    }, remaining);
    this.graceTimer.unref();
  }

  private clearResumeState(): void {
    this.clearGraceTimer();
    this.clearAckTimer();
    this.clearKeepaliveTimers();
    this.tunnelSessionId = undefined;
    this.resumeKey = undefined;
    this.cipher = undefined;
    this.transportReady = false;
    this.disconnectedAt = 0;
    this.lastSentAckSeq = 0n;
    this.unackedRecvFrames = 0;
    this.unackedRecvBytes = 0;
    this.outboundRing.clear();
  }

  private flushAck(): void {
    this.clearAckTimer();
    if (!this.tunnelSessionId || !this.cipher || !this.transportReady) return;
    const seq = this.currentLastRecvSeq();
    if (seq <= this.lastSentAckSeq) {
      this.unackedRecvFrames = 0;
      this.unackedRecvBytes = 0;
      return;
    }
    this.lastSentAckSeq = seq;
    this.unackedRecvFrames = 0;
    this.unackedRecvBytes = 0;
    this.sendMux({ type: MUX_ACK, streamId: 0, lastRecvSeq: seq });
  }

  private scheduleAck(frameBytes: number): void {
    if (!this.tunnelSessionId || !this.transportReady) return;
    this.unackedRecvFrames += 1;
    this.unackedRecvBytes += frameBytes;
    if (
      this.unackedRecvFrames >= MUX_ACK_BATCH_FRAMES ||
      this.unackedRecvBytes >= MUX_ACK_BATCH_BYTES
    ) {
      this.flushAck();
      return;
    }
    if (this.ackTimer === undefined) {
      this.ackTimer = setTimeout(() => {
        this.ackTimer = undefined;
        this.flushAck();
      }, MUX_ACK_COALESCE_MS);
      this.ackTimer.unref();
    }
  }

  private allocateStreamId(): number {
    for (let i = 0; i < 1024; i++) {
      const id = this.nextStreamId;
      this.nextStreamId = id >= 0x7fff_fffe ? 1 : id + 1;
      if (!this.httpStreams.has(id) && !this.wsStreams.has(id)) return id;
    }
    throw new Error("Exhausted Relay v2 mux stream identifiers");
  }

  private async ensureListening(): Promise<number> {
    if (this.closed) throw new RpcError("remote/offline", "Relay v2 tunnel is closed");
    if (this.boundPort !== undefined) return this.boundPort;
    if (!this.listeningPromise) {
      this.listeningPromise = new Promise<number>((resolve, reject) => {
        const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
        const server = createHttpServer((req, res) => {
          void this.handleLocalHttp(req, res);
        });
        server.on("upgrade", (req, socket, head) => {
          void this.handleLocalUpgrade(req, socket, head);
        });
        const onError = (err: Error) => {
          server.close();
          wss.close();
          this.listeningPromise = undefined;
          reject(err);
        };
        server.once("error", onError);
        server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
          server.off("error", onError);
          if (this.closed) {
            server.close();
            wss.close();
            reject(new RpcError("remote/offline", "Relay v2 tunnel is closed"));
            return;
          }
          const addr = server.address();
          if (!addr || typeof addr !== "object") {
            server.close();
            wss.close();
            reject(new Error("Failed to bind Relay v2 loopback proxy"));
            return;
          }
          this.localServer = server;
          this.localWss = wss;
          this.boundPort = addr.port;
          resolve(addr.port);
        });
      });
    }
    return this.listeningPromise;
  }

  async ensureConnected(signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const port = await this.ensureListening();
    if (this.connected) return port;
    await this.connectSession(signal);
    return port;
  }

  private async validateRelayHostPolicy(relayUrl = this.activeRelayUrl): Promise<void> {
    const httpUrl = parsePeerUrl(toHttpPolicyUrl(relayUrl).href, {
      allowLoopback: this.options.allowLoopback === true,
    });
    await resolveAndValidatePeerHost(httpUrl, {
      allowLoopback: this.options.allowLoopback === true,
      dnsLookup: this.options.dnsLookup,
    });
  }

  private async connectSession(signal?: AbortSignal): Promise<void> {
    if (this.closed) throw new RpcError("remote/offline", "Relay v2 tunnel is closed");
    if (this.connected) return;
    const hadPendingReconnect = this.reconnectTimer !== undefined;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    if (!this.connectInFlight) {
      const attempt = this.dialAndHandshake()
        .catch((err) => {
          if (
            !this.closed &&
            !this.authRejected &&
            !this.connected &&
            !(err instanceof PeerHostPolicyError) &&
            (hadPendingReconnect || this.hasResumableSession())
          ) {
            this.scheduleReconnect();
          }
          throw err;
        })
        .finally(() => {
          if (this.connectInFlight === attempt) {
            this.connectInFlight = undefined;
          }
        });
      this.connectInFlight = attempt;
    }

    if (!signal) {
      await this.connectInFlight;
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new RpcError("remote/offline", "Relay v2 connection aborted"),
        );
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.connectInFlight!.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private async waitRetryDelay(delayMs: number): Promise<void> {
    if (delayMs <= 0 || this.closed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref();
    });
  }

  private async dialRelayWithTransports(
    relayUrl: string,
    dialOptions?: {
      isFallback?: boolean;
      deferDropOnOffline?: boolean;
      timeoutMs?: number;
      onOfflineClose?: () => void;
      onFailoverEligibility?: (eligible: boolean) => void;
    },
  ): Promise<void> {
    const isFallback = dialOptions?.isFallback === true;
    await this.validateRelayHostPolicy(relayUrl);
    if (this.closed) throw new RpcError("remote/offline", "Relay v2 tunnel is closed");

    const connectUrl = buildRelayV2WsUrl(
      relayUrl,
      `/v2/connect/${encodeURIComponent(this.options.hostId)}`,
    );
    const transports = resolvePeerRelayV2DialTransports(connectUrl, {
      pin: this.options.pin,
      transport: this.options.transport,
      preferredTransport: this.preferredTransport,
      env: this.options.env,
    });
    const startedAt = Date.now();
    const totalTimeoutMs = Math.max(100, dialOptions?.timeoutMs ?? this.handshakeTimeoutMs);
    const remainingTimeout = (): number => Math.max(100, totalTimeoutMs - (Date.now() - startedAt));

    let lastErr: unknown;
    let lastWasTransportError = false;
    let lastWasTransientError = false;
    let sawOfflineClose = false;
    for (let i = 0; i < transports.length; i += 1) {
      const transport = transports[i];
      const remainingAttempts = transports.length - i;
      const hasMoreAttempts = remainingAttempts > 1;
      let sawTransportError = false;
      let sawTransientError = false;
      try {
        await this.dialSingleRelay(connectUrl, {
          ...dialOptions,
          transport,
          timeoutMs: resolveDialAttemptTimeoutMs(totalTimeoutMs, startedAt, remainingAttempts),
          deferDropOnError: hasMoreAttempts || (!isFallback && this.primaryRetryDelayMs >= 0),
          onOfflineClose: () => {
            sawOfflineClose = true;
            dialOptions?.onOfflineClose?.();
          },
          onTransportError: (transient) => {
            sawTransportError = true;
            sawTransientError = transient;
          },
        });
        if (transport !== undefined) {
          this.preferredTransport = transport;
        }
        return;
      } catch (err) {
        lastErr = err;
        lastWasTransportError = sawTransportError;
        lastWasTransientError = sawTransientError || isTransientRelayDialError(err);
        if (this.closed || this.authRejected || err instanceof PeerHostPolicyError) {
          throw err;
        }
        if (hasMoreAttempts && (sawTransportError || lastWasTransientError)) {
          continue;
        }
        break;
      }
    }

    // Fast single same-node retry on transient socket errors (e.g. ECONNRESET) before falling
    // over to sibling nodes and burning the full failover budget.
    if (
      !isFallback &&
      !this.closed &&
      !this.authRejected &&
      transports.length === 1 &&
      lastWasTransientError &&
      lastWasTransportError
    ) {
      await this.waitRetryDelay(this.primaryRetryDelayMs);
      if (!this.closed && !this.authRejected) {
        try {
          await this.dialSingleRelay(connectUrl, {
            ...dialOptions,
            transport: transports[0],
            timeoutMs: remainingTimeout(),
            onOfflineClose: () => {
              sawOfflineClose = true;
              dialOptions?.onOfflineClose?.();
            },
          });
          if (transports[0] !== undefined) {
            this.preferredTransport = transports[0];
          }
          return;
        } catch (retryErr) {
          lastErr = retryErr;
        }
      }
    }

    if (
      !isFallback &&
      !(dialOptions?.deferDropOnOffline && sawOfflineClose) &&
      !this.hasResumableSession()
    ) {
      this.clearResumeState();
      this.failActiveStreams(
        lastErr instanceof Error ? lastErr.message : "Relay v2 connection failed",
      );
    }
    throw lastErr;
  }

  private async dialAndHandshake(): Promise<void> {
    const hasFallbackResolver = Boolean(this.options.resolveFallbackRelayUrls);
    let primaryReportedOffline = false;
    let primaryFailoverEligible = true;
    const roundStartedAt = Date.now();
    try {
      await this.dialRelayWithTransports(this.activeRelayUrl, {
        deferDropOnOffline: hasFallbackResolver,
        onOfflineClose: () => {
          primaryReportedOffline = true;
        },
        onFailoverEligibility: (eligible) => {
          primaryFailoverEligible = eligible;
        },
      });
      return;
    } catch (primaryErr) {
      if (
        this.closed ||
        this.authRejected ||
        !primaryFailoverEligible ||
        primaryErr instanceof PeerHostPolicyError ||
        !this.options.resolveFallbackRelayUrls
      ) {
        if (primaryReportedOffline) {
          this.clearResumeState();
          this.failActiveStreams(
            primaryErr instanceof Error ? primaryErr.message : "Remote peer is offline on Relay v2",
          );
        }
        throw primaryErr;
      }

      const deadline = roundStartedAt + this.failoverBudgetMs;
      const remainingBeforeResolve = deadline - Date.now();
      if (remainingBeforeResolve <= 100) {
        if (primaryReportedOffline) {
          this.clearResumeState();
          this.failActiveStreams(
            primaryErr instanceof Error ? primaryErr.message : "Remote peer is offline on Relay v2",
          );
        }
        throw primaryErr;
      }

      let candidates: readonly string[];
      try {
        let resolveTimer: NodeJS.Timeout | undefined;
        try {
          candidates = await Promise.race([
            this.options.resolveFallbackRelayUrls(this.activeRelayUrl),
            new Promise<readonly string[]>((resolve) => {
              resolveTimer = setTimeout(() => resolve([]), Math.min(3_000, remainingBeforeResolve));
              resolveTimer.unref();
            }),
          ]);
        } finally {
          if (resolveTimer !== undefined) clearTimeout(resolveTimer);
        }
      } catch {
        if (primaryReportedOffline) {
          this.clearResumeState();
          this.failActiveStreams(
            primaryErr instanceof Error ? primaryErr.message : "Remote peer is offline on Relay v2",
          );
        }
        throw primaryErr;
      }

      for (const candidateUrl of candidates) {
        if (this.closed || this.authRejected) break;
        if (!candidateUrl || candidateUrl === this.activeRelayUrl) continue;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 100) break;
        const candidateTimeoutMs = Math.min(
          this.handshakeTimeoutMs,
          DEFAULT_FALLBACK_CANDIDATE_TIMEOUT_MS,
          remainingMs,
        );
        try {
          await this.dialRelayWithTransports(candidateUrl, {
            isFallback: true,
            timeoutMs: candidateTimeoutMs,
          });
          this.activeRelayUrl = candidateUrl;
          this.options.onRelayUrlChanged?.(candidateUrl);
          return;
        } catch (fallbackErr) {
          if (this.authRejected) throw fallbackErr;
        }
      }
      if (primaryReportedOffline) {
        this.clearResumeState();
        this.failActiveStreams(
          primaryErr instanceof Error ? primaryErr.message : "Remote peer is offline on Relay v2",
        );
      }
      throw primaryErr;
    }
  }

  private async dialSingleRelay(
    connectUrl: string,
    dialOptions?: {
      isFallback?: boolean;
      deferDropOnOffline?: boolean;
      deferDropOnError?: boolean;
      timeoutMs?: number;
      transport?: RelayV2TransportMode | undefined;
      onOfflineClose?: () => void;
      onFailoverEligibility?: (eligible: boolean) => void;
      onTransportError?: (transient: boolean) => void;
    },
  ): Promise<void> {
    const isFallback = dialOptions?.isFallback === true;
    const dialTimeoutMs = Math.max(100, dialOptions?.timeoutMs ?? this.handshakeTimeoutMs);
    if (this.closed) throw new RpcError("remote/offline", "Relay v2 tunnel is closed");

    const wsOptions = createRelayV2WsOptions(connectUrl, {
      pin: this.options.pin,
      maxPayload: RELAY_V2_MAX_FRAME_BYTES,
      transport: dialOptions?.transport,
    });
    const ws = this.options.wsFactory
      ? this.options.wsFactory(connectUrl, wsOptions)
      : new WebSocket(connectUrl, wsOptions);
    this.pendingWs = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stage: "pairing" | "resuming" | "handshaking" = "pairing";
      let clientHello: ReturnType<typeof createClientHello> | undefined;
      let pendingResume:
        | {
            tunnelSessionId: string;
            resumeKey: Buffer;
            clientLastRecvSeq: bigint;
            clientNonce: Buffer;
          }
        | undefined;

      const timer = setTimeout(() => {
        dialOptions?.onTransportError?.(false);
        fail(new RpcError("remote/offline", "Relay v2 handshake timed out"));
      }, dialTimeoutMs);
      timer.unref();

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (this.pendingWs === ws) {
          this.pendingWs = undefined;
        }
        ws.off("message", onMessage);
        ws.off("close", onClose);
        ws.off("unexpected-response", onUnexpectedResponse);
      };

      const fail = (err: Error, dropResumable = false) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        const shouldDropStreams =
          (!isFallback &&
            (dropResumable || (!dialOptions?.deferDropOnError && !this.hasResumableSession()))) ||
          (isFallback && this.authRejected);
        if (shouldDropStreams) {
          this.clearResumeState();
          this.failActiveStreams(err.message);
        }
        ws.terminate();
        reject(err);
      };

      const startFreshHandshake = () => {
        stage = "handshaking";
        pendingResume = undefined;
        clientHello = createClientHello({
          hostId: this.options.hostId,
          psk: this.options.token,
        });
        ws.send(clientHello.frame, { binary: true }, (err) => {
          if (err) fail(new RpcError("remote/offline", err.message));
        });
      };

      const applyClassifiedFailure = (classified: ReturnType<typeof classifyRelayCloseFrame>) => {
        if (classified.authRejected) this.authRejected = true;
        if (classified.offline) dialOptions?.onOfflineClose?.();
        if (classified.transportError) dialOptions?.onTransportError?.(false);
        dialOptions?.onFailoverEligibility?.(classified.failoverEligible);
        fail(classified.error, classified.dropResumable);
      };

      const onUnexpectedResponse = (_request: unknown, response: IncomingMessage) => {
        const statusCode = response.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let total = 0;
        const finishResponse = () => {
          applyClassifiedFailure(
            classifyUnexpectedRelayHttpResponse(statusCode, Buffer.concat(chunks).toString("utf8")),
          );
        };
        response.on("data", (chunk: Buffer) => {
          if (total >= 256) return;
          const slice = chunk.subarray(0, 256 - total);
          total += slice.length;
          chunks.push(slice);
        });
        response.once("end", finishResponse);
        response.once("error", finishResponse);
      };

      const onClose = (code: number, rawReason: Buffer) => {
        applyClassifiedFailure(
          classifyRelayCloseFrame(code, rawReason, dialOptions?.deferDropOnOffline === true),
        );
      };

      const onError = (err: Error) => {
        dialOptions?.onTransportError?.(isTransientRelayDialError(err));
        fail(new RpcError("remote/offline", err.message || "Relay v2 connection failed"));
      };

      const onMessage = (data: RawData, isBinary: boolean) => {
        if (settled || this.closed) return;
        if (stage === "pairing") {
          if (isBinary) {
            fail(new RpcError("remote/offline", "Unexpected binary frame before Relay v2 pairing"));
            return;
          }
          try {
            const msg = JSON.parse(rawDataToBuffer(data).toString("utf8")) as { type?: unknown };
            if (msg?.type !== "paired") return;
          } catch {
            fail(new RpcError("remote/offline", "Malformed Relay v2 pairing message"));
            return;
          }

          if (!isFallback && this.hasResumableSession() && this.disconnectedAt > 0) {
            stage = "resuming";
            const tunnelSessionId = this.tunnelSessionId!;
            const resumeKey = this.resumeKey!;
            const clientLastRecvSeq = this.currentLastRecvSeq();
            const resumeHello = createResumeHello({
              resumeKey,
              tunnelSessionId,
              lastRecvSeq: clientLastRecvSeq,
            });
            pendingResume = {
              tunnelSessionId,
              resumeKey,
              clientLastRecvSeq,
              clientNonce: resumeHello.clientNonce,
            };
            ws.send(resumeHello.frame, { binary: true }, (err) => {
              if (err) fail(new RpcError("remote/offline", err.message));
            });
            return;
          }

          if (!isFallback && (this.disconnectedAt > 0 || this.tunnelSessionId !== undefined)) {
            this.clearResumeState();
            this.failActiveStreams("Relay v2 session resume timed out");
          }
          startFreshHandshake();
          return;
        }

        if (!isBinary) {
          try {
            const msg = JSON.parse(rawDataToBuffer(data).toString("utf8")) as { type?: unknown };
            if (msg?.type === "drain") {
              fail(new RpcError("remote/offline", "Relay v2 is draining"));
              return;
            }
          } catch {
            // Fall through to protocol error.
          }
          fail(new RpcError("remote/offline", "Unexpected text frame during Relay v2 handshake"));
          return;
        }

        const buf = rawDataToBuffer(data);

        if (stage === "resuming") {
          if (!pendingResume) {
            fail(new RpcError("remote/offline", "Missing pending Relay v2 resume state"), true);
            return;
          }
          if (buf.length > 0 && buf[0] === PACKET_RESUME_OK) {
            let hostLastRecvSeq: bigint;
            try {
              hostLastRecvSeq = parseAndVerifyResumeOk({
                frame: buf,
                resumeKey: pendingResume.resumeKey,
                tunnelSessionId: pendingResume.tunnelSessionId,
                clientLastRecvSeq: pendingResume.clientLastRecvSeq,
                clientNonce: pendingResume.clientNonce,
              }).hostLastRecvSeq;
            } catch (err) {
              if (err instanceof RelayV2CryptoError && err.code === "auth") {
                this.authRejected = true;
                fail(
                  new RpcError("remote/auth-error", "Remote peer rejected Relay v2 session resume"),
                  true,
                );
                return;
              }
              fail(
                new RpcError(
                  "remote/offline",
                  err instanceof Error ? err.message : "Relay v2 ResumeOk verification failed",
                ),
                true,
              );
              return;
            }

            if (
              this.closed ||
              !this.cipher ||
              this.tunnelSessionId !== pendingResume.tunnelSessionId
            ) {
              fail(new RpcError("remote/offline", "Relay v2 session expired during resume"), true);
              return;
            }

            const replay = this.outboundRing.getReplayFrames(hostLastRecvSeq);
            if (!replay.ok) {
              fail(
                new RpcError("remote/offline", "Relay v2 outbound replay buffer overflowed"),
                true,
              );
              return;
            }

            settled = true;
            cleanupListeners();
            this.clearGraceTimer();
            this.disconnectedAt = 0;
            this.authRejected = false;
            this.backoffMs = INITIAL_RECONNECT_DELAY_MS;
            this.lastSentAckSeq = pendingResume.clientLastRecvSeq;
            this.unackedRecvFrames = 0;
            this.unackedRecvBytes = 0;
            this.ws = ws;
            this.transportReady = true;

            for (const packet of replay.frames) {
              ws.send(packet, { binary: true }, (err) => {
                if (err && this.ws === ws) ws.terminate();
              });
            }

            // Attach synchronously so server-replayed encrypted frames arriving in the same TCP
            // chunk right after ResumeOk are never dropped before Promise microtasks flush.
            this.attachActiveSession(ws, this.cipher);
            this.notifyConnectionState();
            resolve();
            return;
          }

          if (buf.length > 0 && buf[0] === PACKET_RESUME_REJECT) {
            let reason = "unknown";
            try {
              reason = parseResumeReject(buf).reason;
            } catch {
              // Treat malformed reject as unknown and fall back cleanly.
            }
            this.clearResumeState();
            this.failActiveStreams(`Relay v2 session resume rejected (${reason})`);
            startFreshHandshake();
            return;
          }

          fail(
            new RpcError(
              "remote/offline",
              `Unexpected packet 0x${(buf[0] ?? 0).toString(16)} during Relay v2 resume`,
            ),
            true,
          );
          return;
        }

        if (!clientHello) {
          fail(new RpcError("remote/offline", "Missing Relay v2 ClientHello state"), true);
          return;
        }

        try {
          const result = completeClientHandshake({
            serverHelloFrame: buf,
            hostId: this.options.hostId,
            psk: this.options.token,
            ecdh: clientHello.ecdh,
            clientPub: clientHello.clientPub,
            clientNonce: clientHello.clientNonce,
          });
          settled = true;
          cleanupListeners();
          this.clearResumeState();
          this.failActiveStreams("Relay v2 session replaced");
          this.authRejected = false;
          this.backoffMs = INITIAL_RECONNECT_DELAY_MS;
          this.ws = ws;
          this.cipher = result.cipher;
          this.resumeKey = result.resumeKey;
          this.tunnelSessionId = result.meta.tunnelSessionId;
          this.transportReady = true;
          this.attachActiveSession(ws, result.cipher);
          this.notifyConnectionState();
          resolve();
        } catch (err) {
          if (err instanceof RelayV2CryptoError && err.code === "auth") {
            this.authRejected = true;
            fail(new RpcError("remote/auth-error", "Remote peer rejected the access token"), true);
            return;
          }
          fail(
            new RpcError(
              "remote/offline",
              err instanceof Error ? err.message : "Relay v2 handshake failed",
            ),
            true,
          );
        }
      };

      ws.on("message", onMessage);
      ws.once("close", onClose);
      ws.once("unexpected-response", onUnexpectedResponse);
      ws.on("error", onError);
    });

    if (this.closed) {
      if (this.ws === ws) {
        this.ws = undefined;
      }
      ws.terminate();
      throw new RpcError("remote/offline", "Relay v2 tunnel is closed");
    }
  }

  private attachActiveSession(ws: WebSocket, cipher: RelayV2Cipher): void {
    let draining = false;
    let drainDelayMs = INITIAL_RECONNECT_DELAY_MS;

    this.keepalive.schedule(ws);

    const onDisconnect = (code?: number): void => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.transportReady = false;
      this.clearAckTimer();
      this.clearKeepaliveTimers();

      if (code === CLOSE_UNAUTHORIZED) {
        this.authRejected = true;
      }

      const preserve =
        !this.closed &&
        !this.authRejected &&
        code !== CLOSE_UNAUTHORIZED &&
        code !== CLOSE_OFFLINE &&
        this.hasResumableSession();

      if (preserve) {
        this.armGraceTimer();
      } else {
        this.clearResumeState();
        this.failActiveStreams(
          draining
            ? "Relay v2 is draining"
            : code === CLOSE_OFFLINE
              ? "Remote peer is offline on Relay v2"
              : "Relay v2 session disconnected",
        );
      }

      if (!this.closed && !this.authRejected) {
        this.scheduleReconnect(
          draining ? drainDelayMs : preserve ? RESUME_FIRST_RECONNECT_DELAY_MS : undefined,
        );
      }
      this.notifyConnectionState();
    };

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (this.closed || this.ws !== ws) return;
      if (!isBinary) {
        try {
          const msg = JSON.parse(rawDataToBuffer(data).toString("utf8")) as {
            type?: unknown;
            retryAfterMs?: unknown;
          };
          if (msg?.type === "drain") {
            draining = true;
            drainDelayMs =
              typeof msg.retryAfterMs === "number" && Number.isFinite(msg.retryAfterMs)
                ? msg.retryAfterMs
                : INITIAL_RECONNECT_DELAY_MS;
            this.backoffMs = INITIAL_RECONNECT_DELAY_MS;
            ws.close(1000, "draining");
            return;
          }
        } catch {
          // Ignore invalid JSON and tear down.
        }
        this.clearResumeState();
        this.failActiveStreams("Relay v2 unexpected text frame");
        ws.close(4400, "unexpected text frame");
        return;
      }

      const rawBuf = rawDataToBuffer(data);
      let frame: MuxFrame;
      try {
        frame = cipher.decryptMuxFrame(rawBuf);
      } catch {
        this.clearResumeState();
        this.failActiveStreams("Relay v2 decrypt error");
        ws.close(4400, "decrypt error");
        return;
      }
      this.handleInboundMuxFrame(ws, frame);
      this.keepalive.noteInboundTraffic(ws, frame, rawBuf.length);
      if (
        this.tunnelSessionId &&
        frame.type !== MUX_ACK &&
        frame.type !== MUX_PING &&
        frame.type !== MUX_PONG
      ) {
        this.scheduleAck(rawBuf.length);
      }
    });

    ws.once("close", (code) => onDisconnect(code));
    ws.on("error", () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    });
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    if (this.closed || this.authRejected || this.reconnectTimer !== undefined) return;
    const resuming = this.hasResumableSession();
    const maxDelay = resuming ? RESUME_MAX_RECONNECT_DELAY_MS : MAX_RECONNECT_DELAY_MS;
    const delayMs =
      explicitDelayMs !== undefined
        ? Math.max(20, Math.min(explicitDelayMs, maxDelay))
        : Math.round(Math.min(this.backoffMs, maxDelay) * (0.5 + Math.random() * 0.5));
    if (explicitDelayMs === undefined) {
      this.backoffMs = Math.min(this.backoffMs * 2, maxDelay);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed || this.authRejected || this.connected) return;
      void this.connectSession().catch(() => {
        if (!this.closed && !this.authRejected) {
          this.scheduleReconnect();
        }
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private sendMux(frame: MuxFrame): boolean {
    if (this.closed || !this.cipher) {
      return false;
    }
    const targetWs = this.ws;
    const isWsOpen =
      this.transportReady && targetWs !== undefined && targetWs.readyState === WebSocket.OPEN;
    if (!isWsOpen && !this.hasResumableSession()) {
      return false;
    }
    let seq: bigint;
    let encrypted: Buffer;
    try {
      const res = this.cipher.encryptMuxFrameWithSeq(frame);
      seq = res.seq;
      encrypted = res.packet;
    } catch {
      targetWs?.terminate();
      return false;
    }
    if (this.tunnelSessionId) {
      this.outboundRing.push(seq, encrypted);
    }
    if (!isWsOpen || !targetWs) {
      return true;
    }
    targetWs.send(encrypted, { binary: true }, (err) => {
      if (err && this.ws === targetWs) targetWs.terminate();
    });
    return true;
  }

  private sendWsPayload(streamId: number, payload: Buffer, isBinary: boolean): void {
    for (const frame of encodeWsMuxFrames(streamId, payload, isBinary)) {
      if (!this.sendMux(frame)) break;
    }
  }

  private handleInboundMuxFrame(ws: WebSocket, frame: MuxFrame): void {
    switch (frame.type) {
      case MUX_HTTP_RES_HEAD: {
        const entry = this.httpStreams.get(frame.streamId);
        if (!entry || entry.finished || entry.headersSent) return;
        entry.headersSent = true;
        entry.res.writeHead(frame.head.status, sanitizeLocalHeaders(frame.head.headers, false));
        entry.res.flushHeaders();
        return;
      }
      case MUX_HTTP_RES_BODY: {
        const entry = this.httpStreams.get(frame.streamId);
        if (!entry || entry.finished || !entry.headersSent) return;
        if (!entry.res.destroyed && !entry.res.writableEnded) {
          entry.res.write(frame.chunk);
        }
        return;
      }
      case MUX_HTTP_RES_END: {
        const entry = this.httpStreams.get(frame.streamId);
        if (!entry || entry.finished) return;
        entry.finished = true;
        this.httpStreams.delete(frame.streamId);
        if (!entry.res.destroyed && !entry.res.writableEnded) {
          entry.res.end();
        }
        return;
      }
      case MUX_STREAM_RST: {
        const httpEntry = this.httpStreams.get(frame.streamId);
        if (httpEntry) {
          httpEntry.finished = true;
          this.httpStreams.delete(frame.streamId);
          if (!httpEntry.headersSent && !httpEntry.res.destroyed) {
            httpEntry.res
              .writeHead(502, { "content-type": "text/plain" })
              .end(frame.message || "stream reset");
          } else if (!httpEntry.res.destroyed) {
            httpEntry.res.destroy();
          }
          return;
        }
        const wsEntry = this.wsStreams.get(frame.streamId);
        if (wsEntry) {
          wsEntry.closed = true;
          this.wsStreams.delete(frame.streamId);
          wsEntry.ws.terminate();
        }
        return;
      }
      case MUX_WS_OPEN_OK: {
        const entry = this.wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        entry.opened = true;
        for (const item of entry.pending) {
          if (item.kind === "text") {
            this.sendWsPayload(frame.streamId, Buffer.from(item.text, "utf8"), false);
          } else {
            this.sendWsPayload(frame.streamId, item.data, true);
          }
        }
        entry.pending = [];
        return;
      }
      case MUX_WS_TEXT:
      case MUX_WS_TEXT_PART:
      case MUX_WS_BINARY:
      case MUX_WS_BINARY_PART:
      case MUX_WS_TEXT_GZIP:
      case MUX_WS_TEXT_GZIP_PART: {
        const entry = this.wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        const assembled = entry.rxAssembler.push(frame);
        if (assembled.status === "incomplete") return;
        if (assembled.status === "error") {
          if (entry.ws.readyState === WebSocket.OPEN) {
            entry.ws.close(assembled.closeCode, assembled.reason.slice(0, 123));
          } else {
            entry.closed = true;
            this.wsStreams.delete(frame.streamId);
            entry.ws.terminate();
            this.sendMux({
              type: MUX_WS_CLOSE,
              streamId: frame.streamId,
              code: isSendableWsCloseCode(assembled.closeCode) ? assembled.closeCode : 1002,
              reason: assembled.reason.slice(0, 123),
            });
          }
          return;
        }
        if (entry.ws.readyState !== WebSocket.OPEN) return;
        if (assembled.kind === "text") {
          entry.ws.send(assembled.text, { binary: false });
        } else {
          entry.ws.send(assembled.data, { binary: true });
        }
        return;
      }
      case MUX_WS_CLOSE: {
        const entry = this.wsStreams.get(frame.streamId);
        if (!entry || entry.closed) return;
        entry.closed = true;
        this.wsStreams.delete(frame.streamId);
        if (entry.ws.readyState === WebSocket.OPEN) {
          if (isSendableWsCloseCode(frame.code)) {
            entry.ws.close(frame.code, frame.reason.slice(0, 123));
          } else {
            entry.ws.close();
          }
        } else {
          entry.ws.terminate();
        }
        return;
      }
      case MUX_PING: {
        const pingAck = decodePingAckPayload(frame.payload);
        if (pingAck) {
          this.outboundRing.ack(pingAck.lastRecvSeq);
          const recvSeq = this.currentLastRecvSeq();
          this.lastSentAckSeq = recvSeq;
          this.unackedRecvFrames = 0;
          this.unackedRecvBytes = 0;
          this.clearAckTimer();
          this.sendMux({
            type: MUX_PONG,
            streamId: frame.streamId,
            payload: encodePongAckPayload(recvSeq, pingAck.token),
          });
          return;
        }
        this.sendMux({ type: MUX_PONG, streamId: frame.streamId, payload: frame.payload });
        return;
      }
      case MUX_PONG: {
        let tokenHex: string | undefined;
        const pongAck = decodePongAckPayload(frame.payload);
        if (pongAck) {
          this.outboundRing.ack(pongAck.lastRecvSeq);
          tokenHex = pongAck.token.toString("hex");
        } else {
          // Older hosts echo PGAK payloads verbatim in MUX_PONG.
          const echoedPing = decodePingAckPayload(frame.payload);
          if (echoedPing) {
            tokenHex = echoedPing.token.toString("hex");
          }
        }
        this.keepalive.handlePong(ws, tokenHex);
        return;
      }
      case MUX_ACK:
        this.outboundRing.ack(frame.lastRecvSeq);
        return;
      case MUX_HTTP_REQ_HEAD:
      case MUX_HTTP_REQ_BODY:
      case MUX_HTTP_REQ_END:
      case MUX_WS_OPEN:
        return;
    }
  }

  private async handleLocalHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.connected) {
      const waitAbort = new AbortController();
      const waitTimer = setTimeout(() => {
        waitAbort.abort(new RpcError("remote/offline", "Relay v2 tunnel reconnect timed out"));
      }, this.localHttpConnectTimeoutMs);
      waitTimer.unref();
      const onResClose = () => {
        if (!res.writableEnded) {
          waitAbort.abort(new RpcError("remote/offline", "Local client disconnected"));
        }
      };
      res.once("close", onResClose);
      try {
        await this.connectSession(waitAbort.signal);
      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        const status = err instanceof RpcError && err.code === "remote/auth-error" ? 401 : 502;
        res
          .writeHead(status, { "content-type": "text/plain" })
          .end(err instanceof Error ? err.message : "Relay v2 tunnel unavailable");
        req.resume();
        return;
      } finally {
        clearTimeout(waitTimer);
        res.off("close", onResClose);
      }
    }

    const streamId = this.allocateStreamId();
    const method = (req.method ?? "GET").toUpperCase();
    const path = req.url && req.url.startsWith("/") ? req.url : "/";
    const hasBody = method !== "GET" && method !== "HEAD";
    const entry: PendingHttpStream = { res, headersSent: false, finished: false };
    this.httpStreams.set(streamId, entry);

    res.once("close", () => {
      if (!entry.finished && !res.writableEnded) {
        entry.finished = true;
        this.httpStreams.delete(streamId);
        this.sendMux({ type: MUX_STREAM_RST, streamId, message: "local client disconnected" });
      }
    });

    const sentHead = this.sendMux({
      type: MUX_HTTP_REQ_HEAD,
      streamId,
      head: {
        method,
        path,
        headers: sanitizeLocalHeaders(req.headers, true),
        hasBody,
      },
    });
    if (!sentHead) {
      entry.finished = true;
      this.httpStreams.delete(streamId);
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(502, { "content-type": "text/plain" }).end("Relay v2 session unavailable");
      }
      req.resume();
      return;
    }

    if (!hasBody) {
      req.resume();
      return;
    }

    req.on("data", (rawChunk: Buffer | string) => {
      if (entry.finished) return;
      const buf = typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk;
      for (const piece of splitMuxChunks(buf, MUX_MAX_CHUNK_BYTES)) {
        if (!this.sendMux({ type: MUX_HTTP_REQ_BODY, streamId, chunk: piece })) {
          break;
        }
      }
    });

    req.once("end", () => {
      if (entry.finished) return;
      this.sendMux({ type: MUX_HTTP_REQ_END, streamId });
    });

    req.on("error", () => {
      if (entry.finished) return;
      entry.finished = true;
      this.httpStreams.delete(streamId);
      this.sendMux({ type: MUX_STREAM_RST, streamId, message: "local request error" });
    });
  }

  private async handleLocalUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (!this.localWss || this.closed) {
      socket.destroy();
      return;
    }
    try {
      await this.connectSession();
    } catch {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    this.localWss.handleUpgrade(req, socket, head, (localWs) => {
      const streamId = this.allocateStreamId();
      const entry: PendingWsStream = {
        ws: localWs,
        opened: false,
        closed: false,
        pending: [],
        rxAssembler: new WsFragmentAssembler(MUX_WS_MAX_MESSAGE_BYTES),
      };
      this.wsStreams.set(streamId, entry);

      const rawProtocols = req.headers["sec-websocket-protocol"];
      const protocols =
        typeof rawProtocols === "string"
          ? rawProtocols
              .split(",")
              .map((v) => v.trim())
              .filter((v) => v.length > 0)
          : [];

      const opened = this.sendMux({
        type: MUX_WS_OPEN,
        streamId,
        open: {
          path: req.url && req.url.startsWith("/") ? req.url : "/",
          protocols,
          acceptEncoding: "gzip",
        },
      });
      if (!opened) {
        entry.closed = true;
        this.wsStreams.delete(streamId);
        localWs.close(1011, "Relay v2 session unavailable");
        return;
      }

      localWs.on("message", (data: RawData, isBinary: boolean) => {
        if (entry.closed) return;
        const buf = rawDataToBuffer(data);
        if (buf.length > MUX_WS_MAX_MESSAGE_BYTES) {
          localWs.close(1009, "message too large");
          return;
        }
        if (!entry.opened) {
          if (entry.pending.length < MAX_PENDING_WS_FRAMES) {
            entry.pending.push(
              isBinary
                ? { kind: "binary", data: buf }
                : { kind: "text", text: buf.toString("utf8") },
            );
          }
          return;
        }
        this.sendWsPayload(streamId, buf, isBinary);
      });

      localWs.once("close", (code, reason) => {
        if (entry.closed) return;
        entry.closed = true;
        this.wsStreams.delete(streamId);
        this.sendMux({
          type: MUX_WS_CLOSE,
          streamId,
          code: isSendableWsCloseCode(code) ? code : 1000,
          reason: reason.toString("utf8").slice(0, 123),
        });
      });

      localWs.on("error", () => {
        if (entry.closed) return;
        entry.closed = true;
        this.wsStreams.delete(streamId);
        this.sendMux({ type: MUX_WS_CLOSE, streamId, code: 1011, reason: "local websocket error" });
      });
    });
  }

  private failActiveStreams(message: string): void {
    for (const [streamId, entry] of [...this.httpStreams]) {
      entry.finished = true;
      this.httpStreams.delete(streamId);
      if (!entry.headersSent && !entry.res.destroyed && !entry.res.writableEnded) {
        entry.res.writeHead(502, { "content-type": "text/plain" }).end(message);
      } else if (!entry.res.destroyed) {
        entry.res.destroy();
      }
    }
    for (const [streamId, entry] of [...this.wsStreams]) {
      entry.closed = true;
      this.wsStreams.delete(streamId);
      entry.ws.terminate();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.clearResumeState();
    this.failActiveStreams("Relay v2 tunnel closed");
    if (this.pendingWs) {
      this.pendingWs.terminate();
      this.pendingWs = undefined;
    }
    if (this.ws) {
      this.ws.terminate();
      this.ws = undefined;
    }
    this.localWss?.close();
    this.localWss = undefined;
    this.localServer?.close();
    this.localServer = undefined;
    this.boundPort = undefined;
  }
}
