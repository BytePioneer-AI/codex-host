import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputActions } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { GroupRoom, VoiceTranscribeResult } from "@codexhost/shared-contracts";
import { voiceApi } from "../src/client/api.ts";
import { spliceMentionDraft } from "../src/client/groups/GroupComposer.tsx";
import { serializeMentionDraft, type MentionDraft } from "../src/client/groups/reply-target.ts";
import {
  getLazyVoiceNoticePanelForTest,
  getLazyVoiceRecorderForTest,
  handleVoiceModuleLoadFailureForTest,
  VoiceLazyBoundary,
  VoiceNoticeFallback,
} from "../src/client/LazyVoiceControls.tsx";
import {
  groupVoiceKey,
  roomIdFromGroupVoiceKey,
  VoiceInput,
  type VoiceComposerActions,
} from "../src/client/voice-input.ts";
import {
  fallbackVoiceTranslate,
  getCachedVoiceStatusSnapshot,
  hasPendingVoiceStatusRetry,
  parentIdFromSideChatVoiceKey,
  refreshCachedVoiceStatus,
  resetCachedVoiceStatusForTest,
  resolveVoicePrimaryAction,
  retainVoiceStatusWatchers,
  sideChatVoiceKey,
  subscribeCachedVoiceStatus,
} from "../src/client/voice-status-store.ts";

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeMediaStreamTrack {
  stopped = false;
  stop = vi.fn(() => {
    this.stopped = true;
  });
}

class FakeMediaStream {
  readonly tracks = [new FakeMediaStreamTrack()];
  getTracks() {
    return this.tracks;
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = vi.fn(() => true);
  static asyncStop = false;
  static onConstruct: ((options?: MediaRecorderOptions) => void) | null = null;

  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: ((event?: { error?: unknown; message?: string }) => void) | null = null;
  onstop: (() => void) | null = null;
  private stopPending = false;

  constructor(
    public readonly stream: FakeMediaStream,
    public readonly options?: MediaRecorderOptions,
  ) {
    FakeMediaRecorder.onConstruct?.(options);
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    this.state = "recording";
  }

  stop(): void {
    if (this.state !== "recording") return;
    this.state = "inactive";
    if (FakeMediaRecorder.asyncStop) {
      this.stopPending = true;
      return;
    }
    this.finishStop();
  }

  finishStop(payload = "audio-bytes"): void {
    this.stopPending = false;
    this.ondataavailable?.({ data: new Blob([payload], { type: this.mimeType }) });
    this.onstop?.();
  }

  isStopPending(): boolean {
    return this.stopPending;
  }
}

interface FakeComposer {
  draft: string;
  draftRev: number;
  submitted: string[];
  persisted: string[];
  actions: InputActions;
  edit(nextDraft: string): void;
}

function createFakeComposer(initialDraft = ""): FakeComposer {
  const composer: FakeComposer = {
    draft: initialDraft,
    draftRev: 0,
    submitted: [],
    persisted: [],
    edit(nextDraft: string) {
      composer.draft = nextDraft;
      composer.draftRev += 1;
    },
    actions: {
      captureInsertion: vi.fn((placement?: "end") => {
        const at = placement === "end" ? composer.draft.length : composer.draft.length;
        return { start: at, end: at, draftRev: composer.draftRev };
      }),
      bindPrimaryAction: vi.fn(() => () => {}),
      insertText: vi.fn((text: string, span: { start: number; end: number; draftRev: number }) => {
        if (span.draftRev !== composer.draftRev) return false;
        composer.draft =
          composer.draft.slice(0, span.start) + text + composer.draft.slice(span.end);
        composer.draftRev += 1;
        return true;
      }),
      setDraft: vi.fn((text: string) => {
        composer.edit(text);
      }),
      persistDraft: vi.fn(() => {
        composer.persisted.push(composer.draft);
      }),
      addAttachments: vi.fn(() => true),
      removeAttachment: vi.fn(),
      pruneAttachments: vi.fn(),
      addResponseAnnotation: vi.fn(() => undefined),
      updateResponseAnnotation: vi.fn(),
      removeResponseAnnotation: vi.fn(),
      clearResponseAnnotations: vi.fn(),
      hoverResponseAnnotation: vi.fn(),
      submit: vi.fn(() => {
        composer.submitted.push(composer.draft);
        composer.draft = "";
        composer.draftRev += 1;
      }),
    },
  };
  return composer;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("VoiceInput per-session isolation", () => {
  const originalNavigator = globalThis.navigator;
  const originalMediaRecorder = globalThis.MediaRecorder;
  let getUserMedia: ReturnType<typeof vi.fn>;
  let streams: FakeMediaStream[];

  beforeEach(() => {
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.asyncStop = false;
    FakeMediaRecorder.onConstruct = null;
    streams = [];
    getUserMedia = vi.fn(async () => {
      const stream = new FakeMediaStream();
      streams.push(stream);
      return stream;
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: { getUserMedia },
      },
    });
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      value: FakeMediaRecorder,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      value: originalMediaRecorder,
    });
    vi.restoreAllMocks();
  });

