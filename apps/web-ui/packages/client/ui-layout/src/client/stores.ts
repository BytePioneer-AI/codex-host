/**
 * Root-owned frame measurement, panel preferences, and presentation reports.
 * The registration supplies a fresh store and binds its actions to ctx.layout.
 */
import {
  defineStore,
  scopeRelayV2StorageKey,
  type EngineStoreHandle,
} from "@deepseek-ai/dsh-client-store";
import type { MainPanelId } from "./service.ts";
import {
  clampWidth,
  PHONE_BREAKPOINT,
  RIGHTBAR_DEFAULT_RATIO,
  RIGHTBAR_MAX_RATIO,
  RIGHTBAR_MIN,
  SIDEBAR_AUTO_COLLAPSE,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
} from "./columns.ts";

const SIDEBAR_WIDTH_KEY = "codexhost.sidebar.width";

function readSidebarWidth(): number {
  try {
    const px = Number(localStorage.getItem(scopeRelayV2StorageKey(SIDEBAR_WIDTH_KEY)));
    return Number.isFinite(px) && px > 0
      ? clampWidth(px, SIDEBAR_MIN, SIDEBAR_MAX)
      : SIDEBAR_DEFAULT;
  } catch {
    return SIDEBAR_DEFAULT;
  }
}

/** Persist only a completed drag, never an intermediate frame or the collapsed rail. */
export function saveSidebarWidth(px: number): void {
  try {
    const width = clampWidth(px, SIDEBAR_MIN, SIDEBAR_MAX);
    localStorage.setItem(scopeRelayV2StorageKey(SIDEBAR_WIDTH_KEY), String(width));
  } catch {
    // The in-memory width still works when browser storage is unavailable.
  }
}

/** Default initial width policy for a main panel's rightbar before user dragging. */
export type RightbarDefaultWidth = "default" | "min";

/** Temporary desktop layout expansion requested while a right-sidebar surface is focused. */
export interface RightbarFocusPolicy {
  /** Temporarily collapse the left sidebar without changing the user's saved preference. */
  readonly collapseSidebar: boolean;
  /** Temporary minimum rightbar width ratio (0..1), still bounded by RIGHTBAR_MAX_RATIO and CENTER_MIN. */
  readonly minWidthRatio: number;
}

/**
 * Layout preferences. Responsive concessions never rewrite widths;
 * the right panel's expanded state belongs to its occupant.
 */
type LayoutState = {
  panelInfo: {
    /** Null selects the Conversation; global panels keep the current Session intact. */
    activePanelId: MainPanelId | null;
  };
  /** Registered per-panel default rightbar width policies (only for panels opting in). */
  panelRightbarDefaults: Record<string, RightbarDefaultWidth>;
  /** Saved rightbar widths for panels with a registered default width policy. */
  panelRightbarWidths: Record<string, number | null>;
  /** Saved rightbar width for the Conversation and unregistered panels. */
  conversationRightbar: number | null;
  layoutInfo: LayoutInfo;
};

type LayoutInfo = {
  /** Last expanded width, independent of the rail and phone drawer. */
  sidebar: number;
  sidebarCollapsed: boolean;
  /** Last positive frame measurement; window width bootstraps the first render. */
  viewportWidth: number;
  narrowExpanded: boolean;
  /**
   * Saved right panel width in px for the active rightbar slot, or null before its
   * first opening. Resizing the frame and closing the panel preserve this preference.
   */
  rightbar: number | null;
  /** Default rightbar width policy active for the current main panel. */
  rightbarDefault: RightbarDefaultWidth;
  /**
   * Active rightbar width slot (`null` for Conversation and unregistered panels,
   * or the panel id for panels with a registered default width policy).
   */
  rightbarSlot: MainPanelId | null;
  /**
   * Whether the right panel is drawn at all, in either presentation.
   *
   * Derived chrome, not a source of truth: whether the right surface is
   * expanded is a recorded fact owned by that surface, reported here so the
   * frame can place the panel's resize handle. The occupant reports it; nothing
   * else writes it.
   */
  rightbarShown: boolean;
  /**
   * Whether the normal panel width reserves a grid track, including beneath
   * fullscreen. Reported by the occupant; always false while hidden.
   */
  rightbarTrack: boolean;
  /** Reported fullscreen presentation; hides the outer resize handle. */
  rightbarFullscreen: boolean;
  /** Suppress transitions for a fullscreen exit until another geometry action. */
  rightbarInstant: boolean;
  /** Temporary focus expansion policy owned by the active right-sidebar surface. */
  rightbarFocus: RightbarFocusPolicy | null;
  /** True once the user manually expanded/toggled the left sidebar during the current focus session. */
  rightbarFocusSidebarBroken: boolean;
  /** True once the user manually dragged the rightbar divider during the current focus session. */
  rightbarFocusWidthBroken: boolean;
};

