/** Browser wire client: Remote transport and connection generations. */
import type { Context } from "@deepseek-ai/cordis";
import {
  STATE_VECTOR_KEYS,
  type StateVector,
  type StateVectorKey,
} from "@codexhost/shared-contracts/constants";
import {
  ConnectionController,
  type ConnectionRecoveryConfig,
  type ConnectionGeneration,
  type ConnectionGenerationSource,
  type ConnectionProbeOptions,
  type ConnectionSinks,
  type ConnectionState,
} from "./connection.ts";
import { createWebConnectionRpc, type RpcFetch, type RpcStreamOpen } from "./rpc.ts";
import { isLoopbackHostname } from "../loopback-hostname.ts";
import type { ClientConnectionRpc, ConnectionRpcResult } from "../rpc.ts";
import { resolveConnectionConfig } from "../recovery-config.ts";

declare module "@deepseek-ai/cordis" {
  interface Events {
    /**
     * A connection generation was established. Wire-derived caches must
     * repull; long-lived streams own their own resume and baseline lifecycle.
     * @mode emit
     */
    "connection/reset"(): void;
  }
}

// ---- Browser-safe protocol and shared value re-exports ----
export type {
  MessageId,
  RpcRequest,
  RpcResponse,
  RpcResult,
  ClientRequest,
  ServerResponse,
  RpcMessage,
  SessionId,
  SessionEvent,
  ContentBlock,
  StreamChunk,
} from "./api.ts";
export { RpcId, transportError } from "./api.ts";

// Connection loop types are public through ConnectionHandle.start; the
// controller remains package-internal.
export type {
  ConnectionRecoveryConfig,
  ConnectionGeneration,
  ConnectionGenerationSource,
  ConnectionHostInfo,
  ConnectionProbeOptions,
  ConnectionSinks,
  ConnectionState,
} from "./connection.ts";
export type { ClientConnectionRpc, ConnectionRpcFailure, ConnectionRpcResult } from "../rpc.ts";
export type { RpcFetch } from "./rpc.ts";

/** Observable identity and Host facts for the active connection generation. */
export interface ConnectionGenerationState {
  /** Active generation, or undefined before readiness and while reconnecting. */
  getSnapshot(): ConnectionGeneration | undefined;
  /** Subscribe to generation establishment, replacement, and loss. */
  subscribe(listener: () => void): () => void;
}

/** Observable recovery lifecycle of the owned Connection loop. */
export interface ConnectionStateSource {
  /** Current state, or undefined before the first connection outcome. */
  getSnapshot(): ConnectionState | undefined;
  /** Subscribe to state changes. */
  subscribe(listener: () => void): () => void;
}

/** Required services (none — this is the wire root). */
export const inject: string[] = [];

/**
 * Physical carrier selected when the Connection service is installed. The
 * served web app omits it and gets HTTP + WebSocket; a shell that owns a
 * different transport (the worker preview's postMessage tunnel) provides both
 * halves instead of forking this plugin.
 */
export interface ClientTransportHooks {
  /**
   * Already decoded logical RPC carrier. When present it replaces the HTTP
   * caller outright: no envelopes, no `fetch`, no `openStream` (an in-process
   * Host such as a test mock plugs in here).
   */
  rpc?: ClientConnectionRpc;
  /** Transport for generic unary RPC channels (the Typert gateway); unused when `rpc` is present. */
  fetch?: RpcFetch;
  /** Worker-local Gateway stream carrier; absent when the page uses the Gateway WebSocket or `rpc` is present. */
  openStream?: RpcStreamOpen;
  /**
   * Bundle transport for the module system, present when the carrier also owns
   * bundle bytes (the worker tunnel). Absent in the served web app, whose
   * bundles load over HTTP.
   */
  loadBundle?(url: string): Promise<void>;
  /**
   * The transport owner declares the page owns the Host outright: the Host
   * runs inside a worker this page spawned, so no other party can reach it and
   * the loopback stand-in for "the operator's own machine" is vacuous.
   * `ctx.connection.isLoopback` then reports the privileged surface reachable
   * regardless of the page authority. Only a shell that assembles its own
   * transport can set this; served pages never carry the global at all.
   */
  ownsHost?: boolean;
  /** HTTP origin of a shell-owned Host when its WebSocket uses a different page origin. */
  streamBaseUrl?: string;
}

