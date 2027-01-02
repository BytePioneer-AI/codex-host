/**
 * Shared vertical sheet & mobile modal gesture hook wiring touch/pointer drag recognition
 * to the WAAPI spring animator in `sheet-animator.ts`.
 */
import { useLayoutEffect, useRef, type RefObject } from "react";
import { createSheetAnimator } from "./sheet-animator.ts";
import * as sg from "./sheet-gesture.ts";

export interface UseSheetMotionOptions {
  /** Enable vertical sheet motion and drag gestures (false for desktop centered modals). */
  readonly enabled: boolean;
  readonly mounted: boolean;
  readonly open: boolean;
  readonly leaving: boolean;
  /** Whether backdrop / swipe-down can close this sheet; false gives rubber-band + snap-back. */
  readonly dismissible: boolean;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly sheetRef: RefObject<HTMLDivElement | null>;
  readonly scrimRef: RefObject<HTMLDivElement | null>;
  readonly dragDismissedRef: { current: boolean };
  readonly onDismiss: () => void;
}

interface ActiveGesture {
  id: number;
  source: "touch" | "pointer";
  startX: number;
  startPointerY: number;
  lastClientX: number;
  lastPointerY: number;
  baseRawY: number;
  isDirect: boolean;
  hasHorizontalScroller: boolean;
  /** Touch began in scrolled content; take over only after those scrollers reach the top. */
  pendingScrollTakeover: boolean;
  scrolledContainers: readonly HTMLElement[];
  claimed: boolean;
  caughtMidFlight: boolean;
  hasDragged: boolean;
  samples: sg.SheetDragSample[];
}

