// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  probeLocalWebAccess,
  watchLocalRemoteAccessShortcut,
} from "../src/client/local-web-access.ts";

function jsonResponse(status: number, body?: unknown): Response {
  if (body === undefined) return new Response(null, { status });
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("probeLocalWebAccess", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("denies deterministic 4xx including 401, 403, and 404", async () => {
    for (const status of [400, 401, 403, 404]) {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status));
      vi.stubGlobal("fetch", fetchMock);
      await expect(probeLocalWebAccess(new AbortController().signal)).resolves.toBe("denied");
      vi.unstubAllGlobals();
    }
  });

  it("treats 408, 429, and 5xx as transient", async () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status));
      vi.stubGlobal("fetch", fetchMock);
      await expect(probeLocalWebAccess(new AbortController().signal)).resolves.toBe("transient");
      vi.unstubAllGlobals();
    }
  });

  it("allows 2xx only when authenticated and local", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { authenticated: true, local: true })),
    );
    await expect(probeLocalWebAccess(new AbortController().signal)).resolves.toBe("allowed");
    vi.unstubAllGlobals();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(200, { authenticated: true, local: false })),
    );
    await expect(probeLocalWebAccess(new AbortController().signal)).resolves.toBe("denied");
  });

  it("treats a thrown fetch as transient unless the probe was aborted", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network")));
    await expect(probeLocalWebAccess(new AbortController().signal)).resolves.toBe("transient");
  });
});

describe("watchLocalRemoteAccessShortcut", () => {
  let stop: (() => void) | undefined;

  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function startWatch(status: number) {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status));
    vi.stubGlobal("fetch", fetchMock);
    const register = vi.fn(() => vi.fn());
    stop = watchLocalRemoteAccessShortcut(register);
    await flushMicrotasks();
    return { fetchMock, register };
  }

  it("does not schedule another /api/auth/status fetch after 401", async () => {
    const { fetchMock, register } = await startWatch(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("api/auth/status");
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled();
  });

  it("does not schedule another /api/auth/status fetch after 404", async () => {
    const { fetchMock, register } = await startWatch(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("api/auth/status");
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled();
  });

  it("retries a transient 503 after the backoff timer", async () => {
    const { fetchMock, register } = await startWatch(503);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(register).not.toHaveBeenCalled();
  });
});
