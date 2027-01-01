/**
 * Sidebar slot contract: the registrant-side props composition for the
 * layout-owned `sidebar` slot, plus the holes this shell declares. The shell
 * owns column geometry, the brand row, New Session, and global panel rows;
 * everything between the workspace section header and the list bottom is the
 * `sidebar.workspaces` registrant's (ui-workspace), and the foot is the
 * `sidebar.settings` registrant's (ui-settings), followed by optional footer
 * actions in `sidebar.footer.action`.
 */
import type { ReactNode } from "react";
import type {
  InjectFace,
  PropsLocale,
  PropsRenderSlots,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { WorkspaceId } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { ShortcutCatalogEntry } from "@deepseek-ai/dsh-client-shortcuts/client";
import type { MainPanelId } from "@deepseek-ai/dsh-client-ui-layout/client";
import type {
  NavigationHistoryState,
  SidebarGroupRoomItem,
} from "@deepseek-ai/dsh-client-ui-workspace/client";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface SlotMap {
    /** Non-interactive notification inside the collapsed sidebar expand button. */
    "sidebar.toggle.badge": { kind: "single"; scope: "root"; owner: Record<never, never> };
    /**
     * Brand mark rendered in the expanded brand row and collapsed rail.
     * Declared by this package's `sidebar` entry; deployments may replace
     * the shell's fish fallback without replacing the surrounding controls.
     */
    "sidebar.brand.mark": { kind: "single"; scope: "root"; owner: SidebarBrandMarkOwnerProps };
    /**
     * Brand name rendered beside the expanded mark. Declared by this
     * package's `sidebar` entry; the shell supplies a generic text fallback.
     */
    "sidebar.brand.name": { kind: "single"; scope: "root"; owner: SidebarBrandNameOwnerProps };
    /**
     * Global panel icons. Each list id addresses the matching main panel;
     * the sidebar owns the button and resolves its label from list metadata.
     */
    "sidebar.panellist": { kind: "list"; scope: "root"; owner: SidebarPanelIconOwnerProps };
    /** Actions after the global panels; they do not select a main panel. */
    "sidebar.primary.action": {
      kind: "list";
      scope: "root";
      owner: SidebarPrimaryActionOwnerProps;
    };
    /**
     * The workspace/session browsing region: section header, search, the
     * grouped/flat session list, and every workspace dialog. Declared by this
     * package's 'sidebar' entry (declaring is claiming); ui-workspace
     * registers the browser.
     */
    "sidebar.workspaces": { kind: "single"; scope: "root"; owner: SidebarSectionOwnerProps };
    /**
     * The settings seat at the sidebar foot. Declared by this package's
     * 'sidebar' entry; ui-settings registers its trigger row + modal panel.
     * The sidebar passes only its column state — it holds no settings state.
     */
    "sidebar.settings": { kind: "single"; scope: "root"; owner: SidebarSettingsOwnerProps };
    /**
     * Optional actions beside Settings at the sidebar foot. Declared by this
     * package's 'sidebar' entry; each action receives only the column state.
     */
    "sidebar.footer.action": { kind: "list"; scope: "root"; owner: SidebarFooterActionOwnerProps };
  }
}

/** Geometry supplied to the sidebar brand-mark occupant. */
export interface SidebarBrandMarkOwnerProps {
  /** Requested square edge in pixels. */
  size: number;
}

/** Empty owner share for the sidebar brand-name occupant. */
export interface SidebarBrandNameOwnerProps {
  /** Marker field: the occupant owns its own content and width. */
  children?: never;
}

/** Icon presentation supplied by the global panel row. */
export interface SidebarPanelIconOwnerProps {
  /** Requested square edge in pixels. */
  size: number;
  /** Whether this panel is selected in the main column. */
  active: boolean;
}

/** Shell-owned button chrome for actions beside the global panel entries. */
export interface SidebarPrimaryActionOwnerProps {
  /** Requested icon size; the shell owns wide/rail presentation. */
  size: number;
  /** Render a navigation action beside the global panel entries. */
  renderAction: (action: {
    label: string;
    icon: ReactNode;
    onClick: () => void;
    active?: boolean;
  }) => ReactNode;
}

