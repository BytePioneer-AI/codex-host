/** Compact floating takeover micro-pill docked above the conversation composer. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { SidebarBrowserCollabTabSummary } from "@codexhost/shared-contracts/sidebar-browser";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { TabRecord } from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Cursor02Icon } from "@hugeicons/core-free-icons";
import {
  Button,
  IconCloseOutlineRegular,
  IconRightUpOutlineRegular,
  IconSwapOutlineRegular,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarBrowserCollabStore } from "../collab/collab-store.ts";
import type {} from "../locales.ts";
import { AgentHarnessIcon } from "./agent-harness-icon.tsx";
import { shouldHideControlDock } from "./collab-layout.ts";
import css from "./SidebarBrowserControlDock.module.css";

export { shouldHideControlDock };

export interface SidebarBrowserControlDockInjected {
  readonly collabStore: SidebarBrowserCollabStore;
  readonly sidebarExpanded: ObservableSnapshot<boolean>;
  readonly sidebarActiveTab: ObservableSnapshot<TabRecord | undefined>;
  readonly onRevealTab: (sessionId: string, tab: SidebarBrowserCollabTabSummary) => void;
}

export type SidebarBrowserControlDockProps = PropsRuntime<"conversation.input.dock"> &
  PropsLocale<"sidebarBrowser"> &
  SidebarBrowserControlDockInjected;

/**
 * Secondary takeover entry above the conversation composer: appears as a centered micro-pill
 * only when the collaborative browser tab is not already visible in the expanded right sidebar.
 */
export function SidebarBrowserControlDock({
  sessionId,
  collabStore,
  sidebarExpanded,
  sidebarActiveTab,
  onRevealTab,
  t,
}: SidebarBrowserControlDockProps): ReactNode {
  const snapshot = useSyncExternalStore(
    useCallback((listener) => collabStore.subscribe(listener), [collabStore]),
    useCallback(() => collabStore.getSnapshot(), [collabStore]),
    useCallback(() => collabStore.getSnapshot(), [collabStore]),
  );
  const isSidebarExpanded = useSyncExternalStore(
    useCallback((listener) => sidebarExpanded.subscribe(listener), [sidebarExpanded]),
    useCallback(() => sidebarExpanded.getSnapshot(), [sidebarExpanded]),
    useCallback(() => sidebarExpanded.getSnapshot(), [sidebarExpanded]),
  );
  const activeTab = useSyncExternalStore(
    useCallback((listener) => sidebarActiveTab.subscribe(listener), [sidebarActiveTab]),
    useCallback(() => sidebarActiveTab.getSnapshot(), [sidebarActiveTab]),
    useCallback(() => sidebarActiveTab.getSnapshot(), [sidebarActiveTab]),
  );

  if (!sessionId) return null;
  void snapshot.version;
  const activeTabs = collabStore.getActiveTabsForSession(String(sessionId));
  const primary = activeTabs[0];
  if (primary === undefined) return null;

  const bound = collabStore.findBindingForKey(primary.tabKey);
  if (
    shouldHideControlDock({
      isSidebarExpanded,
      activeTabId: activeTab?.id,
      boundTabId: bound?.tabId,
    })
  ) {
    return null;
  }

  const isDriving = primary.controlMode === "agent_driving";
  const isAwaitingUser = primary.controlMode === "awaiting_user";
  const agentName = primary.boundAgentLabel?.trim() || t("collab.defaultAgent");
  const handoffReason = primary.handoffReason?.trim();
  const headlineText = isDriving
    ? t("collab.dock.driving", { agent: agentName })
    : isAwaitingUser
      ? handoffReason
        ? t("collab.dock.awaitingUserWithReason", { agent: agentName, reason: handoffReason })
        : t("collab.dock.awaitingUser", { agent: agentName })
      : t("collab.dock.takenOver");

  return (
    <section
      className={css.root}
      data-testid="sidebar-browser-control-dock"
      data-mode={primary.controlMode}
      aria-label={t("collab.dock.regionLabel")}
    >
      <div className={css.row}>
        <span
          className={
            isDriving || isAwaitingUser
              ? css.identityBadge
              : `${css.identityBadge} ${css.userIdentityBadge}`
          }
          aria-hidden="true"
        >
          {isDriving || isAwaitingUser ? (
            <AgentHarnessIcon
              agentLabel={agentName}
              size={17}
              className={css.harnessGlyph}
              fallbackClassName={css.fallbackGlyph}
            />
          ) : (
            <UiIcon icon={Cursor02Icon} size={14} strokeWidth={1.65} />
          )}
        </span>
        <span className={css.headline} title={handoffReason ?? headlineText}>
          {headlineText}
        </span>

        <div className={css.actions}>
          {isDriving ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                icon={<IconRightUpOutlineRegular size={14} />}
                className={`${css.actionButton} ${css.viewButton}`}
                onClick={() => {
                  onRevealTab(String(sessionId), primary);
                }}
              >
                {t("collab.dock.view")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={Cursor02Icon} size={14} strokeWidth={1.7} />}
                className={`${css.actionButton} ${css.takeoverButton}`}
                onClick={() => {
                  void collabStore.takeover(primary.tabKey);
                }}
              >
                {t("collab.takeover")}
              </Button>
            </>
          ) : isAwaitingUser ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                icon={<IconRightUpOutlineRegular size={14} />}
                className={`${css.actionButton} ${css.viewButton}`}
                onClick={() => {
                  onRevealTab(String(sessionId), primary);
                }}
              >
                {t("collab.dock.view")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                icon={<IconSwapOutlineRegular size={14} />}
                className={`${css.actionButton} ${css.handbackButton}`}
                onClick={() => {
                  void collabStore.handback(primary.tabKey);
                }}
              >
                {t("collab.handback")}
              </Button>
              <button
                type="button"
                className={css.dismissButton}
                aria-label={t("collab.dismiss")}
                title={t("collab.dismiss")}
                onClick={() => {
                  void collabStore.dismiss(primary.tabKey);
                }}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </>
          ) : (
            <>
              <Button
                variant="ghost"
                size="sm"
                icon={<IconSwapOutlineRegular size={14} />}
                className={`${css.actionButton} ${css.handbackButton}`}
                onClick={() => {
                  void collabStore.handback(primary.tabKey);
                }}
              >
                {t("collab.handback")}
              </Button>
              <button
                type="button"
                className={css.dismissButton}
                aria-label={t("collab.dismiss")}
                title={t("collab.dismiss")}
                onClick={() => {
                  void collabStore.dismiss(primary.tabKey);
                }}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
