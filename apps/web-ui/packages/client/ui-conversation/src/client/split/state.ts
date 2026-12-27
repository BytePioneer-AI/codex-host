/** Pure state reducer, geometry, and width-clamping rules for split conversation panes. */
import type { SessionId } from "@deepseek-ai/dsh-session/types";

/** Stable identity for one pane slot inside the split conversation workspace. */
export type SplitPaneId = string;

/** Drop intent resolved from pointer geometry relative to a target pane. */
export type SplitDropIntent = "split-left" | "split-right" | "replace";

/** Minimal rectangle geometry shared across DOM and pure unit tests. */
export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** One pane slot in the split conversation layout. */
export interface SplitPaneEntry {
  readonly id: SplitPaneId;
  readonly sessionId: SessionId | undefined;
  readonly weight: number;
}

/** Complete serializable state of the split conversation workspace. */
export interface SplitPaneState {
  readonly panes: readonly SplitPaneEntry[];
  readonly focusedPaneId: SplitPaneId;
  readonly nextPaneSeq: number;
}

/** Resolved drop target for a dragged session over a conversation pane. */
export interface SplitDropResolution {
  readonly targetPaneId: SplitPaneId;
  readonly intent: SplitDropIntent;
}

/** Minimum comfortable width (px) for each split conversation pane. */
export const MIN_SPLIT_PANE_WIDTH = 380;
/** Below this container width (px), split mode collapses to the focused pane only. */
export const SPLIT_COLLAPSE_VIEWPORT_WIDTH = 780;
/** Hard ceiling on simultaneous side-by-side panes even on ultrawide monitors. */
export const MAX_SPLIT_PANES = 3;
/** Narrow outer edge band ratio used to trigger drag-to-split without stealing center reference drops. */
export const SPLIT_EDGE_ZONE_RATIO = 0.16;
/** Minimum and maximum right-edge split hotzone widths (px) in single-pane mode. */
export const SINGLE_PANE_EDGE_MIN_PX = 88;
export const SINGLE_PANE_EDGE_MAX_PX = 148;
/** Minimum and maximum edge split hotzone widths (px) in multi-pane mode. */
export const MULTI_PANE_EDGE_MIN_PX = 72;
export const MULTI_PANE_EDGE_MAX_PX = 128;

/** Compute the narrow edge band width (px) for drag-to-split on a pane of `paneWidth`. */
export function splitEdgeZoneWidth(paneWidth: number, paneCount: number): number {
  if (!Number.isFinite(paneWidth) || paneWidth <= 0) return 0;
  const minPx = paneCount <= 1 ? SINGLE_PANE_EDGE_MIN_PX : MULTI_PANE_EDGE_MIN_PX;
  const maxPx = paneCount <= 1 ? SINGLE_PANE_EDGE_MAX_PX : MULTI_PANE_EDGE_MAX_PX;
  const clamped = Math.min(maxPx, Math.max(minPx, paneWidth * SPLIT_EDGE_ZONE_RATIO));
  return Math.min(clamped, paneWidth * 0.45);
}

/** Compute the maximum simultaneous panes allowed for the measured workspace width. */
export function maxPanesForWidth(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth < SPLIT_COLLAPSE_VIEWPORT_WIDTH) return 1;
  return Math.min(MAX_SPLIT_PANES, Math.max(1, Math.floor(containerWidth / MIN_SPLIT_PANE_WIDTH)));
}

/**
 * Select the visible subset of panes fitting within `maxPanes`, always keeping the
 * focused pane visible and normalizing visible weights so they fill the viewport cleanly.
 */
export function selectVisiblePanes<T extends { readonly id: SplitPaneId; readonly weight: number }>(
  panes: readonly T[],
  focusedPaneId: SplitPaneId,
  maxPanes: number,
): readonly T[] {
  const limit = Math.max(1, Math.floor(maxPanes));
  if (panes.length <= limit) return panes;

  const focusedIndex = Math.max(
    0,
    panes.findIndex((pane) => pane.id === focusedPaneId),
  );
  if (limit === 1) {
    const sole = panes[focusedIndex] ?? panes[0];
    return sole === undefined ? [] : [{ ...sole, weight: 1 }];
  }

  const maxStart = Math.max(0, panes.length - limit);
  const start = Math.min(maxStart, Math.max(0, focusedIndex - Math.floor((limit - 1) / 2)));
  const slice = panes.slice(start, start + limit);
  const total = slice.reduce(
    (sum, pane) => sum + (Number.isFinite(pane.weight) && pane.weight > 0 ? pane.weight : 1),
    0,
  );
  return slice.map((pane) => ({
    ...pane,
    weight:
      total > 0
        ? (Number.isFinite(pane.weight) && pane.weight > 0 ? pane.weight : 1) / total
        : 1 / slice.length,
  }));
}

