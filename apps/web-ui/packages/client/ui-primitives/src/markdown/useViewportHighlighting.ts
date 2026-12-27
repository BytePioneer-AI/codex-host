import { useCallback, useEffect, useState } from "react";
import type { RefObject } from "react";
import { supportsHighlighting } from "./highlight.ts";

const noop = (): void => {};

/** Maximum number of code surfaces activated for syntax highlighting per animation frame. */
export const HIGHLIGHTS_PER_FRAME = 2;

export interface HighlightActivationSchedulerOptions {
  /** Maximum callbacks executed per frame. Defaults to {@link HIGHLIGHTS_PER_FRAME}. */
  readonly perFrame?: number;
  /** Override `requestAnimationFrame` for deterministic tests or non-DOM environments. */
  readonly requestFrame?: ((callback: FrameRequestCallback) => number) | undefined;
  /** Override `cancelAnimationFrame` paired with `requestFrame`. */
  readonly cancelFrame?: ((handle: number) => void) | undefined;
}

/**
 * Shared FIFO queue that spreads syntax-highlighting activations across
 * animation frames so scrolling into a tall reply with many code blocks does
 * not stall a single frame.
 */
export class HighlightActivationQueue {
  private readonly perFrame: number;
  private readonly hasCustomScheduler: boolean;
  private readonly requestFrameOption: ((callback: FrameRequestCallback) => number) | undefined;
  private readonly cancelFrameOption: ((handle: number) => void) | undefined;
  private readonly pending = new Set<() => void>();
  private frameId: number | undefined;

  constructor(options: HighlightActivationSchedulerOptions = {}) {
    this.perFrame = Math.max(1, Math.floor(options.perFrame ?? HIGHLIGHTS_PER_FRAME));
    this.hasCustomScheduler = "requestFrame" in options || "cancelFrame" in options;
    this.requestFrameOption = options.requestFrame;
    this.cancelFrameOption = options.cancelFrame;
  }

  enqueue(callback: () => void): void {
    const requestFrame = this.resolveRequestFrame();
    if (requestFrame === undefined) {
      callback();
      return;
    }
    this.pending.add(callback);
    if (this.frameId === undefined) {
      this.schedule(requestFrame);
    }
  }

  cancel(callback: () => void): void {
    if (!this.pending.delete(callback)) return;
    if (this.pending.size === 0 && this.frameId !== undefined) {
      const handle = this.frameId;
      this.frameId = undefined;
      this.resolveCancelFrame()?.(handle);
    }
  }

  private resolveRequestFrame(): ((callback: FrameRequestCallback) => number) | undefined {
    if (this.hasCustomScheduler) return this.requestFrameOption;
    return typeof globalThis.requestAnimationFrame === "function"
      ? (cb) => globalThis.requestAnimationFrame(cb)
      : undefined;
  }

  private resolveCancelFrame(): ((handle: number) => void) | undefined {
    if (this.hasCustomScheduler) return this.cancelFrameOption;
    return typeof globalThis.cancelAnimationFrame === "function"
      ? (handle) => globalThis.cancelAnimationFrame(handle)
      : undefined;
  }

  private schedule(requestFrame: (callback: FrameRequestCallback) => number): void {
    this.frameId = requestFrame(() => {
      this.frameId = undefined;
      let executed = 0;
      try {
        while (executed < this.perFrame && this.pending.size > 0) {
          const next = this.pending.values().next().value;
          /* v8 ignore next -- guarded by pending.size > 0. */
          if (next === undefined) break;
          this.pending.delete(next);
          executed += 1;
          next();
        }
      } finally {
        if (this.pending.size > 0 && this.frameId === undefined) {
          const nextRequestFrame = this.resolveRequestFrame();
          if (nextRequestFrame !== undefined) {
            this.schedule(nextRequestFrame);
          } else {
            while (this.pending.size > 0) {
              const rest = this.pending.values().next().value;
              if (rest === undefined) break;
              this.pending.delete(rest);
              rest();
            }
          }
        }
      }
    });
  }
}

/** One document-wide observer; activated elements leave it permanently. */
class HighlightViewport {
  private observer: IntersectionObserver | undefined;
  private readonly activators = new Map<Element, () => void>();
  private readonly queue = new HighlightActivationQueue();

  observe(element: Element, activate: () => void): () => void {
    if (typeof IntersectionObserver === "undefined") {
      activate();
      return noop;
    }
    this.observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const current = this.activators.get(entry.target);
        /* v8 ignore next -- the observer reports only elements still registered with it. */
        if (current === undefined) continue;
        this.activators.delete(entry.target);
        this.observer?.unobserve(entry.target);
        this.queue.enqueue(current);
      }
      this.releaseEmptyObserver();
    });
    this.activators.set(element, activate);
    this.observer.observe(element);
    return () => {
      this.activators.delete(element);
      this.observer?.unobserve(element);
      this.queue.cancel(activate);
      this.releaseEmptyObserver();
    };
  }

  private releaseEmptyObserver(): void {
    if (this.activators.size > 0) return;
    this.observer?.disconnect();
    this.observer = undefined;
  }
}

const highlightViewport = new HighlightViewport();

/**
 * Activate one supported code surface when it first intersects the viewport.
 * Activation lasts for the component lifetime; browsers without
 * IntersectionObserver activate immediately.
 * @param target - Code surface whose plain rendering reserves its geometry.
 * @param lang - Optional language hint.
 * @returns Whether this component may build highlighted output.
 */
export function useViewportHighlighting(
  target: RefObject<Element | null>,
  lang: string | undefined,
): boolean {
  const supported = supportsHighlighting(lang);
  const [activated, setActivated] = useState(false);
  const activate = useCallback(() => {
    setActivated(true);
  }, []);

  useEffect(() => {
    if (activated || !supported) return;
    const element = target.current;
    /* v8 ignore next -- React attaches the host ref before running effects. */
    if (element === null) return;
    return highlightViewport.observe(element, activate);
  }, [activate, activated, supported, target]);

  return activated && supported;
}
