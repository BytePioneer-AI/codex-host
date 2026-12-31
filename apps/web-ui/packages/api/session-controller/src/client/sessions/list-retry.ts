import type { RemoteFailure } from "@deepseek-ai/dsh-typert-protocol";

export const INITIAL_LIST_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
export const RECOVERY_THROTTLE_MS = 1_500;

const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);
const TRANSIENT_REMOTE_CODES: ReadonlySet<string> = new Set([
  "gateway/service-unavailable",
  "gateway/invocation-unavailable",
  "gateway/context-unavailable",
  "gateway/lookup-unavailable",
]);
const HTTP_STATUS_PATTERN = /\bHTTP\s+(\d{3})\b/i;
const TRANSIENT_MESSAGE_PATTERN =
  /\b(transport failure|failed to fetch|load failed|networkerror|network error|timeout|timed out|econnreset|econnrefused|etimedout|offline|502|503|504)\b/i;

/** Classify transient transport/gateway failures eligible for initial catalog auto-retry. */
export function isTransientSessionListError(error: RemoteFailure): boolean {
  if (error.code === "gateway/cancelled") return false;
  const statusMatch = HTTP_STATUS_PATTERN.exec(error.message);
  if (statusMatch?.[1] !== undefined) {
    return TRANSIENT_HTTP_STATUSES.has(Number(statusMatch[1]));
  }
  if (TRANSIENT_REMOTE_CODES.has(error.code)) return true;
  if (error.code === "gateway/internal") {
    const details = error.details as { readonly carrierFailure?: unknown } | undefined;
    if (details?.carrierFailure === true) return true;
    return TRANSIENT_MESSAGE_PATTERN.test(error.message);
  }
  return false;
}

export interface InitialListRetryHost {
  readonly isDisposed: () => boolean;
  readonly canAutoRetry: () => boolean;
  readonly canRecover: () => boolean;
  readonly triggerRetry: () => void;
}

/** Bounded exponential-backoff retry and foreground/online recovery for initial session/list pulls. */
export class InitialListRetryController {
  private attempts = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastRecoveryAt = Number.NEGATIVE_INFINITY;
  private readonly stopListeners: (() => void) | undefined;

  constructor(private readonly host: InitialListRetryHost) {
    const cleanups: Array<() => void> = [];
    const onRecover = (): void => {
      if (this.host.isDisposed() || !this.host.canRecover()) return;
      const now = Date.now();
      if (now - this.lastRecoveryAt < RECOVERY_THROTTLE_MS) return;
      this.lastRecoveryAt = now;
      this.cancelTimer();
      this.host.triggerRetry();
    };
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      const onVisibilityChange = (): void => {
        if (document.visibilityState === "visible") onRecover();
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      cleanups.push(() => document.removeEventListener("visibilitychange", onVisibilityChange));
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", onRecover);
      cleanups.push(() => window.removeEventListener("online", onRecover));
    }
    if (cleanups.length > 0) {
      this.stopListeners = () => {
        for (const cleanup of cleanups) cleanup();
      };
    }
  }

  cancelTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  reset(): void {
    this.cancelTimer();
    this.attempts = 0;
  }

  scheduleAfterFailure(error: RemoteFailure): boolean {
    if (
      this.host.isDisposed() ||
      !this.host.canAutoRetry() ||
      !isTransientSessionListError(error)
    ) {
      return false;
    }
    const delay = INITIAL_LIST_RETRY_DELAYS_MS[this.attempts];
    if (delay === undefined) return false;
    this.attempts += 1;
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.host.isDisposed() && this.host.canAutoRetry()) {
        this.host.triggerRetry();
      }
    }, delay);
    return true;
  }

  dispose(): void {
    this.reset();
    this.stopListeners?.();
  }
}
