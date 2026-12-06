// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindPhoneRightbarMotion } from "../src/client/phone-rightbar-motion.ts";
import { isPhoneSidebarGestureTarget } from "../src/client/phone-sidebar-swipe.ts";

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeTouchEvent(
  type: "touchstart" | "touchmove" | "touchend",
  target: EventTarget,
  x: number,
  y: number,
  timeStamp: number,
): TouchEvent {
  const touch = { identifier: 1, clientX: x, clientY: y, target } as unknown as Touch;
  const touches = type === "touchend" ? [] : [touch];
  const event = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperties(event, {
    touches: { value: touches },
    changedTouches: { value: [touch] },
    timeStamp: { value: timeStamp },
  });
  return event;
}

describe("mobile sidebar swipe performance and invariants", () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    document.body.innerHTML = "";
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.ResizeObserver = originalResizeObserver;
    window.matchMedia = originalMatchMedia;
    document.body.innerHTML = "";
  });

  it("skips getComputedStyle on non-overflowing ancestors while still guarding horizontal scrollers and inert regions", () => {
    const frame = document.createElement("div");
    const wrapper = document.createElement("div");
    const scroller = document.createElement("div");
    const text = document.createElement("span");
    scroller.append(text);
    wrapper.append(scroller);
    frame.append(wrapper);
    document.body.append(frame);

    const styleSpy = vi.spyOn(window, "getComputedStyle");
    expect(isPhoneSidebarGestureTarget(frame, text)).toBe(true);
    expect(styleSpy).not.toHaveBeenCalled();

    Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 600 });
    Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 300 });
    scroller.style.overflowX = "auto";
    expect(isPhoneSidebarGestureTarget(frame, text)).toBe(false);
    expect(styleSpy).toHaveBeenCalledTimes(1);

    // Inert container with a protected input under the pointer must still block gestures.
    const panel = document.createElement("div");
    const inertBox = document.createElement("div");
    inertBox.setAttribute("inert", "");
    const filler = document.createElement("div");
    const input = document.createElement("input");
    inertBox.append(filler, input);
    panel.append(inertBox);
    frame.append(panel);

    const rect = { left: 10, right: 110, top: 10, bottom: 50, width: 100, height: 40 } as DOMRect;
    inertBox.getBoundingClientRect = vi.fn(() => rect);
    input.getBoundingClientRect = vi.fn(() => rect);
    const fillerRectSpy = vi.fn(() => rect);
    filler.getBoundingClientRect = fillerRectSpy;

    expect(isPhoneSidebarGestureTarget(frame, panel, true, { x: 50, y: 30 })).toBe(false);
    expect(fillerRectSpy).not.toHaveBeenCalled();
  });

  it("avoids per-touchmove layout/DOM scans while still cancelling when a modal opens mid-swipe", async () => {
    const frame = document.createElement("div");
    frame.setAttribute("data-phone", "");
    frame.setAttribute("data-sidebar-collapsed", "");
    const content = document.createElement("div");
    const panel = document.createElement("div");
    frame.append(content, panel);
    document.body.append(frame);

    const frameRectSpy = vi.fn(
      () => ({ width: 390, height: 844, left: 0, right: 390, top: 0, bottom: 844 }) as DOMRect,
    );
    frame.getBoundingClientRect = frameRectSpy;
    Object.defineProperty(panel, "offsetWidth", { configurable: true, value: 390 });

    const painted: Array<{ offset: number | null; visible: boolean }> = [];
    const onExpandedChange = vi.fn();
    const binding = bindPhoneRightbarMotion(frame, {
      element: panel,
      expanded: false,
      onExpandedChange,
      paint: (offset, visible) => {
        painted.push({ offset, visible });
      },
    });

    const querySpy = vi.spyOn(document, "querySelector");
    frameRectSpy.mockClear();
    querySpy.mockClear();

    content.dispatchEvent(makeTouchEvent("touchstart", content, 360, 200, 100));
    expect(frameRectSpy).toHaveBeenCalledTimes(1);
    expect(querySpy).toHaveBeenCalledTimes(1);

    frameRectSpy.mockClear();
    querySpy.mockClear();

    for (let i = 1; i <= 20; i++) {
      content.dispatchEvent(makeTouchEvent("touchmove", content, 360 - i * 10, 200, 100 + i * 8));
    }
    expect(frameRectSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
    expect(painted.at(-1)?.visible).toBe(true);
    expect((painted.at(-1)?.offset ?? 390) < 390).toBe(true);

    // Opening a modal mid-gesture must still cancel the drag immediately.
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    await Promise.resolve();

    content.dispatchEvent(makeTouchEvent("touchend", content, 100, 200, 300));
    expect(onExpandedChange).not.toHaveBeenCalled();
    expect(painted.at(-1)).toEqual({ offset: 390, visible: false });

    binding.dispose();
    expect(painted.at(-1)).toEqual({ offset: null, visible: false });
  });
});
