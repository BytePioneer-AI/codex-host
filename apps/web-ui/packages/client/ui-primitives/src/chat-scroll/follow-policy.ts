/**
 * Pure tail-follow ownership reducer, programmatic scroll mark matching,
 * own-input send threshold, and TanStack Virtual resize-adjustment predicate
 * shared across primary Chat and Group Chat scrollports.
 */

export type FollowMode = "following" | "released";

export type ScrollCause = "reader" | "follow" | "restore" | "navigate" | "prepend" | "reflow";

export type ScrollDirection = "up" | "down" | "none";

/** Maximum distance from the true floor (px) for downward reader motion to re-attach tail follow. */
export const REATTACH_DISTANCE_PX = 4;

/** Minimum distance from the true floor (px) required to display the return-to-bottom button. */
export const SHOW_RETURN_BUTTON_DISTANCE_PX = 48;

/** Maximum pre-submit distance from the floor that still triggers auto-follow on active idle send. */
export const OWN_INPUT_FOLLOW_THRESHOLD_PX = 300;

/** Bounded FIFO capacity for programmatic scroll targets awaiting browser `scroll` echo matching. */
export const MAX_PROGRAMMATIC_MARKS = 8;

/** Subpixel tolerance when matching a browser `scroll` echo against a recorded programmatic target. */
export const PROGRAMMATIC_SCROLL_TOLERANCE_PX = 1.5;

export interface FollowMetrics {
  readonly top: number;
  readonly floor: number;
  readonly height: number;
}

export interface FollowPolicyState {
  readonly mode: FollowMode;
  /** True while an active pointer/touch/scrollbar/selection gesture holds scroll input. */
  readonly inputHeld: boolean;
  /** True while an explicit turn jump or paging anchor owns scroll positioning. */
  readonly navigationOwnsPosition: boolean;
  readonly distanceFromBottom: number;
  readonly showReturnButton: boolean;
  /** Monotonic generation incremented on ownership changes to invalidate stale async follow work. */
  readonly generation: number;
}

export type FollowPolicyAction =
  | { readonly type: "input-hold-start" }
  | { readonly type: "input-hold-end" }
  | { readonly type: "reader-release"; readonly metrics?: FollowMetrics | undefined }
  | {
      readonly type: "scroll";
      readonly cause: ScrollCause;
      readonly metrics: FollowMetrics;
      readonly direction: ScrollDirection;
    }
  | { readonly type: "follow-explicit"; readonly metrics?: FollowMetrics | undefined }
  | { readonly type: "restore-landed"; readonly metrics: FollowMetrics }
  | { readonly type: "navigate-start" }
  | { readonly type: "navigate-landed"; readonly metrics: FollowMetrics }
  | { readonly type: "pause"; readonly metrics?: FollowMetrics | undefined }
  | { readonly type: "set-navigation-owns"; readonly owns: boolean }
  | { readonly type: "layout-metrics"; readonly metrics: FollowMetrics };

export function computeDistanceFromBottom(metrics: FollowMetrics): number {
  return Math.max(0, metrics.floor - metrics.top);
}

export function computeShowReturnButton(mode: FollowMode, distanceFromBottom: number): boolean {
  if (mode === "following") return false;
  return distanceFromBottom > SHOW_RETURN_BUTTON_DISTANCE_PX;
}

/**
 * Single authoritative check for whether automatic tail-follow writes are allowed.
 * Keeps `FollowMode` binary while pausing writes during held input (e.g. touch dwell)
 * or active navigation transactions.
 */
export function canWriteFollow(state: FollowPolicyState): boolean {
  return state.mode === "following" && !state.inputHeld && !state.navigationOwnsPosition;
}

export function createFollowPolicyState(options: {
  readonly initialMode: FollowMode;
  readonly distanceFromBottom?: number | undefined;
}): FollowPolicyState {
  const mode = options.initialMode;
  const distanceFromBottom = Math.max(0, options.distanceFromBottom ?? 0);
  return {
    mode,
    inputHeld: false,
    navigationOwnsPosition: false,
    distanceFromBottom,
    showReturnButton: computeShowReturnButton(mode, distanceFromBottom),
    generation: 0,
  };
}

function withDerived(
  prev: FollowPolicyState,
  next: Omit<FollowPolicyState, "showReturnButton">,
): FollowPolicyState {
  const showReturnButton = computeShowReturnButton(next.mode, next.distanceFromBottom);
  if (
    prev.mode === next.mode &&
    prev.inputHeld === next.inputHeld &&
    prev.navigationOwnsPosition === next.navigationOwnsPosition &&
    prev.distanceFromBottom === next.distanceFromBottom &&
    prev.showReturnButton === showReturnButton &&
    prev.generation === next.generation
  ) {
    return prev;
  }
  return { ...next, showReturnButton };
}