  it("freezes a backgrounded native clip without a silence warning until done or cancelled", async () => {
    vi.useFakeTimers();
    const composer = createFakeComposer();
    let finish: ((seconds: number) => void) | undefined;
    const capture: boolean[] = [];
    const voice = new VoiceInput(async () => ({ ok: true, text: "kept" }), {
      onMicrophoneCaptureChange: (active) => capture.push(active),
    });
    const discarded: string[] = [];
    vi.stubGlobal("window", {
      __codexhostMobileVoiceRecorder: {
        version: 1,
        start: async () => {},
        onLevel: () => () => {},
        onCaptureFinished: (listener: (seconds: number) => void) => {
          finish = listener;
          return () => {
            finish = undefined;
          };
        },
        stop: async () => ({ audioBase64: "QUJD", mimeType: "audio/mp4" }),
        cancel: async () => {
          discarded.push("clip");
        },
      },
    });
    try {
      voice.bind("a", composer.actions, false, true);
      await voice.start("a");
      vi.advanceTimersByTime(4000);
      expect(voice.getSnapshot("a").silent).toBe(true);
      finish?.(5);
      vi.advanceTimersByTime(310000);
      expect(voice.getSnapshot("a")).toEqual({ phase: "paused", seconds: 5 });
      expect(capture).toEqual([true, false]);
      expect(resolveVoicePrimaryAction(voice, "a")?.disabled).toBe(false);
      voice.stop("a");
      await flushMicrotasks();
      expect(composer.draft).toBe("kept");
      await voice.start("a");
      finish?.(2);
      voice.cancel("a");
      expect(voice.getSnapshot("a").phase).toBe("idle");
      expect(discarded).toEqual(["clip"]);
      expect(finish).toBeUndefined();
    } finally {
      voice.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps session B clean and allows concurrent recording while session A transcribes in the background", async () => {
    const flights: Array<{ signal: AbortSignal; result: Deferred<VoiceTranscribeResult> }> = [];
    const transcribe = vi.fn((_audio: Blob, signal: AbortSignal) => {
      const result = deferred<VoiceTranscribeResult>();
      flights.push({ signal, result });
      return result.promise;
    });
    const released: string[] = [];
    const retainSession = vi.fn((sessionId: string) => ({
      release: () => {
        released.push(sessionId);
      },
    }));

    const voice = new VoiceInput(transcribe, { retainSession });
    const composerA = createFakeComposer("hello ");
    const composerB = createFakeComposer("");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("recording");

    voice.stop("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("transcribing");
    expect(retainSession).toHaveBeenCalledWith("session-a");
    expect(flights).toHaveLength(1);

    // Switch from A to B while A is transcribing.
    unbindA();
    const unbindB = voice.bind("session-b", composerB.actions, false, true);

    expect(voice.getSnapshot("session-b")).toEqual({ phase: "idle", seconds: 0 });
    expect(voice.resolveActiveSessionId()).toBe("session-b");

    // Cancelling the active session (B, e.g. pressing Escape in B) does not cancel A.
    const active = voice.resolveActiveSessionId()!;
    if (
      voice.getSnapshot(active).phase === "recording" ||
      voice.getSnapshot(active).phase === "transcribing"
    ) {
      voice.cancel(active);
    }
    expect(flights[0]!.signal.aborted).toBe(false);
    expect(voice.getSnapshot("session-a").phase).toBe("transcribing");

    // B can immediately start its own voice recording while A is still transcribing.
    await voice.start("session-b");
    expect(voice.getSnapshot("session-b").phase).toBe("recording");
    voice.stop("session-b");
    expect(flights).toHaveLength(2);

    // A's transcription returns in background and silently updates + persists A only.
    flights[0]!.result.resolve({ ok: true, text: "world" });
    await flushMicrotasks();

    expect(composerA.draft).toBe("hello world");
    expect(composerA.persisted).toEqual(["hello world"]);
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });
    expect(released).toEqual(["session-a"]);
    expect(composerB.draft).toBe("");
    expect(voice.getSnapshot("session-b").phase).toBe("transcribing");

    // B's transcription returns and fills B.
    flights[1]!.result.resolve({ ok: true, text: "from B" });
    await flushMicrotasks();

    expect(composerB.draft).toBe("from B");
    expect(composerB.persisted).toEqual(["from B"]);
    expect(voice.getSnapshot("session-b")).toEqual({ phase: "idle", seconds: 0 });
    expect(released).toEqual(["session-a", "session-b"]);

    unbindB();
    voice.dispose();
  });

  it("scopes the unplaced recovery card exclusively to session A when A's own draft changed", async () => {
    const flight = deferred<VoiceTranscribeResult>();
    const voice = new VoiceInput(() => flight.promise);
    const composerA = createFakeComposer("initial");
    const composerB = createFakeComposer("draft B");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    voice.stop("session-a");

    // A's draft is modified before transcription finishes, then user switches to B.
    composerA.edit("initial edited");
    unbindA();
    const unbindB = voice.bind("session-b", composerB.actions, false, true);

    flight.resolve({ ok: true, text: "spoken text" });
    await flushMicrotasks();

    expect(voice.getSnapshot("session-b")).toEqual({ phase: "idle", seconds: 0 });
    expect(voice.getSnapshot("session-a")).toEqual({
      phase: "text",
      seconds: 0,
      text: "spoken text",
    });
    expect(composerB.draft).toBe("draft B");

    // Switching back to A lets the user manually insert into A only.
    unbindB();
    const unbindA2 = voice.bind("session-a", composerA.actions, false, true);
    voice.insert("session-a");

    expect(composerA.draft).toBe("initial editedspoken text");
    expect(composerA.persisted).toEqual(["initial editedspoken text"]);
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });

