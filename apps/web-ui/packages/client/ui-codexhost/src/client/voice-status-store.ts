/** Lightweight voice status cache, tray layout store, and hooks shared by eager triggers and lazy voice UI. */
import { useCallback, useSyncExternalStore } from "react";
import type { VoiceAudioFormat } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { VoiceComposerActions, VoiceInputState } from "./voice-input.ts";
import { voiceApi } from "./api.ts";
import type { ImportLocaleKey } from "./locales.ts";
import { settingsOpenStore } from "./settings-open-store.ts";

export const GROUP_VOICE_KEY_PREFIX = "group:";

export function groupVoiceKey(roomId: string): string {
  return `${GROUP_VOICE_KEY_PREFIX}${roomId}`;
}

export function roomIdFromGroupVoiceKey(key: string): string | undefined {
  return key.startsWith(GROUP_VOICE_KEY_PREFIX)
    ? key.slice(GROUP_VOICE_KEY_PREFIX.length)
    : undefined;
}

export const SIDE_CHAT_VOICE_KEY_PREFIX = "sidechat:";

/** Synthetic voice coordinator key for one Side Chat create or reply composer. */
export function sideChatVoiceKey(parentId: string, childId?: string): string {
  const parent = `${SIDE_CHAT_VOICE_KEY_PREFIX}${encodeURIComponent(parentId)}`;
  return childId === undefined ? parent : `${parent}:${encodeURIComponent(childId)}`;
}

export function parentIdFromSideChatVoiceKey(key: string): string | undefined {
  if (!key.startsWith(SIDE_CHAT_VOICE_KEY_PREFIX)) return undefined;
  return decodeURIComponent(key.slice(SIDE_CHAT_VOICE_KEY_PREFIX.length).split(":", 1)[0]!);
}

export const IDLE_VOICE_STATE: VoiceInputState = Object.freeze({ phase: "idle", seconds: 0 });

