/**
 * Keeps tail follow still while a touch scroller bounces past its end (iOS WebKit).
 *
 * UIKit animates the rebound toward the floor it had when the finger lifted. A
 * `scrollTop` written meanwhile shows for one frame and is then overridden, so a
 * reply that grows during the rebound would shake. The bounce therefore extends
 * the finger's input hold until the scroller rests.
 */
import type { FollowMetrics, ScrollDirection } from "./follow-policy.ts";

/** Scroll metrics round separately, so up to 1px past the floor is not a bounce. */
const BOUNCE_MIN_PX = 2;

/** The last scroll events of a rebound arrive up to about 130ms apart. */
const BOUNCE_SETTLE_MS = 160;

export class TailBounce {
  private touching = false;
  private bouncing = false;
  private pastFloor = false;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly onHold: () => void,
    private readonly onRelease: () => void,
  ) {}

  /** Whether the finger is still pulling content past the floor, so it has not left the tail. */
  get isPastFloor(): boolean {
    return this.pastFloor;
  }

  touchStart(): void {
    this.touching = true;
    clearTimeout(this.settleTimer);
    this.onHold();
  }

  touchEnd(): void {
    this.touching = false;
    if (this.bouncing) this.waitForRest();
    else this.onRelease();
  }

  /** Direction of a `scroll` event as reader input; the scroller's own rebound has none. */
  readScroll(metrics: FollowMetrics, previousTop: number | null): ScrollDirection {
    const delta = previousTop === null ? 0 : metrics.top - previousTop;
    const direction = delta < -0.5 ? "up" : delta > 0.5 ? "down" : "none";
    this.pastFloor = metrics.top > metrics.floor + BOUNCE_MIN_PX;
    if (!this.bouncing) {
      if (!this.pastFloor) return direction;
      this.bouncing = true;
      if (!this.touching) {
        // Momentum ran into the floor after the finger had already lifted.
        this.onHold();
        this.waitForRest();
      }
      return direction;
    }
    if (this.touching) {
      if (direction === "up" && metrics.top < metrics.floor) this.bouncing = false;
      return direction;
    }
    this.waitForRest();
    return "none";
  }

  dispose(): void {
    clearTimeout(this.settleTimer);
    if (this.bouncing && !this.touching) this.rest();
  }

  private waitForRest(): void {
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.rest(), BOUNCE_SETTLE_MS);
  }

  private rest(): void {
    this.bouncing = false;
    this.pastFloor = false;
    this.onRelease();
  }
}
