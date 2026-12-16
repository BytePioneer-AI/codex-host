/** Connection generation readiness, cancellation, and continuous recovery. */
import type { StateVector, StateVectorKey } from "@codexhost/shared-contracts/constants";
import { resolveConnectionConfig, type ConnectionRecoveryConfig } from "../recovery-config.ts";

export type { ConnectionRecoveryConfig } from "../recovery-config.ts";

/** Stable Host facts delivered by one established Remote event generation. */
export interface ConnectionHostInfo {
  /** Host account home used only to abbreviate displayed filesystem paths. */
  readonly home: string;
  /** Optional subsystem revision vector delivered by `/api/remote.mux` `$events` `ready`. */
  readonly stateVector?: StateVector;
}

/** One successfully established Host generation. */
export interface ConnectionGeneration {
  /** Monotone generation number within this Client runtime. */
  readonly id: number;
  /** Host facts carried by this generation's opening frame. */
  readonly host: ConnectionHostInfo;
  /** Optional subsystem revision vector observed when this generation became ready. */
  readonly stateVector?: StateVector;
  /**
   * Subsystems whose revision changed compared to the previous generation.
   * Undefined on the initial generation or when connected to a server without `stateVector`,
   * signalling a full legacy refresh.
   */
  readonly changedSubsystems?: ReadonlySet<StateVectorKey>;
}

/** Context passed when requesting a carrier liveness probe. */
export interface ConnectionProbeOptions {
  /** Duration the page was hidden or the wall clock jumped before probing, in ms. */
  readonly hiddenMs?: number;
}

const MANUAL_RECONNECT = new Error("connection: manual reconnect requested");
const NETWORK_STATE_CHANGED = new Error("connection: browser network state changed");

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
}

/** Connection lifecycle state published after the first attempt has an outcome. */
export type ConnectionState = "connected" | "disconnected" | "connecting";

/** Connection-generation callbacks owned by API Gateway. */
export interface ConnectionSinks {
  /** After the generation source reports ready, first connect included. */
  onConnected?: (host: ConnectionHostInfo) => void;
  /** State transitions after the initial attempt has an outcome. Equivalent states are deduplicated. */
  onStateChange?: (state: ConnectionState) => void;
  /** Start one fresh physical-carrier attempt before each logical retry. */
  onReconnectRequested?: () => void;
  /** Check the established carrier without replacing it. Returns false when it cannot be checked. */
  onProbeRequested?: (options?: ConnectionProbeOptions) => boolean;
}

/**
 * One long-lived source defining a Connection generation. The source must
 * attach its incremental listeners before calling `ready`, then remain pending
 * until the generation is lost or `signal` aborts. On abort it must stop
 * delivery, release its resources, and settle before a replacement can start.
 * @param signal - cancellation for the current generation.
 * @param ready - one-shot report that incremental delivery is attached.
 * @returns a promise settling only when this generation ends or fails.
 */
export type ConnectionGenerationSource = (
  signal: AbortSignal,
  ready: (host: ConnectionHostInfo) => void,
) => Promise<void>;

/**
 * Opens the registered generation source, reconnecting with exponential backoff on loss.
 * State (generation/attempt) is instance-private, never in the store.
 * Sink exceptions do not kill the generation loop.
 */
export class ConnectionController {
  private generation = 0;
  private attempt = 0;
  private current: AbortController | null = null;
  private retryDelay: AbortController | null = null;
  private running = false;
  private immediateRetry = false;
  private networkAvailable = true;
  private pageVisible = true;
  private hiddenAt: number | undefined;
  private lastHiddenMs = 0;
  private readyDeadline: number | undefined;
  private lastState: ConnectionState | undefined;
  private readonly config: Required<ConnectionRecoveryConfig>;

  constructor(
    private readonly source: ConnectionGenerationSource,
    private readonly sinks: ConnectionSinks = {},
    config: ConnectionRecoveryConfig = {},
  ) {
    this.config = resolveConnectionConfig(config);
  }

  /** Latest emitted connection lifecycle state. */
  get currentState(): ConnectionState | undefined {
    return this.lastState;
  }

  /** Idempotent: begin the connect/pump/reconnect loop. */
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  /** Stop the loop and abort the current generation source. */
  stop(): void {
    this.running = false;
    this.current?.abort();
    this.current = null;
    this.readyDeadline = undefined;
    this.retryDelay?.abort();
    this.retryDelay = null;
  }

  /** Reset the retry sequence and replace the current generation or retry delay immediately. */
  reconnect(): void {
    if (!this.running) return;
    this.attempt = 0;
    this.immediateRetry = true;
    this.emitState("connecting");
    if (!this.isRunning()) return;
    this.current?.abort(MANUAL_RECONNECT);
    this.retryDelay?.abort(MANUAL_RECONNECT);
  }

