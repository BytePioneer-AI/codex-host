// @vitest-environment jsdom

import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePhoneDrawerMotion } from "../src/client/use-phone-drawer-motion.ts";

interface FakeAnimation {
  keyframes: Keyframe[];
  duration: number;
  currentTime: number;
  onfinish: (() => void) | null;
  cancel: ReturnType<typeof vi.fn>;
}

/** Park a slide at one of its keyframes, as if it had played that far. */
function playTo(animation: FakeAnimation, index: number): Keyframe {
  animation.currentTime = (animation.duration * index) / (animation.keyframes.length - 1);
  return animation.keyframes[index]!;
}

function createAnimationSpy() {
  const created: FakeAnimation[] = [];
  const fn = vi.fn((keyframes: Keyframe[], duration: number) => {
    const anim: FakeAnimation = {
      keyframes,
      duration,
      currentTime: 0,
      onfinish: null,
      cancel: vi.fn(),
    };
    created.push(anim);
    return anim as unknown as Animation;
  });
  return { fn, created };
}

const translateX = (transform: unknown): number =>
  Number(/^translate3d\((-?[\d.]+)px/.exec(String(transform))?.[1]);

class MockResizeObserver {
  observe() {}
  disconnect() {}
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

describe("usePhoneDrawerMotion (push / reveal)", () => {
  let reducedMotion = false;
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    reducedMotion = false;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as Record<string, unknown>).ResizeObserver = MockResizeObserver;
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
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  function renderHarness(initialOpen: boolean, enabled = true) {
    const onOpenChange = vi.fn();
    let latestPresent = false;
    let settle: (run: () => void) => void = () => {};
    let frameEl: HTMLDivElement | null = null;
    let drawerEl: HTMLDivElement | null = null;
    let edgeEl: HTMLDivElement | null = null;
    let stageEl: HTMLDivElement | null = null;
    let chatEl: HTMLDivElement | null = null;
    let backdropEl: HTMLButtonElement | null = null;
    const drawerAnimate = createAnimationSpy();
    const stageAnimate = createAnimationSpy();
    const backdropAnimate = createAnimationSpy();
    const activeNonPassiveTouchMoves = new Set<EventListenerOrEventListenerObject>();
    const totalNonPassiveTouchMoveAdds = { count: 0 };

    function Harness({ open, isEnabled }: { open: boolean; isEnabled: boolean }) {
      const frameRef = useRef<HTMLDivElement | null>(null);
      const drawerRef = useRef<HTMLDivElement | null>(null);
      const stageRef = useRef<HTMLDivElement | null>(null);
      const backdropRef = useRef<HTMLButtonElement | null>(null);

      ({ present: latestPresent, whenSettled: settle } = usePhoneDrawerMotion(
        frameRef,
        drawerRef,
        stageRef,
        backdropRef,
        isEnabled,
        open,
        onOpenChange,
      ));

      return createElement(
        "div",
        {
          ref: (node: HTMLDivElement | null) => {
            if (node && node !== frameEl) {
              const origAdd = node.addEventListener.bind(node);
              const origRemove = node.removeEventListener.bind(node);
              node.addEventListener = ((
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
              }) as typeof node.addEventListener;
              node.removeEventListener = ((
                type: string,
                listener: EventListenerOrEventListenerObject | null,
                options?: boolean | EventListenerOptions,
              ) => {
                if (type === "touchmove" && listener !== null) {
                  activeNonPassiveTouchMoves.delete(listener);
                }
                origRemove(type, listener, options);
              }) as typeof node.removeEventListener;
            }
            frameRef.current = node;
            frameEl = node;
          },
          "data-sidebar-collapsed": open ? undefined : "true",
        },
        createElement(
          "div",
          {
            ref: (node: HTMLDivElement | null) => {
              if (node) {
                Object.defineProperty(node, "offsetWidth", {
                  configurable: true,
                  value: 316,
                });
                node.animate = drawerAnimate.fn as unknown as HTMLElement["animate"];
              }
              drawerRef.current = node;
              drawerEl = node;
            },
            "data-phone-drawer": "",
          },
          createElement("div", {
            ref: (node: HTMLDivElement | null) => {
              edgeEl = node;
            },
            "data-phone-drawer-edge": "",
          }),
        ),
        createElement(
          "div",
          {
            ref: (node: HTMLDivElement | null) => {
              if (node) {
                node.animate = stageAnimate.fn as unknown as HTMLElement["animate"];
              }
              stageRef.current = node;
              stageEl = node;
            },
            "data-phone-stage": "",
          },
          createElement("div", {
            ref: (node: HTMLDivElement | null) => {
              chatEl = node;
            },
            "data-test-chat": "",
          }),
          createElement("button", {
            ref: (node: HTMLButtonElement | null) => {
              if (node) {
                node.animate = backdropAnimate.fn as unknown as HTMLButtonElement["animate"];
              }
              backdropRef.current = node;
              backdropEl = node;
            },
            type: "button",
          }),
        ),
      );
    }

    act(() => {
      root.render(createElement(Harness, { open: initialOpen, isEnabled: enabled }));
    });

    return {
      rerender(open: boolean, isEnabled = enabled) {
        act(() => {
          root.render(createElement(Harness, { open, isEnabled }));
        });
      },
      get present() {
        return latestPresent;
      },
      whenSettled(run: () => void) {
        settle(run);
      },
      get frame() {
        return frameEl!;
      },
      get drawer() {
        return drawerEl!;
      },
      get edge() {
        return edgeEl!;
      },
      get stage() {
        return stageEl!;
      },
      get chat() {
        return chatEl!;
      },
      get backdrop() {
        return backdropEl!;
      },
      activeNonPassiveTouchMoves,
      totalNonPassiveTouchMoveAdds,
      drawerAnimate,
      stageAnimate,
      backdropAnimate,
      onOpenChange,
    };
  }

  it("clears stage transform and active attribute when settled closed", () => {
    const h = renderHarness(false);

    expect(h.present).toBe(false);
    expect(h.stage.style.transform).toBe("");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    expect(h.drawer.style.visibility).toBe("hidden");
    expect(h.drawer.style.opacity).toBe("0");
    expect(h.drawer.style.transform).toBe("translate3d(-110%, 0, 0)");
    expect(h.drawer.inert).toBe(true);
    expect(h.backdrop.style.visibility).toBe("hidden");
  });

  it("pushes stage, reveals drawer with parallax via WAAPI, and clears stage transform after close", () => {
    const h = renderHarness(false);

    h.rerender(true);
    expect(h.present).toBe(true);
    expect(h.stage.getAttribute("data-phone-stage-active")).toBe("left");
    expect(h.stage.style.transform).toBe("translate3d(316px, 0, 0) scale(0.955)");
    expect(h.drawer.style.transform).toBe("translate3d(0px, 0, 0)");
    expect(h.drawer.style.opacity).toBe("1");
    expect(h.drawer.inert).toBe(false);
    expect(h.stageAnimate.created).toHaveLength(1);
    expect(h.drawerAnimate.created).toHaveLength(1);
    expect(h.backdropAnimate.created).toHaveLength(1);

    act(() => {
      h.stageAnimate.created[0]!.onfinish?.();
    });

    // A closing drawer stays catchable but covers its rows; the chat behind takes touches at once.
    h.rerender(false);
    expect(h.drawer.inert).toBe(false);
    expect(h.edge.hasAttribute("data-phone-drawer-shield")).toBe(true);
    expect(h.backdrop.style.pointerEvents).toBe("none");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(true);
    expect(h.stageAnimate.created).toHaveLength(2);

    // Once the close animation finishes, stage transform and active chrome clear completely.
    act(() => {
      h.stageAnimate.created[1]!.onfinish?.();
    });
    expect(h.present).toBe(false);
    expect(h.drawer.inert).toBe(true);
    expect(h.edge.hasAttribute("data-phone-drawer-shield")).toBe(false);
    expect(h.stage.style.transform).toBe("");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    expect(h.drawer.style.visibility).toBe("hidden");
    expect(h.drawer.style.opacity).toBe("0");
    expect(h.drawer.style.transform).toBe("translate3d(-110%, 0, 0)");
    expect(h.backdrop.style.visibility).toBe("hidden");
  });

  it("fades instead of sliding under prefers-reduced-motion", () => {
    reducedMotion = true;
    const h = renderHarness(false);

    h.rerender(true);
    expect(h.stageAnimate.created[0]!.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    expect(h.stage.style.transform).toBe("translate3d(316px, 0, 0) scale(0.955)");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(true);

    h.rerender(false);
    act(() => {
      h.stageAnimate.created.at(-1)!.onfinish?.();
    });
    expect(h.stage.style.transform).toBe("");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);
  });

  it("cleans up stage styles when disabled across phone breakpoint", () => {
    const h = renderHarness(true);
    expect(h.stage.getAttribute("data-phone-stage-active")).toBe("left");

    h.rerender(true, false);
    expect(h.present).toBe(false);
    expect(h.stage.style.transform).toBe("");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);
  });

  it("runs a settle callback queued during a slide when phone motion turns off", async () => {
    const h = renderHarness(false);
    h.rerender(true);
    const settled = vi.fn();
    await act(async () => {
      h.whenSettled(settled);
      await Promise.resolve();
    });
    expect(settled).not.toHaveBeenCalled();

    h.rerender(true, false);
    expect(settled).toHaveBeenCalledTimes(1);

    h.rerender(false, false);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("never clears stage or backdrop while rightbar owns the stage", () => {
    const h = renderHarness(false);
    h.stage.setAttribute("data-phone-stage-active", "right");
    h.stage.style.transform = "translate3d(-332px, 0, 0) scale(0.955)";
    h.backdrop.style.visibility = "visible";
    h.backdrop.style.opacity = "1";

    h.rerender(false, false);
    expect(h.stage.getAttribute("data-phone-stage-active")).toBe("right");
    expect(h.stage.style.transform).toBe("translate3d(-332px, 0, 0) scale(0.955)");
    expect(h.backdrop.style.visibility).toBe("visible");
    expect(h.backdrop.style.opacity).toBe("1");
  });

  it("registers no resting non-passive touchmove listener on frame when closed or vertically scrolling", () => {
    const h = renderHarness(false);
    expect(h.activeNonPassiveTouchMoves.size).toBe(0);
    expect(h.totalNonPassiveTouchMoveAdds.count).toBe(0);

    // Vertical scroll starts on chat and browser cancels pointer when native scroll takes over.
    act(() => {
      h.chat.dispatchEvent(makePointerEvent("pointerdown", 180, 300, 100));
      h.chat.dispatchEvent(makePointerEvent("pointermove", 182, 314, 116));
      h.chat.dispatchEvent(makePointerEvent("pointercancel", 182, 320, 124));
    });

    expect(h.activeNonPassiveTouchMoves.size).toBe(0);
    expect(h.totalNonPassiveTouchMoveAdds.count).toBe(0);
    expect(h.onOpenChange).not.toHaveBeenCalled();
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);
  });

  it("opens from mid-page horizontal swipe and tears down active touchmove lock on release", () => {
    withSyncRaf(() => {
      const h = renderHarness(false);

      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerdown", 160, 320, 100));
        // Below 8px threshold: still unclaimed, zero touchmove listener.
        h.chat.dispatchEvent(makePointerEvent("pointermove", 166, 321, 110));
      });
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);
      expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);

      act(() => {
        // Horizontal dominance (>= 8px and |dx| >= dy * 1.15) claims drag and follows finger
        // after subtracting the 8px activation deadzone (100 - 8 = 92px).
        h.chat.dispatchEvent(makePointerEvent("pointermove", 260, 324, 130));
      });
      expect(h.stage.getAttribute("data-phone-stage-active")).toBe("left");
      expect(h.stage.style.transform).toContain("translate3d(92px, 0, 0)");

      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerup", 350, 324, 160));
      });
      expect(h.onOpenChange).toHaveBeenCalledWith(true);
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);
    });
  });

  it("re-grabs mid-flight close animation, allows direction reversal, and keeps vertical scroll unblocked", () => {
    withSyncRaf(() => {
      const h = renderHarness(true);
      h.rerender(false);
      expect(h.stageAnimate.created).toHaveLength(1);

      // Vertical scroll during close slide yields cleanly via pointercancel without cancelling the slide.
      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerdown", 180, 300, 100));
        h.chat.dispatchEvent(makePointerEvent("pointercancel", 180, 320, 116));
      });
      expect(h.stageAnimate.created[0]!.cancel).not.toHaveBeenCalled();

      // Re-grab horizontally while the card is still on its way.
      const onScreen = playTo(h.stageAnimate.created[0]!, 5);

      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerdown", 100, 300, 200));
        h.chat.dispatchEvent(makePointerEvent("pointermove", 112, 301, 215));
      });
      expect(h.stageAnimate.created[0]!.cancel).toHaveBeenCalledTimes(1);
      // Captured where it was on screen, with zero jump back to closed.
      expect(h.stage.style.transform).toBe(onScreen.transform);

      // Reverse direction back left past halfway and release -> settles closed.
      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointermove", 42, 301, 250));
        h.chat.dispatchEvent(makePointerEvent("pointerup", 12, 301, 280));
      });
      expect(h.onOpenChange).toHaveBeenCalledWith(false);
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);
    });
  });

  it("cancels drag cleanly on multi-touch pinch and ignores protected scrollable/selection targets", () => {
    withSyncRaf(() => {
      const h = renderHarness(false);

      // Multi-touch cancels an active horizontal drag and snaps back closed without opening.
      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerdown", 120, 300, 100, { pointerId: 1 }));
        h.chat.dispatchEvent(makePointerEvent("pointermove", 200, 302, 120, { pointerId: 1 }));
      });
      expect(h.stage.getAttribute("data-phone-stage-active")).toBe("left");

      act(() => {
        h.chat.dispatchEvent(
          makePointerEvent("pointerdown", 240, 320, 130, { pointerId: 2, isPrimary: false }),
        );
      });
      expect(h.onOpenChange).not.toHaveBeenCalled();
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);

      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerup", 200, 302, 140, { pointerId: 1 }));
        h.chat.dispatchEvent(
          makePointerEvent("pointerup", 240, 320, 145, { pointerId: 2, isPrimary: false }),
        );
      });
      h.stageAnimate.created.at(-1)?.onfinish?.();
      expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);

      // Horizontally scrollable wide code block / table must not start drawer swipe.
      const codeBlock = document.createElement("pre");
      codeBlock.style.overflowX = "auto";
      Object.defineProperty(codeBlock, "scrollWidth", { configurable: true, value: 800 });
      Object.defineProperty(codeBlock, "clientWidth", { configurable: true, value: 320 });
      h.chat.append(codeBlock);

      act(() => {
        codeBlock.dispatchEvent(makePointerEvent("pointerdown", 120, 300, 200));
        codeBlock.dispatchEvent(makePointerEvent("pointermove", 260, 300, 230));
        codeBlock.dispatchEvent(makePointerEvent("pointerup", 300, 300, 260));
      });
      expect(h.onOpenChange).not.toHaveBeenCalled();

      // Active non-collapsed text selection must not start drawer swipe.
      vi.spyOn(document, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerdown", 120, 300, 300));
        h.chat.dispatchEvent(makePointerEvent("pointermove", 260, 300, 330));
        h.chat.dispatchEvent(makePointerEvent("pointerup", 300, 300, 360));
      });
      expect(h.onOpenChange).not.toHaveBeenCalled();
    });
  });

  it("closes via backdrop drag and suppresses only the trailing click after a claimed drag", () => {
    withSyncRaf(() => {
      const h = renderHarness(true);
      const backdropClicks = vi.fn();
      h.backdrop.addEventListener("click", backdropClicks);

      // Drag backdrop slightly left and back right so drawer stays open; trailing click is suppressed.
      act(() => {
        h.backdrop.dispatchEvent(makePointerEvent("pointerdown", 340, 300, 100));
        h.backdrop.dispatchEvent(makePointerEvent("pointermove", 300, 301, 120));
        h.backdrop.dispatchEvent(makePointerEvent("pointerup", 336, 301, 150));
      });
      expect(h.onOpenChange).toHaveBeenCalledWith(true);

      const trailingClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
      });
      h.backdrop.dispatchEvent(trailingClick);
      expect(trailingClick.defaultPrevented).toBe(true);
      expect(backdropClicks).not.toHaveBeenCalled();

      // A fresh tap (no claimed drag) clears click suppression and allows backdrop click through.
      act(() => {
        h.backdrop.dispatchEvent(makePointerEvent("pointerdown", 340, 300, 200));
        h.backdrop.dispatchEvent(makePointerEvent("pointerup", 340, 300, 220));
      });
      const freshClick = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
      });
      h.backdrop.dispatchEvent(freshClick);
      expect(freshClick.defaultPrevented).toBe(false);
      expect(backdropClicks).toHaveBeenCalledTimes(1);

      // Dragging backdrop left past halfway closes the drawer.
      h.onOpenChange.mockClear();
      act(() => {
        h.backdrop.dispatchEvent(makePointerEvent("pointerdown", 340, 300, 300));
        h.backdrop.dispatchEvent(makePointerEvent("pointermove", 160, 302, 330));
        h.backdrop.dispatchEvent(makePointerEvent("pointerup", 80, 302, 360));
      });
      expect(h.onOpenChange).toHaveBeenCalledWith(false);
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);
    });
  });

  it("ignores bubbling lostpointercapture from a touched descendant when root claims pointer capture", () => {
    withSyncRaf(() => {
      const h = renderHarness(false);
      act(() => {
        h.chat.dispatchEvent(makePointerEvent("pointerdown", 90, 260, 100, { pointerId: 23 }));
        h.chat.dispatchEvent(makePointerEvent("pointermove", 112, 261, 116, { pointerId: 23 }));
        // Browser implicit touch capture on the descendant fires a bubbling lostpointercapture
        // when root.setPointerCapture(23) transfers ownership to root.
        h.chat.dispatchEvent(
          makePointerEvent("lostpointercapture", 134, 261, 132, { pointerId: 23 }),
        );
        h.chat.dispatchEvent(makePointerEvent("pointermove", 260, 261, 160, { pointerId: 23 }));
        h.chat.dispatchEvent(makePointerEvent("pointerup", 300, 261, 190, { pointerId: 23 }));
      });
      expect(h.onOpenChange).toHaveBeenCalledWith(true);
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);
    });
  });

  it("classifies iOS touch gestures on first touchmove, prevents scroll on horizontal drag, and unloads immediately on vertical scroll", () => {
    withSyncRaf(() => {
      const h = renderHarness(false);
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);

      // Vertical scroll attaches touchmove only during touchstart and removes it on the first vertical move.
      act(() => {
        h.chat.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 160, clientY: 320 }], 100));
      });
      expect(h.activeNonPassiveTouchMoves.size).toBe(1);
      const verticalMove = makeTouchEvent("touchmove", [{ clientX: 162, clientY: 334 }], 116);
      act(() => {
        h.chat.dispatchEvent(verticalMove);
      });
      expect(verticalMove.defaultPrevented).toBe(false);
      expect(h.activeNonPassiveTouchMoves.size).toBe(0);
      act(() => {
        h.chat.dispatchEvent(makeTouchEvent("touchend", [], 130, [{ clientX: 162, clientY: 350 }]));
      });

      // Horizontal touch drag preempts native scroll early, re-anchors past deadzone (no 8px jump),
      // and fires a light haptic once snapped open.
      const impact = vi.fn();
      (
        window as unknown as { __codexhostMobileHaptics?: { impact: typeof impact } }
      ).__codexhostMobileHaptics = { impact };
      try {
        act(() => {
          h.chat.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 120, clientY: 300 }], 200));
        });
        const earlyMove = makeTouchEvent("touchmove", [{ clientX: 124, clientY: 301 }], 208);
        act(() => {
          h.chat.dispatchEvent(earlyMove);
        });
        expect(earlyMove.defaultPrevented).toBe(true);
        expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);

        const claimMove = makeTouchEvent("touchmove", [{ clientX: 129, clientY: 302 }], 216);
        act(() => {
          h.chat.dispatchEvent(claimMove);
        });
        expect(claimMove.defaultPrevented).toBe(true);
        // 9px travel minus 8px deadzone starts smoothly at 1px instead of jumping to 9px.
        expect(h.stage.style.transform).toContain("translate3d(1px, 0, 0)");

        act(() => {
          h.chat.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 300, clientY: 306 }], 248));
          h.chat.dispatchEvent(
            makeTouchEvent("touchend", [], 260, [{ clientX: 310, clientY: 306 }]),
          );
        });
        expect(h.onOpenChange).toHaveBeenCalledWith(true);
        expect(impact).toHaveBeenCalledWith("light");
        expect(h.activeNonPassiveTouchMoves.size).toBe(0);
      } finally {
        delete (window as unknown as { __codexhostMobileHaptics?: unknown })
          .__codexhostMobileHaptics;
      }
    });
  });

  it("allows left-edge swipes to start over buttons and paints touch moves synchronously", () => {
    withSyncRaf(() => {
      const h = renderHarness(false);
      const btn = document.createElement("button");
      h.chat.append(btn);

      // Mid-page button stays protected, while left-edge (x <= 28) passes through cleanly.
      act(() => {
        btn.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 140, clientY: 200 }], 100));
        btn.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 240, clientY: 200 }], 130));
        btn.dispatchEvent(makeTouchEvent("touchend", [], 150, [{ clientX: 280, clientY: 200 }]));
      });
      expect(h.onOpenChange).not.toHaveBeenCalled();

      act(() => {
        btn.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 14, clientY: 200 }], 200));
        btn.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 20, clientY: 203 }], 212));
        btn.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 220, clientY: 210 }], 244));
        btn.dispatchEvent(makeTouchEvent("touchend", [], 260, [{ clientX: 240, clientY: 210 }]));
      });
      expect(h.onOpenChange).toHaveBeenCalledWith(true);
    });

    // Touch move paints synchronously without waiting for an extra requestAnimationFrame hop.
    const queuedRaf: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queuedRaf.push(cb);
      return queuedRaf.length;
    }) as typeof requestAnimationFrame;
    try {
      const h = renderHarness(false);
      act(() => {
        h.chat.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 120, clientY: 300 }], 300));
        h.chat.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 148, clientY: 302 }], 316));
      });
      expect(h.stage.style.transform).toContain("translate3d(20px, 0, 0) scale(");
      expect(queuedRaf).toHaveLength(0);
      act(() => {
        h.chat.dispatchEvent(makeTouchEvent("touchend", [], 332, [{ clientX: 148, clientY: 302 }]));
      });
    } finally {
      globalThis.requestAnimationFrame = origRaf;
    }
  });

  it("keeps the speed of the finger, and of an interrupted slide, in the next one", () => {
    withSyncRaf(() => {
      const h = renderHarness(false);
      const leadPx = ({ keyframes }: FakeAnimation) =>
        translateX(keyframes[1]!.transform) - translateX(keyframes[0]!.transform);

      act(() => {
        h.chat.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 120, clientY: 300 }], 0));
        h.chat.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 138, clientY: 300 }], 16));
        h.chat.dispatchEvent(makeTouchEvent("touchmove", [{ clientX: 158, clientY: 300 }], 32));
        h.chat.dispatchEvent(makeTouchEvent("touchend", [], 48, [{ clientX: 178, clientY: 300 }]));
      });
      const release = h.stageAnimate.created[0]!;
      expect(leadPx(release)).toBeGreaterThan(18);

      // The owner repeats the released state back; that must not restart the slide from rest.
      h.rerender(true);
      expect(h.stageAnimate.created).toHaveLength(1);

      // Reversing on the way keeps going for a moment before it turns around.
      playTo(release, 3);
      h.rerender(false);
      const reversed = h.stageAnimate.created[1]!;
      expect(reversed.keyframes[0]!.transform).toBe(release.keyframes[3]!.transform);
      expect(leadPx(reversed)).toBeGreaterThan(0);
    });
  });

  it("closes from a flat left swipe on a row and resists past the open end", () => {
    const h = renderHarness(true);
    const row = document.createElement("button");
    h.drawer.prepend(row);
    const swipe = (moves: [number, number][], prevent = false) => {
      act(() => {
        row.dispatchEvent(makeTouchEvent("touchstart", [{ clientX: 200, clientY: 300 }], 0));
        for (const [index, [clientX, clientY]] of moves.entries()) {
          const move = makeTouchEvent("touchmove", [{ clientX, clientY }], 16 * (index + 1));
          if (prevent) move.preventDefault();
          row.dispatchEvent(move);
        }
      });
    };
    const lift = (clientX: number) =>
      act(() => {
        row.dispatchEvent(makeTouchEvent("touchend", [], 400, [{ clientX, clientY: 300 }]));
      });
    const atRest = "translate3d(316px, 0, 0) scale(0.955)";

    // Steep moves scroll, rightward moves stay with the row, a dragged row keeps its finger.
    swipe([[180, 320]]);
    expect(h.stage.style.transform).toBe(atRest);
    lift(180);
    swipe([[230, 300]]);
    expect(h.stage.style.transform).toBe(atRest);
    lift(230);
    swipe([[120, 300]], true);
    expect(h.stage.style.transform).toBe(atRest);
    lift(120);

    swipe([
      [180, 302],
      [92, 302],
    ]);
    expect(h.stage.style.transform).toContain("translate3d(216px, 0, 0)");
    lift(20);
    expect(h.onOpenChange).toHaveBeenCalledWith(false);

    // Dragging the card outwards moves it less than the finger, and it comes back on release.
    const pushed = renderHarness(true);
    act(() => {
      pushed.backdrop.dispatchEvent(
        makeTouchEvent("touchstart", [{ clientX: 330, clientY: 300 }], 500),
      );
      pushed.backdrop.dispatchEvent(
        makeTouchEvent("touchmove", [{ clientX: 388, clientY: 300 }], 516),
      );
    });
    const offset = translateX(pushed.stage.style.transform) - 316;
    expect(offset).toBeGreaterThan(15);
    expect(offset).toBeLessThan(50);
    expect(pushed.drawer.style.transform).toBe("translate3d(0px, 0, 0)");
  });

  it("keeps a closed drawer hidden without ghost closing animation when phone drawer width grows (360 -> 466)", () => {
    const callbacks: ResizeObserverCallback[] = [];
    const origResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class CapturingResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      let drawerWidth = 292;
      const h = renderHarness(false);
      Object.defineProperty(h.drawer, "offsetWidth", {
        configurable: true,
        get: () => drawerWidth,
      });
      const drawerAnim = createAnimationSpy();
      const stageAnim = createAnimationSpy();
      const maskAnim = createAnimationSpy();
      h.drawer.animate = drawerAnim.fn as unknown as HTMLElement["animate"];
      h.stage.animate = stageAnim.fn as unknown as HTMLElement["animate"];
      h.backdrop.animate = maskAnim.fn as unknown as HTMLElement["animate"];

      expect(h.drawer.style.visibility).toBe("hidden");
      expect(h.drawer.inert).toBe(true);
      expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);

      // Simulate phone viewport growing from 360px (drawer 292px) to 466px (drawer 316px).
      drawerWidth = 316;
      act(() => {
        for (const cb of callbacks) cb([], {} as ResizeObserver);
      });

      expect(drawerAnim.fn).not.toHaveBeenCalled();
      expect(stageAnim.fn).not.toHaveBeenCalled();
      expect(h.drawer.style.visibility).toBe("hidden");
      expect(h.drawer.inert).toBe(true);
      expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    } finally {
      globalThis.ResizeObserver = origResizeObserver;
    }
  });
});
