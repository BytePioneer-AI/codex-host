import type { JsonObject } from "@codexhost/protocol-core";
import { describe, expect, test } from "vitest";
import { NativeRealtimeVoice } from "../src/native-realtime-voice.js";

describe("Web realtime voice", () => {
  test("returns the native SDP answer and lets only the starting client stop its call", async () => {
    const voice = new NativeRealtimeVoice();
    const requests: { method: string; params: JsonObject }[] = [];
    const request = async (method: string, params: JsonObject) => {
      requests.push({ method, params });
      return { result: {} };
    };
    const start = voice.start("thread", "caller", "offer", request);
    await expect(voice.start("thread", "other", "offer", request)).resolves.toMatchObject({
      error: { message: "This Thread already has a Web voice session." },
    });
    voice.observe("thread", "thread/realtime/sdp", { sdp: "answer" });
    await expect(start).resolves.toEqual({ result: { sdp: "answer" } });
    await voice.stop("thread", "other", request);
    await voice.stop("thread", "caller", request);
    expect(requests).toEqual([
      {
        method: "thread/realtime/start",
        params: {
          threadId: "thread",
          voiceSessionId: "caller",
          outputModality: "audio",
          version: "v3",
          transport: { type: "webrtc", sdp: "offer" },
        },
      },
      { method: "thread/realtime/stop", params: { threadId: "thread" } },
    ]);
  });

  test("releases a failed call so the same Thread can start again", async () => {
    const voice = new NativeRealtimeVoice();
    const request = async () => ({ result: {} });
    const start = voice.start("thread", "caller", "offer", request);
    voice.observe("thread", "thread/realtime/error", { message: "Provider rejected the call." });
    await expect(start).resolves.toMatchObject({
      error: { message: "Provider rejected the call." },
    });
    const next = voice.start("thread", "caller", "offer", request);
    voice.observe("thread", "thread/realtime/sdp", { sdp: "second answer" });
    await expect(next).resolves.toEqual({ result: { sdp: "second answer" } });
  });
});