/** Create the default single-pane state identical to unsplit mode. */
export function createInitialSplitState(sessionId?: SessionId): SplitPaneState {
  return {
    panes: [{ id: "pane-1", sessionId, weight: 1 }],
    focusedPaneId: "pane-1",
    nextPaneSeq: 2,
  };
}

/** Normalize positive weights so they sum to 1 without drifting over repeated edits. */
export function normalizeWeights(panes: readonly SplitPaneEntry[]): readonly SplitPaneEntry[] {
  if (panes.length === 0) return panes;
  const total = panes.reduce(
    (sum, pane) => sum + (Number.isFinite(pane.weight) && pane.weight > 0 ? pane.weight : 1),
    0,
  );
  if (total <= 0) {
    const equal = 1 / panes.length;
    return panes.map((pane) => ({ ...pane, weight: equal }));
  }
  return panes.map((pane) => ({
    ...pane,
    weight: (Number.isFinite(pane.weight) && pane.weight > 0 ? pane.weight : 1) / total,
  }));
}

/** Reset all open panes to equal widths (e.g., on divider double-click). */
export function equalizePaneWeights(state: SplitPaneState): SplitPaneState {
  if (state.panes.length <= 1) return state;
  const equal = 1 / state.panes.length;
  return {
    ...state,
    panes: state.panes.map((pane) => ({ ...pane, weight: equal })),
  };
}

/** Focus an existing pane by id; returns the same state if already focused or unknown. */
export function focusPane(state: SplitPaneState, paneId: SplitPaneId): SplitPaneState {
  if (state.focusedPaneId === paneId) return state;
  if (!state.panes.some((pane) => pane.id === paneId)) return state;
  return { ...state, focusedPaneId: paneId };
}

/**
 * Synchronize an external main-session selection (e.g., clicking a sidebar session)
 * with the split workspace:
 * - If the session is already open in another pane, focus that pane instead of duplicating it.
 * - Otherwise, navigate the currently focused pane to that session.
 */
export function syncMainSession(
  state: SplitPaneState,
  mainSessionId: SessionId | undefined,
): SplitPaneState {
  if (mainSessionId !== undefined) {
    const existing = state.panes.find((pane) => pane.sessionId === mainSessionId);
    if (existing !== undefined) {
      return existing.id === state.focusedPaneId ? state : { ...state, focusedPaneId: existing.id };
    }
  }
  let changed = false;
  const panes = state.panes.map((pane) => {
    if (pane.id !== state.focusedPaneId) return pane;
    if (pane.sessionId === mainSessionId) return pane;
    changed = true;
    return { ...pane, sessionId: mainSessionId };
  });
  return changed ? { ...state, panes } : state;
}

/**
 * Replace an existing pane's session id in place (e.g., when a temporary draft
 * binds to its canonical Host thread). If the target session is already open in
 * another pane, closes the superseded source pane and focuses the target pane
 * when the source pane held focus.
 */
export function replacePaneSession(
  state: SplitPaneState,
  sourceId: SessionId,
  targetId: SessionId,
): SplitPaneState {
  if (sourceId === targetId) return state;
  const sourceIndex = state.panes.findIndex((pane) => pane.sessionId === sourceId);
  if (sourceIndex === -1) return state;
  const sourcePane = state.panes[sourceIndex]!;
  const existingTarget = state.panes.find((pane) => pane.sessionId === targetId);
  if (existingTarget !== undefined) {
    if (state.panes.length <= 1) return state;
    const closed = closePane(state, sourcePane.id);
    return state.focusedPaneId === sourcePane.id
      ? { ...closed, focusedPaneId: existingTarget.id }
      : closed;
  }
  const panes = state.panes.map((pane) =>
    pane.sessionId === sourceId ? { ...pane, sessionId: targetId } : pane,
  );
  return { ...state, panes };
}

