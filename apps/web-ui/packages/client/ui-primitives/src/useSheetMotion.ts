/**
 * Shared vertical sheet & mobile modal gesture and WAAPI spring choreography:
 * - Whole-sheet 1:1 drag with at-top scrollable takeover and protected-target guards
 * - Momentum projection dismiss (`projectMomentum`) & boundary damping (`rubberBand`)
 * - Velocity-preserving `linear()` WAAPI springs, interruptible mid-flight
 * - Synced scrim opacity, visualViewport keyboard alignment, nested top-layer gating,
 *   and reduced-motion opacity fades with live finger tracking preserved
 */
import { useLayoutEffect, useRef, type RefObject } from "react";
import { replaceMotionLease } from "./layout-motion-gate.ts";
import { triggerMobileHapticImpact } from "./mobile-haptics.ts";
import {
  classifySheetMove,
  computeReleaseVelocity,
  computeSheetScrimOpacity,
  computeSheetSpring,
  inspectSheetTouchStart,
  invertSheetDragOffset,
  mapSheetDragOffset,
  SHEET_CLAIM_THRESHOLD_PX,
  SHEET_DISMISS_SPRING,
  SHEET_ENTER_SPRING,
  SHEET_FALLBACK_EASING,
  SHEET_REDUCED_FADE_MS,
  SHEET_SNAP_BACK_SPRING,
  SHEET_VELOCITY_WINDOW_MS,
  shouldDismissSheet,
  shouldPreemptTouchScroll,
  type SheetDragSample,
} from "./sheet-gesture.ts";
import { topModal } from "./useModalLayer.ts";

export interface UseSheetMotionOptions {
  /** Enable vertical sheet motion and drag gestures (false for desktop centered modals). */
  readonly enabled: boolean;
  /** Whether the overlay DOM is currently mounted. */
  readonly mounted: boolean;
  /** Logical open prop from the caller. */
  readonly open: boolean;
  /** True while `usePresenceExit` is retaining the DOM for a programmatic exit. */
  readonly leaving: boolean;
  /** Whether backdrop / swipe-down can close this sheet; false gives rubber-band + snap-back. */
  readonly dismissible: boolean;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly sheetRef: RefObject<HTMLDivElement | null>;
  readonly scrimRef: RefObject<HTMLDivElement | null>;
  readonly dragDismissedRef: { current: boolean };
  readonly onDismiss: () => void;
}

type MotionPhase =
  "idle" | "entering" | "dragging" | "settling" | "dismissing" | "dismissed" | "leaving";

const OFFSCREEN_SHADOW_BUFFER_PX = 16;
const KEYBOARD_INSET_THRESHOLD_PX = 80;

function roundHalfPx(value: number): number {
  return Math.round(value * 2) / 2;
}

function formatTranslateY(y: number): string {
  return `translate3d(0, ${roundHalfPx(y)}px, 0)`;
}

