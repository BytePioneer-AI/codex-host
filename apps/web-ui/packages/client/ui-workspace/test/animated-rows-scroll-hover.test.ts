// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnimatedRows } from "../src/client/rows/AnimatedRows.tsx";
import { markScrollContainerScrolling } from "../src/client/rows/sidebar-hover.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRect(box: { left: number; top: number; right: number; bottom: number }): DOMRect {
  return {
    ...box,
    x: box.left,
    y: box.top,
    width: box.right - box.left,
    height: box.bottom - box.top,
    toJSON: () => box,
  } as DOMRect;
}

function makePointerEvent(
  type: string,
  init: { clientX?: number; clientY?: number; pointerType?: string; buttons?: number } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    buttons: init.buttons ?? 0,
  });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "mouse" });
  return event;
}

describe("AnimatedRows scroll and hover behavior", () => {
  let host: HTMLDivElement;
  let root: Root;
  let rafQueue: Array<{ id: number; cb: FrameRequestCallback }>;
  let nextRafId: number;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;
  const originalElementFromPoint = document.elementFromPoint;

  const flushRaf = (): void => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const item of batch) {
      item.cb(performance.now());
    }
  };

  beforeEach(() => {
    vi.useFakeTimers();
    rafQueue = [];
    nextRafId = 1;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback): number => {
      const id = nextRafId;
      nextRafId += 1;
      rafQueue.push({ id, cb });
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number): void => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    }) as typeof cancelAnimationFrame;

    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
    if (originalElementFromPoint === undefined) {
      Reflect.deleteProperty(document, "elementFromPoint");
    } else {
      document.elementFromPoint = originalElementFromPoint;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountRows(onScroll?: (event: React.UIEvent<HTMLDivElement>) => void) {
    const rowKeys = ["session:a", "session:b", "session:c"];
    act(() => {
      root.render(
        createElement(
          AnimatedRows,
          {
            className: "sidebar-list",
            label: "Sessions",
            rowKeys,
            ready: true,
            resetKey: "default",
            onScroll,
          },
          rowKeys.map((key) =>
            createElement(
              "div",
              { key, className: "session-row", "data-row-key": key, tabIndex: -1 },
              key,
            ),
          ),
        ),
      );
    });

    const list = host.querySelector<HTMLDivElement>('[role="tree"]')!;
    const content = list.firstElementChild as HTMLDivElement;
    const pill = content.firstElementChild as HTMLDivElement;
    const rows = Array.from(list.querySelectorAll<HTMLDivElement>("[data-row-key]"));
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(
      makeRect({ left: 0, top: 0, right: 260, bottom: 400 }),
    );
    vi.spyOn(content, "getBoundingClientRect").mockReturnValue(
      makeRect({ left: 0, top: 0, right: 260, bottom: 400 }),
    );
    rows.forEach((row, index) => {
      const top = index * 32;
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(
        makeRect({ left: 8, top, right: 248, bottom: top + 30 }),
      );
    });
    // Flush mount-time tab-stop rAF so tests measure only interaction frames.
    act(() => {
      flushRaf();
    });
    return { list, content, pill, rows };
  }

  it("coalesces rapid pointer sweeps to one frame, caches borderRadius by class, and reads geometry before writing data-hovered", () => {
    const { list, pill, rows } = mountRows();
    const [rowA, rowB, rowC] = rows as [HTMLDivElement, HTMLDivElement, HTMLDivElement];

    const computedStyleSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockReturnValue({ borderRadius: "10px" } as CSSStyleDeclaration);

    // Three pointermove events across different rows within the same frame.
    act(() => {
      rowA.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 12 }));
      rowB.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 44 }));
      rowC.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 76 }));
    });
    expect(rafQueue).toHaveLength(1);
    expect(rowC.dataset.hovered).toBeUndefined();

    act(() => {
      flushRaf();
    });
    expect(rowA.dataset.hovered).toBeUndefined();
    expect(rowB.dataset.hovered).toBeUndefined();
    expect(rowC.dataset.hovered).toBe("true");
    expect(list.dataset.glideActive).toBe("true");
    expect(pill.dataset.visible).toBe("true");
    expect(pill.style.getPropertyValue("--row-glide-y")).toBe("64px");
    expect(pill.style.getPropertyValue("--row-glide-radius")).toBe("10px");
    expect(computedStyleSpy).toHaveBeenCalledTimes(1);

    // Gliding to rowA must read geometry before writing rowA.dataset.hovered,
    // and reuse the cached borderRadius for the shared className.
    let hoveredDuringRectRead: string | undefined = "not-called";
    vi.spyOn(rowA, "getBoundingClientRect").mockImplementation(() => {
      hoveredDuringRectRead = rowA.dataset.hovered;
      return makeRect({ left: 8, top: 0, right: 248, bottom: 30 });
    });

    act(() => {
      rowA.dispatchEvent(makePointerEvent("pointermove", { clientX: 80, clientY: 12 }));
      flushRaf();
    });
    expect(hoveredDuringRectRead).toBeUndefined();
    expect(rowA.dataset.hovered).toBe("true");
    expect(rowC.dataset.hovered).toBeUndefined();
    expect(computedStyleSpy).toHaveBeenCalledTimes(1);
  });

  it("hides pointer hover during active scroll without per-frame elementFromPoint and re-syncs once scroll settles", () => {
    let scrollTimer: number | undefined;
    const { list, pill, rows } = mountRows(({ currentTarget }) => {
      scrollTimer = markScrollContainerScrolling(currentTarget, scrollTimer);
    });
    const [rowA, , rowC] = rows as [HTMLDivElement, HTMLDivElement, HTMLDivElement];

    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      borderRadius: "10px",
    } as CSSStyleDeclaration);
    const elementFromPoint = vi.fn(() => rowC);
    document.elementFromPoint = elementFromPoint;

    // Hover rowA first.
    act(() => {
      rowA.dispatchEvent(makePointerEvent("pointermove", { clientX: 100, clientY: 15 }));
      flushRaf();
    });
    expect(rowA.dataset.hovered).toBe("true");
    expect(list.dataset.glideActive).toBe("true");

    const observer = new MutationObserver(() => {});
    observer.observe(list, { attributes: true, attributeFilter: ["data-scrolling"] });

    // Simulate continuous wheel scrolling (10 scroll events spaced 30ms apart).
    for (let i = 0; i < 10; i += 1) {
      act(() => {
        list.dispatchEvent(new Event("scroll"));
      });
      // Synthetic stationary pointermove during scroll must not re-trigger hover.
      act(() => {
        rowA.dispatchEvent(makePointerEvent("pointermove", { clientX: 100, clientY: 15 }));
      });
      if (i < 9) {
        act(() => {
          vi.advanceTimersByTime(30);
        });
      }
    }

    const scrollingMutations = observer.takeRecords();
    observer.disconnect();

    // Hover is cleanly hidden during scroll, zero hit-testing occurred mid-scroll,
    // and data-scrolling was only written once despite 10 scroll events.
    expect(rowA.dataset.hovered).toBeUndefined();
    expect(list.dataset.glideActive).toBeUndefined();
    expect(pill.dataset.visible).toBeUndefined();
    expect(elementFromPoint).not.toHaveBeenCalled();
    expect(scrollingMutations).toHaveLength(1);
    expect(list.dataset.scrolling).toBe("true");

    // After scroll settles (120ms), hover re-syncs once to rowC under the stationary pointer.
    act(() => {
      vi.advanceTimersByTime(120);
    });
    expect(elementFromPoint).toHaveBeenCalledTimes(1);
    expect(elementFromPoint).toHaveBeenCalledWith(100, 15);
    expect(rowC.dataset.hovered).toBe("true");
    expect(list.dataset.glideActive).toBe("true");
    expect(pill.dataset.visible).toBe("true");
    expect(pill.style.getPropertyValue("--row-glide-y")).toBe("64px");

    // data-scrolling clears after the 900ms idle timeout.
    act(() => {
      vi.advanceTimersByTime(780);
    });
    expect(list.dataset.scrolling).toBeUndefined();
  });

  it("cancels the scroll-settle delay when the user actively moves the pointer to a new coordinate", () => {
    const { rows, list } = mountRows();
    const [rowA, rowB, rowC] = rows as [HTMLDivElement, HTMLDivElement, HTMLDivElement];

    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      borderRadius: "10px",
    } as CSSStyleDeclaration);
    const elementFromPoint = vi.fn(() => rowC);
    document.elementFromPoint = elementFromPoint;

    act(() => {
      rowA.dispatchEvent(makePointerEvent("pointermove", { clientX: 100, clientY: 15 }));
      flushRaf();
      list.dispatchEvent(new Event("scroll"));
    });
    expect(rowA.dataset.hovered).toBeUndefined();

    // User immediately moves pointer to rowB at new coordinates before 120ms elapses.
    act(() => {
      vi.advanceTimersByTime(20);
      rowB.dispatchEvent(makePointerEvent("pointermove", { clientX: 105, clientY: 44 }));
      flushRaf();
    });
    expect(rowB.dataset.hovered).toBe("true");
    expect(list.dataset.glideActive).toBe("true");

    // Advancing past the old scroll-settle window must not trigger a stale elementFromPoint sync.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(elementFromPoint).not.toHaveBeenCalled();
    expect(rowB.dataset.hovered).toBe("true");
  });

  it("preserves keyboard :focus-visible glide across scroll events", () => {
    const { list, pill, rows } = mountRows();
    const [rowA] = rows as [HTMLDivElement];

    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      borderRadius: "10px",
    } as CSSStyleDeclaration);
    const originalMatches = rowA.matches.bind(rowA);
    vi.spyOn(rowA, "matches").mockImplementation((selector: string) =>
      selector === ":focus-visible" ? true : originalMatches(selector),
    );

    act(() => {
      rowA.focus();
    });
    expect(list.dataset.glideActive).toBe("true");
    expect(pill.dataset.visible).toBe("true");
    expect(rowA.dataset.hovered).toBeUndefined();

    act(() => {
      list.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(200);
    });
    expect(list.dataset.glideActive).toBe("true");
    expect(pill.dataset.visible).toBe("true");
  });
});
