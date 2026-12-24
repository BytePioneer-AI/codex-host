/**
 * Lazy coordinator facade for `VoiceInput`. Keeps `voice-input.ts` (MediaRecorder,
 * Web Audio level metering, transcription state machine) out of the main bundle
 * until the user hovers/focuses the microphone button or triggers voice capture.
 */
import type { VoiceAudioFormat, VoiceTranscribeResult } from "@codexhost/shared-contracts";
import type {
  VoiceComposerActions,
  VoiceInput,
  VoiceInputOptions,
  VoiceInputState,
} from "./voice-input.ts";
import { IDLE_VOICE_STATE, type VoiceInputLike } from "./voice-status-store.ts";

interface PendingVoiceBinding {
  readonly sessionId: string;
  actions: VoiceComposerActions;
  locked: boolean;
  available: boolean;
  unbindReal: (() => void) | null;
}

interface PendingVoiceSubscription {
  readonly sessionId: string;
  readonly listener: () => void;
  attach(voice: VoiceInput): void;
}

export class LazyVoiceInput implements VoiceInputLike {
  private instance: VoiceInput | null = null;
  private loading: Promise<VoiceInput | null> | null = null;
  private disposed = false;
  private capturing = false;
  private readonly captureListeners = new Set<() => void>();
  private audioFormat: VoiceAudioFormat = "native";
  private readonly pendingBindings = new Map<string, Set<PendingVoiceBinding>>();
  private readonly mountOrder: string[] = [];
  private readonly pendingSubs = new Set<PendingVoiceSubscription>();

  constructor(
    private readonly transcribe: (
      audio: Blob,
      signal: AbortSignal,
    ) => Promise<VoiceTranscribeResult>,
    private readonly options: Omit<VoiceInputOptions, "onMicrophoneCaptureChange"> = {},
  ) {}

  isCapturing = (): boolean => this.capturing;

  subscribeCapture = (listener: () => void): (() => void) => {
    this.captureListeners.add(listener);
    return () => this.captureListeners.delete(listener);
  };

  preload = (): void => {
    if (this.disposed || this.instance !== null || this.loading !== null) return;
    void this.load().catch(() => {});
  };

  private load(): Promise<VoiceInput | null> {
    if (this.disposed) return Promise.resolve(null);
    if (this.instance !== null) return Promise.resolve(this.instance);
    if (this.loading === null) {
      this.loading = import("./voice-input.ts").then(
        ({ VoiceInput: VoiceInputCtor }) => {
          if (this.disposed) {
            this.loading = null;
            return null;
          }
          const created = new VoiceInputCtor(this.transcribe, {
            ...this.options,
            onMicrophoneCaptureChange: (capturing) => {
              this.capturing = capturing;
              for (const listener of this.captureListeners) listener();
            },
          });
          created.setAudioFormat(this.audioFormat);
          this.instance = created;
          this.loading = null;

          // Replay mounted composer bindings in original mount order.
          for (const sessionId of [...this.mountOrder]) {
            const set = this.pendingBindings.get(sessionId);
            if (!set) continue;
            for (const entry of [...set]) {
              entry.unbindReal = created.bind(
                sessionId,
                entry.actions,
                entry.locked,
                entry.available,
              );
              created.syncBinding(sessionId, entry.actions, entry.locked, entry.available);
            }
          }

          const subs = [...this.pendingSubs];
          this.pendingSubs.clear();
          for (const sub of subs) {
            sub.attach(created);
            sub.listener();
          }
          return created;
        },
        (error) => {
          this.loading = null;
          throw error;
        },
      );
    }
    return this.loading;
  }

  readonly getSnapshot = (sessionId: string): VoiceInputState =>
    this.instance !== null ? this.instance.getSnapshot(sessionId) : IDLE_VOICE_STATE;

  readonly subscribe = (sessionId: string, listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    if (this.instance !== null) {
      return this.instance.subscribe(sessionId, listener);
    }
    let unsubReal: (() => void) | null = null;
    const entry: PendingVoiceSubscription = {
      sessionId,
      listener,
      attach: (voice) => {
        unsubReal = voice.subscribe(sessionId, listener);
      },
    };
    this.pendingSubs.add(entry);
    return () => {
      this.pendingSubs.delete(entry);
      unsubReal?.();
      unsubReal = null;
    };
  };

