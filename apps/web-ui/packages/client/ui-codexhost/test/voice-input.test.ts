import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InputActions } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { VoiceTranscribeResult } from "@codexhost/shared-contracts";
import { VoiceInput } from "../src/client/voice-input.ts";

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

  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: (() => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(
    public readonly stream: FakeMediaStream,
    _options?: MediaRecorderOptions,
  ) {
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    this.state = "recording";
  }

  stop(): void {
    if (this.state !== "recording") return;
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio-bytes"], { type: this.mimeType }) });
    this.onstop?.();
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
    expect(releases).toEqual(["session-a"]);
    expect(streams[1]!.tracks[0]!.stopped).toBe(true);
    expect(voice.getSnapshot("session-a")).toEqual({ phase: "idle", seconds: 0 });
    expect(voice.getSnapshot("session-b")).toEqual({ phase: "idle", seconds: 0 });
  });
});