/** Page global carrying {@link ClientTransportHooks}; absent in the served web app. */
interface ClientTransportGlobal {
  __DSH_TRANSPORT__?: ClientTransportHooks;
  __DSH_CONNECTION_RECOVERY__?: unknown;
}

/** Browser location fields used to classify loopback authority. */
export interface ConnectionLocation {
  readonly hostname: string;
}

/** Instance-local inputs for installing a Connection service. */
export interface ConnectionInstallOptions {
  /** Explicit physical carrier; omit for the browser HTTP + WebSocket carrier. */
  readonly transport?: ClientTransportHooks;
  /** Reconnect timing overrides; omitted fields use controller defaults. */
  readonly recovery?: ConnectionRecoveryConfig;
  /** Page location; omit for a non-browser composition. */
  readonly location?: ConnectionLocation;
}

/**
 * The ctx.connection service API. API Gateway supplies generation readiness
 * and reset callbacks; Connection stays independent of downstream domain state.
 */
export interface ConnectionHandle {
  /**
   * Whether the privileged surface is reachable: the page authority is
   * loopback, the transport declares the page owns the Host
   * ({@link ClientTransportHooks.ownsHost}), or the context is not a browser.
   */
  readonly isLoopback: boolean;
  /** Current Remote event generation and the Host facts carried by its opening frame. */
  readonly generation: ConnectionGenerationState;
  /** Current recovery lifecycle for connection-specific consumers. */
  readonly state: ConnectionStateSource;
  /** Generic logical RPC channels over the same Connection transport. */
  readonly rpc: ClientConnectionRpc;
  /** Reset retry progression and replace the current attempt immediately. */
  reconnect(): void;
  /**
   * Register the sole source defining Host generations. The source reports
   * ready only after its incremental listeners are attached.
   * @param source - long-lived generation source owned by the push carrier.
   * @returns disposer withdrawing the source and stopping an active loop.
   */
  registerGenerationSource(source: ConnectionGenerationSource): () => void;
  /**
   * Start the connect/reconnect loop with the consumer's state callbacks.
   * API Gateway owns the loop; a second call throws.
   * @param sinks - connection-state callbacks.
   * @param config - explicit timing overrides; omitted fields use Host bootstrap timing.
   * @returns lifecycle controls for the loop.
   */
  start(sinks: ConnectionSinks, config?: ConnectionRecoveryConfig): ConnectionLoop;
}

/** Controls retained by the sole owner of a running connection loop. */
export interface ConnectionLoop {
  /** Stop the loop and withdraw its active generation. */
  stop(): void;
}

interface ConnectionOwner {
  readonly token: object;
  readonly source: ConnectionGenerationSource;
  readonly controller: ConnectionController;
  readonly stopNetworkWatch: () => void;
  readonly stopLivenessWatch: () => void;
}

interface BrowserNetworkTarget {
  readonly navigator?: { readonly onLine?: boolean };
  readonly document?: {
    readonly visibilityState: string;
    addEventListener(type: "visibilitychange" | "resume", listener: () => void): void;
    removeEventListener(type: "visibilitychange" | "resume", listener: () => void): void;
  };
  addEventListener(type: "online" | "offline" | "pageshow", listener: (event: Event) => void): void;
  removeEventListener(
    type: "online" | "offline" | "pageshow",
    listener: (event: Event) => void,
  ): void;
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
      // Isolate bridge listener errors from the connection lifecycle.
    }
  }
}

const CLOCK_JUMP_CHECK_INTERVAL_MS = 5_000;
const CLOCK_JUMP_THRESHOLD_MS = 20_000;

const NON_CATALOG_RESET_KEYS: readonly StateVectorKey[] = [
  "workspaceRev",
  "settingsRev",
  "modelsRev",
  "extensionsRev",
  "groupsRev",
  "permissionsRev",
];

const QUEUEABLE_PROMPT_ENDPOINTS: ReadonlySet<string> = new Set([
  "session/prompt",
  "subagents/prompt",
]);

interface QueuedUnsentPrompt {
  readonly channel: string;
  readonly endpoint: string;
  readonly payload: unknown;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (value: ConnectionRpcResult<unknown>) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup: () => void;
}

