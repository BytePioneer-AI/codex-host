/** Follow-tail ownership, saved-position restoration, and sampled reader movement. */
import { useLayoutEffect, useState } from "react";
import type { ChatScrollPosition, ChatViewSlotProps } from "../contract/slots.ts";
import type {
  ChatViewport,
  ViewportLanding,
  ViewportMetrics,
  ViewportScroll,
} from "./use-chat-viewport.ts";
import { useScrollFollow, type ScrollFollow } from "./use-scroll-follow.ts";

const FOLLOW_THRESHOLD = 24;
const SCROLL_SAMPLE_INTERVAL_MS = 500;

/** Reading facts that affect Chat chrome and initial rail placement. */
export interface ChatReadingState {
  readonly initialized: boolean;
  readonly followingTail: boolean;
  readonly activeTurn: number | null;
}

/** Settled reader position delivered to history-navigation policy. */
export interface ReadingSample {
  readonly position: ChatScrollPosition | null;
  readonly movedByReader: boolean;
  readonly followingTail: boolean;
}

type PositionStore = ChatViewSlotProps["chatScroll"];

export type BoundedRestoreMode = "end" | "all" | null;

/** Owns reading policy and its cancellable sampling work, without DOM access. */
export class ChatReading {
  private sampleTimer: number | null = null;
  private probeFrame: number | null = null;
  private sampled: ((sample: ReadingSample) => void) | null = null;
  private pendingMovedByReader = false;
  private pendingTowardStart = false;
  private tailBounded = false;
  private tailHydrating = false;
  private restoreMode: BoundedRestoreMode = null;
  /** Pre-growth floor from the last settled tail-following state. */
  private tailAnchorFloor: number | null = null;

  constructor(
    private readonly viewport: ChatViewport,
    private store: PositionStore,
    private state: ChatReadingState,
    private readonly onChange: (state: ChatReadingState) => void,
    private readonly follow: ScrollFollow,
    tailBounded = false,
    tailHydrating = tailBounded,
  ) {
    this.tailBounded = tailBounded;
    this.tailHydrating = tailHydrating;
  }

  /**
   * Expose pending reader ownership to navigation and resize handlers.
   * @returns whether reader input still awaits interval or scrollend sampling.
   */
  get pending(): boolean {
    return this.sampleTimer !== null;
  }
  /**
   * Expose the active follow policy.
   * @returns whether content growth retains bottom-follow ownership.
   */
  get followingTail(): boolean {
    return this.state.followingTail;
  }

  /**
   * True when saved-scroll restoration was deferred by a bounded hydration window
   * and should be retried as the window expands.
   */
  get needsBoundedRestore(): boolean {
    return this.restoreMode !== null;
  }

  /**
   * Hydration priority requested by a deferred saved-scroll restore:
   * `"end"` expands lower entries first (clamped floor); `"all"` releases the
   * entire window before falling back to full-transcript `scrollTop`.
   */
  get pendingRestoreMode(): BoundedRestoreMode {
    return this.restoreMode;
  }

  /**
   * Adopt the committed Session's scroll memory.
   * @param store - scroll memory for the current Session.
   */
  setStore(store: PositionStore): void {
    this.store = store;
  }

  /**
   * Inform reading policy when progressive hydration still has unmounted rows
   * below the rendered window so the temporary bottom edge is never mistaken
   * for the live transcript floor.
   */
  setTailBounded(bounded: boolean): void {
    this.tailBounded = bounded;
    if (bounded) this.tailHydrating = true;
  }

  /** Update both lower-bound and overall hydration-window state. */
  setHydrationState(tailBounded: boolean, tailHydrating: boolean): void {
    this.tailBounded = tailBounded;
    this.tailHydrating = tailHydrating;
  }

  /**
   * Connect history policy to settled reading observations.
   * @param sampled - receives settled reader positions.
   * @returns a disposer that disconnects only this listener.
   */
  connect(sampled: (sample: ReadingSample) => void): () => void {
    this.sampled = sampled;
    return () => {
      if (this.sampled === sampled) this.sampled = null;
    };
  }

  /** Cancel timers and animation frames and detach the sample listener. */
  dispose(): void {
    this.cancelPending();
    this.sampled = null;
  }

