/** Browser-visible liveness checks for one physical Remote stream socket. */

export const INITIAL_EWMA_RTT_MS = 150;
export const FOREGROUND_IMMEDIATE_STANDBY_HIDDEN_MS = 10_000;

const EWMA_ALPHA = 0.25;
const MAX_RTT_SAMPLE_MS = 10_000;
const MIN_RESTORE_TIMEOUT_MS = 600;
const MAX_RESTORE_TIMEOUT_MS = 1_500;
const MIN_STANDBY_DELAY_MS = 250;
const MAX_STANDBY_DELAY_MS = 600;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Adaptive foreground probe failure deadline: clamp(3 * ewmaRtt, 600, 1500) ms. */
export function adaptiveRestoreTimeoutMs(ewmaRttMs: number): number {
  return clamp(Math.round(3 * ewmaRttMs), MIN_RESTORE_TIMEOUT_MS, MAX_RESTORE_TIMEOUT_MS);
}

/** Adaptive delay before launching a parallel standby socket: clamp(1.5 * ewmaRtt, 250, 600) ms. */
export function adaptiveStandbyDelayMs(ewmaRttMs: number): number {
  return clamp(Math.round(1.5 * ewmaRttMs), MIN_STANDBY_DELAY_MS, MAX_STANDBY_DELAY_MS);
}

export interface StreamHeartbeatOptions {
  /** Idle time before probing the connection. Default: 25000ms. */
  readonly intervalMs?: number;
  /** Deadline for the matching reply on idle probes. Default: 10000ms. */
  readonly timeoutMs?: number;
  /** Explicit foreground probe deadline override; omit for EWMA RTT adaptive budget. */
  readonly restoreTimeoutMs?: number;
  /** Seed EWMA RTT estimate in ms (carried across reconnects). Default: 150ms. */
  readonly initialEwmaRttMs?: number;
  /** Invoked whenever a ping/pong round trip updates the EWMA RTT estimate. */
  readonly onRttUpdated?: (ewmaRttMs: number) => void;
  /** Invoked when a foreground probe should race a parallel standby socket. */
  readonly onStandbyNeeded?: () => void;
  /** Invoked when a foreground restore probe is acknowledged by a matching pong. */
  readonly onProbeSucceeded?: () => void;
}

export interface StreamProbeOptions {
  /** Duration the page was hidden or suspended before this probe, in ms. */
  readonly hiddenMs?: number;
  /** Skip racing a parallel standby socket (e.g. when multiplexed over a shared outer tunnel). */
  readonly disableStandby?: boolean;
  /** Minimum foreground restore probe deadline in ms when no explicit override is set. */
  readonly minRestoreTimeoutMs?: number;
}

export class StreamHeartbeat {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private standbyTimer: ReturnType<typeof setTimeout> | undefined;
  private pending: string | undefined;
  private pendingSentAt: number | undefined;
  private restoreStartedAt: number | undefined;
  private hiddenAt: number | undefined;
  private lastHiddenMs = 0;
  private ewmaRtt: number;
  private sequence = 0;
  private lastActivity = Date.now();
  private stopped = false;
  private readonly interval: number;
  private readonly timeout: number;
  private readonly explicitRestoreTimeout: number | undefined;
  private readonly onRttUpdated: ((ewmaRttMs: number) => void) | undefined;
  private readonly onStandbyNeeded: (() => void) | undefined;
  private readonly onProbeSucceeded: (() => void) | undefined;
  private readonly visibilityChanged = (): void => {
    if (document.visibilityState === "hidden") {
      this.hiddenAt = Date.now();
      // A frozen deadline must not run before the deferred foreground probe.
      clearTimeout(this.timer);
      this.clearStandbyTimer();
      this.pending = undefined;
      this.pendingSentAt = undefined;
      this.restoreStartedAt = undefined;
      return;
    }
    if (this.hiddenAt !== undefined) {
      this.lastHiddenMs = Math.max(0, Date.now() - this.hiddenAt);
      this.hiddenAt = undefined;
    }
  };

  constructor(
    private readonly send: (id: string) => void,
    private readonly failed: () => void,
    options: StreamHeartbeatOptions = {},
  ) {
    this.interval = options.intervalMs ?? 25_000;
    this.timeout = options.timeoutMs ?? 10_000;
    this.explicitRestoreTimeout = options.restoreTimeoutMs;
    this.ewmaRtt =
      options.initialEwmaRttMs !== undefined &&
      Number.isFinite(options.initialEwmaRttMs) &&
      options.initialEwmaRttMs > 0
        ? options.initialEwmaRttMs
        : INITIAL_EWMA_RTT_MS;
    this.onRttUpdated = options.onRttUpdated;
    this.onStandbyNeeded = options.onStandbyNeeded;
    this.onProbeSucceeded = options.onProbeSucceeded;
    if (typeof document !== "undefined") {
      if (document.visibilityState === "hidden") this.hiddenAt = Date.now();
      document.addEventListener("visibilitychange", this.visibilityChanged);
    }
    this.schedule(this.interval);
  }

