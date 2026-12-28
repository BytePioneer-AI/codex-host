// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlidingListHighlight } from "../src/SlidingListHighlight.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function rect(top: number, height: number): DOMRect {
  return {
    left: 0,
    top,
    right: 200,
    bottom: top + height,
    width: 200,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function dispatchPointer(
  target: Element,
  type: "pointerover" | "pointermove" | "pointerout",
  init: MouseEventInit = {},
) {
  const event = new MouseEvent(type, { bubbles: true, ...init });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  target.dispatchEvent(event);
}

describe("SlidingListHighlight", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountList(props: { disabled?: boolean; inactive?: boolean } = {}) {
    act(() => {
      root.render(
        createElement(SlidingListHighlight, {
          id: "list",
          ...props,
          children: [
            createElement(
              "div",
              { key: "g1", "data-testid": "group-1" },
              createElement(
                "button",
                { type: "button", "data-slide-item": "", "data-testid": "row-1" },
                createElement("span", { "data-testid": "row-1-label" }, "General"),
              ),
            ),
            createElement("div", { key: "gl", "data-testid": "group-label" }, "Workspace"),
            createElement(
              "div",
              { key: "g2", "data-testid": "group-2" },
              createElement(
                "button",
                { type: "button", "data-slide-item": "", "data-testid": "row-2" },
                createElement("span", { "data-testid": "row-2-label" }, "Connections"),
              ),
            ),
          ],
        }),
      );
    });

    const container = host.querySelector<HTMLDivElement>("#list")!;
    const indicator = container.firstElementChild as HTMLSpanElement;
    const row1 = host.querySelector<HTMLButtonElement>('[data-testid="row-1"]')!;
    const row1Label = host.querySelector<HTMLSpanElement>('[data-testid="row-1-label"]')!;
    const groupLabel = host.querySelector<HTMLDivElement>('[data-testid="group-label"]')!;
    const row2 = host.querySelector<HTMLButtonElement>('[data-testid="row-2"]')!;

    const containerRectSpy = vi
      .spyOn(container, "getBoundingClientRect")
      .mockReturnValue(rect(100, 300));
    const row1RectSpy = vi.spyOn(row1, "getBoundingClientRect").mockReturnValue(rect(110, 32));
    const row2RectSpy = vi.spyOn(row2, "getBoundingClientRect").mockReturnValue(rect(180, 32));

    const offsetWidthSpy = vi.fn(() => 200);
    Object.defineProperty(indicator, "offsetWidth", {
      configurable: true,
      get: offsetWidthSpy,
    });

    return {
      container,
      indicator,
      row1,
      row1Label,
      groupLabel,
      row2,
      containerRectSpy,
      row1RectSpy,
      row2RectSpy,
      offsetWidthSpy,
    };
  }

  it("glides smoothly across inter-row gaps and group headers within the grace window without hiding or forcing cold-start reflow", () => {
    const { container, indicator, row1, groupLabel, row2, offsetWidthSpy } = mountList();

    act(() => {
      dispatchPointer(row1, "pointerover");
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(true);
    expect(indicator.style.opacity).toBe("1");
    expect(indicator.style.transform).toBe("translate3d(0, 10px, 0)");
    expect(indicator.style.height).toBe("32px");
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);

    // Crossing onto a group header or inter-row gap holds the pill during the grace period.
    act(() => {
      dispatchPointer(groupLabel, "pointerover");
      dispatchPointer(groupLabel, "pointermove");
      vi.advanceTimersByTime(60);
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(true);
    expect(indicator.style.opacity).toBe("1");

    // Entering the next row within the grace window glides from the current state without a cold-start reset.
    act(() => {
      dispatchPointer(row2, "pointerover");
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(true);
    expect(indicator.style.opacity).toBe("1");
    expect(indicator.style.transform).toBe("translate3d(0, 80px, 0)");
    expect(offsetWidthSpy).toHaveBeenCalledTimes(1);

    // Pending grace timer was cancelled upon entering row 2.
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(true);
    expect(indicator.style.opacity).toBe("1");
  });

  it("hides after the grace period when lingering in non-row space and hides immediately on pointerleave", () => {
    const { container, indicator, row1, groupLabel } = mountList();

    act(() => {
      dispatchPointer(row1, "pointerover");
      dispatchPointer(groupLabel, "pointerover");
      vi.advanceTimersByTime(89);
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(true);
    expect(indicator.style.opacity).toBe("1");

    // Repeated moves in whitespace do not extend the grace timer.
    act(() => {
      dispatchPointer(groupLabel, "pointermove");
      vi.advanceTimersByTime(1);
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(false);
    expect(indicator.style.opacity).toBe("0");

    // Leaving the container hides immediately without waiting for the grace timer.
    act(() => {
      dispatchPointer(row1, "pointerover");
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(true);
    expect(indicator.style.opacity).toBe("1");

    act(() => {
      dispatchPointer(groupLabel, "pointerover");
      dispatchPointer(container, "pointerout", { relatedTarget: document.body });
    });
    expect(container.hasAttribute("data-highlight-active")).toBe(false);
    expect(indicator.style.opacity).toBe("0");
  });

  it("short-circuits layout measurement during repeated pointermove events within the same row", () => {
    const { row1, row1Label, groupLabel, row2, containerRectSpy, row1RectSpy, row2RectSpy } =
      mountList();

    act(() => {
      dispatchPointer(row1, "pointerover");
    });
    expect(containerRectSpy).toHaveBeenCalledTimes(1);
    expect(row1RectSpy).toHaveBeenCalledTimes(1);

    act(() => {
      for (let i = 0; i < 6; i += 1) {
        dispatchPointer(row1, "pointermove");
        dispatchPointer(row1Label, "pointermove");
      }
      dispatchPointer(row1Label, "pointerover");
    });
    expect(containerRectSpy).toHaveBeenCalledTimes(1);
    expect(row1RectSpy).toHaveBeenCalledTimes(1);

    // Briefly grazing a gap and returning to the same row also avoids re-measuring.
    act(() => {
      dispatchPointer(groupLabel, "pointerover");
      vi.advanceTimersByTime(30);
      dispatchPointer(row1, "pointerover");
      vi.advanceTimersByTime(100);
    });
    expect(containerRectSpy).toHaveBeenCalledTimes(1);
    expect(row1RectSpy).toHaveBeenCalledTimes(1);

    // Moving to a different row measures the new row once.
    act(() => {
      dispatchPointer(row2, "pointerover");
      dispatchPointer(row2, "pointermove");
    });
    expect(containerRectSpy).toHaveBeenCalledTimes(2);
    expect(row2RectSpy).toHaveBeenCalledTimes(1);
  });
});
