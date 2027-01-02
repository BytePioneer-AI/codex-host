// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import {
  classifyScrolledContentTakeover,
  classifySheetMove,
  computeReleaseVelocity,
  inspectSheetTouchStart,
  invertSheetDragOffset,
  mapSheetDragOffset,
  shouldDismissSheet,
  shouldPreemptTouchScroll,
} from "../src/sheet-gesture.ts";

describe("sheet-gesture", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("maps 1:1 downward when dismissible, applies boundary damping, and inverts cleanly", () => {
    expect(mapSheetDragOffset(120, 400, true)).toBe(120);

    const upSmall = mapSheetDragOffset(-20, 400, true);
    const upLarge = mapSheetDragOffset(-200, 400, true);
    expect(upSmall).toBeLessThan(0);
    expect(Math.abs(upSmall)).toBeLessThan(20);
    expect(Math.abs(upLarge)).toBeGreaterThan(Math.abs(upSmall));

    const blockedDown = mapSheetDragOffset(120, 400, false);
    expect(blockedDown).toBeGreaterThan(0);
    expect(blockedDown).toBeLessThan(60);

    for (const [rawY, dismissible] of [
      [-60, true],
      [85, false],
      [140, true],
      [-15, false],
    ] as const) {
      const mapped = mapSheetDragOffset(rawY, 400, dismissible);
      expect(invertSheetDragOffset(mapped, 400, dismissible)).toBeCloseTo(rawY, 4);
    }
  });

  it("decides dismiss vs snap-back via momentum projection and ignores paused release velocity", () => {
    // Fast downward flick dismisses even from a small offset.
    expect(
      shouldDismissSheet({
        offsetY: 30,
        velocityPxPerMs: 0.5,
        sheetHeight: 600,
        dismissible: true,
      }),
    ).toBe(true);
    // Slow drag relies on distance threshold.
    expect(
      shouldDismissSheet({ offsetY: 190, velocityPxPerMs: 0, sheetHeight: 400, dismissible: true }),
    ).toBe(true);
    expect(
      shouldDismissSheet({ offsetY: 120, velocityPxPerMs: 0, sheetHeight: 400, dismissible: true }),
    ).toBe(false);
    // Upward flick aborts dismiss even past distance threshold.
    expect(
      shouldDismissSheet({
        offsetY: 240,
        velocityPxPerMs: -0.35,
        sheetHeight: 600,
        dismissible: true,
      }),
    ).toBe(false);
    // Non-dismissible or pulled above rest never dismisses.
    expect(
      shouldDismissSheet({
        offsetY: 260,
        velocityPxPerMs: 1.5,
        sheetHeight: 400,
        dismissible: false,
      }),
    ).toBe(false);
    expect(
      shouldDismissSheet({
        offsetY: -10,
        velocityPxPerMs: 1.2,
        sheetHeight: 400,
        dismissible: true,
      }),
    ).toBe(false);

    const samples = [
      { offsetY: 0, time: 100 },
      { offsetY: 40, time: 140 },
      { offsetY: 100, time: 180 },
    ];
    expect(computeReleaseVelocity(samples, 185)).toBeCloseTo(1.25, 4);
    expect(computeReleaseVelocity(samples, 300)).toBe(0);
  });

  it("classifies vertical claim vs native scroll and horizontal gestures", () => {
    expect(classifySheetMove({ dx: 2, dy: 12, isDirect: true, hasHorizontalScroller: false })).toBe(
      "claim",
    );
    expect(
      classifySheetMove({ dx: 2, dy: -12, isDirect: true, hasHorizontalScroller: false }),
    ).toBe("claim");
    expect(classifySheetMove({ dx: 14, dy: 4, isDirect: true, hasHorizontalScroller: false })).toBe(
      "cancel",
    );
    // Scrollable content at top yields upward scroll, claims downward pull, and protects horizontal scrollers.
    expect(
      classifySheetMove({ dx: 0, dy: -4, isDirect: false, hasHorizontalScroller: false }),
    ).toBe("cancel");
    expect(
      classifySheetMove({ dx: 2, dy: 12, isDirect: false, hasHorizontalScroller: false }),
    ).toBe("claim");
    expect(classifySheetMove({ dx: 5, dy: 5, isDirect: false, hasHorizontalScroller: true })).toBe(
      "cancel",
    );
    expect(
      shouldPreemptTouchScroll({ dx: 0, dy: 4, isDirect: false, hasHorizontalScroller: false }),
    ).toBe(true);
    expect(
      shouldPreemptTouchScroll({ dx: 0, dy: -4, isDirect: false, hasHorizontalScroller: false }),
    ).toBe(false);
  });

  it("hands a scrolled pull to the sheet only after content is back at the top", () => {
    const base = { hasHorizontalScroller: false };
    // Still scrolled: downward travel keeps tracking, upward or horizontal releases.
    expect(
      classifyScrolledContentTakeover({
        ...base,
        dx: 2,
        dy: 40,
        frameDx: 1,
        frameDy: 12,
        scrollTops: [48],
      }),
    ).toBe("track");
    expect(
      classifyScrolledContentTakeover({
        ...base,
        dx: 0,
        dy: -6,
        frameDx: 0,
        frameDy: -6,
        scrollTops: [48],
      }),
    ).toBe("release");
    expect(
      classifyScrolledContentTakeover({
        ...base,
        dx: 20,
        dy: 4,
        frameDx: 8,
        frameDy: 1,
        scrollTops: [48],
        hasHorizontalScroller: false,
      }),
    ).toBe("release");
    // One nested scroller still away from the top blocks the handoff.
    expect(
      classifyScrolledContentTakeover({
        ...base,
        dx: 0,
        dy: 30,
        frameDx: 0,
        frameDy: 10,
        scrollTops: [0, 12],
      }),
    ).toBe("track");
    // At the top, continued downward movement hands off; upward returns to native scroll.
    expect(
      classifyScrolledContentTakeover({
        ...base,
        dx: 0,
        dy: 80,
        frameDx: 0,
        frameDy: 6,
        scrollTops: [0, 1],
      }),
    ).toBe("handoff");
    expect(
      classifyScrolledContentTakeover({
        ...base,
        dx: 0,
        dy: 80,
        frameDx: 0,
        frameDy: 1,
        scrollTops: [0],
      }),
    ).toBe("track");
    expect(
      classifyScrolledContentTakeover({
        ...base,
        dx: 0,
        dy: 40,
        frameDx: 0,
        frameDy: -4,
        scrollTops: [0],
      }),
    ).toBe("release");
    expect(
      classifyScrolledContentTakeover({
        dx: 4,
        dy: 20,
        frameDx: 12,
        frameDy: 4,
        scrollTops: [0],
        hasHorizontalScroller: true,
      }),
    ).toBe("release");
  });

  it("inspects touch targets for handle, protected controls, and scroll containers", () => {
    const makeBox = (opts: {
      overflowY?: string;
      overflowX?: string;
      scrollHeight?: number;
      clientHeight?: number;
      scrollTop?: number;
      scrollWidth?: number;
      clientWidth?: number;
      touchAction?: string;
    }) => {
      const el = document.createElement("div");
      if (opts.overflowY) el.style.overflowY = opts.overflowY;
      if (opts.overflowX) el.style.overflowX = opts.overflowX;
      if (opts.touchAction) el.style.touchAction = opts.touchAction;
      Object.defineProperties(el, {
        scrollHeight: { configurable: true, value: opts.scrollHeight ?? 100 },
        clientHeight: { configurable: true, value: opts.clientHeight ?? 100 },
        scrollWidth: { configurable: true, value: opts.scrollWidth ?? 100 },
        clientWidth: { configurable: true, value: opts.clientWidth ?? 100 },
      });
      el.scrollTop = opts.scrollTop ?? 0;
      return el;
    };

    const sheet = document.createElement("div");
    const handle = document.createElement("div");
    handle.setAttribute("data-sheet-drag-handle", "");
    const bar = document.createElement("div");
    handle.appendChild(bar);
    const input = document.createElement("input");
    const slider = document.createElement("div");
    slider.setAttribute("role", "slider");
    const canvas = document.createElement("canvas");
    const touchOwned = makeBox({ touchAction: "none" });
    const scroller = makeBox({ overflowY: "auto", scrollHeight: 600, clientHeight: 200 });
    const codeBlock = makeBox({ overflowX: "auto", scrollWidth: 800, clientWidth: 300 });
    const codeSpan = document.createElement("span");
    codeBlock.appendChild(codeSpan);
    scroller.appendChild(codeBlock);
    sheet.append(handle, input, slider, canvas, touchOwned, scroller);
    document.body.appendChild(sheet);

    expect(inspectSheetTouchStart(sheet, bar)).toEqual({
      allowed: true,
      isDirect: true,
      hasHorizontalScroller: false,
      scrolledContainers: [],
    });
    expect(inspectSheetTouchStart(sheet, input).allowed).toBe(false);
    expect(inspectSheetTouchStart(sheet, slider).allowed).toBe(false);
    expect(inspectSheetTouchStart(sheet, canvas).allowed).toBe(false);
    expect(inspectSheetTouchStart(sheet, touchOwned).allowed).toBe(false);
    expect(inspectSheetTouchStart(sheet, codeSpan)).toEqual({
      allowed: true,
      isDirect: false,
      hasHorizontalScroller: true,
      scrolledContainers: [],
    });

    scroller.scrollTop = 24;
    expect(inspectSheetTouchStart(sheet, codeSpan)).toEqual({
      allowed: true,
      isDirect: false,
      hasHorizontalScroller: true,
      scrolledContainers: [scroller],
    });
  });
});