  /** Current exponentially weighted moving average RTT in ms. */
  get rttMs(): number {
    return this.ewmaRtt;
  }

  /** Foreground restore probe deadline currently in effect, in ms. */
  getRestoreTimeoutMs(): number {
    return this.explicitRestoreTimeout ?? adaptiveRestoreTimeoutMs(this.ewmaRtt);
  }

  /** Delay before starting a parallel standby socket on foreground probe, in ms. */
  getStandbyDelayMs(): number {
    return adaptiveStandbyDelayMs(this.ewmaRtt);
  }

  /** Valid inbound traffic postpones an idle probe, but cannot acknowledge a pending one. */
  received(pongId?: string): void {
    if (this.stopped) return;
    const now = Date.now();
    this.lastActivity = now;
    if (this.pending !== undefined && pongId === this.pending) {
      if (this.pendingSentAt !== undefined) {
        const sample = Math.min(Math.max(1, now - this.pendingSentAt), MAX_RTT_SAMPLE_MS);
        this.ewmaRtt = this.ewmaRtt * (1 - EWMA_ALPHA) + sample * EWMA_ALPHA;
        this.onRttUpdated?.(this.ewmaRtt);
      }
      const wasRestore = this.restoreStartedAt !== undefined;
      this.clearStandbyTimer();
      this.reportRestore("pong");
      this.pending = undefined;
      this.pendingSentAt = undefined;
      this.schedule(this.interval);
      if (wasRestore) this.onProbeSucceeded?.();
    }
  }

  /** Check the socket now. A reply to any earlier probe no longer counts. */
  probe(options?: StreamProbeOptions): void {
    if (this.stopped) return;
    const hiddenMs = options?.hiddenMs !== undefined ? options.hiddenMs : this.lastHiddenMs;
    this.lastHiddenMs = 0;
    this.restoreStartedAt = Date.now();
    const baseBudget = this.getRestoreTimeoutMs();
    const restoreBudget =
      this.explicitRestoreTimeout !== undefined
        ? baseBudget
        : Math.max(baseBudget, options?.minRestoreTimeoutMs ?? 0);
    if (!this.sendProbe(restoreBudget)) return;
    this.clearStandbyTimer();
    if (options?.disableStandby || this.onStandbyNeeded === undefined) return;
    if (hiddenMs > FOREGROUND_IMMEDIATE_STANDBY_HIDDEN_MS) {
      this.onStandbyNeeded();
      return;
    }
    const standbyDelay = Math.min(this.getStandbyDelayMs(), restoreBudget);
    this.standbyTimer = setTimeout(() => {
      this.standbyTimer = undefined;
      if (!this.stopped && this.pending !== undefined) this.onStandbyNeeded?.();
    }, standbyDelay);
  }

  stop(): void {
    this.stopped = true;
    if (typeof document !== "undefined")
      document.removeEventListener("visibilitychange", this.visibilityChanged);
    clearTimeout(this.timer);
    this.clearStandbyTimer();
    this.pending = undefined;
    this.pendingSentAt = undefined;
    this.restoreStartedAt = undefined;
  }

  private clearStandbyTimer(): void {
    if (this.standbyTimer !== undefined) {
      clearTimeout(this.standbyTimer);
      this.standbyTimer = undefined;
    }
  }

  private reportRestore(result: "pong" | "timeout" | "send-failed"): void {
    if (this.restoreStartedAt === undefined) return;
    console.info("[connection] foreground probe", {
      result,
      elapsedMs: Date.now() - this.restoreStartedAt,
      ewmaRttMs: Math.round(this.ewmaRtt),
    });
    this.restoreStartedAt = undefined;
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), delay);
  }

  private tick(): void {
    if (this.stopped) return;
    // Background timers may be frozen. Foreground restoration requests its own probe.
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      this.clearStandbyTimer();
      this.pending = undefined;
      this.pendingSentAt = undefined;
      this.restoreStartedAt = undefined;
      this.lastActivity = Date.now();
      this.schedule(this.interval);
      return;
    }
    if (this.pending !== undefined) {
      this.clearStandbyTimer();
      this.reportRestore("timeout");
      this.stop();
      this.failed();
      return;
    }
    const remaining = this.interval - (Date.now() - this.lastActivity);
    if (remaining > 0) {
      this.schedule(remaining);
      return;
    }
    this.sendProbe(this.timeout);
  }

  private sendProbe(timeout: number): boolean {
    this.pending = `heartbeat-${String(++this.sequence)}`;
    this.pendingSentAt = Date.now();
    this.schedule(timeout);
    try {
      this.send(this.pending);
      return true;
    } catch {
      this.clearStandbyTimer();
      this.reportRestore("send-failed");
      this.stop();
      this.failed();
      return false;
    }
  }
}