  /** Keep live subscriptions, but park new attempts while the page is hidden. */
  setPageVisible(visible: boolean): void {
    if (this.pageVisible === visible) return;
    this.pageVisible = visible;
    if (!visible) {
      this.hiddenAt = Date.now();
      this.retryDelay?.abort();
      return;
    }
    const hiddenMs = this.hiddenAt === undefined ? 0 : Math.max(0, Date.now() - this.hiddenAt);
    this.hiddenAt = undefined;
    this.lastHiddenMs = hiddenMs;
    if (!this.running) return;
    console.info("[connection] foreground", { hiddenMs, state: this.lastState ?? "initial" });
    if (!this.networkAvailable) return;
    if (this.readyDeadline !== undefined && Date.now() >= this.readyDeadline) {
      // Suspended timers cannot enforce the handshake deadline until the page resumes.
      console.info("[connection] expiring suspended handshake");
      this.reconnect();
    } else if (this.retryDelay !== null) {
      this.immediateRetry = true;
      this.retryDelay.abort();
    }
  }

  /** Check the established carrier without interrupting a current handshake or retry. */
  revalidate(options?: ConnectionProbeOptions): void {
    if (
      !this.running ||
      !this.pageVisible ||
      !this.networkAvailable ||
      this.lastState === undefined ||
      this.lastState === "connecting"
    )
      return;
    const hiddenMs = options?.hiddenMs ?? this.lastHiddenMs;
    this.lastHiddenMs = 0;
    let probing = false;
    if (this.lastState === "connected") {
      this.callSink(() => {
        probing = this.sinks.onProbeRequested?.(hiddenMs > 0 ? { hiddenMs } : undefined) === true;
      });
    }
    if (!probing) this.reconnect();
  }

  /** Trigger recovery after detecting a wall-clock sleep jump while the page remained visible. */
  handleSleepJump(elapsedMs: number): void {
    if (!this.running || !this.pageVisible || !this.networkAvailable) return;
    console.info("[connection] wall-clock sleep jump", {
      elapsedMs,
      state: this.lastState ?? "initial",
    });
    if (this.readyDeadline !== undefined && Date.now() >= this.readyDeadline) {
      this.reconnect();
      return;
    }
    if (this.retryDelay !== null) {
      this.immediateRetry = true;
      this.retryDelay.abort();
      return;
    }
    if (this.lastState === "connected") {
      this.revalidate({ hiddenMs: elapsedMs });
    }
  }

  /**
   * Suspend automatic retries while offline and restart backoff when the network returns.
   * Repeat `online` events while already open trigger an immediate liveness probe rather than
   * being ignored, preventing multi-decade-feeling 35s lock-screen / Wi-Fi-roam stalls.
   * @param available - whether the browser reports network access.
   */
  setNetworkAvailable(available: boolean): void {
    if (this.networkAvailable === available) {
      if (!available || !this.running || !this.pageVisible) return;
      if (this.lastState === "connected") {
        this.revalidate();
      } else if (this.readyDeadline !== undefined && Date.now() >= this.readyDeadline) {
        this.reconnect();
      } else if (this.retryDelay !== null) {
        this.immediateRetry = true;
        this.retryDelay.abort(NETWORK_STATE_CHANGED);
      }
      return;
    }
    this.networkAvailable = available;
    this.attempt = 0;
    this.immediateRetry = available;
    if (!this.running) return;
    this.emitState(available ? "connecting" : "disconnected");
    if (!this.isRunning()) return;
    this.current?.abort(NETWORK_STATE_CHANGED);
    this.retryDelay?.abort(NETWORK_STATE_CHANGED);
  }

  private backoffCap(attempt: number): number {
    const { backoffBaseMs, backoffFactor, backoffMaxMs } = this.config;
    return Math.min(backoffMaxMs, backoffBaseMs * backoffFactor ** Math.max(0, attempt - 1));
  }

  private backoffDelay(attempt: number): number {
    const cap = this.backoffCap(attempt);
    return cap / 2 + Math.random() * (cap / 2);
  }

  /** Re-read retry inputs after a potentially reentrant state sink. */
  private isRetryInterrupted(immediate: boolean): boolean {
    return !this.pageVisible || this.immediateRetry || (!this.networkAvailable && !immediate);
  }

  /** Read through a method: stop() flips the flag across awaits, so narrowing from the loop condition must not stick. */
  private isRunning(): boolean {
    return this.running;
  }

  /** Re-read both mutable liveness guards after a potentially reentrant sink. */
  private isGenerationActive(controller: AbortController): boolean {
    return this.isRunning() && !controller.signal.aborted;
  }

