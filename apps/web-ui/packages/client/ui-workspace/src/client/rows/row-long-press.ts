/**
 * Touch long-press for sidebar rows. iOS WebKit never turns a long press into a
 * `contextmenu` event, so a held row raises one itself and every row kind keeps
 * its single menu entry (`onContextMenu`).
 */
import type { MouseEvent as ReactMouseEvent } from "react";
// By path: the package index pulls in stylesheets the Node gesture tests cannot load.
import { triggerMobileHapticImpact } from "@deepseek-ai/dsh-client-ui-primitives/src/mobile-haptics.ts";

/**
 * Hold time before a still finger becomes a long press. It stays above the 400ms
 * window in which WebKit watches the page after a touch starts: a menu mounted
 * inside that window makes WebKit treat the tap as a hover and drop its click.
 */
export const ROW_LONG_PRESS_MS = 450;

/** Movement that hands a pending press back to the list's native scroll. */
export const ROW_LONG_PRESS_MOVE_TOLERANCE_PX = 10;

const ROW_SELECTOR = "[data-row-key]";
const ROW_ACTION_SELECTOR =
  "a, input, textarea, select, [data-row-actions], button:not([data-thread-icon-toggle], [data-thread-summary])";

export function exceededRowPressTolerance(input: {
  readonly startX: number;
  readonly startY: number;
  readonly clientX: number;
  readonly clientY: number;
}): boolean {
  return (
    Math.hypot(input.clientX - input.startX, input.clientY - input.startY) >
    ROW_LONG_PRESS_MOVE_TOLERANCE_PX
  );
}

/** Presses already owned by a touch drag source, which raises the row menu itself. */
const claimedPresses = new WeakSet<Event>();

export function claimRowPress(event: Event): void {
  claimedPresses.add(event);
}

export function rowOfPress(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>(ROW_SELECTOR) : null;
}

/** Scale the row under a pending press; the returned callback ends the feedback. */
export function showRowPress(row: HTMLElement | null): () => void {
  if (row === null) return () => {};
  row.dataset.touchPressing = "";
  return () => {
    delete row.dataset.touchPressing;
  };
}

/**
 * Drop the click that a hold at `point` can still end with. WebKit has sent it
 * 750ms after a prevented `touchend`. The next press ends the guard.
 */
function blockHoldClick(point: { readonly clientX: number; readonly clientY: number }): void {
  const guard = new AbortController();
  const options = { capture: true, signal: guard.signal };
  window.addEventListener(
    "click",
    (event) => {
      const { clientX, clientY } = event;
      if (
        !event.isTrusted ||
        exceededRowPressTolerance({
          startX: point.clientX,
          startY: point.clientY,
          clientX,
          clientY,
        })
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      guard.abort();
    },
    options,
  );
  window.addEventListener("pointerdown", () => guard.abort(), options);
}

/** Ask a held row for its menu. Rows without one leave the event alone. */
export function openRowMenu(
  row: HTMLElement | null,
  point: { readonly clientX: number; readonly clientY: number },
): boolean {
  if (row === null) return false;
  const event = new PointerEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerType: "touch",
    clientX: point.clientX,
    clientY: point.clientY,
  });
  if (row.dispatchEvent(event)) return false;
  blockHoldClick(point);
  triggerMobileHapticImpact("medium");
  return true;
}

/** A mouse menu opens at the cursor; a finger covers that point, so touch uses the whole row. */
export function rowMenuAnchor(event: ReactMouseEvent<HTMLElement>): DOMRect {
  const native: MouseEvent & { readonly pointerType?: string } = event.nativeEvent;
  return native.pointerType === "touch"
    ? event.currentTarget.getBoundingClientRect()
    : new DOMRect(event.clientX, event.clientY, 0, 0);
}

/**
 * While `isHeld`, keep the finger from scrolling the list, dragging the drawer,
 * or clicking the row on release. Only works inside a list that has
 * `installRowLongPress`, which keeps the touch sequence cancelable.
 */
export function holdTouchSequence(isHeld: () => boolean, signal: AbortSignal): void {
  const options = { capture: true, passive: false, signal };
  window.addEventListener(
    "touchmove",
    (event) => {
      if (!isHeld()) return;
      event.stopPropagation();
      if (event.cancelable) event.preventDefault();
    },
    options,
  );
  window.addEventListener(
    "touchend",
    (event) => {
      if (isHeld() && event.cancelable) event.preventDefault();
    },
    options,
  );
}

/** Recognize long presses on every row of a list that no touch drag source claimed. */
export function installRowLongPress(list: HTMLElement): () => void {
  let end: () => void = () => {};

  const start = (event: PointerEvent): void => {
    if (event.pointerType !== "touch") return;
    // A second finger turns the press into another gesture.
    end();
    if (!event.isPrimary || claimedPresses.has(event)) return;
    const row = rowOfPress(event.target);
    if (row === null || !list.contains(row)) return;
    const action = (event.target as Element).closest(ROW_ACTION_SELECTOR);
    if (action !== null && row.contains(action)) return;

    const { pointerId, clientX: startX, clientY: startY } = event;
    const session = new AbortController();
    const options = { capture: true, signal: session.signal };
    const endFeedback = showRowPress(row);
    let held = false;
    const timer = window.setTimeout(() => {
      endFeedback();
      held = row.isConnected && openRowMenu(row, { clientX: startX, clientY: startY });
      if (!held) end();
    }, ROW_LONG_PRESS_MS);
    end = () => {
      end = () => {};
      window.clearTimeout(timer);
      endFeedback();
      session.abort();
    };

    holdTouchSequence(() => held, session.signal);
    window.addEventListener(
      "pointermove",
      ({ pointerId: id, clientX, clientY }) => {
        if (held || id !== pointerId) return;
        if (exceededRowPressTolerance({ startX, startY, clientX, clientY })) end();
      },
      options,
    );
    window.addEventListener(
      "pointerup",
      ({ pointerId: id }) => {
        if (id !== pointerId) return;
        // `touchend` follows `pointerup`; its click stays blocked until it has passed.
        if (held) window.setTimeout(end, 0);
        else end();
      },
      options,
    );
    window.addEventListener(
      "pointercancel",
      ({ pointerId: id }) => {
        if (id === pointerId) end();
      },
      options,
    );
    // Android raises its own `contextmenu` and native drag for the same hold.
    const suppress = (native: Event): void => {
      if (!native.isTrusted) return;
      native.preventDefault();
      native.stopPropagation();
    };
    window.addEventListener("contextmenu", suppress, options);
    window.addEventListener("dragstart", suppress, options);
    window.addEventListener("blur", end, { signal: session.signal });
  };

  // WebKit decides at touch start, from the listeners already in place, whether a
  // sequence can be canceled. Without these a held row still scrolls and clicks.
  const installed = new AbortController();
  const keepCancelable = { passive: false, signal: installed.signal };
  list.addEventListener("touchmove", () => {}, keepCancelable);
  list.addEventListener("touchend", () => {}, keepCancelable);
  // React claims drag presses from its root listener, which runs before this one.
  document.addEventListener("pointerdown", start, { signal: installed.signal });
  return () => {
    installed.abort();
    end();
  };
}