    unbindA2();
    voice.dispose();
  });

  it("auto-stops recording and transcribes into session A when switching away mid-recording", async () => {
    const flight = deferred<VoiceTranscribeResult>();
    const transcribe = vi.fn(() => flight.promise);
    const retainSession = vi.fn(() => ({ release: vi.fn() }));
    const voice = new VoiceInput(transcribe, { retainSession });
    const composerA = createFakeComposer("");
    const composerB = createFakeComposer("");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("recording");

    // User switches away from A while recording is still active.
    unbindA();
    const unbindB = voice.bind("session-b", composerB.actions, false, true);

    expect(streams[0]!.tracks[0]!.stopped).toBe(true);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(retainSession).toHaveBeenCalledWith("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("transcribing");
    expect(voice.getSnapshot("session-b")).toEqual({ phase: "idle", seconds: 0 });

    // Microphone is already free for B to start recording.
    await voice.start("session-b");
    expect(voice.getSnapshot("session-b").phase).toBe("recording");
    voice.discard("session-b");

    flight.resolve({ ok: true, text: "captured before switch" });
    await flushMicrotasks();
    expect(composerA.draft).toBe("captured before switch");
    expect(composerA.persisted).toEqual(["captured before switch"]);

    unbindB();
    voice.dispose();
  });

  it("cancels a pending microphone permission request if the session unmounts first", async () => {
    const permission = deferred<FakeMediaStream>();
    getUserMedia.mockReturnValueOnce(permission.promise);
    const voice = new VoiceInput(vi.fn());
    const composerA = createFakeComposer("");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    const startPromise = voice.start("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("permission");

    unbindA();
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });

    const lateStream = new FakeMediaStream();
    permission.resolve(lateStream);
    await startPromise;
    expect(lateStream.tracks[0]!.stopped).toBe(true);
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });

    voice.dispose();
  });

  it("does not trigger a false recovery card when locked or available flickers in the same session", async () => {
    const flight = deferred<VoiceTranscribeResult>();
    const voice = new VoiceInput(() => flight.promise);
    const composerA = createFakeComposer("prefix ");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    voice.stop("session-a");

    // Simulate status refresh / transient lock toggle during transcription.
    voice.syncBinding("session-a", composerA.actions, true, false);
    voice.syncBinding("session-a", composerA.actions, false, true);

    flight.resolve({ ok: true, text: "suffix" });
    await flushMicrotasks();

    expect(composerA.draft).toBe("prefix suffix");
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });

    unbindA();
    voice.dispose();
  });

  it("aborts transcription and releases retention when the target session is deleted or archived", async () => {
    let present = true;
    const sessionListeners = new Set<() => void>();
    let capturedSignal: AbortSignal | undefined;
    const flight = deferred<VoiceTranscribeResult>();
    const release = vi.fn();
    const voice = new VoiceInput(
      (_audio, signal) => {
        capturedSignal = signal;
        return flight.promise;
      },
      {
        retainSession: () => ({ release }),
        isSessionPresent: (id) => (id === "session-a" ? present : true),
        subscribeSessions: (listener) => {
          sessionListeners.add(listener);
          return () => sessionListeners.delete(listener);
        },
      },
    );
    const composerA = createFakeComposer("");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    voice.stop("session-a");
    unbindA();

    present = false;
    for (const listener of sessionListeners) listener();

    expect(capturedSignal?.aborted).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });

    // Late resolution is ignored.
    flight.resolve({ ok: true, text: "too late" });
    await flushMicrotasks();
    expect(composerA.draft).toBe("");

    voice.dispose();
  });

  it("submits session A in the background on voice send without touching session B", async () => {
    const flight = deferred<VoiceTranscribeResult>();
    const voice = new VoiceInput(() => flight.promise);
    const composerA = createFakeComposer("ask: ");
    const composerB = createFakeComposer("stay here");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    voice.send("session-a");
    unbindA();

    const unbindB = voice.bind("session-b", composerB.actions, false, true);
    flight.resolve({ ok: true, text: "what is 1+1?" });
    await flushMicrotasks();

    expect(composerA.submitted).toEqual(["ask: what is 1+1?"]);
    expect(composerB.draft).toBe("stay here");
    expect(composerB.submitted).toEqual([]);
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });

    unbindB();
    voice.dispose();
  });

  it("releases all active recordings, in-flight requests, and retainers on dispose", async () => {
    const signals: AbortSignal[] = [];
    const releases: string[] = [];
    const voice = new VoiceInput(
      (_audio, signal) => {
        signals.push(signal);
        return new Promise<VoiceTranscribeResult>(() => {});
      },
      {
        retainSession: (sessionId) => ({
          release: () => {
            releases.push(sessionId);
          },
        }),
      },
    );
    const composerA = createFakeComposer("");
    const composerB = createFakeComposer("");

    voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    voice.stop("session-a");

    voice.bind("session-b", composerB.actions, false, true);
    await voice.start("session-b");

    voice.dispose();

    expect(signals[0]!.aborted).toBe(true);
    expect(releases).toEqual(["session-a", "session-b"]);
    expect(streams[1]!.tracks[0]!.stopped).toBe(true);
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });
    expect(voice.getSnapshot("session-b")).toEqual({ phase: "idle", seconds: 0 });
  });

  it("acquires retention as soon as recording starts and releases it on error, cancel, or discard", async () => {
    let activeRetains = 0;
    const retainSession = vi.fn(() => {
      activeRetains += 1;
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          activeRetains -= 1;
        },
      };
    });
    const voice = new VoiceInput(vi.fn(), { retainSession });
    const composerA = createFakeComposer("");
    const unbindA = voice.bind("session-a", composerA.actions, false, true);

    // Entering recording retains immediately (before unmount / stop).
    await voice.start("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("recording");
    expect(retainSession).toHaveBeenCalledTimes(1);
    expect(activeRetains).toBe(1);

    // Short cancel releases retention immediately.
    voice.cancel("session-a");
    expect(activeRetains).toBe(0);

    // Recorder error releases retention cleanly.
    await voice.start("session-a");
    expect(activeRetains).toBe(1);
    FakeMediaRecorder.instances.at(-1)!.onerror?.();
    expect(voice.getSnapshot("session-a").error).toBe("record-failed");
    expect(activeRetains).toBe(0);

    // Long cancel (> 15s) releases retention upon entering cancelled undo state.
    vi.useFakeTimers();
    try {
      voice.discard("session-a");
      await voice.start("session-a");
      expect(activeRetains).toBe(1);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(voice.getSnapshot("session-a").seconds).toBeGreaterThanOrEqual(15);
      voice.cancel("session-a");
      expect(voice.getSnapshot("session-a").phase).toBe("cancelled");
      expect(activeRetains).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    unbindA();
    voice.dispose();
    expect(activeRetains).toBe(0);
  });

  it("hands off retention to async submit on background voice send without dropping to zero mid-flight", async () => {
    let activeRetains = 0;
    let minRetainsDuringHandoff = Number.POSITIVE_INFINITY;
    const acquireRetain = () => {
      activeRetains += 1;
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          activeRetains -= 1;
          minRetainsDuringHandoff = Math.min(minRetainsDuringHandoff, activeRetains);
        },
      };
    };

    const submitSettlement = deferred<void>();
    const flight = deferred<VoiceTranscribeResult>();
    const voice = new VoiceInput(() => flight.promise, {
      retainSession: () => acquireRetain(),
    });
    const composerA = createFakeComposer("ask: ");
    const baseSubmit = composerA.actions.submit;
    composerA.actions.submit = vi.fn(() => {
      baseSubmit();
      const submitRetain = acquireRetain();
      void submitSettlement.promise.finally(() => submitRetain.release());
    });

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    voice.send("session-a");
    unbindA();

    expect(activeRetains).toBe(1);
    flight.resolve({ ok: true, text: "hello background" });
    await flushMicrotasks();

    // VoiceInput released its retain only after submit() acquired its own async submit retain.
    expect(composerA.submitted).toEqual(["ask: hello background"]);
    expect(activeRetains).toBe(1);
    expect(minRetainsDuringHandoff).toBe(1);

    // Once async submission settles, total retains drop back to 0.
    submitSettlement.resolve();
    await flushMicrotasks();
    expect(activeRetains).toBe(0);

    voice.dispose();
  });

  it("preserves failed audio and recovery card when rerecord is blocked by lock or pending permission", async () => {
    const flight = deferred<VoiceTranscribeResult>();
    const voice = new VoiceInput(() => flight.promise);
    const composerA = createFakeComposer("");
    const composerB = createFakeComposer("");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    voice.stop("session-a");
    flight.resolve({ ok: false, error: { code: "network" } });
    await flushMicrotasks();
    expect(voice.getSnapshot("session-a").phase).toBe("failed");

    // When session A is locked, rerecord must not drop the failed audio/notice.
    voice.syncBinding("session-a", composerA.actions, true, true);
    voice.rerecord("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("failed");

    // When another session is waiting on microphone permission, rerecord must not drop A's audio.
    voice.syncBinding("session-a", composerA.actions, false, true);
    const unbindB = voice.bind("session-b", composerB.actions, false, true);
    const pendingPermission = deferred<FakeMediaStream>();
    getUserMedia.mockReturnValueOnce(pendingPermission.promise);
    const startB = voice.start("session-b");
    expect(voice.getSnapshot("session-b").phase).toBe("permission");

    voice.rerecord("session-a");
    expect(voice.getSnapshot("session-a").phase).toBe("failed");

    // Once B's permission clears, A can rerecord normally.
    unbindB();
    pendingPermission.resolve(new FakeMediaStream());
    await startB;

    voice.rerecord("session-a");
    await flushMicrotasks();
    expect(voice.getSnapshot("session-a").phase).toBe("recording");

    unbindA();
    voice.dispose();
  });

  it("handles async MediaRecorder.stop drain while another session immediately grabs the microphone", async () => {
    FakeMediaRecorder.asyncStop = true;
    const flights: Array<Deferred<VoiceTranscribeResult>> = [];
    const voice = new VoiceInput(() => {
      const next = deferred<VoiceTranscribeResult>();
      flights.push(next);
      return next.promise;
    });
    const composerA = createFakeComposer("A: ");
    const composerB = createFakeComposer("B: ");

    const unbindA = voice.bind("session-a", composerA.actions, false, true);
    await voice.start("session-a");
    const recorderA = FakeMediaRecorder.instances[0]!;
    const streamA = streams[0]!;

    // Switch away from A: recorderA.stop() is now draining asynchronously.
    unbindA();
    expect(recorderA.isStopPending()).toBe(true);
    expect(voice.getSnapshot("session-a").phase).toBe("transcribing");

    // B mounts and immediately starts recording before recorderA.onstop fires.
    const unbindB = voice.bind("session-b", composerB.actions, false, true);
    await voice.start("session-b");
    const recorderB = FakeMediaRecorder.instances[1]!;
    const streamB = streams[1]!;
    expect(voice.getSnapshot("session-b").phase).toBe("recording");
    expect(streamB.tracks[0]!.stopped).toBe(false);

    // recorderA finishes draining: stops ONLY streamA and starts A's transcription without disturbing B.
    recorderA.finishStop("chunk-a");
    expect(streamA.tracks[0]!.stopped).toBe(true);
    expect(streamB.tracks[0]!.stopped).toBe(false);
    expect(recorderB.state).toBe("recording");
    expect(voice.getSnapshot("session-b").phase).toBe("recording");
    expect(flights).toHaveLength(1);

    flights[0]!.resolve({ ok: true, text: "done A" });
    await flushMicrotasks();
    expect(composerA.draft).toBe("A: done A");
    expect(composerB.draft).toBe("B: ");

    // Finish B as well.
    voice.stop("session-b");
    recorderB.finishStop("chunk-b");
    expect(streamB.tracks[0]!.stopped).toBe(true);
    expect(flights).toHaveLength(2);

    flights[1]!.resolve({ ok: true, text: "done B" });
    await flushMicrotasks();
    expect(composerB.draft).toBe("B: done B");

    unbindB();
    voice.dispose();
  });

  it("converts recorded audio to 16kHz WAV before upload only when audioFormat is wav", async () => {
    const uploaded: Blob[] = [];
    const wavBlob = new Blob(["RIFFwav"], { type: "audio/wav" });
    const prepareWavAudio = vi.fn(async () => wavBlob);
    const voice = new VoiceInput(
      async (audio) => {
        uploaded.push(audio);
        return { ok: true, text: "ok" };
      },
      { prepareWavAudio },
    );
    const composer = createFakeComposer("");
    const unbind = voice.bind("session-wav", composer.actions, false, true);

    // Native mode skips WAV conversion.
    voice.setAudioFormat("native");
    await voice.start("session-wav");
    voice.stop("session-wav");
    await flushMicrotasks();
    expect(prepareWavAudio).not.toHaveBeenCalled();
    expect(uploaded[0]?.type).toBe("audio/webm;codecs=opus");

    // WAV mode invokes 16kHz WAV conversion before calling transcribe.
    voice.setAudioFormat("wav");
    await voice.start("session-wav");
    voice.stop("session-wav");
    await flushMicrotasks();
    expect(prepareWavAudio).toHaveBeenCalledOnce();
    expect(prepareWavAudio.mock.calls[0]?.[1]).toBe(16000);
    expect(uploaded[1]).toBe(wavBlob);

    unbind();
    voice.dispose();
  });

  it.each(["NotAllowedError", "PermissionDeniedError"] as const)(
    "maps %s to shell-permission-denied inside the Android shell and permission-denied in a regular browser",
    async (errorName) => {
      const voice = new VoiceInput(vi.fn());
      const composer = createFakeComposer("");
      const unbind = voice.bind("session-perm", composer.actions, false, true);

      // Android shell exposes __codexhostAndroidHostSwitcher on window.
      vi.stubGlobal("window", {
        isSecureContext: true,
        __codexhostAndroidHostSwitcher: { openHostSwitcher: () => {} },
      });
      getUserMedia.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: errorName }));
      await voice.start("session-perm");
      expect(voice.getSnapshot("session-perm")).toEqual({
        phase: "idle",
        seconds: 0,
        error: "shell-permission-denied",
      });

      // Regular browser (no native shell markers) maps to browser site-settings guidance.
      vi.stubGlobal("window", { isSecureContext: true });
      getUserMedia.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: errorName }));
      await voice.start("session-perm");
      expect(voice.getSnapshot("session-perm")).toEqual({
        phase: "idle",
        seconds: 0,
        error: "permission-denied",
      });

      unbind();
      voice.dispose();
    },
  );

  it("maps SecurityError in a non-secure context to browser-unsupported", async () => {
    vi.stubGlobal("window", { isSecureContext: false });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const voice = new VoiceInput(vi.fn());
    const composer = createFakeComposer("");
    const unbind = voice.bind("session-insecure", composer.actions, false, true);

    getUserMedia.mockRejectedValueOnce(
      Object.assign(new Error("Only secure origins are allowed"), { name: "SecurityError" }),
    );
    await voice.start("session-insecure");

    expect(voice.getSnapshot("session-insecure")).toEqual({
      phase: "idle",
      seconds: 0,
      error: "browser-unsupported",
    });
    expect(warn).not.toHaveBeenCalled();

    unbind();
    voice.dispose();
  });

  it("falls back once to optionless MediaRecorder when mimeType construction throws NotSupportedError", async () => {
    const constructCalls: Array<MediaRecorderOptions | undefined> = [];
    FakeMediaRecorder.onConstruct = (options) => {
      constructCalls.push(options);
      if (options?.mimeType) {
        throw Object.assign(new Error("mimeType unsupported"), { name: "NotSupportedError" });
      }
    };

    const transcribe = vi.fn(async () => ({ ok: true as const, text: "fallback works" }));
    const voice = new VoiceInput(transcribe);
    const composer = createFakeComposer("");
    const unbind = voice.bind("session-fallback", composer.actions, false, true);

    await voice.start("session-fallback");
    expect(voice.getSnapshot("session-fallback").phase).toBe("recording");
    expect(constructCalls).toEqual([
      { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 32_000 },
      undefined,
    ]);

    voice.stop("session-fallback");
    await flushMicrotasks();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(composer.draft).toBe("fallback works");

    unbind();
    voice.dispose();
  });

  it("keeps record-failed state and emits lightweight console.warn on start catch and recorder.onerror", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const voice = new VoiceInput(vi.fn());
    const composer = createFakeComposer("");
    const unbind = voice.bind("session-fail", composer.actions, false, true);

    getUserMedia.mockRejectedValueOnce(
      Object.assign(new Error("Could not start audio source"), { name: "NotReadableError" }),
    );
    await voice.start("session-fail");
    expect(voice.getSnapshot("session-fail")).toEqual({
      phase: "idle",
      seconds: 0,
      error: "record-failed",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("NotReadableError: Could not start audio source"),
    );

    warn.mockClear();
    await voice.start("session-fail");
    expect(voice.getSnapshot("session-fail").phase).toBe("recording");
    FakeMediaRecorder.instances.at(-1)!.onerror?.({
      error: Object.assign(new Error("Encoder error"), { name: "UnknownError" }),
    });
    expect(voice.getSnapshot("session-fail")).toEqual({
      phase: "idle",
      seconds: 0,
      error: "record-failed",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("UnknownError: Encoder error"));

    unbind();
    voice.dispose();
  });
});

function makeGroupRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: "room-voice-1",
    title: "Voice Room",
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: [
      {
        memberId: "m-alice",
        threadId: "thread-alice",
        handle: "alice",
        displayName: "Alice",
        harnessId: "claude-code",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
      },
      {
        memberId: "m-bob",
        threadId: "thread-bob",
        handle: "bob",
        displayName: "Bob",
        harnessId: "codex",
        status: "active",
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
      },
    ],
    ...overrides,
  };
}

describe("Side Chat voice keys", () => {
  it.each([
    ["parent-1", undefined],
    ["parent-1", "child-1"],
    ["host:parent/1", "child:1"],
    ["new", "child-1"],
  ])("resolves the owning parent of %s / %s", (parentId, childId) => {
    expect(parentIdFromSideChatVoiceKey(sideChatVoiceKey(parentId, childId))).toBe(parentId);
  });

  it("ignores ordinary and group voice keys", () => {
    expect(parentIdFromSideChatVoiceKey("session-1")).toBeUndefined();
    expect(parentIdFromSideChatVoiceKey(groupVoiceKey("room-1"))).toBeUndefined();
  });
});

describe("Group chat voice input integration", () => {
  const originalNavigator = globalThis.navigator;
  const originalMediaRecorder = globalThis.MediaRecorder;

  beforeEach(() => {
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.asyncStop = false;
    resetCachedVoiceStatusForTest();
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: vi.fn(async () => new FakeMediaStream()),
        },
      },
    });
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      value: FakeMediaRecorder,
    });
  });

  afterEach(() => {
    resetCachedVoiceStatusForTest();
    vi.unstubAllGlobals();
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
    Object.defineProperty(globalThis, "MediaRecorder", {
      configurable: true,
      value: originalMediaRecorder,
    });
    vi.restoreAllMocks();
  });

  it("maps group voice keys cleanly and inserts transcribed text at cursor while preserving mention spans", async () => {
    const room = makeGroupRoom();
    const key = groupVoiceKey(room.roomId);
    expect(key).toBe("group:room-voice-1");
    expect(roomIdFromGroupVoiceKey(key)).toBe(room.roomId);
    expect(roomIdFromGroupVoiceKey("session-1")).toBeUndefined();

    // Direct splice check: inserting between two mentions preserves both spans and shifts the trailing span.
    const initial: MentionDraft = {
      text: "@Alice  @Bob",
      spans: [
        { start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" },
        { start: 8, end: 12, token: "@Bob", label: "Bob", target: "m-bob" },
      ],
    };
    const spliced = spliceMentionDraft(initial, 7, 7, "check logs");
    expect(spliced.draft.text).toBe("@Alice check logs @Bob");
    expect(spliced.nextCursor).toBe(17);
    expect(spliced.draft.spans).toEqual([
      { start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" },
      { start: 18, end: 22, token: "@Bob", label: "Bob", target: "m-bob" },
    ]);
    expect(serializeMentionDraft(spliced.draft, room.members)).toBe(
      "[@Alice](group-member://m-alice) check logs [@Bob](group-member://m-bob)",
    );

    // End-to-end VoiceInput with narrowed 4-method VoiceComposerActions (no InputActions required).
    const flight = deferred<VoiceTranscribeResult>();
    const retainSession = vi.fn((id: string) =>
      roomIdFromGroupVoiceKey(id) !== undefined ? undefined : { release: vi.fn() },
    );
    const voice = new VoiceInput(() => flight.promise, { retainSession });

    let draft: MentionDraft = initial;
    let draftRev = 0;
    let cursor = 7;
    const sent: string[] = [];
    const groupActions: VoiceComposerActions = {
      captureInsertion: (placement) => {
        const at = placement === "end" ? draft.text.length : cursor;
        return { start: at, end: at, draftRev };
      },
      insertText: (text, span) => {
        if (span.draftRev !== draftRev) return false;
        const next = spliceMentionDraft(draft, span.start, span.end, text);
        draft = next.draft;
        cursor = next.nextCursor;
        draftRev += 1;
        return true;
      },
      persistDraft: () => {},
      submit: () => {
        sent.push(serializeMentionDraft(draft, room.members));
        draft = { text: "", spans: [] };
        draftRev += 1;
      },
    };

    const unbind = voice.bind(key, groupActions, false, true);
    await voice.start(key);
    expect(voice.getSnapshot(key).phase).toBe("recording");
    voice.stop(key);
    expect(retainSession).toHaveBeenCalledWith(key);

    flight.resolve({ ok: true, text: "please review" });
    await flushMicrotasks();

    expect(draft.text).toBe("@Alice please review @Bob");
    expect(serializeMentionDraft(draft, room.members)).toBe(
      "[@Alice](group-member://m-alice) please review [@Bob](group-member://m-bob)",
    );
    expect(sent).toEqual([]);
    expect(voice.getSnapshot(key).phase).toBe("idle");

    unbind();
    voice.dispose();
  });

  it("supports transcribe-and-send on group voice actions and shares microphone exclusivity with 1:1 sessions", async () => {
    const room = makeGroupRoom({ roomId: "room-send" });
    const groupKey = groupVoiceKey(room.roomId);
    const flights: Array<Deferred<VoiceTranscribeResult>> = [];
    const voice = new VoiceInput(() => {
      const next = deferred<VoiceTranscribeResult>();
      flights.push(next);
      return next.promise;
    });

    let groupDraft: MentionDraft = {
      text: "@Alice ",
      spans: [{ start: 0, end: 6, token: "@Alice", label: "Alice", target: "m-alice" }],
    };
    let groupRev = 0;
    const groupSent: string[] = [];
    const groupActions: VoiceComposerActions = {
      captureInsertion: (placement) => {
        const at = placement === "end" ? groupDraft.text.length : groupDraft.text.length;
        return { start: at, end: at, draftRev: groupRev };
      },
      insertText: (text, span) => {
        if (span.draftRev !== groupRev) return false;
        groupDraft = spliceMentionDraft(groupDraft, span.start, span.end, text).draft;
        groupRev += 1;
        return true;
      },
      persistDraft: () => {},
      submit: () => {
        groupSent.push(serializeMentionDraft(groupDraft, room.members));
        groupDraft = { text: "", spans: [] };
        groupRev += 1;
      },
    };
    const dmComposer = createFakeComposer("DM: ");

    const unbindGroup = voice.bind(groupKey, groupActions, false, true);
    const unbindDm = voice.bind("session-dm", dmComposer.actions, false, true);

    // Start recording in DM, then start recording in Group: DM recording stops cleanly and transcribes.
    await voice.start("session-dm");
    expect(voice.getSnapshot("session-dm").phase).toBe("recording");
    await voice.start(groupKey);
    expect(voice.getSnapshot("session-dm").phase).toBe("transcribing");
    expect(voice.getSnapshot(groupKey).phase).toBe("recording");

    // Transcribe-and-send from the group room appends at end and submits with serialized mentions.
    voice.send(groupKey);
    expect(voice.getSnapshot(groupKey).phase).toBe("transcribing");
    expect(flights).toHaveLength(2);

    flights[0]!.resolve({ ok: true, text: "hello dm" });
    flights[1]!.resolve({ ok: true, text: "ship it" });
    await flushMicrotasks();

    expect(dmComposer.draft).toBe("DM: hello dm");
    expect(groupSent).toEqual(["[@Alice](group-member://m-alice) ship it"]);
    expect(groupDraft.text).toBe("");
    expect(voice.getSnapshot(groupKey).phase).toBe("idle");

    unbindDm();
    unbindGroup();
    voice.dispose();
  });

  it("resolves shared primary-action gating consistently across voice phases", () => {
    const voice = new VoiceInput(async () => ({ ok: true, text: "ok" }));
    const sendSpy = vi.spyOn(voice, "send").mockImplementation(() => {});
    const targetId = groupVoiceKey("room-phase-check");

    expect(resolveVoicePrimaryAction(undefined, targetId, "recording")).toBeUndefined();
    for (const phase of ["idle", "failed", "text", "cancelled"] as const) {
      expect(resolveVoicePrimaryAction(voice, targetId, phase)).toBeUndefined();
    }
    for (const phase of ["permission", "transcribing"] as const) {
      expect(resolveVoicePrimaryAction(voice, targetId, phase)?.disabled).toBe(true);
    }

    const recordingAction = resolveVoicePrimaryAction(voice, targetId, "recording");
    expect(recordingAction?.disabled).toBe(false);
    recordingAction?.run();
    expect(sendSpy).toHaveBeenCalledWith(targetId);

    voice.dispose();
  });
});

