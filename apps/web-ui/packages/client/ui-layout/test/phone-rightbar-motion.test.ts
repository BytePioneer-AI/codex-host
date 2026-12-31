// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindPhoneRightbarMotion } from "../src/client/phone-rightbar-motion.ts";
import { createPhoneStageCoordinator } from "../src/client/phone-stage-coordinator.ts";

interface FakeAnimation {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions | undefined;
  onfinish: (() => void) | null;
  oncancel: (() => void) | null;
  cancel: ReturnType<typeof vi.fn>;
}

function createAnimationSpy() {
  const created: FakeAnimation[] = [];
  const fn = vi.fn((keyframes: Keyframe[], options?: KeyframeAnimationOptions) => {
    const anim: FakeAnimation = {
      keyframes,
      options,
      onfinish: null,
      oncancel: null,
      cancel: vi.fn(),
    };
    created.push(anim);
    return anim as unknown as Animation;
  });
  return { fn, created };
}

class MockResizeObserver {
  observe() {}
  disconnect() {}
}

class FakeDOMMatrixReadOnly {
  m41: number;
  constructor(transform: string) {
    const match = /matrix\([^,]+,[^,]+,[^,]+,[^,]+,\s*([-\d.]+)/.exec(transform);
    this.m41 = match ? Number(match[1]) : 0;
  }
}

function makePointerEvent(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  clientX: number,
  clientY: number,
  timeStamp: number,
  options: {
    pointerId?: number;
    pointerType?: string;
    isPrimary?: boolean;
    button?: number;
  } = {},
): PointerEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as PointerEvent;
  Object.defineProperty(event, "pointerId", {
    configurable: true,
    value: options.pointerId ?? 1,
  });
  Object.defineProperty(event, "pointerType", {
    configurable: true,
    value: options.pointerType ?? "touch",
  });
  Object.defineProperty(event, "isPrimary", {
    configurable: true,
    value: options.isPrimary ?? true,
  });
  Object.defineProperty(event, "button", {
    configurable: true,
    value: options.button ?? 0,
  });
  Object.defineProperty(event, "clientX", { configurable: true, value: clientX });
  Object.defineProperty(event, "clientY", { configurable: true, value: clientY });
  Object.defineProperty(event, "timeStamp", { configurable: true, value: timeStamp });
  return event;
}

function makeTouchEvent(
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touches: Array<{ identifier?: number; clientX: number; clientY: number }>,
  timeStamp: number,
  changedTouches = touches,
): TouchEvent {
  const toTouchList = (
    items: Array<{ identifier?: number; clientX: number; clientY: number }>,
  ): TouchList => {
    const list = items.map((item, idx) => ({
      identifier: item.identifier ?? idx + 1,
      clientX: item.clientX,
      clientY: item.clientY,
    })) as unknown as Touch[];
    return Object.assign(list, {
      item: (index: number) => list[index] ?? null,
    }) as unknown as TouchList;
  };
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(event, "touches", { configurable: true, value: toTouchList(touches) });
  Object.defineProperty(event, "changedTouches", {
    configurable: true,
    value: toTouchList(changedTouches),
  });
  Object.defineProperty(event, "timeStamp", { configurable: true, value: timeStamp });
  return event;
}

function withSyncRaf<T>(fn: () => T): T {
  const rafOrig = globalThis.requestAnimationFrame;
  const cafOrig = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
  try {
    return fn();
  } finally {
    globalThis.requestAnimationFrame = rafOrig;
    globalThis.cancelAnimationFrame = cafOrig;
  }
}

