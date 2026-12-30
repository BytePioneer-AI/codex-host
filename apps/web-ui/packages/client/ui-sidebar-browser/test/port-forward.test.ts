import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidebarBrowserForwardResponse } from "@codexhost/shared-contracts/sidebar-browser";
import type { DirectSession } from "../src/client/remote/DirectSession.ts";
import {
  isLocalBrowserHostname,
  isLoopbackNavigationUrl,
  requestSidebarBrowserForward,
} from "../src/client/remote/port-forward.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import type {
  NativeIframeSpec,
  RemotePresentation,
} from "../src/client/remote/RemotePresentation.ts";

describe("sidebar browser port-forward helpers", () => {
  it("recognizes local loopback hostnames and navigation URLs", () => {
    expect(isLocalBrowserHostname("127.0.0.1")).toBe(true);
    expect(isLocalBrowserHostname("localhost")).toBe(true);
    expect(isLocalBrowserHostname("[::1]")).toBe(true);
    expect(isLocalBrowserHostname("demo.r.chost.dev")).toBe(false);

    expect(isLoopbackNavigationUrl("http://localhost:5173/app")).toBe(true);
    expect(isLoopbackNavigationUrl("https://127.0.0.1:3000/")).toBe(true);
    expect(isLoopbackNavigationUrl("http://[::1]:8080")).toBe(true);
    expect(isLoopbackNavigationUrl("https://example.com")).toBe(false);
    expect(isLoopbackNavigationUrl("http://user:pass@localhost:3000")).toBe(false);
  });

  it("degrades cleanly to stream when forward API returns an error or invalid payload", async () => {
    const failed = await requestSidebarBrowserForward(
      "web-remote:abc",
      "http://localhost:5173/",
      undefined,
      async () => new Response("error", { status: 500 }),
    );
    expect(failed).toEqual({ mode: "stream", reason: "forward-failed" });

    const ok = await requestSidebarBrowserForward(
      "web-remote:abc",
      "http://localhost:5173/",
      undefined,
      async () =>
        new Response(
          JSON.stringify({
            mode: "forwarded",
            localUrl: "http://127.0.0.1:54321/",
            displayUrl: "http://localhost:5173/",
            localPort: 54321,
            remotePort: 5173,
            remapped: true,
          }),
          { status: 200 },
        ),
    );
    expect(ok).toEqual({
      mode: "forwarded",
      localUrl: "http://127.0.0.1:54321/",
      displayUrl: "http://localhost:5173/",
      localPort: 54321,
      remotePort: 5173,
      remapped: true,
    });

    const localOk = await requestSidebarBrowserForward(
      "local-thread-1",
      "http://localhost:3000/",
      undefined,
      async () =>
        new Response(
          JSON.stringify({
            mode: "forwarded",
            localUrl: "http://127.0.0.1:54322/",
            displayUrl: "http://localhost:3000/",
            localPort: 54322,
            remotePort: 3000,
            remapped: true,
            scope: "local",
          }),
          { status: 200 },
        ),
    );
    expect(localOk).toEqual({
      mode: "forwarded",
      localUrl: "http://127.0.0.1:54322/",
      displayUrl: "http://localhost:3000/",
      localPort: 54322,
      remotePort: 3000,
      remapped: true,
      scope: "local",
    });

    const badScope = await requestSidebarBrowserForward(
      "local-thread-1",
      "http://localhost:3000/",
      undefined,
      async () =>
        new Response(
          JSON.stringify({
            mode: "forwarded",
            localUrl: "http://127.0.0.1:54322/",
            displayUrl: "http://localhost:3000/",
            localPort: 54322,
            remotePort: 3000,
            remapped: true,
            scope: "unknown",
          }),
          { status: 200 },
        ),
    );
    expect(badScope).toEqual({ mode: "stream", reason: "forward-failed" });
  });

  it("resolves the forward endpoint relative to document.baseURI under a subpath", async () => {
    const previousDocument = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      value: { baseURI: "http://127.0.0.1:4400/codexhost/app/" },
      configurable: true,
      writable: true,
    });
    try {
      const requested: string[] = [];
      await requestSidebarBrowserForward(
        "web-remote:abc",
        "http://localhost:5173/",
        undefined,
        async (input) => {
          requested.push(String(input));
          return new Response(JSON.stringify({ mode: "stream", reason: "peer-offline" }), {
            status: 200,
          });
        },
      );
      expect(requested).toEqual([
        "http://127.0.0.1:4400/codexhost/app/api/sidebar-browser/forward",
      ]);
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: previousDocument,
        configurable: true,
        writable: true,
      });
    }
  });
});

