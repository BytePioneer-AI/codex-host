/** Pure helpers for split-conversation right-sidebar ownership, continuity, and overlay layout. */
import type { SplitWorkspaceSummary } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";

/** Empty single-pane fallback used before `ctx.conversation` mounts or in tests without splits. */
export const EMPTY_SPLIT_WORKSPACE: SplitWorkspaceSummary = {
  panes: [],
  focusedPaneId: "",
};

/** Minimum comfortable width (px) per split conversation pane, aligned with `ui-conversation`. */
export const SPLIT_MIN_PANE_WIDTH_PX = 380;
/** Minimum total center width (px) required before a 2-pane split collapses to 1 pane. */
export const SPLIT_COLLAPSE_CENTER_WIDTH_PX = 780;
/** Subpixel/border safety margin so reserving a rightbar track never trips split collapse. */
export const SPLIT_TRACK_SAFETY_PX = 8;
/** Hysteresis band (px) preventing rapid push/overlay oscillation during window resizing. */
export const SPLIT_TRACK_HYSTERESIS_PX = 24;

export type SplitRightbarToggleAction =
  | { readonly kind: "collapse" }
  | { readonly kind: "expand-mounted" }
  | { readonly kind: "focus-and-expand"; readonly sessionId: SessionId };

/** Decide how clicking a specific split pane's right-sidebar button updates focus and expansion. */
export function planSplitPaneRightbarToggle(params: {
  readonly targetSessionId: SessionId;
  readonly mountedSessionId: SessionId | undefined;
  readonly rightbarShown: boolean;
}): SplitRightbarToggleAction {
  if (params.rightbarShown && params.mountedSessionId === params.targetSessionId) {
    return { kind: "collapse" };
  }
  if (params.mountedSessionId === params.targetSessionId) {
    return { kind: "expand-mounted" };
  }
  return { kind: "focus-and-expand", sessionId: params.targetSessionId };
}

/** Minimum center column width (px) required to keep `visiblePaneCount` split panes uncollapsed. */
export function minSplitCenterWidthForPanes(visiblePaneCount: number): number {
  if (visiblePaneCount < 2) return 0;
  return Math.max(SPLIT_COLLAPSE_CENTER_WIDTH_PX, visiblePaneCount * SPLIT_MIN_PANE_WIDTH_PX);
}

/**
 * Decide whether an expanded right sidebar should reserve a layout grid track (`true`)
 * or float as a right-edge overlay (`false`) so split panes do not collapse on narrow screens.
 */
export function shouldUseSplitRightbarTrack(params: {
  readonly shown: boolean;
  readonly autoFullscreen: boolean;
  readonly visiblePaneCount: number;
  readonly trackedCenterWidth: number;
  readonly previousTrack?: boolean | undefined;
}): boolean {
  if (!params.shown || params.autoFullscreen) return false;
  if (params.visiblePaneCount < 2) return true;
  if (!Number.isFinite(params.trackedCenterWidth)) return false;

  const baseThreshold =
    minSplitCenterWidthForPanes(params.visiblePaneCount) + SPLIT_TRACK_SAFETY_PX;
  const threshold =
    params.previousTrack === false ? baseThreshold + SPLIT_TRACK_HYSTERESIS_PX : baseThreshold;
  return params.trackedCenterWidth >= threshold;
}

/**
 * Keeps right-sidebar expanded/collapsed continuity across split-pane focus switches
 * without altering single-pane per-session memory.
 */
export class SplitSidebarContinuity {
  private lastSelected: SessionId | undefined;
  private explicitExpandTarget: SessionId | undefined;
  private pendingSync: { readonly sessionId: SessionId; readonly expanded: boolean } | undefined;

  /** Record an explicit click on a split pane's right-sidebar button to focus and expand it. */
  requestExpandSession(sessionId: SessionId): void {
    this.explicitExpandTarget = sessionId;
    this.pendingSync = { sessionId, expanded: true };
  }

  /** Clear pending continuity overrides when the user explicitly toggles the sidebar. */
  noteManualExpandedChange(sessionId: SessionId, expanded: boolean): void {
    if (this.pendingSync?.sessionId === sessionId) {
      this.pendingSync = undefined;
    }
    if (!expanded && this.explicitExpandTarget === sessionId) {
      this.explicitExpandTarget = undefined;
    }
  }

  /**
   * Synchronize the arriving split pane's expanded state with the departing pane's state
   * (or honor an explicit expand button click on the target pane).
   */
  onSessionChange(params: {
    readonly nextSessionId: SessionId | undefined;
    readonly isSplit: boolean;
    readonly isPreviousExpanded: boolean;
    readonly applyExpanded: (sessionId: SessionId, expanded: boolean) => boolean;
  }): void {
    const prev = this.lastSelected;
    this.lastSelected = params.nextSessionId;

    if (!params.isSplit) {
      this.explicitExpandTarget = undefined;
      this.pendingSync = undefined;
      return;
    }

    const next = params.nextSessionId;
    if (next === undefined) {
      this.pendingSync = undefined;
      return;
    }

    if (prev === next) {
      if (this.explicitExpandTarget === next) {
        this.explicitExpandTarget = undefined;
        const applied = params.applyExpanded(next, true);
        this.pendingSync = applied ? undefined : { sessionId: next, expanded: true };
      }
      return;
    }

    let desiredExpanded: boolean | undefined;
    if (this.explicitExpandTarget === next) {
      this.explicitExpandTarget = undefined;
      desiredExpanded = true;
    } else if (prev !== undefined) {
      desiredExpanded = params.isPreviousExpanded;
    }

    if (desiredExpanded === undefined) {
      this.pendingSync = undefined;
      return;
    }

    const applied = params.applyExpanded(next, desiredExpanded);
    this.pendingSync = applied ? undefined : { sessionId: next, expanded: desiredExpanded };
  }

  /** Apply any deferred continuity state once a newly focused split pane's store is created. */
  onStoreAdopted(sessionId: SessionId, applyExpanded: (expanded: boolean) => void): void {
    if (this.pendingSync?.sessionId !== sessionId) return;
    const { expanded } = this.pendingSync;
    this.pendingSync = undefined;
    applyExpanded(expanded);
  }
}
