// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BottomSheet } from "../src/BottomSheet.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("BottomSheet", () => {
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
    document.body.style.overflow = "";
    document.body.style.overscrollBehavior = "";
    vi.restoreAllMocks();
  });

  it("portals a modal dialog, locks background scroll, and closes on scrim click or Escape", async () => {
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          BottomSheet,
          { open: true, onClose, title: "Group controls", dataSheet: "test-sheet" },
          createElement("button", { type: "button" }, "Action"),
        ),
      );
    });

    const dialog = document.body.querySelector<HTMLElement>(
      '[role="dialog"][aria-modal="true"][data-bottom-sheet="test-sheet"]',
    );
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute("aria-label")).toBe("Group controls");
    expect(document.body.style.overflow).toBe("hidden");

    const scrim = document.body.querySelector<HTMLElement>("[data-bottom-sheet-scrim]");
    expect(scrim).not.toBeNull();
    await act(async () => {
      scrim?.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.render(
        createElement(
          BottomSheet,
          { open: false, onClose, title: "Group controls", dataSheet: "test-sheet" },
          createElement("button", { type: "button" }, "Action"),
        ),
      );
    });

    expect(document.body.style.overflow).toBe("");
    expect(document.body.querySelector('[data-bottom-sheet="test-sheet"]')).toBeNull();
  });

  it("updates sheet transform imperatively during handle drag without re-rendering children and resets on release", async () => {
    const onClose = vi.fn();
    let childRenderCount = 0;
    function CountingChild() {
      childRenderCount += 1;
      return createElement("div", null, "Body");
    }

    await act(async () => {
      root.render(
        createElement(
          BottomSheet,
          { open: true, onClose, title: "Draggable", dataSheet: "drag-sheet" },
          createElement(CountingChild),
        ),
      );
    });

    const sheet = document.body.querySelector<HTMLElement>('[data-bottom-sheet="drag-sheet"]')!;
    const handle = sheet.firstElementChild as HTMLElement;
    expect(handle).not.toBeNull();
    const initialRenders = childRenderCount;

    await act(async () => {
      handle.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientY: 100, button: 0 }),
      );
      handle.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientY: 140 }));
    });
    expect(sheet.style.transform).toBe("translateY(40px)");
    expect(childRenderCount).toBe(initialRenders);

    // Releasing below threshold clears inline transform without closing.
    await act(async () => {
      handle.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientY: 140 }));
    });
    expect(sheet.style.transform).toBe("");
    expect(onClose).not.toHaveBeenCalled();

    // Dragging past threshold (>= 64px) clears inline transform and triggers onClose.
    await act(async () => {
      handle.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientY: 100, button: 0 }),
      );
      handle.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientY: 190 }));
      handle.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientY: 190 }));
    });
    expect(sheet.style.transform).toBe("");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