  /** Release bottom follow and pending sampling for an explicit navigation. */
  pauseFollowing(): void {
    this.restoreMode = null;
    this.tailAnchorFloor = null;
    this.viewport.cancelTailSettle();
    this.cancelPending();
    this.publish({ ...this.state, followingTail: false });
  }

  /** Adopt an updated tail floor after a multi-frame bottom settle catches async growth. */
  adoptTailFloor(floor: number): void {
    if (this.state.followingTail) {
      this.tailAnchorFloor = floor;
    }
  }

  /**
   * Persist any unsettled reader scroll before the view detaches so switching
   * sessions within the sampling window never leaves a stale anchor behind.
   */
  flushForDetach(): void {
    if (!this.pending) return;
    const hadReaderMove = this.pendingMovedByReader;
    const hadTowardStart = this.pendingTowardStart;
    this.cancelPending();
    const scroll = this.viewport.readScroll();
    if (scroll === null) return;
    const movedByReader = hadReaderMove || scroll.movedByReader;
    const movedTowardStart = hadTowardStart || (scroll.movedByReader && scroll.towardStart);
    if (movedByReader) this.restoreMode = null;
    const followingTail =
      !this.tailBounded &&
      ((!movedTowardStart && this.withinTailAnchor(scroll.metrics)) ||
        this.follow.sample(scroll.metrics, movedByReader));
    if (followingTail) {
      this.store.save(null);
      return;
    }
    if (this.restoreMode === null) {
      const position = this.viewport.capturePosition();
      if (position !== null) this.store.save(position);
    }
  }

  /**
   * True when the reader is still within the follow threshold of the pre-growth
   * tail floor, preventing concurrent content expansion from detaching tail follow.
   */
  private withinTailAnchor(metrics: ViewportMetrics): boolean {
    if (!this.state.followingTail || this.tailBounded || this.tailAnchorFloor === null) {
      return false;
    }
    return this.follow.nearBottom({
      ...metrics,
      floor: Math.min(this.tailAnchorFloor, metrics.floor),
    });
  }

  /** Land at the current floor and clear saved reader position. */
  followTail(): ViewportLanding | null {
    this.restoreMode = null;
    const landing = this.viewport.scrollToBottom(this.follow);
    if (landing === null) return null;
    this.cancelPending();
    this.commit(landing, true, this.viewport.latestTurn);
    return landing;
  }

  /** Restore the Session's semantic position, or follow the tail when none is saved. */
  restore(): ViewportLanding | null {
    const saved = this.store.read();
    if (saved === null) {
      this.restoreMode = null;
      return this.followTail();
    }
    const landing = this.viewport.restore(saved, this.tailHydrating);
    if (landing === null) return null;
    this.cancelPending();
    const anchorMissingWhileHydrating = this.tailHydrating && landing.anchorMissing === true;
    const clampedWhileBounded = this.tailBounded && landing.clampedBottom === true;
    this.restoreMode = anchorMissingWhileHydrating ? "all" : clampedWhileBounded ? "end" : null;
    const deferPersist = this.restoreMode !== null;
    const following = !this.tailBounded && !deferPersist && this.follow.nearBottom(landing.metrics);
    this.commit(
      landing,
      following,
      following ? this.viewport.latestTurn : this.state.activeTurn,
      following,
      !deferPersist,
    );
    if (!deferPersist && !this.state.followingTail && landing.position === null) {
      const position = this.viewport.capturePosition();
      if (position !== null) this.store.save(position);
    }
    this.refreshActiveTurn();
    return landing;
  }

  /**
   * Adopt a known landing without rediscovering its anchor.
   * @param landing - measured navigation result that replaces pending reader input.
   */
  acceptNavigation(landing: ViewportLanding): void {
    this.restoreMode = null;
    this.cancelPending();
    const following = !this.tailBounded && this.follow.nearBottom(landing.metrics);
    this.commit(
      landing,
      following,
      landing.turn ?? (following ? this.viewport.latestTurn : this.state.activeTurn),
    );
  }

  /**
   * Retain reading policy while history changes the anchor's geometry.
   * @param landing - compensated position that retains the current reading policy.
   */
  preservePosition(landing: ViewportLanding): void {
    const hadReaderMove = this.pendingMovedByReader;
    this.cancelPending();
    const followingTail = hadReaderMove
      ? !this.tailBounded && this.follow.nearBottom(landing.metrics)
      : this.state.followingTail;
    const activeTurn = followingTail ? this.viewport.latestTurn : this.state.activeTurn;
    this.commit(landing, followingTail, activeTurn);
  }