/** Serializable metadata for one active global panel list registration. */
export interface SidebarPanelMetadata {
  /** List id and matching main panel key. */
  id: MainPanelId;
  /** Ascending row order; ties retain registration order. */
  order: number;
  /** Row title and accessible name: resolved label, or the id when omitted. */
  label: string;
}

/** Serializable metadata for one primary action registration (or any navigation row). */
export interface SidebarNavigationEntry {
  /** List id; the key stored when the user hides this row. */
  id: string;
  /** Ascending row order; ties retain registration order. */
  order: number;
  /** Name shown in the visibility menu: resolved label, or the id when omitted. */
  label: string;
}

/**
 * Owner share of the browser hole — the only facts crossing the shell/region
 * boundary. Business data and actions arrive through the region's own inject.
 */
export interface SidebarSectionOwnerProps {
  /** Shell fold-state output: wide renders the full browser, rail the icon column. */
  wide: boolean;
  /** Rail icons request expansion; the browser rides the wide flip for focus. */
  expandSidebar: () => void;
}

/**
 * Owner share of the sidebar settings seat: the column display state the
 * occupant's trigger row must render against (wide row vs rail icon).
 */
export interface SidebarSettingsOwnerProps {
  /** Whether the sidebar renders wide content (false = 56px rail). */
  wide: boolean;
}

/** Owner share of an action rendered beside Settings at the sidebar foot. */
export interface SidebarFooterActionOwnerProps {
  /** Whether the sidebar renders wide content (false = 56px rail). */
  wide: boolean;
}

/**
 * Registrant-private injected share (arrives via the register inject
 * factory). The renderer binds the panel metadata source to usePanels.
 */
export type SidebarRootInjected = {
  /**
   * Start a New Session: with a workspace, reuse-or-create its blank session
   * and open it; without one, inherit the current Session Workspace, then the
   * recent Workspace, or clear into the New Session pure view when none exist.
   */
  startSession: (workspaceId?: WorkspaceId) => void;
  /** Toggle the sidebar column through the layout service. */
  toggleSidebar: () => void;
  /** Select the global panel addressed by a sidebar row, or null to return to the conversation. */
  selectPanel: (id: MainPanelId | null) => void;
  /** Toggle whether one global navigation entry stays visible in the sidebar. */
  toggleHiddenEntry: (id: string) => void;
  /** Show the previous main-view location (Thread, draft, or global panel). */
  goBack: () => void;
  /** Show the next main-view location after a Back. */
  goForward: () => void;
  /** Private reactive sources bound to framework selector hooks. */
  hooks: {
    panels: ObservableSnapshot<readonly SidebarPanelMetadata[]>;
    primaryActions: ObservableSnapshot<readonly SidebarNavigationEntry[]>;
    entryOrder: ObservableSnapshot<readonly string[]>;
    hiddenEntries: ObservableSnapshot<ReadonlySet<string>>;
    shortcuts: ObservableSnapshot<readonly ShortcutCatalogEntry[]>;
    navigationHistory: ObservableSnapshot<NavigationHistoryState>;
    groupRooms: ObservableSnapshot<readonly SidebarGroupRoomItem[]>;
  };
};

/**
 * Full component props: layout owner state/actions plus the declared holes'
 * render shares, this package's injected callbacks, and the standard locale
 * seat. Panel metadata arrives through an injected observable.
 */
export type SidebarRootComponentProps = PropsRuntime<"sidebar"> &
  PropsRenderSlots<
    | "sidebar.brand.mark"
    | "sidebar.brand.name"
    | "sidebar.toggle.badge"
    | "sidebar.panellist"
    | "sidebar.primary.action"
    | "sidebar.workspaces"
    | "sidebar.settings"
    | "sidebar.footer.action"
  > &
  InjectFace<SidebarRootInjected> &
  PropsLocale<"sidebar">;
