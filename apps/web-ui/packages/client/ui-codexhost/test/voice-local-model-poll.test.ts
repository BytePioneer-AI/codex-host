import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  VOICE_LOCAL_MODEL_DOWNLOAD_METHOD,
  VOICE_LOCAL_MODEL_STATUS_METHOD,
} from "@codexhost/shared-contracts/constants";

type StatusReply = "busy" | "ready" | "error";

const BUSY_STATUS = {
  modelId: "voice-local-sensevoice",
  name: "SenseVoice",
  approxSizeBytes: 1,
  downloadedBytes: 1,
  totalBytes: 2,
  state: "downloading",
  ready: false,
};
const READY_STATUS = { ...BUSY_STATUS, state: "ready", ready: true, downloadedBytes: 2 };

function envelope(value: unknown): Response {
  return new Response(JSON.stringify({ result: { ok: true, value } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function installWindow(): { emit: (type: string) => void } {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
  });
  return {
    emit: (type) => {
      for (const listener of [...(listeners.get(type) ?? [])]) listener({ type });
    },
  };
}

describe("local voice model background polling", () => {
  let statusReplies: StatusReply[] = [];
  let fetchMock: ReturnType<typeof vi.fn>;
  let windowStub: { emit: (type: string) => void };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    statusReplies = [];
    fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === VOICE_LOCAL_MODEL_DOWNLOAD_METHOD) return envelope(BUSY_STATUS);
      if (body.method === VOICE_LOCAL_MODEL_STATUS_METHOD) {
        const reply = statusReplies.shift() ?? "error";
        if (reply === "error") return new Response("", { status: 503 });
        return envelope(reply === "ready" ? READY_STATUS : BUSY_STATUS);
      }
      throw new Error(`unexpected method ${String(body.method)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    windowStub = installWindow();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("pauses after repeated failures and refreshes the cache when the download settled meanwhile", async () => {
    const { voiceApi } = await import("../src/client/api.ts");
    const notify = vi.fn();
    const unsubscribe = voiceApi.subscribeStatusChange(notify);

    await voiceApi.localModel.download();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    statusReplies = Array<StatusReply>(10).fill("error");
    for (let tick = 0; tick < 10; tick += 1) {
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(fetchMock).toHaveBeenCalledTimes(11);
    expect(notify).not.toHaveBeenCalled();

    // The fast poll paused: nothing is requested until the 30s resume check.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(fetchMock).toHaveBeenCalledTimes(11);

    statusReplies = ["ready"];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(12);
    expect(notify).toHaveBeenCalledTimes(1);

    // Tracking ended with the settled task, so no further polls run.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(12);
    unsubscribe();
  });

  it("resumes immediately on reconnect and keeps polling while the task is still busy", async () => {
    const { voiceApi } = await import("../src/client/api.ts");
    const notify = vi.fn();
    const unsubscribe = voiceApi.subscribeStatusChange(notify);

    await voiceApi.localModel.download();
    statusReplies = Array<StatusReply>(10).fill("error");
    for (let tick = 0; tick < 10; tick += 1) {
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(fetchMock).toHaveBeenCalledTimes(11);

    statusReplies = ["busy", "ready"];
    windowStub.emit("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(12);
    expect(notify).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(13);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
