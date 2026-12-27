import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { SidebarBrowserForwardResponse } from "@codexhost/shared-contracts/sidebar-browser";
import { parseBrowserAddress } from "../src/client/browser/url.ts";
import type { DirectSession } from "../src/client/remote/DirectSession.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import type { RemotePresentation } from "../src/client/remote/RemotePresentation.ts";
import type {
  TauriSidebarBrowserBridge,
  TauriSidebarBrowserEvent,
} from "../src/client/tauri/bridge.ts";
import { TauriWebViewFrame } from "../src/client/tauri/TauriWebViewFrame.ts";
import type { TauriWebViewPresentation } from "../src/client/tauri/TauriWebViewPresentation.ts";

function makeElement(): BrowserElementAnnotation {
  return {
    id: "tauri-el-1",
    url: "https://example.com/",
    pageTitle: "Example",
    selector: "main > h1",
    tag: "h1",
    domId: null,
    role: "heading",
    accessibleName: "Example Domain",
    text: "Example Domain",
    attributes: {},
    rect: { x: 40, y: 60, width: 300, height: 42 },
    viewport: { width: 1200, height: 800 },
  };
}

function createBridge(withAnnotate: boolean): {
  readonly bridge: TauriSidebarBrowserBridge;
  readonly emit: (event: TauriSidebarBrowserEvent) => void;
  readonly setAnnotate: ReturnType<typeof vi.fn>;
} {
  let listener: ((event: TauriSidebarBrowserEvent) => void) | undefined;
  const setAnnotate = vi.fn(async (_tabId: string, enabled: boolean) => enabled);
  const bridge: TauriSidebarBrowserBridge = {
    version: 1,
    ensure: vi.fn(async () => {}),
    navigate: vi.fn(async () => {}),
    setBounds: vi.fn(async () => {}),
    navAction: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    subscribe: (fn) => {
      listener = fn;
      return () => {
        if (listener === fn) listener = undefined;
      };
    },
    ...(withAnnotate ? { setAnnotate } : {}),
  };
  return {
    bridge,
    emit: (event) => listener?.(event),
    setAnnotate,
  };
}

describe("TauriWebViewFrame element picking", () => {
  it("exposes annotateSupported based on bridge.setAnnotate and routes annotate events", async () => {
    const onElementAnnotated = vi.fn();
    const { bridge, emit, setAnnotate } = createBridge(true);
    const presentation = { dispose: vi.fn() } as unknown as TauriWebViewPresentation;
    const frame = new TauriWebViewFrame(
      {
        tabId: "tab-1",
        initial: undefined,
        persist: () => {},
        openRequested: () => {},
        onElementAnnotated,
      },
      "sess:tab-1",
      "sess",
      bridge,
      presentation,
      { isLocalOrigin: () => true },
    );

    expect(frame.getSnapshot().annotateSupported).toBe(true);
    expect(frame.getSnapshot().annotating).toBe(false);

    const parsed = parseBrowserAddress("https://example.com/");
    if (!parsed.ok) throw new Error("expected valid URL");
    frame.loadUrl(parsed.target);
    await Promise.resolve();

    frame.setAnnotate(true);
    await Promise.resolve();
    expect(setAnnotate).toHaveBeenCalledWith("sess:tab-1", true);
    expect(frame.getSnapshot().annotating).toBe(true);

    const picked = makeElement();
    emit({ tabId: "sess:tab-1", kind: "annotated", annotation: picked });
    expect(onElementAnnotated).toHaveBeenCalledWith(picked);

    emit({ tabId: "sess:tab-1", kind: "annotateState", active: false });
    expect(frame.getSnapshot().annotating).toBe(false);

    await frame.dispose();
  });

  it("marks annotateSupported false when desktop bridge omits setAnnotate", async () => {
    const { bridge } = createBridge(false);
    const presentation = { dispose: vi.fn() } as unknown as TauriWebViewPresentation;
    const frame = new TauriWebViewFrame(
      {
        tabId: "tab-2",
        initial: undefined,
        persist: () => {},
        openRequested: () => {},
      },
      "sess:tab-2",
      "sess",
      bridge,
      presentation,
      { isLocalOrigin: () => true },
    );
    expect(frame.getSnapshot().annotateSupported).toBe(false);
    await frame.dispose();
  });
});

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  binaryType = "arraybuffer";
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();

  constructor(readonly url: URL | string) {
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event?: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = MockWebSocket.CLOSED;
  }

  emitOpen(): void {
    this.readyState = MockWebSocket.OPEN;
    for (const fn of this.listeners.get("open") ?? []) fn({});
  }

  emitMessage(payload: unknown): void {
    const data = JSON.stringify(payload);
    for (const fn of this.listeners.get("message") ?? []) fn({ data });
  }

  emitClose(code = 1006, reason = ""): void {
    this.readyState = MockWebSocket.CLOSED;
    for (const fn of this.listeners.get("close") ?? []) fn({ code, reason });
  }
}

