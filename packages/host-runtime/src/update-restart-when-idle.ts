import type {
  UpdateRestartTarget,
  UpdateRestartWhenIdleParams,
  UpdateRestartWhenIdleState,
} from "@codexhost/shared-contracts";

export const DEFAULT_RESTART_WHEN_IDLE_POLL_MS = 3_000;
const REQUIRED_CONSECUTIVE_IDLE_CHECKS = 2;

export interface RestartWhenIdleControllerOptions {
  readWaitableCount(): number;
  isBusySync(): boolean;
  isBusyAsync(): Promise<boolean>;
  onTrigger(options: { autoResume: boolean; restartTarget?: UpdateRestartTarget }): Promise<void>;
  onTriggerError?(error: unknown): void;
  subscribeActiveWorkChanged?(listener: () => void): () => void;
  refreshWaitableState?(): void | Promise<void>;
  now(): number;
  pollIntervalMs?: number;
}

interface ArmedState {
  autoResume: boolean;
  restartTarget?: UpdateRestartTarget | undefined;
  requestedAt: string;
  waitingCount: number;
  consecutiveIdleChecks: number;
  lastIdleCheckAtMs: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  unsubscribeActivity: (() => void) | null;
  triggering: boolean;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

/**
 * Coordinates "restart when idle" updates: listens to active work changes with a
 * 3-second fallback poll and triggers the update only after two consecutive
 * idle checks separated by at least one poll interval while no download/install
 * is in flight.
 */
export class RestartWhenIdleController {
  readonly #options: RestartWhenIdleControllerOptions;
  readonly #pollIntervalMs: number;
  #state: ArmedState | null = null;
  #disposed = false;

  constructor(options: RestartWhenIdleControllerOptions) {
    this.#options = options;
    this.#pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_RESTART_WHEN_IDLE_POLL_MS);
  }