  setAudioFormat(format: VoiceAudioFormat): void {
    this.audioFormat = format;
    this.instance?.setAudioFormat(format);
  }

  bind(
    sessionId: string,
    actions: VoiceComposerActions,
    locked = false,
    available = true,
  ): () => void {
    if (this.disposed) return () => {};
    if (this.instance !== null) {
      return this.instance.bind(sessionId, actions, locked, available);
    }
    const entry: PendingVoiceBinding = {
      sessionId,
      actions,
      locked,
      available,
      unbindReal: null,
    };
    let set = this.pendingBindings.get(sessionId);
    if (!set) {
      set = new Set();
      this.pendingBindings.set(sessionId, set);
    }
    set.add(entry);
    const existingIndex = this.mountOrder.indexOf(sessionId);
    if (existingIndex !== -1) this.mountOrder.splice(existingIndex, 1);
    this.mountOrder.push(sessionId);

    return () => {
      const current = this.pendingBindings.get(sessionId);
      if (current) {
        current.delete(entry);
        if (current.size === 0) {
          this.pendingBindings.delete(sessionId);
          const idx = this.mountOrder.indexOf(sessionId);
          if (idx !== -1) this.mountOrder.splice(idx, 1);
        }
      }
      entry.unbindReal?.();
      entry.unbindReal = null;
    };
  }

  syncBinding(
    sessionId: string,
    actions: VoiceComposerActions,
    locked: boolean,
    available: boolean,
  ): void {
    if (this.instance !== null) {
      this.instance.syncBinding(sessionId, actions, locked, available);
      return;
    }
    const set = this.pendingBindings.get(sessionId);
    if (!set) return;
    for (const entry of set) {
      entry.actions = actions;
      entry.locked = locked;
      entry.available = available;
    }
  }

  resolveActiveSessionId(preferredSessionId?: string): string | undefined {
    if (this.instance !== null) {
      return this.instance.resolveActiveSessionId(preferredSessionId);
    }
    if (preferredSessionId !== undefined && this.pendingBindings.has(preferredSessionId)) {
      return preferredSessionId;
    }
    return this.mountOrder.at(-1);
  }

  pruneSessions(): void {
    this.instance?.pruneSessions();
  }

  async start(sessionId: string): Promise<void> {
    if (this.disposed) return;
    if (this.instance !== null) {
      await this.instance.start(sessionId);
      return;
    }
    const set = this.pendingBindings.get(sessionId);
    const latest = set ? [...set].at(-1) : undefined;
    if (!latest || latest.locked) return;
    const real = await this.load();
    if (real === null) return;
    await real.start(sessionId);
  }

  stop(sessionId: string): void {
    this.instance?.stop(sessionId);
  }

  toggle(sessionId: string): void {
    if (this.disposed) return;
    if (this.instance !== null) {
      this.instance.toggle(sessionId);
      return;
    }
    const set = this.pendingBindings.get(sessionId);
    const latest = set ? [...set].at(-1) : undefined;
    if (latest?.available && !latest.locked) {
      void this.start(sessionId);
    }
  }

  cancel(sessionId: string): void {
    this.instance?.cancel(sessionId);
  }

  undo(sessionId: string): void {
    this.instance?.undo(sessionId);
  }

  rerecord(sessionId: string): void {
    if (this.instance !== null) {
      this.instance.rerecord(sessionId);
      return;
    }
    void this.start(sessionId);
  }

  send(sessionId: string): void {
    this.instance?.send(sessionId);
  }

  async retry(sessionId: string): Promise<void> {
    await this.instance?.retry(sessionId);
  }

  insert(sessionId: string): void {
    this.instance?.insert(sessionId);
  }

  discard(sessionId: string): void {
    this.instance?.discard(sessionId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingSubs.clear();
    this.captureListeners.clear();
    this.pendingBindings.clear();
    this.mountOrder.length = 0;
    this.instance?.dispose();
    this.instance = null;
  }
}
