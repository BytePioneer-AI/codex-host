/** Pure motion geometry helpers and interruptible WAAPI FLIP grid layout transitions. */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

export interface MotionRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface OriginMorphVector {
  readonly transformOrigin: string;
  readonly dx: number;
  readonly dy: number;
  readonly hasSourceCard: boolean;
}

export interface FlipDelta {
  readonly dx: number;
  readonly dy: number;
}

export const MOTION_EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";
export const MOTION_EASE_IN = "cubic-bezier(0.4, 0, 1, 1)";

const ORIGIN_MIN_PCT = 8;
const ORIGIN_MAX_PCT = 92;
const MORPH_OFFSET_FACTOR = 0.18;
const MORPH_OFFSET_LIMIT_PX = 120;
const FLIP_EPSILON_PX = 1;
const FLIP_DURATION_MS = 260;
const ENTER_DURATION_MS = 210;
const ENTER_STAGGER_STEP_MS = 18;
const ENTER_STAGGER_MAX_ITEMS = 12;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTenth(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isValidRect(rect: MotionRectLike | null | undefined): rect is MotionRectLike {
  return (
    rect !== null &&
    rect !== undefined &&
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/**
 * Computes a clamped transform-origin and restrained translation vector from a gallery card
 * toward the full-stage viewer container. Falls back to a centered gentle reveal when no
 * source card geometry is available.
 */
export function computeOriginMorph(
  cardRect: MotionRectLike | null | undefined,
  containerRect: MotionRectLike | null | undefined,
): OriginMorphVector {
  if (!isValidRect(cardRect) || !isValidRect(containerRect)) {
    return {
      transformOrigin: "50% 30%",
      dx: 0,
      dy: 0,
      hasSourceCard: false,
    };
  }

  const cardCenterX = cardRect.left + cardRect.width / 2;
  const cardCenterY = cardRect.top + cardRect.height / 2;
  const containerCenterX = containerRect.left + containerRect.width / 2;
  const containerCenterY = containerRect.top + containerRect.height / 2;

  const originX = roundTenth(
    clamp(
      ((cardCenterX - containerRect.left) / containerRect.width) * 100,
      ORIGIN_MIN_PCT,
      ORIGIN_MAX_PCT,
    ),
  );
  const originY = roundTenth(
    clamp(
      ((cardCenterY - containerRect.top) / containerRect.height) * 100,
      ORIGIN_MIN_PCT,
      ORIGIN_MAX_PCT,
    ),
  );

  const dx = roundTenth(
    clamp(
      (cardCenterX - containerCenterX) * MORPH_OFFSET_FACTOR,
      -MORPH_OFFSET_LIMIT_PX,
      MORPH_OFFSET_LIMIT_PX,
    ),
  );
  const dy = roundTenth(
    clamp(
      (cardCenterY - containerCenterY) * MORPH_OFFSET_FACTOR,
      -MORPH_OFFSET_LIMIT_PX,
      MORPH_OFFSET_LIMIT_PX,
    ),
  );

  return {
    transformOrigin: `${originX}% ${originY}%`,
    dx,
    dy,
    hasSourceCard: true,
  };
}

/**
 * Computes inverse FLIP translation deltas for cards present in both layouts, ignoring
 * sub-pixel jitter below 1px as well as inserted or removed cards.
 */
export function computeFlipDeltas(
  prevRects: ReadonlyMap<string, MotionRectLike>,
  nextRects: ReadonlyMap<string, MotionRectLike>,
): Map<string, FlipDelta> {
  const deltas = new Map<string, FlipDelta>();
  for (const [id, nextRect] of nextRects) {
    const prevRect = prevRects.get(id);
    if (prevRect === undefined) continue;
    const dx = roundTenth(prevRect.left - nextRect.left);
    const dy = roundTenth(prevRect.top - nextRect.top);
    if (Math.abs(dx) < FLIP_EPSILON_PX && Math.abs(dy) < FLIP_EPSILON_PX) continue;
    deltas.set(id, { dx, dy });
  }
  return deltas;
}

/** Safely checks whether the user prefers reduced motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function measureCardRects(
  container: HTMLElement,
  activeAnims: WeakMap<HTMLElement, Animation>,
  cancelRunning: boolean,
): {
  readonly rects: Map<string, MotionRectLike>;
  readonly elements: Map<string, HTMLElement>;
} {
  const rects = new Map<string, MotionRectLike>();
  const elements = new Map<string, HTMLElement>();
  const nodes = container.querySelectorAll<HTMLElement>("[data-artifact-card-id]");

  for (const el of nodes) {
    const id = el.dataset.artifactCardId;
    if (!id) continue;
    if (cancelRunning) {
      const running = activeAnims.get(el);
      if (running !== undefined) {
        running.cancel();
        activeAnims.delete(el);
      }
    }
    const domRect = el.getBoundingClientRect();
    rects.set(id, {
      left: domRect.left,
      top: domRect.top,
      width: domRect.width,
      height: domRect.height,
    });
    elements.set(id, el);
  }

  return { rects, elements };
}

/**
 * Animates surviving gallery cards smoothly into their new grid positions via WAAPI FLIP
 * and gives newly revealed cards a restrained staggered fade-rise.
 */
export function useFlipGrid(
  containerRef: RefObject<HTMLElement | null>,
  itemKeys: readonly string[],
): void {
  const prevRectsRef = useRef<Map<string, MotionRectLike>>(new Map());
  const activeAnimsRef = useRef<WeakMap<HTMLElement, Animation>>(new WeakMap());
  const initializedRef = useRef(false);
  const prevSignatureRef = useRef("");
  const signature = itemKeys.join("\u001f");

  useEffect(() => {
    const container = containerRef.current;
    if (container === null || typeof ResizeObserver === "undefined") return;
    let frameId = 0;
    const observer = new ResizeObserver(() => {
      if (frameId !== 0) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(() => {
        frameId = 0;
        const current = containerRef.current;
        if (current === null || !initializedRef.current) return;
        prevRectsRef.current = measureCardRects(current, activeAnimsRef.current, false).rects;
      });
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (frameId !== 0) window.cancelAnimationFrame(frameId);
    };
  }, [containerRef, signature]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) {
      prevRectsRef.current = new Map();
      initializedRef.current = false;
      prevSignatureRef.current = "";
      return;
    }

    const { rects: nextRects, elements } = measureCardRects(
      container,
      activeAnimsRef.current,
      true,
    );

    if (!initializedRef.current) {
      prevRectsRef.current = nextRects;
      initializedRef.current = true;
      prevSignatureRef.current = signature;
      return;
    }

    if (signature === prevSignatureRef.current) {
      prevRectsRef.current = nextRects;
      return;
    }

    const prevRects = prevRectsRef.current;
    prevRectsRef.current = nextRects;
    prevSignatureRef.current = signature;

    if (prefersReducedMotion()) return;

    const deltas = computeFlipDeltas(prevRects, nextRects);
    for (const [id, delta] of deltas) {
      const el = elements.get(id);
      if (el === undefined || typeof el.animate !== "function") continue;
      const animation = el.animate(
        [
          { transform: `translate3d(${delta.dx}px, ${delta.dy}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: FLIP_DURATION_MS,
          easing: MOTION_EASE_OUT,
        },
      );
      activeAnimsRef.current.set(el, animation);
    }

    let enterIndex = 0;
    for (const [id, el] of elements) {
      if (prevRects.has(id)) continue;
      if (enterIndex >= ENTER_STAGGER_MAX_ITEMS) break;
      if (typeof el.animate === "function") {
        const animation = el.animate(
          [
            { opacity: 0, transform: "translate3d(0, 8px, 0) scale(0.985)" },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          ],
          {
            duration: ENTER_DURATION_MS,
            delay: Math.min(enterIndex, ENTER_STAGGER_MAX_ITEMS - 1) * ENTER_STAGGER_STEP_MS,
            easing: MOTION_EASE_OUT,
            fill: "backwards",
          },
        );
        activeAnimsRef.current.set(el, animation);
      }
      enterIndex += 1;
    }
  }, [containerRef, signature]);
}
