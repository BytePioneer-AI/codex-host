// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HoverCard } from "../src/HoverCard.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function dispatchPointerEnter(target: Element, buttons = 0) {
  const event = new MouseEvent("pointerover", { bubbles: true, buttons });
  target.dispatchEvent(event);
}

describe("HoverCard drag dismissal", () => {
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
    vi.unstubAllGlobals();
  });

  function mountHoverCard(openDelayMs = 500) {
    act(() => {
      root.render(
        createElement(HoverCard, {
          openDelayMs,
          anchor: createElement("div", { "data-testid": "row", draggable: true }, "Sidebar Thread"),
          content: createElement("div", { "data-testid": "card-body" }, "Thread preview"),
        }),
      );
    });
    return host.querySelector<HTMLElement>('[data-testid="row"]')!;
  }

  it("cancels a pending open timer on anchor dragstart so the card does not open mid-drag", () => {
    const anchor = mountHoverCard(500);

    act(() => {
      dispatchPointerEnter(anchor);
      vi.advanceTimersByTime(300);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();

    // Native WKWebView can start dragging without firing pointerdown first.
    act(() => {
      anchor.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(500);
    });

    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();
  });

  it("stays closed for the mouse a phone reports after a long press", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(any-hover: none)" }));
    const anchor = mountHoverCard(500);

    act(() => {
      dispatchPointerEnter(anchor);
      vi.advanceTimersByTime(600);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();
  });

  it("dismisses an already-open card on anchor dragstart and ignores pointerenter while a mouse button is held", () => {
    const anchor = mountHoverCard(500);

    act(() => {
      dispatchPointerEnter(anchor);
      vi.advanceTimersByTime(500);
    });
    const cardBody = document.body.querySelector('[data-testid="card-body"]');
    expect(cardBody).not.toBeNull();
    expect(cardBody?.parentElement?.hasAttribute("data-closing")).toBe(false);

    act(() => {
      anchor.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
    });
    const closingBody = document.body.querySelector('[data-testid="card-body"]');
    expect(closingBody?.parentElement?.hasAttribute("data-closing")).toBe(true);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();

    // Dragging/sweeping with a mouse button pressed must not re-arm the hover card.
    act(() => {
      dispatchPointerEnter(anchor, 1);
      vi.advanceTimersByTime(600);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();
  });

  it("resumes the hover timer when the last mouse button is released inside the anchor", () => {
    const anchor = mountHoverCard(500);

    // Entering with multiple buttons held stays closed while any button remains pressed.
    act(() => {
      dispatchPointerEnter(anchor, 3);
      vi.advanceTimersByTime(600);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();

    act(() => {
      anchor.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, buttons: 2 }));
      vi.advanceTimersByTime(600);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();

    // Releasing the final button over the anchor resumes the hover dwell timer.
    act(() => {
      anchor.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, buttons: 0 }));
      vi.advanceTimersByTime(499);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).not.toBeNull();
  });

  it("does not resume the hover timer after leaving or clicking the anchor", () => {
    const anchor = mountHoverCard(500);

    // Leaving before releasing clears the deferred enter state.
    act(() => {
      dispatchPointerEnter(anchor, 1);
      anchor.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, buttons: 1 }));
      anchor.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, buttons: 0 }));
      vi.advanceTimersByTime(600);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();

    // A normal press-and-release inside the anchor does not arm a deferred hover timer.
    act(() => {
      dispatchPointerEnter(anchor, 0);
      anchor.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, buttons: 1 }));
      anchor.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, buttons: 0 }));
      vi.advanceTimersByTime(600);
    });
    expect(document.body.querySelector('[data-testid="card-body"]')).toBeNull();
  });
});