describe("bindPhoneRightbarMotion (fullscreen iOS Navigation Push)", () => {
  let reducedMotion = false;
  let container: HTMLDivElement;

  beforeEach(() => {
    reducedMotion = false;
    (globalThis as Record<string, unknown>).ResizeObserver = MockResizeObserver;
    (globalThis as Record<string, unknown>).DOMMatrixReadOnly = FakeDOMMatrixReadOnly;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(() => {
    container.remove();
    vi.restoreAllMocks();
  });

  function createFixture(initialExpanded = false, coordinator = createPhoneStageCoordinator()) {
    const frame = document.createElement("div");
    frame.setAttribute("data-phone", "");
    frame.setAttribute("data-sidebar-collapsed", "");
    frame.getBoundingClientRect = () =>
      ({ width: 390, height: 844, left: 0, top: 0, right: 390, bottom: 844 }) as DOMRect;

    const activeNonPassiveTouchMoves = new Set<EventListenerOrEventListenerObject>();
    const totalNonPassiveTouchMoveAdds = { count: 0 };
    const origAdd = frame.addEventListener.bind(frame);
    const origRemove = frame.removeEventListener.bind(frame);
    frame.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (
        type === "touchmove" &&
        listener !== null &&
        typeof options === "object" &&
        options.passive === false
      ) {
        activeNonPassiveTouchMoves.add(listener);
        totalNonPassiveTouchMoveAdds.count += 1;
      }
      origAdd(type, listener, options);
    }) as typeof frame.addEventListener;
    frame.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => {
      if (type === "touchmove" && listener !== null) {
        activeNonPassiveTouchMoves.delete(listener);
      }
      origRemove(type, listener, options);
    }) as typeof frame.removeEventListener;

    const stage = document.createElement("div");
    stage.setAttribute("data-phone-stage", "");
    const chat = document.createElement("div");
    const backdrop = document.createElement("button");
    backdrop.type = "button";
    stage.append(chat, backdrop);

    const panel = document.createElement("div");
    Object.defineProperty(panel, "offsetWidth", { configurable: true, value: 390 });
    const header = document.createElement("div");
    header.setAttribute("data-sidebar-right-motion-target", "");
    const dockBody = document.createElement("div");
    dockBody.setAttribute("data-sidebar-right-motion-target", "");
    panel.append(header, dockBody);

    frame.append(stage, panel);
    container.append(frame);

    const stageAnimate = createAnimationSpy();
    const backdropAnimate = createAnimationSpy();
    const headerAnimate = createAnimationSpy();
    const dockAnimate = createAnimationSpy();
    stage.animate = stageAnimate.fn as unknown as HTMLElement["animate"];
    backdrop.animate = backdropAnimate.fn as unknown as HTMLElement["animate"];
    header.animate = headerAnimate.fn as unknown as HTMLElement["animate"];
    dockBody.animate = dockAnimate.fn as unknown as HTMLElement["animate"];

    const paintCalls: { offset: number | null; visible: boolean }[] = [];
    const onExpandedChange = vi.fn();
    const binding = bindPhoneRightbarMotion(
      frame,
      {
        element: panel,
        expanded: initialExpanded,
        paint: (offset, visible) => {
          paintCalls.push({ offset, visible });
        },
        onExpandedChange,
      },
      stage,
      backdrop,
      coordinator,
    );

    return {
      frame,
      stage,
      chat,
      backdrop,
      panel,
      header,
      dockBody,
      activeNonPassiveTouchMoves,
      totalNonPassiveTouchMoveAdds,
      stageAnimate,
      backdropAnimate,
      headerAnimate,
      dockAnimate,
      paintCalls,
      onExpandedChange,
      binding,
      coordinator,
    };
  }

  it("clears stage transform and active attribute when settled closed", () => {
    const f = createFixture(false);
    expect(f.stage.style.transform).toBe("");
    expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    expect(f.backdrop.style.visibility).toBe("hidden");
    expect(f.paintCalls.at(-1)).toEqual({ offset: 390, visible: false });
    f.binding.dispose();
  });

  it("slides fullscreen rightbar 1:1 over a parallax-receding stage and clears stage on close", () => {
    const f = createFixture(false);

    f.binding.setExpanded(true);
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");
    expect(f.stage.style.transform).toBe("translate3d(-93.6px, 0, 0)");
    expect(f.backdrop.style.visibility).toBe("visible");
    expect(f.backdrop.style.opacity).toBe("1");
    expect(f.stageAnimate.created).toHaveLength(1);
    expect(f.backdropAnimate.created).toHaveLength(1);
    expect(f.headerAnimate.created).toHaveLength(1);
    expect(f.dockAnimate.created).toHaveLength(1);
    // Header and dock body slide 1:1 identically without per-element scale (zero seam).
    expect(f.headerAnimate.created[0]!.keyframes).toEqual([
      { transform: "translate3d(390px, 0, 0)" },
      { transform: "translate3d(0px, 0, 0)" },
    ]);
    expect(f.dockAnimate.created[0]!.keyframes).toEqual(f.headerAnimate.created[0]!.keyframes);

    f.stageAnimate.created[0]!.onfinish?.();

    // Closing immediately drops backdrop pointer-events while keeping active stage chrome during slide.
    f.binding.setExpanded(false);
    expect(f.backdrop.style.pointerEvents).toBe("none");
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");
    expect(f.stageAnimate.created).toHaveLength(2);

    // Once close finishes, stage transform and active attribute clear completely.
    f.stageAnimate.created[1]!.onfinish?.();
    expect(f.stage.style.transform).toBe("");
    expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    expect(f.backdrop.style.visibility).toBe("hidden");
    expect(f.paintCalls.at(-1)).toEqual({ offset: 390, visible: false });
    f.binding.dispose();
  });

  it("closes rightbar when tapping .phoneBackdrop", () => {
    const f = createFixture(true);
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");

    f.backdrop.click();
    expect(f.onExpandedChange).toHaveBeenCalledWith(false);
    expect(f.stageAnimate.created).toHaveLength(1);

    // Subsequent React sync with setExpanded(false) must not cancel the running close animation.
    f.binding.setExpanded(false);
    expect(f.stageAnimate.created[0]!.cancel).not.toHaveBeenCalled();

    f.stageAnimate.created[0]!.onfinish?.();
    expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    expect(f.stage.style.transform).toBe("");
    f.binding.dispose();
  });

  it("supports swipe-to-close from both rightbar content and exposed left peek (.phoneBackdrop)", () => {
    withSyncRaf(() => {
      const f = createFixture(true);
      try {
        // Swipe right starting on the exposed left peek (.phoneBackdrop).
        f.backdrop.dispatchEvent(makePointerEvent("pointerdown", 20, 200, 100));
        f.backdrop.dispatchEvent(makePointerEvent("pointermove", 120, 202, 130));
        f.backdrop.dispatchEvent(makePointerEvent("pointerup", 220, 202, 160));

        expect(f.onExpandedChange).toHaveBeenCalledWith(false);
        expect(f.activeNonPassiveTouchMoves.size).toBe(0);
        f.stageAnimate.created.at(-1)?.onfinish?.();
        expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);

        // Re-open, then swipe right starting on the rightbar surface itself.
        f.binding.setExpanded(true);
        f.stageAnimate.created.at(-1)?.onfinish?.();
        expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");

        f.onExpandedChange.mockClear();
        f.dockBody.dispatchEvent(makePointerEvent("pointerdown", 140, 200, 300));
        f.dockBody.dispatchEvent(makePointerEvent("pointermove", 240, 202, 330));
        f.dockBody.dispatchEvent(makePointerEvent("pointerup", 340, 202, 360));

        expect(f.onExpandedChange).toHaveBeenCalledWith(false);
        expect(f.activeNonPassiveTouchMoves.size).toBe(0);
        f.stageAnimate.created.at(-1)?.onfinish?.();
        expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);
      } finally {
        f.binding.dispose();
      }
    });
  });

  it("registers no resting non-passive touchmove listener on frame when closed or vertically scrolling", () => {
    const f = createFixture(false);
    try {
      expect(f.activeNonPassiveTouchMoves.size).toBe(0);
      expect(f.totalNonPassiveTouchMoveAdds.count).toBe(0);

      // Vertical drag yields cleanly on pointercancel with zero blocking touchmove registered.
      f.chat.dispatchEvent(makePointerEvent("pointerdown", 220, 300, 100));
      f.chat.dispatchEvent(makePointerEvent("pointermove", 218, 314, 116));
      f.chat.dispatchEvent(makePointerEvent("pointercancel", 218, 322, 124));

      expect(f.activeNonPassiveTouchMoves.size).toBe(0);
      expect(f.totalNonPassiveTouchMoveAdds.count).toBe(0);
      expect(f.onExpandedChange).not.toHaveBeenCalled();
      expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    } finally {
      f.binding.dispose();
    }
  });

  it("opens from mid-page left swipe and releases temporary touchmove lock on pointerup", () => {
    withSyncRaf(() => {
      const f = createFixture(false);
      try {
        f.chat.dispatchEvent(makePointerEvent("pointerdown", 240, 320, 100));
        f.chat.dispatchEvent(makePointerEvent("pointermove", 234, 321, 110));
        expect(f.activeNonPassiveTouchMoves.size).toBe(0);
        expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);

        f.chat.dispatchEvent(makePointerEvent("pointermove", 120, 324, 130));
        expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");
        // 120px left travel minus 8px activation deadzone = 112px -> offset 390 - 112 = 278.
        expect(f.paintCalls.at(-1)).toEqual({ offset: 278, visible: true });

        f.chat.dispatchEvent(makePointerEvent("pointerup", 20, 324, 160));
        expect(f.onExpandedChange).toHaveBeenCalledWith(true);
        expect(f.activeNonPassiveTouchMoves.size).toBe(0);
      } finally {
        f.binding.dispose();
      }
    });
  });

  it("re-grabs mid-flight close animation, allows direction reversal, and keeps vertical scroll unblocked", () => {
    withSyncRaf(() => {
      const f = createFixture(true);
      try {
        f.binding.setExpanded(false);
        expect(f.stageAnimate.created).toHaveLength(1);

        // Vertical scroll on chat while closing yields on pointercancel without cancelling the slide.
        f.chat.dispatchEvent(makePointerEvent("pointerdown", 200, 300, 100));
        f.chat.dispatchEvent(makePointerEvent("pointercancel", 200, 320, 116));
        expect(f.stageAnimate.created[0]!.cancel).not.toHaveBeenCalled();

        // Re-grab mid-flight horizontally from chat when panel is visually halfway closed (195px).
        const origGetComputedStyle = window.getComputedStyle;
        vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
          if (el === f.header) {
            return { transform: "matrix(1, 0, 0, 1, 195, 0)" } as CSSStyleDeclaration;
          }
          return origGetComputedStyle(el);
        });

        f.chat.dispatchEvent(makePointerEvent("pointerdown", 260, 300, 200));
        f.chat.dispatchEvent(makePointerEvent("pointermove", 248, 301, 215));
        expect(f.stageAnimate.created[0]!.cancel).toHaveBeenCalledTimes(1);
        expect(f.paintCalls.at(-1)).toEqual({ offset: 195, visible: true });

        // Reverse direction back right past halfway and release -> stays closed.
        f.chat.dispatchEvent(makePointerEvent("pointermove", 320, 301, 250));
        f.chat.dispatchEvent(makePointerEvent("pointerup", 350, 301, 280));
        expect(f.onExpandedChange).not.toHaveBeenCalled();
        expect(f.activeNonPassiveTouchMoves.size).toBe(0);
      } finally {
        f.binding.dispose();
      }
    });
  });

  it("cancels on multi-touch, respects protected targets, and suppresses trailing click after drag", () => {
    withSyncRaf(() => {
      const f = createFixture(false);
      try {
        // Multi-touch cancels active drag without opening rightbar.
        f.chat.dispatchEvent(makePointerEvent("pointerdown", 260, 300, 100, { pointerId: 1 }));
        f.chat.dispatchEvent(makePointerEvent("pointermove", 180, 302, 120, { pointerId: 1 }));
        expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");

        f.chat.dispatchEvent(
          makePointerEvent("pointerdown", 140, 320, 130, { pointerId: 2, isPrimary: false }),
        );
        expect(f.onExpandedChange).not.toHaveBeenCalled();
        expect(f.activeNonPassiveTouchMoves.size).toBe(0);
        f.chat.dispatchEvent(makePointerEvent("pointerup", 180, 302, 140, { pointerId: 1 }));
        f.chat.dispatchEvent(
          makePointerEvent("pointerup", 140, 320, 145, { pointerId: 2, isPrimary: false }),
        );
        f.stageAnimate.created.at(-1)?.onfinish?.();
        expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);

        // Wide horizontally scrollable table / code block must not open rightbar.
        const wideTable = document.createElement("div");
        wideTable.style.overflowX = "auto";
        Object.defineProperty(wideTable, "scrollWidth", { configurable: true, value: 900 });
        Object.defineProperty(wideTable, "clientWidth", { configurable: true, value: 320 });
        f.chat.append(wideTable);

        wideTable.dispatchEvent(makePointerEvent("pointerdown", 260, 300, 200));
        wideTable.dispatchEvent(makePointerEvent("pointermove", 120, 300, 230));
        wideTable.dispatchEvent(makePointerEvent("pointerup", 40, 300, 260));
        expect(f.onExpandedChange).not.toHaveBeenCalled();

        // Active text selection must not open rightbar.
        const selectionSpy = vi
          .spyOn(document, "getSelection")
          .mockReturnValue({ isCollapsed: false } as Selection);
        f.chat.dispatchEvent(makePointerEvent("pointerdown", 260, 300, 300));
        f.chat.dispatchEvent(makePointerEvent("pointermove", 120, 300, 330));
        f.chat.dispatchEvent(makePointerEvent("pointerup", 40, 300, 360));
        expect(f.onExpandedChange).not.toHaveBeenCalled();
        selectionSpy.mockRestore();

        // Open rightbar, drag backdrop slightly and release back open -> trailing click suppressed.
        f.binding.setExpanded(true);
        f.stageAnimate.created.at(-1)?.onfinish?.();
        f.onExpandedChange.mockClear();

        f.backdrop.dispatchEvent(makePointerEvent("pointerdown", 20, 200, 400));
        f.backdrop.dispatchEvent(makePointerEvent("pointermove", 60, 201, 420));
        f.backdrop.dispatchEvent(makePointerEvent("pointerup", 24, 201, 450));
        expect(f.onExpandedChange).not.toHaveBeenCalled();

        const trailingClick = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 1,
        });
        f.backdrop.dispatchEvent(trailingClick);
        expect(trailingClick.defaultPrevented).toBe(true);
        expect(f.onExpandedChange).not.toHaveBeenCalled();

        // Fresh tap on backdrop closes normally.
        f.backdrop.dispatchEvent(makePointerEvent("pointerdown", 20, 200, 500));
        f.backdrop.dispatchEvent(makePointerEvent("pointerup", 20, 200, 520));
        const freshClick = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          detail: 1,
        });
        f.backdrop.dispatchEvent(freshClick);
        expect(freshClick.defaultPrevented).toBe(false);
        expect(f.onExpandedChange).toHaveBeenCalledWith(false);
      } finally {
        f.binding.dispose();
      }
    });
  });

  it("respects prefers-reduced-motion without launching WAAPI animations", () => {
    reducedMotion = true;
    const f = createFixture(false);

    f.binding.setExpanded(true);
    expect(f.stageAnimate.created).toHaveLength(0);
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");
    expect(f.stage.style.transform).toBe("translate3d(-93.6px, 0, 0)");

    f.binding.setExpanded(false);
    expect(f.stage.style.transform).toBe("");
    expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    f.binding.dispose();
  });

  it("hands off stage ownership cleanly between left and right drawers without fighting", () => {
    const coordinator = createPhoneStageCoordinator();
    const leftYield = vi.fn();
    coordinator.claim("left", leftYield);

    const f = createFixture(false, coordinator);
    // Simulate left drawer currently holding stage.
    f.stage.setAttribute("data-phone-stage-active", "left");
    f.stage.style.transform = "translate3d(316px, 0, 0) scale(0.955)";

    // Opening rightbar claims stage and yields left cleanly.
    f.binding.setExpanded(true);
    expect(leftYield).toHaveBeenCalledTimes(1);
    expect(coordinator.owner()).toBe("right");
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");
    expect(f.stage.style.transform).toBe("translate3d(-93.6px, 0, 0)");

    // Claiming stage back for left yields rightbar and notifies onExpandedChange(false).
    const nextLeftYield = vi.fn();
    coordinator.claim("left", nextLeftYield);
    expect(f.onExpandedChange).toHaveBeenCalledWith(false);
    expect(coordinator.owner()).toBe("left");

    // Disposing rightbar while left owns stage must NOT clear left's stage transform.
    f.stage.setAttribute("data-phone-stage-active", "left");
    f.stage.style.transform = "translate3d(316px, 0, 0) scale(0.955)";
    f.binding.dispose();
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("left");
    expect(f.stage.style.transform).toBe("translate3d(316px, 0, 0) scale(0.955)");
  });

  it("ignores bubbling lostpointercapture from a touched descendant when frame claims pointer capture", () => {
    withSyncRaf(() => {
      const f = createFixture(false);
      try {
        f.chat.dispatchEvent(makePointerEvent("pointerdown", 280, 260, 100, { pointerId: 31 }));
        f.chat.dispatchEvent(makePointerEvent("pointermove", 250, 261, 116, { pointerId: 31 }));
        f.chat.dispatchEvent(
          makePointerEvent("lostpointercapture", 220, 261, 132, { pointerId: 31 }),
        );
        f.chat.dispatchEvent(makePointerEvent("pointermove", 120, 261, 160, { pointerId: 31 }));
        f.chat.dispatchEvent(makePointerEvent("pointerup", 80, 261, 190, { pointerId: 31 }));
        expect(f.onExpandedChange).toHaveBeenCalledWith(true);
        expect(f.activeNonPassiveTouchMoves.size).toBe(0);
      } finally {
        f.binding.dispose();
      }
    });
  });

  it("classifies iOS touch gestures on first touchmove, stays silent on right-swipe, passes right-edge buttons, and fires haptic", () => {
    const f = createFixture(false);
    const impact = vi.fn();
    (
      window as unknown as { __codexhostMobileHaptics?: { impact: typeof impact } }
    ).__codexhostMobileHaptics = { impact };
    const queuedRaf: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queuedRaf.push(cb);
      return queuedRaf.length;
    }) as typeof requestAnimationFrame;
    try {
      // Opposite-direction swipe (rightward, intended for left drawer) unloads touchmove
      // silently without triggering an extra resting paint().
      const initialPaintCount = f.paintCalls.length;
      f.chat.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 160, clientY: 320 }], 100));
      expect(f.activeNonPassiveTouchMoves.size).toBe(1);
      const rightward = makeTouchEvent("touchmove", [{ clientX: 174, clientY: 321 }], 116);
      f.chat.dispatchEvent(rightward);
      expect(rightward.defaultPrevented).toBe(false);
      expect(f.activeNonPassiveTouchMoves.size).toBe(0);
      expect(f.paintCalls.length).toBe(initialPaintCount);
      f.chat.dispatchEvent(makeTouchEvent("touchend", [], 130, [{ clientX: 174, clientY: 321 }]));

      // Left-edge (x <= 28) is reserved for the left drawer and ignored by rightbar.
      f.chat.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 16, clientY: 320 }], 150));
      expect(f.activeNonPassiveTouchMoves.size).toBe(0);
      f.chat.dispatchEvent(makeTouchEvent("touchend", [], 160, [{ clientX: 16, clientY: 320 }]));

      // Right-edge swipe (x >= 362) passes through resting buttons, preempts scroll early,
      // paints synchronously without extra rAF latency, and fires light haptic on open.
      const btn = document.createElement("button");
      f.chat.append(btn);
      btn.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 378, clientY: 300 }], 200));
      const earlyLeft = makeTouchEvent("touchmove", [{ clientX: 375, clientY: 301 }], 208);
      btn.dispatchEvent(earlyLeft);
      expect(earlyLeft.defaultPrevented).toBe(true);
      expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);

      const claimLeft = makeTouchEvent("touchmove", [{ clientX: 371, clientY: 302 }], 216);
      btn.dispatchEvent(claimLeft);
      expect(claimLeft.defaultPrevented).toBe(true);
      // 7px travel minus 5px edge deadzone = 2px -> offset 390 - 2 = 388, painted synchronously.
      expect(f.paintCalls.at(-1)).toEqual({ offset: 388, visible: true });
      expect(queuedRaf).toHaveLength(0);

      btn.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 120, clientY: 310 }], 248));
      btn.dispatchEvent(makeTouchEvent("touchend", [], 260, [{ clientX: 100, clientY: 310 }]));
      expect(f.onExpandedChange).toHaveBeenCalledWith(true);
      expect(impact).toHaveBeenCalledWith("light");
      expect(f.activeNonPassiveTouchMoves.size).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      delete (window as unknown as { __codexhostMobileHaptics?: unknown }).__codexhostMobileHaptics;
      f.binding.dispose();
    }
  });

  it("allows touch swipe navigation at unfolded foldable width (890px) while data-phone is active", () => {
    const f = createFixture(false);
    f.frame.getBoundingClientRect = () =>
      ({ width: 890, height: 626, left: 0, top: 0, right: 890, bottom: 626 }) as DOMRect;
    Object.defineProperty(f.panel, "offsetWidth", { configurable: true, value: 890 });
    f.binding.dispose();

    const onExpandedChange = vi.fn();
    const binding = bindPhoneRightbarMotion(
      f.frame,
      {
        element: f.panel,
        expanded: false,
        paint: () => {},
        onExpandedChange,
      },
      f.stage,
      f.backdrop,
      createPhoneStageCoordinator(),
    );
    try {
      withSyncRaf(() => {
        f.chat.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 878, clientY: 300 }], 100));
        f.chat.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 860, clientY: 302 }], 116));
        f.chat.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 300, clientY: 305 }], 148));
        f.chat.dispatchEvent(makeTouchEvent("touchend", [], 160, [{ clientX: 280, clientY: 305 }]));
      });
      expect(onExpandedChange).toHaveBeenCalledWith(true);
    } finally {
      binding.dispose();
    }
  });
});