class FakeWebSocket {
  static readonly OPEN = 1;
  static created: string[] = [];
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  binaryType = "arraybuffer";
  readonly sent: string[] = [];
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  closed = false;
  closeCode: number | undefined;
  constructor(url: URL | string) {
    FakeWebSocket.created.push(String(url));
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    const bucket = this.listeners.get(type) ?? new Set();
    bucket.add(listener);
    this.listeners.set(type, bucket);
  }
  emit(type: string, event: unknown = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }
}

describe("RemoteFrame local port-forward lifecycle", () => {
  const originalWs = globalThis.WebSocket;
  const originalLocation = globalThis.location;
  const originalDocument = globalThis.document;

  afterEach(() => {
    FakeWebSocket.created = [];
    FakeWebSocket.instances = [];
    vi.useRealTimers();
    globalThis.WebSocket = originalWs;
    Object.defineProperty(globalThis, "location", {
      value: originalLocation,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: originalDocument,
      configurable: true,
      writable: true,
    });
  });

  function setupFrame(options: {
    sessionId: string;
    isLocal: boolean;
    resolveForward: (
      sessionId: string,
      url: string,
      signal?: AbortSignal,
    ) => Promise<SidebarBrowserForwardResponse>;
  }) {
    FakeWebSocket.created = [];
    FakeWebSocket.instances = [];
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const baseUrl = options.isLocal ? "http://127.0.0.1:4400/" : "https://demo.r.chost.dev/";
    Object.defineProperty(globalThis, "location", {
      value: new URL(baseUrl),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: { baseURI: baseUrl },
      configurable: true,
      writable: true,
    });

    const iframeUpdates: Array<NativeIframeSpec | undefined> = [];
    const presentation = {
      current: [],
      setNativeIframe: vi.fn((spec: NativeIframeSpec | undefined) => {
        iframeUpdates.push(spec);
      }),
      setEditables: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RemotePresentation;
    const direct = {
      subscribe: vi.fn(() => () => {}),
    } as unknown as DirectSession;

    const frame = new RemoteFrame(
      {
        tabId: "tab-1",
        initial: undefined,
        persist: vi.fn(),
        openRequested: vi.fn(),
      },
      `${options.sessionId}:tab-1`,
      presentation,
      direct,
      {
        sessionId: options.sessionId,
        isLocalOrigin: () => options.isLocal,
        resolveForward: (sessionId, url, signal) => options.resolveForward(sessionId, url, signal),
      },
    );
    return { frame, iframeUpdates, direct };
  }

  it("renders native iframe without opening Screencast WS, supports reload and switching back to stream", async () => {
    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "forwarded",
      localUrl: "http://127.0.0.1:54321/app",
      displayUrl: "http://localhost:5173/app",
      localPort: 54321,
      remotePort: 5173,
      remapped: true,
    }));
    const { frame, iframeUpdates } = setupFrame({
      sessionId: "web-remote:peer-session",
      isLocal: true,
      resolveForward,
    });

    // No Screencast WebSocket opened eagerly for a remote session on localhost.
    expect(FakeWebSocket.created).toHaveLength(0);

    frame.loadUrl({ kind: "http", url: "http://localhost:5173/app", title: "localhost" });
    await vi.waitFor(() => {
      expect(iframeUpdates).toHaveLength(1);
    });

    // Still zero Screencast WebSockets!
    expect(FakeWebSocket.created).toHaveLength(0);
    expect(iframeUpdates[0]?.localUrl).toBe("http://127.0.0.1:54321/app");
    expect(frame.getSnapshot().target?.url).toBe("http://localhost:5173/app");
    expect(frame.getSnapshot().externalUrl).toBe("http://127.0.0.1:54321/app");
    expect(frame.getSnapshot().portForward).toEqual({
      localUrl: "http://127.0.0.1:54321/app",
      localPort: 54321,
      remotePort: 5173,
      remapped: true,
      scope: "remote",
    });
    expect(frame.getSnapshot().loading).toBe(true);

    // Iframe load clears loading state.
    iframeUpdates[0]?.onLoad();
    expect(frame.getSnapshot().loading).toBe(false);
    expect(frame.getSnapshot().address).toBe("observed");

    // Reload increments reloadNonce and keeps native iframe mode.
    frame.reload();
    await vi.waitFor(() => {
      expect(iframeUpdates).toHaveLength(2);
    });
    expect(iframeUpdates[1]?.reloadNonce).toBe(1);
    expect(FakeWebSocket.created).toHaveLength(0);

    // Switching back to stream tears down iframe and opens Screencast WS.
    frame.switchToStream();
    expect(iframeUpdates.at(-1)).toBeUndefined();
    expect(frame.getSnapshot().portForward).toBeUndefined();
    expect(frame.getSnapshot().externalUrl).toBeUndefined();
    expect(FakeWebSocket.created).toHaveLength(1);

    await frame.dispose();
  });

  it("never calls forward API on non-local origins and uses Screencast directly", async () => {
    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "stream",
      reason: "not-local",
    }));
    const { frame, iframeUpdates } = setupFrame({
      sessionId: "web-remote:peer-session",
      isLocal: false,
      resolveForward,
    });

    expect(FakeWebSocket.created).toHaveLength(1);
    frame.loadUrl({ kind: "http", url: "http://localhost:5173/", title: "localhost" });
    expect(resolveForward).not.toHaveBeenCalled();
    expect(iframeUpdates.at(-1)).toBeUndefined();

    await frame.dispose();
  });

  it("defers Screencast WS for local sessions, opens original URL externally for scope=local, and connects stream on non-loopback or fallback", async () => {
    const resolveForward = vi.fn(
      async (_sessionId: string, url: string): Promise<SidebarBrowserForwardResponse> => {
        if (url.includes(":4400")) {
          return { mode: "stream", reason: "forward-failed" };
        }
        return {
          mode: "forwarded",
          localUrl: "http://127.0.0.1:55123/dashboard",
          displayUrl: "http://localhost:3000/dashboard",
          localPort: 55123,
          remotePort: 3000,
          remapped: true,
          scope: "local",
        };
      },
    );
    const { frame, iframeUpdates } = setupFrame({
      sessionId: "local-thread-1",
      isLocal: true,
      resolveForward,
    });

    // Local session on a local origin does not eagerly spin up Screencast WS.
    expect(FakeWebSocket.created).toHaveLength(0);

    frame.loadUrl({ kind: "http", url: "http://localhost:3000/dashboard", title: "localhost" });
    await vi.waitFor(() => {
      expect(iframeUpdates).toHaveLength(1);
    });

    expect(FakeWebSocket.created).toHaveLength(0);
    expect(iframeUpdates[0]?.localUrl).toBe("http://127.0.0.1:55123/dashboard");
    expect(frame.getSnapshot().target?.url).toBe("http://localhost:3000/dashboard");
    // Local scope opens the original localhost URL directly in the system browser.
    expect(frame.getSnapshot().externalUrl).toBe("http://localhost:3000/dashboard");
    expect(frame.getSnapshot().portForward).toEqual({
      localUrl: "http://127.0.0.1:55123/dashboard",
      localPort: 55123,
      remotePort: 3000,
      remapped: true,
      scope: "local",
    });

    // Reload keeps local scope and original externalUrl without opening Screencast WS.
    frame.reload();
    await vi.waitFor(() => {
      expect(iframeUpdates).toHaveLength(2);
    });
    expect(iframeUpdates[1]?.reloadNonce).toBe(1);
    expect(frame.getSnapshot().externalUrl).toBe("http://localhost:3000/dashboard");
    expect(FakeWebSocket.created).toHaveLength(0);

    // Switching back to stream opens Screencast WS on demand.
    frame.switchToStream();
    expect(iframeUpdates.at(-1)).toBeUndefined();
    expect(frame.getSnapshot().portForward).toBeUndefined();
    expect(frame.getSnapshot().externalUrl).toBeUndefined();
    expect(FakeWebSocket.created).toHaveLength(1);

    await frame.dispose();

    // Non-loopback navigation or forward fallback connects Screencast WS on demand.
    const { frame: publicFrame } = setupFrame({
      sessionId: "local-thread-2",
      isLocal: true,
      resolveForward,
    });
    expect(FakeWebSocket.created).toHaveLength(0);
    publicFrame.loadUrl({ kind: "https", url: "https://example.com/", title: "example.com" });
    expect(FakeWebSocket.created).toHaveLength(1);
    await publicFrame.dispose();

    const { frame: blockedFrame } = setupFrame({
      sessionId: "local-thread-3",
      isLocal: true,
      resolveForward,
    });
    expect(FakeWebSocket.created).toHaveLength(0);
    blockedFrame.loadUrl({ kind: "http", url: "http://127.0.0.1:4400/", title: "127.0.0.1" });
    await vi.waitFor(() => {
      expect(FakeWebSocket.created).toHaveLength(1);
    });
    expect(blockedFrame.getSnapshot().portForward).toBeUndefined();
    await blockedFrame.dispose();
  });

  it("streams Remote Peer tabs with session query, skips Hub DirectSession, preserves remoteHost, handles unavailable retries, and releases WS on session switch", async () => {
    vi.useFakeTimers();
    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "stream",
      reason: "not-local",
    }));
    const { frame, direct } = setupFrame({
      sessionId: "web-remote:peer-session",
      isLocal: false,
      resolveForward,
    });

    expect(FakeWebSocket.created).toHaveLength(1);
    const createdUrlRaw = FakeWebSocket.created[0];
    if (!createdUrlRaw) throw new Error("expected first socket URL");
    const createdUrl = new URL(createdUrlRaw);
    expect(createdUrl.searchParams.get("session")).toBe("web-remote:peer-session");

    const ws1 = FakeWebSocket.instances[0];
    if (!ws1) throw new Error("expected first socket instance");
    ws1.emit("open");
    // Remote Peer tabs must never bind Hub's WebRTC DirectSession.
    expect(direct.subscribe).not.toHaveBeenCalled();

    ws1.emit("message", {
      data: JSON.stringify({
        type: "host",
        scope: "remote-peer",
        hostId: "remote-peer:p1",
        hostName: "Peer-B-Workstation",
        directAllowed: false,
      }),
    });
    expect(frame.getSnapshot().remoteHost).toEqual({
      hostId: "remote-peer:p1",
      hostName: "Peer-B-Workstation",
    });

    // Receiving page state preserves remoteHost indicator.
    ws1.emit("message", {
      data: JSON.stringify({
        type: "state",
        url: "http://10.20.30.40:8080/app",
        title: "Peer Intranet App",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: undefined,
      }),
    });
    expect(frame.getSnapshot().remoteHost?.hostName).toBe("Peer-B-Workstation");
    expect(frame.getSnapshot().target?.url).toBe("http://10.20.30.40:8080/app");

    // Switching away from the session unmounts presentation and immediately closes WS.
    frame.handlePresentationUnmounted();
    expect(ws1.closed).toBe(true);
    expect(ws1.closeCode).toBe(1000);

    // Switching back remounts presentation and reconnects cleanly.
    frame.handlePresentationMounted();
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Non-retriable unavailable stops reconnect timer; manual reload retries.
    const ws2 = FakeWebSocket.instances[1];
    if (!ws2) throw new Error("expected second socket instance");
    ws2.emit("message", {
      data: JSON.stringify({
        type: "unavailable",
        reason: "peer-unsupported",
        hostId: "remote-peer:p1",
        hostName: "Legacy-Peer",
        retriable: false,
      }),
    });
    ws2.emit("close", { code: 1000, reason: "" });
    expect(frame.getSnapshot().unavailable).toEqual({
      reason: "peer-unsupported",
      hostId: "remote-peer:p1",
      hostName: "Legacy-Peer",
      retriable: false,
      autoRetrying: false,
    });
    vi.advanceTimersByTime(10_000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Manual reload clears unavailable and retries immediately; retriable offline backs off exponentially
    // even though each WS opens before receiving `unavailable` + `close`.
    frame.reload();
    expect(FakeWebSocket.instances).toHaveLength(3);
    const ws3 = FakeWebSocket.instances[2];
    if (!ws3) throw new Error("expected third socket instance");
    ws3.emit("open");
    ws3.emit("message", {
      data: JSON.stringify({
        type: "unavailable",
        reason: "peer-offline",
        hostId: "remote-peer:p1",
        hostName: "Peer-B-Workstation",
        retriable: true,
      }),
    });
    ws3.emit("close", { code: 1000, reason: "" });
    vi.advanceTimersByTime(550);
    expect(FakeWebSocket.instances).toHaveLength(4);

    // Second consecutive open -> unavailable -> close doubles backoff to 1000ms (no 500ms retry storm).
    const ws4 = FakeWebSocket.instances[3];
    if (!ws4) throw new Error("expected fourth socket instance");
    ws4.emit("open");
    ws4.emit("message", {
      data: JSON.stringify({
        type: "unavailable",
        reason: "peer-busy",
        hostId: "remote-peer:p1",
        hostName: "Peer-B-Workstation",
        retriable: true,
      }),
    });
    ws4.emit("close", { code: 1000, reason: "" });
    vi.advanceTimersByTime(600);
    expect(FakeWebSocket.instances).toHaveLength(4);

    // Manual reload while a retryTimer is pending (with target set) cancels timer and reconnects immediately.
    frame.reload();
    expect(FakeWebSocket.instances).toHaveLength(5);
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(5);

    // Receiving non-retriable unavailable BEFORE old WS closes, then clicking Retry immediately
    // must tear down the stale socket and ignore its late close event instead of hanging in loading.
    const ws5 = FakeWebSocket.instances[4];
    if (!ws5) throw new Error("expected fifth socket instance");
    ws5.emit("open");
    ws5.emit("message", {
      data: JSON.stringify({
        type: "unavailable",
        reason: "peer-disabled",
        hostId: "remote-peer:p1",
        hostName: "Peer-B-Workstation",
        retriable: false,
      }),
    });
    frame.reload();
    expect(ws5.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(6);
    ws5.emit("close", { code: 1000, reason: "" });
    const ws6 = FakeWebSocket.instances[5];
    if (!ws6) throw new Error("expected sixth socket instance");
    ws6.emit("open");
    ws6.emit("message", {
      data: JSON.stringify({
        type: "state",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      }),
    });
    ws6.emit("message", {
      data: JSON.stringify({
        type: "state",
        url: "http://10.20.30.40:8080/recovered",
        title: "Recovered",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: undefined,
      }),
    });
    expect(frame.getSnapshot().loading).toBe(false);
    expect(frame.getSnapshot().unavailable).toBeUndefined();
    expect(frame.getSnapshot().target?.url).toBe("http://10.20.30.40:8080/recovered");

    await frame.dispose();
  });

  it("resumes an interrupted port-forward lookup on remount instead of falling back to stream", async () => {
    let callCount = 0;
    const resolveForward = vi.fn(
      (
        _sessionId: string,
        url: string,
        signal?: AbortSignal,
      ): Promise<SidebarBrowserForwardResponse> => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<SidebarBrowserForwardResponse>((resolve) => {
            signal?.addEventListener(
              "abort",
              () => resolve({ mode: "stream", reason: "forward-failed" }),
              { once: true },
            );
          });
        }
        return Promise.resolve({
          mode: "forwarded",
          localUrl: "http://127.0.0.1:44123/app",
          displayUrl: url,
          localPort: 44123,
          remotePort: 5173,
          remapped: true,
          scope: "remote",
          hostName: "Peer-B-Workstation",
        });
      },
    );
    const { frame, iframeUpdates } = setupFrame({
      sessionId: "web-remote:peer-session",
      isLocal: true,
      resolveForward,
    });

    frame.loadUrl({ kind: "http", url: "http://localhost:5173/app", title: "localhost" });
    expect(resolveForward).toHaveBeenCalledTimes(1);

    // Unmounting mid-lookup aborts the forward probe without falling back to stream mode.
    const firstSignal = resolveForward.mock.calls[0]?.[2];
    expect(firstSignal).toBeDefined();
    expect(firstSignal?.aborted).toBe(false);
    frame.handlePresentationUnmounted();
    expect(firstSignal?.aborted).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(0);

    // Remounting replays the interrupted port-forward lookup and attaches the native iframe.
    frame.handlePresentationMounted();
    await vi.waitFor(() => {
      expect(frame.getSnapshot().portForward?.localPort).toBe(44123);
    });
    expect(resolveForward).toHaveBeenCalledTimes(2);
    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(iframeUpdates.at(-1)?.localUrl).toBe("http://127.0.0.1:44123/app");

    await frame.dispose();
  });

  it("recovers expired server tabs on remount without clobbering still-alive tabs", async () => {
    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "stream",
      reason: "not-loopback",
    }));
    const { frame } = setupFrame({
      sessionId: "web-remote:peer-live",
      isLocal: false,
      resolveForward,
    });

    frame.loadUrl({ kind: "http", url: "https://example.com/docs", title: "example.com" });
    const firstWs = FakeWebSocket.instances[0]!;
    firstWs.emit("open");
    firstWs.emit("message", {
      data: JSON.stringify({
        type: "state",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      }),
    });
    firstWs.emit("message", {
      data: JSON.stringify({
        type: "state",
        url: "https://example.com/docs",
        title: "Docs",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      }),
    });
    expect(frame.getSnapshot().address).toBe("observed");

    // Switching away closes the stream; remounting onto a still-live server tab reuses it without re-navigating.
    frame.handlePresentationUnmounted();
    frame.handlePresentationMounted();
    const aliveWs = FakeWebSocket.instances[1]!;
    aliveWs.emit("open");
    aliveWs.emit("message", {
      data: JSON.stringify({
        type: "state",
        url: "https://example.com/docs",
        title: "Docs",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      }),
    });
    expect(aliveWs.sent.filter((msg) => msg.includes('"navigate"'))).toHaveLength(0);

    // Remounting after the server swept the detached tab (initial state.url === undefined) re-navigates to the preserved target.
    frame.handlePresentationUnmounted();
    frame.handlePresentationMounted();
    const sweptWs = FakeWebSocket.instances[2]!;
    sweptWs.emit("open");
    sweptWs.emit("message", {
      data: JSON.stringify({
        type: "state",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      }),
    });
    expect(sweptWs.sent).toContain(
      JSON.stringify({ type: "navigate", url: "https://example.com/docs" }),
    );

    await frame.dispose();
  });
});
