import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SidebarBrowserCollabTabSummary,
  SidebarBrowserControlState,
  SidebarBrowserState,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import { BrowserController } from "../src/client/browser/BrowserController.ts";
import {
  decodeSessionIdentity,
  matchesSessionId,
  SidebarBrowserCollabStore,
} from "../src/client/collab/collab-store.ts";
import type { DirectSession } from "../src/client/remote/DirectSession.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import type { RemotePresentation } from "../src/client/remote/RemotePresentation.ts";

class FakeSocket {
  static readonly OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  binaryType = "arraybuffer";
  readonly url: string;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: URL | string) {
    this.url = String(url);
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const group = this.listeners.get(type) ?? new Set();
    group.add(listener);
    this.listeners.set(type, group);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    for (const listener of this.listeners.get("open") ?? []) listener({});
  }

  emitJson(payload: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data: JSON.stringify(payload) });
    }
  }
}

function encodeCompoundRemoteSessionId(hostId: string, threadId: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify([hostId, threadId]));
  const b64url = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
  return `web-remote:${b64url}`;
}

describe("collaborative attach-only RemoteFrame & BrowserController", () => {
  const originalWs = globalThis.WebSocket;
  const originalLocation = globalThis.location;
  const originalDocument = globalThis.document;

  afterEach(() => {
    FakeSocket.instances = [];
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

  function setupBrowserEnv(): void {
    FakeSocket.instances = [];
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
    Object.defineProperty(globalThis, "location", {
      value: new URL("http://127.0.0.1:4400/"),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: { baseURI: "http://127.0.0.1:4400/" },
      configurable: true,
      writable: true,
    });
  }

  it("attaches to an existing collaborative page with zero navigate messages and receives state/control-state", () => {
    setupBrowserEnv();
    const collabStore = new SidebarBrowserCollabStore();
    const presentation = {
      current: [{ type: "visible", visible: true }],
      mount: vi.fn(() => () => {}),
      setNativeIframe: vi.fn(),
      setEditables: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RemotePresentation;
    const direct = {
      subscribe: vi.fn(() => () => {}),
    } as unknown as DirectSession;
    const resolveForward = vi.fn();

    const abort = new AbortController();
    const actions = { replace: vi.fn(), forget: vi.fn() };
    const controller = new BrowserController({
      tabId: "tab-collab-1" as TabId,
      signal: abort.signal,
      applicationOrigin: "http://127.0.0.1:4400",
      initial: undefined,
      actions: actions as never,
      remoteTabKey: "collab:thread-42:1",
      collabTab: true,
      attachOnly: true,
      initialDisplayUrl: "http://localhost:5173/dashboard",
      openTab: vi.fn(),
      preferences: {
        searchEngine: () => "google",
        addressOpening: () => "sidebar",
        openExternal: vi.fn(),
      },
      createPage: (options) => {
        const frame = new RemoteFrame(
          options,
          "collab:thread-42:1",
          presentation,
          direct,
          { sessionId: "thread-42", isLocalOrigin: () => true, resolveForward },
          { forceStream: true, collabTab: true, attachOnly: true, collabStore },
        );
        return { frame, presentation };
      },
    });

    controller.mount("viewport-1");
    controller.start("http://localhost:5173/dashboard", true);

    expect(FakeSocket.instances).toHaveLength(1);
    expect(resolveForward).not.toHaveBeenCalled();

    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();

    // Must never send an initial navigate when attaching to an active server collaborative tab.
    const sentMessages = socket.sent.map((raw) => JSON.parse(raw) as { type: string });
    expect(sentMessages.filter((msg) => msg.type === "navigate")).toHaveLength(0);

    // Seeded displayUrl is immediately visible and restore overlay stays suppressed.
    expect(controller.getSnapshot().frame.target?.url).toBe("http://localhost:5173/dashboard");
    expect(controller.getSnapshot().restoreTarget).toBeUndefined();

    // Server pushes authoritative state and agent_driving control-state without interruption.
    const serverState: SidebarBrowserState = {
      type: "state",
      url: "http://localhost:5173/dashboard",
      title: "Dashboard",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    };
    const drivingState: SidebarBrowserControlState = {
      type: "control-state",
      mode: "agent_driving",
      revision: 3,
      collabTab: true,
      threadId: "thread-42",
      agentLabel: "Assistant",
      actionText: "Clicking Save",
      actionKind: "click",
      actionSeq: 1,
      startedAt: 1000,
    };
    socket.emitJson(serverState);
    socket.emitJson(drivingState);

    expect(controller.getSnapshot().frame.target?.title).toBe("Dashboard");
    expect(controller.getSnapshot().frame.agentControl).toEqual(drivingState);
    expect(collabStore.getActiveTabsForSession("thread-42")).toHaveLength(1);

    // Explicit user navigation via loadUrl does send navigate.
    controller.loadUrl("https://example.com/settings");
    const afterUserNav = socket.sent.map(
      (raw) => JSON.parse(raw) as { type: string; url?: string },
    );
    expect(afterUserNav.filter((msg) => msg.type === "navigate")).toEqual([
      { type: "navigate", url: "https://example.com/settings" },
    ]);

    void controller.dispose();
  });
});

describe("SidebarBrowserCollabStore compound remote sessionId matching", () => {
  function makeSummary(
    overrides: Partial<SidebarBrowserCollabTabSummary> & { tabKey: string },
  ): SidebarBrowserCollabTabSummary {
    return {
      pageInstanceId: "page-1",
      collabTab: true,
      createdByAgent: true,
      controlMode: "agent_driving",
      title: "Preview",
      updatedAt: 100,
      ...overrides,
    };
  }

  it("matches canonical base64url remote Peer sessionId against bare boundThreadId without cross-session leakage", () => {
    const store = new SidebarBrowserCollabStore();
    const remoteSessionA = encodeCompoundRemoteSessionId("remote-peer:peer-a", "thread-42");
    const remoteSessionB = encodeCompoundRemoteSessionId("remote-peer:peer-b", "thread-42");
    const remoteOtherThread = encodeCompoundRemoteSessionId("remote-peer:peer-a", "thread-99");

    expect(decodeSessionIdentity(remoteSessionA)).toEqual({
      raw: remoteSessionA,
      hostId: "remote-peer:peer-a",
      threadId: "thread-42",
    });

    store.applyServerTabs([
      makeSummary({
        tabKey: "collab:thread-42:1",
        boundThreadId: "thread-42",
        boundAgentLabel: "Assistant",
        actionText: "Inspecting layout",
      }),
      makeSummary({
        tabKey: "collab:thread-other:1",
        boundThreadId: "thread-other",
        boundAgentLabel: "Other",
      }),
      makeSummary({
        tabKey: "collab:peer-b-only:1",
        boundThreadId: remoteSessionB,
        boundAgentLabel: "Peer B",
      }),
    ]);

    const activeForA = store.getActiveTabsForSession(remoteSessionA);
    expect(activeForA.map((tab) => tab.tabKey)).toEqual(["collab:thread-42:1"]);

    // Unrelated thread on the same remote peer must not match.
    expect(store.getActiveTabsForSession(remoteOtherThread)).toEqual([]);

    // Distinct remote hosts carrying explicit hostIds must not match each other.
    expect(matchesSessionId(remoteSessionB, remoteSessionA)).toBe(false);
    expect(matchesSessionId("thread-42", remoteSessionA)).toBe(true);
    expect(matchesSessionId("thread-99", remoteSessionA)).toBe(false);
  });

  it("matches colon-delimited remote session IDs and ignores remote drafts", () => {
    const store = new SidebarBrowserCollabStore();
    store.applyServerTabs([
      makeSummary({
        tabKey: "collab:t-colon:1",
        boundThreadId: "t-colon",
      }),
    ]);

    expect(store.getActiveTabsForSession("web-remote:peer-1:t-colon")).toHaveLength(1);
    expect(store.getActiveTabsForSession("remote-control:box-1:t-colon")).toHaveLength(1);
    expect(store.getActiveTabsForSession("web-remote:draft-t-colon")).toHaveLength(0);
    expect(store.getActiveTabsForSession("remote-control:t-colon")).toHaveLength(0);
  });
});
