import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { useCallback, useEffect, useMemo, useRef } from "react";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import type { GroupNode } from "../tree.ts";
import {
  recentExpandCrossesWatermark,
  recentShouldPrefetchPage,
  recentSidebarWindow,
  SIDEBAR_PAGE_ROWS,
  type RecentSidebarGroupRoom,
} from "./sidebar-window.ts";

export const RECENT_AUTO_PREFETCH_PAGE_LIMIT = 3;

export type CatalogPaginationSnapshot = Pick<
  SessionListState,
  "ids" | "workspaceOnlyIds" | "summaryOnlyIds" | "headRefreshRevision" | "hasMore"
>;

type RecentPaginationProps = {
  list: SessionListState;
  catalogList: CatalogPaginationSnapshot;
  recentGroup: GroupNode | undefined;
  recentGroupRooms: readonly RecentSidebarGroupRoom[];
  recentSessionLimit: number;
  current: string | undefined;
  revealSessionId: string | undefined;
  hiddenMetadataSessionIds: ReadonlySet<string>;
  archivedOnly: boolean;
  recentCatalogWatermark: number | undefined;
  loadMoreSessions: WorkspaceBrowserProps["loadMoreSessions"];
};

type RecentPaginationState = {
  readonly canContinue: boolean;
  readonly continueRecent: () => void;
};

export function catalogPaginationKey(list: CatalogPaginationSnapshot): string {
  return [
    list.headRefreshRevision ?? "",
    list.hasMore === true ? "more" : "done",
    list.ids.join("\u0000"),
    list.workspaceOnlyIds?.join("\u0000") ?? "",
    list.summaryOnlyIds?.join("\u0000") ?? "",
  ].join("|");
}

export function recentCanContinue(
  pagesRequested: number,
  listErrorPage: SessionListState["listErrorPage"],
): boolean {
  return pagesRequested >= RECENT_AUTO_PREFETCH_PAGE_LIMIT || listErrorPage === "more";
}

export function useRecentPagination({
  list,
  catalogList,
  recentGroup,
  recentGroupRooms,
  recentSessionLimit,
  current,
  revealSessionId,
  hiddenMetadataSessionIds,
  archivedOnly,
  recentCatalogWatermark,
  loadMoreSessions,
}: RecentPaginationProps): RecentPaginationState {
  const recentWindow = useMemo(
    () =>
      recentGroup?.expanded === true
        ? recentSidebarWindow(
            recentGroup.sessions,
            archivedOnly ? [] : recentGroupRooms,
            recentSessionLimit,
            current,
            revealSessionId,
            hiddenMetadataSessionIds,
          )
        : null,
    [
      archivedOnly,
      current,
      hiddenMetadataSessionIds,
      recentGroup,
      recentGroupRooms,
      recentSessionLimit,
      revealSessionId,
    ],
  );
  const recentHasMore =
    recentGroup?.expanded === true && recentGroup.remote !== true && list.hasMore === true;
  const recentCrossesWatermark =
    recentGroup !== undefined &&
    recentGroup.expanded &&
    recentExpandCrossesWatermark(
      recentGroup.sessions,
      archivedOnly ? [] : recentGroupRooms,
      recentSessionLimit + SIDEBAR_PAGE_ROWS,
      recentCatalogWatermark,
      hiddenMetadataSessionIds,
    );
  const shouldPrefetchRecent = recentShouldPrefetchPage(
    recentWindow?.hiddenCount ?? 0,
    recentHasMore,
    recentGroup !== undefined,
    recentCrossesWatermark,
  );
  const recentPrefetchKey = shouldPrefetchRecent ? catalogPaginationKey(catalogList) : null;
  const recentPrefetchRef = useRef<string | null>(null);
  const recentAutoPageCountRef = useRef(0);
  const recentAutoDisabledRef = useRef(false);
  const recentExpanded = recentGroup?.expanded === true;

  useEffect(() => {
    if (!recentExpanded) {
      recentPrefetchRef.current = null;
      recentAutoPageCountRef.current = 0;
      recentAutoDisabledRef.current = false;
      return;
    }
    if (
      recentPrefetchKey === null ||
      recentPrefetchRef.current === recentPrefetchKey ||
      list.loading ||
      (list.listError !== null && list.listError !== undefined) ||
      recentAutoDisabledRef.current ||
      recentAutoPageCountRef.current >= RECENT_AUTO_PREFETCH_PAGE_LIMIT
    ) {
      return;
    }
    recentPrefetchRef.current = recentPrefetchKey;
    recentAutoPageCountRef.current += 1;
    loadMoreSessions();
  }, [list.listError, list.loading, loadMoreSessions, recentExpanded, recentPrefetchKey]);

  const continueRecent = useCallback(() => {
    recentAutoDisabledRef.current = true;
  }, []);
  const canContinue =
    recentExpanded &&
    recentWindow?.hiddenCount === 0 &&
    recentHasMore &&
    recentCrossesWatermark &&
    (recentAutoDisabledRef.current ||
      recentCanContinue(recentAutoPageCountRef.current, list.listErrorPage));

  return { canContinue, continueRecent };
}