export function useSheetMotion({
  enabled,
  mounted,
  open,
  leaving,
  dismissible,
  rootRef,
  sheetRef,
  scrimRef,
  dragDismissedRef,
  onDismiss,
}: UseSheetMotionOptions): void {
  if (open && !leaving && dragDismissedRef.current) dragDismissedRef.current = false;

  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const openRef = useRef(open);
  openRef.current = open;
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;

  const controllerRef = useRef<{ syncState(open: boolean, leaving: boolean): void } | null>(null);

  useLayoutEffect(() => {
    const rootEl = rootRef.current;
    const sheetEl = sheetRef.current;
    const scrimEl = scrimRef.current;
    if (!enabled || !mounted || rootEl === null || sheetEl === null || scrimEl === null) {
      controllerRef.current = null;
      return;
    }

    const doc = sheetEl.ownerDocument;
    const win = doc.defaultView;

    let gesture: ActiveGesture | null = null;
    let capturedEl: HTMLElement | null = null;
    let moveListening = false;
    let touchListening = false;
    let selectionListening = false;
    let selectionActive = false;
    let suppressClick = false;

    const anim = createSheetAnimator({
      rootEl,
      sheetEl,
      scrimEl,
      dragDismissedRef,
      isOpen: () => openRef.current,
      isLeaving: () => leavingRef.current,
      isGestureActive: () => gesture !== null,
      onDismiss: () => onDismissRef.current(),
    });

    const onSelectionChange = (): void => {
      selectionActive = sg.hasActiveSelection(doc);
    };

    let onTouchMove: (event: TouchEvent) => void = () => {};
    let onTouchEnd: (event: TouchEvent) => void = () => {};
    let onTouchCancel: (event: TouchEvent) => void = () => {};
    let onPointerMove: (event: PointerEvent) => void = () => {};

    const releaseGesture = (): void => {
      const active = gesture;
      gesture = null;
      if (touchListening) {
        touchListening = false;
        rootEl.removeEventListener("touchmove", onTouchMove, true);
        doc.removeEventListener("touchend", onTouchEnd, true);
        doc.removeEventListener("touchcancel", onTouchCancel, true);
      }
      if (moveListening) {
        moveListening = false;
        doc.removeEventListener("pointermove", onPointerMove, true);
      }
      if (selectionListening) {
        selectionListening = false;
        selectionActive = false;
        doc.removeEventListener("selectionchange", onSelectionChange);
      }
      rootEl.removeAttribute("data-sheet-dragging");
      if (active?.claimed) suppressClick = true;
      const target = capturedEl;
      capturedEl = null;
      if (active !== null && target !== null) {
        try {
          if (target.hasPointerCapture?.(active.id)) target.releasePointerCapture(active.id);
        } catch {
          // Ignore if capture was already released.
        }
      }
    };

    const cancelGesture = (): void => {
      const active = gesture;
      if (active === null) return;
      const shouldRecover = active.claimed || active.caughtMidFlight;
      releaseGesture();
      if (!shouldRecover) {
        anim.flushPendingKeyboardInset();
        return;
      }
      anim.snapBack(anim.currentY, 0);
    };

    const beginGesture = (
      id: number,
      source: "touch" | "pointer",
      clientX: number,
      clientY: number,
      timeStamp: number,
      isDirect: boolean,
      hasHorizontalScroller: boolean,
      scrolledContainers: readonly HTMLElement[] = [],
    ): void => {
      const pointerY = clientY - anim.vvOffsetTop;
      let caughtMidFlight = false;
      let baseRawY = 0;

      // Catching mid-dismiss or mid-snapback freezes under the finger immediately;
      // during enter we wait for drag claim so taps on opening controls still fire.
      if (anim.phase === "dismissing" || anim.phase === "settling") {
        anim.stop(true);
        sheetEl.style.opacity = "";
        anim.paintDrag(anim.currentY);
        caughtMidFlight = true;
        baseRawY = sg.invertSheetDragOffset(
          anim.currentY,
          anim.sheetHeight,
          dismissibleRef.current,
        );
        anim.phase = "dragging";
        anim.acquireLease();
        rootEl.setAttribute("data-sheet-dragging", "true");
      } else if (anim.phase === "idle") {
        anim.measure();
      }

      gesture = {
        id,
        source,
        startX: clientX,
        startPointerY: pointerY,
        lastClientX: clientX,
        lastPointerY: pointerY,
        baseRawY,
        isDirect: caughtMidFlight ? true : isDirect,
        hasHorizontalScroller: caughtMidFlight ? false : hasHorizontalScroller,
        pendingScrollTakeover: !caughtMidFlight && scrolledContainers.length > 0,
        scrolledContainers: caughtMidFlight ? [] : scrolledContainers,
        claimed: caughtMidFlight,
        caughtMidFlight,
        hasDragged: false,
        samples: [{ offsetY: anim.currentY, time: timeStamp }],
      };

      if (!selectionListening) {
        selectionListening = true;
        selectionActive = sg.hasActiveSelection(doc);
        doc.addEventListener("selectionchange", onSelectionChange);
      }
      if (source === "touch") {
        if (!touchListening) {
          touchListening = true;
          rootEl.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
          doc.addEventListener("touchend", onTouchEnd, true);
          doc.addEventListener("touchcancel", onTouchCancel, true);
        }
      } else if (!moveListening) {
        moveListening = true;
        doc.addEventListener("pointermove", onPointerMove, true);
      }
    };

    const updateDrag = (pointerY: number, timeStamp: number, immediate: boolean): void => {
      const active = gesture;
      if (active === null) return;
      const offsetY = sg.mapSheetDragOffset(
        active.baseRawY + (pointerY - active.startPointerY),
        anim.sheetHeight,
        dismissibleRef.current,
      );
      anim.currentY = offsetY;
      active.samples.push({ offsetY, time: timeStamp });
      while (
        active.samples.length > 2 &&
        timeStamp - active.samples[0]!.time > sg.SHEET_VELOCITY_WINDOW_MS
      ) {
        active.samples.shift();
      }
      if (immediate) {
        anim.paintDrag(offsetY);
      } else {
        anim.scheduleDragPaint();
      }
    };

    const handleMove = (
      clientX: number,
      clientY: number,
      timeStamp: number,
      event: TouchEvent | PointerEvent,
    ): void => {
      const active = gesture;
      if (active === null) return;
      if (selectionActive) return cancelGesture();

      const pointerY = clientY - anim.vvOffsetTop;
      const dx = clientX - active.startX;
      const dy = pointerY - active.startPointerY;

      if (!active.claimed && active.pendingScrollTakeover) {
        const frameDx = clientX - active.lastClientX;
        const frameDy = pointerY - active.lastPointerY;
        active.lastClientX = clientX;
        active.lastPointerY = pointerY;
        const decision = sg.classifyScrolledContentTakeover({
          dx,
          dy,
          frameDx,
          frameDy,
          scrollTops: active.scrolledContainers.map((node) => node.scrollTop),
          hasHorizontalScroller: active.hasHorizontalScroller,
        });
        if (decision === "release") return cancelGesture();
        if (decision !== "handoff") return;
        // Re-anchor at the finger so distance already spent scrolling does not
        // become sheet offset. Later moves use the normal at-top claim path.
        active.pendingScrollTakeover = false;
        active.isDirect = false;
        active.startX = clientX;
        active.startPointerY = pointerY;
        if (active.source === "touch" && event.cancelable) event.preventDefault();
        return;
      }

      if (!active.claimed) {
        const moveInput = {
          dx,
          dy,
          isDirect: active.isDirect,
          hasHorizontalScroller: active.hasHorizontalScroller,
        };
        const decision = sg.classifySheetMove(moveInput);
        if (decision === "cancel") return cancelGesture();
        if (decision === "wait") {
          if (
            active.source === "touch" &&
            sg.shouldPreemptTouchScroll(moveInput) &&
            event.cancelable
          ) {
            event.preventDefault();
          }
          return;
        }

        if (anim.hasRunningAnimation) {
          anim.stop(true);
          sheetEl.style.opacity = "";
          active.baseRawY = sg.invertSheetDragOffset(
            anim.currentY,
            anim.sheetHeight,
            dismissibleRef.current,
          );
          active.startPointerY = pointerY;
        } else if (!active.caughtMidFlight) {
          active.startPointerY += Math.sign(dy) * sg.SHEET_CLAIM_THRESHOLD_PX;
        }
        active.claimed = true;
        active.hasDragged = true;
        active.samples = [{ offsetY: anim.currentY, time: timeStamp }];
        anim.phase = "dragging";
        anim.acquireLease();
        rootEl.setAttribute("data-sheet-dragging", "true");
        if (active.source === "touch" && event.cancelable) event.preventDefault();
      } else {
        if (!active.hasDragged && Math.abs(dy) >= 4) active.hasDragged = true;
        if (event.cancelable) event.preventDefault();
      }

      // Paint touchmoves synchronously to match iOS 120Hz VSync without an extra rAF frame of lag.
      updateDrag(pointerY, timeStamp, active.source === "touch");
    };

    const finishGesture = (
      clientY: number,
      timeStamp: number,
      defaultPrevented: boolean,
      noRemainingTouches: boolean,
      event: TouchEvent | PointerEvent,
    ): void => {
      const active = gesture;
      if (active === null) return;
      if (
        (!active.claimed && !active.caughtMidFlight) ||
        defaultPrevented ||
        (active.source === "touch" && !noRemainingTouches) ||
        selectionActive
      ) {
        return cancelGesture();
      }

      if (active.claimed) {
        if (active.source === "pointer" && event.cancelable) event.preventDefault();
        updateDrag(clientY - anim.vvOffsetTop, timeStamp, true);
      }

      const velocityPxPerMs = active.hasDragged
        ? sg.computeReleaseVelocity(active.samples, timeStamp)
        : 0;
      const offsetY = anim.currentY;
      const shouldEvaluateDismiss = active.hasDragged;
      releaseGesture();

      if (
        shouldEvaluateDismiss &&
        sg.shouldDismissSheet({
          offsetY,
          velocityPxPerMs,
          sheetHeight: anim.sheetHeight,
          dismissible: dismissibleRef.current,
        })
      ) {
        anim.dragDismiss(offsetY, velocityPxPerMs);
      } else {
        anim.snapBack(offsetY, velocityPxPerMs);
      }
    };

    onTouchMove = (event: TouchEvent): void => {
      if (gesture?.source !== "touch") return;
      if (event.touches.length !== 1) return cancelGesture();
      const touch = sg.findTouchById(event.touches, gesture.id);
      if (touch === null) return cancelGesture();
      handleMove(touch.clientX, touch.clientY, event.timeStamp, event);
    };
    onTouchEnd = (event: TouchEvent): void => {
      if (gesture?.source !== "touch") return;
      const touch = sg.findTouchById(event.changedTouches, gesture.id);
      if (touch !== null) {
        finishGesture(
          touch.clientY,
          event.timeStamp,
          event.defaultPrevented,
          event.touches.length === 0,
          event,
        );
      }
    };
    onTouchCancel = (): void => {
      if (gesture?.source === "touch") cancelGesture();
    };

    const onTouchStart = (event: TouchEvent): void => {
      if (leavingRef.current) return;
      if (event.touches.length !== 1) return cancelGesture();
      suppressClick = false;
      if (gesture !== null) {
        if (gesture.source !== "touch") cancelGesture();
        else return;
      }
      if (!sg.isTopSheetLayer(doc, sheetEl) || sg.hasActiveSelection(doc)) return;
      const touch = event.touches.item(0);
      const origin = event.target;
      if (touch === null || !(origin instanceof Element)) return;
      const inspection = sg.inspectSheetTouchStart(sheetEl, origin);
      if (!inspection.allowed) return;
      beginGesture(
        touch.identifier,
        "touch",
        touch.clientX,
        touch.clientY,
        event.timeStamp,
        inspection.isDirect,
        inspection.hasHorizontalScroller,
        inspection.scrolledContainers,
      );
    };

    onPointerMove = (event: PointerEvent): void => {
      if (gesture?.source !== "pointer" || gesture.id !== event.pointerId) return;
      if (event.defaultPrevented) return cancelGesture();
      handleMove(event.clientX, event.clientY, event.timeStamp, event);
    };

    const onPointerDown = (event: PointerEvent): void => {
      // Touch uses Touch Events exclusively; pointer handles mouse/pen dragging on the grab bar.
      if (leavingRef.current || event.pointerType === "touch") return;
      if (gesture !== null && gesture.id !== event.pointerId) cancelGesture();
      suppressClick = false;
      if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
      if (gesture !== null || !sg.isTopSheetLayer(doc, sheetEl)) return;
      const origin = event.target;
      if (!(origin instanceof Element)) return;
      const handle = origin.closest<HTMLElement>("[data-sheet-drag-handle]");
      if (handle === null || !sheetEl.contains(handle)) return;
      beginGesture(
        event.pointerId,
        "pointer",
        event.clientX,
        event.clientY,
        event.timeStamp,
        true,
        false,
      );
      try {
        handle.setPointerCapture?.(event.pointerId);
        capturedEl = handle;
      } catch {
        // Ignore synthetic pointers.
      }
    };

    const onPointerUp = (event: PointerEvent): void => {
      if (gesture?.source === "pointer" && gesture.id === event.pointerId) {
        finishGesture(event.clientY, event.timeStamp, event.defaultPrevented, true, event);
      }
    };
    const onPointerCancel = (event: PointerEvent): void => {
      if (gesture?.source === "pointer" && gesture.id === event.pointerId) cancelGesture();
    };
    const onClickCapture = (event: MouseEvent): void => {
      if (gesture?.claimed || (suppressClick && event.detail !== 0)) {
        suppressClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const onVisibilityChange = (): void => {
      if (doc.visibilityState === "hidden") cancelGesture();
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (gesture === null && anim.phase === "idle") anim.measure();
          })
        : null;
    resizeObserver?.observe(sheetEl);

    let lastLeaving = leavingRef.current;
    controllerRef.current = {
      syncState(nextOpen, nextLeaving) {
        if (nextLeaving === lastLeaving) return;
        lastLeaving = nextLeaving;
        if (nextLeaving) {
          if (gesture !== null) releaseGesture();
          anim.programmaticExit();
        } else if (nextOpen) {
          dragDismissedRef.current = false;
          anim.enter(true);
        }
      },
    };

    anim.syncVisualViewport();
    anim.measure();
    if (!leavingRef.current && openRef.current) anim.enter(false);

    sheetEl.addEventListener("touchstart", onTouchStart, { passive: true });
    sheetEl.addEventListener("pointerdown", onPointerDown);
    doc.addEventListener("pointerup", onPointerUp, true);
    doc.addEventListener("pointercancel", onPointerCancel, true);
    sheetEl.addEventListener("click", onClickCapture, true);
    doc.addEventListener("visibilitychange", onVisibilityChange);
    win?.addEventListener("blur", cancelGesture);
    win?.visualViewport?.addEventListener("resize", anim.syncVisualViewport);
    win?.visualViewport?.addEventListener("scroll", anim.syncVisualViewport);

    return () => {
      controllerRef.current = null;
      releaseGesture();
      anim.dispose();
      resizeObserver?.disconnect();
      sheetEl.removeEventListener("touchstart", onTouchStart);
      sheetEl.removeEventListener("pointerdown", onPointerDown);
      doc.removeEventListener("pointerup", onPointerUp, true);
      doc.removeEventListener("pointercancel", onPointerCancel, true);
      sheetEl.removeEventListener("click", onClickCapture, true);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("blur", cancelGesture);
      win?.visualViewport?.removeEventListener("resize", anim.syncVisualViewport);
      win?.visualViewport?.removeEventListener("scroll", anim.syncVisualViewport);
    };
  }, [enabled, mounted, rootRef, sheetRef, scrimRef, dragDismissedRef]);

  useLayoutEffect(() => {
    if (!enabled || !mounted) return;
    controllerRef.current?.syncState(open, leaving);
  }, [enabled, mounted, open, leaving]);
}
