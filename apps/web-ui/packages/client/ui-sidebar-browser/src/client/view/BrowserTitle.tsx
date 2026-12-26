/** Live Browser tab title from the Browser store and collaborative control state. */
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import { IconGlobeOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsRuntime, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import { currentBrowserTarget } from "../browser/BrowserPersistence.ts";
import type { BrowserStore } from "../browser/store.ts";
import type { SidebarBrowserCollabStore } from "../collab/collab-store.ts";
import css from "./Browser.module.css";

export interface BrowserTitleInjected {
  readonly collabStore?: SidebarBrowserCollabStore;
}

/** Browser title props assembled by the Sidebar title seat. */
export type BrowserTitleProps = PropsRuntime<"sidebar.right.pane.tab.title"> &
  PropsStore<BrowserStore> &
  BrowserTitleInjected;

const NOOP_SUBSCRIBE = () => () => {};
const ACTIVITY_MATRIX_DOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

/** Browser icon, collaborative status indicator, and current host name. */
export function BrowserTitle({
  sessionId,
  useTabInfo,
  useStore,
  collabStore,
}: BrowserTitleProps): ReactNode {
  const { tab } = useTabInfo();
  const saved = useStore((state) => state.byTab[tab.id]);
  const entry = currentBrowserTarget(saved);
  const snapshot = useSyncExternalStore(
    useCallback(
      (listener) =>
        collabStore === undefined ? NOOP_SUBSCRIBE() : collabStore.subscribe(listener),
      [collabStore],
    ),
    useCallback(() => collabStore?.getSnapshot().version ?? 0, [collabStore]),
    useCallback(() => collabStore?.getSnapshot().version ?? 0, [collabStore]),
  );
  void snapshot;
  const fallbackKey =
    (tab.navigation.params as { readonly tabKey?: string } | undefined)?.tabKey ??
    saved?.remoteTabKey;
  const summary = collabStore?.getSummaryForTab(String(sessionId), tab.id, fallbackKey);
  const controlMode = summary?.controlMode ?? "idle";
  const label = entry?.title ?? (summary?.title || tab.title);

  if (controlMode === "idle") {
    return (
      <>
        <IconGlobeOutlineRegular className={css.titleIcon} />
        {label}
      </>
    );
  }

  return (
    <span className={css.titleCollab} data-sidebar-browser-tab-control={controlMode}>
      {controlMode === "agent_driving" ? (
        <span className={css.titleActivityMatrix} data-activity-matrix aria-hidden="true">
          {ACTIVITY_MATRIX_DOTS.map((index) => (
            <span key={index} className={css.titleActivityDot} />
          ))}
        </span>
      ) : (
        <span className={css.titleIconWrap}>
          <IconGlobeOutlineRegular className={css.titleIcon} />
          <span
            className={css.titleStatusDot}
            data-sidebar-browser-tab-dot={controlMode}
            aria-hidden="true"
          />
        </span>
      )}
      <span className={css.titleLabel}>{label}</span>
    </span>
  );
}
