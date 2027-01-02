/** Data loading and mutation handlers for the global Artifacts library gallery. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  ARTIFACT_DEFAULT_LIST_LIMIT,
  type ArtifactShareRecord,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  deleteArtifact,
  listArtifacts,
  purgeDeletedArtifact,
  renameArtifact,
  restoreDeletedArtifact,
} from "../artifacts-api.ts";
import { listArtifactShares, revokeArtifactShare } from "../artifacts-api-extra.ts";
import { artifactsStore } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import {
  appendLibraryCachePage,
  applyDeleteToLibraryCache,
  applyPurgeToLibraryCache,
  applyRenameToLibraryCache,
  applyRestoreToLibraryCache,
  createEmptyLibraryCacheState,
  libraryCacheKey,
  normalizeLibraryQuery,
  resolveLibraryView,
  upsertLibraryCachePage,
  type LibraryCacheState,
  type LibraryKindTab,
  type LibraryTab,
} from "./library-cache.ts";

export type { LibraryKindTab, LibraryTab };

const SEARCH_DEBOUNCE_MS = 150;
const SKELETON_DELAY_MS = 120;

let persistedLibraryCacheState: LibraryCacheState = createEmptyLibraryCacheState();
let persistedActiveShares: readonly ArtifactShareRecord[] = [];

export function clearPersistedArtifactsLibraryCache(): void {
  persistedLibraryCacheState = createEmptyLibraryCacheState();
  persistedActiveShares = [];
}

artifactsStore.onReset(clearPersistedArtifactsLibraryCache);

/** Read only the missing summaries, without paging the sidebar or opening the conversations. */
export function useLibraryOriginSummaries(
  ids: readonly SessionId[],
  loadSummary: ((id: SessionId) => Promise<void>) | undefined,
) {
  const requested = useRef(new Set<SessionId>());
  const pending = useRef(Promise.resolve());
  useEffect(() => {
    if (!loadSummary || !ids.some((id) => !requested.current.has(id))) return;
    let cancelled = false;
    // Each successful lookup republishes the session list. Keep one read in flight across updates.
    pending.current = pending.current.then(async () => {
      for (const id of ids) {
        if (cancelled) break;
        if (requested.current.has(id)) continue;
        requested.current.add(id);
        try {
          await loadSummary(id);
        } catch {
          // Unavailable origins remain unlinked. A new library visit can try again.
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [ids, loadSummary]);
}

export interface UseArtifactsLibraryOptions {
  readonly tab: LibraryTab;
  readonly query: string;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function useArtifactsLibrary({ tab, query, onNotify, t }: UseArtifactsLibraryOptions) {
  const [cacheState, setCacheStateRaw] = useState<LibraryCacheState>(
    () => persistedLibraryCacheState,
  );
  const [failedRequestKey, setFailedRequestKey] = useState<string | null>(null);
  const [skeletonRequestKey, setSkeletonRequestKey] = useState<string | null>(null);
  const [activeShares, setActiveSharesRaw] = useState<readonly ArtifactShareRecord[]>(
    () => persistedActiveShares,
  );
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const loadMoreControllerRef = useRef<AbortController | null>(null);

  const setCacheState = useCallback(
    (updater: LibraryCacheState | ((prev: LibraryCacheState) => LibraryCacheState)) => {
      setCacheStateRaw((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        persistedLibraryCacheState = next;
        return next;
      });
    },
    [],
  );

  const setActiveShares = useCallback(
    (
      updater:
        | readonly ArtifactShareRecord[]
        | ((prev: readonly ArtifactShareRecord[]) => readonly ArtifactShareRecord[]),
    ) => {
      setActiveSharesRaw((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        persistedActiveShares = next;
        return next;
      });
    },
    [],
  );

  useEffect(
    () =>
      artifactsStore.onReset(() => {
        setCacheStateRaw(persistedLibraryCacheState);
        setActiveSharesRaw(persistedActiveShares);
      }),
    [],
  );

  const storeSnap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  const normalizedQuery = normalizeLibraryQuery(query);
  const requestKey = `${libraryCacheKey(tab, normalizedQuery)}\0${storeSnap.revision}`;

  const resolved = useMemo(
    () =>
      resolveLibraryView(cacheState, {
        tab,
        query: normalizedQuery,
        currentRevision: storeSnap.revision,
      }),
    [cacheState, normalizedQuery, storeSnap.revision, tab],
  );

  const loading = resolved.status === "miss" && failedRequestKey !== requestKey;
  const refreshing = resolved.status === "hit" && resolved.needsFetch;
  const showSkeleton = loading && skeletonRequestKey === requestKey;

  useEffect(() => {
    const controller = new AbortController();
    void listArtifactShares({ includeDeletedArtifacts: true }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setActiveShares(res.shares);
      })
      .catch(() => {
        // Keep previously loaded shares on transient failure.
      });
    return () => controller.abort();
  }, [storeSnap.revision]);

  useEffect(() => {
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLoadingMore(false);
  }, [tab, normalizedQuery, storeSnap.revision]);

  useEffect(() => {
    if (!resolved.needsFetch) return;

    const controller = new AbortController();
    let skeletonTimer: number | null = null;
    if (resolved.status === "miss") {
      skeletonTimer = window.setTimeout(() => {
        if (!controller.signal.aborted) setSkeletonRequestKey(requestKey);
      }, SKELETON_DELAY_MS);
    }

    const fetchPage = () => {
      void listArtifacts(
        {
          kind: tab === "all" || tab === "trash" ? undefined : tab,
          deletedOnly: tab === "trash",
          query: normalizedQuery,
          limit: ARTIFACT_DEFAULT_LIST_LIMIT,
        },
        controller.signal,
      )
        .then((result) => {
          if (controller.signal.aborted) return;
          setFailedRequestKey((prev) => (prev === requestKey ? null : prev));
          setCacheState((prev) =>
            upsertLibraryCachePage(prev, tab, normalizedQuery, {
              items: result.items,
              nextCursor: result.nextCursor,
              revision: storeSnap.revision,
            }),
          );
          artifactsStore.recordSummaries(result.items);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          if (resolved.status === "miss") {
            setFailedRequestKey(requestKey);
          }
        })
        .finally(() => {
          if (skeletonTimer !== null) {
            window.clearTimeout(skeletonTimer);
            skeletonTimer = null;
          }
          if (!controller.signal.aborted) {
            setSkeletonRequestKey((prev) => (prev === requestKey ? null : prev));
          }
        });
    };

    let debounceTimer: number | null = null;
    if (normalizedQuery.length > 0) {
      debounceTimer = window.setTimeout(fetchPage, SEARCH_DEBOUNCE_MS);
    } else {
      fetchPage();
    }

    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (skeletonTimer !== null) window.clearTimeout(skeletonTimer);
      controller.abort();
    };
  }, [tab, normalizedQuery, storeSnap.revision, requestKey, resolved.needsFetch, resolved.status]);

  const handleLoadMore = useCallback(async () => {
    const cursor = resolved.nextCursor;
    if (cursor === null || loadingMore) return;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    const loadRevision = storeSnap.revision;
    setLoadingMore(true);
    try {
      const result = await listArtifacts(
        {
          kind: tab === "all" || tab === "trash" ? undefined : tab,
          deletedOnly: tab === "trash",
          query: normalizedQuery,
          cursor,
          limit: ARTIFACT_DEFAULT_LIST_LIMIT,
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setCacheState((prev) =>
        appendLibraryCachePage(
          prev,
          tab,
          normalizedQuery,
          result.items,
          result.nextCursor,
          loadRevision,
        ),
      );
      artifactsStore.recordSummaries(result.items);
    } catch {
      // Keep current page on transient load-more failure.
    } finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = null;
        setLoadingMore(false);
      }
    }
  }, [loadingMore, normalizedQuery, resolved.nextCursor, storeSnap.revision, tab]);

  const handleRenameCard = useCallback(
    async (item: ArtifactSummary, nextTitle: string) => {
      setBusyId(item.id);
      try {
        const updated = await renameArtifact(item.id, nextTitle);
        artifactsStore.recordSummary(updated);
        artifactsStore.notifyMutation(item.id);
        setCacheState((prev) => applyRenameToLibraryCache(prev, updated));
        onNotify(t("toast.renamed"), "success");
      } catch {
        onNotify(t("error.renameFailed"));
      } finally {
        setBusyId(null);
      }
    },
    [onNotify, t],
  );

  const handleDeleteCard = useCallback(
    async (item: ArtifactSummary) => {
      setBusyId(item.id);
      try {
        const deleted = await deleteArtifact(item.id);
        artifactsStore.recordSummary(deleted);
        artifactsStore.notifyMutation(item.id);
        setCacheState((prev) => applyDeleteToLibraryCache(prev, item.id));
        if (storeSnap.librarySelectedId === item.id) artifactsStore.selectLibraryArtifact(null);
        onNotify(t("toast.deleted"), "success");
      } catch {
        onNotify(t("error.saveFailed"));
      } finally {
        setBusyId(null);
      }
    },
    [onNotify, storeSnap.librarySelectedId, t],
  );

  const handleBatchDelete = useCallback(
    async (targets: readonly ArtifactSummary[]): Promise<readonly string[]> => {
      if (targets.length === 0) return [];
      setBatchDeleting(true);
      const deletedIds: string[] = [];
      const deletedSummaries: ArtifactSummary[] = [];
      try {
        for (const item of targets) {
          try {
            const deleted = await deleteArtifact(item.id);
            deletedSummaries.push(deleted);
            deletedIds.push(item.id);
          } catch {
            // Continue deleting remaining selected items; surface partial/full error below.
          }
        }
        if (deletedSummaries.length > 0) {
          artifactsStore.recordSummaries(deletedSummaries);
          setCacheState((prev) => {
            let next = prev;
            for (const id of deletedIds) next = applyDeleteToLibraryCache(next, id);
            return next;
          });
          if (
            storeSnap.librarySelectedId !== null &&
            deletedIds.includes(storeSnap.librarySelectedId)
          ) {
            artifactsStore.selectLibraryArtifact(null);
          }
          artifactsStore.notifyMutation();
          onNotify(t("library.batchDeleteDone", { count: deletedIds.length }), "success");
        } else {
          onNotify(t("error.saveFailed"));
        }
        return deletedIds;
      } finally {
        setBatchDeleting(false);
      }
    },
    [onNotify, storeSnap.librarySelectedId, t],
  );

  const handleRestore = useCallback(
    async (item: ArtifactSummary) => {
      setBusyId(item.id);
      try {
        const restored = await restoreDeletedArtifact(item.id);
        artifactsStore.recordSummary(restored);
        artifactsStore.notifyMutation(item.id);
        setCacheState((prev) => applyRestoreToLibraryCache(prev, item.id));
        onNotify(t("toast.restoredDeleted"), "success");
      } catch {
        onNotify(t("error.restoreFailed"));
      } finally {
        setBusyId(null);
      }
    },
    [onNotify, t],
  );

  const handlePurge = useCallback(
    async (target: ArtifactSummary): Promise<boolean> => {
      setBusyId(target.id);
      try {
        await purgeDeletedArtifact(target.id);
        artifactsStore.markPurged(target.id);
        setCacheState((prev) => applyPurgeToLibraryCache(prev, target.id));
        onNotify(t("toast.purged"), "success");
        return true;
      } catch {
        onNotify(t("error.saveFailed"));
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [onNotify, t],
  );

  const handleRevokeShare = useCallback(
    async (share: ArtifactShareRecord) => {
      try {
        await revokeArtifactShare({
          artifactId: share.artifactId,
          provider: share.provider,
          remoteRef: share.remoteRef,
        });
        setActiveShares((prev) =>
          prev.filter((s) => !(s.provider === share.provider && s.remoteRef === share.remoteRef)),
        );
        artifactsStore.notifyMutation(share.artifactId);
        onNotify(t("share.revokedToast"), "success");
      } catch {
        onNotify(t("share.revokeFailed"));
      }
    },
    [onNotify, t],
  );

  return useMemo(
    () => ({
      items: resolved.items,
      activeShares,
      nextCursor: resolved.nextCursor,
      loading,
      showSkeleton,
      refreshing,
      loadingMore,
      busyId,
      batchDeleting,
      selectedId: storeSnap.librarySelectedId,
      handleLoadMore,
      handleRenameCard,
      handleDeleteCard,
      handleBatchDelete,
      handleRestore,
      handlePurge,
      handleRevokeShare,
    }),
    [
      activeShares,
      batchDeleting,
      busyId,
      handleBatchDelete,
      handleDeleteCard,
      handleLoadMore,
      handlePurge,
      handleRenameCard,
      handleRestore,
      handleRevokeShare,
      loading,
      loadingMore,
      refreshing,
      resolved.items,
      resolved.nextCursor,
      showSkeleton,
      storeSnap.librarySelectedId,
    ],
  );
}
