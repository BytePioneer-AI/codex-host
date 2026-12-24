// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  OFFSCREEN_ANIMATION_ATTRIBUTE,
  REDUCED_MOTION_ATTRIBUTE,
  isReducedMotionActive,
  observeOffscreenAnimation,
} from "../src/offscreen-animation.ts";

describe("observeOffscreenAnimation and isReducedMotionActive (#2662)", () => {
  const originalIO = window.IntersectionObserver;

  afterEach(() => {
    window.IntersectionObserver = originalIO;
    document.documentElement.removeAttribute(REDUCED_MOTION_ATTRIBUTE);
    document.body.innerHTML = "";
  });

  it("marks elements with data-dsh-offscreen when outside viewport and clears on reentry/unmount", () => {
    let ioCallback: IntersectionObserverCallback | null = null;
    const observed = new Set<Element>();

    class FakeIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {
        observed.clear();
      }
      takeRecords() {
        return [];
      }
    }

    window.IntersectionObserver =
      FakeIntersectionObserver as unknown as typeof window.IntersectionObserver;

    const el = document.createElement("span");
    document.body.append(el);
    const changes: boolean[] = [];
    const dispose = observeOffscreenAnimation(el, (visible) => changes.push(visible));

    expect(observed.has(el)).toBe(true);
    expect(el.hasAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE)).toBe(false);

    ioCallback?.(
      [{ target: el, isIntersecting: false } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(el.getAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE)).toBe("true");
    expect(changes).toEqual([false]);

    ioCallback?.(
      [{ target: el, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(el.hasAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE)).toBe(false);
    expect(changes).toEqual([false, true]);

    ioCallback?.(
      [{ target: el, isIntersecting: false } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    expect(el.getAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE)).toBe("true");

    dispose?.();
    expect(observed.has(el)).toBe(false);
    expect(el.hasAttribute(OFFSCREEN_ANIMATION_ATTRIBUTE)).toBe(false);
  });

  it("detects in-app reduced motion via root attribute without requiring OS reduced motion", () => {
    expect(isReducedMotionActive()).toBe(false);
    document.documentElement.setAttribute(REDUCED_MOTION_ATTRIBUTE, "");
    expect(isReducedMotionActive()).toBe(true);
    document.documentElement.removeAttribute(REDUCED_MOTION_ATTRIBUTE);
    expect(isReducedMotionActive()).toBe(false);
  });
});
