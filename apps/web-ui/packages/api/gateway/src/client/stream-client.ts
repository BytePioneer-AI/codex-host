import {
  parseStateVector,
  type StateVector,
  type StateVectorKey,
} from "@codexhost/shared-contracts/constants";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import {
  INITIAL_EWMA_RTT_MS,
  StreamHeartbeat,
  type StreamHeartbeatOptions,
  type StreamProbeOptions,
} from "./stream-heartbeat.ts";
/** Browser owner for the Gateway multiplexed Remote stream socket. */

import {
  parseRemoteStreamServerMessage,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_STREAM_MUX_PATH,
  type RemoteStreamClientMessage,
  type RemoteStreamServerMessage,
} from "../stream-protocol.ts";
import { Deque } from "@deepseek-ai/dsh-deque";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";

/** Physical Remote stream socket failure that may be retried by a domain transport. */
export class RemoteStreamCarrierError extends Error {
  /**
   * @param message - physical carrier failure description.
   * @param options - optional causal error.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RemoteStreamCarrierError";
  }
}

export interface RemoteStreamMuxClientOptions extends StreamHeartbeatOptions {
  /** Hard cap for a single WebSocket connect handshake in ms. Default: 4000ms. */
  readonly connectTimeoutMs?: number;
}

function parseCodexHomeScope(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "shared" || /^[0-9a-f]{32}$/u.test(trimmed) ? trimmed : undefined;
}

const SHELL_CACHE_NAME = "codexhost-shell-v1";
const CODEX_HOME_SCOPE_LISTENERS_KEY = Symbol.for("codexhost.codex-home-scope.listeners.v1");
let codexScopeReloadScheduled = false;

function notifyCodexHomeScopeChanged(scope: string): void {
  const listeners = (globalThis as Record<PropertyKey, unknown>)[CODEX_HOME_SCOPE_LISTENERS_KEY] as
    Set<(scope: string) => void> | undefined;
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener(scope);
    } catch {
      /* Isolate scope listener errors from the stream carrier. */
    }
  }
}

function scheduleCodexScopeReload(): void {
  if (codexScopeReloadScheduled) return;
  if (typeof window === "undefined" || typeof window.location?.reload !== "function") return;
  codexScopeReloadScheduled = true;
  const reload = (): void => {
    try {
      window.location.reload();
    } catch {
      /* Ignore reload errors in restricted test environments. */
    }
  };
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "codexhost/clear-shell-cache" });
  } catch {
    /* Ignore detached worker controllers. */
  }
  if (typeof caches !== "undefined" && typeof caches.delete === "function") {
    void caches
      .delete(SHELL_CACHE_NAME)
      .catch(() => undefined)
      .finally(reload);
    return;
  }
  reload();
}

const DEFAULT_CONNECT_TIMEOUT_MS = 4_000;
const PROMOTED_HANDOFF_GRACE_MS = 250;
/**
 * Floor for foreground primary heartbeat probing when `/api/remote.mux` is
 * multiplexed inside the Relay v2 outer E2EE tunnel, giving the outer tunnel's
 * `probeLiveness()` + `ResumeHello` room to finish without prematurely tearing
 * down a healthy primary mux stream.
 */
const RELAY_V2_MIN_RESTORE_TIMEOUT_MS = 4_000;

function isRelayV2Runtime(): boolean {
  return Boolean((globalThis as Record<string, unknown>).__CODEXHOST_RELAY_V2__);
}

const SYNC_BRIDGE_KEY = Symbol.for("codexhost.connection.sync-bridge.v1");

type PrimaryLivenessState = "idle" | "probing" | "reconnecting" | "confirmed";

interface ConnectionSyncBridge {
  pendingReady?: { readonly stateVector: StateVector | undefined };
  latestGeneration?: {
    readonly id: number;
    readonly stateVector: StateVector | undefined;
    readonly changedSubsystems: ReadonlySet<StateVectorKey> | undefined;
  };
  livenessState: PrimaryLivenessState;
  readonly livenessListeners: Set<() => void>;
}

function getConnectionSyncBridge(): ConnectionSyncBridge {
  const host = globalThis as Record<PropertyKey, unknown>;
  let bridge = host[SYNC_BRIDGE_KEY] as ConnectionSyncBridge | undefined;
  if (bridge === undefined) {
    bridge = {
      livenessState: "idle",
      livenessListeners: new Set(),
    };
    host[SYNC_BRIDGE_KEY] = bridge;
  }
  return bridge;
}

function setPrimaryLiveness(next: PrimaryLivenessState): void {
  const bridge = getConnectionSyncBridge();
  if (bridge.livenessState === next) return;
  bridge.livenessState = next;
  for (const listener of [...bridge.livenessListeners]) {
    try {
      listener();
    } catch {
      // Isolate bridge listener errors from the carrier.
    }
  }
}