/**
 * Open a session into a split pane according to the resolved drop intent.
 * Deduplicates sessions that are already open in another pane and respects `maxPanes`.
 */
export function openInSplit(
  state: SplitPaneState,
  params: {
    readonly sessionId: SessionId;
    readonly targetPaneId: SplitPaneId;
    readonly intent: SplitDropIntent;
    readonly maxPanes: number;
  },
): SplitPaneState {
  const { sessionId, targetPaneId, intent, maxPanes } = params;
  const targetIndex = state.panes.findIndex((pane) => pane.id === targetPaneId);
  if (targetIndex === -1) return state;

  const existingIndex = state.panes.findIndex((pane) => pane.sessionId === sessionId);
  const existingPane = existingIndex === -1 ? undefined : state.panes[existingIndex];

  if (intent === "replace") {
    if (existingPane !== undefined) {
      return existingPane.id === state.focusedPaneId
        ? state
        : { ...state, focusedPaneId: existingPane.id };
    }
    const panes = state.panes.map((pane) =>
      pane.id === targetPaneId ? { ...pane, sessionId } : pane,
    );
    return {
      ...state,
      panes,
      focusedPaneId: targetPaneId,
    };
  }

  // Splitting left or right when this session is already open in a pane:
  // never duplicate the same session side-by-side. In single-pane mode it is a no-op;
  // in multi-pane mode, move the existing pane to the requested side and focus it.
  if (existingPane !== undefined) {
    if (state.panes.length <= 1) {
      return existingPane.id === state.focusedPaneId
        ? state
        : { ...state, focusedPaneId: existingPane.id };
    }
    if (existingPane.id === targetPaneId) {
      return existingPane.id === state.focusedPaneId
        ? state
        : { ...state, focusedPaneId: existingPane.id };
    }
    const withoutExisting = state.panes.filter((pane) => pane.id !== existingPane.id);
    const adjustedTarget = withoutExisting.findIndex((pane) => pane.id === targetPaneId);
    const insertAt = intent === "split-left" ? adjustedTarget : adjustedTarget + 1;
    const reordered = [...withoutExisting];
    reordered.splice(insertAt, 0, existingPane);
    return {
      ...state,
      panes: normalizeWeights(reordered),
      focusedPaneId: existingPane.id,
    };
  }

  // If the only open pane has no session yet, populate it directly instead of leaving an empty sibling.
  if (state.panes.length === 1 && state.panes[0]?.sessionId === undefined) {
    return {
      ...state,
      panes: [{ ...state.panes[0], sessionId }],
      focusedPaneId: state.panes[0].id,
    };
  }

  // Respect viewport pane cap: if already at capacity, open inside the target pane.
  if (state.panes.length >= Math.max(1, maxPanes)) {
    const panes = state.panes.map((pane) =>
      pane.id === targetPaneId ? { ...pane, sessionId } : pane,
    );
    return {
      ...state,
      panes,
      focusedPaneId: targetPaneId,
    };
  }

  const newPaneId: SplitPaneId = `pane-${state.nextPaneSeq}`;
  const insertAt = intent === "split-left" ? targetIndex : targetIndex + 1;
  const nextPanes = [...state.panes];
  nextPanes.splice(insertAt, 0, { id: newPaneId, sessionId, weight: 1 });
  const equal = 1 / nextPanes.length;

  return {
    panes: nextPanes.map((pane) => ({ ...pane, weight: equal })),
    focusedPaneId: newPaneId,
    nextPaneSeq: state.nextPaneSeq + 1,
  };
}

/**
 * Close a split pane and promote an adjacent pane if the closed pane was focused.
 * Closing the final remaining pane is a no-op so the workspace never becomes empty.
 */
export function closePane(state: SplitPaneState, paneId: SplitPaneId): SplitPaneState {
  if (state.panes.length <= 1) return state;
  const index = state.panes.findIndex((pane) => pane.id === paneId);
  if (index === -1) return state;
  const remaining = normalizeWeights(state.panes.filter((pane) => pane.id !== paneId));
  const focusedPaneId =
    state.focusedPaneId === paneId
      ? (remaining[Math.max(0, index - 1)]?.id ?? remaining[0]!.id)
      : state.focusedPaneId;
  return {
    ...state,
    panes: remaining,
    focusedPaneId,
  };
}

