/**
 * Native macOS Live Activity state tracker for the Electron desktop shell.
 *
 * Reuses `computeMobileForegroundState` from the iOS bridge so macOS 27.3+
 * Live Activities mirror iOS task phase, running/pending counts, and titles.
 */

import {
  computeMobileForegroundState,
  type MobileForegroundCopy,
  type MobileForegroundSource,
} from "./mobile-notifications-bridge.ts";
import type { ShellLiveActivityState, ShellNotificationBridge } from "./shell-notifications.ts";

const DEFAULT_THROTTLE_MS = 300;

export interface ShellLiveActivityOptions {
  readonly bridge: Pick<ShellNotificationBridge, "getState" | "updateLiveActivity">;
  readonly source: MobileForegroundSource;
  readonly getCopy?: () => MobileForegroundCopy;
  readonly subscribeLocale?: (listener: () => void) => () => void;
  readonly throttleMs?: number;
}

export class ShellLiveActivityTracker {
  readonly #bridge: Pick<ShellNotificationBridge, "getState" | "updateLiveActivity">;
  readonly #source: MobileForegroundSource;
  readonly #getCopy: (() => MobileForegroundCopy) | undefined;
  readonly #throttleMs: number;

  #disposed = false;
  #active: boolean | undefined;
  #wasTaskActive = false;
  #lastEmittedAt = 0;
  #lastSerialized: string | undefined;
  #throttleTimer: ReturnType<typeof setTimeout> | undefined;
  #settingsRequest = 0;

  constructor(options: ShellLiveActivityOptions) {
    this.#bridge = options.bridge;
    this.#source = options.source;
    this.#getCopy = options.getCopy;
    this.#throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  }

  async refreshSettings(): Promise<void> {
    if (this.#disposed || this.#bridge.updateLiveActivity === undefined) return;
    const request = ++this.#settingsRequest;
    const state = await this.#bridge.getState().catch(() => undefined);
    if (this.#disposed || state === undefined || request !== this.#settingsRequest) return;
    const nextActive = state.liveActivitySupported === true && state.liveActivityEnabled !== false;
    const turnedOn = nextActive && this.#active !== true;
    this.#active = nextActive;
    if (turnedOn) {
      this.#lastSerialized = undefined;
      this.emitNow();
    } else if (!nextActive) {
      this.#lastSerialized = undefined;
      this.#wasTaskActive = false;
    }
  }

  readonly scheduleSync = (): void => {
    if (this.#disposed || this.#active !== true) return;
    const elapsed = Date.now() - this.#lastEmittedAt;
    if (this.#throttleMs <= 0 || elapsed >= this.#throttleMs) {
      this.clearTimer();
      this.emitNow();
      return;
    }
    if (this.#throttleTimer !== undefined) return;
    this.#throttleTimer = setTimeout(() => {
      this.#throttleTimer = undefined;
      this.emitNow();
    }, this.#throttleMs - elapsed);
  };

  readonly emitNow = (): void => {
    if (this.#disposed || this.#active !== true || this.#bridge.updateLiveActivity === undefined) {
      return;
    }
    const { state, active } = computeMobileForegroundState(
      this.#source,
      this.#wasTaskActive,
      this.#getCopy?.(),
    );
    this.#wasTaskActive = active;
    const payload: ShellLiveActivityState = {
      phase: state.phase,
      runningCount: state.runningCount,
      pendingCount: state.pendingCount,
      ...(state.title !== undefined ? { title: state.title } : {}),
      ...(state.subtitle !== undefined ? { subtitle: state.subtitle } : {}),
      ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
      ...(state.roomId !== undefined ? { roomId: state.roomId } : {}),
    };
    const serialized = JSON.stringify(payload);
    if (serialized === this.#lastSerialized) return;
    this.#lastSerialized = serialized;
    this.#lastEmittedAt = Date.now();
    void this.#bridge.updateLiveActivity(payload).catch(() => undefined);
  };

  dispose(): void {
    this.#disposed = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.#throttleTimer !== undefined) {
      clearTimeout(this.#throttleTimer);
      this.#throttleTimer = undefined;
    }
  }
}

let activeTracker: ShellLiveActivityTracker | undefined;

export function startShellLiveActivity(options: ShellLiveActivityOptions): () => void {
  activeTracker?.dispose();
  const tracker = new ShellLiveActivityTracker(options);
  activeTracker = tracker;
  const unsubscribeSource = options.source.subscribe(tracker.scheduleSync);
  const unsubscribeLocale = options.subscribeLocale?.(tracker.emitNow);
  void tracker.refreshSettings();
  return () => {
    unsubscribeLocale?.();
    unsubscribeSource();
    tracker.dispose();
    if (activeTracker === tracker) activeTracker = undefined;
  };
}

export function refreshShellLiveActivitySettings(): void {
  void activeTracker?.refreshSettings();
}
