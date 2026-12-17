/** Independent bottom-follow intent and native scrolling, without paging or DOM observers. */
import { useState } from "react";

/** Scroll position, maximum top, and viewport height from one geometry read. */
export interface ViewportMetrics {
  readonly top: number;
  readonly floor: number;
  readonly height: number;
}

let cachedReducedMotion: boolean | undefined;
let listeningReducedMotion = false;
const SMOOTH_RETARGET_MIN_INTERVAL_MS = 180;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function prefersReducedMotion(): boolean {
  if (typeof matchMedia !== "function") return false;
  if (!listeningReducedMotion) {
    listeningReducedMotion = true;
    try {
      const mql = matchMedia("(prefers-reduced-motion: reduce)");
      cachedReducedMotion = mql.matches;
      const update = (event: MediaQueryListEvent): void => {
        cachedReducedMotion = event.matches;
      };
      mql.addEventListener?.("change", update);
    } catch {
      cachedReducedMotion = false;
    }
  }
  return cachedReducedMotion ?? false;
}

/**
 * Read one scrollport without measuring its children.
 * @param element - scrolling element.
 * @returns current position and range.
 */
export function scrollMetrics(element: HTMLElement): ViewportMetrics {
  const height = element.clientHeight;
  return { top: element.scrollTop, height, floor: Math.max(0, element.scrollHeight - height) };
}

/** One scrollport's follow intent; native animation progress does not count as reader movement. */
export class ScrollFollow {
  private static readonly owners = new WeakMap<HTMLElement, ScrollFollow>();
  private target: number | null = null;
  private smoothRetargetAt = 0;
  private sampledTop: number | undefined;
  private syncFrame: number | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private followFrame: number | null = null;
  private pendingFollowBehavior: "instant" | "smooth" | null = null;

  /**
   * @param following - initial follow intent.
   * @param threshold - accepted distance from the floor, in pixels.
   */
  constructor(
    private following: boolean,
    private readonly threshold: number,
  ) {}