function diffStateVector(previous: StateVector, next: StateVector): ReadonlySet<StateVectorKey> {
  const changed = new Set<StateVectorKey>();
  for (const key of STATE_VECTOR_KEYS) {
    if (previous[key] !== next[key]) changed.add(key);
  }
  return changed;
}

function watchBrowserNetwork(
  controller: ConnectionController,
  onProbePending: () => void,
): () => void {
  const browser = (globalThis as { readonly window?: BrowserNetworkTarget }).window;
  const initiallyAvailable = browser?.navigator?.onLine;
  if (browser === undefined || initiallyAvailable === undefined) return () => {};
  let lastNetworkAvailable = initiallyAvailable;
  let lastClockTick = Date.now();
  let shownOnce = false;
  const online = (): void => {
    lastClockTick = Date.now();
    if (lastNetworkAvailable && controller.currentState === "connected") {
      onProbePending();
    }
    lastNetworkAvailable = true;
    controller.setNetworkAvailable(true);
  };
  const offline = (): void => {
    lastClockTick = Date.now();
    lastNetworkAvailable = false;
    controller.setNetworkAvailable(false);
  };
  const document = browser.document;
  let wasHidden = document?.visibilityState === "hidden";
  let restoreTimer: ReturnType<typeof setTimeout> | undefined;
  // Tab return, Page Lifecycle resume, and bfcache restoration check the carrier before replacing it.
  const restore = (): void => {
    if (document?.visibilityState === "hidden") return;
    lastClockTick = Date.now();
    wasHidden = false;
    if (restoreTimer !== undefined) return;
    const available = browser.navigator?.onLine !== false;
    if (available !== lastNetworkAvailable) {
      lastNetworkAvailable = available;
      controller.setNetworkAvailable(available);
    }
    controller.setPageVisible(true);
    if (!available) return;
    if (controller.currentState === "connected") onProbePending();
    restoreTimer = setTimeout(() => {
      restoreTimer = undefined;
      if (document?.visibilityState === "hidden" || browser.navigator?.onLine === false) return;
      controller.revalidate();
    }, 0);
  };
  const visible = (): void => {
    lastClockTick = Date.now();
    if (document?.visibilityState === "hidden") {
      wasHidden = true;
      clearTimeout(restoreTimer);
      restoreTimer = undefined;
      controller.setPageVisible(false);
    } else if (wasHidden) restore();
  };
  const shown = (event: Event): void => {
    const persisted = (event as PageTransitionEvent).persisted === true;
    if (persisted || shownOnce) restore();
    shownOnce = true;
  };
  const resumed = (): void => {
    restore();
  };
  const clockTimer = setInterval(() => {
    const now = Date.now();
    const elapsed = now - lastClockTick;
    lastClockTick = now;
    if (
      elapsed <= CLOCK_JUMP_THRESHOLD_MS ||
      document?.visibilityState === "hidden" ||
      browser.navigator?.onLine === false
    ) {
      return;
    }
    if (controller.currentState === "connected") onProbePending();
    controller.handleSleepJump(elapsed);
  }, CLOCK_JUMP_CHECK_INTERVAL_MS);
  if (typeof clockTimer === "object" && clockTimer !== null && "unref" in clockTimer) {
    (clockTimer as { unref?: () => void }).unref?.();
  }
  controller.setNetworkAvailable(initiallyAvailable);
  controller.setPageVisible(!wasHidden);
  browser.addEventListener("online", online);
  browser.addEventListener("offline", offline);
  browser.addEventListener("pageshow", shown);
  document?.addEventListener("visibilitychange", visible);
  document?.addEventListener("resume", resumed);
  return () => {
    clearTimeout(restoreTimer);
    clearInterval(clockTimer);
    browser.removeEventListener("online", online);
    browser.removeEventListener("offline", offline);
    browser.removeEventListener("pageshow", shown);
    document?.removeEventListener("visibilitychange", visible);
    document?.removeEventListener("resume", resumed);
  };
}

/**
 * Install one Context-owned Connection service from explicit composition inputs.
 * @param ctx - client Cordis context.
 * @param options - physical carrier, reconnect timing, and page location.
 */
