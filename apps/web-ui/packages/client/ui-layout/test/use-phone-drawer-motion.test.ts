// @vitest-environment jsdom

import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePhoneDrawerMotion } from "../src/client/use-phone-drawer-motion.ts";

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
    let frameEl: HTMLDivElement | null = null;
    let drawerEl: HTMLDivElement | null = null;
    let stageEl: HTMLDivElement | null = null;
    let backdropEl: HTMLButtonElement | null = null;
    const drawerAnimate = createAnimationSpy();
    const stageAnimate = createAnimationSpy();
    const backdropAnimate = createAnimationSpy();

    function Harness({ open, isEnabled }: { open: boolean; isEnabled: boolean }) {
      const frameRef = useRef<HTMLDivElement | null>(null);
      const drawerRef = useRef<HTMLDivElement | null>(null);
      const stageRef = useRef<HTMLDivElement | null>(null);
      const backdropRef = useRef<HTMLButtonElement | null>(null);

      latestPresent = usePhoneDrawerMotion(
        frameRef,
        drawerRef,
        stageRef,
        backdropRef,
        isEnabled,
        open,
        onOpenChange,
      );

      return createElement(
        "div",
        {
          ref: (node: HTMLDivElement | null) => {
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
          },
          createElement("div", { "data-phone-drawer-edge": "" }),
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
      get frame() {
        return frameEl!;
      },
      get drawer() {
        return drawerEl!;
      },
      get stage() {
        return stageEl!;
      },
      get backdrop() {
        return backdropEl!;
      },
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
    expect(h.drawer.style.transform).toBe("translate3d(0px, 0, 0) scale(1)");
    expect(h.drawer.style.opacity).toBe("1");
    expect(h.drawer.inert).toBe(false);
    expect(h.stageAnimate.created).toHaveLength(1);
    expect(h.drawerAnimate.created).toHaveLength(1);
    expect(h.backdropAnimate.created).toHaveLength(1);

    act(() => {
      h.stageAnimate.created[0]!.onfinish?.();
    });

    // Closing immediately makes drawer inert and backdrop non-interactive while keeping stage chrome during slide.
    h.rerender(false);
    expect(h.drawer.inert).toBe(true);
    expect(h.backdrop.style.pointerEvents).toBe("none");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(true);
    expect(h.stageAnimate.created).toHaveLength(2);

    // Once the close animation finishes, stage transform and active chrome clear completely.
    act(() => {
      h.stageAnimate.created[1]!.onfinish?.();
    });
    expect(h.present).toBe(false);
    expect(h.stage.style.transform).toBe("");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(false);
    expect(h.drawer.style.visibility).toBe("hidden");
    expect(h.drawer.style.opacity).toBe("0");
    expect(h.drawer.style.transform).toBe("translate3d(-110%, 0, 0)");
    expect(h.backdrop.style.visibility).toBe("hidden");
  });

  it("respects prefers-reduced-motion without launching WAAPI animations", () => {
    reducedMotion = true;
    const h = renderHarness(false);

    h.rerender(true);
    expect(h.stageAnimate.created).toHaveLength(0);
    expect(h.drawerAnimate.created).toHaveLength(0);
    expect(h.stage.style.transform).toBe("translate3d(316px, 0, 0) scale(0.955)");
    expect(h.stage.hasAttribute("data-phone-stage-active")).toBe(true);

    h.rerender(false);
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
});