function isReducedMotion(win: Window | null): boolean {
  if (win === null || typeof win.matchMedia !== "function") return false;
  return win.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readVisualTranslateY(el: HTMLElement, fallback: number): number {
  const view = el.ownerDocument.defaultView;
  if (view === null || typeof view.getComputedStyle !== "function") return fallback;
  try {
    const transform = view.getComputedStyle(el).transform;
    if (!transform || transform === "none") return 0;
    if (typeof DOMMatrixReadOnly !== "undefined") {
      const matrix = new DOMMatrixReadOnly(transform);
      if (Number.isFinite(matrix.m42)) return matrix.m42;
    }
    const match = transform.match(/matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)/);
    if (match?.[1] !== undefined) {
      const parsed = Number.parseFloat(match[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch {
    // Fall back to tracked offset when computed matrix is unavailable.
  }
  return fallback;
}

function readVisualOpacity(el: HTMLElement, fallback: number): number {
  const view = el.ownerDocument.defaultView;
  if (view === null || typeof view.getComputedStyle !== "function") return fallback;
  try {
    const parsed = Number.parseFloat(view.getComputedStyle(el).opacity);
    if (Number.isFinite(parsed)) return Math.max(0, Math.min(1, parsed));
  } catch {
    // Fall back when computed opacity is unavailable.
  }
  return fallback;
}

function hasActiveSelection(doc: Document): boolean {
  try {
    const sel = doc.getSelection();
    return sel !== null && !sel.isCollapsed;
  } catch {
    return false;
  }
}

function findTouchById(touches: TouchList, id: number): Touch | null {
  for (let i = 0; i < touches.length; i += 1) {
    const item = touches.item(i);
    if (item !== null && item.identifier === id) return item;
  }
  return null;
}

function isTopSheetLayer(doc: Document, sheetEl: HTMLElement): boolean {
  if (sheetEl.closest("[inert], [hidden]") !== null) return false;
  if (topModal(doc) !== sheetEl) return false;
  const openNativeDialog = doc.querySelector("dialog[open]");
  if (openNativeDialog !== null && !sheetEl.contains(openNativeDialog)) return false;
  return true;
}

function blurFocusedDescendant(doc: Document, sheetEl: HTMLElement): void {
  const active = doc.activeElement;
  if (
    active instanceof HTMLElement &&
    sheetEl.contains(active) &&
    active.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])')
  ) {
    active.blur();
  }
}

interface MotionController {
  syncState(open: boolean, leaving: boolean): void;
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
  if (open && !leaving && dragDismissedRef.current) {
    dragDismissedRef.current = false;
  }

  const dismissibleRef = useRef(dismissible);
  dismissibleRef.current = dismissible;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const openRef = useRef(open);
  openRef.current = open;
  const leavingRef = useRef(leaving);
  leavingRef.current = leaving;

  const controllerRef = useRef<MotionController | null>(null);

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
    const motionScope = sheetEl;

    let phase: MotionPhase = "idle";
    let currentY = 0;
    let sheetHeight = 360;
    let offscreenY = 380;
    let vvOffsetTop = 0;
    let pendingKeyboardInset: number | null = null;
    let appliedKeyboardInset = 0;

    let sheetAnim: Animation | null = null;
    let scrimAnim: Animation | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    let bounceFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let dragRaf: number | null = null;
    let animGen = 0;
    let releaseLease: (() => void) | null = null;

    let touchSequenceActive = false;
    let moveListening = false;
    let touchMoveListening = false;
    let touchEndListening = false;
    let selectionListening = false;
    let selectionActive = false;
    let suppressClick = false;
    let capturedEl: HTMLElement | null = null;
    const activeTouchPointers = new Set<number>();

    interface ActiveGesture {
      id: number;
      source: "touch" | "pointer";
      pointerType: string;
      startX: number;
      startPointerY: number;
      baseRawY: number;
      isDirect: boolean;
      hasHorizontalScroller: boolean;
      claimed: boolean;
      caughtMidFlight: boolean;
      hasDragged: boolean;
      samples: SheetDragSample[];
    }
    let gesture: ActiveGesture | null = null;

    const acquireLease = (): void => {
      releaseLease?.();
      releaseLease = replaceMotionLease(motionScope, "sheet-motion");
    };

    const endLease = (): void => {
      releaseLease?.();
      releaseLease = null;
    };

    const clearTimers = (): void => {
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (bounceFallbackTimer !== null) {
        clearTimeout(bounceFallbackTimer);
        bounceFallbackTimer = null;
      }
    };

    const stopAnimations = (captureVisual: boolean): void => {
      if (captureVisual && sheetAnim !== null) {
        currentY = readVisualTranslateY(sheetEl, currentY);
      }
      animGen += 1;
      clearTimers();
      if (sheetAnim !== null) {
        sheetAnim.onfinish = null;
        sheetAnim.oncancel = null;
        sheetAnim.cancel();
        sheetAnim = null;
      }
      if (scrimAnim !== null) {
        scrimAnim.onfinish = null;
        scrimAnim.oncancel = null;
        scrimAnim.cancel();
        scrimAnim = null;
      }
      if (dragRaf !== null) {
        cancelAnimationFrame(dragRaf);
        dragRaf = null;
      }
    };

    const measureSheet = (): void => {
      const rootRect = rootEl.getBoundingClientRect();
      const sheetRect = sheetEl.getBoundingClientRect();
      const height = Math.max(sheetEl.offsetHeight, Math.round(sheetRect.height));
      if (height > 0) {
        sheetHeight = height;
        // Measure distance from the resting top edge to past the root bottom edge,
        // compensating for any live transform so floating cards clear bottom safe-area too.
        const liveY = sheetAnim !== null ? readVisualTranslateY(sheetEl, currentY) : currentY;
        const restingTop = sheetRect.top - liveY;
        const travel =
          rootRect.bottom > restingTop
            ? Math.ceil(rootRect.bottom - restingTop) + OFFSCREEN_SHADOW_BUFFER_PX
            : height + OFFSCREEN_SHADOW_BUFFER_PX;
        offscreenY = Math.max(height + OFFSCREEN_SHADOW_BUFFER_PX, travel);
      }
    };

    const applyKeyboardInset = (inset: number): void => {
      if (inset === appliedKeyboardInset) return;
      appliedKeyboardInset = inset;
      if (inset > 0) {
        rootEl.style.setProperty("--dsh-sheet-keyboard-inset", `${inset}px`);
        rootEl.setAttribute("data-keyboard-open", "true");
      } else {
        rootEl.style.removeProperty("--dsh-sheet-keyboard-inset");
        rootEl.removeAttribute("data-keyboard-open");
      }
    };

    const syncVisualViewport = (): void => {
      const vv = win?.visualViewport;
      if (vv === undefined || vv === null || win === null) {
        vvOffsetTop = 0;
        if (gesture === null) applyKeyboardInset(0);
        else pendingKeyboardInset = 0;
        return;
      }
      const unzoomed = Math.abs(vv.scale - 1) < 0.02;
      vvOffsetTop = unzoomed ? Math.max(0, vv.offsetTop) : 0;
      const rawInset = unzoomed
        ? Math.max(0, Math.round(win.innerHeight - (vv.height + vv.offsetTop)))
        : 0;
      const nextInset = rawInset >= KEYBOARD_INSET_THRESHOLD_PX ? rawInset : 0;
      // Freeze layout inset while actively dragging so the sheet's anchor never shifts mid-gesture.
      if (gesture !== null) {
        pendingKeyboardInset = nextInset;
      } else {
        pendingKeyboardInset = null;
        applyKeyboardInset(nextInset);
        if (phase === "idle") measureSheet();
      }
    };

    const flushPendingKeyboardInset = (): void => {
      if (pendingKeyboardInset !== null) {
        const inset = pendingKeyboardInset;
        pendingKeyboardInset = null;
        applyKeyboardInset(inset);
      }
    };

    const paintDrag = (offsetY: number): void => {
      currentY = offsetY;
      sheetEl.style.transform = formatTranslateY(offsetY);
      scrimEl.style.opacity = String(computeSheetScrimOpacity(offsetY, offscreenY));
    };

    const scheduleDragPaint = (): void => {
      if (dragRaf !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        paintDrag(currentY);
        return;
      }
      dragRaf = requestAnimationFrame(() => {
        dragRaf = null;
        paintDrag(currentY);
      });
    };

    const clearRestingInlineStyles = (): void => {
      sheetEl.style.transform = "";
      sheetEl.style.opacity = "";
      scrimEl.style.opacity = "";
      rootEl.removeAttribute("data-sheet-dragging");
    };

    const runEnter = (fromCurrentVisual: boolean): void => {
      const reduced = isReducedMotion(win);
      const startY = fromCurrentVisual ? readVisualTranslateY(sheetEl, offscreenY) : offscreenY;
      const startSheetOpacity = fromCurrentVisual ? readVisualOpacity(sheetEl, 0) : 0;
      const startScrimOpacity = fromCurrentVisual
        ? readVisualOpacity(scrimEl, computeSheetScrimOpacity(startY, offscreenY))
        : 0;

      stopAnimations(false);
      measureSheet();
      const effectiveStartY = fromCurrentVisual ? startY : offscreenY;
      currentY = 0;
      clearRestingInlineStyles();

      if (typeof sheetEl.animate !== "function" || typeof scrimEl.animate !== "function") {
        phase = "idle";
        endLease();
        return;
      }

      if (reduced) {
        phase = "entering";
        const gen = ++animGen;
        const finish = (): void => {
          if (gen !== animGen) return;
          clearTimers();
          sheetAnim = null;
          scrimAnim = null;
          phase = "idle";
          endLease();
        };
        try {
          sheetAnim = sheetEl.animate([{ opacity: startSheetOpacity }, { opacity: 1 }], {
            duration: SHEET_REDUCED_FADE_MS,
            easing: "ease-out",
          });
          scrimAnim = scrimEl.animate([{ opacity: startScrimOpacity }, { opacity: 1 }], {
            duration: SHEET_REDUCED_FADE_MS,
            easing: "ease-out",
          });
          sheetAnim.onfinish = finish;
          settleTimer = setTimeout(finish, SHEET_REDUCED_FADE_MS + 60);
        } catch {
          finish();
        }
        return;
      }

      if (Math.abs(effectiveStartY) < 0.5) {
        phase = "idle";
        endLease();
        return;
      }

      const { duration, easing, monotonicEasing } = computeSheetSpring(
        effectiveStartY,
        0,
        0,
        SHEET_ENTER_SPRING,
      );
      if (duration <= 0) {
        phase = "idle";
        endLease();
        return;
      }

      phase = "entering";
      acquireLease();
      const gen = ++animGen;
      const finish = (): void => {
        if (gen !== animGen) return;
        clearTimers();
        sheetAnim = null;
        scrimAnim = null;
        currentY = 0;
        phase = "idle";
        clearRestingInlineStyles();
        endLease();
      };
      try {
        sheetAnim = sheetEl.animate(
          [{ transform: formatTranslateY(effectiveStartY) }, { transform: formatTranslateY(0) }],
          { duration, easing },
        );
        scrimAnim = scrimEl.animate([{ opacity: startScrimOpacity }, { opacity: 1 }], {
          duration,
          easing: monotonicEasing,
        });
        sheetAnim.onfinish = finish;
        settleTimer = setTimeout(finish, duration + 80);
      } catch {
        finish();
      }
    };

    const runSnapBack = (startY: number, velocityPxPerMs: number): void => {
      const reduced = isReducedMotion(win);
      const startScrim = computeSheetScrimOpacity(startY, offscreenY);
      stopAnimations(false);
      currentY = 0;
      clearRestingInlineStyles();

      if (
        Math.abs(startY) < 0.5 ||
        typeof sheetEl.animate !== "function" ||
        typeof scrimEl.animate !== "function"
      ) {
        phase = "idle";
        flushPendingKeyboardInset();
        endLease();
        return;
      }

      const timing = reduced
        ? {
            duration: SHEET_REDUCED_FADE_MS,
            easing: SHEET_FALLBACK_EASING,
            monotonicEasing: SHEET_FALLBACK_EASING,
          }
        : computeSheetSpring(startY, 0, velocityPxPerMs, SHEET_SNAP_BACK_SPRING);

      if (timing.duration <= 0) {
        phase = "idle";
        flushPendingKeyboardInset();
        endLease();
        return;
      }

      phase = "settling";
      acquireLease();
      const gen = ++animGen;
      const finish = (): void => {
        if (gen !== animGen) return;
        clearTimers();
        sheetAnim = null;
        scrimAnim = null;
        currentY = 0;
        phase = "idle";
        clearRestingInlineStyles();
        flushPendingKeyboardInset();
        endLease();
      };
      try {
        sheetAnim = sheetEl.animate(
          [{ transform: formatTranslateY(startY) }, { transform: formatTranslateY(0) }],
          { duration: timing.duration, easing: timing.easing },
        );
        scrimAnim = scrimEl.animate([{ opacity: startScrim }, { opacity: 1 }], {
          duration: timing.duration,
          easing: timing.monotonicEasing,
        });
        sheetAnim.onfinish = finish;
        settleTimer = setTimeout(finish, timing.duration + 80);
      } catch {
        finish();
      }
    };

    const runDragDismiss = (startY: number, velocityPxPerMs: number): void => {
      const reduced = isReducedMotion(win);
      const startScrim = computeSheetScrimOpacity(startY, offscreenY);
      stopAnimations(false);
      triggerMobileHapticImpact("light");
      blurFocusedDescendant(doc, sheetEl);

      const commitDismiss = (): void => {
        phase = "dismissed";
        dragDismissedRef.current = true;
        endLease();
        onDismissRef.current();
        // Safety recovery: if caller's onClose refused to close (e.g. unsaved guard),
        // smoothly spring the sheet back instead of leaving it hidden off-screen.
        bounceFallbackTimer = setTimeout(() => {
          bounceFallbackTimer = null;
          if (openRef.current && !leavingRef.current && phase === "dismissed") {
            dragDismissedRef.current = false;
            runEnter(true);
          }
        }, 48);
      };

      if (typeof sheetEl.animate !== "function" || typeof scrimEl.animate !== "function") {
        currentY = offscreenY;
        sheetEl.style.transform = formatTranslateY(offscreenY);
        scrimEl.style.opacity = "0";
        commitDismiss();
        return;
      }

      if (reduced) {
        phase = "dismissing";
        sheetEl.style.transform = formatTranslateY(startY);
        sheetEl.style.opacity = "0";
        scrimEl.style.opacity = "0";
        const gen = ++animGen;
        const finish = (): void => {
          if (gen !== animGen) return;
          clearTimers();
          sheetAnim = null;
          scrimAnim = null;
          commitDismiss();
        };
        try {
          sheetAnim = sheetEl.animate([{ opacity: 1 }, { opacity: 0 }], {
            duration: SHEET_REDUCED_FADE_MS,
            easing: "ease-in",
          });
          scrimAnim = scrimEl.animate([{ opacity: startScrim }, { opacity: 0 }], {
            duration: SHEET_REDUCED_FADE_MS,
            easing: "ease-in",
          });
          sheetAnim.onfinish = finish;
          settleTimer = setTimeout(finish, SHEET_REDUCED_FADE_MS + 60);
        } catch {
          finish();
        }
        return;
      }

      const targetY = Math.max(offscreenY, startY + 24);
      const { duration, easing, monotonicEasing } = computeSheetSpring(
        startY,
        targetY,
        velocityPxPerMs,
        SHEET_DISMISS_SPRING,
      );
      currentY = targetY;
      sheetEl.style.transform = formatTranslateY(targetY);
      scrimEl.style.opacity = "0";

      if (duration <= 0) {
        commitDismiss();
        return;
      }

      phase = "dismissing";
      acquireLease();
      const gen = ++animGen;
      const finish = (): void => {
        if (gen !== animGen) return;
        clearTimers();
        sheetAnim = null;
        scrimAnim = null;
        commitDismiss();
      };
      try {
        sheetAnim = sheetEl.animate(
          [{ transform: formatTranslateY(startY) }, { transform: formatTranslateY(targetY) }],
          { duration, easing },
        );
        scrimAnim = scrimEl.animate([{ opacity: startScrim }, { opacity: 0 }], {
          duration,
          easing: monotonicEasing,
        });
        sheetAnim.onfinish = finish;
        settleTimer = setTimeout(finish, duration + 80);
      } catch {
        finish();
      }
    };

    const runProgrammaticExit = (): void => {
      if (dragDismissedRef.current || phase === "dismissed") return;
      const reduced = isReducedMotion(win);
      const startY = sheetAnim !== null ? readVisualTranslateY(sheetEl, currentY) : currentY;
      const startSheetOpacity = readVisualOpacity(sheetEl, 1);
      const startScrimOpacity = readVisualOpacity(
        scrimEl,
        computeSheetScrimOpacity(startY, offscreenY),
      );
      stopAnimations(false);
      measureSheet();
      blurFocusedDescendant(doc, sheetEl);

      if (typeof sheetEl.animate !== "function" || typeof scrimEl.animate !== "function") {
        phase = "leaving";
        return;
      }

      phase = "leaving";
      if (reduced) {
        sheetEl.style.opacity = "0";
        scrimEl.style.opacity = "0";
        const gen = ++animGen;
        const finish = (): void => {
          if (gen !== animGen) return;
          clearTimers();
          sheetAnim = null;
          scrimAnim = null;
          endLease();
        };
        try {
          sheetAnim = sheetEl.animate([{ opacity: startSheetOpacity }, { opacity: 0 }], {
            duration: SHEET_REDUCED_FADE_MS,
            easing: "ease-in",
          });
          scrimAnim = scrimEl.animate([{ opacity: startScrimOpacity }, { opacity: 0 }], {
            duration: SHEET_REDUCED_FADE_MS,
            easing: "ease-in",
          });
          sheetAnim.onfinish = finish;
          settleTimer = setTimeout(finish, SHEET_REDUCED_FADE_MS + 60);
        } catch {
          finish();
        }
        return;
      }

      const targetY = Math.max(offscreenY, startY + 24);
      const { duration, easing, monotonicEasing } = computeSheetSpring(
        startY,
        targetY,
        0,
        SHEET_ENTER_SPRING,
      );
      currentY = targetY;
      sheetEl.style.transform = formatTranslateY(targetY);
      scrimEl.style.opacity = "0";
      if (duration <= 0) {
        endLease();
        return;
      }

      acquireLease();
      const gen = ++animGen;
      const finish = (): void => {
        if (gen !== animGen) return;
        clearTimers();
        sheetAnim = null;
        scrimAnim = null;
        endLease();
      };
      try {
        sheetAnim = sheetEl.animate(
          [{ transform: formatTranslateY(startY) }, { transform: formatTranslateY(targetY) }],
          { duration, easing },
        );
        scrimAnim = scrimEl.animate([{ opacity: startScrimOpacity }, { opacity: 0 }], {
          duration,
          easing: monotonicEasing,
        });
        sheetAnim.onfinish = finish;
        settleTimer = setTimeout(finish, duration + 80);
      } catch {
        finish();
      }
    };

    const capturePointer = (target: HTMLElement, id: number): void => {
      if (typeof target.setPointerCapture !== "function") return;
      try {
        target.setPointerCapture(id);
        capturedEl = target;
      } catch {
        // Ignore synthetic or already-ended pointers.
      }
    };

    const releasePointer = (id: number): void => {
      const target = capturedEl;
      capturedEl = null;
      if (target === null) return;
      try {
        if (
          typeof target.hasPointerCapture === "function" &&
          typeof target.releasePointerCapture === "function" &&
          target.hasPointerCapture(id)
        ) {
          target.releasePointerCapture(id);
        }
      } catch {
        // Ignore if capture was already released.
      }
    };

    const onSelectionChange = (): void => {
      selectionActive = hasActiveSelection(doc);
    };

    const attachSelectionWatch = (): void => {
      if (selectionListening) return;
      selectionListening = true;
      selectionActive = hasActiveSelection(doc);
      doc.addEventListener("selectionchange", onSelectionChange);
    };

    const detachSelectionWatch = (): void => {
      if (!selectionListening) return;
      selectionListening = false;
      selectionActive = false;
      doc.removeEventListener("selectionchange", onSelectionChange);
    };

    let onTouchMove: (event: TouchEvent) => void = () => {};
    let onTouchEnd: (event: TouchEvent) => void = () => {};
    let onTouchCancel: (event: TouchEvent) => void = () => {};
    let onPointerMove: (event: PointerEvent) => void = () => {};

    const attachTouchListeners = (): void => {
      if (!touchMoveListening) {
        touchMoveListening = true;
        rootEl.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
      }
      if (!touchEndListening) {
        touchEndListening = true;
        doc.addEventListener("touchend", onTouchEnd, true);
        doc.addEventListener("touchcancel", onTouchCancel, true);
      }
    };

    const detachTouchListeners = (): void => {
      if (touchMoveListening) {
        touchMoveListening = false;
        rootEl.removeEventListener("touchmove", onTouchMove, true);
      }
      if (touchEndListening) {
        touchEndListening = false;
        doc.removeEventListener("touchend", onTouchEnd, true);
        doc.removeEventListener("touchcancel", onTouchCancel, true);
      }
    };

    const attachPointerMove = (): void => {
      if (moveListening) return;
      moveListening = true;
      doc.addEventListener("pointermove", onPointerMove, true);
    };

    const detachPointerMove = (): void => {
      if (!moveListening) return;
      moveListening = false;
      doc.removeEventListener("pointermove", onPointerMove, true);
    };

    const releaseGesture = (): void => {
      const active = gesture;
      gesture = null;
      detachTouchListeners();
      detachPointerMove();
      detachSelectionWatch();
      rootEl.removeAttribute("data-sheet-dragging");
      if (active?.claimed) suppressClick = true;
      if (active !== null) releasePointer(active.id);
    };

    const cancelGesture = (): void => {
      const active = gesture;
      if (active === null) return;
      const shouldRecover = active.claimed || active.caughtMidFlight;
      releaseGesture();
      if (!shouldRecover) {
        flushPendingKeyboardInset();
        return;
      }
      runSnapBack(currentY, 0);
    };

    const beginGesture = (
      id: number,
      source: "touch" | "pointer",
      pointerType: string,
      clientX: number,
      clientY: number,
      timeStamp: number,
      isDirect: boolean,
      hasHorizontalScroller: boolean,
    ): void => {
      const pointerY = clientY - vvOffsetTop;
      let caughtMidFlight = false;
      let baseRawY = 0;

      // Catching a sheet mid-dismiss or mid-snapback immediately freezes it under the finger
      // and tracks 1:1 from pixel 1; during enter we wait for drag claim so taps still fire.
      if (phase === "dismissing" || phase === "settling") {
        stopAnimations(true);
        sheetEl.style.opacity = "";
        paintDrag(currentY);
        caughtMidFlight = true;
        baseRawY = invertSheetDragOffset(currentY, sheetHeight, dismissibleRef.current);
        phase = "dragging";
        acquireLease();
        rootEl.setAttribute("data-sheet-dragging", "true");
      } else if (phase === "idle") {
        measureSheet();
      }

      gesture = {
        id,
        source,
        pointerType,
        startX: clientX,
        startPointerY: pointerY,
        baseRawY,
        isDirect: caughtMidFlight ? true : isDirect,
        hasHorizontalScroller: caughtMidFlight ? false : hasHorizontalScroller,
        claimed: caughtMidFlight,
        caughtMidFlight,
        hasDragged: false,
        samples: [{ offsetY: currentY, time: timeStamp }],
      };

      attachSelectionWatch();
      if (source === "touch") {
        attachTouchListeners();
      } else {
        attachPointerMove();
      }
    };

    const updateDrag = (pointerY: number, timeStamp: number, immediate: boolean): void => {
      const active = gesture;
      if (active === null) return;
      const rawY = active.baseRawY + (pointerY - active.startPointerY);
      const offsetY = mapSheetDragOffset(rawY, sheetHeight, dismissibleRef.current);
      currentY = offsetY;
      active.samples.push({ offsetY, time: timeStamp });
      while (
        active.samples.length > 2 &&
        timeStamp - active.samples[0]!.time > SHEET_VELOCITY_WINDOW_MS
      ) {
        active.samples.shift();
      }
      if (immediate) {
        if (dragRaf !== null) {
          cancelAnimationFrame(dragRaf);
          dragRaf = null;
        }
        paintDrag(offsetY);
      } else {
        scheduleDragPaint();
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
      if (selectionActive) {
        cancelGesture();
        return;
      }

      const pointerY = clientY - vvOffsetTop;
      const dx = clientX - active.startX;
      const dy = pointerY - active.startPointerY;

      if (!active.claimed) {
        const moveInput = {
          dx,
          dy,
          isDirect: active.isDirect,
          hasHorizontalScroller: active.hasHorizontalScroller,
        };
        const decision = classifySheetMove(moveInput);
        if (decision === "cancel") {
          cancelGesture();
          return;
        }
        if (decision === "wait") {
          if (
            active.source === "touch" &&
            shouldPreemptTouchScroll(moveInput) &&
            event.cancelable
          ) {
            event.preventDefault();
          }
          return;
        }

        // Claim the gesture: capture live position if interrupting an enter animation.
        if (sheetAnim !== null) {
          stopAnimations(true);
          sheetEl.style.opacity = "";
          active.baseRawY = invertSheetDragOffset(currentY, sheetHeight, dismissibleRef.current);
          active.startPointerY = pointerY;
        } else if (!active.caughtMidFlight) {
          // Shift start past the activation deadzone so slow drags emerge smoothly from 0px.
          active.startPointerY += Math.sign(dy) * SHEET_CLAIM_THRESHOLD_PX;
        }
        active.claimed = true;
        active.hasDragged = true;
        active.samples = [{ offsetY: currentY, time: timeStamp }];
        phase = "dragging";
        acquireLease();
        rootEl.setAttribute("data-sheet-dragging", "true");
        if (active.source === "touch") {
          if (event.cancelable) event.preventDefault();
        } else if (active.pointerType === "touch") {
          capturePointer(sheetEl, active.id);
        }
      } else {
        if (!active.hasDragged && Math.abs(dy) >= 4) {
          active.hasDragged = true;
        }
        if (event.cancelable) {
          event.preventDefault();
        }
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
        (active.pointerType === "touch" && !noRemainingTouches) ||
        selectionActive
      ) {
        cancelGesture();
        return;
      }

      if (active.claimed) {
        if (active.pointerType !== "touch" && event.cancelable) event.preventDefault();
        updateDrag(clientY - vvOffsetTop, timeStamp, true);
      }

      const velocityPxPerMs = active.hasDragged
        ? computeReleaseVelocity(active.samples, timeStamp)
        : 0;
      const offsetY = currentY;
      const shouldEvaluateDismiss = active.hasDragged;
      releaseGesture();

      // Catching a mid-flight closing sheet with a stationary tap reopens it cleanly.
      const dismiss =
        shouldEvaluateDismiss &&
        shouldDismissSheet({
          offsetY,
          velocityPxPerMs,
          sheetHeight,
          dismissible: dismissibleRef.current,
        });

      if (dismiss) {
        runDragDismiss(offsetY, velocityPxPerMs);
      } else {
        runSnapBack(offsetY, velocityPxPerMs);
      }
    };

    onTouchMove = (event: TouchEvent): void => {
      const active = gesture;
      if (active === null || active.source !== "touch") return;
      if (event.touches.length !== 1) {
        cancelGesture();
        return;
      }
      const touch = findTouchById(event.touches, active.id);
      if (touch === null) {
        cancelGesture();
        return;
      }
      handleMove(touch.clientX, touch.clientY, event.timeStamp, event);
    };

    onTouchEnd = (event: TouchEvent): void => {
      if (event.touches.length === 0) touchSequenceActive = false;
      const active = gesture;
      if (active === null || active.source !== "touch") return;
      const touch = findTouchById(event.changedTouches, active.id);
      if (touch === null) return;
      finishGesture(
        touch.clientY,
        event.timeStamp,
        event.defaultPrevented,
        event.touches.length === 0,
        event,
      );
    };

    onTouchCancel = (event: TouchEvent): void => {
      if (event.touches.length === 0) touchSequenceActive = false;
      if (gesture !== null && gesture.source === "touch") {
        cancelGesture();
      }
    };

    const onTouchStart = (event: TouchEvent): void => {
      if (leavingRef.current) return;
      if (event.touches.length !== 1) {
        cancelGesture();
        return;
      }
      suppressClick = false;
      if (gesture !== null) {
        if (gesture.source !== "touch") cancelGesture();
        else return;
      }
      if (!isTopSheetLayer(doc, sheetEl) || hasActiveSelection(doc)) return;
      const touch = event.touches.item(0);
      const origin = event.target;
      if (touch === null || !(origin instanceof Element)) return;
      const inspection = inspectSheetTouchStart(sheetEl, origin);
      if (!inspection.allowed) return;
      touchSequenceActive = true;
      beginGesture(
        touch.identifier,
        "touch",
        "touch",
        touch.clientX,
        touch.clientY,
        event.timeStamp,
        inspection.isDirect,
        inspection.hasHorizontalScroller,
      );
    };

    onPointerMove = (event: PointerEvent): void => {
      const active = gesture;
      if (active === null || active.source !== "pointer" || active.id !== event.pointerId) return;
      if (
        event.defaultPrevented ||
        (active.pointerType === "touch" && activeTouchPointers.size !== 1)
      ) {
        cancelGesture();
        return;
      }
      handleMove(event.clientX, event.clientY, event.timeStamp, event);
    };

    const onPointerDown = (event: PointerEvent): void => {
      if (leavingRef.current) return;
      if (event.pointerType === "touch") {
        if (touchSequenceActive) return;
        if (gesture !== null && gesture.pointerType !== "touch") cancelGesture();
        if (gesture === null && event.isPrimary) activeTouchPointers.clear();
        activeTouchPointers.add(event.pointerId);
        if (activeTouchPointers.size !== 1 || !event.isPrimary) {
          cancelGesture();
          return;
        }
        suppressClick = false;
        if (gesture !== null || !isTopSheetLayer(doc, sheetEl) || hasActiveSelection(doc)) return;
        const origin = event.target;
        if (!(origin instanceof Element)) return;
        const inspection = inspectSheetTouchStart(sheetEl, origin);
        if (!inspection.allowed) return;
        beginGesture(
          event.pointerId,
          "pointer",
          "touch",
          event.clientX,
          event.clientY,
          event.timeStamp,
          inspection.isDirect,
          inspection.hasHorizontalScroller,
        );
        return;
      }

      // Mouse / pen drags are restricted to the grab handle so desktop text selection is never stolen.
      touchSequenceActive = false;
      if (gesture !== null && gesture.id !== event.pointerId) cancelGesture();
      suppressClick = false;
      if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
      if (gesture !== null || !isTopSheetLayer(doc, sheetEl)) return;
      const origin = event.target;
      if (!(origin instanceof Element)) return;
      const handle = origin.closest<HTMLElement>("[data-sheet-drag-handle]");
      if (handle === null || !sheetEl.contains(handle)) return;

      beginGesture(
        event.pointerId,
        "pointer",
        event.pointerType,
        event.clientX,
        event.clientY,
        event.timeStamp,
        true,
        false,
      );
      capturePointer(handle, event.pointerId);
    };

    const onPointerUp = (event: PointerEvent): void => {
      if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
      if (gesture !== null && gesture.source === "pointer" && gesture.id === event.pointerId) {
        finishGesture(
          event.clientY,
          event.timeStamp,
          event.defaultPrevented,
          activeTouchPointers.size === 0,
          event,
        );
      }
    };

    const onPointerCancel = (event: PointerEvent): void => {
      if (event.pointerType === "touch") activeTouchPointers.delete(event.pointerId);
      if (
        gesture !== null &&
        gesture.source === "pointer" &&
        (gesture.id === event.pointerId ||
          (gesture.pointerType === "touch" && event.pointerType === "touch"))
      ) {
        cancelGesture();
      }
    };

    const onClickCapture = (event: MouseEvent): void => {
      if (gesture?.claimed || (suppressClick && event.detail !== 0)) {
        suppressClick = false;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };

    const resetPointers = (): void => {
      touchSequenceActive = false;
      activeTouchPointers.clear();
      cancelGesture();
    };

    const onVisibilityChange = (): void => {
      if (doc.visibilityState === "hidden") resetPointers();
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (gesture === null && phase === "idle") {
              measureSheet();
            }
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
          runProgrammaticExit();
        } else if (nextOpen) {
          dragDismissedRef.current = false;
          runEnter(true);
        }
      },
    };

    syncVisualViewport();
    measureSheet();
    if (!leavingRef.current && openRef.current) {
      runEnter(false);
    }

    sheetEl.addEventListener("touchstart", onTouchStart, { passive: true });
    sheetEl.addEventListener("pointerdown", onPointerDown);
    doc.addEventListener("pointerup", onPointerUp, true);
    doc.addEventListener("pointercancel", onPointerCancel, true);
    sheetEl.addEventListener("click", onClickCapture, true);
    doc.addEventListener("visibilitychange", onVisibilityChange);
    win?.addEventListener("blur", resetPointers);
    win?.visualViewport?.addEventListener("resize", syncVisualViewport);
    win?.visualViewport?.addEventListener("scroll", syncVisualViewport);

    return () => {
      controllerRef.current = null;
      touchSequenceActive = false;
      activeTouchPointers.clear();
      releaseGesture();
      stopAnimations(false);
      endLease();
      resizeObserver?.disconnect();
      sheetEl.removeEventListener("touchstart", onTouchStart);
      sheetEl.removeEventListener("pointerdown", onPointerDown);
      doc.removeEventListener("pointerup", onPointerUp, true);
      doc.removeEventListener("pointercancel", onPointerCancel, true);
      sheetEl.removeEventListener("click", onClickCapture, true);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("blur", resetPointers);
      win?.visualViewport?.removeEventListener("resize", syncVisualViewport);
      win?.visualViewport?.removeEventListener("scroll", syncVisualViewport);
      clearRestingInlineStyles();
      applyKeyboardInset(0);
    };
  }, [enabled, mounted, rootRef, sheetRef, scrimRef]);

  useLayoutEffect(() => {
    if (!enabled || !mounted) return;
    controllerRef.current?.syncState(open, leaving);
  }, [enabled, mounted, open, leaving]);
}
