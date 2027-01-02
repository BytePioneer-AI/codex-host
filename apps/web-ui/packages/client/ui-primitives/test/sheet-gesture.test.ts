// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifySheetMove,
  computeReleaseVelocity,
  computeSheetScrimOpacity,
  computeSheetSpring,
  inspectSheetTouchStart,
  invertSheetDragOffset,
  mapSheetDragOffset,
  resetSheetSpringSupportCache,
  SHEET_DISMISS_SPRING,
  SHEET_ENTER_SPRING,
  SHEET_FALLBACK_EASING,
  SHEET_SNAP_BACK_SPRING,
  shouldDismissSheet,
  shouldPreemptTouchScroll,
} from "../src/sheet-gesture.ts";

describe("sheet-gesture", () => {
  afterEach(() => {
    resetSheetSpringSupportCache();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  describe("mapSheetDragOffset and invertSheetDragOffset", () => {
    it("tracks 1:1 downward when dismissible and rubber-bands upward pulls", () => {
      expect(mapSheetDragOffset(0, 400, true)).toBe(0);
      expect(mapSheetDragOffset(120, 400, true)).toBe(120);

      const upSmall = mapSheetDragOffset(-20, 400, true);
      const upLarge = mapSheetDragOffset(-200, 400, true);
      expect(upSmall).toBeLessThan(0);
      expect(Math.abs(upSmall)).toBeLessThan(20);
      expect(Math.abs(upLarge)).toBeGreaterThan(Math.abs(upSmall));
      expect(Math.abs(upLarge)).toBeLessThan(100);
    });

    it("rubber-bands both downward and upward pulls when non-dismissible", () => {
      const down = mapSheetDragOffset(120, 400, false);
      expect(down).toBeGreaterThan(0);
      expect(down).toBeLessThan(60);

      const up = mapSheetDragOffset(-120, 400, false);
      expect(up).toBeCloseTo(-down, 6);
    });

    it("inverts rubber-banded offsets without visual jump", () => {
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
  });

  describe("shouldDismissSheet", () => {
    it("uses momentum projection to dismiss fast flicks and abort on upward flicks", () => {
      // Short downward flick (30px at 0.5 px/ms -> projected ~280px >= threshold 220px).
      expect(
        shouldDismissSheet({
          offsetY: 30,
          velocityPxPerMs: 0.5,
          sheetHeight: 600,
          dismissible: true,
        }),
      ).toBe(true);

      // Slow drag past threshold dismisses; under threshold snaps back.
      expect(
        shouldDismissSheet({
          offsetY: 190,
          velocityPxPerMs: 0,
          sheetHeight: 400,
          dismissible: true,
        }),
      ).toBe(true);
      expect(
        shouldDismissSheet({
          offsetY: 120,
          velocityPxPerMs: 0,
          sheetHeight: 400,
          dismissible: true,
        }),
      ).toBe(false);

      // Dragged past threshold but flicked back upward -> aborts dismiss.
      expect(
        shouldDismissSheet({
          offsetY: 240,
          velocityPxPerMs: -0.35,
          sheetHeight: 600,
          dismissible: true,
        }),
      ).toBe(false);

      // Never dismisses when non-dismissible or pulled above resting position.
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
    });
  });

  describe("computeReleaseVelocity and computeSheetScrimOpacity", () => {
    it("computes recent px/ms velocity and zeros out when the finger paused", () => {
      const samples = [
        { offsetY: 0, time: 100 },
        { offsetY: 40, time: 140 },
        { offsetY: 100, time: 180 },
      ];
      expect(computeReleaseVelocity(samples, 185)).toBeCloseTo(1.25, 4);
      expect(computeReleaseVelocity(samples, 300)).toBe(0);
      expect(computeReleaseVelocity([{ offsetY: 10, time: 100 }], 110)).toBe(0);
    });

    it("maps scrim opacity monotonically from 1 at rest to 0 off-screen", () => {
      expect(computeSheetScrimOpacity(-25, 400)).toBe(1);
      expect(computeSheetScrimOpacity(0, 400)).toBe(1);
      expect(computeSheetScrimOpacity(200, 400)).toBe(0.5);
      expect(computeSheetScrimOpacity(500, 400)).toBe(0);
    });
  });

  describe("classifySheetMove and shouldPreemptTouchScroll", () => {
    it("claims vertical pulls on direct surfaces and yields horizontal swipes", () => {
      expect(
        classifySheetMove({ dx: 2, dy: 12, isDirect: true, hasHorizontalScroller: false }),
      ).toBe("claim");
      expect(
        classifySheetMove({ dx: 2, dy: -12, isDirect: true, hasHorizontalScroller: false }),
      ).toBe("claim");
      expect(
        classifySheetMove({ dx: 14, dy: 4, isDirect: true, hasHorizontalScroller: false }),
      ).toBe("cancel");
      expect(
        classifySheetMove({ dx: 3, dy: 4, isDirect: true, hasHorizontalScroller: false }),
      ).toBe("wait");
    });

    it("only takes over scrollable content on downward pulls and cancels upward scroll", () => {
      expect(
        classifySheetMove({ dx: 0, dy: -4, isDirect: false, hasHorizontalScroller: false }),
      ).toBe("cancel");
      expect(
        classifySheetMove({ dx: 2, dy: 12, isDirect: false, hasHorizontalScroller: false }),
      ).toBe("claim");
      expect(
        shouldPreemptTouchScroll({ dx: 0, dy: 4, isDirect: false, hasHorizontalScroller: false }),
      ).toBe(true);
      expect(
        shouldPreemptTouchScroll({ dx: 0, dy: -4, isDirect: false, hasHorizontalScroller: false }),
      ).toBe(false);
    });

    it("protects horizontal scrollers (code blocks, strips) from early vertical capture", () => {
      expect(
        classifySheetMove({ dx: 5, dy: 5, isDirect: false, hasHorizontalScroller: true }),
      ).toBe("cancel");
      expect(
        classifySheetMove({ dx: 2, dy: 12, isDirect: false, hasHorizontalScroller: true }),
      ).toBe("claim");
    });
  });

  describe("computeSheetSpring", () => {
    it("emits velocity-aware linear() spring curves when supported and falls back cleanly", () => {
      const originalCss = globalThis.CSS;
      Object.defineProperty(globalThis, "CSS", {
        configurable: true,
        value: { supports: () => true },
      });
      try {
        resetSheetSpringSupportCache();
        const enter = computeSheetSpring(400, 0, 0, SHEET_ENTER_SPRING);
        expect(enter.duration).toBeGreaterThanOrEqual(160);
        expect(enter.duration).toBeLessThanOrEqual(420);
        expect(enter.easing.startsWith("linear(0,")).toBe(true);
        expect(enter.easing.endsWith(", 1)")).toBe(true);
        expect(enter.monotonicEasing.startsWith("linear(0,")).toBe(true);

        const fastDismiss = computeSheetSpring(100, 420, 1.2, SHEET_DISMISS_SPRING);
        const slowDismiss = computeSheetSpring(100, 420, 0, SHEET_DISMISS_SPRING);
        expect(fastDismiss.duration).toBeLessThanOrEqual(slowDismiss.duration);

        const snapBack = computeSheetSpring(120, 0, 0.4, SHEET_SNAP_BACK_SPRING);
        expect(snapBack.easing.startsWith("linear(0,")).toBe(true);

        Object.defineProperty(globalThis, "CSS", {
          configurable: true,
          value: { supports: () => false },
        });
        resetSheetSpringSupportCache();
        const fallback = computeSheetSpring(400, 0, 0, SHEET_ENTER_SPRING);
        expect(fallback.easing).toBe(SHEET_FALLBACK_EASING);
        expect(fallback.duration).toBeGreaterThanOrEqual(140);
      } finally {
        Object.defineProperty(globalThis, "CSS", { configurable: true, value: originalCss });
        resetSheetSpringSupportCache();
      }
    });
  });

  describe("inspectSheetTouchStart", () => {
    function makeScroller(
      props: {
        overflowY?: string;
        overflowX?: string;
        scrollHeight?: number;
        clientHeight?: number;
        scrollTop?: number;
        scrollWidth?: number;
        clientWidth?: number;
        touchAction?: string;
      } = {},
    ): HTMLDivElement {
      const el = document.createElement("div");
      if (props.overflowY) el.style.overflowY = props.overflowY;
      if (props.overflowX) el.style.overflowX = props.overflowX;
      if (props.touchAction) el.style.touchAction = props.touchAction;
      Object.defineProperties(el, {
        scrollHeight: { configurable: true, value: props.scrollHeight ?? 100 },
        clientHeight: { configurable: true, value: props.clientHeight ?? 100 },
        scrollWidth: { configurable: true, value: props.scrollWidth ?? 100 },
        clientWidth: { configurable: true, value: props.clientWidth ?? 100 },
      });
      el.scrollTop = props.scrollTop ?? 0;
      return el;
    }

    it("allows direct drag on handle and non-scrollable header, rejects protected controls", () => {
      const sheet = document.createElement("div");
      const handle = document.createElement("div");
      handle.setAttribute("data-sheet-drag-handle", "");
      const bar = document.createElement("div");
      handle.appendChild(bar);
      const header = document.createElement("div");
      const input = document.createElement("input");
      const slider = document.createElement("div");
      slider.setAttribute("role", "slider");
      const canvas = document.createElement("canvas");
      const touchOwned = makeScroller({ touchAction: "none" });
      const touchOwnedChild = document.createElement("span");
      touchOwned.appendChild(touchOwnedChild);
      sheet.append(handle, header, input, slider, canvas, touchOwned);
      document.body.appendChild(sheet);

      expect(inspectSheetTouchStart(sheet, bar)).toEqual({
        allowed: true,
        isDirect: true,
        hasHorizontalScroller: false,
      });
      expect(inspectSheetTouchStart(sheet, header)).toEqual({
        allowed: true,
        isDirect: true,
        hasHorizontalScroller: false,
      });
      expect(inspectSheetTouchStart(sheet, input).allowed).toBe(false);
      expect(inspectSheetTouchStart(sheet, slider).allowed).toBe(false);
      expect(inspectSheetTouchStart(sheet, canvas).allowed).toBe(false);
      expect(inspectSheetTouchStart(sheet, touchOwnedChild).allowed).toBe(false);
    });

    it("allows scroll-yield takeover only when scrollable ancestors are at top and flags horizontal scrollers", () => {
      const sheet = document.createElement("div");
      const scroller = makeScroller({
        overflowY: "auto",
        scrollHeight: 600,
        clientHeight: 200,
        scrollTop: 0,
      });
      const codeBlock = makeScroller({
        overflowX: "auto",
        scrollWidth: 800,
        clientWidth: 300,
      });
      const codeLine = document.createElement("span");
      codeBlock.appendChild(codeLine);
      scroller.appendChild(codeBlock);
      sheet.appendChild(scroller);
      document.body.appendChild(sheet);

      expect(inspectSheetTouchStart(sheet, codeLine)).toEqual({
        allowed: true,
        isDirect: false,
        hasHorizontalScroller: true,
      });

      scroller.scrollTop = 24;
      expect(inspectSheetTouchStart(sheet, codeLine).allowed).toBe(false);
    });
  });
});