export function installConnection(ctx: Context, options: ConnectionInstallOptions = {}): void {
  const pageLocation = options.location;
  const transport = options.transport;
  const recovery = options.recovery ?? {};
  const baseRpc = transport?.rpc ?? createWebConnectionRpc(transport?.fetch, transport?.openStream);
  let generationSource: ConnectionGenerationSource | undefined;
  let owner: ConnectionOwner | undefined;
  let generationId = 0;
  let generation: ConnectionGeneration | undefined;
  let state: ConnectionState | undefined;
  let lastStateVector: StateVector | undefined;
  let lastHostHome: string | undefined;
  const generationListeners = new Set<() => void>();
  const stateListeners = new Set<() => void>();
  const unsentPrompts: QueuedUnsentPrompt[] = [];
  let flushScheduled = false;

  const isCarrierReadyForPrompt = (): boolean => {
    if (owner === undefined) return true;
    return state === "connected" && getConnectionSyncBridge().livenessState !== "probing";
  };

  const flushUnsentPrompts = (): void => {
    while (unsentPrompts.length > 0 && isCarrierReadyForPrompt()) {
      const entry = unsentPrompts.shift()!;
      entry.cleanup();
      if (entry.signal?.aborted) {
        entry.reject(entry.signal.reason);
        continue;
      }
      // Removed from the local unsent queue BEFORE network transmission so an in-flight
      // request with an unknown outcome is never re-sent automatically on a later disconnect.
      void baseRpc
        .call(entry.channel, entry.endpoint, entry.payload, entry.signal)
        .then(entry.resolve, entry.reject);
    }
  };

  const scheduleFlushUnsentPrompts = (): void => {
    if (unsentPrompts.length === 0 || flushScheduled || !isCarrierReadyForPrompt()) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      flushUnsentPrompts();
    });
  };

  const enqueueUnsentPrompt = (
    channel: string,
    endpoint: string,
    payload: unknown,
    signal: AbortSignal | undefined,
  ): Promise<ConnectionRpcResult<unknown>> => {
    if (signal?.aborted) {
      // AbortSignal.reason belongs to the caller.
      return Promise.reject(signal.reason);
    }
    return new Promise<ConnectionRpcResult<unknown>>((resolve, reject) => {
      const onAbort = (): void => {
        const index = unsentPrompts.indexOf(entry);
        if (index !== -1) unsentPrompts.splice(index, 1);
        cleanup();
        reject(signal?.reason);
      };
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const entry: QueuedUnsentPrompt = {
        channel,
        endpoint,
        payload,
        signal,
        resolve,
        reject,
        cleanup,
      };
      unsentPrompts.push(entry);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const rejectUnsentPrompts = (reason: Error): void => {
    while (unsentPrompts.length > 0) {
      const entry = unsentPrompts.shift()!;
      entry.cleanup();
      entry.reject(reason);
    }
  };

  const rpc: ClientConnectionRpc = {
    ...(baseRpc.open === undefined ? {} : { open: baseRpc.open.bind(baseRpc) }),
    call(channel, endpoint, payload, signal) {
      if (
        channel === "/api" &&
        QUEUEABLE_PROMPT_ENDPOINTS.has(endpoint) &&
        !isCarrierReadyForPrompt()
      ) {
        return enqueueUnsentPrompt(channel, endpoint, payload, signal);
      }
      return baseRpc.call(channel, endpoint, payload, signal);
    },
  };

  const publishGeneration = (next: ConnectionGeneration | undefined): void => {
    if (Object.is(generation, next)) return;
    generation = next;
    for (const listener of [...generationListeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[connection] generation listener threw:", error);
      }
    }
  };
  const publishState = (next: ConnectionState | undefined): void => {
    if (state === next) return;
    state = next;
    for (const listener of [...stateListeners]) {
      try {
        listener();
      } catch (error) {
        console.error("[connection] state listener threw:", error);
      }
    }
  };
  const releaseOwner = (current: ConnectionOwner): void => {
    if (owner !== current) return;
    owner = undefined;
    lastStateVector = undefined;
    lastHostHome = undefined;
    current.stopLivenessWatch();
    current.stopNetworkWatch();
    current.controller.stop();
    const bridge = getConnectionSyncBridge();
    bridge.pendingReady = undefined;
    bridge.latestGeneration = undefined;
    setPrimaryLiveness("idle");
    rejectUnsentPrompts(new Error("connection: stopped before queued prompt could be sent"));
    publishGeneration(undefined);
    publishState(undefined);
  };
  const handle: ConnectionHandle = {
    isLoopback:
      transport?.ownsHost === true ||
      pageLocation === undefined ||
      isLoopbackHostname(pageLocation.hostname),
    generation: {
      getSnapshot: () => generation,
      subscribe: (listener) => {
        generationListeners.add(listener);
        return () => {
          generationListeners.delete(listener);
        };
      },
    },
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      },
    },
    rpc,
    reconnect() {
      owner?.controller.reconnect();
    },
    registerGenerationSource(source) {
      if (generationSource !== undefined) {
        throw new Error("connection: a generation source is already registered");
      }
      generationSource = source;
      return () => {
        if (generationSource !== source) return;
        generationSource = undefined;
        const current = owner;
        if (current?.source === source) releaseOwner(current);
      };
    },
    start(sinks, config) {
      if (owner !== undefined)
        throw new Error("connection: the stream loop is already owned by another consumer");
      const source = generationSource;
      if (source === undefined) throw new Error("connection: no generation source is registered");
      const token = {};
      const ownsGeneration = (): boolean => owner?.token === token;
      const bridge = getConnectionSyncBridge();
      const onBridgeLiveness = (): void => {
        if (!ownsGeneration()) return;
        if (bridge.livenessState === "confirmed") scheduleFlushUnsentPrompts();
      };
      bridge.livenessListeners.add(onBridgeLiveness);
      const controller = new ConnectionController(
        source,
        {
          ...sinks,
          onConnected: (host) => {
            const pendingReady = bridge.pendingReady;
            bridge.pendingReady = undefined;
            const nextStateVector = host.stateVector ?? pendingReady?.stateVector;
            const changedSubsystems =
              lastStateVector !== undefined &&
              nextStateVector !== undefined &&
              lastHostHome === host.home
                ? diffStateVector(lastStateVector, nextStateVector)
                : undefined;
            lastStateVector = nextStateVector;
            lastHostHome = host.home;
            const normalizedHost =
              nextStateVector === undefined
                ? { home: host.home }
                : { home: host.home, stateVector: nextStateVector };
            const nextGeneration: ConnectionGeneration = {
              id: ++generationId,
              host: normalizedHost,
              ...(nextStateVector === undefined ? {} : { stateVector: nextStateVector }),
              ...(changedSubsystems === undefined ? {} : { changedSubsystems }),
            };
            bridge.latestGeneration = {
              id: nextGeneration.id,
              stateVector: nextStateVector,
              changedSubsystems,
            };
            setPrimaryLiveness("confirmed");
            publishGeneration(nextGeneration);
            scheduleFlushUnsentPrompts();
            if (!ownsGeneration() || !Object.is(generation, nextGeneration)) return;
            const shouldEmitReset =
              changedSubsystems === undefined ||
              NON_CATALOG_RESET_KEYS.some((key) => changedSubsystems.has(key));
            if (shouldEmitReset) sinks.onConnected?.(normalizedHost);
          },
          onStateChange: (nextState) => {
            if (nextState !== "connected") {
              setPrimaryLiveness("reconnecting");
              publishGeneration(undefined);
            }
            if (!ownsGeneration()) return;
            publishState(nextState);
            if (nextState === "connected") scheduleFlushUnsentPrompts();
            sinks.onStateChange?.(nextState);
          },
        },
        { ...recovery, ...config },
      );
      const current: ConnectionOwner = {
        token,
        source,
        controller,
        stopNetworkWatch: watchBrowserNetwork(controller, () => {
          setPrimaryLiveness("probing");
        }),
        stopLivenessWatch: () => {
          bridge.livenessListeners.delete(onBridgeLiveness);
        },
      };
      owner = current;
      controller.start();
      return {
        stop: () => {
          releaseOwner(current);
        },
      };
    },
  };
  ctx.provide("connection", handle);
}

/**
 * Client plugin body: read the page composition and install its Connection service.
 * @param ctx - client Cordis context.
 */
export function apply(ctx: Context): void {
  const globals = globalThis as ClientTransportGlobal;
  const pageLocation = typeof location === "undefined" ? undefined : location;
  const transport = globals.__DSH_TRANSPORT__;
  installConnection(ctx, {
    ...(transport === undefined ? {} : { transport }),
    recovery: resolveConnectionConfig(globals.__DSH_CONNECTION_RECOVERY__),
    ...(pageLocation === undefined ? {} : { location: pageLocation }),
  });
}