describe("RemoteFrame element picking after forwarded-to-stream switch", () => {
  const originalWs = globalThis.WebSocket;
  const originalLocation = globalThis.location;
  const originalDocument = globalThis.document;

  afterEach(() => {
    MockWebSocket.instances = [];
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

  async function setupForwardedFrame(displayUrl: string, localUrl = "http://127.0.0.1:54321/") {
    MockWebSocket.instances = [];
    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    const baseUrl = "http://127.0.0.1:4400/";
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

    const presentation = {
      current: [],
      setNativeIframe: vi.fn(),
      setEditables: vi.fn(),
      setAnnotating: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RemotePresentation;
    const direct = {
      subscribe: vi.fn(() => () => {}),
    } as unknown as DirectSession;

    const resolveForward = vi.fn(async (): Promise<SidebarBrowserForwardResponse> => ({
      mode: "forwarded",
      localUrl,
      displayUrl,
      localPort: 54321,
      remotePort: 60034,
      remapped: true,
      scope: "local",
    }));

    const frame = new RemoteFrame(
      {
        tabId: "tab-remote-1",
        initial: undefined,
        persist: vi.fn(),
        openRequested: vi.fn(),
      },
      "sess:tab-remote-1",
      presentation,
      direct,
      {
        sessionId: "sess",
        isLocalOrigin: () => true,
        resolveForward,
      },
    );

    const parsed = parseBrowserAddress(displayUrl);
    if (!parsed.ok) throw new Error("expected valid URL");
    frame.loadUrl(parsed.target);
    await Promise.resolve();
    await Promise.resolve();
    expect(frame.getSnapshot().carrierKind).toBe("forwarded");
    return { frame };
  }

  function sentMessages(socket: MockWebSocket): Array<Record<string, unknown>> {
    return socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }

  it("waits for an observed stream URL before enabling queued element picking", async () => {
    const { frame } = await setupForwardedFrame(
      "http://127.0.0.1:5173/billing",
      "http://127.0.0.1:54321/billing",
    );

    // Enabling picker while forwarded auto-switches to stream and queues annotate.
    frame.setAnnotate(true);
    expect(MockWebSocket.instances).toHaveLength(1);
    const socket = MockWebSocket.instances[0]!;
    socket.emitOpen();

    // Server sends initial empty idle state before navigate finishes: must NOT send annotate yet.
    socket.emitMessage({
      type: "state",
      url: undefined,
      title: "",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    // Once the navigated URL is observed and finished loading, queued annotate flushes.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:5173/billing",
      title: "Billing",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket)).toContainEqual({
      type: "annotate",
      enabled: true,
    });

    await frame.dispose();
  });

  it("ignores stale previous-page state before the switched target URL finishes loading", async () => {
    const { frame } = await setupForwardedFrame("http://127.0.0.1:60034/");

    frame.setAnnotate(true);
    const socket = MockWebSocket.instances[0]!;
    socket.emitOpen();

    // Server immediately pushes the previous stream tab's idle state before processing navigate.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);
    expect(frame.getSnapshot().target?.url).toBe("http://127.0.0.1:60034/");
    expect(frame.getSnapshot().loading).toBe(true);

    // Server begins navigating away from Old Page A to Page B.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: true,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:60034/",
      title: "Page B",
      loading: true,
      canGoBack: true,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    // Once Page B finishes loading, queued annotate flushes exactly once.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:60034/",
      title: "Page B",
      loading: false,
      canGoBack: true,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).filter((msg) => msg.type === "annotate")).toEqual([
      { type: "annotate", enabled: true },
    ]);

    await frame.dispose();
  });

  it("waits for reload to finish when the stream tab already held the same URL", async () => {
    const { frame } = await setupForwardedFrame("http://127.0.0.1:60034/");

    frame.setAnnotate(true);
    const socket = MockWebSocket.instances[0]!;
    socket.emitOpen();

    // Pre-navigate attach() snapshot carries the exact same URL from an earlier stream session.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:60034/",
      title: "Page B",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    // Server processes navigate, starts loading, then completes.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:60034/",
      title: "Page B",
      loading: true,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:60034/",
      title: "Page B",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).filter((msg) => msg.type === "annotate")).toEqual([
      { type: "annotate", enabled: true },
    ]);

    await frame.dispose();
  });

  it("enables queued element picking after a redirected navigation completes", async () => {
    const { frame } = await setupForwardedFrame("http://127.0.0.1:60034/");

    frame.setAnnotate(true);
    const socket = MockWebSocket.instances[0]!;
    socket.emitOpen();

    // Stale attach() state for Old Page A must be ignored.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    // Navigation starts, redirects to a different origin/path, and finishes.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: true,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    socket.emitMessage({
      type: "state",
      url: "https://sso.example.com/login",
      title: "Sign In",
      loading: true,
      canGoBack: true,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    socket.emitMessage({
      type: "state",
      url: "https://sso.example.com/login",
      title: "Sign In",
      loading: false,
      canGoBack: true,
      canGoForward: false,
      error: undefined,
    });
    expect(frame.getSnapshot().target?.url).toBe("https://sso.example.com/login");
    expect(sentMessages(socket).filter((msg) => msg.type === "annotate")).toEqual([
      { type: "annotate", enabled: true },
    ]);

    await frame.dispose();
  });

  it("matches normalized target URLs without requiring an intermediate loading frame", async () => {
    const { frame } = await setupForwardedFrame("http://LOCALHOST:80/billing");

    frame.setAnnotate(true);
    const socket = MockWebSocket.instances[0]!;
    socket.emitOpen();

    // Stale attach() snapshot for an unrelated page is ignored.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    // Server reports canonicalized URL directly once settled.
    socket.emitMessage({
      type: "state",
      url: "http://localhost/billing",
      title: "Billing",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).filter((msg) => msg.type === "annotate")).toEqual([
      { type: "annotate", enabled: true },
    ]);

    await frame.dispose();
  });

  it("handles repeated enable clicks and cancel while waiting for switched navigation", async () => {
    const { frame } = await setupForwardedFrame("http://127.0.0.1:60034/");

    frame.setAnnotate(true);
    const socket = MockWebSocket.instances[0]!;
    socket.emitOpen();

    // Stale previous-page state arrives; a repeated enable click must still wait.
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    frame.setAnnotate(true);
    expect(sentMessages(socket).some((msg) => msg.type === "annotate")).toBe(false);

    // Canceling before navigation completes prevents annotate from enabling afterward.
    frame.setAnnotate(false);
    socket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:60034/",
      title: "Page B",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(socket).filter((msg) => msg.type === "annotate")).toEqual([
      { type: "annotate", enabled: false },
    ]);

    await frame.dispose();
  });

  it("clears queued element picking on navigation error or socket close", async () => {
    // 1) Navigation error clears pendingAnnotate and does not trigger on later idle state.
    const { frame: errorFrame } = await setupForwardedFrame("http://127.0.0.1:60034/");
    errorFrame.setAnnotate(true);
    const errorSocket = MockWebSocket.instances[0]!;
    errorSocket.emitOpen();
    errorSocket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    errorSocket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: "net::ERR_CONNECTION_REFUSED",
    });
    errorSocket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:60034/",
      title: "Page B",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(sentMessages(errorSocket).some((msg) => msg.type === "annotate")).toBe(false);
    await errorFrame.dispose();

    // 2) Socket close clears pendingAnnotate before navigation completes.
    const { frame: closeFrame } = await setupForwardedFrame("http://127.0.0.1:60034/");
    closeFrame.setAnnotate(true);
    const closeSocket = MockWebSocket.instances[0]!;
    closeSocket.emitOpen();
    closeSocket.emitMessage({
      type: "state",
      url: "http://127.0.0.1:59912/",
      title: "Old Page A",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    closeSocket.emitClose(1006, "network dropped");
    expect(sentMessages(closeSocket).some((msg) => msg.type === "annotate")).toBe(false);
    await closeFrame.dispose();
  });
});
