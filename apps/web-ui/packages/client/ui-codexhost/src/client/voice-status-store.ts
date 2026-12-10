/** Lightweight voice status cache, tray layout store, and hooks shared by eager triggers and lazy voice UI. */
import { useCallback, useSyncExternalStore } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { VoiceInput, VoiceInputState } from "./voice-input.ts";
import { voiceApi } from "./api.ts";
import { en as importEn, type ImportLocaleKey } from "./locales.ts";
import { settingsOpenStore } from "./settings-open-store.ts";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
/** Keycaps for the start/finish shortcut handled in index.ts. */
export const VOICE_SHORTCUT_KEYS = isMac ? ["⌘", "⇧", "Space"] : ["Ctrl", "Shift", "Space"];

const VOICE_VISIBILITY_REFRESH_THROTTLE_MS = 30_000;

export interface CachedVoiceStatus {
  readonly available: boolean;
  readonly audioFormat: "native" | "wav";
}

const INITIAL_VOICE_STATUS: CachedVoiceStatus = {
  available: false,
  audioFormat: "native",
};

let cachedVoiceStatus: CachedVoiceStatus = INITIAL_VOICE_STATUS;
let voiceStatusFetchedAt = 0;
let voiceStatusRevision = 0;
let voiceStatusInFlight: Promise<void> | null = null;
let voiceStatusWatchDispose: (() => void) | null = null;
let voiceStatusWatchRetainers = 0;
const voiceStatusSubscribers = new Set<() => void>();

function publishCachedVoiceStatus(next: CachedVoiceStatus, fetchedAt: number): void {
  voiceStatusFetchedAt = fetchedAt;
  if (
    next.available === cachedVoiceStatus.available &&
    next.audioFormat === cachedVoiceStatus.audioFormat
  ) {
    return;
  }
  cachedVoiceStatus = next;
  for (const listener of [...voiceStatusSubscribers]) listener();
}

export function refreshCachedVoiceStatus(options?: { readonly force?: boolean }): Promise<void> {
  if (voiceStatusInFlight !== null && !options?.force) return voiceStatusInFlight;
  const request = ++voiceStatusRevision;
  const run = voiceApi
    .status()
    .then(
      (status) => {
        if (request !== voiceStatusRevision) return;
        publishCachedVoiceStatus(
          {
            available: status.available,
            audioFormat: status.audioFormat ?? "native",
          },
          Date.now(),
        );
      },
      () => {
        if (request !== voiceStatusRevision) return;
        publishCachedVoiceStatus(
          {
            available: false,
            audioFormat: "native",
          },
          Date.now(),
        );
      },
    )
    .finally(() => {
      if (voiceStatusInFlight === run) voiceStatusInFlight = null;
    });
  voiceStatusInFlight = run;
  return run;
}

function ensureVoiceStatusWatchers(): void {
  if (voiceStatusWatchDispose !== null || typeof document === "undefined") return;
  let prevSettingsOpen = settingsOpenStore.getSnapshot();
  const unsubscribeStatus = voiceApi.subscribeStatusChange(() => {
    void refreshCachedVoiceStatus({ force: true });
  });
  const unsubscribeSettings = settingsOpenStore.subscribe(() => {
    const nextOpen = settingsOpenStore.getSnapshot();
    const wasOpen = prevSettingsOpen;
    prevSettingsOpen = nextOpen;
    if (wasOpen && !nextOpen && document.visibilityState === "visible") {
      void refreshCachedVoiceStatus({ force: true });
    }
  });
  const onVisibilityChange = (): void => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - voiceStatusFetchedAt >= VOICE_VISIBILITY_REFRESH_THROTTLE_MS) {
      void refreshCachedVoiceStatus();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  voiceStatusWatchDispose = () => {
    unsubscribeStatus();
    unsubscribeSettings();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    voiceStatusWatchDispose = null;
  };
}

function maybeDisposeVoiceStatusWatchers(): void {
  if (voiceStatusWatchRetainers === 0 && voiceStatusSubscribers.size === 0) {
    voiceStatusWatchDispose?.();
  }
}

/** Keep module-level voice status watchers active for the plugin scope lifetime. */
export function retainVoiceStatusWatchers(): () => void {
  voiceStatusWatchRetainers += 1;
  ensureVoiceStatusWatchers();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    voiceStatusWatchRetainers = Math.max(0, voiceStatusWatchRetainers - 1);
    maybeDisposeVoiceStatusWatchers();
  };
}

