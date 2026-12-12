/**
 * Pure resize-scroll coordination helpers for GroupTimeline.
 *
 * Keeps reading anchors pinned across multi-frame sidebar transitions, clamps
 * tail-following scrollports when widening shrinks `scrollHeight`, avoids
 * redundant `scrollTop` writes when native `overflow-anchor` holds position,
 * and prevents passive height-shrink clamps from flipping non-tail readers back
 * to `followingTail = true`.
 */

export const RESIZE_ANCHOR_LOCK_MS = 450;
export const ANCHOR_DELTA_EPSILON_PX = 0.5;
export const TAIL_CLAMP_EPSILON_PX = 1;
export const PASSIVE_SCROLL_TOLERANCE_PX = 2;
export const USER_GESTURE_GRACE_MS = 100;

export interface ScrollAnchor {
  readonly anchorSeq: number;
  readonly anchorOffsetTop: number;
}

export interface ResizeAnchorLock {
  readonly roomId: string;
  readonly anchorSeq: number;
  readonly anchorOffsetTop: number;
  readonly expectedScrollTop: number;
  readonly expiresAt: number;
}

export interface AnchorAdjustmentInput {
  readonly currentScrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly currentAnchorTop: number;
  readonly savedAnchorOffsetTop: number;
}

export interface AnchorAdjustmentResult {
  readonly nextScrollTop: number;
  readonly maxScrollTop: number;
  readonly shouldWrite: boolean;
  readonly status: "applied" | "clamped";
}

export interface TailResizeInput {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly tailScrollTop: number;
}

export interface TailResizeDecision {
  readonly shouldScrollToTail: boolean;
  readonly maxScrollTop: number;
}

export interface ResizeScrollCheckInput {
  readonly roomId: string;
  readonly now: number;
  readonly lock: ResizeAnchorLock | null;
  readonly currentScrollTop: number;
  readonly prevScrollTop: number;
  readonly maxScrollTop: number;
  readonly currentClientWidth: number;
  readonly prevClientWidth: number;
  readonly currentAnchorOffsetTop: number | null;
  readonly savedAnchor: ScrollAnchor | null;
}

export type ResizeScrollClassification =
  | {
      readonly kind: "passive-resize";
      readonly nextLock: ResizeAnchorLock;
    }
  | {
      readonly kind: "user-scroll";
      readonly nextLock: null;
    };

/**
 * Compute the `scrollTop` adjustment needed to return an anchor row to its
 * saved viewport offset, staying idempotent within `ANCHOR_DELTA_EPSILON_PX`.
 */
export function computeAnchorScrollAdjustment(
  input: AnchorAdjustmentInput,
): AnchorAdjustmentResult {
  const maxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight);
  const rawTarget = input.currentScrollTop + input.currentAnchorTop - input.savedAnchorOffsetTop;
  const targetScrollTop = Math.max(0, rawTarget);
  const nextScrollTop = Math.min(targetScrollTop, maxScrollTop);
  const needsClamp = input.currentScrollTop > maxScrollTop + ANCHOR_DELTA_EPSILON_PX;
  const shouldWrite =
    needsClamp || Math.abs(nextScrollTop - input.currentScrollTop) > ANCHOR_DELTA_EPSILON_PX;
  return {
    nextScrollTop,
    maxScrollTop,
    shouldWrite,
    status: targetScrollTop <= maxScrollTop + 1 ? "applied" : "clamped",
  };
}

/**
 * Decide whether a tail-following timeline needs immediate `scrollToTail`
 * clamping during resize (covering both height growth and widening shrink).
 */
export function evaluateTailResize(input: TailResizeInput): TailResizeDecision {
  const maxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight);
  const shouldScrollToTail =
    Math.abs(maxScrollTop - input.scrollTop) > TAIL_CLAMP_EPSILON_PX ||
    Math.abs(maxScrollTop - input.tailScrollTop) > TAIL_CLAMP_EPSILON_PX;
  return { shouldScrollToTail, maxScrollTop };
}

