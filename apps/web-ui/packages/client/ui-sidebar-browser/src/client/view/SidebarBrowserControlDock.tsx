/** Compact chat-composer takeover bar docked above the conversation input box. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { SidebarBrowserCollabTabSummary } from "@codexhost/shared-contracts/sidebar-browser";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, IconCloseOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SidebarBrowserCollabStore } from "../collab/collab-store.ts";
import type {} from "../locales.ts";
import css from "./SidebarBrowserControlDock.module.css";

export interface SidebarBrowserControlDockInjected {
  readonly collabStore: SidebarBrowserCollabStore;
  readonly onRevealTab: (sessionId: string, tab: SidebarBrowserCollabTabSummary) => void;
}

export type SidebarBrowserControlDockProps = PropsRuntime<"conversation.input.dock"> &
  PropsLocale<"sidebarBrowser"> &
  SidebarBrowserControlDockInjected;

/**
 * Second takeover entry above the conversation composer: shows when an Agent is actively driving
 * (or the user just took over) a collaborative sidebar browser tab for the active session.
 */
export function SidebarBrowserControlDock({
  sessionId,
  collabStore,
  onRevealTab,
  t,
}: SidebarBrowserControlDockProps): ReactNode {
  const snapshot = useSyncExternalStore(
    useCallback((listener) => collabStore.subscribe(listener), [collabStore]),
    useCallback(() => collabStore.getSnapshot(), [collabStore]),
    useCallback(() => collabStore.getSnapshot(), [collabStore]),
  );

  if (!sessionId) return null;
  void snapshot.version;
  const activeTabs = collabStore.getActiveTabsForSession(String(sessionId));
  const primary = activeTabs[0];
  if (primary === undefined) return null;

  const isDriving = primary.controlMode === "agent_driving";
  const agentName = primary.boundAgentLabel?.trim() || t("collab.defaultAgent");
  const actionDetail = primary.actionText?.trim();

  return (
    <section
      className={css.root}
      data-testid="sidebar-browser-control-dock"
      data-mode={primary.controlMode}
      aria-label={t("collab.dock.regionLabel")}
    >
      <div className={css.row}>
        <span className={isDriving ? css.drivingDot : css.userDot} aria-hidden="true" />
        <div className={css.copy}>
          {isDriving ? (
            <>
              <span className={css.headline}>{t("collab.dock.driving", { agent: agentName })}</span>
              {actionDetail ? (
                <span className={css.detail} title={actionDetail}>
                  {actionDetail}
                </span>
              ) : null}
            </>
          ) : (
            <span className={css.headline}>{t("collab.dock.takenOver")}</span>
          )}
        </div>

        <div className={css.actions}>
          {isDriving ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                className={css.actionButton}
                onClick={() => {
                  onRevealTab(String(sessionId), primary);
                }}
              >
                {t("collab.dock.view")}
              </Button>
              <Button
                variant="tinted"
                size="sm"
                className={css.actionButton}
                onClick={() => {
                  void collabStore.takeover(primary.tabKey);
                }}
              >
                {t("collab.takeover")}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                className={css.actionButton}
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
                  collabStore.dismissDockTab(primary.tabKey);
                }}
              >
                <IconCloseOutlineRegular size={12} />
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