export function subscribeCachedVoiceStatus(listener: () => void): () => void {
  ensureVoiceStatusWatchers();
  voiceStatusSubscribers.add(listener);
  if (voiceStatusFetchedAt === 0) {
    void refreshCachedVoiceStatus();
  }
  return () => {
    voiceStatusSubscribers.delete(listener);
    maybeDisposeVoiceStatusWatchers();
  };
}

export function getCachedVoiceStatusSnapshot(): CachedVoiceStatus {
  return cachedVoiceStatus;
}

/** Fallback translator when a host surface passes `voice` without a bound `codexhostImport` locale. */
export const fallbackVoiceTranslate = ((
  key: ImportLocaleKey,
  params?: Record<string, string | number>,
): string => {
  const template = importEn[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/gu, (_, name: string) =>
    params[name] !== undefined ? String(params[name]) : `{${name}}`,
  );
}) as TranslateNS<"codexhostImport">;

/** Reset module-level voice status cache (for unit tests). */
export function resetCachedVoiceStatusForTest(): void {
  voiceStatusRevision += 1;
  voiceStatusInFlight = null;
  voiceStatusWatchRetainers = 0;
  voiceStatusWatchDispose?.();
  voiceStatusFetchedAt = 0;
  cachedVoiceStatus = INITIAL_VOICE_STATUS;
}

export function useVoiceState(voice: VoiceInput, sessionId: string): VoiceInputState {
  const subscribe = useCallback(
    (listener: () => void) => voice.subscribe(sessionId, listener),
    [voice, sessionId],
  );
  const getSnapshot = useCallback(() => voice.getSnapshot(sessionId), [voice, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useCachedVoiceStatus(): CachedVoiceStatus {
  return useSyncExternalStore(
    subscribeCachedVoiceStatus,
    getCachedVoiceStatusSnapshot,
    getCachedVoiceStatusSnapshot,
  );
}

/**
 * Per-session recorder layout measured by each toolbar entry. Inline keeps the
 * bar beside the microphone; stacked hands the recorder to the toolbar activity strip.
 */
export class VoiceTray {
  private readonly stacked = new Map<string, boolean>();
  private readonly listeners = new Map<string, Set<() => void>>();

  subscribe(sessionId: string, listener: () => void): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(sessionId);
    };
  }

  getSnapshot(sessionId: string): boolean {
    return this.stacked.get(sessionId) ?? false;
  }

  set(sessionId: string, stacked: boolean): void {
    if ((this.stacked.get(sessionId) ?? false) === stacked) return;
    if (stacked) this.stacked.set(sessionId, true);
    else this.stacked.delete(sessionId);
    const set = this.listeners.get(sessionId);
    if (!set) return;
    for (const listener of [...set]) listener();
  }

  delete(sessionId: string): void {
    if (!this.stacked.delete(sessionId)) return;
    const set = this.listeners.get(sessionId);
    if (!set) return;
    for (const listener of [...set]) listener();
  }
}

export function useVoiceTray(tray: VoiceTray, sessionId: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => tray.subscribe(sessionId, listener),
    [tray, sessionId],
  );
  const getSnapshot = useCallback(() => tray.getSnapshot(sessionId), [tray, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function isVoicePhaseLive(phase: VoiceInputState["phase"]): boolean {
  return phase === "permission" || phase === "recording" || phase === "transcribing";
}

export const isVoiceLive = (state: VoiceInputState): boolean => isVoicePhaseLive(state.phase);

/** Primary send/Enter action override active while voice capture or transcription is live. */
export interface VoicePrimaryAction {
  readonly disabled: boolean;
  run(): void;
}

/**
 * Shared primary-action rule for both ordinary and group composers while voice
 * input is live (`permission`, `recording`, or `transcribing`): recording sends
 * after transcription completes; permission and transcribing block premature send.
 */
export function resolveVoicePrimaryAction(
  voice: VoiceInput | undefined,
  targetId: string,
  phase: VoiceInputState["phase"] = voice?.getSnapshot(targetId).phase ?? "idle",
): VoicePrimaryAction | undefined {
  if (voice === undefined || !isVoicePhaseLive(phase)) return undefined;
  return {
    disabled: phase !== "recording",
    run: () => {
      voice.send(targetId);
    },
  };
}