export function reduceFollowPolicy(
  state: FollowPolicyState,
  action: FollowPolicyAction,
): FollowPolicyState {
  switch (action.type) {
    case "input-hold-start":
      return withDerived(state, { ...state, inputHeld: true });

    case "input-hold-end":
      return withDerived(state, { ...state, inputHeld: false });

    case "reader-release": {
      const distanceFromBottom =
        action.metrics !== undefined
          ? computeDistanceFromBottom(action.metrics)
          : state.distanceFromBottom;
      // Do not detach when the scrollport has no scrollable range at all.
      if (
        action.metrics !== undefined &&
        action.metrics.floor <= 0.5 &&
        state.mode === "following"
      ) {
        return withDerived(state, { ...state, distanceFromBottom });
      }
      return withDerived(state, {
        ...state,
        mode: "released",
        distanceFromBottom,
        generation: state.generation + 1,
      });
    }

    case "scroll": {
      const distanceFromBottom = computeDistanceFromBottom(action.metrics);
      if (action.cause !== "reader") {
        // Non-reader scroll echoes, passive shrinks, prepends, restores,
        // and navigations never revive or revoke follow ownership.
        return withDerived(state, { ...state, distanceFromBottom });
      }
      if (action.direction === "up") {
        // Ignore overscroll rebound while still at or past the true bottom floor.
        if (action.metrics.top >= action.metrics.floor) {
          return withDerived(state, { ...state, distanceFromBottom });
        }
        if (action.metrics.floor <= 0.5) {
          return withDerived(state, { ...state, distanceFromBottom });
        }
        return withDerived(state, {
          ...state,
          mode: "released",
          distanceFromBottom,
          generation: state.mode === "following" ? state.generation + 1 : state.generation,
        });
      }
      if (action.direction === "down") {
        if (state.mode === "released") {
          if (distanceFromBottom <= REATTACH_DISTANCE_PX) {
            return withDerived(state, {
              ...state,
              mode: "following",
              navigationOwnsPosition: false,
              distanceFromBottom,
              generation: state.generation + 1,
            });
          }
          return withDerived(state, { ...state, distanceFromBottom });
        }
        return withDerived(state, { ...state, distanceFromBottom });
      }
      // direction === "none": scrollTop did not move (e.g. a stationary scroll event after
      // initial layout or row-height growth on mobile); never revive follow from released
      // and never spuriously detach an active tail-follow without real upward motion.
      return withDerived(state, { ...state, distanceFromBottom });
    }

    case "follow-explicit": {
      const distanceFromBottom =
        action.metrics !== undefined ? computeDistanceFromBottom(action.metrics) : 0;
      return withDerived(state, {
        ...state,
        mode: "following",
        navigationOwnsPosition: false,
        distanceFromBottom,
        generation: state.generation + 1,
      });
    }

    case "restore-landed": {
      const distanceFromBottom = computeDistanceFromBottom(action.metrics);
      return withDerived(state, {
        ...state,
        mode: "released",
        navigationOwnsPosition: false,
        distanceFromBottom,
        generation: state.generation + 1,
      });
    }

    case "navigate-start":
      return withDerived(state, {
        ...state,
        mode: "released",
        navigationOwnsPosition: true,
        generation: state.generation + 1,
      });

    case "navigate-landed": {
      const distanceFromBottom = computeDistanceFromBottom(action.metrics);
      return withDerived(state, {
        ...state,
        mode: "released",
        navigationOwnsPosition: false,
        distanceFromBottom,
        generation: state.generation + 1,
      });
    }

    case "pause": {
      const distanceFromBottom =
        action.metrics !== undefined
          ? computeDistanceFromBottom(action.metrics)
          : state.distanceFromBottom;
      return withDerived(state, {
        ...state,
        mode: "released",
        distanceFromBottom,
        generation: state.generation + 1,
      });
    }

    case "set-navigation-owns":
      return withDerived(state, {
        ...state,
        navigationOwnsPosition: action.owns,
      });

    case "layout-metrics": {
      const distanceFromBottom = computeDistanceFromBottom(action.metrics);
      return withDerived(state, {
        ...state,
        distanceFromBottom,
      });
    }
  }
}

/**
 * Resolve pre-submit distance from the floor using the last settled layout baseline
 * so a newly mounted tall user bubble cannot inflate the measured distance.
 */
