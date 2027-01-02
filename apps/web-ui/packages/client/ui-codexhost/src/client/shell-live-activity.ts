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

export interface RefreshShellLiveActivityOptions {
  readonly forceResend?: boolean;
}

interface LastActiveTaskMeta {
  readonly title?: string;
  readonly sessionId?: string;
  readonly roomId?: string;
}

export class ShellLiveActivityTracker {
  readonly #bridge: Pick<ShellNotificationBridge, "getState" | "updateLiveActivity">;
  readonly #source: MobileForegroundSource;
  readonly #getCopy: (() => MobileForegroundCopy) | undefined;
  readonly #throttleMs: number;

  #disposed = false;
  #active: boolean | undefined;
  #systemEnabled: boolean | undefined;
  #pendingCompletion: ShellLiveActivityState | undefined;
  #lastActiveTask: LastActiveTaskMeta | undefined;
  #lastEmittedAt = 0;
  #lastSerialized: string | undefined;
  #inFlightSerialized: string | undefined;
  #emitSeq = 0;
  #throttleTimer: ReturnType<typeof setTimeout> | undefined;
  #settingsRequest = 0;

  constructor(options: ShellLiveActivityOptions) {
    this.#bridge = options.bridge;
    this.#source = options.source;
    this.#getCopy = options.getCopy;
    this.#throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
  }

  async refreshSettings(options: RefreshShellLiveActivityOptions = {}): Promise<void> {
    if (this.#disposed || this.#bridge.updateLiveActivity === undefined) return;
    if (options.forceResend === true) {
      this.#lastSerialized = undefined;
      this.#inFlightSerialized = undefined;
    }
    const request = ++this.#settingsRequest;
    const state = await this.#bridge.getState().catch(() => undefined);
    if (this.#disposed || state === undefined || request !== this.#settingsRequest) return;
    const nextActive = state.liveActivitySupported === true && state.liveActivityEnabled !== false;
    const systemEnabled = state.liveActivitySystemEnabled === true;
    const systemTurnedOn = systemEnabled && this.#systemEnabled !== true;
    const turnedOn =
      nextActive &&
      systemEnabled &&
      (this.#active !== true || systemTurnedOn || options.forceResend === true);
    this.#active = nextActive;
    this.#systemEnabled = systemEnabled;
    if (turnedOn) {
      this.#lastSerialized = undefined;
      this.#inFlightSerialized = undefined;
      this.emitNow();
    } else if (!nextActive || !systemEnabled) {
      this.#lastSerialized = undefined;
      this.#inFlightSerialized = undefined;
      if (!nextActive) {
        this.#pendingCompletion = undefined;
        this.#lastActiveTask = undefined;
      }
    }
  }

  readonly scheduleSync = (): void => {
    if (this.#disposed || this.#active !== true || this.#systemEnabled !== true) return;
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
    if (
      this.#disposed ||
      this.#active !== true ||
      this.#systemEnabled !== true ||
      this.#bridge.updateLiveActivity === undefined
    ) {
      return;
    }
    const { state, active } = computeMobileForegroundState(
      this.#source,
      this.#lastActiveTask !== undefined,
      this.#getCopy?.(),
    );
    if (active) {
      this.#pendingCompletion = undefined;
      this.#lastActiveTask = {
        ...(state.title !== undefined ? { title: state.title } : {}),
        ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
        ...(state.roomId !== undefined ? { roomId: state.roomId } : {}),
      };
    }

    const fallback = state.phase === "completed" ? this.#lastActiveTask : undefined;
    const title = state.title ?? fallback?.title;
    const sessionId = state.sessionId ?? fallback?.sessionId;
    const roomId = state.roomId ?? fallback?.roomId;

    const payload: ShellLiveActivityState = this.#pendingCompletion ?? {
      phase: state.phase,
      runningCount: state.runningCount,
      pendingCount: state.pendingCount,
      ...(title !== undefined ? { title } : {}),
      ...(state.subtitle !== undefined ? { subtitle: state.subtitle } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(roomId !== undefined ? { roomId } : {}),
    };
    if (payload.phase === "completed") this.#pendingCompletion = payload;
    const serialized = JSON.stringify(payload);
    if (serialized === (this.#inFlightSerialized ?? this.#lastSerialized)) return;
    const seq = ++this.#emitSeq;
    this.#inFlightSerialized = serialized;
    this.#lastEmittedAt = Date.now();
    void this.#bridge.updateLiveActivity(payload).then(
      () => {
        if (this.#disposed || this.#emitSeq !== seq) return;
        if (payload === this.#pendingCompletion) {
          this.#pendingCompletion = undefined;
          this.#lastActiveTask = undefined;
        }
        this.#lastSerialized = serialized;
        this.#inFlightSerialized = undefined;
      },
      () => {
        if (this.#disposed || this.#emitSeq !== seq) return;
        this.#lastSerialized = undefined;
        this.#inFlightSerialized = undefined;
      },
    );
  };

  dispose(): void {
    this.#disposed = true;
    this.#pendingCompletion = undefined;
    this.#lastActiveTask = undefined;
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

export function refreshShellLiveActivitySettings(options?: RefreshShellLiveActivityOptions): void {
  void activeTracker?.refreshSettings(options);
}