interface SocketWaiter {
  readonly revision: number;
  readonly endpoint: string;
  resolve(socket: WebSocket): void;
  reject(error: unknown): void;
}

interface UplinkPump {
  /** Settles once the pump has stopped sending. */
  readonly done: Promise<void>;
  /** Interrupt the pump, including a read blocked on the caller's iterator, and release the iterator. */
  stop(): void;
}

/** One open logical stream: its downlink frames and, once the `open` frame is out, its uplink pump. */
interface LogicalStream {
  readonly endpoint: string;
  readonly inbox: StreamInbox;
  readyIntercepted: boolean;
  pump: UplinkPump | undefined;
}

interface StandbyRaceAttempt {
  readonly socket: WebSocket;
  readonly promise: Promise<WebSocket>;
  readonly cancel: (reason?: string) => void;
  adoptAsPrimary(): void;
}

const UPLINK_DONE: IteratorReturnResult<undefined> = { value: undefined, done: true };

function closeSocketQuietly(socket: WebSocket | undefined, code?: number, reason?: string): void {
  if (socket === undefined) return;
  try {
    if (code === undefined) socket.close();
    else socket.close(code, reason);
  } catch {
    try {
      socket.close();
    } catch {
      // Socket already closed.
    }
  }
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/**
 * Keep one physical WebSocket and share it among independently cancellable
 * Remote streams. A carrier that supplies an in-process stream opener never
 * starts one.
 */
export class RemoteStreamMuxClient {
  private socket: WebSocket | undefined;
  private cancelCandidate: ((error: Error) => void) | undefined;
  private standby: StandbyRaceAttempt | undefined;
  private promotedSocket: WebSocket | undefined;
  private promotedDisconnectConsumed = false;
  private promotedClearTimer: ReturnType<typeof setTimeout> | undefined;
  private keepAlive: Promise<void> | undefined;
  private revision = 0;
  private readonly streams = new Map<string, LogicalStream>();
  private readonly waiters = new Set<SocketWaiter>();
  private running = false;
  private disposed = false;
  private heartbeat: StreamHeartbeat | undefined;
  private ewmaRttMs: number;
  private readonly connectTimeoutMs: number;
  private hiddenAt: number | undefined;
  private lastHiddenMs = 0;
  private readonly visibilityChanged = (): void => {
    if (document.visibilityState === "hidden") {
      this.hiddenAt = Date.now();
      return;
    }
    if (this.hiddenAt !== undefined) {
      this.lastHiddenMs = Math.max(0, Date.now() - this.hiddenAt);
      this.hiddenAt = undefined;
    }
  };

  constructor(private readonly options: RemoteStreamMuxClientOptions = {}) {
    this.ewmaRttMs =
      options.initialEwmaRttMs !== undefined &&
      Number.isFinite(options.initialEwmaRttMs) &&
      options.initialEwmaRttMs > 0
        ? options.initialEwmaRttMs
        : INITIAL_EWMA_RTT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    if (typeof document !== "undefined") {
      if (document.visibilityState === "hidden") this.hiddenAt = Date.now();
      document.addEventListener("visibilitychange", this.visibilityChanged);
    }
  }

  /** Latest exponentially weighted moving average ping/pong RTT in ms. */
  get rttMs(): number {
    return this.ewmaRttMs;
  }

  /** Ensure a physical attempt exists, following the current attempt once if needed. */
  start(): void {
    if (this.disposed) return;
    this.running = true;
    if (this.socket?.readyState === WebSocket.OPEN) return;
    const pending = this.keepAlive;
    if (pending === undefined) this.maintain();
    else
      void pending.then(() => {
        this.maintain();
      });
  }

  /** Cancel the current socket or retry wait and start a fresh attempt immediately. */
  reconnect(): void {
    if (!this.running || this.disposed) return;
    // Adopt an already-open standby socket promoted by a Happy-Eyeballs race without
    // tearing it down and paying a second WebSocket handshake.
    if (
      this.promotedSocket !== undefined &&
      this.promotedSocket === this.socket &&
      this.socket.readyState === WebSocket.OPEN &&
      !isBrowserOffline()
    ) {
      this.clearPromotedGuard();
      return;
    }
    const failure = new RemoteStreamCarrierError("api gateway: Remote stream reconnect requested");
    const pending = this.keepAlive;
    this.disconnect(failure);
    if (pending === undefined) this.maintain();
    else
      void pending.then(() => {
        this.maintain();
      });
  }

  /**
   * Check the open socket without replacing it; a missed reply or slow response
   * races a parallel standby socket and promotes whichever socket becomes healthy first.
   * @returns whether a socket is open to answer.
   */
  probe(options?: StreamProbeOptions): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN || this.heartbeat === undefined) return false;
    const hiddenMs =
      options?.hiddenMs !== undefined ? options.hiddenMs : this.consumeLastHiddenMs();
    const relayV2 = isRelayV2Runtime();
    setPrimaryLiveness("probing");
    const probeOptions: StreamProbeOptions = {
      ...(hiddenMs > 0 ? { hiddenMs } : {}),
      ...(relayV2
        ? {
            disableStandby: true,
            minRestoreTimeoutMs: RELAY_V2_MIN_RESTORE_TIMEOUT_MS,
          }
        : {}),
      ...(options?.disableStandby !== undefined ? { disableStandby: options.disableStandby } : {}),
      ...(options?.minRestoreTimeoutMs !== undefined
        ? { minRestoreTimeoutMs: options.minRestoreTimeoutMs }
        : {}),
    };
    this.heartbeat.probe(Object.keys(probeOptions).length > 0 ? probeOptions : undefined);
    return true;
  }

  /** Withdraw a stale carrier immediately; Connection owns the next physical attempt. */
  disconnect(error = new RemoteStreamCarrierError("api gateway: connection unavailable")): void {
    // When a standby socket just won the race, Connection transitions connected -> connecting
    // and synchronously calls disconnect() then reconnect(). Preserve the fresh standby socket
    // across that single handoff unless the browser actually went offline.
    if (
      this.promotedSocket !== undefined &&
      this.promotedSocket === this.socket &&
      this.socket.readyState === WebSocket.OPEN &&
      !this.promotedDisconnectConsumed &&
      !isBrowserOffline()
    ) {
      this.promotedDisconnectConsumed = true;
      return;
    }
    this.clearPromotedGuard();
    this.revision++;
    setPrimaryLiveness("reconnecting");
    this.heartbeat?.stop();
    this.heartbeat = undefined;
    this.cancelCandidate?.(error);
    if (isBrowserOffline()) this.cancelStandby("offline");
    const socket = this.socket;
    this.socket = undefined;
    this.failAll(error);
    closeSocketQuietly(socket, 4000, "connection unavailable");
  }

  /**
   * Open one logical stream on the persistent physical connection.
   * If no physical attempt is active, opening waits for Connection to request
   * one or for the signal to abort.
   * @param endpoint - Typert Remote stream endpoint.
   * @param payload - endpoint request encoded on the wire.
   * @param signal - cancellation for this logical stream.
   * @param uplink - the Client's items: each is sent as an `item` frame, its end as `end`; its `return()`
   * runs when the stream finishes, and its failure cancels the stream and fails the downlink.
   * @returns Host items until completion, cancellation, or failure.
   */
  async *open(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    uplink?: AsyncIterable<unknown>,
  ): AsyncGenerator {
    signal.throwIfAborted();
    const streamId = randomUUID();
    const inbox = new StreamInbox();
    const stream: LogicalStream = { endpoint, inbox, readyIntercepted: false, pump: undefined };
    let carrier: WebSocket | undefined;
    let opened = false;
    let terminal = false;
    const abort = (): void => {
      inbox.fail(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const socket = await this.waitForSocket(signal, endpoint);
      signal.throwIfAborted();
      carrier = socket;
      this.streams.set(streamId, stream);
      const openPayload =
        endpoint === REMOTE_EVENT_STREAM_ENDPOINT
          ? (() => {
              const base =
                payload && typeof payload === "object" && !Array.isArray(payload)
                  ? (payload as Record<string, unknown>)
                  : {};
              const baseArgs =
                base.args && typeof base.args === "object" && !Array.isArray(base.args)
                  ? (base.args as Record<string, unknown>)
                  : {};
              return { ...base, args: { ...baseArgs, codexScopeV1: 1 } };
            })()
          : payload;
      this.send(socket, { type: "open", streamId, endpoint, payload: openPayload });
      opened = true;
      if (uplink !== undefined)
        stream.pump = this.pumpUplink(socket, streamId, uplink, signal, inbox);
      while (true) {
        const frame = await inbox.next();
        signal.throwIfAborted();
        if (frame.type === "item") {
          yield frame.value;
          continue;
        }
        terminal = true;
        if (frame.type === "error") {
          throw new RemoteError(
            frame.error.code as never,
            frame.error.message,
            frame.error.details as never,
          );
        }
        return;
      }
    } finally {
      signal.removeEventListener("abort", abort);
      this.streams.delete(streamId);
      stream.pump?.stop();
      if (opened && !terminal && carrier?.readyState === WebSocket.OPEN) {
        this.send(carrier, { type: "cancel", streamId });
      }
      // The old generation's pump has stopped before a supervisor reopens the next one.
      if (stream.pump !== undefined) await stream.pump.done;
    }
  }

  /**
   * Send the caller's uplink items on this generation's socket. `stop()`
   * interrupts a pump blocked on `uplink.next()` and releases the iterator: a
   * handle's queue closes at once, so `send()` throws from then on, and any
   * other iterator's `return()` is invoked without being awaited because a
   * generator blocked in `next()` only completes it once it yields.
   */
  private pumpUplink(
    socket: WebSocket,
    streamId: string,
    uplink: AsyncIterable<unknown>,
    signal: AbortSignal,
    inbox: StreamInbox,
  ): UplinkPump {
    let stopped: PromiseWithResolvers<IteratorReturnResult<undefined>> | undefined;
    const interruption: IteratorReturnResult<undefined> = { value: undefined, done: true };
    const uplinkIterator = uplink[Symbol.asyncIterator]();
    const state = { stopping: false, exhausted: false, released: false };
    const release = (): void => {
      if (state.released || state.exhausted) return;
      state.released = true;
      if (uplink instanceof ClientUplinkQueue) uplink.close();
      void Promise.resolve()
        .then(() => uplinkIterator.return?.())
        .catch(() => undefined);
    };
    const done = (async (): Promise<void> => {
      try {
        while (true) {
          const stoppingBeforeRead = state.stopping;
          if (stoppingBeforeRead) return;
          // A stop promise belongs to one read, not the whole uplink history.
          stopped = Promise.withResolvers<IteratorReturnResult<undefined>>();
          const next = await Promise.race([uplinkIterator.next(), stopped.promise]);
          stopped = undefined;
          if (state.stopping || next === interruption || signal.aborted || this.socket !== socket)
            return;
          if (next.done === true) {
            state.exhausted = true;
            break;
          }
          this.send(socket, { type: "item", streamId, value: next.value });
        }
        this.send(socket, { type: "end", streamId });
      } catch (error) {
        inbox.fail(error);
      } finally {
        stopped = undefined;
        release();
      }
    })();
    return {
      done,
      stop: () => {
        if (state.stopping) return;
        state.stopping = true;
        stopped?.resolve(interruption);
        release();
      },
    };
  }

  /**
   * Permanently stop the carrier, close the physical socket, and fail every
   * active logical stream.
   * @returns once the active connection attempt has stopped.
   */
  async close(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      this.running = false;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", this.visibilityChanged);
      }
      this.clearPromotedGuard();
      this.heartbeat?.stop();
      this.heartbeat = undefined;
      this.cancelStandby("disposed");
      const error = new Error("api gateway: Remote stream client disposed");
      this.failAll(error);
      for (const waiter of [...this.waiters]) waiter.reject(error);
      this.cancelCandidate?.(error);
      const socket = this.socket;
      this.socket = undefined;
      closeSocketQuietly(socket, 1000, "disposed");
      setPrimaryLiveness("idle");
    }
    await this.keepAlive;
  }

  private consumeLastHiddenMs(): number {
    const hiddenMs = this.lastHiddenMs;
    this.lastHiddenMs = 0;
    return hiddenMs;
  }

  private clearPromotedGuard(): void {
    this.promotedSocket = undefined;
    this.promotedDisconnectConsumed = false;
    if (this.promotedClearTimer !== undefined) {
      clearTimeout(this.promotedClearTimer);
      this.promotedClearTimer = undefined;
    }
  }

  private createHeartbeat(socket: WebSocket): StreamHeartbeat {
    return new StreamHeartbeat(
      (id) => this.send(socket, { type: "ping", streamId: id }),
      () => {
        this.lost(socket, new RemoteStreamCarrierError("api gateway: heartbeat timed out"));
        closeSocketQuietly(socket, 4000, "heartbeat timed out");
      },
      {
        ...this.options,
        initialEwmaRttMs: this.ewmaRttMs,
        onRttUpdated: (rtt) => {
          this.ewmaRttMs = rtt;
          this.options.onRttUpdated?.(rtt);
        },
        onStandbyNeeded: () => {
          if (isRelayV2Runtime()) return;
          this.options.onStandbyNeeded?.();
          this.startStandbyRace();
        },
        onProbeSucceeded: () => {
          this.cancelStandby("existing socket healthy");
          setPrimaryLiveness("confirmed");
          this.options.onProbeSucceeded?.();
        },
      },
    );
  }

  private cancelStandby(reason = "standby cancelled"): void {
    const standby = this.standby;
    if (standby === undefined) return;
    this.standby = undefined;
    standby.cancel(reason);
  }

  /**
   * Race a parallel standby WebSocket while the active socket's foreground ping is unanswered.
   * Whichever socket proves healthy first wins atomically and the loser is closed cleanly.
   */
  private startStandbyRace(): void {
    if (
      this.disposed ||
      !this.running ||
      this.standby !== undefined ||
      this.socket?.readyState !== WebSocket.OPEN ||
      isRelayV2Runtime()
    ) {
      return;
    }
    const socket = new WebSocket(remoteStreamUrl());
    const started = Date.now();
    const revision = this.revision;
    const visibility = () =>
      typeof document === "undefined" ? "unknown" : document.visibilityState;
    let role: "standby" | "primary" = "standby";
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;

    const clearConnectTimer = (): void => {
      if (connectTimer !== undefined) {
        clearTimeout(connectTimer);
        connectTimer = undefined;
      }
    };

    let resolveAttempt!: (ws: WebSocket) => void;
    let rejectAttempt!: (error: Error) => void;
    const promise = new Promise<WebSocket>((resolve, reject) => {
      resolveAttempt = resolve;
      rejectAttempt = reject;
    });
    // Standby rejections while the primary socket stays alive are expected and handled quietly.
    void promise.catch(() => undefined);

    const cleanupOpeningListeners = (): void => {
      socket.removeEventListener("open", opened);
      socket.removeEventListener("error", failed);
      socket.removeEventListener("message", received);
      socket.removeEventListener("close", closed);
    };

    const failAttempt = (error: Error, closeCode?: number, closeReason?: string): void => {
      if (settled) return;
      settled = true;
      clearConnectTimer();
      cleanupOpeningListeners();
      if (this.standby?.socket === socket) this.standby = undefined;
      if (role === "primary" && this.cancelCandidate === rejectCandidate) {
        this.cancelCandidate = undefined;
      }
      closeSocketQuietly(socket, closeCode, closeReason);
      rejectAttempt(error);
    };

    const rejectCandidate = (error: Error): void => {
      failAttempt(error);
    };

    const opened = (): void => {
      if (settled) return;
      settled = true;
      clearConnectTimer();
      if (this.standby?.socket === socket) this.standby = undefined;
      if (role === "primary" && this.cancelCandidate === rejectCandidate) {
        this.cancelCandidate = undefined;
      }
      if (this.disposed || !this.running) {
        cleanupOpeningListeners();
        closeSocketQuietly(socket, 1000, "disposed");
        rejectAttempt(new RemoteStreamCarrierError("api gateway: Remote stream client disposed"));
        return;
      }
      console.info("[connection] socket open", {
        revision,
        handshakeMs: Date.now() - started,
        visibility: visibility(),
        standby: role === "standby",
      });
      if (role === "standby") {
        this.promoteStandbySocket(socket);
      } else {
        this.socket = socket;
        this.heartbeat = this.createHeartbeat(socket);
        this.resolveWaiters(socket);
      }
      resolveAttempt(socket);
    };

    const failed = (): void => {
      console.info("[connection] socket error", {
        revision,
        phase: settled ? "connected" : "opening",
        elapsedMs: Date.now() - started,
        visibility: visibility(),
        standby: role === "standby",
      });
      if (!settled) {
        failAttempt(
          new RemoteStreamCarrierError("api gateway: Remote stream WebSocket failed to open"),
        );
        return;
      }
      const error = new RemoteStreamCarrierError("api gateway: Remote stream WebSocket failed");
      this.lost(socket, error);
      closeSocketQuietly(socket);
    };

    const closed = (event: CloseEvent): void => {
      const reason = classifyCloseReason(event.reason);
      console.info("[connection] socket close", {
        revision,
        code: event.code,
        reason,
        clean: event.wasClean,
        elapsedMs: Date.now() - started,
        visibility: visibility(),
        standby: role === "standby",
      });
      if (!settled) {
        failAttempt(
          new RemoteStreamCarrierError(
            "api gateway: Remote stream WebSocket closed before opening",
          ),
        );
        return;
      }
      this.lost(socket);
    };

    const received = (event: MessageEvent): void => {
      this.receive(socket, event.data);
    };

    connectTimer = setTimeout(() => {
      connectTimer = undefined;
      failAttempt(
        new RemoteStreamCarrierError(
          `api gateway: Remote stream WebSocket connect timed out after ${String(this.connectTimeoutMs)}ms`,
        ),
        4000,
        "connect timed out",
      );
    }, this.connectTimeoutMs);

    socket.addEventListener("open", opened, { once: true });
    socket.addEventListener("error", failed, { once: true });
    socket.addEventListener("message", received);
    socket.addEventListener("close", closed, { once: true });

    this.standby = {
      socket,
      promise,
      cancel: (reason) => {
        failAttempt(
          new RemoteStreamCarrierError(`api gateway: standby cancelled (${reason ?? "unused"})`),
          1000,
          "standby cancelled",
        );
      },
      adoptAsPrimary: () => {
        role = "primary";
        this.standby = undefined;
        if (!settled) this.cancelCandidate = rejectCandidate;
      },
    };
  }

  /** Atomically replace the stalled primary socket with the newly opened standby socket. */
  private promoteStandbySocket(standbySocket: WebSocket): void {
    const staleSocket = this.socket;
    this.heartbeat?.stop();
    this.heartbeat = undefined;
    this.socket = standbySocket;
    this.heartbeat = this.createHeartbeat(standbySocket);
    this.promotedSocket = standbySocket;
    this.promotedDisconnectConsumed = false;
    if (this.promotedClearTimer !== undefined) clearTimeout(this.promotedClearTimer);
    this.promotedClearTimer = setTimeout(() => {
      this.promotedClearTimer = undefined;
      if (this.promotedSocket === standbySocket) {
        this.promotedSocket = undefined;
        this.promotedDisconnectConsumed = false;
      }
    }, PROMOTED_HANDOFF_GRACE_MS);
    setPrimaryLiveness("reconnecting");
    const failure = new RemoteStreamCarrierError("api gateway: standby socket promoted");
    this.failAll(failure);
    closeSocketQuietly(staleSocket, 4000, "heartbeat timed out");
    this.resolveWaiters(standbySocket);
  }

  private connect(): Promise<WebSocket> {
    // If an in-flight standby socket is already connecting after the primary timed out,
    // adopt it directly instead of starting a redundant third WebSocket handshake.
    if (this.standby !== undefined) {
      const adopted = this.standby;
      adopted.adoptAsPrimary();
      return adopted.promise;
    }
    const socket = new WebSocket(remoteStreamUrl());
    const started = Date.now();
    const revision = this.revision;
    const visibility = () =>
      typeof document === "undefined" ? "unknown" : document.visibilityState;
    const connecting = new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      const clearConnectTimer = (): void => {
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
      };
      const rejectCandidate = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("message", received);
        socket.removeEventListener("close", closed);
        if (this.cancelCandidate === rejectCandidate) this.cancelCandidate = undefined;
        closeSocketQuietly(socket);
        reject(error);
      };
      const opened = (): void => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        if (this.cancelCandidate === rejectCandidate) this.cancelCandidate = undefined;
        this.socket = socket;
        console.info("[connection] socket open", {
          revision,
          handshakeMs: Date.now() - started,
          visibility: visibility(),
        });
        this.heartbeat = this.createHeartbeat(socket);
        this.resolveWaiters(socket);
        resolve(socket);
      };
      const failed = (): void => {
        console.info("[connection] socket error", {
          revision,
          phase: settled ? "connected" : "opening",
          elapsedMs: Date.now() - started,
          visibility: visibility(),
        });
        if (!settled) {
          rejectCandidate(
            new RemoteStreamCarrierError("api gateway: Remote stream WebSocket failed to open"),
          );
          return;
        }
        const error = new RemoteStreamCarrierError("api gateway: Remote stream WebSocket failed");
        this.lost(socket, error);
        closeSocketQuietly(socket);
      };
      const closed = (event: CloseEvent): void => {
        const reason = classifyCloseReason(event.reason);
        console.info("[connection] socket close", {
          revision,
          code: event.code,
          reason,
          clean: event.wasClean,
          elapsedMs: Date.now() - started,
          visibility: visibility(),
        });
        if (!settled) {
          rejectCandidate(
            new RemoteStreamCarrierError(
              "api gateway: Remote stream WebSocket closed before opening",
            ),
          );
          return;
        }
        this.lost(socket);
      };
      const received = (event: MessageEvent): void => {
        this.receive(socket, event.data);
      };
      connectTimer = setTimeout(() => {
        connectTimer = undefined;
        rejectCandidate(
          new RemoteStreamCarrierError(
            `api gateway: Remote stream WebSocket connect timed out after ${String(this.connectTimeoutMs)}ms`,
          ),
        );
      }, this.connectTimeoutMs);
      this.cancelCandidate = rejectCandidate;
      socket.addEventListener("open", opened, { once: true });
      socket.addEventListener("error", failed, { once: true });
      socket.addEventListener("message", received);
      socket.addEventListener("close", closed, { once: true });
    });
    return connecting;
  }

  private resolveWaiters(socket: WebSocket): void {
    const ordered = [...this.waiters].sort((left, right) => {
      const leftEvents = left.endpoint === REMOTE_EVENT_STREAM_ENDPOINT ? 0 : 1;
      const rightEvents = right.endpoint === REMOTE_EVENT_STREAM_ENDPOINT ? 0 : 1;
      return leftEvents - rightEvents;
    });
    for (const waiter of ordered) waiter.resolve(socket);
  }

  private waitForSocket(signal: AbortSignal, endpoint: string): Promise<WebSocket> {
    signal.throwIfAborted();
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
    if (this.disposed)
      return Promise.reject(new Error("api gateway: Remote stream client disposed"));
    if (!this.running)
      return Promise.reject(new Error("api gateway: Remote stream client not started"));
    return new Promise((resolve, reject) => {
      const aborted = (): void => {
        waiter.reject(signal.reason);
      };
      const cleanup = (): void => {
        this.waiters.delete(waiter);
        signal.removeEventListener("abort", aborted);
      };
      const waiter: SocketWaiter = {
        revision: this.revision,
        endpoint,
        resolve: (socket) => {
          cleanup();
          resolve(socket);
        },
        reject: (error) => {
          cleanup();
          // AbortSignal.reason belongs to the caller and may intentionally be a non-Error sentinel.
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors
          reject(error);
        },
      };
      this.waiters.add(waiter);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  private receive(socket: WebSocket, data: unknown): void {
    if (socket !== this.socket) return;
    try {
      if (typeof data !== "string")
        throw new Error("api gateway: Remote stream WebSocket requires text messages");
      const frame = parseRemoteStreamServerMessage(data);
      this.heartbeat?.received(frame.type === "pong" ? frame.streamId : undefined);
      if (frame.type === "pong") return;
      const stream = this.streams.get(frame.streamId);
      if (stream === undefined) return;
      const delivered = this.interceptEventReadyFrame(socket, stream, frame);
      if (delivered === null) return;
      stream.inbox.push(delivered);
      // A terminal frame ends the uplink now, not on the consumer's next read.
      if (frame.type !== "item") stream.pump?.stop();
    } catch (error) {
      const failure = new RemoteStreamCarrierError("api gateway: invalid Remote stream frame", {
        cause: error,
      });
      this.failAll(failure);
      this.lost(socket, failure);
      closeSocketQuietly(socket, 4002, "invalid Remote stream frame");
    }
  }

  /**
   * Capture optional `stateVector` and `codexHomeScope` metadata from the `$events` opening
   * `ready` frame, reload cleanly if the server's active Codex profile changed across restart,
   * and strip both fields before forwarding to `remote-events.ts`, which validates exact legacy
   * keys (`["type", "clientId", "host"]`).
   */
  private interceptEventReadyFrame(
    socket: WebSocket,
    stream: LogicalStream,
    frame: RemoteStreamServerMessage,
  ): RemoteStreamServerMessage | null {
    if (
      stream.readyIntercepted ||
      stream.endpoint !== REMOTE_EVENT_STREAM_ENDPOINT ||
      frame.type !== "item"
    ) {
      return frame;
    }
    stream.readyIntercepted = true;
    const raw = frame.value;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return frame;
    const record = raw as Record<string, unknown>;
    if (record.type !== "ready") return frame;
    const incomingScope = parseCodexHomeScope(record.codexHomeScope);
    const globalScopeHost = globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown };
    const loadedRaw = globalScopeHost.__CODEXHOST_CODEX_HOME_SCOPE__;
    if (loadedRaw === undefined) {
      // Static shells bind on first confirmation. Older servers omit the extension.
      if (Object.hasOwn(record, "codexHomeScope")) {
        globalScopeHost.__CODEXHOST_CODEX_HOME_SCOPE__ = incomingScope ?? "unknown";
        if (incomingScope) notifyCodexHomeScopeChanged(incomingScope);
      }
    } else if (parseCodexHomeScope(loadedRaw) !== incomingScope) {
      // Even an older server omitting the field cannot inherit a confirmed scope.
      // Suspend writes synchronously, before closing the socket or awaiting cache cleanup.
      globalScopeHost.__CODEXHOST_CODEX_HOME_SCOPE__ = "unknown";
      notifyCodexHomeScopeChanged("unknown");
      void this.close();
      closeSocketQuietly(socket, 1000, "codex home scope changed");
      scheduleCodexScopeReload();
      return null;
    }
    const stateVector = parseStateVector(record.stateVector);
    getConnectionSyncBridge().pendingReady = { stateVector };
    if (!Object.hasOwn(record, "stateVector") && !Object.hasOwn(record, "codexHomeScope")) {
      return frame;
    }
    const {
      stateVector: _omittedStateVector,
      codexHomeScope: _omittedScope,
      ...legacyReady
    } = record;
    return { type: "item", streamId: frame.streamId, value: legacyReady };
  }

  private lost(
    socket: WebSocket,
    error: RemoteStreamCarrierError = new RemoteStreamCarrierError(
      "api gateway: Remote stream WebSocket closed",
    ),
  ): void {
    if (this.socket !== socket) return;
    if (this.promotedSocket === socket) this.clearPromotedGuard();
    setPrimaryLiveness("reconnecting");
    this.heartbeat?.stop();
    this.heartbeat = undefined;
    this.socket = undefined;
    this.failAll(error);
  }

  private maintain(): void {
    if (!this.running || this.disposed) return;
    if (this.socket?.readyState === WebSocket.OPEN || this.keepAlive !== undefined) return;
    const revision = this.revision;
    const task = this.connect().then(
      () => undefined,
      (error: unknown) => {
        if (!this.running) return;
        for (const waiter of [...this.waiters]) {
          if (waiter.revision <= revision) waiter.reject(error);
        }
      },
    );
    this.keepAlive = task;
    void task.then(() => {
      this.keepAlive = undefined;
    });
  }

  private failAll(error: unknown): void {
    for (const stream of this.streams.values()) {
      stream.inbox.fail(error);
      stream.pump?.stop();
    }
  }

  private send(socket: WebSocket, message: RemoteStreamClientMessage): void {
    socket.send(JSON.stringify(message));
  }
}

function classifyCloseReason(rawReason: string): string {
  // Peer-provided close reasons are arbitrary text; log only known protocol reasons.
  if (
    rawReason === "heartbeat timed out" ||
    rawReason === "connection unavailable" ||
    rawReason === "invalid Remote stream frame" ||
    rawReason === "connect timed out" ||
    rawReason === "standby cancelled" ||
    rawReason === "disposed"
  ) {
    return rawReason;
  }
  return rawReason ? "unclassified" : "none";
}

class StreamInbox {
  private readonly frames = new Deque<RemoteStreamServerMessage>();
  private wake: (() => void) | undefined;
  private failure: Error | undefined;

  push(frame: RemoteStreamServerMessage): void {
    if (this.failure !== undefined) return;
    this.frames.pushBack(frame);
    this.wake?.();
    this.wake = undefined;
  }

  fail(error: unknown): void {
    if (this.failure !== undefined) return;
    this.failure = error instanceof Error ? error : new Error(String(error), { cause: error });
    this.frames.clear();
    this.wake?.();
    this.wake = undefined;
  }

  async next(): Promise<RemoteStreamServerMessage> {
    while (this.frames.size === 0) {
      if (this.failure !== undefined) throw this.failure;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
    return this.frames.popFront() as RemoteStreamServerMessage;
  }
}

/**
 * Uplink items a stream handle queues for its carrier: the mux pump or the
 * in-process Host decoder iterates it as the stream's uplink. `end()` is the
 * Client half-close; `close()` marks the stream terminated, after which
 * `push()` throws. One consumer reads it, one read at a time.
 */
export class ClientUplinkQueue implements AsyncIterable<unknown>, AsyncIterator<unknown> {
  private readonly items = new Deque<unknown>();
  private ended = false;
  private closed = false;
  private wake: (() => void) | undefined;

  /** @param endpoint - canonical Remote endpoint named by failures. */
  constructor(private readonly endpoint: string) {}

  /**
   * Queue one item for the carrier.
   * @param item - item the Host validates against the method's uplink codec.
   * @throws {Error} after `end()` or once the stream has terminated.
   */
  push(item: unknown): void {
    if (this.closed) throw new Error(`client api: ${this.endpoint} stream has terminated`);
    if (this.ended) throw new Error(`client api: ${this.endpoint} uplink was ended`);
    this.items.pushBack(item);
    this.signal();
  }

  /** Half-close: the carrier reads the queued items, then `end`. Idempotent; ignored after termination. */
  end(): void {
    if (this.ended || this.closed) return;
    this.ended = true;
    this.signal();
  }

  /** The carrier stopped reading: the logical stream terminated or was disposed. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.items.clear();
    this.signal();
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this;
  }

  /**
   * Take the next queued item, waiting for one; ends after `end()` or `close()`.
   * @returns the next item, or the end of the uplink.
   * @throws {Error} when a read is already pending.
   */
  async next(): Promise<IteratorResult<unknown>> {
    while (true) {
      if (this.closed) return UPLINK_DONE;
      if (this.items.size > 0) return { value: this.items.popFront(), done: false };
      if (this.ended) return UPLINK_DONE;
      if (this.wake !== undefined)
        throw new Error(`client api: ${this.endpoint} uplink has one pending read`);
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  /**
   * The carrier is done with the uplink: close it.
   * @returns the end of the uplink.
   */
  return(): Promise<IteratorResult<unknown>> {
    this.close();
    return Promise.resolve(UPLINK_DONE);
  }

  private signal(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

function remoteStreamUrl(): string {
  // The mux route is registered absolute; a page resolves its document-relative
  // form against its own document base. A shell-owned Host on another origin
  // supplies that base through the transport.
  const globals = globalThis as { __DSH_TRANSPORT__?: { streamBaseUrl?: string } };
  const url = new URL(
    REMOTE_STREAM_MUX_PATH.slice(1),
    globals.__DSH_TRANSPORT__?.streamBaseUrl ?? document.baseURI,
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}
