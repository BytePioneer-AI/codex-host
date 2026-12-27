import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { realtimeVoiceApi } from "../api.ts";
import { reportShellMediaActivity } from "../shell-notifications.ts";

type Phase = "idle" | "connecting" | "connected" | "ending" | "stopFailed";
export type RealtimeVoiceState = Readonly<{
  phase: Phase;
  microphoneMuted: boolean;
  speakerMuted: boolean;
}>;
const idleState: RealtimeVoiceState = {
  phase: "idle",
  microphoneMuted: false,
  speakerMuted: false,
};
const connectingState: RealtimeVoiceState = { ...idleState, phase: "connecting" };
const endingState: RealtimeVoiceState = { ...idleState, phase: "ending" };
const stopFailedState: RealtimeVoiceState = { ...idleState, phase: "stopFailed" };
type StopTarget = { sessionId: SessionId; voiceSessionId: string };
type StartRequest = { status: "pending"; reply: Promise<unknown> } | { status: "settled" };
type Call = {
  state: RealtimeVoiceState;
  peer?: RTCPeerConnection;
  mic?: MediaStream;
  player?: HTMLAudioElement;
  startRequest?: StartRequest;
  timer?: ReturnType<typeof setTimeout>;
} & StopTarget;
type EndingCall = StopTarget & { state: RealtimeVoiceState };

export function isRealtimeVoiceActive({ phase }: RealtimeVoiceState): boolean {
  return phase === "connecting" || phase === "connected";
}

export class RealtimeVoice {
  #call: Call | undefined;
  readonly #ending = new Map<SessionId, EndingCall>();
  readonly #listeners = new Set<() => void>();
  #reportedMediaActive = false;

  snapshot = (sessionId: SessionId): RealtimeVoiceState =>
    this.#call?.sessionId === sessionId
      ? this.#call.state
      : (this.#ending.get(sessionId)?.state ?? idleState);

  hasActiveCall = (): boolean => this.#call !== undefined;

  hasMediaActivity = (): boolean => {
    if (this.#call !== undefined) return true;
    for (const ending of this.#ending.values()) {
      if (ending.state.phase === "ending") return true;
    }
    return false;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #syncMediaActivity(): void {
    const active = this.hasMediaActivity();
    if (active === this.#reportedMediaActive) return;
    this.#reportedMediaActive = active;
    reportShellMediaActivity("realtime-voice", active);
  }

  #notify(): void {
    this.#syncMediaActivity();
    for (const listener of this.#listeners) listener();
  }

  #publish(call: Call, change: Partial<RealtimeVoiceState>): void {
    call.state = { ...call.state, ...change };
    this.#notify();
  }

  bindSession(draftId: SessionId, threadId: SessionId): void {
    if (this.#call?.sessionId === draftId) {
      this.#call.sessionId = threadId;
      this.#notify();
    }
    const ending = this.#ending.get(draftId);
    if (ending) {
      this.#ending.delete(draftId);
      ending.sessionId = threadId;
      this.#ending.set(threadId, ending);
      this.#notify();
    }
  }

  selectSession(sessionId: SessionId): void {
    if (this.#call && this.#call.sessionId !== sessionId) this.stop();
  }

  toggle(sessionId: SessionId, onError: (error: unknown) => void): void {
    const ending = this.#ending.get(sessionId);
    if (ending) {
      if (ending.state === stopFailedState) void this.#end(ending);
    } else if (this.#call?.sessionId === sessionId) {
      this.stop();
    } else {
      this.stop();
      void this.#start(sessionId, onError);
    }
  }

  toggleMicrophone(sessionId: SessionId): void {
    const call = this.#call;
    if (call?.sessionId !== sessionId || call.state.phase !== "connected") return;
    const tracks = call.mic?.getAudioTracks();
    if (!tracks?.length) return;
    const microphoneMuted = !call.state.microphoneMuted;
    for (const track of tracks) track.enabled = !microphoneMuted;
    this.#publish(call, { microphoneMuted });
  }

  toggleSpeaker(sessionId: SessionId): void {
    const call = this.#call;
    if (call?.sessionId !== sessionId) return;
    const player = call.player;
    if (call.state.phase !== "connected" || !player) return;
    player.muted = !call.state.speakerMuted;
    this.#publish(call, { speakerMuted: player.muted });
  }

  async #start(sessionId: SessionId, onError: (error: unknown) => void): Promise<void> {
    const call: Call = { sessionId, voiceSessionId: randomUUID(), state: connectingState };
    this.#call = call;
    this.#notify();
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
        if (this.#call !== call) return;
        player.srcObject = streams[0] ?? new MediaStream([track]);
        void player.play().catch(fail);
      };
      peer.onconnectionstatechange = () => {
        if (this.#call !== call) return;
        if (peer.connectionState === "connected") {
          clearTimeout(call.timer);
          this.#publish(call, { phase: "connected" });
        } else if (peer.connectionState === "disconnected" && call.state.phase === "connected") {
          call.timer = setTimeout(fail, 25_000);
          this.#publish(call, { phase: "connecting" });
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
      const reply = realtimeVoiceApi.start(call.sessionId, call.voiceSessionId, sdp);
      call.startRequest = { status: "pending", reply };
      const answer = await reply.finally(() => {
        call.startRequest = { status: "settled" };
      });
      if (this.#call !== call) return;
      call.timer = setTimeout(fail, 25_000);
      await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    } catch (error) {
      fail(error);
    }
  }

  async #end(ending: EndingCall, pendingStart?: Promise<unknown>): Promise<void> {
    ending.state = endingState;
    this.#notify();
    const stop = () => realtimeVoiceApi.stop(ending.sessionId, ending.voiceSessionId);
    try {
      if (pendingStart) {
        // Stop early, then compensate once start has settled if it wasn't admitted yet.
        await Promise.allSettled([stop(), pendingStart]);
      }
      await stop();
      this.#ending.delete(ending.sessionId);
    } catch (error) {
      ending.state = stopFailedState;
      console.warn("[codexhost] Voice stop:", error);
    }
    this.#notify();
  }

  stopSession(sessionId: SessionId): void {
    if (this.#call?.sessionId === sessionId) this.stop();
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
    if (!call.startRequest) {
      this.#notify();
      return;
    }
    const ending = {
      sessionId: call.sessionId,
      voiceSessionId: call.voiceSessionId,
      state: endingState,
    };
    this.#ending.set(ending.sessionId, ending);
    void this.#end(
      ending,
      call.startRequest.status === "pending" ? call.startRequest.reply : undefined,
    );
  };

  dispose = (): void => {
    this.stop();
    if (this.#reportedMediaActive) {
      this.#reportedMediaActive = false;
      reportShellMediaActivity("realtime-voice", false);
    }
  };
}
