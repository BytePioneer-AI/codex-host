import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import { delegatedChildrenByParent, type ArchivedFilter, type GroupNode } from "../tree.ts";
import {
  recentExpandCrossesWatermark,
  recentPaginatedCatalogWatermark,
  recentShouldPrefetchPage,
  recentSidebarWindow,
  SIDEBAR_PAGE_ROWS,
  GROUP_INITIAL_ROWS,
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

type RecentWatermarkProps = {
  list: SessionListState;
  archivedSessionSet: ReadonlySet<string>;
  archivedFilter: ArchivedFilter;
  pinnedSessionIds: readonly string[];
  sectionedSessionIds?: readonly string[];
};

export function useRecentCatalogWatermark({
  list,
  archivedSessionSet,
  archivedFilter,
  pinnedSessionIds,
  sectionedSessionIds,
}: RecentWatermarkProps): number | undefined {
  return useMemo(() => {
    if (!list.hasMore) return undefined;
    const excludedIds = new Set<string>([
      ...pinnedSessionIds,
      ...(sectionedSessionIds ?? []),
      ...(list.workspaceOnlyIds ?? []),
      ...(list.summaryOnlyIds ?? []),
    ]);
    const parentIds = new Set<string>(delegatedChildrenByParent(list).keys());
    const catalogSessions = list.ids.flatMap((id) => {
      const summary = list.byId[id];
      if (summary === undefined) return [];
      return [
        {
          id: summary.id,
          updatedAt: summary.updatedAt,
          blank: summary.blank,
          origin: summary.origin,
          remote: summary.projectionValues?.remoteHost,
          harnessId: summary.projectionValues?.harnessIdentity?.id,
        },
      ];
    });
    return recentPaginatedCatalogWatermark(catalogSessions, {
      excludedIds,
      archivedIds: archivedSessionSet,
      archivedFilter,
      parentIds,
    });
  }, [archivedFilter, archivedSessionSet, list, pinnedSessionIds, sectionedSessionIds]);
}

type RecentTreePaginationProps = Omit<
  RecentPaginationProps,
  "recentGroup" | "recentSessionLimit"
> & {
  groups: readonly GroupNode[];
  sessionLimits: Readonly<Record<string, number>>;
};

export function useRecentTreePaginationForSessionTree(
  list: SessionListState,
  catalogList: CatalogPaginationSnapshot,
  groups: readonly GroupNode[],
  sessionLimits: Readonly<Record<string, number>>,
  recentGroupRooms: readonly RecentSidebarGroupRoom[],
  current: string | undefined,
  revealSessionId: string | undefined,
  hiddenMetadataSessionIds: ReadonlySet<string>,
  archivedOnly: boolean,
  recentCatalogWatermark: number | undefined,
  loadMoreSessions: WorkspaceBrowserProps["loadMoreSessions"],
) {
  return useRecentTreePagination({
    list,
    catalogList,
    groups,
    sessionLimits,
    recentGroupRooms,
    current,
    revealSessionId,
    hiddenMetadataSessionIds,
    archivedOnly,
    recentCatalogWatermark,
    loadMoreSessions,
  });
}

export function useRecentTreePagination({
  groups,
  sessionLimits,
  ...props
}: RecentTreePaginationProps): RecentPaginationState & {
  readonly recentGroup: GroupNode | undefined;
} {
  const recentGroup = groups.find((group) => group.workspaceId === undefined);
  return {
    ...useRecentPagination({
      ...props,
      recentGroup,
      recentSessionLimit: recentGroup
        ? (sessionLimits[recentGroup.key] ?? GROUP_INITIAL_ROWS)
        : GROUP_INITIAL_ROWS,
    }),
    recentGroup,
  };
}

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
  stalled = false,
): boolean {
  return stalled || pagesRequested >= RECENT_AUTO_PREFETCH_PAGE_LIMIT || listErrorPage === "more";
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
  const [recentAutoPageCount, setRecentAutoPageCount] = useState(0);
  const [recentAutoDisabled, setRecentAutoDisabled] = useState(false);
  const recentExpanded = recentGroup?.expanded === true;

  useEffect(() => {
    if (!recentExpanded) {
      recentPrefetchRef.current = null;
      setRecentAutoPageCount((count) => (count === 0 ? count : 0));
      setRecentAutoDisabled((disabled) => (disabled ? false : disabled));
      return;
    }
    if (
      recentPrefetchKey === null ||
      recentPrefetchRef.current === recentPrefetchKey ||
      list.loading ||
      (list.listError !== null && list.listError !== undefined) ||
      recentAutoDisabled ||
      recentAutoPageCount >= RECENT_AUTO_PREFETCH_PAGE_LIMIT
    ) {
      return;
    }
    recentPrefetchRef.current = recentPrefetchKey;
    setRecentAutoPageCount((count) => count + 1);
    loadMoreSessions();
  }, [
    list.listError,
    list.loading,
    loadMoreSessions,
    recentAutoDisabled,
    recentAutoPageCount,
    recentExpanded,
    recentPrefetchKey,
  ]);

  const continueRecent = useCallback(() => {
    setRecentAutoDisabled(true);
  }, []);
  const recentPrefetchStalled =
    recentPrefetchKey !== null &&
    recentPrefetchRef.current === recentPrefetchKey &&
    recentAutoPageCount > 0 &&
    !list.loading &&
    (list.listError === null || list.listError === undefined);
  const canContinue =
    recentExpanded &&
    recentWindow?.hiddenCount === 0 &&
    recentHasMore &&
    recentCrossesWatermark &&
    (recentAutoDisabled ||
      recentCanContinue(recentAutoPageCount, list.listErrorPage, recentPrefetchStalled));

  return { canContinue, continueRecent };
}
