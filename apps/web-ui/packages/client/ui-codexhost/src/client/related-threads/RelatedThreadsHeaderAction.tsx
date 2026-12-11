import { useCallback, useEffect, useSyncExternalStore, type ReactNode } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { IconAgentPresetOutlineRegular, Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { HostObservable, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { summaryIslandPreferenceStore, type SummaryIslandLayout } from "../summary-island/model.ts";
import type { SessionSummaryIslandController } from "../summary-island/SessionSummaryIsland.tsx";
import { RELATED_THREADS_LOCALE_NS } from "./related-threads-locales.ts";
import type { RelatedThreadsStore } from "./related-threads-store.ts";
import css from "./RelatedThreadsHeaderAction.module.css";

export interface RelatedThreadsHeaderActionInjected {
  readonly store: RelatedThreadsStore;
  readonly openRelatedList: (parentSessionId: SessionId) => void;
  readonly summaryController?: SessionSummaryIslandController;
  readonly rightSidebarExpanded?: HostObservable<boolean>;
}

export type RelatedThreadsHeaderActionProps =
  PropsRuntime<"conversation.session.header.utilities"> &
    RelatedThreadsHeaderActionInjected &
    PropsLocale<typeof RELATED_THREADS_LOCALE_NS>;

const HIDDEN_LAYOUT: SummaryIslandLayout = Object.freeze({
  visible: false,
  mode: "overlay",
  width: 0,
  right: 14,
  shiftReserve: 0,
  compact: false,
});
const noopUnsubscribe = (): void => {};

/**
 * Minimal borderless fallback trigger in the top-right header utility cluster.
 * Stays hidden on wide desktop screens while the Floating Summary Island is open (keeping the
 * header clean like Codex Desktop), and appears whenever the island is unavailable/collapsed
 * (390px mobile, narrow overlay mode, collapsed island, or right sidebar expanded) so the
 * Subagents list remains one tap away.
 */
export function RelatedThreadsHeaderAction({
  sessionId,
  store,
  openRelatedList,
  summaryController,
  rightSidebarExpanded,
  t,
}: RelatedThreadsHeaderActionProps): ReactNode {
  const isLocalParent =
    Boolean(sessionId) && !sessionId.startsWith("draft-") && !sessionId.startsWith("web-remote:");

  const subagents = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(sessionId, "subagent", listener),
      [store, sessionId],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "subagent"), [store, sessionId]),
  );

  const sidechats = useSyncExternalStore(
    useCallback(
      (listener) => store.subscribeCatalog(sessionId, "sidechat", listener),
      [store, sessionId],
    ),
    useCallback(() => store.getCatalogSnapshot(sessionId, "sidechat"), [store, sessionId]),
    useCallback(() => store.getCatalogSnapshot(sessionId, "sidechat"), [store, sessionId]),
  );

  const paneLayout = useSyncExternalStore(
    useCallback(
      (listener) =>
        summaryController ? summaryController.paneLayout.subscribe(listener) : noopUnsubscribe,
      [summaryController],
    ),
    useCallback(
      () =>
        summaryController
          ? (summaryController.paneLayout.getSnapshot()[sessionId] ?? HIDDEN_LAYOUT)
          : HIDDEN_LAYOUT,
      [summaryController, sessionId],
    ),
    useCallback(() => HIDDEN_LAYOUT, []),
  );

  const isRightExpanded = useSyncExternalStore(
    useCallback(
      (listener) =>
        rightSidebarExpanded ? rightSidebarExpanded.subscribe(listener) : noopUnsubscribe,
      [rightSidebarExpanded],
    ),
    useCallback(
      () => (rightSidebarExpanded ? rightSidebarExpanded.getSnapshot() : false),
      [rightSidebarExpanded],
    ),
    useCallback(() => false, []),
  );

  const pinnedOpen = useSyncExternalStore(
    summaryIslandPreferenceStore.subscribe,
    summaryIslandPreferenceStore.getSnapshot,
    summaryIslandPreferenceStore.getSnapshot,
  );

  useEffect(() => {
    if (!isLocalParent) return;
    store.ensureLoaded(sessionId, "subagent");
    store.ensureLoaded(sessionId, "sidechat");
  }, [isLocalParent, sessionId, store]);

  if (!isLocalParent) return null;

  const totalCount = subagents.items.length + sidechats.items.length;
  const hasRunning =
    subagents.items.some((item) => item.status === "running") ||
    sidechats.items.some((item) => item.status === "running");

  if (
    totalCount === 0 &&
    subagents.nextCursor === null &&
    sidechats.nextCursor === null &&
    subagents.status !== "error" &&
    sidechats.status !== "error"
  ) {
    return null;
  }

  // Hide when the top-right Floating Summary Island is already pinned visibly on desktop.
  const islandVisibleOnDesktop =
    !isRightExpanded && paneLayout.visible && paneLayout.mode !== "overlay" && pinnedOpen;
  if (islandVisibleOnDesktop) return null;

  const label = t("header.button.title");

  return (
    <Tooltip label={label} side="bottom" align="end" portal>
      <button
        type="button"
        className={css.iconTrigger}
        data-related-threads-trigger=""
        aria-label={label}
        onClick={() => openRelatedList(sessionId)}
      >
        <IconAgentPresetOutlineRegular size={16} />
        {hasRunning ? <span className={css.runningDot} aria-hidden="true" /> : null}
      </button>
    </Tooltip>
  );
}
