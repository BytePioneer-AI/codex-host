/** Temporary desktop focus-layout policy resolution for collaborative sidebar browser tabs. */
import type { SidebarBrowserControlMode } from "@codexhost/shared-contracts/sidebar-browser";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { TabId, TabRecord } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { RightbarFocusPolicy } from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { BROWSER_KIND } from "../definition.tsx";
import { isCollabTabKey, type SidebarBrowserCollabStore } from "./collab-store.ts";

/** Default browse width ratio when a collaborative browser tab is active on desktop. */
export const COLLAB_BROWSER_BROWSE_RATIO = 0.62;
/** Expanded takeover width ratio while the user directly controls the collaborative page. */
export const COLLAB_BROWSER_TAKEOVER_RATIO = 0.7;

export interface CollabBrowserFocusInput {
  readonly expanded: boolean;
  readonly activeTab: Pick<TabRecord, "id" | "kind"> | undefined;
  readonly activeTabHost?: "dock" | "float";
  readonly collabTab?: boolean;
  readonly attachOnly?: boolean;
  readonly tabKey?: string;
  readonly controlMode?: SidebarBrowserControlMode;
}

/**
 * Derive the temporary desktop focus policy for the active right-sidebar tab.
 * Returns `null` when the sidebar is collapsed, the active tab is floating (not docked),
 * or the active tab is not a collaborative browser tab, allowing the enclosing frame to
 * restore saved preferences losslessly.
 */
export function resolveCollabBrowserFocusPolicy(
  input: CollabBrowserFocusInput,
): RightbarFocusPolicy | null {
  if (!input.expanded || input.activeTab?.kind !== BROWSER_KIND || input.activeTabHost !== "dock") {
    return null;
  }
  const isCollab =
    input.collabTab === true ||
    (input.collabTab !== false && input.attachOnly === true) ||
    isCollabTabKey(input.tabKey) ||
    input.controlMode === "agent_driving" ||
    input.controlMode === "awaiting_user" ||
    input.controlMode === "user_control";
  if (!isCollab) return null;
  return {
    collapseSidebar: true,
    minWidthRatio:
      input.controlMode === "user_control" || input.controlMode === "awaiting_user"
        ? COLLAB_BROWSER_TAKEOVER_RATIO
        : COLLAB_BROWSER_BROWSE_RATIO,
  };
}

function samePolicy(a: RightbarFocusPolicy | null, b: RightbarFocusPolicy | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.collapseSidebar === b.collapseSidebar && a.minWidthRatio === b.minWidthRatio;
}

export interface ObserveCollabBrowserFocusOptions {
  readonly mounted: ObservableSnapshot<SessionId | undefined>;
  readonly expanded: ObservableSnapshot<boolean>;
  readonly activeTab: ObservableSnapshot<TabRecord | undefined>;
  readonly activeTabHost: ObservableSnapshot<"dock" | "float" | undefined>;
  readonly collabStore: Pick<SidebarBrowserCollabStore, "subscribe">;
  readonly inspectActiveTab: (
    sessionId: SessionId,
    tabId: TabId,
  ) => Omit<CollabBrowserFocusInput, "expanded" | "activeTab" | "activeTabHost">;
  readonly setRightbarFocus: (policy: RightbarFocusPolicy | null) => void;
}

/**
 * Keep the layout's temporary rightbar focus policy synced with the mounted session's
 * active docked collaborative browser tab and control mode, clearing cleanly on float,
 * tab switch, collapse, session switch, or disposal.
 */
export function observeCollabBrowserFocus(options: ObserveCollabBrowserFocusOptions): () => void {
  const {
    mounted,
    expanded,
    activeTab,
    activeTabHost,
    collabStore,
    inspectActiveTab,
    setRightbarFocus,
  } = options;
  let lastPolicy: RightbarFocusPolicy | null | undefined = undefined;

  const sync = (): void => {
    const sessionId = mounted.getSnapshot();
    const isExpanded = expanded.getSnapshot();
    const tab = activeTab.getSnapshot();
    const host = activeTabHost.getSnapshot();
    const nextPolicy =
      sessionId === undefined || !isExpanded || tab?.kind !== BROWSER_KIND || host !== "dock"
        ? null
        : resolveCollabBrowserFocusPolicy({
            expanded: isExpanded,
            activeTab: tab,
            activeTabHost: host,
            ...inspectActiveTab(sessionId, tab.id),
          });
    if (lastPolicy !== undefined && samePolicy(lastPolicy, nextPolicy)) return;
    lastPolicy = nextPolicy;
    setRightbarFocus(nextPolicy);
  };

  const unsubMounted = mounted.subscribe(sync);
  const unsubExpanded = expanded.subscribe(sync);
  const unsubActiveTab = activeTab.subscribe(sync);
  const unsubActiveTabHost = activeTabHost.subscribe(sync);
  const unsubCollab = collabStore.subscribe(sync);
  sync();

  return () => {
    unsubMounted();
    unsubExpanded();
    unsubActiveTab();
    unsubActiveTabHost();
    unsubCollab();
    if (lastPolicy !== null) {
      lastPolicy = null;
      setRightbarFocus(null);
    }
  };
}
