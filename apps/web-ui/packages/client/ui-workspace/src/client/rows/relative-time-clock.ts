import { useEffect, useState, useSyncExternalStore } from "react";

/** Relative-time tick cadence shared by leaf timestamp renderers. */
export const RELATIVE_TIME_TICK_MS = 30_000;

const WINDOW_HIDDEN_ATTR = "data-codexhost-window-hidden";
const SHELL_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-change";

export class SharedRelativeTimeClock {
  private currentNow = Date.now();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private visibilityCleanup: (() => void) | undefined;

  getSnapshot = (): number => this.currentNow;

  subscribe = (listener: () => void): (() => void) => {
    const wasEmpty = this.listeners.size === 0;
    this.listeners.add(listener);
    if (wasEmpty) {
      this.currentNow = Date.now();
      this.attach();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.detach();
      }
    };
  };

  private isPaused(): boolean {
    if (typeof document === "undefined") return false;
    return document.hidden || document.documentElement?.hasAttribute(WINDOW_HIDDEN_ATTR) === true;
  }

  private emit(): void {
    this.currentNow = Date.now();
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private startTimer(): void {
    if (this.timer !== undefined || typeof window === "undefined" || this.isPaused()) return;
    this.timer = window.setInterval(() => {
      if (this.isPaused()) {
        this.stopTimer();
        return;
      }
      this.emit();
    }, RELATIVE_TIME_TICK_MS);
  }

  private stopTimer(): void {
    if (this.timer !== undefined && typeof window !== "undefined") {
      window.clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private attach(): void {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const syncVisibility = (): void => {
      if (this.isPaused()) {
        this.stopTimer();
      } else {
        this.emit();
        this.startTimer();
      }
    };
    document.addEventListener("visibilitychange", syncVisibility);
    window.addEventListener(SHELL_WINDOW_HIDDEN_EVENT, syncVisibility);
    this.visibilityCleanup = () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      window.removeEventListener(SHELL_WINDOW_HIDDEN_EVENT, syncVisibility);
    };
    this.startTimer();
  }

  private detach(): void {
    this.stopTimer();
    this.visibilityCleanup?.();
    this.visibilityCleanup = undefined;
  }
}

const sharedClock = new SharedRelativeTimeClock();

const noopUnsubscribe = (): void => {};
const noopSubscribe = (): (() => void) => noopUnsubscribe;

/**
 * Subscribe a leaf component to a formatted relative-time string using the shared
 * 30s clock. React skips re-rendering whenever the formatted label is unchanged.
 */
export function useRelativeTimeText(format: (now: number) => string, suppliedNow?: number): string {
  const subscribe = suppliedNow === undefined ? sharedClock.subscribe : noopSubscribe;
  const getSnapshot = () => format(suppliedNow ?? sharedClock.getSnapshot());
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useRelativeTimeNow(intervalMs = RELATIVE_TIME_TICK_MS, enabled = true): number {
  const useShared = enabled && intervalMs === RELATIVE_TIME_TICK_MS;
  const sharedNow = useSyncExternalStore(
    useShared ? sharedClock.subscribe : noopSubscribe,
    sharedClock.getSnapshot,
    sharedClock.getSnapshot,
  );
  const [customNow, setCustomNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled || useShared) return;
    const id = window.setInterval(() => {
      setCustomNow(Date.now());
    }, intervalMs);
    return () => {
      window.clearInterval(id);
    };
  }, [enabled, intervalMs, useShared]);
  return useShared ? sharedNow : customNow;
}