  private async loop(): Promise<void> {
    let retry = false;
    while (this.running) {
      if (!this.pageVisible || (!this.networkAvailable && !this.immediateRetry)) {
        const retryDelay = new AbortController();
        this.retryDelay = retryDelay;
        this.emitState(this.networkAvailable ? "connecting" : "disconnected");
        await waitForAbort(retryDelay.signal);
        if (this.retryDelay === retryDelay) this.retryDelay = null;
        if (!this.isRunning()) return;
        retry = true;
        continue;
      }

      let manualAttempt = false;
      if (retry) {
        // Only the first attempt after an established connection is lost skips backoff.
        const immediate = this.immediateRetry || this.lastState === "connected";
        this.immediateRetry = false;
        if (immediate) this.attempt = 0;
        manualAttempt = immediate;
        const attempt = ++this.attempt;
        this.emitState("connecting");
        if (!this.isRunning()) return;
        if (this.isRetryInterrupted(immediate)) continue;
        if (!immediate) {
          const retryDelay = new AbortController();
          this.retryDelay = retryDelay;
          await sleep(this.backoffDelay(attempt), retryDelay.signal);
          if (this.retryDelay === retryDelay) this.retryDelay = null;
          if (!this.isRunning()) return;
          if (retryDelay.signal.aborted) continue;
        }
        console.warn(`[connection] connection lost, retry #${String(attempt)}`);
        this.callSink(() => {
          this.sinks.onReconnectRequested?.();
        });
        if (!this.isRunning()) return;
      }

      const gen = ++this.generation;
      const ac = new AbortController();
      this.current = ac;
      const started = Date.now();
      this.readyDeadline = started + this.config.generationReadyTimeoutMs;

      let sourceReady = false;
      let resolveReady!: (host: ConnectionHostInfo) => void;
      let rejectReady!: (error: Error) => void;
      let rejectSourceLost!: (error: Error) => void;
      const ready = new Promise<ConnectionHostInfo>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const sourceLost = new Promise<never>((_resolve, reject) => {
        rejectSourceLost = reject;
      });
      const reportReady = (host: ConnectionHostInfo): void => {
        if (sourceReady || gen !== this.generation || !this.isGenerationActive(ac)) return;
        sourceReady = true;
        this.readyDeadline = undefined;
        resolveReady(host);
      };

      const failed = new Promise<void>((resolve) => {
        const settle = (): void => {
          if (gen === this.generation && !ac.signal.aborted) ac.abort();
          resolve();
        };
        void Promise.resolve()
          .then(() => this.source(ac.signal, reportReady))
          .then(
            () => {
              const error = new Error("connection generation ended");
              if (!sourceReady) rejectReady(error);
              rejectSourceLost(error);
              settle();
            },
            (error: unknown) => {
              const failure =
                error instanceof Error
                  ? error
                  : new Error("connection generation failed", { cause: error });
              if (!sourceReady) rejectReady(failure);
              rejectSourceLost(failure);
              settle();
            },
          );
      });

      try {
        const host = await Promise.race([waitForReady(ready, this.config, ac.signal), sourceLost]);
        if (ac.signal.aborted) throw new Error("generation aborted during readiness handshake");
        this.attempt = 0;
        console.info("[connection] generation ready", {
          generation: gen,
          handshakeMs: Date.now() - started,
        });
        this.emitState("connected");
        // A state sink may synchronously stop this controller.
        if (this.isGenerationActive(ac)) {
          this.callSink(() => {
            this.sinks.onConnected?.(host);
          });
        }
      } catch (error) {
        this.readyDeadline = undefined;
        if (!ac.signal.aborted) ac.abort(error);
      }

      await failed;
      if (this.current === ac) this.current = null;
      if (!this.isRunning()) return;
      if (manualAttempt) this.attempt = 0;
      retry = true;
    }
  }

  /** Deduplicated state emission (sink isolation applies). */
  private emitState(state: ConnectionState): void {
    if (this.lastState === state) return;
    this.lastState = state;
    this.callSink(() => this.sinks.onStateChange?.(state));
  }

  /** Sink exception isolation: a business-layer throw is logged only, never affecting pump or reconnect semantics. */
  private callSink(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      console.error("[connection] connection sink threw:", error);
    }
  }
}

/** Report a slow handshake before the hard deadline ends its generation. */
function waitForReady<T>(
  ready: Promise<T>,
  config: Required<ConnectionRecoveryConfig>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const warning = setTimeout(() => {
      console.warn(
        `[connection] generation is still not ready after ${String(config.generationReadyWarnMs)}ms`,
      );
    }, config.generationReadyWarnMs);
    const timeout = setTimeout(() => {
      const error = new Error(
        `connection generation was not ready within ${String(config.generationReadyTimeoutMs)}ms`,
      );
      console.warn(`[connection] ${error.message}; cancelling generation`);
      finish({ error });
    }, config.generationReadyTimeoutMs);
    const aborted = (): void => {
      finish({ error: new Error("connection generation aborted", { cause: signal.reason }) });
    };
    const finish = (outcome: { readonly value: T } | { readonly error: Error }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(warning);
      clearTimeout(timeout);
      signal.removeEventListener("abort", aborted);
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.value);
    };
    signal.addEventListener("abort", aborted, { once: true });
    void ready.then(
      (value) => {
        finish({ value });
      },
      (error: unknown) => {
        finish({ error: error as Error });
      },
    );
  });
}
