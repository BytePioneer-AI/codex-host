import type {
  VoiceAudioFormat,
  VoiceErrorCode,
  VoiceTranscribeResult,
} from "@codexhost/shared-contracts";
import { triggerMobileHapticImpact } from "@deepseek-ai/dsh-client-ui-primitives";
import { isNativeShell } from "./shell-notifications.ts";
import {
  canFinishVoiceClip,
  GROUP_VOICE_KEY_PREFIX,
  groupVoiceKey,
  IDLE_VOICE_STATE,
  roomIdFromGroupVoiceKey,
} from "./voice-status-store.ts";

export { GROUP_VOICE_KEY_PREFIX, groupVoiceKey, roomIdFromGroupVoiceKey };

const WAV_MIME_PATTERN = /^audio\/(?:x-)?wav(?:;|$)/i;

export interface MobileVoiceRecorderStartOptions {
  readonly audioFormat?: "native" | "wav";
}

export interface MobileVoiceRecorderStopResult {
  readonly audioBase64: string;
  readonly mimeType: string;
}

export interface MobileVoiceRecorderErrorPayload {
  readonly code: string;
  readonly message?: string;
}

export interface MobileVoiceRecorderBridge {
  readonly version: 1;
  start(options?: MobileVoiceRecorderStartOptions): Promise<void>;
  stop(): Promise<MobileVoiceRecorderStopResult>;
  cancel(): Promise<void>;
  onLevel(listener: (level: number) => void): () => void;
  onCaptureFinished?(listener: (seconds: number) => void): () => void;
  onError?(listener: (error: MobileVoiceRecorderErrorPayload) => void): () => void;
}

function getMobileVoiceRecorderBridge(): MobileVoiceRecorderBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as unknown as { __codexhostMobileVoiceRecorder?: unknown })
    .__codexhostMobileVoiceRecorder;
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const bridge = candidate as Partial<MobileVoiceRecorderBridge>;
  if (
    bridge.version !== 1 ||
    typeof bridge.start !== "function" ||
    typeof bridge.stop !== "function" ||
    typeof bridge.cancel !== "function" ||
    typeof bridge.onLevel !== "function"
  ) {
    return undefined;
  }
  return bridge as MobileVoiceRecorderBridge;
}