/** Create or refresh a resize-anchor lock for the active transition window. */
export function createResizeAnchorLock(input: {
  readonly roomId: string;
  readonly anchorSeq: number;
  readonly anchorOffsetTop: number;
  readonly expectedScrollTop: number;
  readonly now: number;
}): ResizeAnchorLock {
  return {
    roomId: input.roomId,
    anchorSeq: input.anchorSeq,
    anchorOffsetTop: input.anchorOffsetTop,
    expectedScrollTop: input.expectedScrollTop,
    expiresAt: input.now + RESIZE_ANCHOR_LOCK_MS,
  };
}

/**
 * Resolve the anchor to preserve on resize: active lock takes precedence over
 * the latest non-tail scroll snapshot so mid-transition frames never drift.
 */
export function resolveActiveResizeAnchor(input: {
  readonly roomId: string;
  readonly now: number;
  readonly lock: ResizeAnchorLock | null;
  readonly snapshot: {
    readonly roomId: string;
    readonly followingTail: boolean;
    readonly anchorSeq?: number | undefined;
    readonly anchorOffsetTop?: number | undefined;
  } | null;
}): ScrollAnchor | null {
  const { roomId, now, lock, snapshot } = input;
  if (lock !== null && lock.roomId === roomId && now <= lock.expiresAt) {
    return { anchorSeq: lock.anchorSeq, anchorOffsetTop: lock.anchorOffsetTop };
  }
  if (
    snapshot !== null &&
    snapshot.roomId === roomId &&
    !snapshot.followingTail &&
    snapshot.anchorSeq !== undefined &&
    snapshot.anchorOffsetTop !== undefined
  ) {
    return { anchorSeq: snapshot.anchorSeq, anchorOffsetTop: snapshot.anchorOffsetTop };
  }
  return null;
}

/**
 * Distinguish passive scroll events caused by resize compensation, native
 * `overflow-anchor`, or height-shrink clamping from active user scrolling.
 */
export function classifyResizeScrollEvent(
  input: ResizeScrollCheckInput,
): ResizeScrollClassification {
  const {
    roomId,
    now,
    lock,
    currentScrollTop,
    prevScrollTop,
    maxScrollTop,
    currentClientWidth,
    prevClientWidth,
    currentAnchorOffsetTop,
    savedAnchor,
  } = input;

  const isBoundaryClamp =
    prevScrollTop > maxScrollTop + ANCHOR_DELTA_EPSILON_PX &&
    Math.abs(currentScrollTop - maxScrollTop) <= PASSIVE_SCROLL_TOLERANCE_PX;
  const widthChanged =
    currentClientWidth > 0 && prevClientWidth > 0 && currentClientWidth !== prevClientWidth;

  if (lock !== null && lock.roomId === roomId && now <= lock.expiresAt) {
    const matchesExpectedTop =
      Math.abs(currentScrollTop - lock.expectedScrollTop) <= PASSIVE_SCROLL_TOLERANCE_PX ||
      (lock.expectedScrollTop > maxScrollTop &&
        Math.abs(currentScrollTop - maxScrollTop) <= PASSIVE_SCROLL_TOLERANCE_PX);
    const matchesLockedAnchor =
      currentAnchorOffsetTop !== null &&
      Math.abs(currentAnchorOffsetTop - lock.anchorOffsetTop) <= PASSIVE_SCROLL_TOLERANCE_PX;

    if (matchesExpectedTop || matchesLockedAnchor || isBoundaryClamp) {
      return {
        kind: "passive-resize",
        nextLock: {
          ...lock,
          expectedScrollTop:
            matchesLockedAnchor || isBoundaryClamp ? currentScrollTop : lock.expectedScrollTop,
        },
      };
    }
    return { kind: "user-scroll", nextLock: null };
  }

  if (savedAnchor !== null) {
    const nativeAnchorHeld =
      widthChanged &&
      currentAnchorOffsetTop !== null &&
      Math.abs(currentAnchorOffsetTop - savedAnchor.anchorOffsetTop) <= PASSIVE_SCROLL_TOLERANCE_PX;
    if (isBoundaryClamp || nativeAnchorHeld) {
      return {
        kind: "passive-resize",
        nextLock: createResizeAnchorLock({
          roomId,
          anchorSeq: savedAnchor.anchorSeq,
          anchorOffsetTop: savedAnchor.anchorOffsetTop,
          expectedScrollTop: currentScrollTop,
          now,
        }),
      };
    }
  }

  return { kind: "user-scroll", nextLock: null };
}
