// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { realtimeVoiceApi } from "../src/client/api.ts";
import { RealtimeVoice } from "../src/client/codex-realtime-voice/realtime-voice.ts";
import { LazyVoiceInput } from "../src/client/voice-input-loader.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: ((event?: Event) => void) | null = null;
  onstop: (() => void) | null = null;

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

class FakePeerConnection {
  connectionState = "new";
  iceGatheringState = "complete";
  localDescription: { type: string; sdp: string } | null = null;
  ontrack: ((ev: unknown) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  closed = false;

  addTrack(): void {}

  createDataChannel() {
    return { onclose: null as (() => void) | null };
  }

  async createOffer() {
    return { type: "offer", sdp: "v=0-offer" };
  }

  async setLocalDescription(desc: { type: string; sdp: string }) {
    this.localDescription = desc;
  }

  async setRemoteDescription() {}

  addEventListener(): void {}
  removeEventListener(): void {}

  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }

  emitState(state: string): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

describe("voice & realtime-voice desktop shell media activity reporting", () => {
  const reported: Array<{ source: string; active: boolean }> = [];
  let lastPeer: FakePeerConnection | null = null;
  const originalMediaDevices = navigator.mediaDevices;
  const originalRtc = globalThis.RTCPeerConnection;
  const originalAudio = globalThis.Audio;
  const originalMediaRecorder = globalThis.MediaRecorder;

  beforeEach(() => {
    reported.length = 0;
    lastPeer = null;
    (
      window as unknown as {
        __codexhostSetMediaActivity?: (source: string, active: boolean) => void;
      }
    ).__codexhostSetMediaActivity = (source, active) => {
      reported.push({ source, active });
    };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn(), enabled: true, onended: null }],
          getAudioTracks: () => [{ stop: vi.fn(), enabled: true, onended: null }],
        })),
      },
    });
    globalThis.RTCPeerConnection = class extends FakePeerConnection {
      constructor() {
        super();
        lastPeer = this;
      }
    } as unknown as typeof RTCPeerConnection;
    globalThis.Audio = class {
      srcObject: unknown = null;
      muted = false;
      pause = vi.fn();
      play = vi.fn(async () => {});
    } as unknown as typeof Audio;
    globalThis.MediaRecorder = FakeMediaRecorder as unknown as typeof MediaRecorder;
  });

  afterEach(() => {
    delete (window as unknown as { __codexhostSetMediaActivity?: unknown })
      .__codexhostSetMediaActivity;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: originalMediaDevices,
    });
    globalThis.RTCPeerConnection = originalRtc;
    globalThis.Audio = originalAudio;
    globalThis.MediaRecorder = originalMediaRecorder;
    vi.restoreAllMocks();
  });

  it("reports realtime-voice active across connecting, connected, and ending, and clears on idle or dispose", async () => {
    const startFlight = deferred<{ sdp: string }>();
    const stopFlight = deferred<void>();
    vi.spyOn(realtimeVoiceApi, "start").mockReturnValue(startFlight.promise);
    vi.spyOn(realtimeVoiceApi, "stop").mockReturnValue(stopFlight.promise);

    const voice = new RealtimeVoice();
    const sessionId = "session-rt-1" as SessionId;
    voice.toggle(sessionId, vi.fn());

    expect(voice.snapshot(sessionId).phase).toBe("connecting");
    expect(voice.hasMediaActivity()).toBe(true);
    expect(reported).toEqual([{ source: "realtime-voice", active: true }]);

    await vi.waitFor(() => expect(realtimeVoiceApi.start).toHaveBeenCalledTimes(1));
    startFlight.resolve({ sdp: "v=0-answer" });
    await Promise.resolve();
    await Promise.resolve();

    lastPeer?.emitState("connected");
    expect(voice.snapshot(sessionId).phase).toBe("connected");
    expect(voice.hasMediaActivity()).toBe(true);
    // No duplicate active=true IPC churn across connecting -> connected.
    expect(reported).toEqual([{ source: "realtime-voice", active: true }]);

    // Stopping enters `ending` while backend stop request is in-flight -> stays active.
    voice.stop();
    expect(voice.snapshot(sessionId).phase).toBe("ending");
    expect(voice.hasMediaActivity()).toBe(true);
    expect(reported).toEqual([{ source: "realtime-voice", active: true }]);

    // Once backend stop settles back to idle -> clears media activity.
    stopFlight.resolve();
    await vi.waitFor(() => expect(voice.snapshot(sessionId).phase).toBe("idle"));
    expect(voice.hasMediaActivity()).toBe(false);
    expect(reported).toEqual([
      { source: "realtime-voice", active: true },
      { source: "realtime-voice", active: false },
    ]);

    // Dispose immediately clears media activity even while ending stop is still pending.
    const secondStop = deferred<void>();
    vi.spyOn(realtimeVoiceApi, "start").mockResolvedValue({ sdp: "v=0-answer-2" });
    vi.spyOn(realtimeVoiceApi, "stop").mockReturnValue(secondStop.promise);
    voice.toggle(sessionId, vi.fn());
    await vi.waitFor(() => expect(realtimeVoiceApi.start).toHaveBeenCalledTimes(2));
    voice.dispose();
    expect(reported.at(-1)).toEqual({ source: "realtime-voice", active: false });
  });

  it("reports voice-recording active during recording and background transcribing, and clears on finish or dispose", async () => {
    const transcribeFlight = deferred<{ ok: true; text: string }>();
    const transcribe = vi.fn(() => transcribeFlight.promise);
    const voice = new LazyVoiceInput(transcribe);
    const actions = {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: vi.fn(() => true),
      persistDraft: vi.fn(),
      submit: vi.fn(),
    };
    const unbind = voice.bind("s-1", actions, false, true);

    await voice.start("s-1");
    expect(voice.getSnapshot("s-1").phase).toBe("recording");
    expect(reported).toEqual([{ source: "voice-recording", active: true }]);

    // Unmounting the composer during recording transitions to background `transcribing`
    // and MUST keep `voice-recording` active until transcription completes.
    unbind();
    expect(voice.getSnapshot("s-1").phase).toBe("transcribing");
    expect(reported).toEqual([{ source: "voice-recording", active: true }]);

    transcribeFlight.resolve({ ok: true, text: "hello world" });
    await vi.waitFor(() => expect(voice.getSnapshot("s-1").phase).toBe("idle"));
    expect(reported).toEqual([
      { source: "voice-recording", active: true },
      { source: "voice-recording", active: false },
    ]);

    // Dispose during active recording immediately clears media activity.
    const unbind2 = voice.bind("s-2", actions, false, true);
    await voice.start("s-2");
    expect(reported.at(-1)).toEqual({ source: "voice-recording", active: true });
    voice.dispose();
    unbind2();
    expect(reported.at(-1)).toEqual({ source: "voice-recording", active: false });
  });
});
