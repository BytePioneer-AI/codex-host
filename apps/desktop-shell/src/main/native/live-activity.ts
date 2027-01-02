/**
 * Native macOS Live Activity lifecycle controller (macOS 27.3+ ActivityKit).
 *
 * Mirrors the iOS `LiveActivityManager` snapshot sanitization, `runningStartedAt`
 * continuity, deduplication, and terminal auto-dismiss semantics while degrading
 * to a no-op on macOS < 27.3 or non-macOS platforms.
 *
 * Operations are serialized so concurrent updates never race past deduplication,
 * and deduplication/active tracking is committed only after native sync succeeds
 * so transient ActivityKit failures can be retried cleanly.
 */

import os from "node:os";

import type { LiveActivityPhase, LiveActivityStatePayload } from "../../shared/contracts.js";
import type { MacosBridge, MacosLiveActivityPayload } from "./macos-bridge.js";

const MAX_TITLE_CHARS = 120;
const MAX_SUBTITLE_CHARS = 160;
const MAX_ID_CHARS = 256;
const VALID_PHASES = new Set<LiveActivityPhase>([
  "idle",
  "running",
  "needs_you",
  "completed",
  "error",
]);

function truncate(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const chars = Array.from(trimmed);
  return chars.length <= maxChars ? chars.join("") : chars.slice(0, maxChars).join("");
}

function clampNonNegativeInt(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Math.floor(raw), 1_000_000);
}

export function normalizeLiveActivityPhase(raw: unknown): LiveActivityPhase {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase() as LiveActivityPhase;
    if (VALID_PHASES.has(normalized)) return normalized;
  }
  return "idle";
}

export function resolveRunningStartedAt(params: {
  previousHostId: string | null;
  previousPhase: LiveActivityPhase | null;
  previousSessionId: string | null;
  previousRoomId: string | null;
  previousRunningStartedAt: number | null;
  hostId: string;
  phase: LiveActivityPhase;
  sessionId: string;
  roomId: string;
  nowSeconds: number;
}): number {
  if (params.phase !== "running") return 0;
  if (
    params.previousHostId === params.hostId &&
    params.previousPhase === "running" &&
    params.previousSessionId === params.sessionId &&
    params.previousRoomId === params.roomId &&
    params.previousRunningStartedAt !== null &&
    params.previousRunningStartedAt > 0
  ) {
    return params.previousRunningStartedAt;
  }
  return Math.max(1, Math.floor(params.nowSeconds));
}

export interface LiveActivityBackend {
  readonly supported: boolean;
  areSystemActivitiesEnabled(): boolean;
  sync(payload: MacosLiveActivityPayload): Promise<void>;
  endAll(immediate?: boolean): Promise<void>;
}

export function createMacosLiveActivityBackend(bridge: MacosBridge): LiveActivityBackend {
  return {
    get supported() {
      return bridge.isLiveActivitySupported();
    },
    areSystemActivitiesEnabled() {
      return bridge.areLiveActivitiesEnabled();
    },
    sync(payload) {
      return bridge.syncLiveActivity(payload);
    },
    endAll(immediate = true) {
      return bridge.endAllLiveActivities(immediate);
    },
  };
}

export function createUnsupportedLiveActivityBackend(): LiveActivityBackend {
  return {
    supported: false,
    areSystemActivitiesEnabled: () => false,
    sync: async () => {},
    endAll: async () => {},
  };
}

export interface LiveActivityControllerDeps {
  backend: LiveActivityBackend;
  defaultHostName?: () => string;
  nowSeconds?: () => number;
}

export interface LiveActivityController {
  readonly supported: boolean;
  areSystemActivitiesEnabled(): boolean;
  sync(state: LiveActivityStatePayload, enabled: boolean): Promise<void>;
  endAll(immediate?: boolean): Promise<void>;
  dispose(): void;
}

interface RunningContext {
  hostId: string;
  phase: LiveActivityPhase;
  sessionId: string;
  roomId: string;
  runningStartedAt: number;
}

function defaultLocalHostName(): string {
  try {
    const name = os
      .hostname()
      .replace(/\.local$/iu, "")
      .trim();
    return name.length > 0 ? name : "CodexHost";
  } catch {
    return "CodexHost";
  }
}

