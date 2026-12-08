import { describe, expect, it } from "vitest";
import {
  classifyResizeScrollEvent,
  computeAnchorScrollAdjustment,
  createResizeAnchorLock,
  evaluateTailResize,
  RESIZE_ANCHOR_LOCK_MS,
  resolveActiveResizeAnchor,
  type ResizeAnchorLock,
} from "../src/client/groups/resize-scroll-anchor.ts";

describe("group resize scroll anchor helpers", () => {
  it("preserves non-tail anchor across multi-frame narrowing without drifting on passive scroll events", () => {
    const roomId = "room-1";
    const savedAnchor = { anchorSeq: 42, anchorOffsetTop: 120 };
    let lock: ResizeAnchorLock | null = null;
    let scrollTop = 800;
    let prevScrollTop = 800;
    let prevWidth = 1000;

    // Frame 1..3 of 300ms sidebar opening: viewport narrows, content above seq=42 grows.
    const frames = [
      { width: 920, scrollHeight: 3200, shiftedAnchorTop: 158, t: 1000 },
      { width: 820, scrollHeight: 3450, shiftedAnchorTop: 194, t: 1120 },
      { width: 720, scrollHeight: 3700, shiftedAnchorTop: 175, t: 1260 },
    ] as const;

    for (const frame of frames) {
      const anchor = resolveActiveResizeAnchor({
        roomId,
        now: frame.t,
        lock,
        snapshot: {
          roomId,
          followingTail: false,
          anchorSeq: savedAnchor.anchorSeq,
          anchorOffsetTop: savedAnchor.anchorOffsetTop,
        },
      });
      expect(anchor).toEqual(savedAnchor);

      const adjustment = computeAnchorScrollAdjustment({
        currentScrollTop: scrollTop,
        scrollHeight: frame.scrollHeight,
        clientHeight: 600,
        currentAnchorTop: frame.shiftedAnchorTop,
        savedAnchorOffsetTop: anchor!.anchorOffsetTop,
      });
      expect(adjustment.shouldWrite).toBe(true);
      expect(adjustment.status).toBe("applied");

      prevScrollTop = scrollTop;
      scrollTop = adjustment.nextScrollTop;
      lock = createResizeAnchorLock({
        roomId,
        anchorSeq: anchor!.anchorSeq,
        anchorOffsetTop: anchor!.anchorOffsetTop,
        expectedScrollTop: scrollTop,
        now: frame.t,
      });

      // Programmatic scrollTop write triggers async handleScroll on next tick.
      const classification = classifyResizeScrollEvent({
        roomId,
        now: frame.t + 4,
        lock,
        currentScrollTop: scrollTop,
        prevScrollTop,
        maxScrollTop: adjustment.maxScrollTop,
        currentClientWidth: frame.width,
        prevClientWidth: prevWidth,
        currentAnchorOffsetTop: savedAnchor.anchorOffsetTop,
        savedAnchor,
      });
      expect(classification.kind).toBe("passive-resize");
      lock = classification.nextLock;
      prevWidth = frame.width;
    }

    // Total cumulative compensation matches the wrapped height growth above seq=42.
    expect(scrollTop).toBe(800 + (158 - 120) + (194 - 120) + (175 - 120));
    expect(lock?.anchorSeq).toBe(42);
    expect(lock?.anchorOffsetTop).toBe(120);
  });

  it("keeps non-tail reader anchored and never flips followingTail=true when closing sidebar shrinks scrollHeight near bottom", () => {
    const roomId = "room-1";
    const savedAnchor = { anchorSeq: 42, anchorOffsetTop: 120 };

    // Before closing sidebar: scrollHeight=2400, clientHeight=600, maxTop=1800, scrollTop=1600 (away from bottom).
    // Closing sidebar widens column so scrollHeight drops to 2100 (new maxTop=1500 < old scrollTop 1600).
    // Browser passively clamps scrollTop to 1500 (distanceToBottom=0 < 48px) and fires scroll BEFORE ResizeObserver.
    const clampClassification = classifyResizeScrollEvent({
      roomId,
      now: 2000,
      lock: null,
      currentScrollTop: 1500,
      prevScrollTop: 1600,
      maxScrollTop: 1500,
      currentClientWidth: 1000,
      prevClientWidth: 720,
      currentAnchorOffsetTop: 185,
      savedAnchor,
    });
    expect(clampClassification.kind).toBe("passive-resize");
    expect(clampClassification.nextLock.anchorSeq).toBe(42);
    expect(clampClassification.nextLock.anchorOffsetTop).toBe(120);

    // ResizeObserver runs in the same frame and restores seq=42 back to offset 120 (clamped to new maxTop if needed).
    const resolved = resolveActiveResizeAnchor({
      roomId,
      now: 2002,
      lock: clampClassification.nextLock,
      snapshot: {
        roomId,
        followingTail: false,
        anchorSeq: 42,
        anchorOffsetTop: 120,
      },
    });
    expect(resolved).toEqual(savedAnchor);

    // Suppose seq=42 unwrapped higher to contentTop=1590 (targetScrollTop=1470, within 48px of maxTop=1500).
    const nearBottomAdjust = computeAnchorScrollAdjustment({
      currentScrollTop: 1500,
      scrollHeight: 2100,
      clientHeight: 600,
      currentAnchorTop: 90, // contentTop = 1500 + 90 = 1590
      savedAnchorOffsetTop: 120,
    });
    expect(nearBottomAdjust.shouldWrite).toBe(true);
    expect(nearBottomAdjust.nextScrollTop).toBe(1470);
    expect(nearBottomAdjust.status).toBe("applied");

    // And if targetScrollTop exceeds maxTop (e.g. contentTop=1680 -> target=1560 > 1500),
    // it clamps cleanly to 1500 and still preserves the original anchor in the lock.
    const clampedAdjust = computeAnchorScrollAdjustment({
      currentScrollTop: 1500,
      scrollHeight: 2100,
      clientHeight: 600,
      currentAnchorTop: 180,
      savedAnchorOffsetTop: 120,
    });
    expect(clampedAdjust.nextScrollTop).toBe(1500);
    expect(clampedAdjust.shouldWrite).toBe(false);
    expect(clampedAdjust.status).toBe("clamped");
  });

  it("clamps tail-following scrollports immediately when widening shrinks scrollHeight", () => {
    // 1. Widening shrinks scrollHeight while el.scrollTop has not been clamped yet.
    expect(
      evaluateTailResize({
        scrollTop: 3400,
        scrollHeight: 3200,
        clientHeight: 600, // maxScrollTop = 2600
        tailScrollTop: 3400,
      }),
    ).toEqual({ shouldScrollToTail: true, maxScrollTop: 2600 });

    // 2. Browser already clamped el.scrollTop to 2600, but tailScrollTop high-water mark is stale at 3400.
    expect(
      evaluateTailResize({
        scrollTop: 2600,
        scrollHeight: 3200,
        clientHeight: 600,
        tailScrollTop: 3400,
      }),
    ).toEqual({ shouldScrollToTail: true, maxScrollTop: 2600 });

    // 3. Narrowing grows scrollHeight above current scrollTop.
    expect(
      evaluateTailResize({
        scrollTop: 2600,
        scrollHeight: 3800,
        clientHeight: 600, // maxScrollTop = 3200
        tailScrollTop: 2600,
      }),
    ).toEqual({ shouldScrollToTail: true, maxScrollTop: 3200 });

    // 4. Already synchronized within 1px tolerance: no redundant scrollToTail.
    expect(
      evaluateTailResize({
        scrollTop: 2600,
        scrollHeight: 3200,
        clientHeight: 600,
        tailScrollTop: 2600,
      }),
    ).toEqual({ shouldScrollToTail: false, maxScrollTop: 2600 });
  });

  it("releases resize anchor lock immediately when the user actively scrolls during transition", () => {
    const roomId = "room-1";
    const lock = createResizeAnchorLock({
      roomId,
      anchorSeq: 42,
      anchorOffsetTop: 120,
      expectedScrollTop: 850,
      now: 1000,
    });

    // User drags scrollbar thumb upward from 850 to 520 mid-transition, shifting seq=42 down to +450.
    const userScroll = classifyResizeScrollEvent({
      roomId,
      now: 1120,
      lock,
      currentScrollTop: 520,
      prevScrollTop: 850,
      maxScrollTop: 2800,
      currentClientWidth: 820,
      prevClientWidth: 820,
      currentAnchorOffsetTop: 450,
      savedAnchor: { anchorSeq: 42, anchorOffsetTop: 120 },
    });
    expect(userScroll).toEqual({ kind: "user-scroll", nextLock: null });

    // Subsequent resize frame resolves the user's new snapshot anchor (e.g. seq=28 at offset 40) instead of seq=42.
    const nextAnchor = resolveActiveResizeAnchor({
      roomId,
      now: 1140,
      lock: userScroll.nextLock,
      snapshot: {
        roomId,
        followingTail: false,
        anchorSeq: 28,
        anchorOffsetTop: 40,
      },
    });
    expect(nextAnchor).toEqual({ anchorSeq: 28, anchorOffsetTop: 40 });

    // Expired lock also falls back to snapshot rather than stale lock coordinates.
    expect(
      resolveActiveResizeAnchor({
        roomId,
        now: 1000 + RESIZE_ANCHOR_LOCK_MS + 1,
        lock,
        snapshot: {
          roomId,
          followingTail: false,
          anchorSeq: 30,
          anchorOffsetTop: 64,
        },
      }),
    ).toEqual({ anchorSeq: 30, anchorOffsetTop: 64 });
  });

  it("stays idempotent without redundant scrollTop writes when Chromium native overflow-anchor holds position", () => {
    // Subpixel delta <= 0.5px: shouldWrite is false so Chromium does not incur a second scroll write.
    expect(
      computeAnchorScrollAdjustment({
        currentScrollTop: 838,
        scrollHeight: 3200,
        clientHeight: 600,
        currentAnchorTop: 120.4,
        savedAnchorOffsetTop: 120,
      }),
    ).toEqual({
      nextScrollTop: 838.4,
      maxScrollTop: 2600,
      shouldWrite: false,
      status: "applied",
    });

    // When native overflow-anchor shifts scrollTop during width change while keeping the anchor row
    // at savedAnchorOffsetTop, classifyResizeScrollEvent recognizes it as passive and locks it.
    const nativeAnchorScroll = classifyResizeScrollEvent({
      roomId: "room-1",
      now: 1050,
      lock: null,
      currentScrollTop: 838,
      prevScrollTop: 800,
      maxScrollTop: 2600,
      currentClientWidth: 880,
      prevClientWidth: 1000,
      currentAnchorOffsetTop: 120.2,
      savedAnchor: { anchorSeq: 42, anchorOffsetTop: 120 },
    });
    expect(nativeAnchorScroll.kind).toBe("passive-resize");
    expect(nativeAnchorScroll.nextLock).toMatchObject({
      roomId: "room-1",
      anchorSeq: 42,
      anchorOffsetTop: 120,
      expectedScrollTop: 838,
    });
  });

  it("releases lock immediately on scrollbar drag even when clientWidth is still animating", () => {
    const roomId = "room-1";
    const lock = createResizeAnchorLock({
      roomId,
      anchorSeq: 42,
      anchorOffsetTop: 120,
      expectedScrollTop: 850,
      now: 1000,
    });

    // Width is still animating (860 -> 800), but user drags thumb from 850 to 520.
    const classification = classifyResizeScrollEvent({
      roomId,
      now: 1080,
      lock,
      currentScrollTop: 520,
      prevScrollTop: 850,
      maxScrollTop: 2800,
      currentClientWidth: 800,
      prevClientWidth: 860,
      currentAnchorOffsetTop: 450,
      savedAnchor: { anchorSeq: 42, anchorOffsetTop: 120 },
    });
    expect(classification).toEqual({ kind: "user-scroll", nextLock: null });
  });

  it("does not ratchet expectedScrollTop on <=2px slow drags so cumulative drag unlocks", () => {
    const roomId = "room-1";
    const initialLock = createResizeAnchorLock({
      roomId,
      anchorSeq: 42,
      anchorOffsetTop: 120,
      expectedScrollTop: 850,
      now: 1000,
    });

    // Step 1: slow <= 2px drag while anchor offset already moved away from 120.
    const step1 = classifyResizeScrollEvent({
      roomId,
      now: 1020,
      lock: initialLock,
      currentScrollTop: 848,
      prevScrollTop: 850,
      maxScrollTop: 2800,
      currentClientWidth: 820,
      prevClientWidth: 820,
      currentAnchorOffsetTop: 123,
      savedAnchor: { anchorSeq: 42, anchorOffsetTop: 120 },
    });
    expect(step1.kind).toBe("passive-resize");
    expect(step1.nextLock?.expectedScrollTop).toBe(850);

    // Step 2: another 2px drag moves cumulative delta to 4px (> 2px) and unlocks.
    const step2 = classifyResizeScrollEvent({
      roomId,
      now: 1040,
      lock: step1.nextLock,
      currentScrollTop: 846,
      prevScrollTop: 848,
      maxScrollTop: 2800,
      currentClientWidth: 820,
      prevClientWidth: 820,
      currentAnchorOffsetTop: 125,
      savedAnchor: { anchorSeq: 42, anchorOffsetTop: 120 },
    });
    expect(step2).toEqual({ kind: "user-scroll", nextLock: null });
  });
});
