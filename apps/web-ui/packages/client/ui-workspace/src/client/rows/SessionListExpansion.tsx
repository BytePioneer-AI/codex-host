import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { useEffect } from "react";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import { SIDEBAR_PAGE_ROWS } from "./sidebar-window.ts";
import css from "./WorkspaceBrowser.module.css";

type Props = Pick<WorkspaceBrowserProps, "loadMoreSessions" | "t"> & {
  rowKey: string;
  hiddenCount: number;
  hasMore?: boolean;
  loading?: boolean;
  workspaceHistory?: NonNullable<SessionListState["workspaceHistory"]>[string];
  workspaceId?: Parameters<WorkspaceBrowserProps["loadMoreSessions"]>[0];
  fillWorkspace?: boolean;
  /** Phone drawer: no windowing, so server pages load without user action. */
  autoLoad?: boolean;
  expanded?: boolean;
  expand?: () => void;
  collapse?: () => void;
};

/** The existing inline reveal action also requests one older page when local rows run out. */
export function SessionListExpansion({
  rowKey,
  hiddenCount,
  hasMore,
  loading,
  workspaceHistory,
  workspaceId,
  fillWorkspace,
  autoLoad,
  expanded,
  expand,
  collapse,
  loadMoreSessions,
  t,
}: Props) {
  useEffect(() => {
    if (fillWorkspace) loadMoreSessions(workspaceId);
  }, [fillWorkspace, loadMoreSessions, workspaceId]);
  useEffect(() => {
    if (!autoLoad || hiddenCount > 0 || !hasMore || loading) return;
    loadMoreSessions(workspaceId);
  }, [autoLoad, hasMore, hiddenCount, loadMoreSessions, loading, workspaceId]);
  if (hiddenCount === 0 && !hasMore && !collapse) return null;
  const fetching = hiddenCount === 0 && hasMore && loading;
  const searchLabel =
    workspaceHistory === "retry"
      ? "sessions.retryWorkspaceHistory"
      : workspaceHistory === "continue"
        ? "sessions.continueWorkspaceHistory"
        : workspaceHistory === "search"
          ? "sessions.searchWorkspaceHistory"
          : "sessions.expandMore";
  return (
    <button
      type="button"
      data-row-key={rowKey}
      className={css.sessionOverflowButton}
      aria-expanded={expanded}
      disabled={fetching}
      onClick={() => {
        if (hiddenCount > 0) expand?.();
        else if (hasMore) {
          expand?.();
          loadMoreSessions(workspaceId);
        } else collapse?.();
      }}
    >
      {fetching
        ? t("sessions.loading")
        : hiddenCount > 0
          ? t("sessions.expand", { n: Math.min(SIDEBAR_PAGE_ROWS, hiddenCount) })
          : hasMore
            ? t(searchLabel)
            : t("sessions.collapse")}
    </button>
  );
}
