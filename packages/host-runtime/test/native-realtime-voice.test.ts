import type { JsonObject } from "@codexhost/protocol-core";
import { describe, expect, test } from "vitest";
import { NativeRealtimeVoice } from "../src/codex-runtime/native-realtime-voice.js";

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

  test("releases the Thread when native start explicitly rejects the offer", async () => {
    const voice = new NativeRealtimeVoice();
    const request = async () => ({ error: { code: -32602, message: "Invalid offer." } });
    await expect(voice.start("thread", "caller", "offer", request)).resolves.toEqual(
      await request(),
    );
    await expect(voice.start("thread", "next", "offer", request)).resolves.toEqual(await request());
  });

  test.each(["unknown reply", "transport rejection"] as const)(
    "keeps the caller's stop routable after a start %s",
    async (kind) => {
      const voice = new NativeRealtimeVoice();
      const transportError = new Error("Transport lost");
      const unknown = { error: { code: -32093, message: "Unknown outcome" } };
      const request = async (method: string) => {
        if (method === "thread/realtime/stop") return { result: { stopped: true } };
        if (kind === "transport rejection") throw transportError;
        return unknown;
      };
      const start = voice.start("thread", "caller", "offer", request);
      if (kind === "transport rejection") await expect(start).rejects.toBe(transportError);
      else await expect(start).resolves.toEqual(unknown);
      await expect(voice.stop("thread", "caller", request)).resolves.toEqual({
        result: { stopped: true },
      });
    },
  );

  test.each(["error reply", "transport rejection"] as const)(
    "shares a pending stop and retries the original call after a stop %s",
    async (kind) => {
      const voice = new NativeRealtimeVoice();
      const startRequest = async () => ({ result: {} });
      const start = voice.start("thread", "caller", "offer", startRequest);
      voice.observe("thread", "thread/realtime/sdp", { sdp: "answer" });
      await start;

      const failure = { error: { code: -32093, message: "Stop outcome unknown" } };
      const transportError = new Error("Stop transport lost");
      const response = Promise.withResolvers<typeof failure>();
      const first = voice.stop("thread", "caller", () => response.promise);
      const duplicate = voice.stop("thread", "caller", async () => ({
        result: { unexpected: true },
      }));
      if (kind === "transport rejection") {
        response.reject(transportError);
        await expect(Promise.all([first, duplicate])).rejects.toBe(transportError);
      } else {
        response.resolve(failure);
        await expect(Promise.all([first, duplicate])).resolves.toEqual([failure, failure]);
      }
      const blocked = voice.start("thread", "next", "offer", startRequest);
      voice.observe("thread", "thread/realtime/sdp", { sdp: "unexpected answer" });
      await expect(blocked).resolves.toHaveProperty(
        "error.message",
        "This Thread already has a Web voice session.",
      );

      const stopRequest = async () => ({ result: { stopped: true } });
      await expect(voice.stop("thread", "caller", stopRequest)).resolves.toEqual({
        result: { stopped: true },
      });
      const next = voice.start("thread", "next", "offer", startRequest);
      await expect(voice.stop("thread", "caller", stopRequest)).resolves.toEqual({ result: {} });
      voice.observe("thread", "thread/realtime/sdp", { sdp: "next answer" });
      await expect(next).resolves.toEqual({ result: { sdp: "next answer" } });
    },
  );

  test("waits for native start admission before stopping a connecting call", async () => {
    const voice = new NativeRealtimeVoice();
    const admission = Promise.withResolvers<void>();
    let admitted = false;
    const request = async (method: string) => {
      if (method === "thread/realtime/stop") return { result: { admitted } };
      await admission.promise;
      admitted = true;
      return { result: {} };
    };
    const start = voice.start("thread", "caller", "offer", request);
    const stop = voice.stop("thread", "caller", request);
    await Promise.resolve();
    admission.resolve();
    await expect(stop).resolves.toEqual({ result: { admitted: true } });
    await expect(start).resolves.toHaveProperty("error.message", "Voice session ended.");
  });
});
