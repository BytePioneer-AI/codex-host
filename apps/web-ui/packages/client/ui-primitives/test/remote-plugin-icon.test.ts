// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RemotePluginIcon,
  hasPendingRemotePeerIconRecovery,
  resetRemotePluginIconStateForTest,
  syncRemotePeerIconAvailability,
} from "../src/RemotePluginIcon.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VECTOR_PRESENTATION = {
  vector: {
    viewBox: "0 0 16 16",
    color: "#123456",
    paths: [{ d: "M2 2h12v12H2z" }],
  },
};

function jsonResponse(body: unknown, options: { status?: number; stale?: boolean } = {}): Response {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.stale) headers.set("x-codexhost-icon-stale", "1");
  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers,
  });
}

function emptyResponse(status: number): Response {
  return new Response(null, { status });
}

describe("RemotePluginIcon", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    resetRemotePluginIconStateForTest();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    resetRemotePluginIconStateForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("negative-caches 404 peer catalogs across unmounts without retry storms and recovers when peer reconnects", async () => {
    let status = 404;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (status === 404) return emptyResponse(404);
      return jsonResponse({ "claude-code": VECTOR_PRESENTATION });
    });

    const renderIcon = () =>
      createElement(RemotePluginIcon, {
        id: "claude-code",
        src: "/harness-icons/peer/peer-offline/claude-code",
        presentationUrl: "/harness-icons/peer/peer-offline/presentation.json",
        size: 16,
        fallback: createElement("span", { "data-fallback": "" }, "fb"),
      });

    // Initial mount hits 404 once and does not schedule exponential retries.
    await act(async () => {
      root.render(renderIcon());
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-fallback]")).not.toBeNull();
    expect(hasPendingRemotePeerIconRecovery()).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Repeated unmount/remount cycles (page switches, dropdown toggles) must not re-trigger 404s.
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        root.render(null);
      });
      await act(async () => {
        root.render(renderIcon());
        await Promise.resolve();
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Browser online events must not spam already-offline peer catalogs.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Once the peer reconnects, negative cache invalidates and the icon loads cleanly.
    status = 200;
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-offline": true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");
    expect(hasPendingRemotePeerIconRecovery()).toBe(false);

    // Redundant online syncs do not re-fetch.
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-offline": true });
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("skips requests when hostOnline is false or peer availability is offline, then loads once online", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => jsonResponse({ "claude-code": VECTOR_PRESENTATION }));

    // Case 1: explicit hostOnline={false} prop (Sidebar, HarnessSelect, ConversationSession).
    await act(async () => {
      root.render(
        createElement(RemotePluginIcon, {
          id: "claude-code",
          src: "/harness-icons/peer/peer-a/claude-code",
          presentationUrl: "/harness-icons/peer/peer-a/presentation.json",
          hostOnline: false,
          size: 16,
          fallback: createElement("span", { "data-fallback": "" }, "fb"),
        }),
      );
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(host.querySelector("[data-fallback]")).not.toBeNull();

    // Flipping hostOnline to true triggers a single fetch and renders the vector icon.
    await act(async () => {
      root.render(
        createElement(RemotePluginIcon, {
          id: "claude-code",
          src: "/harness-icons/peer/peer-a/claude-code",
          presentationUrl: "/harness-icons/peer/peer-a/presentation.json",
          hostOnline: true,
          size: 16,
          fallback: createElement("span", { "data-fallback": "" }, "fb"),
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");

    // Case 2: global peer availability registry gates callers without a hostOnline prop.
    syncRemotePeerIconAvailability({ "remote-peer:peer-b": false });
    await act(async () => {
      root.render(
        createElement(RemotePluginIcon, {
          id: "claude-code",
          src: "/harness-icons/peer/peer-b/claude-code",
          presentationUrl: "/harness-icons/peer/peer-b/presentation.json",
          size: 16,
          fallback: createElement("span", { "data-fallback": "" }, "fb"),
        }),
      );
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-fallback]")).not.toBeNull();
    expect(hasPendingRemotePeerIconRecovery()).toBe(true);

    await act(async () => {
      syncRemotePeerIconAvailability({ "remote-peer:peer-b": true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");
    expect(hasPendingRemotePeerIconRecovery()).toBe(false);
  });

  it("preserves bounded transient error backoff across unmount/remount and recovers on window online", async () => {
    let status = 503;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (status !== 200) return emptyResponse(status);
      return jsonResponse({ "claude-code": VECTOR_PRESENTATION });
    });

    const renderIcon = () =>
      createElement(RemotePluginIcon, {
        id: "claude-code",
        src: "/harness-icons/claude-code",
        presentationUrl: "/harness-icons/presentation.json",
        size: 16,
        fallback: createElement("span", { "data-fallback": "" }, "fb"),
      });

    await act(async () => {
      root.render(renderIcon());
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Unmount and remount before the first backoff expires: must not fire immediately or reset attempts.
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(renderIcon());
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Exhaust remaining bounded retries (3s, 6s, 12s -> 3 more calls, total 4).
    // The 1.5s slot was cancelled on unmount while keeping attempt=1 so mount/unmount cycles do not reset backoff.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    const callsAfterExhausted = fetchSpy.mock.calls.length;
    expect(callsAfterExhausted).toBe(4);

    // Remounting after retry budget is exhausted must not start a new retry burst.
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(renderIcon());
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(callsAfterExhausted);

    // Transient failures still recover when the browser regains connectivity.
    status = 200;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(callsAfterExhausted + 1);
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");
  });

  it("keeps cached vectors visible when a peer goes offline but avoids requesting peer bitmap images", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      jsonResponse({
        "vec-agent": VECTOR_PRESENTATION,
        "bmp-agent": null,
      }),
    );

    const renderBoth = () =>
      createElement(
        "div",
        null,
        createElement(RemotePluginIcon, {
          id: "vec-agent",
          src: "/harness-icons/peer/peer-c/vec-agent",
          presentationUrl: "/harness-icons/peer/peer-c/presentation.json",
          size: 16,
          fallback: createElement("span", { "data-vec-fb": "" }),
        }),
        createElement(RemotePluginIcon, {
          id: "bmp-agent",
          src: "/harness-icons/peer/peer-c/bmp-agent",
          presentationUrl: "/harness-icons/peer/peer-c/presentation.json",
          size: 16,
          fallback: createElement("span", { "data-bmp-fb": "" }),
        }),
      );

    await act(async () => {
      root.render(renderBoth());
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");
    expect(host.querySelector("img")?.getAttribute("src")).toBe(
      "/harness-icons/peer/peer-c/bmp-agent",
    );

    // Going offline keeps cached vector SVG and suppresses remote bitmap img requests.
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-c": false });
    });
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("[data-bmp-fb]")).not.toBeNull();

    // Coming back online restores the bitmap img.
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-c": true });
    });
    expect(host.querySelector("img")?.getAttribute("src")).toBe(
      "/harness-icons/peer/peer-c/bmp-agent",
    );
  });

  it("discards stale in-flight 404 responses from before reconnect so recovered icons do not stick on fallback", async () => {
    let resolveStale!: (response: Response) => void;
    const staleRequest = new Promise<Response>((resolve) => {
      resolveStale = resolve;
    });
    let callCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) return staleRequest;
      return Promise.resolve(jsonResponse({ "claude-code": VECTOR_PRESENTATION }));
    });

    await act(async () => {
      root.render(
        createElement(RemotePluginIcon, {
          id: "claude-code",
          src: "/harness-icons/peer/peer-race/claude-code",
          presentationUrl: "/harness-icons/peer/peer-race/presentation.json",
          size: 16,
          fallback: createElement("span", { "data-fallback": "" }, "fb"),
        }),
      );
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Peer cycles offline -> online while the pre-reconnect catalog request is still pending.
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-race": false });
    });
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-race": true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");

    // Late 404 from the superseded request must not poison unavailable or break future syncs.
    await act(async () => {
      resolveStale(emptyResponse(404));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hasPendingRemotePeerIconRecovery()).toBe(false);
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");

    // Also verify a fresh request stays healthy after a stale 404 resolves before reconnect finishes.
    resetRemotePluginIconStateForTest();
    let resolveStale2!: (response: Response) => void;
    const staleRequest2 = new Promise<Response>((resolve) => {
      resolveStale2 = resolve;
    });
    let resolveFresh2!: (response: Response) => void;
    const freshRequest2 = new Promise<Response>((resolve) => {
      resolveFresh2 = resolve;
    });
    let callCount2 = 0;
    fetchSpy.mockReset().mockImplementation(() => {
      callCount2 += 1;
      return callCount2 === 1 ? staleRequest2 : freshRequest2;
    });

    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      root.render(
        createElement(RemotePluginIcon, {
          id: "claude-code",
          src: "/harness-icons/peer/peer-race-2/claude-code",
          presentationUrl: "/harness-icons/peer/peer-race-2/presentation.json",
          size: 16,
          fallback: createElement("span", { "data-fallback": "" }, "fb"),
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-race-2": false });
      syncRemotePeerIconAvailability({ "peer-race-2": true });
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveStale2(emptyResponse(404));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hasPendingRemotePeerIconRecovery()).toBe(false);

    await act(async () => {
      resolveFresh2(jsonResponse({ "claude-code": VECTOR_PRESENTATION }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");
    expect(hasPendingRemotePeerIconRecovery()).toBe(false);
  });

  it("retries negative-cached 404 catalogs for already-online peers only when retryUnavailable is set", async () => {
    let status = 404;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (status === 404) return emptyResponse(404);
      return jsonResponse({ "claude-code": VECTOR_PRESENTATION });
    });

    syncRemotePeerIconAvailability({ "peer-online": true });
    await act(async () => {
      root.render(
        createElement(RemotePluginIcon, {
          id: "claude-code",
          src: "/harness-icons/peer/peer-online/claude-code",
          presentationUrl: "/harness-icons/peer/peer-online/presentation.json",
          size: 16,
          fallback: createElement("span", { "data-fallback": "" }, "fb"),
        }),
      );
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(hasPendingRemotePeerIconRecovery()).toBe(true);
    expect(host.querySelector("[data-fallback]")).not.toBeNull();

    // Routine availability syncs for an already-online peer must not retry-storm 404s.
    status = 200;
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-online": true });
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(hasPendingRemotePeerIconRecovery()).toBe(true);

    // Explicit recovery clears unavailable and retries the already-online peer catalog.
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-online": true }, { retryUnavailable: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(host.querySelector("svg path")?.getAttribute("d")).toBe("M2 2h12v12H2z");
    expect(hasPendingRemotePeerIconRecovery()).toBe(false);

    // Subsequent explicit syncs do not re-fetch once recovered.
    await act(async () => {
      syncRemotePeerIconAvailability({ "peer-online": true }, { retryUnavailable: true });
      await Promise.resolve();
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
