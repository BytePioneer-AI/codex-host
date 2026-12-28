// @vitest-environment jsdom
import { act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SelectionCommentCard, type SelectionCommentLabels } from "../src/SelectionCommentCard.tsx";

const LABELS: SelectionCommentLabels = {
  placeholder: "Add comment",
  submit: "Add",
  cancel: "Cancel",
  unavailable: "Unavailable",
};

describe("SelectionCommentCard dragging", () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    hostEl = document.createElement("div");
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
    Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    hostEl.remove();
    vi.restoreAllMocks();
  });

  it("drags the card by its header and clamps its position within the viewport", async () => {
    const fieldRef: RefObject<HTMLTextAreaElement | null> = { current: null };
    const onSubmit = vi.fn(() => true);
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        createElement(SelectionCommentCard, {
          excerpt: "Selected response text",
          labels: LABELS,
          fieldRef,
          below: false,
          style: {
            left: 500,
            top: 300,
            maxWidth: 1184,
            transform: "translateX(-100%) translateY(-100%) translateZ(0)",
          },
          onSubmit,
          onCancel,
        }),
      );
    });

    const card = document.querySelector<HTMLDivElement>("[data-selection-actions]");
    const handle = document.querySelector<HTMLDivElement>("[data-comment-drag-handle]");
    expect(card).not.toBeNull();
    expect(handle).not.toBeNull();

    vi.spyOn(card!, "getBoundingClientRect").mockReturnValue({
      left: 156,
      top: 196,
      right: 500,
      bottom: 300,
      width: 344,
      height: 104,
      x: 156,
      y: 196,
      toJSON: () => ({}),
    } as DOMRect);

    const PointerEventCtor = window.PointerEvent ?? MouseEvent;

    await act(async () => {
      handle!.dispatchEvent(
        new PointerEventCtor("pointerdown", {
          pointerId: 1,
          pointerType: "mouse",
          button: 0,
          clientX: 200,
          clientY: 210,
          bubbles: true,
        } as PointerEventInit),
      );
    });
    expect(card!.dataset.dragging).toBe("true");

    await act(async () => {
      handle!.dispatchEvent(
        new PointerEventCtor("pointermove", {
          pointerId: 1,
          pointerType: "mouse",
          clientX: 320,
          clientY: 260,
          bubbles: true,
        } as PointerEventInit),
      );
    });
    expect(card!.style.left).toBe("276px");
    expect(card!.style.top).toBe("246px");
    expect(card!.style.transform).toBe("translateZ(0)");

    // Dragging past the viewport edges clamps within the 8px viewport margin.
    await act(async () => {
      handle!.dispatchEvent(
        new PointerEventCtor("pointermove", {
          pointerId: 1,
          pointerType: "mouse",
          clientX: 2000,
          clientY: -500,
          bubbles: true,
        } as PointerEventInit),
      );
    });
    expect(card!.style.left).toBe("848px");
    expect(card!.style.top).toBe("8px");

    // Moving back to the original pointerdown coordinates restores the origin position.
    await act(async () => {
      handle!.dispatchEvent(
        new PointerEventCtor("pointermove", {
          pointerId: 1,
          pointerType: "mouse",
          clientX: 200,
          clientY: 210,
          bubbles: true,
        } as PointerEventInit),
      );
    });
    expect(card!.style.left).toBe("156px");
    expect(card!.style.top).toBe("196px");

    // A second simultaneous pointer must not hijack the active drag.
    await act(async () => {
      handle!.dispatchEvent(
        new PointerEventCtor("pointerdown", {
          pointerId: 2,
          pointerType: "touch",
          clientX: 250,
          clientY: 250,
          bubbles: true,
        } as PointerEventInit),
      );
      handle!.dispatchEvent(
        new PointerEventCtor("pointermove", {
          pointerId: 2,
          pointerType: "touch",
          clientX: 350,
          clientY: 350,
          bubbles: true,
        } as PointerEventInit),
      );
    });
    expect(card!.style.left).toBe("156px");
    expect(card!.style.top).toBe("196px");

    await act(async () => {
      handle!.dispatchEvent(
        new PointerEventCtor("pointerup", {
          pointerId: 1,
          pointerType: "mouse",
          bubbles: true,
        } as PointerEventInit),
      );
    });
    expect(card!.dataset.dragging).toBeUndefined();
  });

  it("does not start dragging when pressing the close button inside the header", async () => {
    const fieldRef: RefObject<HTMLTextAreaElement | null> = { current: null };
    const onCancel = vi.fn();

    await act(async () => {
      root.render(
        createElement(SelectionCommentCard, {
          excerpt: "Selected response text",
          labels: LABELS,
          fieldRef,
          below: false,
          style: { left: 400, top: 200 },
          onSubmit: () => true,
          onCancel,
        }),
      );
    });

    const card = document.querySelector<HTMLDivElement>("[data-selection-actions]")!;
    const closeBtn = document.querySelector<HTMLButtonElement>(
      `[data-selection-actions] button[aria-label="${LABELS.cancel}"]`,
    )!;
    const PointerEventCtor = window.PointerEvent ?? MouseEvent;

    await act(async () => {
      closeBtn.dispatchEvent(
        new PointerEventCtor("pointerdown", {
          pointerId: 2,
          pointerType: "mouse",
          button: 0,
          clientX: 390,
          clientY: 210,
          bubbles: true,
        } as PointerEventInit),
      );
    });
    expect(card.dataset.dragging).toBeUndefined();
    expect(card.style.left).toBe("400px");
  });
});
