/**
 * Imperative WAAPI spring animator and visualViewport keyboard-inset tracker
 * shared by `BottomSheet` and mobile `Modal` via `useSheetMotion`.
 */
import {
  computeSpringCurve,
  GESTURE_FALLBACK_EASING,
  prefersReducedMotion,
  type SpringCurveOptions,
} from "./gesture-spring.ts";
import { replaceMotionLease } from "./layout-motion-gate.ts";
import { triggerMobileHapticImpact } from "./mobile-haptics.ts";
import * as sg from "./sheet-gesture.ts";

export type SheetMotionPhase =
  "idle" | "entering" | "dragging" | "settling" | "dismissing" | "dismissed" | "leaving";

interface AnimateToOptions {
  readonly nextPhase: SheetMotionPhase;
  readonly fromY: number;
  readonly toY: number;
  readonly velocityPxPerMs?: number;
  readonly spring: SpringCurveOptions;
  readonly fromScrim: number;
  readonly toScrim: number;
  readonly fromSheetOpacity?: number;
  readonly toSheetOpacity?: number;
  readonly fadeOnly?: boolean;
  readonly fadeEasing?: "ease-out" | "ease-in";
  readonly linearFallback?: boolean;
  readonly finalResting?: boolean;
  readonly onDone?: () => void;
}

export interface SheetAnimatorDeps {
  readonly rootEl: HTMLDivElement;
  readonly sheetEl: HTMLDivElement;
  readonly scrimEl: HTMLDivElement;
  readonly dragDismissedRef: { current: boolean };
  readonly isOpen: () => boolean;
  readonly isLeaving: () => boolean;
  readonly isGestureActive: () => boolean;
  readonly onDismiss: () => void;
}

export interface SheetAnimator {
  get phase(): SheetMotionPhase;
  set phase(value: SheetMotionPhase);
  get currentY(): number;
  set currentY(value: number);
  get sheetHeight(): number;
  get vvOffsetTop(): number;
  get hasRunningAnimation(): boolean;
  acquireLease(): void;
  stop(captureVisual: boolean): void;
  measure(): void;
  syncVisualViewport(): void;
  flushPendingKeyboardInset(): void;
  paintDrag(offsetY: number): void;
  scheduleDragPaint(): void;
  enter(fromCurrentVisual: boolean): void;
  snapBack(startY: number, velocityPxPerMs: number): void;
  dragDismiss(startY: number, velocityPxPerMs: number): void;
  programmaticExit(): void;
  dispose(): void;
}