export function computePreSubmitDistanceFromBottom(
  baseline: FollowMetrics | null,
  current: FollowMetrics | null,
): number | null {
  if (current === null) {
    return baseline === null ? null : Math.max(0, baseline.floor - baseline.top);
  }
  if (baseline === null) {
    return Math.max(0, current.floor - current.top);
  }
  const clampedByFloorShrink = current.floor < baseline.top && current.top <= current.floor + 0.5;
  if (clampedByFloorShrink) {
    return Math.max(0, baseline.floor - baseline.top);
  }
  return Math.max(0, baseline.floor - current.top);
}

const UNSEEN_SCROLL_PX = 1;

/**
 * Returns true when the DOM's live `scrollTop` has moved ahead of
 * the virtualizer's last observed `scrollOffset` (active drag, trackpad/touch
 * inertia, or wheel). Writing `scrollOffset + delta` during an unseen scroll
 * would teleport the viewport back to a stale position.
 */
export function hasUnseenScrollWrite(
  offset: number,
  element: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight"> | null,
): boolean {
  if (element === null) return false;
  const written = element.scrollTop;
  const clamped =
    offset > written && written >= element.scrollHeight - element.clientHeight - UNSEEN_SCROLL_PX;
  return Math.abs(written - offset) > UNSEEN_SCROLL_PX && !clamped;
}

/**
 * TanStack Virtual `shouldAdjustScrollPositionOnItemSizeChange` predicate.
 *
 * - Never compensates while `following` (the follow layout effect owns the floor)
 *   or while explicit navigation owns scroll position.
 * - On first measurement (`isFirstMeasure: true`), compensates any row starting
 *   above the fold (`item.start < scrollOffset`) so estimate-to-actual deltas
 *   above or straddling the top edge do not shift visible rows below it.
 * - On re-measurement, compensates rows completely above the viewport
 *   (`item.end <= scrollOffset + 0.5`) regardless of scroll direction, while
 *   skipping rows straddling the top fold (`item.start < offset < item.end`)
 *   so partially visible streaming or expanding content does not push the reader down.
 */
export function shouldAdjustForRowResize(
  policy: Pick<FollowPolicyState, "mode" | "navigationOwnsPosition">,
  item: { readonly start?: number; readonly end: number },
  scrollOffset: number | null,
  options?: {
    readonly isFirstMeasure?: boolean;
    readonly scrollDirection?: "forward" | "backward" | null;
  },
): boolean {
  if (policy.mode === "following" || policy.navigationOwnsPosition) {
    return false;
  }
  const offset = scrollOffset ?? 0;
  if (options?.isFirstMeasure) {
    return (item.start ?? item.end) < offset;
  }
  return item.end <= offset + 0.5;
}

export function didVirtualizerAnchorOffsetChange(
  prevOffset: number | null,
  nextOffset: number | null,
): boolean {
  return prevOffset !== null && nextOffset !== null && Math.abs(nextOffset - prevOffset) > 0.01;
}

export interface VirtualizerResizeAdjustmentInput {
  readonly policy: Pick<FollowPolicyState, "mode" | "inputHeld" | "navigationOwnsPosition">;
  readonly item: {
    readonly key: string | number | bigint;
    readonly start?: number;
    readonly end: number;
  };
  readonly instance: {
    readonly scrollOffset: number | null;
    readonly isScrolling: boolean;
    readonly scrollDirection: "forward" | "backward" | null;
    readonly itemSizeCache: ReadonlyMap<string | number | bigint, number>;
    getMaxScrollOffset(): number;
  };
  readonly element: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight"> | null;
  readonly isIOSWebKit: boolean;
  readonly syncMeasuringTopOverscan: boolean;
  readonly pendingAnchorCommit?: boolean;
  readonly lastObservedTop?: number | null;
}

/**
 * Shared `shouldAdjustScrollPositionOnItemSizeChange` predicate for Chat and Group Chat
 * virtualizers.
 *
 * - Skips DOM unseen-scroll checks while iOS WebKit is holding adjustments in `_holdOffset`
 *   (where `applyScrollAdjustment` never writes `el.scrollTop`).
 * - Between `setOptions()` pre-writing `scrollOffset` for `anchorTo: "end"` and `_willUpdate()`
 *   writing it to the DOM, compares `element.scrollTop` against `lastObservedTop` so newly
 *   mounted top-overscan rows are not misclassified as unseen user scrolls while genuine
 *   unseen scrolls remain blocked.
 */
