/** Data loading and mutation handlers for the global Artifacts library gallery. */
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  ARTIFACT_DEFAULT_LIST_LIMIT,
  type ArtifactKind,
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

export type LibraryKindTab = "all" | ArtifactKind;
export type LibraryTab = LibraryKindTab | "trash";

export interface UseArtifactsLibraryOptions {
  readonly tab: LibraryTab;
  readonly query: string;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function useArtifactsLibrary({ tab, query, onNotify, t }: UseArtifactsLibraryOptions) {
  const [items, setItems] = useState<readonly ArtifactSummary[]>([]);
  const [activeShares, setActiveShares] = useState<readonly ArtifactShareRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const storeSnap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );

  useEffect(() => {
    const controller = new AbortController();
    void listArtifactShares({ includeDeletedArtifacts: true }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setActiveShares(res.shares);
      })
      .catch(() => {
        if (!controller.signal.aborted) setActiveShares([]);
      });
    return () => controller.abort();
  }, [tab, storeSnap.revision]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(
      () => {
        void listArtifacts(
          {
            kind: tab === "all" || tab === "trash" ? undefined : tab,
            deletedOnly: tab === "trash",
            query,
            limit: ARTIFACT_DEFAULT_LIST_LIMIT,
          },
          controller.signal,
        )
          .then((result) => {
            if (controller.signal.aborted) return;
            setItems(result.items);
            setNextCursor(result.nextCursor);
            for (const item of result.items) artifactsStore.recordSummary(item);
          })
          .catch(() => {
            if (!controller.signal.aborted) {
              setItems([]);
              setNextCursor(null);
            }
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      query.length > 0 ? 150 : 0,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [tab, query, storeSnap.revision]);

  const handleLoadMore = useCallback(async () => {
    if (nextCursor === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const result = await listArtifacts({
        kind: tab === "all" || tab === "trash" ? undefined : tab,
        deletedOnly: tab === "trash",
        query,
        cursor: nextCursor,
        limit: ARTIFACT_DEFAULT_LIST_LIMIT,
      });
      setItems((prev) => [...prev, ...result.items]);
      setNextCursor(result.nextCursor);
    } catch {
      // Keep current page on transient load-more failure.
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, nextCursor, query, tab]);

  const handleRenameCard = useCallback(
    async (item: ArtifactSummary, nextTitle: string) => {
      setBusyId(item.id);
      try {
        const updated = await renameArtifact(item.id, nextTitle);
        artifactsStore.recordSummary(updated);
        artifactsStore.notifyMutation(item.id);
        setItems((prev) => prev.map((c) => (c.id === item.id ? updated : c)));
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
        setItems((prev) => prev.filter((c) => c.id !== item.id));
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

  const handleRestore = useCallback(
    async (item: ArtifactSummary) => {
      setBusyId(item.id);
      try {
        const restored = await restoreDeletedArtifact(item.id);
        artifactsStore.recordSummary(restored);
        artifactsStore.notifyMutation(item.id);
        setItems((prev) => prev.filter((c) => c.id !== item.id));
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
        setItems((prev) => prev.filter((c) => c.id !== target.id));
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

  return {
    items,
    activeShares,
    nextCursor,
    loading,
    loadingMore,
    busyId,
    selectedId: storeSnap.librarySelectedId,
    handleLoadMore,
    handleRenameCard,
    handleDeleteCard,
    handleRestore,
    handlePurge,
    handleRevokeShare,
  };
}
