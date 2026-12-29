import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";

/** Hold time before a Workspace row becomes a touch drag source. */
export const TOUCH_WORKSPACE_LONG_PRESS_MS = 420;

/** Movement that turns a pending touch press back into the list's native scroll. */
export const TOUCH_WORKSPACE_MOVE_TOLERANCE_PX = 8;

const TOUCH_WORKSPACE_AUTO_SCROLL_EDGE_PX = 44;
const TOUCH_WORKSPACE_AUTO_SCROLL_MAX_STEP_PX = 14;

export function exceededTouchWorkspaceMoveTolerance(input: {
  readonly startX: number;
  readonly startY: number;
  readonly clientX: number;
  readonly clientY: number;
}): boolean {
  return (
    Math.hypot(input.clientX - input.startX, input.clientY - input.startY) >
    TOUCH_WORKSPACE_MOVE_TOLERANCE_PX
  );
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
  readonly move: (clientX: number, clientY: number) => void;
  readonly finish: (clientX: number, clientY: number) => void;
  readonly cancel: () => void;
}

interface PendingPress {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly target: HTMLElement;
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
 * drag consumes moving pointers.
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
  const activeRef = useRef<PendingPress | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const removeSessionListenersRef = useRef<() => void>(() => {});
  const suppressClickRef = useRef(false);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const autoScrollFrameRef = useRef<number | undefined>(undefined);
  const pointerPointRef = useRef<{ x: number; y: number } | null>(null);
  callbacksRef.current = callbacks;
  enabledRef.current = enabled;
  canStartRef.current = canStart;

  const clearPending = (): void => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    pressRef.current = null;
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

  const beginDrag = (press: PendingPress): void => {
    if (!enabledRef.current || activeRef.current !== null) return;
    activeRef.current = press;
    suppressClickRef.current = true;
    setDragging(true);
    scrollContainerRef.current = scrollContainerFor(press.target);
    pointerPointRef.current = { x: press.startX, y: press.startY };
    callbacksRef.current.start();
    try {
      press.target.setPointerCapture(press.pointerId);
    } catch {
      // Pointer capture is an enhancement; window listeners still track the drag.
    }
    callbacksRef.current.move(press.startX, press.startY);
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
            callbacksRef.current.move(point.x, point.y);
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
        callbacksRef.current.move(event.clientX, event.clientY);
        return;
      }
      if (
        pressRef.current?.pointerId === event.pointerId &&
        exceededTouchWorkspaceMoveTolerance({
          startX: press.startX,
          startY: press.startY,
          clientX: event.clientX,
          clientY: event.clientY,
        })
      ) {
        suppressClickRef.current = true;
        cancelSession();
      }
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
      if (pressRef.current?.pointerId === event.pointerId) cancelSession();
    };
    const onAdditionalPointerDown = (event: PointerEvent): void => {
      if (event.pointerType === "mouse" || event.pointerId === press.pointerId) return;
      if (activeRef.current !== null) cancelActive();
      else cancelSession();
    };
    const onPointerCancel = (event: PointerEvent): void => {
      if (activeRef.current?.pointerId === event.pointerId) cancelActive();
      else if (pressRef.current?.pointerId === event.pointerId) cancelSession();
    };
    const preventContextMenu = (event: MouseEvent): void => {
      if (pressRef.current !== null || activeRef.current !== null) event.preventDefault();
    };
    const preventTouchScroll = (event: TouchEvent): void => {
      if (activeRef.current !== null && event.cancelable) event.preventDefault();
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

    // Install before the first move: a late touchmove listener is unreliable after
    // WebKit/Chromium classify the gesture. It stays passive in behavior until
    // the hold activates, so short swipes still reach the native scroller.
    window.addEventListener("pointerdown", onAdditionalPointerDown, { capture: true });
    window.addEventListener("pointermove", onPointerMove, { capture: true, passive: false });
    window.addEventListener("pointerup", onPointerUp, { capture: true });
    window.addEventListener("pointercancel", onPointerCancel, { capture: true });
    window.addEventListener("contextmenu", preventContextMenu, { capture: true });
    window.addEventListener("touchmove", preventTouchScroll, { capture: true, passive: false });
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown, { capture: true });
    removeSessionListenersRef.current = () => {
      window.removeEventListener("pointerdown", onAdditionalPointerDown, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      window.removeEventListener("contextmenu", preventContextMenu, true);
      window.removeEventListener("touchmove", preventTouchScroll, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
    };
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
    };
    pressRef.current = press;
    listenForPressOutcome(press);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = undefined;
      if (pressRef.current !== press) return;
      if (!press.target.isConnected) {
        cancelSession();
        return;
      }
      clearPending();
      beginDrag(press);
    }, TOUCH_WORKSPACE_LONG_PRESS_MS);
  };

  const onLostPointerCapture = (event: ReactPointerEvent<HTMLElement>): void => {
    if (activeRef.current?.pointerId === event.pointerId) cancelActive();
  };

  const isTouchPress = (): boolean =>
    pressRef.current !== null || activeRef.current !== null || dragging;

  const consumeSuppressedClick = (): boolean => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  };

  const suppressContextMenu = (): boolean =>
    pressRef.current !== null || activeRef.current !== null || dragging;

  return {
    dragging,
    isTouchPress,
    consumeSuppressedClick,
    suppressContextMenu,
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