/**
 * Remove split panes whose sessions have been deleted or archived.
 * Never removes the final remaining pane (it clears to undefined if invalid).
 */
export function pruneInvalidPanes(
  state: SplitPaneState,
  isValid: (sessionId: SessionId) => boolean,
): SplitPaneState {
  if (state.panes.length <= 1) return state;
  let next = state;
  for (const pane of state.panes) {
    if (pane.sessionId !== undefined && !isValid(pane.sessionId)) {
      if (next.panes.length > 1) {
        next = closePane(next, pane.id);
      } else {
        next = {
          ...next,
          panes: next.panes.map((entry) =>
            entry.id === pane.id ? { ...entry, sessionId: undefined } : entry,
          ),
        };
      }
    }
  }
  return next;
}

/**
 * Resize the pair of adjacent panes at `leftIndex` and `leftIndex + 1` by `deltaPx`,
 * clamping both sides so neither visible pane shrinks below `minPaneWidth`.
 * When a subset of panes is currently visible (e.g. 3 panes collapsed to 2 on a
 * 1000px viewport), scaling uses the visible weight sum so dragging tracks 1:1
 * in pixels and hidden pane weights stay untouched.
 */
export function resizeAdjacentPanes(
  state: SplitPaneState,
  leftIndex: number,
  deltaPx: number,
  containerWidth: number,
  minPaneWidth = MIN_SPLIT_PANE_WIDTH,
  visiblePaneIds?: readonly SplitPaneId[],
): SplitPaneState {
  if (
    leftIndex < 0 ||
    leftIndex >= state.panes.length - 1 ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0 ||
    !Number.isFinite(deltaPx) ||
    deltaPx === 0
  ) {
    return state;
  }

  const normalized = normalizeWeights(state.panes);
  const left = normalized[leftIndex]!;
  const right = normalized[leftIndex + 1]!;
  const pairWeight = left.weight + right.weight;

  let visibleWeight = 1;
  if (visiblePaneIds !== undefined && visiblePaneIds.length > 0) {
    const visibleSet = new Set(visiblePaneIds);
    if (visibleSet.has(left.id) && visibleSet.has(right.id)) {
      const sum = normalized.reduce(
        (acc, pane) => acc + (visibleSet.has(pane.id) ? pane.weight : 0),
        0,
      );
      if (sum > 0) visibleWeight = sum;
    }
  }

  const pairPx = (pairWeight / visibleWeight) * containerWidth;
  if (pairPx <= 0) return state;

  const effectiveMinPx = Math.min(minPaneWidth, pairPx / 2);
  const minWeight = (effectiveMinPx / containerWidth) * visibleWeight;
  const maxLeftWeight = Math.max(minWeight, pairWeight - minWeight);
  const nextLeftWeight = Math.min(
    maxLeftWeight,
    Math.max(minWeight, left.weight + (deltaPx / containerWidth) * visibleWeight),
  );
  const nextRightWeight = pairWeight - nextLeftWeight;

  if (Math.abs(nextLeftWeight - left.weight) < 1e-6) return state;

  const panes = normalized.map((pane, index) => {
    if (index === leftIndex) return { ...pane, weight: nextLeftWeight };
    if (index === leftIndex + 1) return { ...pane, weight: nextRightWeight };
    return pane;
  });
  return { ...state, panes };
}

/** True when `(x, y)` lies inside `rect` (inclusive, with optional pixel padding). */
export function isPointInsideRect(x: number, y: number, rect: RectLike, padding = 0): boolean {
  return (
    x >= rect.left - padding &&
    x <= rect.right + padding &&
    y >= rect.top - padding &&
    y <= rect.bottom + padding
  );
}

/**
 * True when executing `openInSplit` with the resolved drop intent will perform a real,
 * user-visible split or pane update rather than a no-op or misleading blank replacement.
 */
