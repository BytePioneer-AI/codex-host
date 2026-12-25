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
};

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
      toggleSidebar: (d) => {
        d.layoutInfo.rightbarInstant = false;
        if (d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE)
          d.layoutInfo.narrowExpanded = !d.layoutInfo.narrowExpanded;
        else d.layoutInfo.sidebarCollapsed = !d.layoutInfo.sidebarCollapsed;
      },
      // Idempotent narrow-drawer setter: avoids stale-closure double-toggles when
      // a child effect (e.g. openRightbar) already collapsed the drawer in the same commit.
      setNarrowExpanded: (d, expanded: boolean) => {
        if (d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE) {
          d.layoutInfo.rightbarInstant = false;
          d.layoutInfo.narrowExpanded = expanded;
        }
      },
      // Crossing the breakpoint in either direction drops the override: the
      // narrow default is auto-collapsed, the wide state is the preference.
      setViewportWidth: (d, width: number) => {
        if (d.layoutInfo.viewportWidth === width) return;
        d.layoutInfo.rightbarInstant = false;
        if (d.layoutInfo.viewportWidth < SIDEBAR_AUTO_COLLAPSE !== width < SIDEBAR_AUTO_COLLAPSE) {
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
      },
    },
  });
  return handle;
}
