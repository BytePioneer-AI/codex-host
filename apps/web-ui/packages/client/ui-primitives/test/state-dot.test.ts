// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateDot } from "../src/StateDot.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("StateDot", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  it("wraps the ongoing spinner SVG in an HTML span so transform rotation runs on the compositor thread", async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    await act(async () => {
      root.render(
        createElement(StateDot, {
          state: "ongoing",
          size: 18,
          inheritColor: true,
          className: "custom-spinner",
        }),
      );
    });

    const spinner = host.querySelector<HTMLElement>("[data-state='ongoing']");
    expect(spinner).not.toBeNull();
    expect(spinner?.tagName).toBe("SPAN");
    expect(spinner?.classList.contains("custom-spinner")).toBe(true);
    expect(spinner?.hasAttribute("data-inherit-color")).toBe(true);
    expect(spinner?.style.width).toBe("18px");
    expect(spinner?.style.height).toBe("18px");

    const svg = spinner?.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("width")).toBe("18");
    expect(svg?.getAttribute("height")).toBe("18");
    expect(svg?.style.width).toBe("100%");
    expect(svg?.style.height).toBe("100%");
    expect(svg?.querySelectorAll("circle")).toHaveLength(2);

    const mockAnim = { startTime: 42 };
    const getAnimations = vi.fn(() => [mockAnim] as unknown as Animation[]);
    Object.defineProperty(spinner, "getAnimations", {
      value: getAnimations,
      configurable: true,
    });

    // Deferred rAF pins startTime to 0 using subtree animation lookup.
    expect(rafCallbacks).toHaveLength(1);
    rafCallbacks[0]!(16);
    expect(getAnimations).toHaveBeenCalledWith({ subtree: true });
    expect(mockAnim.startTime).toBe(0);

    // Subsequent animationstart events re-pin the animation phase.
    mockAnim.startTime = 99;
    spinner!.dispatchEvent(new Event("animationstart"));
    expect(mockAnim.startTime).toBe(0);
  });
});
