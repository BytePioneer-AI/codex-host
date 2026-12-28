// @vitest-environment jsdom
import { act, createElement, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseSidebarBrowserClientMessage,
  parseSidebarBrowserSelectPopup,
  SIDEBAR_BROWSER_MAX_SELECT_INDEX,
  SIDEBAR_BROWSER_MAX_SELECT_OPTIONS,
  type SidebarBrowserSelectPopup,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserStreamMetrics } from "../src/client/browser/BrowserFrame.ts";
import { DirectSession } from "../src/client/remote/DirectSession.ts";
import { RemoteFrame } from "../src/client/remote/RemoteFrame.ts";
import { RemotePresentation } from "../src/client/remote/RemotePresentation.ts";
import {
  BrowserSelectOverlay,
  computeSelectOverlayPlacement,
} from "../src/client/view/BrowserSelectOverlay.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

  it("separates visible option count limit from native option index limit", () => {
    const highIndex = SIDEBAR_BROWSER_MAX_SELECT_OPTIONS + 500;
    const popup: SidebarBrowserSelectPopup = {
      id: 2,
      rect: { x: 10, y: 20, width: 160, height: 32 },
      selectedIndex: highIndex,
      options: [{ index: highIndex, label: "After hidden options", disabled: false }],
    };
    expect(parseSidebarBrowserSelectPopup({ type: "select-popup", popup })).toEqual({
      type: "select-popup",
      popup,
    });
    expect(
      parseSidebarBrowserClientMessage({
        type: "select-option",
        id: 2,
        index: SIDEBAR_BROWSER_MAX_SELECT_INDEX,
      }),
    ).toEqual({
      type: "select-option",
      id: 2,
      index: SIDEBAR_BROWSER_MAX_SELECT_INDEX,
    });
    expect(
      parseSidebarBrowserClientMessage({
        type: "select-option",
        id: 2,
        index: SIDEBAR_BROWSER_MAX_SELECT_INDEX + 1,
      }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserSelectPopup({
        type: "select-popup",
        popup: {
          ...popup,
          selectedIndex: SIDEBAR_BROWSER_MAX_SELECT_INDEX + 1,
        },
      }),
    ).toBeUndefined();
    expect(
      parseSidebarBrowserSelectPopup({
        type: "select-popup",
        popup: {
          ...popup,
          selectedIndex: 0,
          options: Array.from({ length: SIDEBAR_BROWSER_MAX_SELECT_OPTIONS + 1 }, (_, index) => ({
            index,
            label: `Option ${String(index)}`,
            disabled: false,
          })),
        },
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

    // Incoming select-popup while agent_driving is discarded without overwriting control overlay.
    socket.emitMessage({
      type: "control-state",
      mode: "agent_driving",
      revision: 2,
      collabTab: true,
      threadId: "th-1",
      agentLabel: "Agent",
      actionText: "Typing",
      actionKind: "type",
      actionSeq: 2,
      startedAt: Date.now(),
    });
    socket.emitMessage({ type: "select-popup", popup: { ...samplePopup, id: 12 } });
    expect(frame.getSnapshot().selectPopup).toBeUndefined();

    // Disconnect clears any open popup.
    socket.emitMessage({
      type: "control-state",
      mode: "idle",
      revision: 3,
      collabTab: true,
    });
    socket.emitMessage({ type: "select-popup", popup: { ...samplePopup, id: 13 } });
    expect(frame.getSnapshot().selectPopup?.id).toBe(13);
    socket.close();
    expect(frame.getSnapshot().selectPopup).toBeUndefined();

    await frame.dispose();
    direct.dispose();
  });
});

describe("BrowserSelectOverlay focus restoration", () => {
  const popup: SidebarBrowserSelectPopup = {
    id: 42,
    rect: { x: 16, y: 24, width: 160, height: 32 },
    selectedIndex: 0,
    options: [
      { index: 0, label: "One", disabled: false },
      { index: 1, label: "Two", disabled: false },
    ],
  };

  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    if (root !== undefined) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    host?.remove();
    host = undefined;
    vi.restoreAllMocks();
  });

  function mountHarness(options?: {
    readonly captureEscape?: boolean;
    readonly initialFocus?: "viewport" | "external";
  }) {
    host = document.createElement("div");
    document.body.appendChild(host);
    const externalInput = document.createElement("input");
    externalInput.setAttribute("data-external", "true");
    document.body.appendChild(externalInput);
    const cleanupExternal = () => {
      externalInput.remove();
    };

    let setOpenExternal: ((open: boolean) => void) | undefined;
    const onSelect = vi.fn();
    const onDismiss = vi.fn();

    function Harness() {
      const containerRef = useRef<HTMLDivElement>(null);
      const viewportRef = useRef<HTMLDivElement>(null);
      const [open, setOpen] = useState(false);
      setOpenExternal = setOpen;

      return createElement(
        "div",
        {
          onKeyDownCapture: options?.captureEscape
            ? (event: KeyboardEvent) => {
                if (event.key === "Escape" && open) {
                  event.preventDefault();
                  event.stopPropagation();
                  onDismiss(popup.id);
                  setOpen(false);
                }
              }
            : undefined,
        },
        createElement(
          "div",
          { ref: containerRef, "data-container": "true" },
          createElement("div", { ref: viewportRef, tabIndex: -1, "data-viewport": "true" }),
          open
            ? createElement(BrowserSelectOverlay, {
                popup,
                containerRef,
                onSelect: (popupId: number, optionIndex: number) => {
                  onSelect(popupId, optionIndex);
                  setOpen(false);
                },
                onDismiss: (popupId: number) => {
                  onDismiss(popupId);
                  setOpen(false);
                },
                t: ((key: string) => key) as never,
              })
            : null,
        ),
      );
    }

    root = createRoot(host);
    act(() => {
      root?.render(createElement(Harness));
    });
    const viewport = host.querySelector<HTMLDivElement>('[data-viewport="true"]')!;
    if (options?.initialFocus === "external") {
      externalInput.focus();
    } else {
      viewport.focus();
    }
    act(() => {
      setOpenExternal?.(true);
    });
    return {
      viewport,
      externalInput,
      onSelect,
      onDismiss,
      setOpen: (open: boolean) => {
        act(() => {
          setOpenExternal?.(open);
        });
      },
      cleanupExternal,
    };
  }

  it("restores container focus on option selection, Escape (bubble & capture), and backdrop click", () => {
    // Option click
    const h1 = mountHarness();
    const menu1 = host!.querySelector<HTMLDivElement>('[data-sidebar-browser-select-menu="true"]')!;
    expect(document.activeElement).toBe(menu1);
    const secondOption = menu1.querySelectorAll<HTMLButtonElement>('[role="option"]')[1]!;
    act(() => {
      secondOption.click();
    });
    expect(h1.onSelect).toHaveBeenCalledWith(42, 1);
    expect(document.activeElement).toBe(h1.viewport);
    h1.cleanupExternal();
    act(() => {
      root?.unmount();
    });
    root = undefined;
    host?.remove();

    // Escape handled by BrowserSelectOverlay
    const h2 = mountHarness();
    const menu2 = host!.querySelector<HTMLDivElement>('[data-sidebar-browser-select-menu="true"]')!;
    act(() => {
      menu2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(h2.onDismiss).toHaveBeenCalledWith(42);
    expect(document.activeElement).toBe(h2.viewport);
    h2.cleanupExternal();
    act(() => {
      root?.unmount();
    });
    root = undefined;
    host?.remove();

    // Escape intercepted in capture phase (matching BrowserBody)
    const h3 = mountHarness({ captureEscape: true });
    const menu3 = host!.querySelector<HTMLDivElement>('[data-sidebar-browser-select-menu="true"]')!;
    act(() => {
      menu3.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(h3.onDismiss).toHaveBeenCalledWith(42);
    expect(document.activeElement).toBe(h3.viewport);
    h3.cleanupExternal();
    act(() => {
      root?.unmount();
    });
    root = undefined;
    host?.remove();

    // Backdrop click
    const h4 = mountHarness();
    const backdrop = host!.querySelector<HTMLDivElement>(
      '[data-sidebar-browser-select-backdrop="true"]',
    )!;
    act(() => {
      backdrop.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
    });
    expect(h4.onDismiss).toHaveBeenCalledWith(42);
    expect(document.activeElement).toBe(h4.viewport);
    h4.cleanupExternal();
  });

  it("does not steal focus on Tab, outside pointerdown, external focus shift, or tab unmount", () => {
    // Tab dismissal
    const h1 = mountHarness();
    const menu1 = host!.querySelector<HTMLDivElement>('[data-sidebar-browser-select-menu="true"]')!;
    act(() => {
      menu1.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    });
    expect(h1.onDismiss).toHaveBeenCalledWith(42);
    expect(document.activeElement).not.toBe(h1.viewport);
    h1.cleanupExternal();
    act(() => {
      root?.unmount();
    });
    root = undefined;
    host?.remove();

    // Outside pointerdown onto external control
    const h2 = mountHarness();
    act(() => {
      h2.externalInput.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      h2.externalInput.focus();
    });
    expect(h2.onDismiss).toHaveBeenCalledWith(42);
    expect(document.activeElement).toBe(h2.externalInput);
    h2.cleanupExternal();
    act(() => {
      root?.unmount();
    });
    root = undefined;
    host?.remove();

    // External programmatic focus before server closes popup
    const h3 = mountHarness();
    h3.externalInput.focus();
    h3.setOpen(false);
    expect(document.activeElement).toBe(h3.externalInput);
    h3.cleanupExternal();
    act(() => {
      root?.unmount();
    });
    root = undefined;
    host?.remove();

    // Entire tab unmounts while menu is open -> must not call focus() on detached viewport
    const h4 = mountHarness();
    const focusSpy = vi.spyOn(h4.viewport, "focus");
    act(() => {
      root?.unmount();
    });
    root = undefined;
    expect(focusSpy).not.toHaveBeenCalled();
    h4.cleanupExternal();
  });
});