export function createLiveActivityController(
  deps: LiveActivityControllerDeps,
): LiveActivityController {
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const resolveHostName = deps.defaultHostName ?? defaultLocalHostName;

  let lastSyncedKey: string | null = null;
  let hasActiveActivity = false;
  let mayHaveNativeActivity = false;
  let preserveTerminalCard = false;
  let runningContext: RunningContext | null = null;
  let disposed = false;
  let opChain: Promise<void> = Promise.resolve();

  const resetTracking = () => {
    lastSyncedKey = null;
    hasActiveActivity = false;
    mayHaveNativeActivity = false;
    preserveTerminalCard = false;
    runningContext = null;
  };

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = opChain.then(work, work);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  return {
    get supported() {
      return deps.backend.supported;
    },

    areSystemActivitiesEnabled() {
      if (!deps.backend.supported) return false;
      return deps.backend.areSystemActivitiesEnabled();
    },

    sync(rawState, enabled) {
      return enqueue(async () => {
        if (disposed || !deps.backend.supported) return;

        if (!enabled || !deps.backend.areSystemActivitiesEnabled()) {
          if (hasActiveActivity || mayHaveNativeActivity) {
            await deps.backend.endAll(true);
            resetTracking();
          }
          return;
        }

        const phase = normalizeLiveActivityPhase(rawState?.phase);
        const hostId = truncate(rawState?.hostId, MAX_ID_CHARS) || "local";
        const hostName = truncate(rawState?.hostName, MAX_TITLE_CHARS) || resolveHostName();
        const sessionId = truncate(rawState?.sessionId, MAX_ID_CHARS);
        const roomId = truncate(rawState?.roomId, MAX_ID_CHARS);
        const title = truncate(rawState?.title, MAX_TITLE_CHARS) || hostName;
        const subtitle = truncate(rawState?.subtitle, MAX_SUBTITLE_CHARS);
        const runningCount = clampNonNegativeInt(rawState?.runningCount);
        const pendingCount = clampNonNegativeInt(rawState?.pendingCount);
        const updatedAt = Math.max(1, Math.floor(nowSeconds()));

        if (phase === "idle") {
          if (preserveTerminalCard) return;
          if (hasActiveActivity || mayHaveNativeActivity) {
            await deps.backend.endAll(true);
          }
          resetTracking();
          return;
        }

        if (phase === "completed" || phase === "error") {
          if (!hasActiveActivity && !mayHaveNativeActivity) {
            runningContext = null;
            lastSyncedKey = null;
            return;
          }
          const terminalKey = [
            hostId,
            hostName,
            phase,
            title,
            subtitle,
            String(runningCount),
            String(pendingCount),
            sessionId,
            roomId,
          ].join("|");
          if (lastSyncedKey === terminalKey) return;
          await deps.backend.sync({
            hostId,
            hostName,
            phase,
            title,
            subtitle,
            runningCount,
            pendingCount,
            sessionId,
            roomId,
            updatedAt,
            runningStartedAt: 0,
          });
          runningContext = null;
          lastSyncedKey = terminalKey;
          hasActiveActivity = false;
          preserveTerminalCard = true;
          return;
        }

        const runningStartedAt = resolveRunningStartedAt({
          previousHostId: runningContext?.hostId ?? null,
          previousPhase: runningContext?.phase ?? null,
          previousSessionId: runningContext?.sessionId ?? null,
          previousRoomId: runningContext?.roomId ?? null,
          previousRunningStartedAt: runningContext?.runningStartedAt ?? null,
          hostId,
          phase,
          sessionId,
          roomId,
          nowSeconds: updatedAt,
        });

        const dedupeKey = [
          hostId,
          hostName,
          phase,
          title,
          subtitle,
          String(runningCount),
          String(pendingCount),
          sessionId,
          roomId,
          String(runningStartedAt),
        ].join("|");

        if (lastSyncedKey === dedupeKey && hasActiveActivity) {
          return;
        }

        // A bridge timeout does not cancel the submitted ActivityKit task.
        mayHaveNativeActivity = true;
        preserveTerminalCard = false;
        await deps.backend.sync({
          hostId,
          hostName,
          phase,
          title,
          subtitle,
          runningCount,
          pendingCount,
          sessionId,
          roomId,
          updatedAt,
          runningStartedAt,
        });

        if (disposed) return;
        runningContext = {
          hostId,
          phase,
          sessionId,
          roomId,
          runningStartedAt,
        };
        lastSyncedKey = dedupeKey;
        hasActiveActivity = true;
      });
    },

    endAll(immediate = true) {
      return enqueue(async () => {
        if (!deps.backend.supported) {
          resetTracking();
          return;
        }
        await deps.backend.endAll(immediate);
        resetTracking();
      });
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if ((hasActiveActivity || mayHaveNativeActivity) && deps.backend.supported) {
        void deps.backend.endAll(true).then(resetTracking, () => {});
      }
    },
  };
}