export function shouldAdjustVirtualizerItemSizeChange(
  input: VirtualizerResizeAdjustmentInput,
): boolean {
  const { instance, element, policy } = input;
  const offset = instance.scrollOffset ?? 0;
  if (
    !shouldAdjustForRowResize(policy, input.item, offset, {
      isFirstMeasure: !instance.itemSizeCache.has(input.item.key),
      scrollDirection: instance.scrollDirection,
    })
  ) {
    return false;
  }
  const iosHoldingGesture =
    input.isIOSWebKit &&
    (instance.isScrolling || input.syncMeasuringTopOverscan || policy.inputHeld);
  if (!iosHoldingGesture) {
    let expectedDomTop: number;
    if (input.pendingAnchorCommit && input.lastObservedTop != null) {
      expectedDomTop = input.lastObservedTop;
    } else {
      const elementMax =
        element === null ? 0 : Math.max(0, element.scrollHeight - element.clientHeight);
      const holdOffset = element === null ? 0 : instance.getMaxScrollOffset() - elementMax;
      expectedDomTop = offset - holdOffset;
    }
    if (hasUnseenScrollWrite(expectedDomTop, element)) {
      return false;
    }
  }
  return true;
}

/**
 * While tail-follow owns the scrollport, suppress implicit TanStack Virtual anchor/adjustment
 * writes (`anchorTo: "end"` with `followOnAppend: false`) so folding process rows or replacing
 * tail rows cannot yank `scrollTop` upward ahead of the follow layout effect.
 */
export function shouldSuppressVirtualizerAnchorWrite(
  policy: Pick<FollowPolicyState, "mode">,
  activeWriteCause: Exclude<ScrollCause, "reader"> | null,
  options: { readonly adjustments?: number | undefined; readonly behavior?: string | undefined },
): boolean {
  return (
    policy.mode === "following" &&
    activeWriteCause === null &&
    (options.adjustments !== undefined || options.behavior === undefined)
  );
}

/**
 * Record a `reflow` mark when a passive browser floor shrink (e.g. process folding) clamped
 * `scrollTop` below `lastObservedTop`. Prevents a delayed async `scroll` event from being
 * misclassified as upward reader input if `floor` grows before that event fires.
 */
export function recordPassiveClampReflow(
  marks: ProgrammaticScrollMarks,
  lastObservedTop: number | null,
  currentTop: number,
  generation: number,
): boolean {
  if (lastObservedTop !== null && Math.abs(currentTop - lastObservedTop) > 0.5) {
    marks.record(currentTop, "reflow", generation);
    return true;
  }
  return false;
}

export interface ProgrammaticScrollMark {
  readonly target: number;
  readonly cause: Exclude<ScrollCause, "reader">;
  readonly generation: number;
}

/**
 * Bounded target-matched queue of programmatic `scrollTop` writes.
 * Replaces blanket time-window scroll suppression so reader input immediately
 * after a programmatic write is never swallowed.
 */
export class ProgrammaticScrollMarks {
  private readonly marks: ProgrammaticScrollMark[] = [];

  record(target: number, cause: Exclude<ScrollCause, "reader">, generation: number): void {
    const safeTarget = Math.max(0, target);
    if (this.marks.length >= MAX_PROGRAMMATIC_MARKS) {
      this.marks.shift();
    }
    this.marks.push({ target: safeTarget, cause, generation });
  }

  /**
   * Match an observed `scrollTop` against recorded targets within tolerance.
   * When `generation` is provided, skips marks recorded under a different follow generation
   * so stale passive reflow marks cannot swallow later reader scrolls.
   * Consumes the matching mark and any older stale marks preceding it.
   */
  consume(
    observedTop: number,
    floor: number,
    generation?: number,
  ): Exclude<ScrollCause, "reader"> | null {
    for (let i = this.marks.length - 1; i >= 0; i -= 1) {
      const mark = this.marks[i]!;
      if (generation !== undefined && mark.generation !== generation) {
        continue;
      }
      const clampedTarget = Math.max(0, Math.min(floor, mark.target));
      if (
        Math.abs(observedTop - mark.target) <= PROGRAMMATIC_SCROLL_TOLERANCE_PX ||
        Math.abs(observedTop - clampedTarget) <= PROGRAMMATIC_SCROLL_TOLERANCE_PX
      ) {
        this.marks.splice(0, i + 1);
        return mark.cause;
      }
    }
    return null;
  }

  /** Drop stale follow marks on reader release while keeping structural marks intact. */
  clearFollowMarks(): void {
    for (let i = this.marks.length - 1; i >= 0; i -= 1) {
      if (this.marks[i]!.cause === "follow") {
        this.marks.splice(i, 1);
      }
    }
  }

  clear(): void {
    this.marks.length = 0;
  }

  get size(): number {
    return this.marks.length;
  }
}