  private cancelFrames(): void {
    if (this.syncFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.syncFrame);
    }
    this.syncFrame = null;
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer);
    }
    this.syncTimer = null;
    if (this.followFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.followFrame);
    }
    this.followFrame = null;
    this.pendingFollowBehavior = null;
  }

  /**
   * Reconcile `sampledTop` in a post-paint macrotask after a write so subpixel
   * scroll clamping stays accurate without forcing a mid-frame reflow.
   */
  private scheduleSampleSync(element: HTMLElement): void {
    if (typeof requestAnimationFrame !== "function") return;
    if (this.syncFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.syncFrame);
    }
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.syncFrame = requestAnimationFrame(() => {
      this.syncFrame = null;
      this.syncTimer = setTimeout(() => {
        this.syncTimer = null;
        if (!element.isConnected) return;
        this.sampledTop = element.scrollTop;
      }, 0);
    });
  }

  /**
   * Find the mounted controller for reading-position compensation.
   * @param element - scrollport with an optional follow owner.
   * @returns its controller, when bound.
   */
  static forElement(element: HTMLElement): ScrollFollow | undefined {
    return this.owners.get(element);
  }

  /**
   * Share this controller with reading-position compensation for the same scrollport.
   * @param element - owned scrollport.
   * @returns release the association on unmount or close.
   */
  bind(element: HTMLElement): () => void {
    ScrollFollow.owners.set(element, this);
    return () => {
      this.cancelFrames();
      if (ScrollFollow.owners.get(element) === this) ScrollFollow.owners.delete(element);
    };
  }

  /**
   * Expose follow intent independently of the current offset.
   * @returns whether content growth should follow the floor.
   */
  get active(): boolean {
    return this.following;
  }

  /**
   * Expose outstanding native motion before accepting reader input.
   * @returns whether a native follow animation has an outstanding target.
   */
  get animating(): boolean {
    return this.target !== null;
  }

  /**
   * Classify bottom arrivals using this scrollport's own tolerance.
   * @param metrics - current scroll geometry.
   * @returns whether the position is within the follow threshold.
   */
  nearBottom(metrics: ViewportMetrics): boolean {
    return metrics.floor - metrics.top <= this.threshold;
  }

  /**
   * Commit caller-owned follow decisions without moving the scrollport.
   * @param active - externally committed follow intent.
   */
  setFollowing(active: boolean): void {
    this.following = active;
    if (!active) {
      this.target = null;
      this.smoothRetargetAt = 0;
      this.cancelFrames();
    }
  }

  /** Adopt the next visible layout as a fresh reader position. */
  reset(): void {
    this.setFollowing(false);
    this.sampledTop = undefined;
  }

  /**
   * Adopt delivered scrolling while retaining intent during native animation.
   * @param metrics - current geometry.
   * @param movedByReader - caller attribution; omitted callers compare the last sampled position.
   * @returns updated follow intent.
   */
  sample(
    metrics: ViewportMetrics,
    movedByReader = this.sampledTop === undefined || Math.abs(metrics.top - this.sampledTop) > 0.5,
  ): boolean {
    if (this.syncFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.syncFrame);
      this.syncFrame = null;
    }
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.sampledTop = metrics.top;
    if (!this.animating && movedByReader) this.following = this.nearBottom(metrics);
    return this.active;
  }

  /**
   * Settle native scrolling; an off-target stop releases follow intent.
   * @param metrics - actual geometry delivered at scrollend.
   * @returns follow intent after completing or interrupting native motion.
   */
  settle(metrics: ViewportMetrics): boolean {
    const target = this.target;
    this.target = null;
    this.smoothRetargetAt = 0;
    this.cancelFrames();
    return this.sample(
      metrics,
      target === null
        ? undefined
        : Math.abs(metrics.top - Math.min(target, metrics.floor)) > this.threshold,
    );
  }

  /**
   * Position immediately without a read-after-write synchronous reflow, and adopt
   * the resulting clamped follow intent.
   * @param element - scrolling element.
   * @param metrics - geometry read prior to positioning.
   * @param top - requested offset, clamped to the measured range.
   * @returns clamped geometry after positioning.
   */
  jump(element: HTMLElement, metrics: ViewportMetrics, top: number): ViewportMetrics {
    const animated = this.animating;
    this.target = null;
    this.smoothRetargetAt = 0;
    this.cancelFrames();
    const target = Math.max(0, Math.min(metrics.floor, top));
    const wrote = animated || target !== metrics.top;
    if (animated) element.scrollTo({ top: target, behavior: "instant" });
    else if (target !== metrics.top) element.scrollTop = target;
    const landed: ViewportMetrics = { ...metrics, top: target };
    this.sampledTop = landed.top;
    this.following = this.nearBottom(landed);
    if (wrote) this.scheduleSampleSync(element);
    return landed;
  }

  /**
   * Batch one scroll-to-bottom pass inside `requestAnimationFrame` so geometry reads
   * (`scrollHeight`, `scrollTop`, `clientHeight`) always complete strictly before
   * writing `scrollTop`, coalescing multiple growth ticks within the same frame.
   */
  scheduleToBottom(element: HTMLElement, behavior: "instant" | "smooth"): void {
    this.following = true;
    if (typeof requestAnimationFrame !== "function") {
      this.toBottom(element, scrollMetrics(element), behavior);
      return;
    }
    if (this.pendingFollowBehavior !== "instant") {
      this.pendingFollowBehavior = behavior;
    }
    if (this.followFrame !== null) return;
    this.followFrame = requestAnimationFrame(() => {
      const requested = this.pendingFollowBehavior ?? "instant";
      this.followFrame = null;
      this.pendingFollowBehavior = null;
      if (!this.following || !element.isConnected) return;
      const metrics = scrollMetrics(element);
      this.toBottom(element, metrics, requested);
    });
  }

  /**
   * Follow the measured floor, respecting reduced motion for smooth requests.
   * An outstanding smooth target finishes before another is issued.
   * Within-tolerance positioning is immediate while no animation is outstanding.
   * @param element - scrolling element.
   * @param metrics - current geometry.
   * @param behavior - native animation for growth, or immediate positioning.
   * @returns current geometry; smooth requests retain their starting position until native scroll delivery.
   */
  toBottom(
    element: HTMLElement,
    metrics: ViewportMetrics,
    behavior: "instant" | "smooth",
  ): ViewportMetrics {
    this.following = true;
    if (
      behavior === "instant" ||
      metrics.top >= metrics.floor ||
      (!this.animating && this.nearBottom(metrics))
    )
      return this.jump(element, metrics, metrics.floor);
    if (prefersReducedMotion()) {
      return this.jump(element, metrics, metrics.floor);
    }
    if (this.target === null) {
      this.target = metrics.floor;
      this.smoothRetargetAt = nowMs();
      element.scrollTo({ top: metrics.floor, behavior: "smooth" });
    } else if (metrics.floor > this.target + this.threshold) {
      const now = nowMs();
      const arrivingAtTarget = metrics.top >= this.target - this.threshold;
      const cooldownElapsed = now - this.smoothRetargetAt >= SMOOTH_RETARGET_MIN_INTERVAL_MS;
      if (arrivingAtTarget || cooldownElapsed) {
        this.target = metrics.floor;
        this.smoothRetargetAt = now;
        element.scrollTo({ top: metrics.floor, behavior: "smooth" });
      }
    }
    return metrics;
  }

  /**
   * Cancel native motion before a reader gesture; only subsequent actual movement changes follow intent.
   * @param element - scrolling element.
   * @param metrics - position at interruption.
   */
  interrupt(element: HTMLElement, metrics: ViewportMetrics): void {
    this.cancelFrames();
    if (!this.animating) return;
    this.target = null;
    this.smoothRetargetAt = 0;
    this.sampledTop = metrics.top;
    element.scrollTo({ top: metrics.top, behavior: "instant" });
  }
}

/**
 * Retain one independent follow controller without React updates for scroll samples.
 * @param initial - initial follow intent.
 * @param threshold - accepted distance from the floor, in pixels.
 * @returns the stable controller shared by the caller's scroll and resize handlers.
 */
export function useScrollFollow(initial: boolean, threshold: number): ScrollFollow {
  const [follow] = useState(() => new ScrollFollow(initial, threshold));
  return follow;
}