/**
 * Whether the temporary rightbar focus policy currently applies to desktop geometry.
 * Narrow viewports (< SIDEBAR_AUTO_COLLAPSE), hidden rightbars, and fullscreen are excluded.
 */
export function isRightbarFocusActive(layoutInfo: LayoutInfo): boolean {
  return (
    layoutInfo.rightbarFocus !== null &&
    layoutInfo.viewportWidth >= SIDEBAR_AUTO_COLLAPSE &&
    layoutInfo.rightbarShown &&
    !layoutInfo.rightbarFullscreen
  );
}

/** Whether the left sidebar is currently collapsed only because of an unbroken focus policy. */
export function isSidebarCollapsedByFocus(layoutInfo: LayoutInfo): boolean {
  return (
    isRightbarFocusActive(layoutInfo) &&
    layoutInfo.rightbarFocus?.collapseSidebar === true &&
    !layoutInfo.rightbarFocusSidebarBroken
  );
}

/** Resolve the rendered left-sidebar collapsed state without mutating persisted preferences. */
export function resolveEffectiveSidebarCollapsed(layoutInfo: LayoutInfo): boolean {
  if (layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) {
    return !layoutInfo.narrowExpanded;
  }
  if (isSidebarCollapsedByFocus(layoutInfo)) {
    return true;
  }
  return layoutInfo.sidebarCollapsed;
}

/** Resolve the saved (or panel-default) rightbar width before any temporary focus expansion. */
export function resolveSavedRightbarWidth(layoutInfo: LayoutInfo): number {
  return (
    layoutInfo.rightbar ??
    (layoutInfo.rightbarDefault === "min"
      ? RIGHTBAR_MIN
      : layoutInfo.viewportWidth * RIGHTBAR_DEFAULT_RATIO)
  );
}

/** Resolve the requested rightbar width after applying any unbroken temporary focus policy. */
export function resolveEffectiveRightbarWidth(layoutInfo: LayoutInfo): number {
  const saved = resolveSavedRightbarWidth(layoutInfo);
  const policy = layoutInfo.rightbarFocus;
  if (
    isRightbarFocusActive(layoutInfo) &&
    !layoutInfo.rightbarFocusWidthBroken &&
    policy !== null &&
    policy.minWidthRatio > 0
  ) {
    return Math.max(saved, Math.round(layoutInfo.viewportWidth * policy.minWidthRatio));
  }
  return saved;
}

function normalizeRightbarFocus(policy: RightbarFocusPolicy | null): RightbarFocusPolicy | null {
  if (policy === null) return null;
  const minWidthRatio = Number.isFinite(policy.minWidthRatio)
    ? Math.min(1, Math.max(0, policy.minWidthRatio))
    : 0;
  if (!policy.collapseSidebar && minWidthRatio <= 0) return null;
  return {
    collapseSidebar: policy.collapseSidebar,
    minWidthRatio,
  };
}

function sameRightbarFocus(a: RightbarFocusPolicy | null, b: RightbarFocusPolicy | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.collapseSidebar === b.collapseSidebar && a.minWidthRatio === b.minWidthRatio;
}

/**
 * Annotation twin of the actions literal below (the export needs a declared
 * return type); drift fails assignability at the defineStore call.
 */
type LayoutActions = {
  selectPanel: (draft: LayoutState, panelId: MainPanelId | null) => void;
  retainMainPanels: (draft: LayoutState, panelIds: readonly string[]) => void;
  setPanelRightbarDefault: (
    draft: LayoutState,
    panelId: MainPanelId,
    defaultWidth: RightbarDefaultWidth | null,
  ) => void;
  setSidebar: (draft: LayoutState, px: number) => void;
  toggleSidebar: (draft: LayoutState) => void;
  setNarrowExpanded: (draft: LayoutState, expanded: boolean) => void;
  setViewportWidth: (draft: LayoutState, width: number) => void;
  setRightbar: (draft: LayoutState, px: number, expectedSlot?: MainPanelId | null) => void;
  openRightbar: (draft: LayoutState, track: boolean, fullscreen: boolean) => void;
  closeRightbar: (draft: LayoutState) => void;
  setRightbarFocus: (draft: LayoutState, policy: RightbarFocusPolicy | null) => void;
};

