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

function makeTouchEvent(
  type: "touchstart" | "touchmove" | "touchend",
  target: EventTarget,
  clientX: number,
  clientY: number,
  timeStamp: number,
): TouchEvent {
  const touch = { identifier: 1, clientX, clientY, target } as unknown as Touch;
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(event, "touches", {
    configurable: true,
    value: type === "touchend" ? [] : [touch],
  });
  Object.defineProperty(event, "changedTouches", {
    configurable: true,
    value: [touch],
  });
  Object.defineProperty(event, "timeStamp", {
    configurable: true,
    value: timeStamp,
  });
  return event;
}

describe("bindPhoneRightbarMotion (symmetric push / reveal)", () => {
  let reducedMotion = false;
  let container: HTMLDivElement;

  beforeEach(() => {
    reducedMotion = false;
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

    const stage = document.createElement("div");
    stage.setAttribute("data-phone-stage", "");
    const chat = document.createElement("div");
    const backdrop = document.createElement("button");
    backdrop.type = "button";
    stage.append(chat, backdrop);

    const panel = document.createElement("div");
    Object.defineProperty(panel, "offsetWidth", { configurable: true, value: 332 });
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
    expect(f.paintCalls.at(-1)).toEqual({ offset: 332, visible: false });
    f.binding.dispose();
  });

  it("pushes stage left, animates rightbar targets with pure parallax + opacity, and clears stage on close", () => {
    const f = createFixture(false);

    f.binding.setExpanded(true);
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");
    expect(f.stage.style.transform).toBe("translate3d(-332px, 0, 0) scale(0.955)");
    expect(f.backdrop.style.visibility).toBe("visible");
    expect(f.backdrop.style.opacity).toBe("1");
    expect(f.stageAnimate.created).toHaveLength(1);
    expect(f.backdropAnimate.created).toHaveLength(1);
    expect(f.headerAnimate.created).toHaveLength(1);
    expect(f.dockAnimate.created).toHaveLength(1);
    // Header and dock body animate identically without per-element scale (zero seam).
    expect(f.headerAnimate.created[0]!.keyframes).toEqual([
      { transform: "translate3d(79.68px, 0, 0)", opacity: 0.25 },
      { transform: "translate3d(0px, 0, 0)", opacity: 1 },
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
    expect(f.paintCalls.at(-1)).toEqual({ offset: 332, visible: false });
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
    const f = createFixture(true);
    const rafOrig = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    try {
      // Swipe right starting on the exposed left peek (.phoneBackdrop).
      f.backdrop.dispatchEvent(makeTouchEvent("touchstart", f.backdrop, 20, 200, 100));
      f.frame.dispatchEvent(makeTouchEvent("touchmove", f.backdrop, 120, 202, 130));
      f.frame.dispatchEvent(makeTouchEvent("touchend", f.backdrop, 220, 202, 160));

      expect(f.onExpandedChange).toHaveBeenCalledWith(false);
      f.stageAnimate.created.at(-1)?.onfinish?.();
      expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);

      // Re-open, then swipe right starting on the rightbar surface itself.
      f.binding.setExpanded(true);
      f.stageAnimate.created.at(-1)?.onfinish?.();
      expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");

      f.onExpandedChange.mockClear();
      f.dockBody.dispatchEvent(makeTouchEvent("touchstart", f.dockBody, 140, 200, 300));
      f.frame.dispatchEvent(makeTouchEvent("touchmove", f.dockBody, 240, 202, 330));
      f.frame.dispatchEvent(makeTouchEvent("touchend", f.dockBody, 340, 202, 360));

      expect(f.onExpandedChange).toHaveBeenCalledWith(false);
      f.stageAnimate.created.at(-1)?.onfinish?.();
      expect(f.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    } finally {
      globalThis.requestAnimationFrame = rafOrig;
      f.binding.dispose();
    }
  });

  it("respects prefers-reduced-motion without launching WAAPI animations", () => {
    reducedMotion = true;
    const f = createFixture(false);

    f.binding.setExpanded(true);
    expect(f.stageAnimate.created).toHaveLength(0);
    expect(f.stage.getAttribute("data-phone-stage-active")).toBe("right");
    expect(f.stage.style.transform).toBe("translate3d(-332px, 0, 0) scale(0.955)");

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
    expect(f.stage.style.transform).toBe("translate3d(-332px, 0, 0) scale(0.955)");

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
});