export function canExecuteSplitDrop(
  state: Pick<SplitPaneState, "panes" | "focusedPaneId">,
  params: {
    readonly sessionId: SessionId;
    readonly targetPaneId: SplitPaneId;
    readonly intent: SplitDropIntent;
    readonly maxPanes: number;
    readonly isTargetBlank?: boolean;
  },
): boolean {
  const { sessionId, targetPaneId, intent, maxPanes, isTargetBlank = false } = params;
  if (maxPanes < 2 && state.panes.length <= 1) return false;

  const targetPane = state.panes.find((pane) => pane.id === targetPaneId);
  if (targetPane === undefined) return false;

  // Single-pane blank/hero view has no active conversation to split beside;
  // do not show a misleading "split right" preview when dropping would only populate it.
  if (state.panes.length <= 1 && (targetPane.sessionId === undefined || isTargetBlank)) {
    return false;
  }

  const existingPane = state.panes.find((pane) => pane.sessionId === sessionId);
  if (existingPane !== undefined) {
    if (state.panes.length <= 1) return false;
    if (existingPane.id === targetPaneId) return false;
    // Replacing a target pane with an already-open session only focuses the existing pane.
    if (intent === "replace") return false;
    // Reordering an already-open pane is only meaningful if the resulting pane order changes.
    const next = openInSplit(
      { ...state, nextPaneSeq: state.panes.length + 1 },
      { sessionId, targetPaneId, intent, maxPanes },
    );
    const sameOrder =
      next.panes.length === state.panes.length &&
      next.panes.every((pane, index) => pane.id === state.panes[index]?.id);
    return !sameOrder;
  }

  return true;
}

/**
 * Resolve which split drop zone (if any) a dragged thread reference targets.
 *
 * - Default center transcript & Composer always return `null` so drag-to-reference works naturally.
 * - Left edge of the leftmost pane (`isFirstPane`) never triggers split so sidebar drag/reorder
 *   and custom-section drag-out are never hijacked by a 1px slip past the sidebar border.
 * - Single pane: only the right-edge narrow band (outside Composer & Header) triggers `split-right`.
 * - Multi-pane below capacity: right edge -> `split-right`, non-first left edge -> `split-left`,
 *   Header -> `replace`, body & Composer -> `null`.
 * - Multi-pane at capacity: Header or right edge -> `replace`, body & Composer -> `null`.
 */
export function resolveSplitDropZone(params: {
  readonly clientX: number;
  readonly clientY: number;
  readonly paneRect: RectLike;
  readonly composerRect: RectLike | null;
  readonly targetPaneId: SplitPaneId;
  readonly paneCount: number;
  readonly maxPanes: number;
  readonly isFirstPane?: boolean;
  readonly insideComposerElement?: boolean;
  readonly insideHeader?: boolean;
  readonly headerRect?: RectLike | null;
}): SplitDropResolution | null {
  const {
    clientX,
    clientY,
    paneRect,
    composerRect,
    targetPaneId,
    paneCount,
    maxPanes,
    isFirstPane,
    insideComposerElement = false,
    insideHeader = false,
    headerRect = null,
  } = params;

  if (insideComposerElement) return null;
  if (composerRect !== null && isPointInsideRect(clientX, clientY, composerRect)) return null;
  if (paneRect.width <= 0 || paneRect.height <= 0) return null;
  if (!isPointInsideRect(clientX, clientY, paneRect)) return null;
  if (maxPanes <= 1 && paneCount <= 1) return null;

  const inHeader =
    insideHeader || (headerRect !== null && isPointInsideRect(clientX, clientY, headerRect));
  const isFirst = isFirstPane ?? paneCount <= 1;
  const edgeWidth = splitEdgeZoneWidth(paneRect.width, paneCount);
  const inRightEdge = edgeWidth > 0 && clientX >= paneRect.right - edgeWidth;
  const inLeftEdge = !isFirst && edgeWidth > 0 && clientX <= paneRect.left + edgeWidth;

  if (paneCount <= 1) {
    if (inHeader) return null;
    return inRightEdge ? { targetPaneId, intent: "split-right" } : null;
  }

  if (inHeader) {
    return { targetPaneId, intent: "replace" };
  }

  if (paneCount < maxPanes) {
    if (inRightEdge) return { targetPaneId, intent: "split-right" };
    if (inLeftEdge) return { targetPaneId, intent: "split-left" };
    return null;
  }

  return inRightEdge ? { targetPaneId, intent: "replace" } : null;
}