function defaultRightbarWidth(viewportWidth: number, policy: RightbarDefaultWidth): number {
  if (policy === "min") return RIGHTBAR_MIN;
  return Math.max(RIGHTBAR_MIN, Math.round(viewportWidth * RIGHTBAR_DEFAULT_RATIO));
}

function activeRightbarSlot(state: LayoutState): {
  panelId: MainPanelId | null;
  policy: RightbarDefaultWidth;
} {
  const activePanelId = state.panelInfo.activePanelId;
  if (activePanelId !== null) {
    const policy = state.panelRightbarDefaults[activePanelId];
    if (policy !== undefined) {
      return { panelId: activePanelId, policy };
    }
  }
  return { panelId: null, policy: "default" };
}

function syncActiveRightbar(draft: LayoutState): void {
  const { panelId, policy } = activeRightbarSlot(draft);
  const width =
    panelId !== null ? (draft.panelRightbarWidths[panelId] ?? null) : draft.conversationRightbar;
  if (draft.layoutInfo.rightbar !== width) {
    draft.layoutInfo.rightbar = width;
  }
  if (draft.layoutInfo.rightbarDefault !== policy) {
    draft.layoutInfo.rightbarDefault = policy;
  }
  if (draft.layoutInfo.rightbarSlot !== panelId) {
    draft.layoutInfo.rightbarSlot = panelId;
  }
}

/**
 * Restore the left sidebar width independently of transient visibility.
 * The right panel initializes at 45% of the frame on first opening
 * (or RIGHTBAR_MIN for panels opting into `"min"`) and keeps that px preference
 * across resizes and close. Drag writes clamp to the current frame's range.
 * Narrow sidebar toggles change only the expansion override; opening the right
 * panel clears that override.
 * @returns the store handle (spec + type + identity + factory in one).
 */
