import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import { realtimeVoiceApi } from "./api.ts";

type Phase = "idle" | "connecting" | "connected";
type Call = {
  sessionId: string;
  voiceSessionId: string;
  peer?: RTCPeerConnection;
  mic?: MediaStream;
  player?: HTMLAudioElement;
  requested?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

export class RealtimeVoice {
  #call: Call | undefined;
  #phase: Phase = "idle";
  readonly #listeners = new Set<() => void>();

  snapshot = (): Phase => this.#phase;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #publish(phase: Phase): void {
    this.#phase = phase;
    for (const listener of this.#listeners) listener();
  }

  toggle(sessionId: string, onError: (error: unknown) => void): void {
    if (this.#call) {
      this.stop();
    } else {
      void this.#start(sessionId, onError);
    }
  }

  async #start(sessionId: string, onError: (error: unknown) => void): Promise<void> {
    const call: Call = { sessionId, voiceSessionId: randomUUID() };
    this.#call = call;
    this.#publish("connecting");
    const fail = (error?: unknown) => {
      if (this.#call !== call) return;
      this.stop();
      onError(error);
    };
    try {
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (this.#call !== call) {
        mic.getTracks().forEach((track) => track.stop());
        return;
      }
      call.mic = mic;
      const peer = new RTCPeerConnection();
      call.peer = peer;
      const player = new Audio();
      call.player = player;
      peer.ontrack = ({ track, streams }) => {
        player.srcObject = streams[0] ?? new MediaStream([track]);
        void player.play().catch(fail);
      };
      peer.onconnectionstatechange = () => {
        if (this.#call !== call) return;
        if (peer.connectionState === "connected") {
          clearTimeout(call.timer);
          this.#publish("connected");
        } else if (peer.connectionState === "failed" || peer.connectionState === "closed") {
          fail();
        }
      };
      for (const track of mic.getAudioTracks()) {
        peer.addTrack(track, mic);
        track.onended = () => fail();
      }
      const channel = peer.createDataChannel("oai-events");
      channel.onclose = () => fail();
      await peer.setLocalDescription(await peer.createOffer());
      if (peer.iceGatheringState !== "complete") {
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timeout);
            peer.removeEventListener("icegatheringstatechange", changed);
            resolve();
          };
          const changed = () => {
            if (peer.iceGatheringState === "complete") done();
          };
          const timeout = setTimeout(done, 2_000);
          peer.addEventListener("icegatheringstatechange", changed);
        });
      }
      if (this.#call !== call) return;
      const sdp = peer.localDescription?.sdp;
      if (!sdp) throw new Error("Missing WebRTC offer");
      call.requested = true;
      const answer = await realtimeVoiceApi.start(call.sessionId, call.voiceSessionId, sdp);
      if (this.#call !== call) {
        // The early stop can arrive before the Host has admitted the start.
        void realtimeVoiceApi.stop(call.sessionId, call.voiceSessionId).catch(() => undefined);
        return;
      }
      call.timer = setTimeout(fail, 25_000);
      await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    } catch (error) {
      fail(error);
    }
  }

  stop = (): void => {
    const call = this.#call;
    if (!call) return;
    this.#call = undefined;
    clearTimeout(call.timer);
    call.peer?.close();
    call.mic?.getTracks().forEach((track) => track.stop());
    if (call.player) {
      call.player.pause();
      call.player.srcObject = null;
    }
    if (call.requested) {
      void realtimeVoiceApi.stop(call.sessionId, call.voiceSessionId).catch(() => undefined);
    }
    this.#publish("idle");
  };
}
