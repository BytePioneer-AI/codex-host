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
    Reflect.deleteProperty(document, "visibilityState");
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

  function setVisibilityState(state: DocumentVisibilityState): void {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
  }

  /**
   * Finish one automatic round whose first probe has already settled.
   * Delays are the 1s -> 2s -> 4s -> 8s retries after that first probe.
   * `LOCAL_ACCESS_MAX_PROBE_ATTEMPTS` is 5, so the fifth probe arms no timer.
   */
  async function finishCappedRound(
    fetchMock: ReturnType<typeof vi.fn>,
    fetchesBefore: number,
  ): Promise<void> {
    expect(fetchMock).toHaveBeenCalledTimes(fetchesBefore);
    let fetches = fetchesBefore;
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await flushMicrotasks();
      fetches += 1;
      expect(fetchMock).toHaveBeenCalledTimes(fetches);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(fetches);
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

  it("stops automatic retries after five transient probes until online starts a new round", async () => {
    const { fetchMock, register } = await startWatch(503);
    await finishCappedRound(fetchMock, 1);
    expect(register).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("online"));
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(6);

    await finishCappedRound(fetchMock, 6);
    expect(register).not.toHaveBeenCalled();
  });

  it("starts a fresh capped round when the page becomes visible after the retry cap", async () => {
    const { fetchMock, register } = await startWatch(503);
    await finishCappedRound(fetchMock, 1);

    setVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(register).not.toHaveBeenCalled();

    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(6);

    await finishCappedRound(fetchMock, 6);
    expect(register).not.toHaveBeenCalled();
  });

  it("removes online and visibility listeners after a successful registration", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { authenticated: true, local: true }));
    vi.stubGlobal("fetch", fetchMock);

    const onlineHandlers = new Set<EventListener>();
    const visibilityHandlers = new Set<EventListener>();
    const addWindow = window.addEventListener.bind(window);
    const removeWindow = window.removeEventListener.bind(window);
    const addDocument = document.addEventListener.bind(document);
    const removeDocument = document.removeEventListener.bind(document);
    vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "online" && typeof listener === "function") onlineHandlers.add(listener);
      addWindow(type, listener, options);
    });
    vi.spyOn(window, "removeEventListener").mockImplementation((type, listener, options) => {
      if (type === "online" && typeof listener === "function") onlineHandlers.delete(listener);
      removeWindow(type, listener, options);
    });
    vi.spyOn(document, "addEventListener").mockImplementation((type, listener, options) => {
      if (type === "visibilitychange" && typeof listener === "function") {
        visibilityHandlers.add(listener);
      }
      addDocument(type, listener, options);
    });
    vi.spyOn(document, "removeEventListener").mockImplementation((type, listener, options) => {
      if (type === "visibilitychange" && typeof listener === "function") {
        visibilityHandlers.delete(listener);
      }
      removeDocument(type, listener, options);
    });

    const disposeRegistration = vi.fn();
    const register = vi.fn(() => {
      expect(onlineHandlers.size).toBe(1);
      expect(visibilityHandlers.size).toBe(1);
      return disposeRegistration;
    });
    stop = watchLocalRemoteAccessShortcut(register);
    // response.json() does not settle in a few bare microtasks under fake timers.
    await vi.advanceTimersByTimeAsync(0);

    expect(register).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onlineHandlers.size).toBe(0);
    expect(visibilityHandlers.size).toBe(0);

    window.dispatchEvent(new Event("online"));
    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(disposeRegistration).not.toHaveBeenCalled();

    const dispose = stop;
    stop = undefined;
    expect(() => dispose?.()).not.toThrow();
    expect(disposeRegistration).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("skips /api/auth/status on remote (non-loopback) hosts across startup, online, and visibilitychange", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { authenticated: true, local: false }));
    vi.stubGlobal("fetch", fetchMock);
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: new URL("https://host-123.r.chost.dev/"),
    });
    try {
      const register = vi.fn(() => vi.fn());
      stop = watchLocalRemoteAccessShortcut(register);
      await flushMicrotasks();
      window.dispatchEvent(new Event("online"));
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      setVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(60_000);
      await flushMicrotasks();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(register).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("detaches foreground listeners after authenticated local:false on loopback proxies", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { authenticated: true, local: false }));
    vi.stubGlobal("fetch", fetchMock);
    const register = vi.fn(() => vi.fn());
    stop = watchLocalRemoteAccessShortcut(register);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("online"));
    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
