import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  triggerMobileHapticImpact,
  triggerMobileHapticSelection,
} from "@deepseek-ai/dsh-client-ui-primitives/src/mobile-haptics.ts";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import {
  claimRowPress,
  exceededRowPressTolerance,
  holdTouchSequence,
  openRowMenu,
  ROW_LONG_PRESS_MS,
  rowOfPress,
  showRowPress,
} from "./row-long-press.ts";

const TOUCH_WORKSPACE_AUTO_SCROLL_EDGE_PX = 44;
const TOUCH_WORKSPACE_AUTO_SCROLL_MAX_STEP_PX = 14;

/** Insert position under a touch drag, or null where a drop would do nothing. */
export interface TouchDropSlot {
  readonly id: string;
  readonly half: "before" | "after";
}

export function sameTouchDropSlot(
  a: TouchDropSlot | null | undefined,
  b: TouchDropSlot | null,
): boolean {
  return a?.id === b?.id && a?.half === b?.half;
}

/**
 * Whether the drop slot moved to another position. The lower half of one row and
 * the upper half of the next are the same gap, so crossing that edge is not a move.
 */
export function crossedTouchDropSlot(previous: TouchDropSlot | null, next: TouchDropSlot): boolean {
  if (previous === null) return true;
  return (previous.id === next.id) !== (previous.half === next.half);
}

export function touchWorkspaceDropHalf(
  rect: Pick<DOMRect, "top" | "height">,
  clientY: number,
): "before" | "after" {
  return clientY < rect.top + rect.height / 2 ? "before" : "after";
}

/** Resolve the Workspace row under a touch drag pointer, including its session area. */
export function touchWorkspaceDropTarget(input: {
  readonly tree: HTMLElement | null;
  readonly clientX: number;
  readonly clientY: number;
}): { id: WorkspaceId; half: "before" | "after" } | null {
  const tree = input.tree;
  const hit = document.elementFromPoint(input.clientX, input.clientY);
  const group = hit instanceof Element ? hit.closest<HTMLElement>("[data-sidebar-group]") : null;
  if (tree === null || group === null || !tree.contains(group)) return null;
  const id = group.dataset.sidebarGroup as WorkspaceId | undefined;
  const row = group.querySelector<HTMLElement>("[data-workspace-drag-row]");
  if (id === undefined || row === null) return null;
  return {
    id,
    half: touchWorkspaceDropHalf(row.getBoundingClientRect(), input.clientY),
  };
}

/** Keyboard and assistive activations leave a pending pointer-click guard intact. */
export function shouldSuppressTouchDragClick(
  event: Pick<MouseEvent, "detail">,
  consumeSuppressedClick: () => boolean,
): boolean {
  return event.detail > 0 && consumeSuppressedClick();
}

interface TouchWorkspaceDragCallbacks {
  readonly start: () => void;
  /** Reports the slot under the finger so the drag can tick when it changes. */
  readonly move: (clientX: number, clientY: number) => TouchDropSlot | null;
  readonly finish: (clientX: number, clientY: number) => void;
  readonly cancel: () => void;
}

interface PendingPress {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly target: HTMLElement;
  /** Row under the finger; `target` may be a container that recognizes for its rows. */
  readonly row: HTMLElement | null;
}

function isInteractiveTarget(target: EventTarget): boolean {
  return (
    target instanceof Element &&
    target.closest("button, a, input, textarea, select, [role='menuitem'], [data-row-actions]") !==
      null
  );
}

function scrollContainerFor(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
    if (
      parent.scrollHeight > parent.clientHeight &&
      /auto|scroll/.test(getComputedStyle(parent).overflowY)
    ) {
      return parent;
    }
  }
  return null;
}

/**
 * Adds long-press pointer dragging to a Workspace row without taking over touch
 * scrolling. The press stays native until it is held still; only an activated
 * drag consumes moving pointers. A row that has a menu opens it at the hold and
 * waits there: moving on closes the menu (the owner's `start`) and lifts the row.
 */
