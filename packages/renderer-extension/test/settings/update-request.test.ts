import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RENDERER_UPDATE_REQUEST_TIMEOUT_MS,
  RendererUpdateRequestTimeoutError,
  runBoundedRendererUpdateRequest,
} from "../../src/settings/update-request.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("bounded renderer update requests", () => {
  it("uses a 20s default timeout to stay above backend discovery timeout", async () => {
    vi.useFakeTimers();
    expect(RENDERER_UPDATE_REQUEST_TIMEOUT_MS).toBe(20_000);
    const controller = new AbortController();
    const request = runBoundedRendererUpdateRequest(
      () => new Promise<never>(() => {}),
      controller.signal,
    );
    const assertion = expect(request).rejects.toBeInstanceOf(RendererUpdateRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it("returns the operation result and clears its timeout", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();

    await expect(
      runBoundedRendererUpdateRequest(async () => "ready", controller.signal, 10),
    ).resolves.toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails a request that never responds", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const request = runBoundedRendererUpdateRequest(
      () => new Promise<never>(() => {}),
      controller.signal,
      10,
    );

    const assertion = expect(request).rejects.toBeInstanceOf(RendererUpdateRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
  });

  it("rejects when the settings page is disposed", async () => {
    const controller = new AbortController();
    const request = runBoundedRendererUpdateRequest(
      () => new Promise<never>(() => {}),
      controller.signal,
      10_000,
    );

    controller.abort();
    await expect(request).rejects.toThrow("aborted");
  });
});