function installFakeVisibilityHost() {
  const docListeners = new Map<string, Set<EventListener>>();
  const winListeners = new Map<string, Set<EventListener>>();
  let visibilityState: DocumentVisibilityState = "visible";
  let shellHidden = false;

  const doc = {
    get visibilityState() {
      return visibilityState;
    },
    documentElement: {
      hasAttribute: (name: string) => name === "data-codexhost-window-hidden" && shellHidden,
    },
    addEventListener: (type: string, listener: EventListener) => {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      docListeners.get(type)?.delete(listener);
    },
  };
  const win = {
    addEventListener: (type: string, listener: EventListener) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      winListeners.get(type)?.delete(listener);
    },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);

  return {
    setVisibility(next: DocumentVisibilityState) {
      visibilityState = next;
      const event = { type: "visibilitychange" } as Event;
      for (const listener of [...(docListeners.get("visibilitychange") ?? [])]) listener(event);
    },
    setShellHidden(hidden: boolean) {
      shellHidden = hidden;
      const event = { type: "codexhost:window-hidden-change", detail: { hidden } } as Event;
      for (const listener of [...(winListeners.get("codexhost:window-hidden-change") ?? [])]) {
        listener(event);
      }
    },
    emitOnline() {
      const event = { type: "online" } as Event;
      for (const listener of [...(winListeners.get("online") ?? [])]) listener(event);
    },
    listenerCounts() {
      return {
        visibility: docListeners.get("visibilitychange")?.size ?? 0,
        online: winListeners.get("online")?.size ?? 0,
        shellHidden: winListeners.get("codexhost:window-hidden-change")?.size ?? 0,
      };
    },
  };
}