function decodeBase64ToBytes(raw: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return new Uint8Array(new ArrayBuffer(0));
  try {
    const binary = atob(trimmed);
    const buffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function mapNativeVoiceError(error: unknown, stage: string): VoiceInputError {
  const err = error as { code?: unknown; message?: unknown; name?: unknown } | null | undefined;
  const code = typeof err?.code === "string" ? err.code : "";
  switch (code) {
    case "permission_denied":
      return "shell-permission-denied";
    case "no_microphone":
      return "no-microphone";
    case "audio_empty":
      return "audio-empty";
    case "too_large":
      return "audio-too-large";
    default:
      logVoiceRecordFailure(stage, {
        name: code || (typeof err?.name === "string" ? err.name : "NativeVoiceError"),
        message: typeof err?.message === "string" ? err.message : undefined,
      });
      return "record-failed";
  }
}

/** Cursor or end-of-draft range captured before asynchronous transcription. */
export interface VoiceInsertionSpan {
  readonly start: number;
  readonly end: number;
  readonly draftRev: number;
}

/** Minimal composer action surface required by {@link VoiceInput}. */
export interface VoiceComposerActions {
  captureInsertion(placement?: "end"): VoiceInsertionSpan;
  insertText(text: string, span: VoiceInsertionSpan): boolean;
  persistDraft(): void;
  submit(): void;
}

/** Service codes plus browser-side recording failures; the view localizes them. */
export type VoiceInputError =
  | VoiceErrorCode
  | "browser-unsupported"
  | "shell-unsupported"
  | "recording-unsupported"
  | "permission-denied"
  | "shell-permission-denied"
  | "no-microphone"
  | "record-failed";

function logVoiceRecordFailure(stage: string, error: unknown): void {
  const err = error as { name?: unknown; message?: unknown } | null | undefined;
  const name = typeof err?.name === "string" && err.name.length > 0 ? err.name : "UnknownError";
  const message = typeof err?.message === "string" ? err.message : "";
  console.warn(
    message
      ? `[voice-input] recording failed (${stage}): ${name}: ${message}`
      : `[voice-input] recording failed (${stage}): ${name}`,
  );
}

/** Number of recent input levels kept for the recording waveform. */
export const VOICE_LEVEL_BARS = 24;

/** Seconds of recording after which a cancel can be undone instead of discarding at once. */
export const VOICE_UNDO_AFTER_SECONDS = 15;
const UNDO_WINDOW_MS = 5000;
/** Browsers default to 128 kbps, four times the upload with no better transcript for speech. */
const SPEECH_OPUS_BITS_PER_SECOND = 32_000;
const SILENCE_MS = 3000;
const SLOW_TRANSCRIPTION_MS = 10_000;

export interface VoiceInputState {
  phase:
    | "idle"
    | "permission"
    | "recording"
    | "paused"
    | "transcribing"
    | "failed"
    | "text"
    | "cancelled";
  seconds: number;
  /** Recent microphone levels in 0..1, oldest first; display only. */
  levels?: readonly number[];
  /** Recording has heard nothing for a while: the microphone may be wrong. */
  silent?: boolean;
  /** Transcription is taking unusually long. */
  slow?: boolean;
  error?: VoiceInputError;
  text?: string;
}

export interface VoiceInputSessionRetention {
  release(): void;
}

export interface VoiceInputOptions {
  /** The user is about to speak; a transcription follows when they finish. */
  onRecordingStart?: () => void;
  /** Another voice mode can reserve the microphone before asking for permission. */
  isMicrophoneReserved?: () => boolean;
  onMicrophoneCaptureChange?: (capturing: boolean) => void;
  /** Retain the originating Session binding while background transcription is in flight. */
  retainSession?: (sessionId: string) => VoiceInputSessionRetention | undefined;
  /** Return false when the Session has been deleted or archived. */
  isSessionPresent?: (sessionId: string) => boolean;
  /** Return true when the Session cannot accept composer edits or submission right now. */
  isSessionLocked?: (sessionId: string) => boolean;
  /** Subscribe to Session/Workspace lifecycle updates so removed/archived entries clean up. */
  subscribeSessions?: (listener: () => void) => () => void;
  /** Optional WAV conversion override (defaults to Web Audio 16kHz PCM16 WAV export). */
  prepareWavAudio?: (audio: Blob, sampleRate: number) => Promise<Blob>;
}

const IDLE_STATE: VoiceInputState = IDLE_VOICE_STATE;

interface SessionBindingEntry {
  actions: VoiceComposerActions;
  locked: boolean;
  available: boolean;
  tokens: Set<symbol>;
}

interface SessionVoiceEntry {
  state: VoiceInputState;
  insertion?: {
    actions: VoiceComposerActions;
    span: VoiceInsertionSpan;
  };
  audio?: Blob;
  abort?: AbortController;
  generation: number;
  /** Set by {@link send}: submit once the transcript is appended to the draft. */
  sendAfter: boolean;
  /** Set by {@link cancel} on a long recording: keep the audio for an undo window. */
  cancelling: boolean;
  undoTimer?: ReturnType<typeof setTimeout>;
  retainRef?: VoiceInputSessionRetention;
  drainingStream?: MediaStream;
}

function stopStream(stream: MediaStream | undefined): void {
  stream?.getTracks().forEach((track) => track.stop());
}

/**
 * Shared microphone coordinator with per-session voice state, transcription
 * flights, and recovery notices.
 */
export class VoiceInput {
  private readonly entries = new Map<string, SessionVoiceEntry>();
  private readonly bindings = new Map<string, SessionBindingEntry>();
  private readonly mountOrder: string[] = [];
  private readonly listeners = new Map<string, Set<() => void>>();

  /** Owns the recorder until the active or paused clip is handled. */
  private activeMicSessionId: string | null = null;
  private activeNativeBridge?: MobileVoiceRecorderBridge;
  private unsubscribeNativeLevel?: () => void;
  private unsubscribeNativeError?: () => void;
  private unsubscribeNativeFinished?: () => void;
  private recorder?: MediaRecorder;
  private stream?: MediaStream;
  private timer?: ReturnType<typeof setInterval>;
  private meter?: { context: AudioContext; interval: ReturnType<typeof setInterval> };
  /** Streams whose MediaRecorder is asynchronously draining its final chunk. */
  private readonly drainingStreams = new Set<MediaStream>();
  private readonly unsubscribeSessions?: () => void;
  private audioFormat: VoiceAudioFormat = "native";

  constructor(
    private readonly transcribe: (
      audio: Blob,
      signal: AbortSignal,
    ) => Promise<VoiceTranscribeResult>,
    private readonly options: VoiceInputOptions = {},
  ) {
    this.unsubscribeSessions = options.subscribeSessions?.(() => {
      this.pruneSessions();
    });
  }

  getSnapshot = (sessionId: string): VoiceInputState =>
    this.entries.get(sessionId)?.state ?? IDLE_STATE;

  setAudioFormat(format: VoiceAudioFormat): void {
    this.audioFormat = format;
  }

  subscribe = (sessionId: string, listener: () => void): (() => void) => {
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
  };

  private notify(sessionId: string): void {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    for (const listener of [...set]) listener();
  }

  private getOrCreateEntry(sessionId: string): SessionVoiceEntry {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = {
        state: IDLE_STATE,
        generation: 0,
        sendAfter: false,
        cancelling: false,
      };
      this.entries.set(sessionId, entry);
    }
    return entry;
  }

  private updateEntry(sessionId: string, entry: SessionVoiceEntry, state: VoiceInputState): void {
    if (this.entries.get(sessionId) !== entry) return;
    entry.state = state;
    if (
      state.phase === "idle" &&
      state.error === undefined &&
      !entry.audio &&
      !entry.abort &&
      !entry.undoTimer &&
      !entry.retainRef
    ) {
      this.entries.delete(sessionId);
    }
    this.notify(sessionId);
  }

  private ensureRetain(sessionId: string, entry: SessionVoiceEntry): void {
    if (entry.retainRef || !this.options.retainSession) return;
    try {
      entry.retainRef = this.options.retainSession(sessionId);
    } catch {
      entry.retainRef = undefined;
    }
  }

  private releaseRetain(entry: SessionVoiceEntry): void {
    const retainRef = entry.retainRef;
    entry.retainRef = undefined;
    if (!retainRef) return;
    try {
      retainRef.release();
    } catch {
      // Session already released.
    }
  }

  private isSessionPresent(sessionId: string): boolean {
    return this.options.isSessionPresent?.(sessionId) ?? true;
  }

  private isSessionEffectivelyLocked(sessionId: string): boolean {
    if (this.bindings.get(sessionId)?.locked) return true;
    return this.options.isSessionLocked?.(sessionId) ?? false;
  }

  private stopMeter(): void {
    if (!this.meter) return;
    clearInterval(this.meter.interval);
    void this.meter.context.close().catch(() => {});
    this.meter = undefined;
  }

  private clearNativeSubscriptions(): void {
    try {
      this.unsubscribeNativeLevel?.();
    } catch {
      // Native bridge teardown failed.
    }
    this.unsubscribeNativeLevel = undefined;
    try {
      this.unsubscribeNativeError?.();
    } catch {
      // Native bridge teardown failed.
    }
    this.unsubscribeNativeError = undefined;
    try {
      this.unsubscribeNativeFinished?.();
    } catch {
      // Native bridge teardown failed.
    }
    this.unsubscribeNativeFinished = undefined;
  }

  private setActiveMicrophone(sessionId: string | null): void {
    const wasCapturing =
      this.activeMicSessionId !== null &&
      this.getSnapshot(this.activeMicSessionId).phase !== "paused";
    this.activeMicSessionId = sessionId;
    const capturing = sessionId !== null;
    if (capturing !== wasCapturing) this.options.onMicrophoneCaptureChange?.(capturing);
  }

  private releaseActiveMic(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.stopMeter();
    this.clearNativeSubscriptions();
    this.activeNativeBridge = undefined;
    stopStream(this.stream);
    this.stream = undefined;
    this.recorder = undefined;
    this.setActiveMicrophone(null);
  }

  private isActiveRecording(sessionId: string, entry: SessionVoiceEntry): boolean {
    if (this.activeMicSessionId !== sessionId) return false;
    if (this.recorder?.state === "recording") return true;
    return this.activeNativeBridge !== undefined && canFinishVoiceClip(entry.state.phase);
  }

  /**
   * Register a mounted composer for one Session. Keeping mount/unmount separate
   * from {@link syncBinding} prevents transient `locked`/`available` updates from
   * disrupting an active recording or invalidating an in-flight transcription.
   */
  bind(
    sessionId: string,
    actions: VoiceComposerActions,
    locked = false,
    available = true,
  ): () => void {
    let binding = this.bindings.get(sessionId);
    if (!binding) {
      binding = { actions, locked, available, tokens: new Set() };
      this.bindings.set(sessionId, binding);
    } else {
      binding.actions = actions;
    }
    const token = Symbol("voice-binding");
    binding.tokens.add(token);
    const existingIndex = this.mountOrder.indexOf(sessionId);
    if (existingIndex !== -1) this.mountOrder.splice(existingIndex, 1);
    this.mountOrder.push(sessionId);

    return () => {
      const current = this.bindings.get(sessionId);
      if (!current || !current.tokens.delete(token)) return;
      if (current.tokens.size > 0) return;
      this.bindings.delete(sessionId);
      const index = this.mountOrder.indexOf(sessionId);
      if (index !== -1) this.mountOrder.splice(index, 1);

      const entry = this.entries.get(sessionId);
      if (!entry || this.activeMicSessionId !== sessionId) return;
      if (canFinishVoiceClip(entry.state.phase)) {
        this.stop(sessionId);
      } else if (entry.state.phase === "permission") {
        this.discard(sessionId);
      }
    };
  }

  /** Update transient composer flags without changing the Session's mount identity. */
  syncBinding(
    sessionId: string,
    actions: VoiceComposerActions,
    locked: boolean,
    available: boolean,
  ): void {
    const binding = this.bindings.get(sessionId);
    if (!binding) return;
    binding.actions = actions;
    binding.locked = locked;
    binding.available = available;
  }

  /** Resolve the Session targeted by a global shortcut. */
  resolveActiveSessionId(preferredSessionId?: string): string | undefined {
    if (preferredSessionId !== undefined && this.bindings.has(preferredSessionId)) {
      return preferredSessionId;
    }
    return this.mountOrder.at(-1);
  }

  /** Drop entries whose owning Session has been deleted or archived. */
  pruneSessions(): void {
    for (const sessionId of [...this.entries.keys()]) {
      if (!this.isSessionPresent(sessionId)) {
        this.discard(sessionId);
      }
    }
  }

  async start(sessionId: string): Promise<void> {
    const binding = this.bindings.get(sessionId);
    const currentPhase = this.getSnapshot(sessionId).phase;
    if (
      !binding ||
      binding.locked ||
      currentPhase !== "idle" ||
      this.options.isMicrophoneReserved?.()
    )
      return;

    if (this.activeMicSessionId !== null && this.activeMicSessionId !== sessionId) {
      const otherPhase = this.getSnapshot(this.activeMicSessionId).phase;
      if (canFinishVoiceClip(otherPhase)) {
        this.stop(this.activeMicSessionId);
      } else {
        return;
      }
    }

    const entry = this.getOrCreateEntry(sessionId);
    entry.insertion = {
      actions: binding.actions,
      span: binding.actions.captureInsertion(),
    };
    entry.sendAfter = false;
    entry.cancelling = false;
    const generation = ++entry.generation;
    this.setActiveMicrophone(sessionId);
    this.updateEntry(sessionId, entry, { phase: "permission", seconds: 0 });
    this.options.onRecordingStart?.();

    const nativeBridge = getMobileVoiceRecorderBridge();
    if (nativeBridge !== undefined) {
      await this.startNative(sessionId, entry, generation, nativeBridge);
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      this.setActiveMicrophone(null);
      const error: VoiceInputError =
        typeof window !== "undefined" && !window.isSecureContext
          ? "browser-unsupported"
          : isNativeShell()
            ? "shell-unsupported"
            : "recording-unsupported";
      this.updateEntry(sessionId, entry, {
        phase: "idle",
        seconds: 0,
        error,
      });
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
        stopStream(stream);
        return;
      }
      this.stream = stream;
      let selectedMimeType = [
        "audio/webm;codecs=opus",
        "audio/mp4;codecs=mp4a.40.2",
        "audio/mp4",
      ].find(
        (type) =>
          typeof MediaRecorder.isTypeSupported === "function" &&
          MediaRecorder.isTypeSupported(type),
      );
      let recorder: MediaRecorder;
      if (selectedMimeType) {
        try {
          recorder = new MediaRecorder(stream, {
            mimeType: selectedMimeType,
            ...(selectedMimeType.includes("opus")
              ? { audioBitsPerSecond: SPEECH_OPUS_BITS_PER_SECOND }
              : {}),
          });
        } catch (error) {
          if ((error as { name?: string })?.name !== "NotSupportedError") throw error;
          selectedMimeType = undefined;
          recorder = new MediaRecorder(stream);
        }
      } else {
        recorder = new MediaRecorder(stream);
      }
      this.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (generation === entry.generation && event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = (event?: Event) => {
        if (generation !== entry.generation || this.entries.get(sessionId) !== entry) return;
        const eventLike = event as { error?: unknown; message?: unknown } | undefined;
        logVoiceRecordFailure(
          "recorder.onerror",
          eventLike?.error ??
            (typeof eventLike?.message === "string"
              ? { name: "MediaRecorderError", message: eventLike.message }
              : undefined),
        );
        this.discard(sessionId);
        const failed = this.getOrCreateEntry(sessionId);
        this.updateEntry(sessionId, failed, { phase: "idle", seconds: 0, error: "record-failed" });
      };
      recorder.onstop = () => {
        this.drainingStreams.delete(stream);
        if (entry.drainingStream === stream) entry.drainingStream = undefined;
        if (this.activeMicSessionId === sessionId && this.recorder === recorder) {
          this.releaseActiveMic();
        } else {
          stopStream(stream);
        }
        if (generation !== entry.generation || this.entries.get(sessionId) !== entry) return;
        entry.audio = new Blob(chunks, {
          type: recorder.mimeType || chunks[0]?.type || selectedMimeType || "audio/webm",
        });
        if (!entry.cancelling) {
          void this.retry(sessionId);
          return;
        }
        this.releaseRetain(entry);
        this.updateEntry(sessionId, entry, { phase: "cancelled", seconds: entry.state.seconds });
        entry.undoTimer = setTimeout(() => {
          if (generation === entry.generation && entry.state.phase === "cancelled") {
            this.discard(sessionId);
          }
        }, UNDO_WINDOW_MS);
      };
      recorder.start();
      triggerMobileHapticImpact("light");
      // Retain before reporting `recording` so navigating away cannot evict this SessionBinding
      // before unmount cleanup runs `stop(sessionId)`.
      this.ensureRetain(sessionId, entry);
      const started = Date.now();
      this.updateEntry(sessionId, entry, { phase: "recording", seconds: 0 });
      this.startMeter(sessionId, entry, stream, generation);
      this.timer = setInterval(() => {
        if (generation !== entry.generation || entry.state.phase !== "recording") return;
        const seconds = Math.floor((Date.now() - started) / 1000);
        this.updateEntry(sessionId, entry, { ...entry.state, phase: "recording", seconds });
        if (seconds >= 300) this.stop(sessionId);
      }, 1000);
    } catch (error) {
      if (generation !== entry.generation || this.entries.get(sessionId) !== entry) return;
      if (this.activeMicSessionId === sessionId) this.releaseActiveMic();
      this.releaseRetain(entry);
      const name = (error as { name?: string })?.name;
      const mappedError: VoiceInputError =
        name === "NotAllowedError" || name === "PermissionDeniedError"
          ? isNativeShell()
            ? "shell-permission-denied"
            : "permission-denied"
          : name === "SecurityError" &&
              typeof window !== "undefined" &&
              window.isSecureContext === false
            ? "browser-unsupported"
            : name === "NotFoundError"
              ? "no-microphone"
              : "record-failed";
      if (mappedError === "record-failed") {
        logVoiceRecordFailure("start", error);
      }
      this.updateEntry(sessionId, entry, {
        phase: "idle",
        seconds: 0,
        error: mappedError,
      });
    }
  }

  private async startNative(
    sessionId: string,
    entry: SessionVoiceEntry,
    generation: number,
    bridge: MobileVoiceRecorderBridge,
  ): Promise<void> {
    this.activeNativeBridge = bridge;
    let heardAt = Date.now();
    try {
      this.unsubscribeNativeLevel = bridge.onLevel((rawLevel) => {
        if (
          generation !== entry.generation ||
          this.entries.get(sessionId) !== entry ||
          entry.state.phase !== "recording"
        ) {
          return;
        }
        const level = Number.isFinite(rawLevel) ? Math.min(1, Math.max(0, rawLevel)) : 0;
        if (level > 0.06) heardAt = Date.now();
        const levels = [...(entry.state.levels ?? []), level].slice(-VOICE_LEVEL_BARS);
        this.updateEntry(sessionId, entry, {
          ...entry.state,
          levels,
          silent: Date.now() - heardAt > SILENCE_MS,
        });
      });
      this.unsubscribeNativeFinished = bridge.onCaptureFinished?.((seconds) => {
        if (
          generation !== entry.generation ||
          this.entries.get(sessionId) !== entry ||
          entry.state.phase !== "recording"
        )
          return;
        clearInterval(this.timer);
        this.timer = undefined;
        this.clearNativeSubscriptions();
        this.updateEntry(sessionId, entry, { phase: "paused", seconds });
        this.options.onMicrophoneCaptureChange?.(false);
      });
      if (typeof bridge.onError === "function") {
        this.unsubscribeNativeError = bridge.onError((err) => {
          if (generation !== entry.generation || this.entries.get(sessionId) !== entry) return;
          const mappedError = mapNativeVoiceError(err, "native.onError");
          if (this.activeMicSessionId === sessionId && this.activeNativeBridge === bridge) {
            this.releaseActiveMic();
          }
          this.discard(sessionId);
          const failed = this.getOrCreateEntry(sessionId);
          this.updateEntry(sessionId, failed, {
            phase: "idle",
            seconds: 0,
            error: mappedError,
          });
        });
      }
      await bridge.start({ audioFormat: this.audioFormat });
      if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
        if (this.activeNativeBridge === bridge) {
          this.releaseActiveMic();
        }
        void bridge.cancel().catch(() => {});
        return;
      }
      triggerMobileHapticImpact("light");
      this.ensureRetain(sessionId, entry);
      const started = Date.now();
      heardAt = started;
      this.updateEntry(sessionId, entry, { phase: "recording", seconds: 0 });
      this.timer = setInterval(() => {
        if (generation !== entry.generation || entry.state.phase !== "recording") return;
        const seconds = Math.floor((Date.now() - started) / 1000);
        this.updateEntry(sessionId, entry, {
          ...entry.state,
          phase: "recording",
          seconds,
          silent: Date.now() - heardAt > SILENCE_MS,
        });
        if (seconds >= 300) this.stop(sessionId);
      }, 1000);
    } catch (error) {
      if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
        if (this.activeNativeBridge === bridge) {
          this.releaseActiveMic();
        }
        return;
      }
      if (this.activeMicSessionId === sessionId) this.releaseActiveMic();
      this.releaseRetain(entry);
      const mappedError = mapNativeVoiceError(error, "native.start");
      this.updateEntry(sessionId, entry, {
        phase: "idle",
        seconds: 0,
        error: mappedError,
      });
    }
  }

  private finishNativeRecording(
    sessionId: string,
    entry: SessionVoiceEntry,
    cancelling: boolean,
  ): void {
    const bridge = this.activeNativeBridge;
    if (!bridge) return;
    const generation = entry.generation;
    const recordedSeconds = entry.state.seconds;
    if (!cancelling) {
      this.ensureRetain(sessionId, entry);
    }
    clearInterval(this.timer);
    this.timer = undefined;
    this.clearNativeSubscriptions();
    this.activeNativeBridge = undefined;
    this.setActiveMicrophone(null);
    entry.cancelling = cancelling;
    if (!cancelling) {
      this.updateEntry(sessionId, entry, { phase: "transcribing", seconds: recordedSeconds });
      triggerMobileHapticImpact("light");
    }
    void bridge.stop().then(
      (result) => {
        if (generation !== entry.generation || this.entries.get(sessionId) !== entry) return;
        const bytes = decodeBase64ToBytes(result?.audioBase64);
        if (bytes === null) {
          this.releaseRetain(entry);
          logVoiceRecordFailure("native.stop", new Error("Invalid base64 audio payload"));
          this.updateEntry(sessionId, entry, {
            phase: "idle",
            seconds: 0,
            error: "record-failed",
          });
          return;
        }
        const mimeType =
          typeof result?.mimeType === "string" && result.mimeType.trim().length > 0
            ? result.mimeType
            : this.audioFormat === "wav"
              ? "audio/wav"
              : "audio/mp4";
        const audio = new Blob([bytes], { type: mimeType });
        if (audio.size === 0) {
          this.releaseRetain(entry);
          this.updateEntry(sessionId, entry, {
            phase: "idle",
            seconds: 0,
            error: "audio-empty",
          });
          return;
        }
        entry.audio = audio;
        if (!entry.cancelling) {
          void this.retry(sessionId);
          return;
        }
        this.releaseRetain(entry);
        this.updateEntry(sessionId, entry, { phase: "cancelled", seconds: recordedSeconds });
        entry.undoTimer = setTimeout(() => {
          if (generation === entry.generation && entry.state.phase === "cancelled") {
            this.discard(sessionId);
          }
        }, UNDO_WINDOW_MS);
      },
      (error: unknown) => {
        if (generation !== entry.generation || this.entries.get(sessionId) !== entry) return;
        this.releaseRetain(entry);
        const mappedError = mapNativeVoiceError(error, "native.stop");
        this.updateEntry(sessionId, entry, {
          phase: "idle",
          seconds: 0,
          error: mappedError,
        });
      },
    );
  }

  /** Sample the stream's loudness for the waveform; recording works without it. */
  private startMeter(
    sessionId: string,
    entry: SessionVoiceEntry,
    stream: MediaStream,
    generation: number,
  ): void {
    if (typeof AudioContext === "undefined") return;
    try {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Uint8Array(analyser.fftSize);
      let heardAt = Date.now();
      const interval = setInterval(() => {
        if (
          generation !== entry.generation ||
          this.entries.get(sessionId) !== entry ||
          entry.state.phase !== "recording"
        ) {
          return;
        }
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
        const level = Math.min(1, Math.sqrt(sum / samples.length) * 5);
        if (level > 0.06) heardAt = Date.now();
        const levels = [...(entry.state.levels ?? []), level].slice(-VOICE_LEVEL_BARS);
        this.updateEntry(sessionId, entry, {
          ...entry.state,
          levels,
          silent: Date.now() - heardAt > SILENCE_MS,
        });
      }, 80);
      this.meter = { context, interval };
    } catch {
      // Decorative only.
    }
  }

  stop(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry || !this.isActiveRecording(sessionId, entry)) {
      return;
    }
    if (this.activeNativeBridge !== undefined) {
      this.finishNativeRecording(sessionId, entry, false);
      return;
    }
    const recorder = this.recorder;
    if (recorder?.state !== "recording") return;
    this.ensureRetain(sessionId, entry);
    const stream = this.stream;
    clearInterval(this.timer);
    this.timer = undefined;
    this.stopMeter();
    if (stream) {
      this.drainingStreams.add(stream);
      entry.drainingStream = stream;
    }
    this.stream = undefined;
    this.recorder = undefined;
    this.setActiveMicrophone(null);
    this.updateEntry(sessionId, entry, { phase: "transcribing", seconds: entry.state.seconds });
    triggerMobileHapticImpact("light");
    recorder.stop();
  }

  /** Start when idle, finish (insert into the draft) while recording. */
  toggle(sessionId: string): void {
    const state = this.getSnapshot(sessionId);
    const binding = this.bindings.get(sessionId);
    if (state.phase === "idle" && binding?.available && !binding.locked) {
      void this.start(sessionId);
    } else if (canFinishVoiceClip(state.phase)) {
      this.stop(sessionId);
    }
  }

  /** Cancel recording or transcription; a long recording stays undoable for a moment. */
  cancel(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    if (canFinishVoiceClip(entry.state.phase)) {
      triggerMobileHapticImpact("light");
    }
    if (
      canFinishVoiceClip(entry.state.phase) &&
      entry.state.seconds >= VOICE_UNDO_AFTER_SECONDS &&
      this.isActiveRecording(sessionId, entry)
    ) {
      if (this.activeNativeBridge !== undefined) {
        this.finishNativeRecording(sessionId, entry, true);
        return;
      }
      const recorder = this.recorder;
      if (recorder?.state === "recording") {
        const stream = this.stream;
        clearInterval(this.timer);
        this.timer = undefined;
        this.stopMeter();
        if (stream) {
          this.drainingStreams.add(stream);
          entry.drainingStream = stream;
        }
        this.stream = undefined;
        this.recorder = undefined;
        this.setActiveMicrophone(null);
        entry.cancelling = true;
        recorder.stop();
        return;
      }
    }
    this.discard(sessionId);
  }

  /** Restore a just-cancelled long recording and transcribe it into the draft. */
  undo(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.state.phase !== "cancelled") return;
    clearTimeout(entry.undoTimer);
    entry.undoTimer = undefined;
    entry.cancelling = false;
    void this.retry(sessionId);
  }

  /** Drop the kept audio and record again only when a fresh recording can start. */
  rerecord(sessionId: string): void {
    const binding = this.bindings.get(sessionId);
    if (!binding || binding.locked || this.options.isMicrophoneReserved?.()) return;
    if (
      this.activeMicSessionId !== null &&
      this.activeMicSessionId !== sessionId &&
      !canFinishVoiceClip(this.getSnapshot(this.activeMicSessionId).phase)
    ) {
      return;
    }
    this.discard(sessionId);
    void this.start(sessionId);
  }

  /** Append to the current draft, then submit; a failed insertion never sends. */
  send(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    const binding = this.bindings.get(sessionId);
    if (!entry || !this.isActiveRecording(sessionId, entry) || !binding || binding.locked) {
      return;
    }
    entry.insertion = {
      actions: binding.actions,
      span: binding.actions.captureInsertion("end"),
    };
    entry.sendAfter = true;
    this.stop(sessionId);
  }

  async retry(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry?.audio || entry.abort) return;
    if (!this.isSessionPresent(sessionId)) {
      this.discard(sessionId);
      return;
    }
    this.ensureRetain(sessionId, entry);
    const generation = entry.generation;
    const abort = new AbortController();
    entry.abort = abort;
    this.updateEntry(sessionId, entry, {
      ...entry.state,
      phase: "transcribing",
      error: undefined,
      slow: false,
    });
    const slow = setTimeout(() => {
      if (entry.abort === abort && this.entries.get(sessionId) === entry) {
        this.updateEntry(sessionId, entry, { ...entry.state, slow: true });
      }
    }, SLOW_TRANSCRIPTION_MS);
    try {
      const rawAudio = entry.audio;
      let audioToUpload = rawAudio;
      if (this.audioFormat === "wav" && !WAV_MIME_PATTERN.test(rawAudio.type)) {
        const prepareWav =
          this.options.prepareWavAudio ??
          (await import("./voice-wav.ts")).convertAudioBlobToPcm16Wav;
        audioToUpload = await prepareWav(rawAudio, 16000);
      }
      if (
        generation !== entry.generation ||
        this.entries.get(sessionId) !== entry ||
        abort.signal.aborted
      ) {
        return;
      }
      const result = await this.transcribe(audioToUpload, abort.signal);
      if (generation !== entry.generation || this.entries.get(sessionId) !== entry) return;
      if (!this.isSessionPresent(sessionId)) {
        this.discard(sessionId);
        return;
      }
      if (!result.ok) {
        this.updateEntry(sessionId, entry, {
          ...entry.state,
          phase: "failed",
          error: result.error.code,
          slow: false,
        });
        return;
      }
      entry.audio = undefined;
      const target = entry.insertion;
      const locked = this.isSessionEffectivelyLocked(sessionId);
      if (target && !locked && target.actions.insertText(result.text, target.span)) {
        target.actions.persistDraft();
        const shouldSend = entry.sendAfter;
        entry.sendAfter = false;
        try {
          if (shouldSend) target.actions.submit();
        } finally {
          entry.abort = undefined;
          this.releaseRetain(entry);
          this.updateEntry(sessionId, entry, IDLE_STATE);
        }
      } else {
        entry.sendAfter = false;
        this.updateEntry(sessionId, entry, { phase: "text", seconds: 0, text: result.text });
      }
    } catch {
      if (generation === entry.generation && this.entries.get(sessionId) === entry) {
        this.updateEntry(sessionId, entry, {
          ...entry.state,
          phase: "failed",
          error: "network",
          slow: false,
        });
      }
    } finally {
      clearTimeout(slow);
      if (entry.abort === abort) entry.abort = undefined;
      if (entry.state.phase !== "transcribing") {
        this.releaseRetain(entry);
      }
    }
  }

  insert(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    const binding = this.bindings.get(sessionId);
    if (!entry?.state.text || !binding || binding.locked) return;
    const { actions } = binding;
    if (actions.insertText(entry.state.text, actions.captureInsertion())) {
      actions.persistDraft();
      this.discard(sessionId);
    }
  }

  discard(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.generation++;
    clearTimeout(entry.undoTimer);
    entry.undoTimer = undefined;
    entry.cancelling = false;
    entry.abort?.abort();
    entry.abort = undefined;
    if (this.activeMicSessionId === sessionId) {
      const nativeBridge = this.activeNativeBridge;
      if (this.recorder?.state === "recording") this.recorder.stop();
      this.releaseActiveMic();
      if (nativeBridge !== undefined) {
        void nativeBridge.cancel().catch(() => {});
      }
    }
    if (entry.drainingStream) {
      this.drainingStreams.delete(entry.drainingStream);
      stopStream(entry.drainingStream);
      entry.drainingStream = undefined;
    }
    entry.audio = undefined;
    entry.insertion = undefined;
    entry.sendAfter = false;
    this.releaseRetain(entry);
    this.entries.delete(sessionId);
    this.notify(sessionId);
  }

  /** Abort all in-flight transcriptions, release the microphone, and drop all retainers. */
  dispose(): void {
    this.unsubscribeSessions?.();
    for (const sessionId of [...this.entries.keys()]) {
      this.discard(sessionId);
    }
    this.releaseActiveMic();
    for (const stream of this.drainingStreams) stopStream(stream);
    this.drainingStreams.clear();
    this.bindings.clear();
    this.mountOrder.length = 0;
  }
}