export function useTouchWorkspaceDrag({
  enabled,
  callbacks,
  canStart,
}: {
  readonly enabled: boolean;
  readonly callbacks: TouchWorkspaceDragCallbacks;
  /** Optional guard for surfaces that only expose a drag handle. */
  readonly canStart?: (event: ReactPointerEvent<HTMLElement>) => boolean;
}) {
  const [dragging, setDragging] = useState(false);
  const callbacksRef = useRef(callbacks);
  const enabledRef = useRef(enabled);
  const canStartRef = useRef(canStart);
  const pressRef = useRef<PendingPress | null>(null);
  /** The press that opened its row's menu and may still turn into a drag. */
  const heldRef = useRef<PendingPress | null>(null);
  const activeRef = useRef<PendingPress | null>(null);
  const slotRef = useRef<TouchDropSlot | null>(null);
  const endPressFeedbackRef = useRef<() => void>(() => {});
  const timerRef = useRef<number | undefined>(undefined);
  const removeSessionListenersRef = useRef<() => void>(() => {});
  const suppressClickRef = useRef(false);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const autoScrollFrameRef = useRef<number | undefined>(undefined);
  const pointerPointRef = useRef<{ x: number; y: number } | null>(null);
  callbacksRef.current = callbacks;
  enabledRef.current = enabled;
  canStartRef.current = canStart;

  const isTouchPress = (): boolean =>
    pressRef.current !== null || heldRef.current !== null || activeRef.current !== null || dragging;

  const clearPending = (): void => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    pressRef.current = null;
    heldRef.current = null;
    endPressFeedbackRef.current();
    endPressFeedbackRef.current = () => {};
  };

  const removeSessionListeners = (): void => {
    removeSessionListenersRef.current();
    removeSessionListenersRef.current = () => {};
  };

  const cancelSession = (): void => {
    clearPending();
    removeSessionListeners();
  };

  const stopAutoScroll = (): void => {
    if (autoScrollFrameRef.current !== undefined) {
      window.cancelAnimationFrame(autoScrollFrameRef.current);
      autoScrollFrameRef.current = undefined;
    }
    scrollContainerRef.current = null;
    pointerPointRef.current = null;
  };

  const cancelActive = (): void => {
    if (activeRef.current === null) return;
    activeRef.current = null;
    stopAutoScroll();
    removeSessionListeners();
    setDragging(false);
    callbacksRef.current.cancel();
  };

  const moveDrag = (clientX: number, clientY: number): void => {
    const slot = callbacksRef.current.move(clientX, clientY);
    if (slot !== null && crossedTouchDropSlot(slotRef.current, slot))
      triggerMobileHapticSelection();
    slotRef.current = slot;
  };

  const beginDrag = (press: PendingPress, clientX: number, clientY: number): void => {
    if (!enabledRef.current || activeRef.current !== null) return;
    activeRef.current = press;
    slotRef.current = null;
    suppressClickRef.current = true;
    setDragging(true);
    scrollContainerRef.current = scrollContainerFor(press.target);
    pointerPointRef.current = { x: clientX, y: clientY };
    callbacksRef.current.start();
    try {
      press.target.setPointerCapture(press.pointerId);
    } catch {
      // Pointer capture is an enhancement; window listeners still track the drag.
    }
    moveDrag(clientX, clientY);
    const autoScroll = (): void => {
      if (activeRef.current === null) return;
      const container = scrollContainerRef.current;
      const point = pointerPointRef.current;
      if (container !== null && point !== null) {
        const rect = container.getBoundingClientRect();
        const edge = Math.min(TOUCH_WORKSPACE_AUTO_SCROLL_EDGE_PX, rect.height / 4);
        const inside =
          point.x >= rect.left &&
          point.x <= rect.right &&
          point.y >= rect.top &&
          point.y <= rect.bottom;
        let distance = 0;
        if (inside && edge > 0 && point.y < rect.top + edge) distance = point.y - (rect.top + edge);
        else if (inside && edge > 0 && point.y > rect.bottom - edge)
          distance = point.y - (rect.bottom - edge);
        if (distance !== 0) {
          const direction = Math.sign(distance);
          const speed = Math.min(
            TOUCH_WORKSPACE_AUTO_SCROLL_MAX_STEP_PX,
            Math.ceil((Math.abs(distance) / edge) * TOUCH_WORKSPACE_AUTO_SCROLL_MAX_STEP_PX),
          );
          const max = Math.max(container.scrollHeight - container.clientHeight, 0);
          const next = Math.min(Math.max(container.scrollTop + direction * speed, 0), max);
          if (next !== container.scrollTop) {
            container.scrollTop = next;
            moveDrag(point.x, point.y);
          }
        }
      }
      autoScrollFrameRef.current = window.requestAnimationFrame(autoScroll);
    };
    if (scrollContainerRef.current !== null) {
      autoScrollFrameRef.current = window.requestAnimationFrame(autoScroll);
    }
  };

  useEffect(
    () => () => {
      clearPending();
      removeSessionListeners();
      stopAutoScroll();
      if (activeRef.current === null) return;
      activeRef.current = null;
      callbacksRef.current.cancel();
    },
    [],
  );

  useEffect(() => {
    if (enabled) return;
    cancelSession();
    cancelActive();
  }, [enabled]);

  const listenForPressOutcome = (press: PendingPress): void => {
    removeSessionListeners();
    const onPointerMove = (event: PointerEvent): void => {
      const active = activeRef.current;
      if (active !== null && active.pointerId === event.pointerId) {
        event.preventDefault();
        pointerPointRef.current = { x: event.clientX, y: event.clientY };
        moveDrag(event.clientX, event.clientY);
        return;
      }
      const pressed = heldRef.current ?? pressRef.current;
      if (
        pressed?.pointerId !== event.pointerId ||
        !exceededRowPressTolerance({
          startX: press.startX,
          startY: press.startY,
          clientX: event.clientX,
          clientY: event.clientY,
        })
      ) {
        return;
      }
      suppressClickRef.current = true;
      if (heldRef.current === null) {
        cancelSession();
        return;
      }
      clearPending();
      triggerMobileHapticImpact("light");
      beginDrag(press, event.clientX, event.clientY);
    };
    const onPointerUp = (event: PointerEvent): void => {
      if (activeRef.current?.pointerId === event.pointerId) {
        activeRef.current = null;
        stopAutoScroll();
        removeSessionListeners();
        setDragging(false);
        callbacksRef.current.finish(event.clientX, event.clientY);
        return;
      }
      if (heldRef.current?.pointerId === event.pointerId) {
        // `touchend` follows and still has to see the hold to block its click. That
        // leaves nothing to guard, and a stale guard would eat a later activation.
        window.setTimeout(() => {
          suppressClickRef.current = false;
          cancelSession();
        }, 0);
        return;
      }
      if (pressRef.current?.pointerId === event.pointerId) cancelSession();
    };
    const onAdditionalPointerDown = (event: PointerEvent): void => {
      if (event.pointerType === "mouse" || event.pointerId === press.pointerId) return;
      if (activeRef.current !== null) cancelActive();
      else cancelSession();
    };
    const onPointerCancel = (event: PointerEvent): void => {
      if (activeRef.current?.pointerId === event.pointerId) cancelActive();
      else if ((heldRef.current ?? pressRef.current)?.pointerId === event.pointerId)
        cancelSession();
    };
    const preventContextMenu = (event: MouseEvent): void => {
      if (heldRef.current !== null) event.stopPropagation();
      if (isTouchPress()) event.preventDefault();
    };
    const onBlur = (): void => {
      if (activeRef.current !== null) cancelActive();
      else cancelSession();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (activeRef.current !== null) cancelActive();
      else cancelSession();
    };

    // Installed before the first move (see holdTouchSequence). Everything stays
    // passive in behavior until the hold activates, so short swipes still reach
    // the native scroller.
    const session = new AbortController();
    const { signal } = session;
    const options = { capture: true, signal };
    window.addEventListener("pointerdown", onAdditionalPointerDown, options);
    window.addEventListener("pointermove", onPointerMove, { ...options, passive: false });
    window.addEventListener("pointerup", onPointerUp, options);
    window.addEventListener("pointercancel", onPointerCancel, options);
    window.addEventListener("contextmenu", preventContextMenu, options);
    window.addEventListener("blur", onBlur, { signal });
    window.addEventListener("keydown", onKeyDown, options);
    holdTouchSequence(() => activeRef.current !== null || heldRef.current !== null, signal);
    removeSessionListenersRef.current = () => session.abort();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>): void => {
    if (event.pointerType === "mouse") {
      suppressClickRef.current = false;
      return;
    }
    if (
      startsNewTouchGesture(event, {
        active: activeRef.current !== null,
        pending: pressRef.current !== null,
      })
    ) {
      suppressClickRef.current = false;
    }
    if (
      !enabled ||
      !event.isPrimary ||
      event.button !== 0 ||
      // React bubbles a press inside the row's portaled menu back to the row.
      !event.currentTarget.contains(event.target as Node) ||
      isInteractiveTarget(event.target) ||
      canStartRef.current?.(event) === false
    ) {
      return;
    }
    clearPending();
    const press: PendingPress = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      target: event.currentTarget,
      row: rowOfPress(event.target),
    };
    claimRowPress(event.nativeEvent);
    pressRef.current = press;
    endPressFeedbackRef.current = showRowPress(press.row);
    listenForPressOutcome(press);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      if (pressRef.current !== press) return;
      if (!(press.row ?? press.target).isConnected) {
        cancelSession();
        return;
      }
      clearPending();
      if (openRowMenu(press.row, { clientX: press.startX, clientY: press.startY })) {
        heldRef.current = press;
        suppressClickRef.current = true;
        return;
      }
      triggerMobileHapticImpact("medium");
      beginDrag(press, press.startX, press.startY);
    }, ROW_LONG_PRESS_MS);
  };

  const onLostPointerCapture = (event: ReactPointerEvent<HTMLElement>): void => {
    if (activeRef.current?.pointerId === event.pointerId) cancelActive();
  };

  const consumeSuppressedClick = (): boolean => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  };

  return {
    dragging,
    isTouchPress,
    consumeSuppressedClick,
    suppressContextMenu: isTouchPress,
    handlers: {
      onPointerDown,
      onLostPointerCapture,
    },
  };
}

/**
 * Whether a pointer press starts a new touch gesture, so a stale click guard
 * can be dropped. A short swipe can leave the guard set when the browser never
 * delivers a click; the click of a real drag arrives before any new press, so
 * a primary press with nothing active or pending is always a new gesture.
 */
export function startsNewTouchGesture(
  pointer: { readonly isPrimary: boolean; readonly button: number },
  state: { readonly active: boolean; readonly pending: boolean },
): boolean {
  return pointer.isPrimary && pointer.button === 0 && !state.active && !state.pending;
}
