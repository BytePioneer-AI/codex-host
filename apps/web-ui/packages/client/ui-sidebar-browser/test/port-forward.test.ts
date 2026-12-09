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
  readyState = 1;
  binaryType = "arraybuffer";
  readonly sent: string[] = [];
  closed = false;
  constructor(url: URL | string) {
    FakeWebSocket.created.push(String(url));
  }
  addEventListener(): void {}
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
  }
}

describe("RemoteFrame local port-forward lifecycle", () => {
  const originalWs = globalThis.WebSocket;
  const originalLocation = globalThis.location;
  const originalDocument = globalThis.document;

  afterEach(() => {
    FakeWebSocket.created = [];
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
    resolveForward: (sessionId: string, url: string) => Promise<SidebarBrowserForwardResponse>;
  }) {
    FakeWebSocket.created = [];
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
        resolveForward: (sessionId, url) => options.resolveForward(sessionId, url),
      },
    );
    return { frame, iframeUpdates };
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
});
