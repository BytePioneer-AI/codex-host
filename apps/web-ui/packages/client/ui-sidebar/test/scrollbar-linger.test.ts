// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarNavigationEntry, SidebarPanelMetadata } from "../src/client/contract/slots.ts";
import { SidebarRoot } from "../src/client/SidebarRoot.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;
const originalResizeObserver = globalThis.ResizeObserver;

function makeRect(box: { left: number; top: number; right: number; bottom: number }): DOMRect {
  return {
    ...box,
    x: box.left,
    y: box.top,
    width: box.right - box.left,
    height: box.bottom - box.top,
    toJSON: () => box,
  } as DOMRect;
}

function makePointerEvent(
  type: string,
  init: { clientX?: number; clientY?: number; bubbles?: boolean } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: init.bubbles ?? true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  return event;
}

function makeSidebarProps(overrides?: {
  width?: number;
  renderSlot?: Parameters<typeof SidebarRoot>[0]["renderSlot"];
}) {
  const emptyPanels: readonly SidebarPanelMetadata[] = [];
  const emptyActions: readonly SidebarNavigationEntry[] = [];
  const hidden = new Set<string>();
  const useWorkspaces: Parameters<typeof SidebarRoot>[0]["useWorkspaces"] = (select) =>
    select({
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: "idle",
      phase: "ready",
      error: null,
    });
  return {
    collapsed: false,
    width: overrides?.width ?? 260,
    startSession: vi.fn(),
    toggleSidebar: vi.fn(),
    selectPanel: vi.fn(),
    toggleHiddenEntry: vi.fn(),
    usePanels: <T>(sel: (rows: readonly SidebarPanelMetadata[]) => T) => sel(emptyPanels),
    usePrimaryActions: <T>(sel: (rows: readonly SidebarNavigationEntry[]) => T) =>
      sel(emptyActions),
    useWorkspaces,
    useEntryOrder: <T>(sel: (order: readonly string[]) => T) => sel([]),
    useHiddenEntries: <T>(sel: (entries: ReadonlySet<string>) => T) => sel(hidden),
    useShortcuts: <T>(sel: (rows: readonly never[]) => T) => sel([]),
    goBack: vi.fn(),
    goForward: vi.fn(),
    useNavigationHistory: <T>(sel: (state: { canGoBack: boolean; canGoForward: boolean }) => T) =>
      sel({ canGoBack: false, canGoForward: false }),
    usePanelInfo: <T>(sel: (info: PanelInfo) => T) => sel({ activePanelId: null }),
    t: ((key: string) => key) as unknown as TranslateNS<"sidebar">,
    renderSlot: overrides?.renderSlot ?? (() => null),
  };
}

afterEach(() => {
  if (activeRoot !== null) {
    const root = activeRoot;
    activeRoot = null;
    act(() => {
      root.unmount();
    });
  }
  activeHost?.remove();
  activeHost = null;
  if (originalResizeObserver === undefined) {
    Reflect.deleteProperty(globalThis, "ResizeObserver");
  } else {
    globalThis.ResizeObserver = originalResizeObserver;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SidebarRoot scrollbar linger", () => {
  it("arms linger when pointer moves onto a fixed descendant outside the column box without per-move layout reads", () => {
    vi.useFakeTimers();

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    activeHost = host;
    activeRoot = root;

    act(() => {
      root.render(
        createElement(
          SidebarRoot,
          makeSidebarProps({
            renderSlot: ((name: string) => {
              if (name === "sidebar.settings") {
                return createElement("div", {
                  "data-testid": "fixed-settings-panel",
                  style: { position: "fixed", inset: 0 },
                });
              }
              return null;
            }) as unknown as Parameters<typeof SidebarRoot>[0]["renderSlot"],
          }),
        ),
      );
    });

    const column = host.querySelector<HTMLDivElement>('[data-cx-region="sidebar"]');
    const settingsPanel = host.querySelector<HTMLDivElement>(
      '[data-testid="fixed-settings-panel"]',
    );
    expect(column).not.toBeNull();
    expect(settingsPanel).not.toBeNull();
    expect(column!.contains(settingsPanel!)).toBe(true);

    const quietClass = column!.className;
    const rectSpy = vi
      .spyOn(column!, "getBoundingClientRect")
      .mockReturnValue(makeRect({ left: 0, top: 0, right: 260, bottom: 800 }));

    // Enter the sidebar column: scrollbars reveal (quietBars class removed).
    act(() => {
      column!.dispatchEvent(makePointerEvent("pointerover", { clientX: 120, clientY: 100 }));
    });
    const revealedClass = column!.className;
    expect(revealedClass).not.toBe(quietClass);

    // Sweep pointer across many rows inside the column box.
    act(() => {
      for (let i = 0; i < 20; i += 1) {
        document.dispatchEvent(
          makePointerEvent("pointermove", { clientX: 120, clientY: 60 + i * 24 }),
        );
      }
    });
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Move onto the fixed-position settings descendant outside the column box:
    // DOM containment is still true, so box hit-testing must arm linger.
    act(() => {
      settingsPanel!.dispatchEvent(
        makePointerEvent("pointermove", { clientX: 600, clientY: 200, bubbles: true }),
      );
    });
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Still visible just before SCROLLBAR_LINGER_MS (2000ms), quiet once elapsed.
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(column!.className).toBe(revealedClass);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(column!.className).toBe(quietClass);
  });

  it("invalidates the cached column rect on ResizeObserver and window resize", () => {
    vi.useFakeTimers();

    const resizeCallbacks: ResizeObserverCallback[] = [];
    class MockResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        resizeCallbacks.push(cb);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      trigger(): void {
        this.cb([], this as unknown as ResizeObserver);
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    activeHost = host;
    activeRoot = root;

    act(() => {
      root.render(createElement(SidebarRoot, makeSidebarProps({ width: 260 })));
    });

    const column = host.querySelector<HTMLDivElement>('[data-cx-region="sidebar"]')!;
    const quietClass = column.className;

    let currentRight = 260;
    const rectSpy = vi
      .spyOn(column, "getBoundingClientRect")
      .mockImplementation(() => makeRect({ left: 0, top: 0, right: currentRight, bottom: 800 }));

    act(() => {
      column.dispatchEvent(makePointerEvent("pointerover", { clientX: 120, clientY: 100 }));
    });
    const revealedClass = column.className;
    expect(revealedClass).not.toBe(quietClass);

    // First pointermove caches rect (width 260); subsequent moves reuse cache.
    act(() => {
      document.dispatchEvent(makePointerEvent("pointermove", { clientX: 120, clientY: 120 }));
      document.dispatchEvent(makePointerEvent("pointermove", { clientX: 200, clientY: 180 }));
    });
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Column widens to 340 and ResizeObserver notifies -> cache refreshes on next move.
    currentRight = 340;
    act(() => {
      for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
      document.dispatchEvent(makePointerEvent("pointermove", { clientX: 300, clientY: 180 }));
    });
    expect(rectSpy).toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(column.className).toBe(revealedClass);

    // Window resize narrows column back to 260 -> pointer at x=300 is now outside.
    currentRight = 260;
    act(() => {
      window.dispatchEvent(new Event("resize"));
      document.dispatchEvent(makePointerEvent("pointermove", { clientX: 300, clientY: 180 }));
    });
    expect(rectSpy).toHaveBeenCalledTimes(3);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(column.className).toBe(quietClass);
  });
});