describe("voice-status-store resilience and recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetCachedVoiceStatusForTest();
  });

  afterEach(() => {
    resetCachedVoiceStatusForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("preserves confirmed available=true across transient failures and recovers with bounded backoff", async () => {
    installFakeVisibilityHost();
    const statusSpy = vi
      .spyOn(voiceApi, "status")
      .mockResolvedValueOnce({ available: true, audioFormat: "wav" })
      .mockRejectedValueOnce(new Error("voice/unavailable"))
      .mockRejectedValueOnce(new Error("voice/unavailable"))
      .mockRejectedValueOnce(new Error("voice/unavailable"))
      .mockResolvedValueOnce({ available: true, audioFormat: "native" });

    const release = retainVoiceStatusWatchers();
    await refreshCachedVoiceStatus();
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "wav",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(false);

    // Transient failure must not erase the last confirmed available status.
    await refreshCachedVoiceStatus({ force: true });
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "wav",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(true);
    expect(statusSpy).toHaveBeenCalledTimes(2);

    // Bounded retries fire at 2s -> 5s -> 15s and recover on the 3rd attempt.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(statusSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusSpy).toHaveBeenCalledTimes(3);
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "wav",
      loaded: true,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(statusSpy).toHaveBeenCalledTimes(4);
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "wav",
      loaded: true,
    });

    await vi.advanceTimersByTimeAsync(15_000);
    expect(statusSpy).toHaveBeenCalledTimes(5);
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "native",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(false);

    // No further polling after recovery.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(statusSpy).toHaveBeenCalledTimes(5);
    release();
  });

  it("caps automatic retries at 3 attempts and recovers on online, visibility, shell reveal, or reconnect", async () => {
    const env = installFakeVisibilityHost();
    const statusSpy = vi.spyOn(voiceApi, "status").mockRejectedValue(new Error("offline"));

    const unsub = subscribeCachedVoiceStatus(() => {});
    await flushMicrotasks();
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: false,
      audioFormat: "native",
      loaded: false,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(true);
    expect(statusSpy).toHaveBeenCalledTimes(1);

    // Exhaust 2s -> 5s -> 15s retries.
    await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 15_000);
    expect(statusSpy).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(statusSpy).toHaveBeenCalledTimes(4);
    expect(hasPendingVoiceStatusRetry()).toBe(true);

    // Cold-start failure must not have stamped fetchedAt; online resets the retry budget
    // so a transient failure on the first post-online check still recovers 2s later.
    statusSpy
      .mockRejectedValueOnce(new Error("host-reconnecting"))
      .mockResolvedValueOnce({ available: true, audioFormat: "native" });
    env.emitOnline();
    await flushMicrotasks();
    expect(statusSpy).toHaveBeenCalledTimes(5);
    expect(hasPendingVoiceStatusRetry()).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(statusSpy).toHaveBeenCalledTimes(6);
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "native",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(false);

    // Fail again while hidden -> retry timer pauses until visible or shell reveal (even within 30s).
    statusSpy.mockRejectedValueOnce(new Error("transient"));
    await refreshCachedVoiceStatus({ force: true });
    expect(hasPendingVoiceStatusRetry()).toBe(true);
    env.setShellHidden(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(statusSpy).toHaveBeenCalledTimes(7);

    statusSpy.mockResolvedValueOnce({ available: true, audioFormat: "wav" });
    env.setShellHidden(false);
    await flushMicrotasks();
    expect(statusSpy).toHaveBeenCalledTimes(8);
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "wav",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(false);

    // Releasing the last subscriber cleans up all listeners and pending retry state.
    unsub();
    expect(env.listenerCounts()).toEqual({ visibility: 0, online: 0, shellHidden: 0 });
  });

  it("arms pending retry when watchers retain after an early cold-start failure", async () => {
    installFakeVisibilityHost();
    const statusSpy = vi
      .spyOn(voiceApi, "status")
      .mockRejectedValueOnce(new Error("cold-start-offline"))
      .mockResolvedValueOnce({ available: true, audioFormat: "native" });

    // Cold-start probe fails before any retainer or subscriber attaches.
    await refreshCachedVoiceStatus();
    expect(hasPendingVoiceStatusRetry()).toBe(true);
    expect(statusSpy).toHaveBeenCalledTimes(1);

    const release = retainVoiceStatusWatchers();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(statusSpy).toHaveBeenCalledTimes(2);
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "native",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(false);
    release();
  });

  it("applies authoritative available=false responses and respects the 30s visibility throttle", async () => {
    const env = installFakeVisibilityHost();
    const statusSpy = vi
      .spyOn(voiceApi, "status")
      .mockResolvedValueOnce({ available: true, audioFormat: "native" })
      .mockResolvedValueOnce({ available: false, audioFormat: "native" });

    const release = retainVoiceStatusWatchers();
    await refreshCachedVoiceStatus();
    expect(getCachedVoiceStatusSnapshot().available).toBe(true);

    // Authoritative server response hides voice and clears retry flag.
    await refreshCachedVoiceStatus({ force: true });
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: false,
      audioFormat: "native",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(false);

    // Visibility resume within 30s does not refetch an authoritative result.
    env.setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(10_000);
    env.setVisibility("visible");
    await flushMicrotasks();
    expect(statusSpy).toHaveBeenCalledTimes(2);

    // After 30s, visibility resume refreshes again.
    statusSpy.mockResolvedValueOnce({ available: true, audioFormat: "native" });
    env.setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(25_000);
    env.setVisibility("visible");
    await flushMicrotasks();
    expect(statusSpy).toHaveBeenCalledTimes(3);
    expect(getCachedVoiceStatusSnapshot().available).toBe(true);

    release();
  });

  it("resets retry budget when a recovery event arrives during an in-flight retry", async () => {
    installFakeVisibilityHost();
    const first = deferred<{ available: boolean; audioFormat?: "native" | "wav" }>();
    const statusSpy = vi
      .spyOn(voiceApi, "status")
      .mockRejectedValueOnce(new Error("initial-fail"))
      .mockRejectedValueOnce(new Error("retry-1"))
      .mockRejectedValueOnce(new Error("retry-2"))
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce({ available: true, audioFormat: "native" });

    const release = retainVoiceStatusWatchers();
    await refreshCachedVoiceStatus();
    expect(statusSpy).toHaveBeenCalledTimes(1);

    // Advance into the 3rd automatic retry while keeping it in flight.
    await vi.advanceTimersByTimeAsync(2_000 + 5_000 + 15_000);
    expect(statusSpy).toHaveBeenCalledTimes(4);

    // A recovery event arriving in flight reuses the request AND resets the retry budget.
    const samePromise = refreshCachedVoiceStatus({ resetRetry: true });
    expect(statusSpy).toHaveBeenCalledTimes(4);

    first.reject(new Error("retry-3-failed"));
    await samePromise;
    await flushMicrotasks();

    // Fresh budget schedules another retry at 2s and recovers.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(statusSpy).toHaveBeenCalledTimes(5);
    expect(getCachedVoiceStatusSnapshot()).toEqual({
      available: true,
      audioFormat: "native",
      loaded: true,
    });
    expect(hasPendingVoiceStatusRetry()).toBe(false);
    release();
  });

  it("isolates lazy voice render errors, cancels on error, recreates lazy wrappers, and keeps notice fallback actionable", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onError = vi.fn();
    const child = createElement("span", null, "ok");
    const fallback = createElement("span", null, "fallback");
    const boundary = new VoiceLazyBoundary({
      resetKey: "s1:recording",
      onError,
      fallback,
      children: (attempt) => createElement("span", null, `attempt-${attempt}`),
    });

    expect(boundary.render()).toEqual(createElement("span", null, "attempt-0"));
    expect(VoiceLazyBoundary.getDerivedStateFromError()).toEqual({ failed: true });

    const boom = new Error("chunk failed");
    boundary.state = { failed: true, resetKey: "s1:recording", attempt: 0 };
    boundary.componentDidCatch(boom);
    expect(errSpy).toHaveBeenCalledWith("Voice control render failed:", boom);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(boundary.render()).toBe(fallback);

    // Unchanged resetKey stays isolated; changed session/phase resets and increments attempt.
    expect(
      VoiceLazyBoundary.getDerivedStateFromProps(
        { resetKey: "s1:recording", children: child },
        boundary.state,
      ),
    ).toBeNull();
    expect(
      VoiceLazyBoundary.getDerivedStateFromProps(
        { resetKey: "s2:recording", children: child },
        boundary.state,
      ),
    ).toEqual({ resetKey: "s2:recording", failed: false, attempt: 1 });

    // A rejected module load replaces both lazy wrappers so the next render retries import().
    const prevRecorder = getLazyVoiceRecorderForTest();
    const prevNotice = getLazyVoiceNoticePanelForTest();
    handleVoiceModuleLoadFailureForTest();
    expect(getLazyVoiceRecorderForTest()).not.toBe(prevRecorder);
    expect(getLazyVoiceNoticePanelForTest()).not.toBe(prevNotice);

    // Actionable fallback renders transcript text and copy/insert/discard without the lazy chunk.
    const fakeVoice = {
      getSnapshot: () => ({ phase: "text" as const, seconds: 0, text: "hello transcript" }),
      subscribe: () => () => {},
      insert: vi.fn(),
      discard: vi.fn(),
    } as unknown as Parameters<typeof VoiceNoticeFallback>[0]["voice"];
    const html = renderToStaticMarkup(
      createElement(VoiceNoticeFallback, {
        voice: fakeVoice,
        sessionId: "s1",
        t: fallbackVoiceTranslate,
      }),
    );
    expect(html).toContain("hello transcript");
    expect(html).toContain("Discard");
    expect(html).toContain("Copy");
    expect(html).toContain("Insert at cursor");
  });
});