  /**
   * Handle pinned layout movement and reader arrivals at the floor immediately.
   * @param scroll - attributed scroll delivery; other reader movement remains pending until sampled.
   */
  readonly onScroll = (scroll: ViewportScroll): void => {
    const movedByReader = scroll.movedByReader || this.pendingMovedByReader;
    if (scroll.movedByReader) this.restoreMode = null;
    if (
      (!movedByReader && this.state.followingTail) ||
      (!this.tailBounded && movedByReader && scroll.metrics.top >= scroll.metrics.floor - 1)
    ) {
      this.followTail();
      this.sampled?.({ position: null, movedByReader, followingTail: true });
      return;
    }
    if (scroll.movedByReader) {
      this.pendingMovedByReader = true;
      if (scroll.towardStart) this.pendingTowardStart = true;
    }
    this.sampleTimer ??= window.setTimeout(this.flushSample, SCROLL_SAMPLE_INTERVAL_MS);
  };

  /** Settle pending reader movement at the browser's scrollend. */
  readonly onScrollEnd = (): void => {
    this.flushSample();
  };

  /** Reconcile a layout change without overriding unsampled reader input. */
  onResize(widthChanged = false): void {
    const resizeLocked = this.viewport.hasActiveWidthResizeLock();
    if (this.pendingMovedByReader) {
      if (!widthChanged && !resizeLocked) {
        const scroll = this.viewport.readScroll();
        if (
          scroll !== null &&
          !this.pendingTowardStart &&
          this.withinTailAnchor(scroll.metrics) &&
          !this.follow.nearBottom(scroll.metrics)
        ) {
          this.followTail();
          this.sampled?.({ position: null, movedByReader: true, followingTail: true });
        }
        return;
      }
      // Reader scrolled within the 500ms sampling window and then toggled a sidebar
      // or panel: settle non-tail reading ownership now so the pre-resize reading
      // anchor stays pinned across the width transition.
      const scroll = this.viewport.readScroll();
      if (scroll === null) return;
      if (
        !this.tailBounded &&
        (this.follow.nearBottom(scroll.metrics) ||
          (!this.pendingTowardStart && this.withinTailAnchor(scroll.metrics)))
      ) {
        this.followTail();
        this.sampled?.({ position: null, movedByReader: true, followingTail: true });
        return;
      }
      this.cancelPending();
      this.publish({ ...this.state, initialized: true, followingTail: false });
      // Never fall back to a stale store position from before this unsampled scroll:
      // align to the pre-resize live anchor if captured, or capture the current viewport.
      const landing = this.viewport.alignAnchor(null, true);
      const position = landing?.position ?? null;
      if (position !== null && this.restoreMode === null) {
        this.store.save(position);
      }
      this.sampled?.({ position, movedByReader: true, followingTail: false });
      this.refreshActiveTurn();
      return;
    }
    if (this.state.followingTail) {
      if (this.pending) return;
      this.followTail();
      return;
    }
    if (widthChanged || resizeLocked) {
      const saved = this.store.read();
      const landing = this.viewport.alignAnchor(saved);
      if (landing?.position != null && this.restoreMode === null) {
        this.store.save(landing.position);
      }
    }
    if (!this.pending) this.refreshActiveTurn();
  }

  /** Resolve the active turn from tail ownership or a coalesced reading-line probe. */
  refreshActiveTurn(): void {
    if (this.pending) return;
    if (this.state.followingTail) {
      this.publish({ ...this.state, initialized: true, activeTurn: this.viewport.latestTurn });
      return;
    }
    if (this.probeFrame !== null) return;
    if (typeof requestAnimationFrame !== "function") this.probe();
    else this.probeFrame = requestAnimationFrame(this.probe);
  }

  private commit(
    landing: ViewportLanding,
    followingTail: boolean,
    activeTurn: number | null,
    initialized = true,
    persist = true,
  ): void {
    this.tailAnchorFloor = followingTail ? landing.metrics.floor : null;
    if (persist) {
      if (followingTail) this.store.save(null);
      else if (landing.position !== null) this.store.save(landing.position);
    }
    this.publish({ initialized, followingTail, activeTurn });
  }

