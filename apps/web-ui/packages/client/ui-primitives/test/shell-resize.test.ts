// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createShellResizeDeferrer,
  isShellResizing,
  observeShellResize,
  observeVerticalScrollRect,
} from "../src/shell-resize.ts";

describe("shell-resize", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("detects active AppFrame drag via data-dragging and flushes deferred work once on settle", async () => {
    const app = document.createElement("div");
    app.setAttribute("data-cx-region", "app");
    const child = document.createElement("div");
    app.appendChild(child);
    document.body.appendChild(app);

    const changes: boolean[] = [];
    const stopObserve = observeShellResize(child, (resizing) => changes.push(resizing));

    let settledCount = 0;
    const deferrer = createShellResizeDeferrer(child, () => {
      settledCount += 1;
    });

    expect(isShellResizing(child)).toBe(false);
    expect(deferrer.defer()).toBe(false);

    app.setAttribute("data-dragging", "");
    await Promise.resolve();
    expect(isShellResizing(child)).toBe(true);
    expect(changes).toEqual([true]);

    expect(deferrer.defer()).toBe(true);
    expect(deferrer.defer()).toBe(true);
    expect(settledCount).toBe(0);

    app.removeAttribute("data-dragging");
    await Promise.resolve();
    expect(isShellResizing(child)).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(settledCount).toBe(1);

    // Subsequent drag with no deferred work does not trigger a spurious settle.
    app.setAttribute("data-dragging", "");
    await Promise.resolve();
    app.removeAttribute("data-dragging");
    await Promise.resolve();
    expect(settledCount).toBe(1);

    deferrer.dispose();
    stopObserve();
  });

  it.each(["data-dragging", "data-width-dragging", "data-animating"] as const)(
    "detects active shell motion via %s (with and without element) and flushes once on settle",
    async (attr) => {
      const app = document.createElement("div");
      app.setAttribute("data-cx-region", "app");
      const child = document.createElement("div");
      app.appendChild(child);
      document.body.appendChild(app);

      const changes: boolean[] = [];
      const stopObserve = observeShellResize(child, (resizing) => changes.push(resizing));

      let settledCount = 0;
      const deferrer = createShellResizeDeferrer(child, () => {
        settledCount += 1;
      });

      expect(isShellResizing(child)).toBe(false);
      expect(isShellResizing()).toBe(false);

      app.setAttribute(attr, "");
      await Promise.resolve();
      expect(isShellResizing(child)).toBe(true);
      expect(isShellResizing()).toBe(true);
      expect(changes).toEqual([true]);

      expect(deferrer.defer()).toBe(true);
      expect(settledCount).toBe(0);

      app.removeAttribute(attr);
      await Promise.resolve();
      expect(isShellResizing(child)).toBe(false);
      expect(isShellResizing()).toBe(false);
      expect(changes).toEqual([true, false]);
      expect(settledCount).toBe(1);

      deferrer.dispose();
      stopObserve();
    },
  );

  it("keeps shell resizing active across overlapping attributes and flushes only when all clear", async () => {
    const app = document.createElement("div");
    app.setAttribute("data-cx-region", "app");
    const child = document.createElement("div");
    app.appendChild(child);
    document.body.appendChild(app);

    const changes: boolean[] = [];
    const stopObserve = observeShellResize(child, (resizing) => changes.push(resizing));

    let settledCount = 0;
    const deferrer = createShellResizeDeferrer(child, () => {
      settledCount += 1;
    });

    // Pane divider drag starts, then sidebar animation overlaps before drag ends.
    app.setAttribute("data-dragging", "");
    await Promise.resolve();
    expect(isShellResizing(child)).toBe(true);
    expect(changes).toEqual([true]);
    expect(deferrer.defer()).toBe(true);

    app.setAttribute("data-animating", "");
    await Promise.resolve();
    expect(changes).toEqual([true]);

    // Drag ends while animation is still active: must stay resizing and not flush yet.
    app.removeAttribute("data-dragging");
    await Promise.resolve();
    expect(isShellResizing(child)).toBe(true);
    expect(isShellResizing()).toBe(true);
    expect(changes).toEqual([true]);
    expect(settledCount).toBe(0);

    // Width-handle drag overlaps with animation before animation ends.
    app.setAttribute("data-width-dragging", "");
    await Promise.resolve();
    app.removeAttribute("data-animating");
    await Promise.resolve();
    expect(isShellResizing(child)).toBe(true);
    expect(changes).toEqual([true]);
    expect(settledCount).toBe(0);

    // Final attribute clears: emits false once and flushes deferred work once.
    app.removeAttribute("data-width-dragging");
    await Promise.resolve();
    expect(isShellResizing(child)).toBe(false);
    expect(isShellResizing()).toBe(false);
    expect(changes).toEqual([true, false]);
    expect(settledCount).toBe(1);

    deferrer.dispose();
    stopObserve();
  });

  it("defers width-only ResizeObserver updates while dragging and flushes cached rect on settle", async () => {
    let observerCallback: ResizeObserverCallback | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    const app = document.createElement("div");
    app.setAttribute("data-cx-region", "app");
    const scroller = document.createElement("div");
    app.appendChild(scroller);
    document.body.appendChild(app);

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      width: 600,
      height: 800,
      top: 0,
      left: 0,
      bottom: 800,
      right: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const prevRO = window.ResizeObserver;
    window.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    const seen: Array<{ width: number; height: number }> = [];
    const cleanup = observeVerticalScrollRect(
      { scrollElement: scroller, targetWindow: window },
      (rect) => seen.push(rect),
    );
    try {
      expect(seen).toEqual([{ width: 600, height: 800 }]);
      expect(observerCallback).not.toBeNull();

      app.setAttribute("data-dragging", "");
      await Promise.resolve();

      // Width-only resize during drag is deferred.
      observerCallback!(
        [
          {
            target: scroller,
            contentBoxSize: [{ inlineSize: 520, blockSize: 800 }],
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
      expect(seen).toEqual([{ width: 600, height: 800 }]);

      // Height change during drag still emits immediately.
      observerCallback!(
        [
          {
            target: scroller,
            contentBoxSize: [{ inlineSize: 510, blockSize: 760 }],
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
      expect(seen).toEqual([
        { width: 600, height: 800 },
        { width: 510, height: 760 },
      ]);

      // Another width-only resize is deferred and flushed once on release using the cached box size.
      observerCallback!(
        [
          {
            target: scroller,
            contentBoxSize: [{ inlineSize: 480, blockSize: 760 }],
          } as unknown as ResizeObserverEntry,
        ],
        {} as ResizeObserver,
      );
      expect(seen).toHaveLength(2);

      app.removeAttribute("data-dragging");
      await Promise.resolve();
      expect(seen).toEqual([
        { width: 600, height: 800 },
        { width: 510, height: 760 },
        { width: 480, height: 760 },
      ]);
    } finally {
      cleanup?.();
      window.ResizeObserver = prevRO;
    }
  });
});
