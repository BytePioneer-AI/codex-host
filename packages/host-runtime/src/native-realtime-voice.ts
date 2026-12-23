import type { JsonObject } from "@codexhost/protocol-core";
import type { NativeClientReply } from "./native-client-channel.js";

type Request = (method: string, params: JsonObject) => Promise<NativeClientReply>;
const failure = (message: string): NativeClientReply => ({ error: { code: -32078, message } });

export class NativeRealtimeVoice {
  readonly #calls = new Map<
    string,
    {
      voiceSessionId: string;
      answer: (reply: NativeClientReply) => void;
      stopping?: Promise<NativeClientReply>;
    }
  >();

  observe(threadId: string, method: string, params: JsonObject): void {
    const call = this.#calls.get(threadId);
    if (!call) return;
    if (method === "thread/realtime/sdp" && typeof params.sdp === "string") {
      call.answer({ result: { sdp: params.sdp } });
    } else if (method === "thread/realtime/error") {
      call.answer(failure(typeof params.message === "string" ? params.message : "Voice failed."));
    } else if (method === "thread/realtime/closed" || method === "thread/closed") {
      // Keep a stopping call fenced until its stop request returns.
      if (!call.stopping) this.#calls.delete(threadId);
      call.answer(failure("Codex closed the voice session."));
    }
  }

  reset(): void {
    for (const call of this.#calls.values()) call.answer(failure("Codex disconnected."));
    this.#calls.clear();
  }

  async start(
    threadId: string,
    voiceSessionId: string,
    sdp: string,
    request: Request,
  ): Promise<NativeClientReply> {
    if (this.#calls.has(threadId)) return failure("This Thread already has a Web voice session.");
    const answer = Promise.withResolvers<NativeClientReply>();
    const call = { voiceSessionId, answer: answer.resolve };
    this.#calls.set(threadId, call);
    const timeout = setTimeout(
      () => answer.resolve(failure("Codex did not answer the voice call.")),
      30_000,
    );
    try {
      const started = await request("thread/realtime/start", {
        threadId,
        voiceSessionId,
        outputModality: "audio",
        version: "v3",
        transport: { type: "webrtc", sdp },
      });
      if ("error" in started) {
        if (this.#calls.get(threadId) === call) this.#calls.delete(threadId);
        return started;
      }
      const reply = await answer.promise;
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
      try {
        return await request("thread/realtime/stop", { threadId });
      } finally {
        if (this.#calls.get(threadId) === call) this.#calls.delete(threadId);
        call.answer(failure("Voice session ended."));
      }
    });
    return call.stopping;
  }
}