  private publish(state: ChatReadingState): void {
    this.follow.setFollowing(state.followingTail);
    this.viewport.setFollowingTailAttr(state.followingTail);
    if (
      state.initialized === this.state.initialized &&
      state.followingTail === this.state.followingTail &&
      state.activeTurn === this.state.activeTurn
    )
      return;
    this.state = state;
    this.onChange(state);
  }

  private cancelPending(): void {
    if (this.sampleTimer !== null) window.clearTimeout(this.sampleTimer);
    if (this.probeFrame !== null && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(this.probeFrame);
    this.sampleTimer = null;
    this.probeFrame = null;
    this.pendingMovedByReader = false;
    this.pendingTowardStart = false;
  }

  private readonly probe = (): void => {
    this.probeFrame = null;
    if (this.pending) return;
    const scroll = this.viewport.readScroll();
    if (scroll === null) return;
    const activeTurn =
      !this.tailBounded && this.follow.nearBottom(scroll.metrics)
        ? this.viewport.latestTurn
        : this.viewport.readVisibleTurn(scroll.metrics);
    this.publish({ ...this.state, initialized: true, activeTurn });
  };

  private readonly flushSample = (): void => {
    if (!this.pending) return;
    const hadReaderMove = this.pendingMovedByReader;
    const hadTowardStart = this.pendingTowardStart;
    this.cancelPending();
    const scroll = this.viewport.readScroll();
    if (scroll === null) return;
    const movedByReader = hadReaderMove || scroll.movedByReader;
    const movedTowardStart = hadTowardStart || (scroll.movedByReader && scroll.towardStart);
    if (movedByReader) this.restoreMode = null;
    const grewWhileAtTail =
      !this.tailBounded &&
      !movedTowardStart &&
      !this.follow.nearBottom(scroll.metrics) &&
      this.withinTailAnchor(scroll.metrics);
    const followingTail =
      grewWhileAtTail || (!this.tailBounded && this.follow.sample(scroll.metrics, movedByReader));
    let position: ChatScrollPosition | null = null;
    if (grewWhileAtTail || (!movedByReader && followingTail)) this.followTail();
    else {
      this.tailAnchorFloor = followingTail ? scroll.metrics.floor : null;
      position = followingTail ? null : this.viewport.capturePosition();
      this.viewport.acknowledge(scroll.metrics);
      if (this.restoreMode === null && (followingTail || position !== null)) {
        this.store.save(position);
      }
      const activeTurn =
        !this.tailBounded && this.follow.nearBottom(scroll.metrics)
          ? this.viewport.latestTurn
          : this.viewport.readVisibleTurn(scroll.metrics);
      this.publish({ initialized: true, followingTail, activeTurn });
    }
    this.sampled?.({ position, movedByReader, followingTail });
  };
}

/**
 * Retain reading policy and expose only changes in visible reading state.
 * @param viewport - turn-aware DOM operations.
 * @param store - Session-owned semantic scroll memory.
 * @param initialTurn - latest loaded turn before the first landing.
 * @returns the reading owner and its React-visible state.
 */
export function useChatReading(
  viewport: ChatViewport,
  store: PositionStore,
  initialTurn: number | null,
  displayReady = false,
  tailBounded = false,
  tailHydrating = tailBounded,
): { reading: ChatReading; state: ChatReadingState } {
  const [state, setState] = useState<ChatReadingState>(() => {
    const saved = store.read();
    return {
      initialized: displayReady && saved === null,
      followingTail: saved === null && !tailBounded,
      activeTurn: initialTurn,
    };
  });
  const follow = useScrollFollow(state.followingTail, FOLLOW_THRESHOLD + 1);
  const [reading] = useState(
    () => new ChatReading(viewport, store, state, setState, follow, tailBounded, tailHydrating),
  );
  useLayoutEffect(() => {
    reading.setStore(store);
    reading.setHydrationState(tailBounded, tailHydrating);
  }, [reading, store, tailBounded, tailHydrating]);
  useLayoutEffect(
    () => () => {
      reading.dispose();
    },
    [reading],
  );
  return { reading, state };
}