  arm(options?: UpdateRestartWhenIdleParams): UpdateRestartWhenIdleState {
    if (this.#disposed) {
      throw new Error("Update coordinator has been disposed");
    }
    this.#clearState();
    const autoResume = options?.autoResume ?? true;
    const nowMs = this.#options.now();
    const waitingCount = this.#safeWaitableCount();
    const idleNow = waitingCount === 0 && !this.#options.isBusySync();
    const state: ArmedState = {
      autoResume,
      restartTarget: options?.restartTarget,
      requestedAt: new Date(nowMs).toISOString(),
      waitingCount,
      consecutiveIdleChecks: idleNow ? 1 : 0,
      lastIdleCheckAtMs: idleNow ? nowMs : null,
      timer: null,
      unsubscribeActivity: null,
      triggering: false,
    };
    this.#state = state;
    if (this.#options.subscribeActiveWorkChanged) {
      state.unsubscribeActivity = this.#options.subscribeActiveWorkChanged(() => {
        this.notifyActivityChanged();
      });
    }
    this.#schedulePoll(state, this.#pollIntervalMs);
    if (waitingCount > 0) this.#refreshWaitableState();
    return {
      waitingCount: state.waitingCount,
      autoResume: state.autoResume,
      requestedAt: state.requestedAt,
    };
  }

  cancel(): boolean {
    if (!this.#state) return false;
    this.#clearState();
    return true;
  }

  snapshot(): UpdateRestartWhenIdleState | null {
    const state = this.#state;
    if (!state) return null;
    state.waitingCount = this.#safeWaitableCount();
    return {
      waitingCount: state.waitingCount,
      autoResume: state.autoResume,
      requestedAt: state.requestedAt,
    };
  }

  notifyActivityChanged(): void {
    const state = this.#state;
    if (this.#disposed || !state || state.triggering) return;
    const waitingCount = this.#safeWaitableCount();
    state.waitingCount = waitingCount;
    if (waitingCount > 0 || this.#options.isBusySync()) {
      state.consecutiveIdleChecks = 0;
      state.lastIdleCheckAtMs = null;
      if (state.timer === null) {
        this.#schedulePoll(state, this.#pollIntervalMs);
      }
      return;
    }
    const nowMs = this.#options.now();
    if (state.consecutiveIdleChecks === 0) {
      state.consecutiveIdleChecks = 1;
      state.lastIdleCheckAtMs = nowMs;
      this.#schedulePoll(state, this.#pollIntervalMs);
      return;
    }
    const elapsedMs =
      state.lastIdleCheckAtMs === null ? this.#pollIntervalMs : nowMs - state.lastIdleCheckAtMs;
    if (elapsedMs >= this.#pollIntervalMs) {
      state.consecutiveIdleChecks += 1;
      state.lastIdleCheckAtMs = nowMs;
      if (state.consecutiveIdleChecks >= REQUIRED_CONSECUTIVE_IDLE_CHECKS) {
        void this.#attemptTrigger(state);
      }
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearState();
  }

  #safeWaitableCount(): number {
    const raw = this.#options.readWaitableCount();
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }

  #clearState(): void {
    const state = this.#state;
    if (!state) return;
    this.#state = null;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (state.unsubscribeActivity) {
      const unsubscribe = state.unsubscribeActivity;
      state.unsubscribeActivity = null;
      try {
        unsubscribe();
      } catch {
        // Ignore listener cleanup errors during cancellation or disposal.
      }
    }
  }

  #schedulePoll(state: ArmedState, delayMs: number): void {
    if (this.#disposed || this.#state !== state) return;
    if (state.timer !== null) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(
      () => {
        state.timer = null;
        this.#onPollTimer(state);
      },
      Math.max(1, delayMs),
    );
    unrefTimer(state.timer);
  }

  #refreshWaitableState(): void {
    if (!this.#options.refreshWaitableState) return;
    try {
      void Promise.resolve(this.#options.refreshWaitableState()).catch(() => undefined);
    } catch {
      // Ignore refresh failures; cached active state remains guarded until verified idle.
    }
  }

  #onPollTimer(state: ArmedState): void {
    if (this.#disposed || this.#state !== state || state.triggering) return;
    const waitingCount = this.#safeWaitableCount();
    state.waitingCount = waitingCount;
    if (waitingCount > 0 || this.#options.isBusySync()) {
      state.consecutiveIdleChecks = 0;
      state.lastIdleCheckAtMs = null;
      if (waitingCount > 0) this.#refreshWaitableState();
      this.#schedulePoll(state, this.#pollIntervalMs);
      return;
    }
    const nowMs = this.#options.now();
    if (state.consecutiveIdleChecks === 0) {
      state.consecutiveIdleChecks = 1;
      state.lastIdleCheckAtMs = nowMs;
      this.#schedulePoll(state, this.#pollIntervalMs);
      return;
    }
    const elapsedMs =
      state.lastIdleCheckAtMs === null ? this.#pollIntervalMs : nowMs - state.lastIdleCheckAtMs;
    if (elapsedMs < this.#pollIntervalMs) {
      this.#schedulePoll(state, this.#pollIntervalMs - elapsedMs);
      return;
    }
    state.consecutiveIdleChecks += 1;
    state.lastIdleCheckAtMs = nowMs;
    if (state.consecutiveIdleChecks >= REQUIRED_CONSECUTIVE_IDLE_CHECKS) {
      void this.#attemptTrigger(state);
    } else {
      this.#schedulePoll(state, this.#pollIntervalMs);
    }
  }

  async #attemptTrigger(state: ArmedState): Promise<void> {
    if (this.#disposed || this.#state !== state || state.triggering) return;
    state.triggering = true;
    const busyAsync = await this.#options.isBusyAsync().catch(() => false);
    if (this.#disposed || this.#state !== state) return;
    const waitingCount = this.#safeWaitableCount();
    if (busyAsync || waitingCount > 0 || this.#options.isBusySync()) {
      state.triggering = false;
      state.waitingCount = waitingCount;
      state.consecutiveIdleChecks = 0;
      state.lastIdleCheckAtMs = null;
      this.#schedulePoll(state, this.#pollIntervalMs);
      return;
    }
    const autoResume = state.autoResume;
    const restartTarget = state.restartTarget;
    this.#clearState();
    try {
      await this.#options.onTrigger({
        autoResume,
        ...(restartTarget !== undefined ? { restartTarget } : {}),
      });
    } catch (error) {
      this.#options.onTriggerError?.(error);
    }
  }
}
