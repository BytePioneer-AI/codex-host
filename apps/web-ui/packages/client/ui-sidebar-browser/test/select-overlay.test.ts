// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseSidebarBrowserClientMessage,
  parseSidebarBrowserSelectPopup,
  type SidebarBrowserSelectPopup,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserStreamMetrics } from "../src/client/browser/BrowserFrame.ts";
import { DirectSession } from "../src/client/remote/DirectSession.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import { RemotePresentation } from "../src/client/remote/RemotePresentation.ts";
import { computeSelectOverlayPlacement } from "../src/client/view/BrowserSelectOverlay.tsx";

describe("sidebar-browser select protocol contracts", () => {
  it("parses valid select-option and select-dismiss client messages and rejects invalid ones", () => {
    expect(parseSidebarBrowserClientMessage({ type: "select-option", id: 3, index: 2 })).toEqual({
      type: "select-option",
      id: 3,
      index: 2,
    });
    expect(parseSidebarBrowserClientMessage({ type: "select-dismiss", id: 3 })).toEqual({
      type: "select-dismiss",
      id: 3,
    });
    expect(
      parseSidebarBrowserClientMessage({ type: "select-option", id: 0, index: 0 }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserClientMessage({ type: "select-option", id: 1, index: -1 }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserClientMessage({ type: "select-option", id: 1, index: 1.5 }),
    ).toBeUndefined();
    expect(parseSidebarBrowserClientMessage({ type: "select-dismiss", id: -1 })).toBeUndefined();
  });

  it("parses valid select-popup server messages and rejects malformed payloads", () => {
    const popup: SidebarBrowserSelectPopup = {
      id: 1,
      rect: { x: 10, y: 20, width: 160, height: 32 },
      selectedIndex: 1,
      options: [
        { index: 0, label: "English", disabled: false },
        { index: 1, label: "中文", disabled: false, group: "Asia" },
        { index: 2, label: "Unavailable", disabled: true, group: "Asia" },
      ],
    };
    expect(parseSidebarBrowserSelectPopup({ type: "select-popup", popup })).toEqual({
      type: "select-popup",
      popup,
    });
    expect(parseSidebarBrowserSelectPopup({ type: "select-popup", popup: null })).toEqual({
      type: "select-popup",
      popup: null,
    });
    expect(
      parseSidebarBrowserSelectPopup({
        type: "select-popup",
        popup: { ...popup, options: [] },
      }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserSelectPopup({
        type: "select-popup",
        popup: { ...popup, selectedIndex: -2 },
      }),
    ).toBeUndefined();
  });
});

describe("computeSelectOverlayPlacement", () => {
  it("anchors directly below the select rect in 1:1 desktop viewports", () => {
    const placement = computeSelectOverlayPlacement({
      rect: { x: 40, y: 100, width: 180, height: 32 },
      streamMetrics: {
        scale: 1,
        displayWidth: 600,
        displayHeight: 800,
        sourceWidth: 600,
        sourceHeight: 800,
        offsetX: 0,
        offsetY: 0,
      },
      containerWidth: 600,
      containerHeight: 800,
    });
    expect(placement.side).toBe("bottom");
    expect(placement.left).toBe(40);
    expect(placement.top).toBe(136);
    expect(placement.bottom).toBeUndefined();
    expect(placement.minWidth).toBe(180);
    expect(placement.maxHeight).toBe(300);
  });

  it("maps scaled and offset collaborative canvas coordinates accurately", () => {
    const streamMetrics: BrowserStreamMetrics = {
      scale: 0.5,
      displayWidth: 640,
      displayHeight: 400,
      sourceWidth: 1280,
      sourceHeight: 800,
      offsetX: 20,
      offsetY: 200,
    };
    const placement = computeSelectOverlayPlacement({
      rect: { x: 200, y: 120, width: 320, height: 40 },
      streamMetrics,
      containerWidth: 680,
      containerHeight: 800,
    });
    expect(placement.side).toBe("bottom");
    // offsetX(20) + 200 * 0.5 = 120
    expect(placement.left).toBe(120);
    // offsetY(200) + (120 + 40) * 0.5 + gap(4) = 284
    expect(placement.top).toBe(284);
    expect(placement.minWidth).toBe(160);
  });

  it("flips above the anchor when near the bottom edge", () => {
    const placement = computeSelectOverlayPlacement({
      rect: { x: 30, y: 540, width: 160, height: 32 },
      containerWidth: 500,
      containerHeight: 600,
    });
    expect(placement.side).toBe("top");
    expect(placement.top).toBeUndefined();
    // 600 - 540 + 4 = 64
    expect(placement.bottom).toBe(64);
    expect(placement.maxHeight).toBe(300);
  });

  it("clamps width and horizontal position within a 390px mobile container without overflow", () => {
    const placement = computeSelectOverlayPlacement({
      rect: { x: 320, y: 80, width: 120, height: 36 },
      containerWidth: 390,
      containerHeight: 640,
      measuredWidth: 260,
    });
    expect(placement.maxWidth).toBeLessThanOrEqual(390 - 16);
    expect(placement.left).toBeGreaterThanOrEqual(8);
    expect(placement.left + 260).toBeLessThanOrEqual(390 - 8);
  });
});

class FakeWebSocket extends EventTarget {
  static readonly OPEN = 1;
  readonly OPEN = 1;
  readyState = 1;
  binaryType = "arraybuffer";
  readonly sent: string[] = [];

  constructor(readonly url: string | URL) {
    super();
    queueMicrotask(() => {
      this.dispatchEvent(new Event("open"));
    });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
  }

  emitMessage(payload: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
  }
}

describe("RemoteFrame select-popup lifecycle", () => {
  const originalWebSocket = globalThis.WebSocket;
  const sockets: FakeWebSocket[] = [];

  afterEach(() => {
    sockets.length = 0;
    Object.defineProperty(globalThis, "WebSocket", {
      value: originalWebSocket,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
  });

  function createFrame() {
    class TrackedWebSocket extends FakeWebSocket {
      constructor(url: string | URL) {
        super(url);
        sockets.push(this);
      }
    }
    Object.defineProperty(globalThis, "WebSocket", {
      value: TrackedWebSocket,
      configurable: true,
      writable: true,
    });
    const presentation = new RemotePresentation(() => {}, "Web page");
    const direct = new DirectSession();
    const frame = new RemoteFrame(
      {
        tabId: "t1" as never,
        initial: undefined,
        persist: () => {},
        openRequested: () => {},
      },
      "session:t1",
      presentation,
      direct,
      undefined,
      { forceStream: true },
    );
    return { frame, socket: sockets.at(-1)!, direct };
  }

  const samplePopup: SidebarBrowserSelectPopup = {
    id: 7,
    rect: { x: 24, y: 48, width: 140, height: 30 },
    selectedIndex: 0,
    options: [
      { index: 0, label: "One", disabled: false },
      { index: 1, label: "Two", disabled: false },
    ],
  };

  it("opens, commits, dismisses, and clears select popups on lifecycle events", async () => {
    const { frame, socket, direct } = createFrame();
    await Promise.resolve();

    socket.emitMessage({ type: "select-popup", popup: samplePopup });
    expect(frame.getSnapshot().selectPopup).toEqual(samplePopup);

    frame.selectOption(7, 1);
    expect(frame.getSnapshot().selectPopup).toBeUndefined();
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "select-option",
      id: 7,
      index: 1,
    });

    socket.emitMessage({ type: "select-popup", popup: { ...samplePopup, id: 8 } });
    expect(frame.getSnapshot().selectPopup?.id).toBe(8);
    frame.dismissSelectPopup();
    expect(frame.getSnapshot().selectPopup).toBeUndefined();
    expect(socket.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      type: "select-dismiss",
      id: 8,
    });

    // Server null clears the popup.
    socket.emitMessage({ type: "select-popup", popup: { ...samplePopup, id: 9 } });
    socket.emitMessage({ type: "select-popup", popup: null });
    expect(frame.getSnapshot().selectPopup).toBeUndefined();

    // Navigation and agent takeover clear any open popup.
    socket.emitMessage({ type: "select-popup", popup: { ...samplePopup, id: 10 } });
    frame.goBack();
    expect(frame.getSnapshot().selectPopup).toBeUndefined();

    socket.emitMessage({ type: "select-popup", popup: { ...samplePopup, id: 11 } });
    socket.emitMessage({
      type: "control-state",
      mode: "agent_driving",
      revision: 1,
      collabTab: true,
      threadId: "th-1",
      agentLabel: "Agent",
      actionText: "Clicking",
      actionKind: "click",
      actionSeq: 1,
      startedAt: Date.now(),
    });
    expect(frame.getSnapshot().selectPopup).toBeUndefined();

    // Disconnect clears any open popup.
    socket.emitMessage({ type: "select-popup", popup: { ...samplePopup, id: 12 } });
    socket.close();
    expect(frame.getSnapshot().selectPopup).toBeUndefined();

    await frame.dispose();
    direct.dispose();
  });
});