/** Public voice coordinator contract shared by eager `VoiceInput` and lazy `LazyVoiceInput`. */
export interface VoiceInputLike {
  readonly getSnapshot: (sessionId: string) => VoiceInputState;
  readonly subscribe: (sessionId: string, listener: () => void) => () => void;
  setAudioFormat(format: VoiceAudioFormat): void;
  bind(
    sessionId: string,
    actions: VoiceComposerActions,
    locked?: boolean,
    available?: boolean,
  ): () => void;
  syncBinding(
    sessionId: string,
    actions: VoiceComposerActions,
    locked: boolean,
    available: boolean,
  ): void;
  resolveActiveSessionId(preferredSessionId?: string): string | undefined;
  pruneSessions(): void;
  start(sessionId: string): Promise<void>;
  stop(sessionId: string): void;
  toggle(sessionId: string): void;
  cancel(sessionId: string): void;
  undo(sessionId: string): void;
  rerecord(sessionId: string): void;
  send(sessionId: string): void;
  retry(sessionId: string): Promise<void>;
  insert(sessionId: string): void;
  discard(sessionId: string): void;
  dispose(): void;
  preload?: () => void;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
/** Keycaps for the start/finish shortcut handled in index.ts. */
export const VOICE_SHORTCUT_KEYS = isMac ? ["⌘", "⇧", "Space"] : ["Ctrl", "Shift", "Space"];

const VOICE_VISIBILITY_REFRESH_THROTTLE_MS = 30_000;
const VOICE_STATUS_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const;
const WINDOW_HIDDEN_ATTR = "data-codexhost-window-hidden";
const SHELL_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-change";

export interface CachedVoiceStatus {
  readonly available: boolean;
  readonly audioFormat: "native" | "wav";
  readonly hideInputButton?: boolean;
  /** False until the Host has answered a status request at least once. */
  readonly loaded: boolean;
}

const INITIAL_VOICE_STATUS: CachedVoiceStatus = {
  available: false,
  audioFormat: "native",
  loaded: false,
};

let cachedVoiceStatus: CachedVoiceStatus = INITIAL_VOICE_STATUS;
let voiceStatusFetchedAt = 0;
let voiceStatusRevision = 0;
let voiceStatusInFlight: Promise<boolean> | null = null;
let voiceStatusNeedsRetry = false;
let voiceStatusRetryAttempt = 0;
let voiceStatusRetryTimer: ReturnType<typeof setTimeout> | null = null;
let voiceStatusWatchDispose: (() => void) | null = null;
let voiceStatusWatchRetainers = 0;
const voiceStatusSubscribers = new Set<() => void>();

function hasActiveVoiceStatusObservers(): boolean {
  return voiceStatusWatchRetainers > 0 || voiceStatusSubscribers.size > 0;
}

function isVoiceStatusWindowVisible(): boolean {
  if (typeof document === "undefined") return true;
  return (
    document.visibilityState === "visible" &&
    document.documentElement?.hasAttribute(WINDOW_HIDDEN_ATTR) !== true
  );
}

function clearVoiceStatusRetryTimer(): void {
  if (voiceStatusRetryTimer !== null) {
    clearTimeout(voiceStatusRetryTimer);
    voiceStatusRetryTimer = null;
  }
}

function resetVoiceStatusRetryState(): void {
  clearVoiceStatusRetryTimer();
  voiceStatusNeedsRetry = false;
  voiceStatusRetryAttempt = 0;
}

function scheduleVoiceStatusRetry(): void {
  if (
    voiceStatusRetryTimer !== null ||
    !hasActiveVoiceStatusObservers() ||
    !isVoiceStatusWindowVisible() ||
    voiceStatusRetryAttempt >= VOICE_STATUS_RETRY_DELAYS_MS.length
  ) {
    return;
  }
  const delay = VOICE_STATUS_RETRY_DELAYS_MS[voiceStatusRetryAttempt]!;
  voiceStatusRetryAttempt += 1;
  voiceStatusRetryTimer = setTimeout(() => {
    voiceStatusRetryTimer = null;
    if (!hasActiveVoiceStatusObservers() || !isVoiceStatusWindowVisible()) return;
    void refreshCachedVoiceStatus();
  }, delay);
}

function publishCachedVoiceStatus(
  next: Omit<CachedVoiceStatus, "loaded">,
  fetchedAt: number,
): void {
  voiceStatusFetchedAt = fetchedAt;
  if (
    cachedVoiceStatus.loaded &&
    next.available === cachedVoiceStatus.available &&
    next.audioFormat === cachedVoiceStatus.audioFormat &&
    (next.hideInputButton === true) === (cachedVoiceStatus.hideInputButton === true)
  ) {
    return;
  }
  // The first successful publish always replaces the object so subscribers
  // re-render with `loaded: true`, even when the values match the initial state.
  cachedVoiceStatus = { ...next, loaded: true };
  for (const listener of [...voiceStatusSubscribers]) listener();
}

export function hasPendingVoiceStatusRetry(): boolean {
  return voiceStatusNeedsRetry;
}

export function refreshCachedVoiceStatus(options?: {
  readonly force?: boolean;
  readonly resetRetry?: boolean;
}): Promise<boolean> {
  if (options?.resetRetry && !options?.force) {
    voiceStatusRetryAttempt = 0;
  }
  if (voiceStatusInFlight !== null && !options?.force) return voiceStatusInFlight;
  clearVoiceStatusRetryTimer();
  if (options?.force) {
    voiceStatusNeedsRetry = false;
    voiceStatusRetryAttempt = 0;
  }
  const request = ++voiceStatusRevision;
  const run = voiceApi
    .status()
    .then(
      (status) => {
        if (request !== voiceStatusRevision) return false;
        resetVoiceStatusRetryState();
        publishCachedVoiceStatus(
          {
            available: status.available,
            audioFormat: status.audioFormat ?? "native",
            ...(status.hideInputButton === true ? { hideInputButton: true } : {}),
          },
          Date.now(),
        );
        return true;
      },
      () => {
        if (request !== voiceStatusRevision) return false;
        voiceStatusNeedsRetry = true;
        scheduleVoiceStatusRetry();
        return false;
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
  const win = typeof window !== "undefined" ? window : undefined;
  const maybeRefreshOnResume = (): void => {
    if (!isVoiceStatusWindowVisible()) return;
    if (
      voiceStatusNeedsRetry ||
      Date.now() - voiceStatusFetchedAt >= VOICE_VISIBILITY_REFRESH_THROTTLE_MS
    ) {
      void refreshCachedVoiceStatus({ resetRetry: true });
    }
  };
  const unsubscribeStatus = voiceApi.subscribeStatusChange(() => {
    void refreshCachedVoiceStatus({ force: true });
  });
  const unsubscribeSettings = settingsOpenStore.subscribe(() => {
    const nextOpen = settingsOpenStore.getSnapshot();
    const wasOpen = prevSettingsOpen;
    prevSettingsOpen = nextOpen;
    if (wasOpen && !nextOpen && isVoiceStatusWindowVisible()) {
      void refreshCachedVoiceStatus({ force: true });
    }
  });
  const onVisibilityChange = (): void => {
    if (!isVoiceStatusWindowVisible()) {
      clearVoiceStatusRetryTimer();
      return;
    }
    maybeRefreshOnResume();
  };
  const onWindowHiddenChange = (event: Event): void => {
    const hidden = (event as CustomEvent<{ hidden?: unknown }>).detail?.hidden;
    if (hidden === true || !isVoiceStatusWindowVisible()) {
      clearVoiceStatusRetryTimer();
      return;
    }
    maybeRefreshOnResume();
  };
  const onOnline = (): void => {
    maybeRefreshOnResume();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("online", onOnline);
  win?.addEventListener(SHELL_WINDOW_HIDDEN_EVENT, onWindowHiddenChange);
  voiceStatusWatchDispose = () => {
    resetVoiceStatusRetryState();
    unsubscribeStatus();
    unsubscribeSettings();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener("online", onOnline);
    win?.removeEventListener(SHELL_WINDOW_HIDDEN_EVENT, onWindowHiddenChange);
    voiceStatusWatchDispose = null;
  };
}

function maybeDisposeVoiceStatusWatchers(): void {
  if (voiceStatusWatchRetainers === 0 && voiceStatusSubscribers.size === 0) {
    voiceStatusWatchDispose?.();
  }
}

/** Retry pending voice status checks on host connection recovery and reset events. */
export function watchVoiceStatusLifecycle(
  onReset: (listener: () => void) => () => void,
  state: { getSnapshot(): string; subscribe(listener: () => void): () => void } | undefined,
): () => void {
  const offWatch = retainVoiceStatusWatchers();
  const offReset = onReset(() => {
    void refreshCachedVoiceStatus({ force: true });
  });
  let offState = () => {};
  if (state !== undefined) {
    let prevState = state.getSnapshot();
    offState = state.subscribe(() => {
      const nextState = state.getSnapshot();
      const wasConnected = prevState === "connected";
      prevState = nextState;
      if (!wasConnected && nextState === "connected" && voiceStatusNeedsRetry) {
        void refreshCachedVoiceStatus({ resetRetry: true });
      }
    });
  }
  return () => {
    offWatch();
    offReset();
    offState();
  };
}

/** Keep module-level voice status watchers active for the plugin scope lifetime. */
export function retainVoiceStatusWatchers(): () => void {
  voiceStatusWatchRetainers += 1;
  ensureVoiceStatusWatchers();
  if (voiceStatusNeedsRetry && voiceStatusInFlight === null) {
    scheduleVoiceStatusRetry();
  }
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
  if (voiceStatusFetchedAt === 0 || voiceStatusNeedsRetry) {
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

/** Minimal English fallback copy for voice UI when no `codexhostImport` locale is bound. */
const FALLBACK_VOICE_COPY: Partial<Record<ImportLocaleKey, string>> = {
  "voice.label": "Voice input",
  "voice.permission": "Waiting for microphone permission…",
  "voice.paused": "Stopped",
  "voice.stop": "Stop and insert into draft",
  "voice.send": "Transcribe and send",
  "voice.done": "Done",
  "voice.transcribing": "Transcribing…",
  "voice.slow": "Still transcribing…",
  "voice.silent": "No sound detected",
  "voice.retry": "Retry transcription",
  "voice.rerecord": "Record again",
  "voice.tryAgain": "Try again",
  "voice.undo": "Undo",
  "voice.cancelled": "Discarded the {time} recording.",
  "voice.unplaced":
    "The draft changed while transcribing, so the text was not inserted automatically.",
  "voice.insert": "Insert at cursor",
  "voice.copy": "Copy",
  "voice.cancel": "Cancel recording",
  "voice.discard": "Discard",
  "voice.error.browser-unsupported":
    "Browsers block microphone access on HTTP pages (not an app restriction). Open CodexHost over HTTPS (such as Tailscale HTTPS or Relay) or localhost, or use your phone keyboard's built-in dictation.",
  "voice.error.shell-unsupported":
    "This desktop app version cannot record audio. Update and restart CodexHost.",
  "voice.error.recording-unsupported": "This browser does not support audio recording.",
  "voice.error.permission-denied":
    "Microphone access is blocked. Allow the microphone in the site settings next to the address bar, then try again.",
  "voice.error.shell-permission-denied":
    "Microphone access is blocked. Allow microphone access for CodexHost in System Settings, then try again.",
  "voice.error.no-microphone": "No microphone found. Check the system input device.",
  "voice.error.record-failed":
    "Could not access the microphone. Check the browser and the input device.",
  "voice.error.credentials-unavailable": "No usable Codex ChatGPT login was found.",
  "voice.error.login-expired":
    "The Codex login has expired. Use Codex once to refresh it; the recording is kept.",
  "voice.error.rate-limited":
    "The voice service is rate limited. Try again later; the recording is kept.",
  "voice.error.service-rejected": "The voice service rejected the request. The recording is kept.",
  "voice.error.host-incompatible":
    "The current Host does not support voice transcription. Update and restart the Host.",
  "voice.error.network":
    "Transcription failed: the network request failed. The recording is kept; no need to speak again.",
  "voice.error.timeout": "Transcription timed out. The recording is kept; no need to speak again.",
  "voice.error.audio-empty": "No speech was recognized.",
  "voice.error.audio-too-large": "The recording exceeds the 10 MiB limit.",
  "voice.error.audio-format": "The audio format is not accepted.",
  "voice.error.audio-invalid": "The recording is unavailable.",
};

/** Fallback translator when a host surface passes `voice` without a bound `codexhostImport` locale. */
export const fallbackVoiceTranslate = ((
  key: ImportLocaleKey,
  params?: Record<string, string | number>,
): string => {
  const template = FALLBACK_VOICE_COPY[key] ?? key;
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
  resetVoiceStatusRetryState();
  voiceStatusFetchedAt = 0;
  cachedVoiceStatus = INITIAL_VOICE_STATUS;
}

export function useVoiceState(voice: VoiceInputLike, sessionId: string): VoiceInputState {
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

export function canFinishVoiceClip(phase: VoiceInputState["phase"]): boolean {
  return phase === "recording" || phase === "paused";
}

export function isVoicePhaseLive(phase: VoiceInputState["phase"]): boolean {
  return phase === "permission" || canFinishVoiceClip(phase) || phase === "transcribing";
}

export const isVoiceLive = (state: VoiceInputState): boolean => isVoicePhaseLive(state.phase);

/** Primary send/Enter action override active while voice capture or transcription is live. */
export interface VoicePrimaryAction {
  readonly disabled: boolean;
  run(): void;
}

/**
 * Shared primary-action rule for both ordinary and group composers while voice
 * input is live: a recording or paused clip sends
 * after transcription completes; permission and transcribing block premature send.
 */
export function resolveVoicePrimaryAction(
  voice: VoiceInputLike | undefined,
  targetId: string,
  phase: VoiceInputState["phase"] = voice?.getSnapshot(targetId).phase ?? "idle",
): VoicePrimaryAction | undefined {
  if (voice === undefined || !isVoicePhaseLive(phase)) return undefined;
  return {
    disabled: !canFinishVoiceClip(phase),
    run: () => {
      voice.send(targetId);
    },
  };
}
