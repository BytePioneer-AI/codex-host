import type { JsonObject } from "@codexhost/protocol-core";
import type { NativeClientReply } from "../native-client-channel.js";

type Request = (method: string, params: JsonObject) => Promise<NativeClientReply>;
const failure = (message: string): NativeClientReply => ({ error: { code: -32078, message } });

export class NativeRealtimeVoice {
  readonly #calls = new Map<
    string,
    {
      voiceSessionId: string;
      resolveSdp: (reply: NativeClientReply) => void;
      startReply: Promise<NativeClientReply>;
      stopping?: Promise<NativeClientReply>;
      closed?: boolean;
    }
  >();

  has(threadId: string): boolean {
    return this.#calls.has(threadId);
  }

  observe(threadId: string, method: string, params: JsonObject): void {
    const call = this.#calls.get(threadId);
    if (!call) return;
    if (method === "thread/realtime/sdp" && typeof params.sdp === "string") {
      call.resolveSdp({ result: { sdp: params.sdp } });
    } else if (method === "thread/realtime/error") {
      call.resolveSdp(
        failure(typeof params.message === "string" ? params.message : "Voice failed."),
      );
    } else if (method === "thread/realtime/closed" || method === "thread/closed") {
      // Keep a stopping call fenced until its stop request returns.
      call.closed = true;
      if (!call.stopping) this.#calls.delete(threadId);
      call.resolveSdp(failure("Codex closed the voice session."));
    }
  }

  reset(): void {
    for (const call of this.#calls.values()) call.resolveSdp(failure("Codex disconnected."));
    this.#calls.clear();
  }

  async start(
    threadId: string,
    voiceSessionId: string,
    sdp: string,
    request: Request,
  ): Promise<NativeClientReply> {
    if (this.#calls.has(threadId)) return failure("This Thread already has a Web voice session.");
    const sdpAnswer = Promise.withResolvers<NativeClientReply>();
    const startReply = Promise.resolve().then(() =>
      request("thread/realtime/start", {
        threadId,
        voiceSessionId,
        outputModality: "audio",
        version: "v3",
        transport: { type: "webrtc", sdp },
      }),
    );
    const call = { voiceSessionId, resolveSdp: sdpAnswer.resolve, startReply };
    this.#calls.set(threadId, call);
    const timeout = setTimeout(
      () => call.resolveSdp(failure("Codex did not answer the voice call.")),
      30_000,
    );
    try {
      const started = await startReply;
      if ("error" in started) {
        if (started.error.code !== -32093 && this.#calls.get(threadId) === call)
          this.#calls.delete(threadId);
        return started;
      }
      const reply = await sdpAnswer.promise;
      if ("error" in reply) await this.stop(threadId, voiceSessionId, request);
      if ("result" in reply && this.#calls.get(threadId) !== call)
        return failure("Codex closed the voice session.");
      return reply;
    } finally {
      clearTimeout(timeout);
    }
  }

  async stop(
    threadId: string,
    voiceSessionId: string,
    request: Request,
  ): Promise<NativeClientReply> {
    const call = this.#calls.get(threadId);
    if (call?.voiceSessionId !== voiceSessionId) return { result: {} };
    call.stopping ??= Promise.resolve().then(async () => {
      let ended = false;
      try {
        // Wait for admission, but not for the SDP answer the caller no longer needs.
        await call.startReply.catch(() => undefined);
        if (call.closed || this.#calls.get(threadId) !== call) return { result: {} };
        const stopped = await request("thread/realtime/stop", { threadId });
        ended = "result" in stopped;
        return call.closed ? { result: {} } : stopped;
      } catch (error) {
        if (!call.closed) throw error;
        return { result: {} };
      } finally {
        if ((ended || call.closed) && this.#calls.get(threadId) === call)
          this.#calls.delete(threadId);
        delete call.stopping;
      }
    });
    call.resolveSdp(failure("Voice session ended."));
    return call.stopping;
  }
}