export function createLayoutStore(): EngineStoreHandle<LayoutState, LayoutActions> {
  const handle = defineStore({
    init: (): LayoutState => ({
      panelInfo: { activePanelId: null },
      panelRightbarDefaults: {},
      panelRightbarWidths: {},
      conversationRightbar: null,
      layoutInfo: {
        sidebar: readSidebarWidth(),
        sidebarCollapsed: false,
        viewportWidth: window.innerWidth,
        narrowExpanded: false,
        rightbar: null,
        rightbarDefault: "default",
        rightbarSlot: null,
        rightbarShown: false,
        rightbarTrack: false,
        rightbarFullscreen: false,
        rightbarInstant: false,
        rightbarFocus: null,
        rightbarFocusSidebarBroken: false,
        rightbarFocusWidthBroken: false,
      },
    }),
    actions: {
      selectPanel: (d, panelId: MainPanelId | null) => {
        d.panelInfo.activePanelId = panelId;
        if (panelId !== null && d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE)
          d.layoutInfo.narrowExpanded = false;
        syncActiveRightbar(d);
      },
      retainMainPanels: (d, panelIds: readonly string[]) => {
        if (d.panelInfo.activePanelId !== null && !panelIds.includes(d.panelInfo.activePanelId)) {
          d.panelInfo.activePanelId = null;
          syncActiveRightbar(d);
        }
      },
      setPanelRightbarDefault: (
        d,
        panelId: MainPanelId,
        defaultWidth: RightbarDefaultWidth | null,
      ) => {
        if (defaultWidth === null) {
          delete d.panelRightbarDefaults[panelId];
          delete d.panelRightbarWidths[panelId];
        } else {
          d.panelRightbarDefaults[panelId] = defaultWidth;
        }
        syncActiveRightbar(d);
      },
      setSidebar: (d, px: number) => {
        d.layoutInfo.rightbarInstant = false;
        d.layoutInfo.sidebar = clampWidth(px, SIDEBAR_MIN, SIDEBAR_MAX);
      },
      // Narrow toggles flip only the override: the width preference survives
      // untouched, so re-widening restores the pre-squeeze layout.
      // When a temporary focus policy is holding the desktop sidebar collapsed,
      // the first toggle expands immediately and releases the focus collapse.
      toggleSidebar: (d) => {
        d.layoutInfo.rightbarInstant = false;
        if (d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) {
          d.layoutInfo.narrowExpanded = !d.layoutInfo.narrowExpanded;
        } else if (isSidebarCollapsedByFocus(d.layoutInfo)) {
          d.layoutInfo.rightbarFocusSidebarBroken = true;
          d.layoutInfo.sidebarCollapsed = false;
        } else {
          d.layoutInfo.sidebarCollapsed = !d.layoutInfo.sidebarCollapsed;
        }
      },
      // Idempotent narrow-drawer setter: avoids stale-closure double-toggles when
      // a child effect (e.g. openRightbar) already collapsed the drawer in the same commit.
      setNarrowExpanded: (d, expanded: boolean) => {
        if (d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) {
          d.layoutInfo.rightbarInstant = false;
          d.layoutInfo.narrowExpanded = expanded;
        }
      },
      // Crossing SIDEBAR_AUTO_COLLAPSE in either direction, or folding down
      // across PHONE_BREAKPOINT into the overlay drawer, drops narrowExpanded
      // so a mid-width inline sidebar does not ambush the phone view.
      setViewportWidth: (d, width: number) => {
        if (d.layoutInfo.viewportWidth === width) return;
        d.layoutInfo.rightbarInstant = false;
        const crossedAutoCollapse =
          d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE !== width < SIDEBAR_AUTO_COLLAPSE;
        const enteredPhone =
          d.layoutInfo.viewportWidth >= PHONE_BREAKPOINT && width < PHONE_BREAKPOINT;
        if (crossedAutoCollapse || enteredPhone) {
          d.layoutInfo.narrowExpanded = false;
        }
        d.layoutInfo.viewportWidth = width;
      },
      setRightbar: (d, px: number, expectedSlot?: MainPanelId | null) => {
        const { panelId } = activeRightbarSlot(d);
        if (expectedSlot !== undefined && panelId !== expectedSlot) return;
        d.layoutInfo.rightbarInstant = false;
        const clamped = clampWidth(
          px,
          RIGHTBAR_MIN,
          Math.max(RIGHTBAR_MIN, d.layoutInfo.viewportWidth * RIGHTBAR_MAX_RATIO),
        );
        if (panelId !== null) {
          d.panelRightbarWidths[panelId] = clamped;
        } else {
          d.conversationRightbar = clamped;
        }
        d.layoutInfo.rightbar = clamped;
        if (isRightbarFocusActive(d.layoutInfo)) {
          d.layoutInfo.rightbarFocusWidthBroken = true;
        }
      },
      openRightbar: (d, track: boolean, fullscreen: boolean) => {
        if (
          !d.layoutInfo.rightbarShown ||
          d.layoutInfo.rightbarTrack !== track ||
          d.layoutInfo.rightbarFullscreen !== fullscreen
        ) {
          d.layoutInfo.rightbarInstant = d.layoutInfo.rightbarFullscreen && !fullscreen;
        }
        if (!d.layoutInfo.rightbarShown && d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE)
          d.layoutInfo.narrowExpanded = false;
        const { panelId, policy } = activeRightbarSlot(d);
        const savedWidth =
          panelId !== null ? (d.panelRightbarWidths[panelId] ?? null) : d.conversationRightbar;
        const resolvedWidth =
          savedWidth ?? defaultRightbarWidth(d.layoutInfo.viewportWidth, policy);
        if (panelId !== null) {
          d.panelRightbarWidths[panelId] = resolvedWidth;
        } else {
          d.conversationRightbar = resolvedWidth;
        }
        d.layoutInfo.rightbar = resolvedWidth;
        d.layoutInfo.rightbarDefault = policy;
        d.layoutInfo.rightbarSlot = panelId;
        d.layoutInfo.rightbarShown = true;
        d.layoutInfo.rightbarTrack = track;
        d.layoutInfo.rightbarFullscreen = fullscreen;
      },
      closeRightbar: (d) => {
        if (d.layoutInfo.rightbarShown)
          d.layoutInfo.rightbarInstant = d.layoutInfo.rightbarFullscreen;
        d.layoutInfo.rightbarShown = false;
        d.layoutInfo.rightbarTrack = false;
        d.layoutInfo.rightbarFullscreen = false;
        d.layoutInfo.rightbarFocus = null;
        d.layoutInfo.rightbarFocusSidebarBroken = false;
        d.layoutInfo.rightbarFocusWidthBroken = false;
      },
      setRightbarFocus: (d, policy: RightbarFocusPolicy | null) => {
        const normalized = normalizeRightbarFocus(policy);
        if (sameRightbarFocus(d.layoutInfo.rightbarFocus, normalized)) return;
        d.layoutInfo.rightbarInstant = false;
        if (normalized === null) {
          d.layoutInfo.rightbarFocus = null;
          d.layoutInfo.rightbarFocusSidebarBroken = false;
          d.layoutInfo.rightbarFocusWidthBroken = false;
          return;
        }
        if (d.layoutInfo.rightbarFocus === null) {
          d.layoutInfo.rightbarFocusSidebarBroken = false;
          d.layoutInfo.rightbarFocusWidthBroken = false;
        }
        d.layoutInfo.rightbarFocus = normalized;
      },
    },
  });
  return handle;
}
