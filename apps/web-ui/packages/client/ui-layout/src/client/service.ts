/**
 * LayoutController: the cross-plugin panel-action face behind ctx.layout.
 * Panel geometry and main-panel selection live in the root layout store;
 * the current-session selection lives with the runtime sessions service, and
 * the per-session active view dissolved into ui-conversation's session store
 * (its only consumer). What remains here is the contract other plugins'
 * apply worlds reach for panel transitions (main-panel selection and sidebar toggle,
 * right-panel show/hide from ui-sidebar-right) — writes stay inside the
 * store's declared action set, shared with the root registration.
 */
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { BoundActions, HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { Branded } from "@deepseek-ai/dsh-brand";
import type { createLayoutStore, RightbarDefaultWidth } from "./stores.ts";

const MAIN_PANEL_STORAGE_KEY = "codexhost.web.mainPanel";

function readMainPanel(): MainPanelId | undefined {
  try {
    return (sessionStorage.getItem(scopeRelayV2StorageKey(MAIN_PANEL_STORAGE_KEY)) || undefined) as
      MainPanelId | undefined;
  } catch {
    return undefined;
  }
}

function saveMainPanel(panelId: MainPanelId | null): void {
  try {
    const key = scopeRelayV2StorageKey(MAIN_PANEL_STORAGE_KEY);
    if (panelId === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, panelId);
  } catch {
    // Navigation remains available when browser storage is restricted.
  }
}

/** Identity shared by a sidebar panel entry and its main-slot occupant. */
export type MainPanelId = Branded<"MainPanelId">;

/** Root-scoped navigation state exposed to panel-aware components. */
export interface PanelInfo {
  /** Selected global panel; null displays the current Conversation. */
  readonly activePanelId: MainPanelId | null;
}

/** The layout store's bound action set (framework-baked, draft params peeled). */
export type PanelActions = BoundActions<ReturnType<typeof createLayoutStore>>;

/** Panel navigation and geometry actions exposed through ctx.layout. */
export interface ILayout {
  /** Selected central panel from the same root store used by `usePanelInfo`. */
  readonly panelInfo: HostObservable<PanelInfo>;
  /**
   * Select a global central panel without changing the current Session.
   * @param panelId - registered main key, or null to show the Conversation.
   * @param navigation - commit an existing navigation without canceling its remaining work.
   * @throws if the selected main key is not registered; preserves the current selection.
   */
  selectPanel(panelId: MainPanelId | null, navigation?: AbortSignal): void;
  /**
   * Start an asynchronous navigation, superseding any earlier pending navigation.
   * @returns a signal aborted by the next navigation or layout disposal; check it before committing UI state.
   */
  beginNavigation(): AbortSignal;
  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void;
  /** Whether collapsed desktop Hover Peek is enabled (defaults to true, persisted). */
  readonly sidebarPeekEnabled?: HostObservable<boolean>;
  /** Persist whether collapsed desktop Hover Peek is enabled. */
  setSidebarPeekEnabled?(enabled: boolean): void;
  /** Toggle collapsed desktop Hover Peek preference. */
  toggleSidebarPeekEnabled?(): void;
  /** Immediately retract an open collapsed-sidebar Hover Peek overlay, if any. */
  dismissSidebarPeek?(): void;
  /**
   * Report the right panel's presentation without changing its expanded state.
   * @param track - whether the normal panel width reserves a grid track,
   *   including beneath a fullscreen overlay.
   * @param fullscreen - whether the panel covers the frame and hides its outer
   *   resize handle; independent of the underlying grid track.
   */
  openRightbar(track: boolean, fullscreen: boolean): void;
  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void;
  /**
   * Register a custom main panel's default rightbar width policy (with its own
   * saved drag width separate from the Conversation).
   * @param panelId - main panel key opting into a custom default rightbar width.
   * @param defaultWidth - `"min"` opens at `RIGHTBAR_MIN`; `"default"` uses 45% of the frame.
   * @returns a disposer that removes the registration.
   */
  registerPanelRightbarDefault(
    panelId: MainPanelId,
    defaultWidth: RightbarDefaultWidth,
  ): () => void;
}

export interface SidebarPeekControllerHooks {
  readonly enabled: HostObservable<boolean>;
  readonly setEnabled: (enabled: boolean) => void;
  readonly dismiss: () => void;
}

/** Cross-plugin panel-action face (ctx.layout). */
export class LayoutController implements ILayout {
  private navigation = new AbortController();
  private pendingPanelId = readMainPanel();
  private readonly panelRightbarDefaults = new Map<MainPanelId, symbol>();
  readonly sidebarPeekEnabled?: HostObservable<boolean>;

  /**
   * @param panels - actions of the instance shared with the root entry.
   * @param hasMainPanel - checks the live main-slot registry for a panel id.
   * @param panelInfo - root store's shared central-panel selection source.
   * @param sidebarPeek - optional collapsed-sidebar Hover Peek preference & dismiss hooks.
   */
  constructor(
    private readonly panels: PanelActions,
    private readonly hasMainPanel: (id: MainPanelId) => boolean,
    readonly panelInfo: HostObservable<PanelInfo>,
    private readonly sidebarPeek?: SidebarPeekControllerHooks,
  ) {
    if (sidebarPeek !== undefined) {
      this.sidebarPeekEnabled = sidebarPeek.enabled;
    }
  }

  /** Select a global panel or return to the Conversation. */
  selectPanel(panelId: MainPanelId | null, navigation?: AbortSignal): void {
    if (navigation?.aborted) return;
    if (panelId !== null && !this.hasMainPanel(panelId)) {
      throw new Error(`layout.selectPanel: main panel "${panelId}" is not registered`);
    }
    this.pendingPanelId = undefined;
    if (navigation === undefined) this.navigation.abort();
    this.panels.selectPanel(panelId);
    saveMainPanel(panelId);
    this.sidebarPeek?.dismiss();
  }

  /** Restore a saved page when its plugin registers; discard a page that is unloaded. */
  retainMainPanels(panelIds: readonly string[]): void {
    if (this.pendingPanelId !== undefined && panelIds.includes(this.pendingPanelId)) {
      // Startup Session restoration keeps running underneath the selected page.
      this.panels.selectPanel(this.pendingPanelId);
      this.pendingPanelId = undefined;
    }
    const previous = this.panelInfo.getSnapshot().activePanelId;
    this.panels.retainMainPanels(panelIds);
    if (previous !== this.panelInfo.getSnapshot().activePanelId) saveMainPanel(null);
  }

  /** @returns the new pending navigation's cancellation signal. */
  beginNavigation(): AbortSignal {
    this.navigation.abort();
    this.navigation = new AbortController();
    return this.navigation.signal;
  }

  /** Invalidate pending navigations when the layout owner is unloaded. */
  dispose(): void {
    this.navigation.abort();
    this.panelRightbarDefaults.clear();
  }

  /** Toggle the sidebar panel (closed ⟷ contract default width). */
  toggleSidebar(): void {
    this.sidebarPeek?.dismiss();
    this.panels.toggleSidebar();
  }

  /** Persist whether collapsed desktop Hover Peek is enabled. */
  setSidebarPeekEnabled(enabled: boolean): void {
    this.sidebarPeek?.setEnabled(enabled);
  }

  /** Toggle collapsed desktop Hover Peek preference. */
  toggleSidebarPeekEnabled(): void {
    if (this.sidebarPeek === undefined) return;
    this.sidebarPeek.setEnabled(!this.sidebarPeek.enabled.getSnapshot());
  }

  /** Immediately retract an open collapsed-sidebar Hover Peek overlay, if any. */
  dismissSidebarPeek(): void {
    this.sidebarPeek?.dismiss();
  }

  /** Report the right panel's track and fullscreen presentation. */
  openRightbar(track: boolean, fullscreen: boolean): void {
    this.panels.openRightbar(track, fullscreen);
  }

  /** Report the right panel as hidden: no track, no handle. */
  closeRightbar(): void {
    this.panels.closeRightbar();
  }

  /** Register a main panel's default rightbar width policy and isolated width preference. */
  registerPanelRightbarDefault(
    panelId: MainPanelId,
    defaultWidth: RightbarDefaultWidth,
  ): () => void {
    const token = Symbol("panelRightbarDefault");
    this.panelRightbarDefaults.set(panelId, token);
    this.panels.setPanelRightbarDefault(panelId, defaultWidth);
    return () => {
      if (this.panelRightbarDefaults.get(panelId) !== token) return;
      this.panelRightbarDefaults.delete(panelId);
      this.panels.setPanelRightbarDefault(panelId, null);
    };
  }
}
