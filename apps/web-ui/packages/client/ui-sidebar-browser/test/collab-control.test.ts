import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodeSidebarBrowserFrameHeader,
  parseSidebarBrowserClosedMessage,
  parseSidebarBrowserOpenMessage,
  type SidebarBrowserCollabTabSummary,
  type SidebarBrowserControlState,
  type SidebarBrowserState,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import { BrowserController } from "../src/client/browser/BrowserController.ts";
import { browserAddressCheckpoint } from "../src/client/browser/BrowserPersistence.ts";
import {
  findExistingCollabTabForKey,
  planCollabTabReconciliation,
  readPersistedBrowserTabStates,
  type InspectedBrowserTab,
} from "../src/client/collab/collab-reconcile.ts";
import {
  decodeSessionIdentity,
  isPopupTabKey,
  matchesSessionId,
  SidebarBrowserCollabStore,
} from "../src/client/collab/collab-store.ts";
import type { DirectSession } from "../src/client/remote/DirectSession.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import type { RemotePresentation } from "../src/client/remote/RemotePresentation.ts";
import {
  resolveHudDockPlacement,
  resolveVirtualCursorPosition,
  shouldHideControlDock,
} from "../src/client/view/collab-layout.ts";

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

  emitBinary(data: ArrayBuffer): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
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

  it("forwards attachOnly popup open messages without re-navigating and closes cleanly on remote closed", () => {
    setupBrowserEnv();
    const collabStore = new SidebarBrowserCollabStore();
    const makePresentation = () =>
      ({
        current: [{ type: "visible", visible: true }],
        mount: vi.fn(() => () => {}),
        setNativeIframe: vi.fn(),
        setEditables: vi.fn(),
        dispose: vi.fn(),
      }) as unknown as RemotePresentation;
    const direct = {
      subscribe: vi.fn(() => () => {}),
    } as unknown as DirectSession;

    expect(
      parseSidebarBrowserOpenMessage({
        type: "open",
        url: "",
        tabKey: "collab:popup-blank",
        collabTab: true,
        attachOnly: true,
        createdByAgent: false,
      }),
    ).toEqual({
      type: "open",
      url: "",
      tabKey: "collab:popup-blank",
      collabTab: true,
      attachOnly: true,
      createdByAgent: false,
    });
    expect(
      parseSidebarBrowserOpenMessage({
        type: "open",
        url: "https://example.com/",
        attachOnly: true,
      }),
    ).toBeUndefined();
    expect(parseSidebarBrowserClosedMessage({ type: "closed", reason: "page_closed" })).toEqual({
      type: "closed",
      reason: "page_closed",
    });

    const openerAbort = new AbortController();
    const openedRequests: Array<Record<string, unknown>> = [];
    const openerController = new BrowserController({
      tabId: "tab-opener" as TabId,
      signal: openerAbort.signal,
      initial: undefined,
      actions: { replace: vi.fn(), forget: vi.fn() } as never,
      remoteTabKey: "collab:thread-9:1",
      collabTab: true,
      openTab: (request) => {
        openedRequests.push(request as Record<string, unknown>);
      },
      preferences: {
        searchEngine: () => "google",
        addressOpening: () => "sidebar",
        openExternal: vi.fn(),
      },
      createPage: (options) => {
        const presentation = makePresentation();
        const frame = new RemoteFrame(
          options,
          "collab:thread-9:1",
          presentation,
          direct,
          { sessionId: "thread-9", isLocalOrigin: () => true },
          { forceStream: true, collabTab: true, collabStore },
        );
        return { frame, presentation };
      },
    });
    openerController.mount("viewport-opener");
    const openerSocket = FakeSocket.instances[0]!;
    openerSocket.emitOpen();

    // 1. Adopted popup with checkout URL forwards tabKey + attachOnly + createdByAgent=false.
    openerSocket.emitJson({
      type: "open",
      url: "https://checkout.example/session?token=once",
      tabKey: "collab:popup-pay-1",
      collabTab: true,
      attachOnly: true,
      createdByAgent: false,
    });
    // 2. Adopted popup whose URL is still about:blank / empty still opens cleanly without addressFailure.
    openerSocket.emitJson({
      type: "open",
      url: "",
      tabKey: "popup:blank-1",
      collabTab: false,
      attachOnly: true,
      createdByAgent: false,
    });
    expect(openerController.getSnapshot().addressFailure).toBeUndefined();
    expect(openedRequests).toEqual([
      {
        tabKey: "collab:popup-pay-1",
        collabTab: true,
        attachOnly: true,
        createdByAgent: false,
        url: "https://checkout.example/session?token=once",
      },
      {
        tabKey: "popup:blank-1",
        collabTab: false,
        attachOnly: true,
        createdByAgent: false,
      },
    ]);

    // 3. Opening the popup tab with those params attaches directly to tabKey without sending navigate,
    // and closes cleanly when the server broadcasts { type: "closed", reason: "page_closed" }.
    const popupAbort = new AbortController();
    const closeTab = vi.fn();
    const firstReq = openedRequests[0]!;
    const popupController = new BrowserController({
      tabId: "tab-popup-1" as TabId,
      signal: popupAbort.signal,
      initial: undefined,
      actions: { replace: vi.fn(), forget: vi.fn() } as never,
      remoteTabKey: String(firstReq.tabKey),
      collabTab: Boolean(firstReq.collabTab),
      attachOnly: Boolean(firstReq.attachOnly),
      createdByAgent: Boolean(firstReq.createdByAgent),
      initialDisplayUrl: String(firstReq.url),
      openTab: vi.fn(),
      closeTab,
      preferences: {
        searchEngine: () => "google",
        addressOpening: () => "sidebar",
        openExternal: vi.fn(),
      },
      createPage: (options) => {
        const presentation = makePresentation();
        const frame = new RemoteFrame(
          options,
          String(firstReq.tabKey),
          presentation,
          direct,
          { sessionId: "thread-9", isLocalOrigin: () => true },
          {
            forceStream: true,
            collabTab: true,
            attachOnly: true,
            createdByAgent: false,
            collabStore,
          },
        );
        return { frame, presentation };
      },
    });
    popupController.mount("viewport-popup");
    popupController.start(undefined, true);
    const popupSocket = FakeSocket.instances[1]!;
    expect(popupSocket.url).toContain("tab=collab%3Apopup-pay-1");
    popupSocket.emitOpen();
    expect(
      popupSocket.sent
        .map((raw) => JSON.parse(raw) as { type: string })
        .filter((m) => m.type === "navigate"),
    ).toHaveLength(0);

    popupSocket.emitJson({ type: "closed", reason: "page_closed" });
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(popupSocket.readyState).toBe(3);
    expect(popupController.getSnapshot().frame.error).toBeUndefined();

    void popupController.dispose();
    void openerController.dispose();
  });

  it("drops intermediate queued frames during decode, ACKs skipped frames, and shields canvas input while agent_driving", async () => {
    setupBrowserEnv();
    const drawnSequences: number[] = [];
    let releaseFirstDraw!: () => void;
    const firstDrawGate = new Promise<void>((resolve) => {
      releaseFirstDraw = resolve;
    });
    const presentation = {
      current: [{ type: "visible", visible: true, touch: false }],
      mount: vi.fn(() => () => {}),
      setNativeIframe: vi.fn(),
      setEditables: vi.fn(),
      dispose: vi.fn(),
      draw: vi.fn(async (_data: ArrayBuffer, header: { sequence: number }) => {
        drawnSequences.push(header.sequence);
        if (header.sequence === 1) await firstDrawGate;
      }),
    } as unknown as RemotePresentation;
    const direct = {
      subscribe: vi.fn(() => () => {}),
    } as unknown as DirectSession;

    const frame = new RemoteFrame(
      {
        initial: undefined,
        persist: vi.fn(),
        openRequested: vi.fn(),
      },
      "collab:perf-1",
      presentation,
      direct,
      undefined,
      { forceStream: true, collabTab: true },
    );
    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();

    const makeBinaryFrame = (sequence: number): ArrayBuffer => {
      const header = encodeSidebarBrowserFrameHeader({
        format: "jpeg",
        width: 1280,
        height: 800,
        sequence,
        generation: 1,
      });
      const buf = new Uint8Array(header.byteLength + 4);
      buf.set(header, 0);
      return buf.buffer;
    };

    // Frame 1 starts decoding; frames 2 and 3 arrive before frame 1 finishes.
    socket.emitBinary(makeBinaryFrame(1));
    socket.emitBinary(makeBinaryFrame(2));
    socket.emitBinary(makeBinaryFrame(3));
    releaseFirstDraw();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Only frame 1 and newest frame 3 are decoded; skipped frame 2 was still acknowledged.
    expect(drawnSequences).toEqual([1, 3]);
    const acks = socket.sent
      .map((raw) => JSON.parse(raw) as { type: string; sequence?: number })
      .filter((msg) => msg.type === "ack")
      .map((msg) => msg.sequence);
    expect(acks).toContain(2);
    expect(acks).toContain(3);

    // During agent_driving, canvas mouse/wheel/key/text messages are dropped while explicit takeover succeeds.
    socket.emitJson({
      type: "control-state",
      mode: "agent_driving",
      revision: 1,
      collabTab: true,
      threadId: "thread-1",
      agentLabel: "Assistant",
      actionText: "Clicking",
      actionKind: "click",
      actionSeq: 1,
      startedAt: 1000,
    } satisfies SidebarBrowserControlState);

    const beforeShield = socket.sent.length;
    frame.send({ type: "mouse", action: "down", x: 10, y: 10, button: "left", clickCount: 1 });
    frame.send({ type: "wheel", x: 10, y: 10, deltaX: 0, deltaY: 120 });
    frame.send({ type: "key", action: "down", key: "Enter", code: "Enter" });
    frame.send({ type: "text", text: "abc" });
    expect(socket.sent.length).toBe(beforeShield);

    // Key and mouse releases pass through while driving so modifiers held before driving never stick.
    frame.send({ type: "key", action: "up", key: "Shift", code: "ShiftLeft" });
    frame.send({ type: "mouse", action: "up", x: 10, y: 10, button: "left", clickCount: 1 });
    expect(
      socket.sent
        .slice(beforeShield)
        .map((raw) => JSON.parse(raw) as { type: string; action?: string; key?: string }),
    ).toEqual([
      expect.objectContaining({ type: "key", action: "up", key: "Shift" }),
      expect.objectContaining({ type: "mouse", action: "up" }),
    ]);

    const beforeTakeover = socket.sent.length;
    frame.takeover("manual_button");
    expect(frame.getSnapshot().agentControl?.mode).toBe("user_control");
    frame.send({ type: "mouse", action: "down", x: 10, y: 10, button: "left", clickCount: 1 });
    const sentAfterTakeover = socket.sent
      .slice(beforeTakeover)
      .map((raw) => JSON.parse(raw) as { type: string; action?: string });
    expect(sentAfterTakeover).toEqual([
      { type: "control", action: "takeover" },
      expect.objectContaining({ type: "mouse", action: "down" }),
    ]);

    await frame.dispose();
  });

  it("persists attachOnly only when true and keeps non-collab popup tabs in remote attach-only mode", () => {
    setupBrowserEnv();
    const target = { url: "https://oauth.example/callback", title: "OAuth" };
    expect(browserAddressCheckpoint(target, 1)).not.toHaveProperty("attachOnly");
    expect(browserAddressCheckpoint(target, 1, { attachOnly: false })).not.toHaveProperty(
      "attachOnly",
    );
    expect(
      browserAddressCheckpoint(target, 1, {
        attachOnly: true,
        remoteTabKey: "popup:oauth-1",
      }),
    ).toMatchObject({
      attachOnly: true,
      remoteTabKey: "popup:oauth-1",
    });
    expect(isPopupTabKey("popup:oauth-1")).toBe(true);
    expect(isPopupTabKey("collab:oauth-1")).toBe(false);

    const persisted: Array<Record<string, unknown>> = [];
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
    const abort = new AbortController();
    const controller = new BrowserController({
      tabId: "tab-popup-persist" as TabId,
      signal: abort.signal,
      initial: undefined,
      actions: {
        replace: (_tabId: string, state: Record<string, unknown>) => {
          persisted.push(state);
        },
        forget: vi.fn(),
      } as never,
      remoteTabKey: "popup:oauth-1",
      collabTab: false,
      attachOnly: true,
      openTab: vi.fn(),
      preferences: {
        searchEngine: () => "google",
        addressOpening: () => "sidebar",
        openExternal: vi.fn(),
      },
      createPage: (options) => {
        const frame = new RemoteFrame(
          options,
          "popup:oauth-1",
          presentation,
          direct,
          { sessionId: "thread-9", isLocalOrigin: () => true },
          { forceStream: true, collabTab: false, attachOnly: true },
        );
        return { frame, presentation };
      },
    });

    controller.mount("viewport-popup-persist");
    controller.start(undefined, true);
    expect(persisted.at(-1)).toMatchObject({
      attachOnly: true,
      remoteTabKey: "popup:oauth-1",
    });
    expect(persisted.at(-1)).not.toHaveProperty("collabTab");

    const socket = FakeSocket.instances[0]!;
    socket.emitOpen();
    socket.emitJson({
      type: "state",
      url: "https://oauth.example/step-2",
      title: "Step 2",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
    });
    expect(persisted.at(-1)).toMatchObject({
      attachOnly: true,
      remoteTabKey: "popup:oauth-1",
      entries: [{ url: "https://oauth.example/step-2", title: "Step 2" }],
    });
    expect(persisted.at(-1)).not.toHaveProperty("collabTab");

    // Re-mounting with only persisted state restores attachOnly without sending navigate.
    const restoredAbort = new AbortController();
    const restoredController = new BrowserController({
      tabId: "tab-popup-persist" as TabId,
      signal: restoredAbort.signal,
      initial: persisted.at(-1) as never,
      actions: { replace: vi.fn(), forget: vi.fn() } as never,
      remoteTabKey: "popup:oauth-1",
      openTab: vi.fn(),
      preferences: {
        searchEngine: () => "google",
        addressOpening: () => "sidebar",
        openExternal: vi.fn(),
      },
      createPage: (options) => {
        const frame = new RemoteFrame(options, "popup:oauth-1", presentation, direct, {
          sessionId: "thread-9",
          isLocalOrigin: () => true,
        });
        return { frame, presentation };
      },
    });
    restoredController.mount("viewport-popup-restored");
    restoredController.start(undefined, true);
    const restoredSocket = FakeSocket.instances[1]!;
    restoredSocket.emitOpen();
    expect(
      restoredSocket.sent
        .map((raw) => JSON.parse(raw) as { type: string })
        .filter((msg) => msg.type === "navigate"),
    ).toHaveLength(0);

    void controller.dispose();
    void restoredController.dispose();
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
    expect(matchesSessionId(remoteSessionB, "thread-42")).toBe(false);
    expect(store.getActiveTabsForSession("thread-42").map((tab) => tab.tabKey)).toEqual([
      "collab:thread-42:1",
    ]);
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

describe("resolveHudDockPlacement", () => {
  function drivingControl(targetRect?: {
    x: number;
    y: number;
    width: number;
    height: number;
    viewportWidth: number;
    viewportHeight: number;
  }): SidebarBrowserControlState {
    return {
      type: "control-state",
      mode: "agent_driving",
      revision: 1,
      collabTab: true,
      threadId: "thread-1",
      agentLabel: "Assistant",
      actionText: "Clicking button",
      actionKind: "click",
      actionSeq: 1,
      startedAt: 1000,
      ...(targetRect === undefined ? {} : { targetRect }),
    };
  }

  it("stays bottom-center when idle, without targetRect, or when target is above the bottom band", () => {
    expect(resolveHudDockPlacement(undefined)).toBe("bottom-center");
    expect(resolveHudDockPlacement(drivingControl())).toBe("bottom-center");
    expect(
      resolveHudDockPlacement(
        drivingControl({
          x: 260,
          y: 300,
          width: 100,
          height: 36,
          viewportWidth: 400,
          viewportHeight: 800,
        }),
      ),
    ).toBe("bottom-center");
  });

  it("sidesteps horizontally to bottom-left or bottom-right for bottom targets instead of jumping to the top header", () => {
    expect(
      resolveHudDockPlacement(
        drivingControl({
          x: 260,
          y: 720,
          width: 110,
          height: 36,
          viewportWidth: 400,
          viewportHeight: 800,
        }),
      ),
    ).toBe("bottom-left");

    expect(
      resolveHudDockPlacement(
        drivingControl({
          x: 24,
          y: 720,
          width: 110,
          height: 36,
          viewportWidth: 400,
          viewportHeight: 800,
        }),
      ),
    ).toBe("bottom-right");
  });

  it("falls back to compact top-right only when a wide bottom target spans more than 55% width", () => {
    expect(
      resolveHudDockPlacement(
        drivingControl({
          x: 60,
          y: 730,
          width: 280,
          height: 40,
          viewportWidth: 400,
          viewportHeight: 800,
        }),
      ),
    ).toBe("top-right");
  });
});

describe("resolveVirtualCursorPosition", () => {
  it("anchors large controls at (72%, 74%) and small controls at center", () => {
    const large = resolveVirtualCursorPosition(
      { x: 100, y: 200, width: 100, height: 40, viewportWidth: 1000, viewportHeight: 1000 },
      "Assistant",
    );
    expect(large.xPct).toBeCloseTo(17.2, 3);
    expect(large.yPct).toBeCloseTo(22.96, 3);
    expect(large.placement).toBe("br");

    const small = resolveVirtualCursorPosition(
      { x: 100, y: 200, width: 20, height: 20, viewportWidth: 1000, viewportHeight: 1000 },
      "Assistant",
    );
    expect(small.xPct).toBeCloseTo(11, 3);
    expect(small.yPct).toBeCloseTo(21, 3);
    expect(small.placement).toBe("br");
  });

  it("shifts bottom-right large buttons to (16%, 52%) and swings the pill left outside the button", () => {
    const bottomRight = resolveVirtualCursorPosition(
      { x: 260, y: 740, width: 120, height: 36, viewportWidth: 400, viewportHeight: 800 },
      "Assistant",
    );
    expect(bottomRight.placement).toBe("left");
    expect(bottomRight.xPct).toBeCloseTo(((260 + 120 * 0.16) / 400) * 100, 3);
    expect(bottomRight.yPct).toBeCloseTo(((740 + 36 * 0.52) / 800) * 100, 3);
  });

  it("selects bl for right-edge targets and tr for bottom-left targets", () => {
    const rightMid = resolveVirtualCursorPosition(
      { x: 300, y: 300, width: 80, height: 32, viewportWidth: 400, viewportHeight: 800 },
      "Assistant",
    );
    expect(rightMid.placement).toBe("bl");

    const bottomLeft = resolveVirtualCursorPosition(
      { x: 20, y: 740, width: 100, height: 36, viewportWidth: 400, viewportHeight: 800 },
      "Assistant",
    );
    expect(bottomLeft.placement).toBe("tr");
  });
});

describe("shouldHideControlDock", () => {
  it("hides the left dock only when the right sidebar is expanded and focused on the bound collab tab", () => {
    expect(
      shouldHideControlDock({
        isSidebarExpanded: true,
        activeTabId: "tab-collab-1",
        boundTabId: "tab-collab-1",
      }),
    ).toBe(true);

    expect(
      shouldHideControlDock({
        isSidebarExpanded: false,
        activeTabId: "tab-collab-1",
        boundTabId: "tab-collab-1",
      }),
    ).toBe(false);

    expect(
      shouldHideControlDock({
        isSidebarExpanded: true,
        activeTabId: "tab-other",
        boundTabId: "tab-collab-1",
      }),
    ).toBe(false);

    expect(
      shouldHideControlDock({
        isSidebarExpanded: true,
        activeTabId: undefined,
        boundTabId: "tab-collab-1",
      }),
    ).toBe(false);

    expect(
      shouldHideControlDock({
        isSidebarExpanded: true,
        activeTabId: "tab-collab-1",
        boundTabId: undefined,
      }),
    ).toBe(false);
  });
});

describe("collaborative tab deduplication and zombie cleanup", () => {
  function summary(
    tabKey: string,
    overrides: Partial<SidebarBrowserCollabTabSummary> = {},
  ): SidebarBrowserCollabTabSummary {
    return {
      tabKey,
      pageInstanceId: `page-${tabKey}`,
      collabTab: true,
      createdByAgent: true,
      controlMode: "agent_driving",
      title: "Live Tab",
      updatedAt: 200,
      ...overrides,
    };
  }

  it("reuses an unmounted persisted tab with matching tabKey instead of opening a duplicate", () => {
    const tabs: InspectedBrowserTab[] = [
      { tabId: "tab1" as TabId, tabKey: "session-1:tab1" },
      {
        tabId: "tab2" as TabId,
        tabKey: "collab:thread-42:1",
        collabTab: true,
        createdByAgent: true,
        hasLiveBinding: false,
      },
    ];

    const match = findExistingCollabTabForKey(tabs, "collab:thread-42:1");
    expect(match?.tabId).toBe("tab2");
    expect(findExistingCollabTabForKey(tabs, "collab:thread-42:missing")).toBeUndefined();
  });

  it("merges duplicate tabs sharing the same tabKey, keeping the active or newest tab", () => {
    const tabs: InspectedBrowserTab[] = [
      {
        tabId: "tab2" as TabId,
        tabKey: "collab:thread-42:graphs",
        collabTab: true,
        createdByAgent: true,
      },
      {
        tabId: "tab5" as TabId,
        tabKey: "collab:thread-42:graphs",
        collabTab: true,
        createdByAgent: true,
      },
      {
        tabId: "tab3" as TabId,
        tabKey: "collab:thread-42:graphs",
        collabTab: true,
        createdByAgent: true,
      },
    ];
    const serverTabs = [summary("collab:thread-42:graphs")];

    // Prefers active tab when one duplicate is currently active.
    expect(planCollabTabReconciliation(tabs, serverTabs, "tab2" as TabId).closeTabIds).toEqual([
      "tab5",
      "tab3",
    ]);

    // Without an active match, keeps the newest tab id (tab5).
    expect(planCollabTabReconciliation(tabs, serverTabs).closeTabIds).toEqual(["tab2", "tab3"]);
  });

  it("cleans up expired createdByAgent zombie tabs after server restart while preserving user tabs", () => {
    const legacyUuidKey = "collab:123e4567-e89b-12d3-a456-426614174000";
    const tabs: InspectedBrowserTab[] = [
      // Plain user browser tab (must never be closed).
      { tabId: "tab1" as TabId, tabKey: "session-1:tab1" },
      // Plain user tab with no tabKey persisted yet (must never be closed).
      { tabId: "tab2" as TabId },
      // User-initiated collab stream tab (createdByAgent === false, must never be closed).
      {
        tabId: "tab3" as TabId,
        tabKey: "collab:session-1:tab1-abc",
        collabTab: true,
        createdByAgent: false,
      },
      // Expired Agent-created tab (must be closed after server restart).
      {
        tabId: "tab4" as TabId,
        tabKey: "collab:old-dashboards",
        collabTab: true,
        createdByAgent: true,
      },
      // Legacy persisted server-minted Agent UUID tab (must also be cleaned up).
      {
        tabId: "tab5" as TabId,
        tabKey: legacyUuidKey,
        collabTab: true,
      },
      // Active Agent-created tab still present on server (must stay open).
      {
        tabId: "tab6" as TabId,
        tabKey: "collab:live-graphs",
        collabTab: true,
        createdByAgent: true,
      },
    ];

    const plan = planCollabTabReconciliation(tabs, [summary("collab:live-graphs")]);
    expect(plan.closeTabIds).toEqual(["tab4", "tab5"]);

    // Even when server restarts with zero active collab tabs, all user tabs stay intact.
    const afterEmptyRestart = planCollabTabReconciliation(tabs, []);
    expect(afterEmptyRestart.closeTabIds).toEqual(["tab4", "tab5", "tab6"]);
  });

  it("notifies onServerSync before onAutoOpen and supports session-scoped bindings", () => {
    const store = new SidebarBrowserCollabStore();
    const order: string[] = [];
    expect(store.hasServerSnapshot()).toBe(false);

    store.onServerSync((tabs) => {
      order.push(`sync:${String(tabs.length)}`);
    });
    store.onAutoOpen((tab) => {
      order.push(`open:${tab.tabKey}`);
    });

    store.bindTab("tab9", "session-1", "collab:stale");
    expect(store.findBindingForTabId("session-1", "tab9")?.tabKey).toBe("collab:stale");
    expect(store.findBindingForTabId("session-2", "tab9")).toBeUndefined();
    store.unbindTab("session-2", "tab9");
    expect(store.findBindingForTabId("session-1", "tab9")?.tabKey).toBe("collab:stale");
    store.unbindTab("session-1", "tab9");
    expect(store.findBindingForTabId("session-1", "tab9")).toBeUndefined();
    expect(store.findBindingForKey("collab:stale")).toBeUndefined();

    store.applyServerTabs([summary("collab:fresh")]);
    expect(store.hasServerSnapshot()).toBe(true);
    expect(order).toEqual(["sync:1", "open:collab:fresh"]);
  });

  it("isolates same-named tab1 bindings and suffix lookups across different sessions", () => {
    const store = new SidebarBrowserCollabStore();
    store.applyServerTabs([
      summary("collab:session-a:tab1", {
        boundThreadId: "session-a",
        controlMode: "agent_driving",
        title: "Session A Tab",
      }),
      summary("collab:session-b:tab1", {
        boundThreadId: "session-b",
        controlMode: "user_control",
        title: "Session B Tab",
      }),
    ]);

    store.bindTab("tab1", "session-a", "collab:session-a:tab1");
    store.bindTab("tab1", "session-b", "collab:session-b:tab1");

    expect(store.getSummaryForTab("session-a", "tab1")?.tabKey).toBe("collab:session-a:tab1");
    expect(store.getSummaryForTab("session-b", "tab1")?.tabKey).toBe("collab:session-b:tab1");
    expect(store.getSummaryForTab("session-c", "tab1")).toBeUndefined();
    expect(store.getSummaryForTab("session-c", "tab1", "collab:session-a:tab1")).toBeUndefined();

    // Unbinding session-b's tab1 must not affect session-a's binding or summary.
    store.unbindTab("session-b", "tab1");
    expect(store.findBindingForTabId("session-a", "tab1")?.tabKey).toBe("collab:session-a:tab1");
    expect(store.findBindingForTabId("session-b", "tab1")).toBeUndefined();
    expect(store.getSummaryForTab("session-a", "tab1")?.title).toBe("Session A Tab");
    expect(store.getSummaryForTab("session-c", "tab1")).toBeUndefined();

    // Even before bindTab runs, suffix fallback must stay scoped to the matching session.
    store.unbindTab("session-a", "tab1");
    expect(store.getSummaryForTab("session-a", "tab1")?.tabKey).toBe("collab:session-a:tab1");
    expect(store.getSummaryForTab("session-b", "tab1")?.tabKey).toBe("collab:session-b:tab1");
    expect(store.getSummaryForTab("session-c", "tab1")).toBeUndefined();
  });

  it("reads persisted browser tab state records safely when storage is populated", () => {
    const originalStorage = globalThis.localStorage;
    const data = new Map<string, string>([
      [
        "dsh.sidebar-browser.v1.session-42",
        JSON.stringify({
          byTab: {
            tab2: {
              entries: [],
              index: -1,
              request: undefined,
              navigation: { status: "empty" },
              failure: undefined,
              collabTab: true,
              remoteTabKey: "collab:thread-42:1",
              createdByAgent: true,
            },
          },
        }),
      ],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      value: { getItem: (key: string) => data.get(key) ?? null },
      configurable: true,
      writable: true,
    });
    try {
      const restored = readPersistedBrowserTabStates("session-42");
      expect(restored?.tab2?.remoteTabKey).toBe("collab:thread-42:1");
      expect(restored?.tab2?.createdByAgent).toBe(true);
      expect(readPersistedBrowserTabStates("missing-session")).toBeUndefined();
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: originalStorage,
        configurable: true,
        writable: true,
      });
    }
  });

  it("handles awaiting_user handoff state, optimistic takeover inheritance, priority ordering, and dismiss", async () => {
    const sentControls: Array<{ tabKey: string; action: string }> = [];
    const store = new SidebarBrowserCollabStore({
      sendControl: async (tabKey, action) => {
        sentControls.push({ tabKey, action });
        return true;
      },
    });
    const autoOpened: string[] = [];
    store.onAutoOpen((tab) => autoOpened.push(tab.tabKey));

    store.applyServerTabs([
      summary("collab:drive-1", {
        boundThreadId: "session-1",
        controlMode: "agent_driving",
        updatedAt: 300,
      }),
      summary("collab:handoff-1", {
        boundThreadId: "session-1",
        controlMode: "awaiting_user",
        handoffReason: "Sign in to GitHub",
        updatedAt: 200,
      }),
      summary("collab:user-1", {
        boundThreadId: "session-1",
        controlMode: "user_control",
        updatedAt: 400,
      }),
    ]);

    expect(autoOpened).toEqual(["collab:drive-1", "collab:handoff-1"]);
    // Priority: awaiting_user > agent_driving > user_control
    expect(store.getActiveTabsForSession("session-1").map((t) => t.tabKey)).toEqual([
      "collab:handoff-1",
      "collab:drive-1",
      "collab:user-1",
    ]);

    // Dismissing an awaiting_user tab transitions it locally to idle and sends RPC action="dismiss".
    await store.dismiss("collab:handoff-1");
    expect(sentControls).toEqual([{ tabKey: "collab:handoff-1", action: "dismiss" }]);
    expect(store.getSnapshot().byKey.get("collab:handoff-1")?.controlMode).toBe("idle");
    expect(store.getActiveTabsForSession("session-1").map((t) => t.tabKey)).toEqual([
      "collab:drive-1",
      "collab:user-1",
    ]);

    // Dismissing a user_control tab sends action="dismiss" (never "handback").
    await store.dismiss("collab:user-1");
    expect(sentControls.at(-1)).toEqual({ tabKey: "collab:user-1", action: "dismiss" });
    expect(store.getSnapshot().byKey.get("collab:user-1")?.controlMode).toBe("idle");
  });

  it("defers auto-open until target session mounts and reattaches unshown idle Agent tabs", () => {
    const store = new SidebarBrowserCollabStore();
    let mountedSession = "other-room-or-thread";
    const opened: string[] = [];

    store.onAutoOpen((tab) => {
      if (tab.boundThreadId !== undefined && tab.boundThreadId !== mountedSession) {
        return false;
      }
      opened.push(tab.tabKey);
      return true;
    });

    // Agent opens a tab while the user is viewing another thread/group room.
    const drivingTab = summary("collab:agent-delayed", {
      boundThreadId: "thread-target",
      controlMode: "agent_driving",
      createdByAgent: true,
      updatedAt: 100,
    });
    store.applyServerTabs([drivingTab]);
    expect(opened).toEqual([]);
    expect(store.hasAutoOpened(drivingTab)).toBe(false);

    // Agent finishes its command and the tab settles to idle before the user switches threads.
    const idleTab = { ...drivingTab, controlMode: "idle" as const, updatedAt: 200 };
    store.applyServerTabs([idleTab]);

    // Switching into thread-target discovers the unshown surviving Agent tab.
    mountedSession = "thread-target";
    expect(store.getPendingAgentTabsForSession("thread-other", new Set())).toEqual([]);
    const pending = store.getPendingAgentTabsForSession(mountedSession, new Set());
    expect(pending.map((tab) => tab.tabKey)).toEqual(["collab:agent-delayed"]);

    // Once marked shown, subsequent reconciles do not reopen it after manual close.
    store.markAutoOpened(pending[0]!);
    expect(store.getPendingAgentTabsForSession(mountedSession, new Set())).toEqual([]);

    // User-created tabs are not auto-attached.
    store.applyServerTabs([
      idleTab,
      summary("collab:user-tab", {
        boundThreadId: "thread-target",
        controlMode: "idle",
        createdByAgent: false,
        updatedAt: 250,
      }),
    ]);
    expect(store.getPendingAgentTabsForSession("thread-target", new Set())).toEqual([]);

    // If the tab later enters awaiting_user, it gets a distinct signature and re-triggers auto-open.
    const handoffTab = {
      ...idleTab,
      controlMode: "awaiting_user" as const,
      handoffReason: "Complete verification",
      updatedAt: 300,
    };
    store.applyServerTabs([handoffTab]);
    expect(opened).toEqual(["collab:agent-delayed"]);
    expect(store.hasAutoOpened(handoffTab)).toBe(true);
  });

  it("does not fall back to tabKey prefix or local binding when boundThreadId mismatches", () => {
    const store = new SidebarBrowserCollabStore();
    const unbind = store.bindTab("tab1", "thread-a", "collab:thread-a:tab1");
    try {
      const tab = summary("collab:thread-a:tab1", {
        boundThreadId: "thread-b",
        controlMode: "idle",
        createdByAgent: true,
        updatedAt: 100,
      });
      store.applyServerTabs([tab]);

      expect(store.getPendingAgentTabsForSession("thread-a", new Set())).toEqual([]);
      expect(
        store.getPendingAgentTabsForSession("thread-b", new Set()).map((t) => t.tabKey),
      ).toEqual(["collab:thread-a:tab1"]);
    } finally {
      unbind();
    }
  });

  it("records the page-level signature when marking an awaiting_user tab as opened", () => {
    const store = new SidebarBrowserCollabStore();
    const handoffTab = summary("collab:handoff-first", {
      boundThreadId: "thread-1",
      controlMode: "awaiting_user",
      handoffReason: "Approve step",
      createdByAgent: true,
      updatedAt: 100,
    });
    store.applyServerTabs([handoffTab]);
    store.markAutoOpened(handoffTab);

    // Settling back to idle clears ::awaiting_user:: signatures, but must not reopen the page.
    const idleTab = {
      ...handoffTab,
      controlMode: "idle" as const,
      handoffReason: undefined,
      updatedAt: 200,
    };
    store.applyServerTabs([idleTab]);

    expect(store.hasAutoOpened(idleTab)).toBe(true);
    expect(store.getPendingAgentTabsForSession("thread-1", new Set())).toEqual([]);
  });

  it("marks already-open Agent tabs as seen so closing them manually does not reopen them", () => {
    const store = new SidebarBrowserCollabStore();
    const idleTab = summary("collab:already-open", {
      boundThreadId: "thread-1",
      controlMode: "idle",
      createdByAgent: true,
      updatedAt: 150,
    });
    store.applyServerTabs([idleTab]);

    expect(
      store.getPendingAgentTabsForSession("thread-1", new Set(["collab:already-open"])),
    ).toEqual([]);
    expect(store.hasAutoOpened(idleTab)).toBe(true);
    expect(store.getPendingAgentTabsForSession("thread-1", new Set())).toEqual([]);
  });

  it("clears local agent_driving override on first server removal before onServerSync unbinds the tab", () => {
    const store = new SidebarBrowserCollabStore();
    const closedKey = "collab:session-1:agent-closed";
    const keptKey = "collab:session-1:still-active";
    const unconfirmedKey = "collab:session-1:local-unconfirmed";

    const closedTab = summary(closedKey, {
      boundThreadId: "session-1",
      controlMode: "agent_driving",
      createdByAgent: true,
      updatedAt: 100,
    });
    const keptTab = summary(keptKey, {
      boundThreadId: "session-1",
      controlMode: "awaiting_user",
      handoffReason: "Confirm checkout",
      createdByAgent: true,
      updatedAt: 120,
    });

    store.applyServerTabs([closedTab, keptTab]);
    store.bindTab("tab-closed", "session-1", closedKey);
    store.bindTab("tab-kept", "session-1", keptKey);
    store.bindTab("tab-unconfirmed", "session-1", unconfirmedKey);

    store.reportLocalControlState(closedKey, "session-1", {
      type: "control-state",
      mode: "agent_driving",
      revision: 1,
      collabTab: true,
      threadId: "session-1",
      agentLabel: "Assistant",
      actionText: "Inspecting local preview",
      actionKind: "click",
      actionSeq: 1,
      startedAt: 1000,
    });
    store.reportLocalControlState(unconfirmedKey, "session-1", {
      type: "control-state",
      mode: "agent_driving",
      revision: 2,
      collabTab: true,
      threadId: "session-1",
      agentLabel: "Assistant",
      actionText: "Opening local page",
      actionKind: "click",
      actionSeq: 2,
      startedAt: 1001,
    });

    store.onServerSync((tabs) => {
      if (!tabs.some((tab) => tab.tabKey === closedKey)) {
        store.unbindTab("session-1", "tab-closed");
      }
    });

    store.applyServerTabs([keptTab]);

    expect(store.getActiveTabsForSession("session-1").map((tab) => tab.tabKey)).toEqual([
      keptKey,
      unconfirmedKey,
    ]);
  });
});
