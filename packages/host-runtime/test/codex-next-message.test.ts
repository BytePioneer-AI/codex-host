import { describe, expect, it, vi } from "vitest";
import type { NativeClientChannel } from "../src/native-client-channel.js";
import { sampleCodexNextMessage, sanitizeCodexNextMessage } from "../src/codex-next-message.js";

describe("Codex next-message suggestions", () => {
  it.each([
    ["NONE", null],
    ['"next step"', "next step"],
    ["Suggestion: inspect the diff\nextra", "inspect the diff"],
    ["Write the message the user is most likely to send next in this session", null],
  ])("sanitizes %j", (input, expected) => {
    expect(sanitizeCodexNextMessage(input)).toBe(expected);
  });

  it("uses the latest completed turn and degrades when sampling is unavailable", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ result: { data: [{ id: "turn-1", status: "completed" }] } })
      .mockResolvedValueOnce({ result: { sourceTurnId: "turn-1", text: "继续检查这个改动" } });
    const result = await sampleCodexNextMessage({ request } as unknown as NativeClientChannel, {
      threadId: "thread-1",
    });
    expect(result).toEqual({
      result: { supported: true, text: "继续检查这个改动", sourceTurnId: "turn-1" },
    });
    expect(request).toHaveBeenNthCalledWith(2, "thread/sample", {
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      prompt: expect.stringContaining("one short line"),
      effort: "low",
      threadSource: "composer_predictions",
      turnTrigger: "composer_predictions",
      responsesapiClientMetadata: { generation_trigger: "composer_prediction" },
    });

    request.mockReset().mockResolvedValue({ error: { code: -32601, message: "Method not found" } });
    await expect(
      sampleCodexNextMessage({ request } as unknown as NativeClientChannel, {
        threadId: "thread-1",
        expectedTurnId: "turn-1",
      }),
    ).resolves.toEqual({ result: { supported: false, text: null, sourceTurnId: null } });
  });

  it("falls back to thread/read on older runtimes", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ error: { code: -32601, message: "Method not found" } })
      .mockResolvedValueOnce({
        result: { thread: { turns: [{ id: "turn-1", status: "completed" }] } },
      })
      .mockResolvedValueOnce({ result: { sourceTurnId: "turn-1", text: "继续" } });
    await expect(
      sampleCodexNextMessage({ request } as unknown as NativeClientChannel, {
        threadId: "thread-1",
      }),
    ).resolves.toEqual({
      result: { supported: true, text: "继续", sourceTurnId: "turn-1" },
    });
    expect(request).toHaveBeenNthCalledWith(2, "thread/read", {
      threadId: "thread-1",
      includeTurns: true,
    });
  });

  it("does not sample while the fallback thread is still running", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ error: { code: -32601, message: "Method not found" } })
      .mockResolvedValueOnce({
        result: { thread: { turns: [{ id: "turn-1", status: "running" }] } },
      });
    await expect(
      sampleCodexNextMessage({ request } as unknown as NativeClientChannel, {
        threadId: "thread-1",
      }),
    ).resolves.toEqual({ result: { supported: true, text: null, sourceTurnId: null } });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