export function createSheetAnimator(deps: SheetAnimatorDeps): SheetAnimator {
  const { rootEl, sheetEl, scrimEl, dragDismissedRef } = deps;
  const doc = sheetEl.ownerDocument;
  const win = doc.defaultView;

  let phase: SheetMotionPhase = "idle";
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

  const acquireLease = (): void => {
    releaseLease?.();
    releaseLease = replaceMotionLease(sheetEl, "sheet-motion");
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

  const stop = (captureVisual: boolean): void => {
    if (captureVisual && sheetAnim !== null) {
      currentY = sg.readVisualTranslateY(sheetEl, currentY);
    }
    animGen += 1;
    clearTimers();
    for (const anim of [sheetAnim, scrimAnim]) {
      if (anim !== null) {
        anim.onfinish = null;
        anim.oncancel = null;
        anim.cancel();
      }
    }
    sheetAnim = null;
    scrimAnim = null;
    if (dragRaf !== null) {
      cancelAnimationFrame(dragRaf);
      dragRaf = null;
    }
  };

  const measure = (): void => {
    const liveY = sheetAnim !== null ? sg.readVisualTranslateY(sheetEl, currentY) : currentY;
    const bounds = sg.measureSheetBounds(rootEl, sheetEl, liveY);
    if (bounds !== null) {
      sheetHeight = bounds.sheetHeight;
      offscreenY = bounds.offscreenY;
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
    const metrics = sg.readVisualViewportMetrics(win);
    vvOffsetTop = metrics.offsetTop;
    // Freeze layout inset while dragging so the sheet's anchor never shifts mid-gesture.
    if (deps.isGestureActive()) {
      pendingKeyboardInset = metrics.keyboardInset;
    } else {
      pendingKeyboardInset = null;
      applyKeyboardInset(metrics.keyboardInset);
      if (phase === "idle") measure();
    }
  };

  const flushPendingKeyboardInset = (): void => {
    if (pendingKeyboardInset === null) return;
    const inset = pendingKeyboardInset;
    pendingKeyboardInset = null;
    applyKeyboardInset(inset);
  };

  const clearRestingInlineStyles = (): void => {
    sheetEl.style.transform = "";
    sheetEl.style.opacity = "";
    scrimEl.style.opacity = "";
    rootEl.removeAttribute("data-sheet-dragging");
  };

  const paintDrag = (offsetY: number): void => {
    if (dragRaf !== null) {
      cancelAnimationFrame(dragRaf);
      dragRaf = null;
    }
    currentY = offsetY;
    sheetEl.style.transform = sg.formatSheetTranslateY(offsetY);
    scrimEl.style.opacity = String(sg.computeSheetScrimOpacity(offsetY, offscreenY));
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

  const animateTo = ({
    nextPhase,
    fromY,
    toY,
    velocityPxPerMs = 0,
    spring,
    fromScrim,
    toScrim,
    fromSheetOpacity = 1,
    toSheetOpacity = 1,
    fadeOnly = false,
    fadeEasing = "ease-out",
    linearFallback = false,
    finalResting = false,
    onDone,
  }: AnimateToOptions): void => {
    stop(false);
    currentY = toY;
    if (finalResting) {
      clearRestingInlineStyles();
    } else {
      sheetEl.style.transform = sg.formatSheetTranslateY(toY);
      sheetEl.style.opacity = fadeOnly ? String(toSheetOpacity) : "";
      scrimEl.style.opacity = String(toScrim);
    }

    const canWaapi = typeof sheetEl.animate === "function" && typeof scrimEl.animate === "function";
    const timing = fadeOnly
      ? { duration: sg.SHEET_REDUCED_FADE_MS, easing: fadeEasing }
      : linearFallback
        ? {
            duration: Math.abs(toY - fromY) < 0.5 ? 0 : sg.SHEET_REDUCED_FADE_MS,
            easing: GESTURE_FALLBACK_EASING,
          }
        : computeSpringCurve(toY - fromY, velocityPxPerMs * 1000, spring);

    if (!canWaapi || timing.duration <= 0) {
      phase = nextPhase;
      onDone?.();
      return;
    }

    phase = nextPhase;
    if (!fadeOnly) acquireLease();
    const gen = ++animGen;
    const finish = (): void => {
      if (gen !== animGen) return;
      clearTimers();
      sheetAnim = null;
      scrimAnim = null;
      onDone?.();
    };
    try {
      const sheetFrames: Keyframe[] = fadeOnly
        ? [{ opacity: fromSheetOpacity }, { opacity: toSheetOpacity }]
        : [
            { transform: sg.formatSheetTranslateY(fromY) },
            { transform: sg.formatSheetTranslateY(toY) },
          ];
      sheetAnim = sheetEl.animate(sheetFrames, timing);
      scrimAnim = scrimEl.animate([{ opacity: fromScrim }, { opacity: toScrim }], timing);
      sheetAnim.onfinish = finish;
      settleTimer = setTimeout(finish, timing.duration + 80);
    } catch {
      finish();
    }
  };

  const enter = (fromCurrentVisual: boolean): void => {
    const reduced = prefersReducedMotion();
    const startY = fromCurrentVisual ? sg.readVisualTranslateY(sheetEl, offscreenY) : offscreenY;
    const fromSheetOpacity = fromCurrentVisual ? sg.readVisualOpacity(sheetEl, 0) : 0;
    const fromScrim = fromCurrentVisual
      ? sg.readVisualOpacity(scrimEl, sg.computeSheetScrimOpacity(startY, offscreenY))
      : 0;
    stop(false);
    measure();
    animateTo({
      nextPhase: "entering",
      fromY: fromCurrentVisual ? startY : offscreenY,
      toY: 0,
      spring: sg.SHEET_ENTER_SPRING,
      fromScrim,
      toScrim: 1,
      fromSheetOpacity,
      toSheetOpacity: 1,
      fadeOnly: reduced,
      fadeEasing: "ease-out",
      finalResting: true,
      onDone: () => {
        phase = "idle";
        clearRestingInlineStyles();
        endLease();
      },
    });
  };

  const snapBack = (startY: number, velocityPxPerMs: number): void => {
    const reduced = prefersReducedMotion();
    animateTo({
      nextPhase: "settling",
      fromY: startY,
      toY: 0,
      velocityPxPerMs,
      spring: sg.SHEET_SNAP_BACK_SPRING,
      fromScrim: sg.computeSheetScrimOpacity(startY, offscreenY),
      toScrim: 1,
      fromSheetOpacity: 1,
      toSheetOpacity: 1,
      // Reduced motion fades. fadeOnly omits transform keyframes; finalResting
      // already cleared inline translate, so the sheet ends at rest without sliding.
      fadeOnly: reduced,
      fadeEasing: "ease-out",
      finalResting: true,
      onDone: () => {
        phase = "idle";
        clearRestingInlineStyles();
        flushPendingKeyboardInset();
        endLease();
      },
    });
  };

  const dragDismiss = (startY: number, velocityPxPerMs: number): void => {
    const reduced = prefersReducedMotion();
    triggerMobileHapticImpact("light");
    sg.blurFocusedDescendant(doc, sheetEl);
    animateTo({
      nextPhase: "dismissing",
      fromY: startY,
      toY: reduced ? startY : Math.max(offscreenY, startY + 24),
      velocityPxPerMs,
      spring: sg.SHEET_DISMISS_SPRING,
      fromScrim: sg.computeSheetScrimOpacity(startY, offscreenY),
      toScrim: 0,
      fromSheetOpacity: 1,
      toSheetOpacity: 0,
      fadeOnly: reduced,
      fadeEasing: "ease-in",
      onDone: () => {
        phase = "dismissed";
        dragDismissedRef.current = true;
        endLease();
        deps.onDismiss();
        // If caller's onClose refused to close (e.g. unsaved guard), spring back into view.
        bounceFallbackTimer = setTimeout(() => {
          bounceFallbackTimer = null;
          if (deps.isOpen() && !deps.isLeaving() && phase === "dismissed") {
            dragDismissedRef.current = false;
            enter(true);
          }
        }, 48);
      },
    });
  };

  const programmaticExit = (): void => {
    if (dragDismissedRef.current || phase === "dismissed") return;
    const reduced = prefersReducedMotion();
    const startY = sheetAnim !== null ? sg.readVisualTranslateY(sheetEl, currentY) : currentY;
    const fromSheetOpacity = sg.readVisualOpacity(sheetEl, 1);
    const fromScrim = sg.readVisualOpacity(
      scrimEl,
      sg.computeSheetScrimOpacity(startY, offscreenY),
    );
    stop(false);
    measure();
    sg.blurFocusedDescendant(doc, sheetEl);
    animateTo({
      nextPhase: "leaving",
      fromY: startY,
      toY: reduced ? startY : Math.max(offscreenY, startY + 24),
      spring: sg.SHEET_ENTER_SPRING,
      fromScrim,
      toScrim: 0,
      fromSheetOpacity,
      toSheetOpacity: 0,
      fadeOnly: reduced,
      fadeEasing: "ease-in",
      onDone: endLease,
    });
  };

  return {
    get phase() {
      return phase;
    },
    set phase(value: SheetMotionPhase) {
      phase = value;
    },
    get currentY() {
      return currentY;
    },
    set currentY(value: number) {
      currentY = value;
    },
    get sheetHeight() {
      return sheetHeight;
    },
    get vvOffsetTop() {
      return vvOffsetTop;
    },
    get hasRunningAnimation() {
      return sheetAnim !== null;
    },
    acquireLease,
    stop,
    measure,
    syncVisualViewport,
    flushPendingKeyboardInset,
    paintDrag,
    scheduleDragPaint,
    enter,
    snapBack,
    dragDismiss,
    programmaticExit,
    dispose() {
      stop(false);
      endLease();
      clearRestingInlineStyles();
      applyKeyboardInset(0);
    },
  };
}
