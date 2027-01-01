/** Data loading, editing, optimistic-lock conflict handling, and version mutations for ArtifactViewer. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from "react";
import {
  isBinaryArtifactPath,
  type ArtifactDetail,
  type ArtifactDiffResult,
  type ArtifactKind,
  type ArtifactVersionSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  deleteArtifact,
  diffArtifactVersions,
  getArtifact,
  isArtifactsVersionConflict,
  listArtifactVersions,
  readArtifactFile,
  renameArtifact,
  restoreArtifactVersion,
  updateArtifactUserEdit,
} from "../artifacts-api.ts";
import { artifactsStore, type ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import type { ConflictState } from "./ArtifactDocumentEditor.tsx";
import { formatArtifactLoadError } from "./viewer-error.ts";

export function shouldLoadTextContent(kind: ArtifactKind, entryPath: string): boolean {
  if (isBinaryArtifactPath(entryPath)) return false;
  return kind === "document" || kind === "diagram" || kind === "data";
}

export function resolveVersionFetchTarget(
  selectedVersion: number | undefined,
  followingLatest: boolean,
): number | undefined {
  return followingLatest ? undefined : selectedVersion;
}

export function shouldFollowLatestAfterFetch(params: {
  readonly selectedVersion: number | undefined;
  readonly followingLatest: boolean;
  readonly pinnedExplicitly: boolean;
  readonly fetchedVersion: number;
  readonly headVersion: number;
}): boolean {
  if (params.selectedVersion === undefined || params.followingLatest) return true;
  if (params.pinnedExplicitly) return false;
  return params.fetchedVersion >= params.headVersion;
}

export interface UseArtifactViewerOptions {
  readonly artifactId: string;
  readonly initialVersion?: number | undefined;
  readonly initialMode?: ArtifactViewerMode | undefined;
  readonly initialCompareFromVersion?: number | undefined;
  readonly requestSeq: number;
  readonly hostId?: string | undefined;
  readonly onDeleted?: ((artifactId: string) => void) | undefined;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

export function useArtifactViewer({
  artifactId,
  initialVersion,
  initialMode,
  initialCompareFromVersion,
  requestSeq,
  hostId,
  onDeleted,
  onNotify,
  t,
}: UseArtifactViewerOptions) {
  const [detail, setDetail] = useState<ArtifactDetail | null>(null);
  const [content, setContent] = useState("");
  const [versions, setVersions] = useState<readonly ArtifactVersionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorDetail, setLoadErrorDetail] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersionState] = useState<number | undefined>(initialVersion);
  const [selectionNonce, setSelectionNonce] = useState(0);
  const [mode, setMode] = useState<ArtifactViewerMode>(initialMode ?? "read");
  const [compareFrom, setCompareFrom] = useState<number>(
    initialCompareFromVersion ?? Math.max(1, (initialVersion ?? 2) - 1),
  );
  const [compareTo, setCompareTo] = useState<number>(initialVersion ?? 1);
  const [diff, setDiff] = useState<ArtifactDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [loadGen, setLoadGen] = useState(0);
  const loadGenRef = useRef(0);
  const diffKeyRef = useRef<string | null>(null);
  const prevArtifactKeyRef = useRef(`${hostId ?? ""}:${artifactId}`);
  const activeScopeKeyRef = useRef(`${hostId ?? ""}:${artifactId}`);
  activeScopeKeyRef.current = `${hostId ?? ""}:${artifactId}`;
  const prevRequestSeqRef = useRef(requestSeq);
  const followingLatestRef = useRef(initialVersion === undefined);
  const explicitHistoricalRef = useRef(false);
  const contentRef = useRef(content);
  contentRef.current = content;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftBaseVersionRef = useRef<number | null>(null);
  const reloadingLatestRef = useRef(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const syncDraftBaseVersion = useCallback((version: number | null) => {
    draftBaseVersionRef.current = version;
  }, []);

  const setSelectedVersion = useCallback((next: SetStateAction<number | undefined>) => {
    setSelectedVersionState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      followingLatestRef.current = resolved === undefined;
      explicitHistoricalRef.current = resolved !== undefined;
      return resolved;
    });
    setSelectionNonce((n) => n + 1);
  }, []);

  const storeSnap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );
  const artifactRevision = storeSnap.artifactRevisions[artifactId] ?? 0;

  useEffect(() => {
    const nextKey = `${hostId ?? ""}:${artifactId}`;
    const artifactChanged = prevArtifactKeyRef.current !== nextKey;
    const requestSeqChanged = prevRequestSeqRef.current !== requestSeq;
    prevRequestSeqRef.current = requestSeq;

    if (artifactChanged) {
      prevArtifactKeyRef.current = nextKey;
      setDetail(null);
      setContent("");
      setDraft("");
      draftBaseVersionRef.current = null;
      reloadingLatestRef.current = false;
      setDiff(null);
      diffKeyRef.current = null;
      setVersions([]);
      setLoadError(null);
      setLoadErrorDetail(null);
    }

    const wasFollowingLatest = followingLatestRef.current;
    followingLatestRef.current = initialVersion === undefined;
    explicitHistoricalRef.current = false;
    setSelectedVersionState(initialVersion);
    if (
      !artifactChanged &&
      requestSeqChanged &&
      wasFollowingLatest &&
      initialVersion !== undefined
    ) {
      setSelectionNonce((n) => n + 1);
    }
    setMode(initialMode ?? "read");
    if (initialCompareFromVersion !== undefined && initialVersion !== undefined) {
      setCompareFrom(initialCompareFromVersion);
      setCompareTo(initialVersion);
    }
    setConflict(null);
  }, [artifactId, hostId, initialCompareFromVersion, initialMode, initialVersion, requestSeq]);

  useEffect(() => {
    const controller = new AbortController();
    const gen = loadGenRef.current + 1;
    loadGenRef.current = gen;
    setLoadGen(gen);
    setLoading(true);
    setLoadError(null);
    setLoadErrorDetail(null);
    const requestVersion = resolveVersionFetchTarget(selectedVersion, followingLatestRef.current);
    void (async () => {
      try {
        const fetched = await getArtifact(artifactId, {
          version: requestVersion,
          hostId,
          signal: controller.signal,
        });
        if (controller.signal.aborted || loadGenRef.current !== gen) return;
        const resolvedVersion = fetched.version.version;
        followingLatestRef.current = shouldFollowLatestAfterFetch({
          selectedVersion,
          followingLatest: followingLatestRef.current,
          pinnedExplicitly: explicitHistoricalRef.current,
          fetchedVersion: resolvedVersion,
          headVersion: fetched.artifact.headVersion,
        });
        let nextContent = "";
        const loadText = shouldLoadTextContent(fetched.artifact.kind, fetched.artifact.entryPath);
        if (loadText) {
          const fileResult = await readArtifactFile(artifactId, {
            version: resolvedVersion,
            path: fetched.artifact.entryPath,
            hostId,
            signal: controller.signal,
          });
          if (controller.signal.aborted || loadGenRef.current !== gen) return;
          nextContent = fileResult.content;
        }
        setDetail(fetched);
        setContent(nextContent);
        if (loadText && fetched.artifact.kind === "document") {
          const keepDirtyDraft =
            modeRef.current === "edit" && draftRef.current !== contentRef.current;
          if (!keepDirtyDraft) {
            setDraft(nextContent);
            draftBaseVersionRef.current = fetched.artifact.headVersion;
          } else if (draftBaseVersionRef.current === null) {
            draftBaseVersionRef.current = fetched.artifact.headVersion;
          }
        }
        artifactsStore.recordSummary(fetched.artifact, hostId);
        setCompareTo((prev) => (modeRef.current === "compare" ? prev : resolvedVersion));
        setCompareFrom((prev) =>
          modeRef.current === "compare" ? prev : Math.max(1, resolvedVersion - 1),
        );
      } catch (error: unknown) {
        if (controller.signal.aborted || loadGenRef.current !== gen) return;
        const formatted = formatArtifactLoadError(error, t);
        setLoadError(formatted.title);
        setLoadErrorDetail(formatted.detail ?? null);
      } finally {
        if (!controller.signal.aborted && loadGenRef.current === gen) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [artifactId, selectedVersion, selectionNonce, hostId, artifactRevision, t]);

  useEffect(() => {
    const controller = new AbortController();
    setVersionsLoading(true);
    void listArtifactVersions(artifactId, { hostId, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setVersions(res.versions);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setVersionsLoading(false);
      });
    return () => controller.abort();
  }, [artifactId, hostId, artifactRevision]);

  const detailKind = detail?.artifact.kind;
  const detailEntryPath = detail?.artifact.entryPath;
  const detailVersion = detail?.version.version;

  useEffect(() => {
    if (mode === "edit") return;
    const isMarkdownDiffable =
      detailKind === "document" &&
      detailEntryPath !== undefined &&
      !isBinaryArtifactPath(detailEntryPath);
    if (detailKind !== undefined && !isMarkdownDiffable) {
      setDiff(null);
      diffKeyRef.current = null;
      setDiffLoading(false);
      return;
    }

    const isReadMode = mode === "read";
    if (isReadMode && detailVersion === undefined) return;

    const targetTo = isReadMode ? detailVersion! : compareTo;
    const targetFrom = isReadMode ? targetTo - 1 : compareFrom;

    if (targetFrom === targetTo || targetFrom < 1 || targetTo < 1) {
      setDiff(null);
      diffKeyRef.current = null;
      setDiffLoading(false);
      return;
    }

    const requestKey = `${hostId ?? ""}:${artifactId}:${targetFrom}:${targetTo}`;
    if (diffKeyRef.current === requestKey) {
      setDiffLoading(false);
      return;
    }

    const controller = new AbortController();
    if (!isReadMode) setDiffLoading(true);
    void diffArtifactVersions(artifactId, targetFrom, targetTo, {
      hostId,
      signal: controller.signal,
    })
      .then((result) => {
        if (!controller.signal.aborted) {
          diffKeyRef.current = requestKey;
          setDiff(result);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && !isReadMode) {
          diffKeyRef.current = null;
          setDiff(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && !isReadMode) setDiffLoading(false);
      });
    return () => controller.abort();
  }, [
    artifactId,
    compareFrom,
    compareTo,
    detailEntryPath,
    detailKind,
    detailVersion,
    hostId,
    mode,
  ]);

  const handleReloadLatest = useCallback(async () => {
    if (reloadingLatestRef.current) return;
    const scopeKey = `${hostId ?? ""}:${artifactId}`;
    const currentConflict = conflict;
    setConflict(null);

    if (currentConflict !== null && currentConflict.latestContent !== null) {
      const latestText = currentConflict.latestContent;
      const latestVersion = currentConflict.latestVersion;
      contentRef.current = latestText;
      draftRef.current = latestText;
      draftBaseVersionRef.current = latestVersion;
      followingLatestRef.current = true;
      explicitHistoricalRef.current = false;
      setContent(latestText);
      setDraft(latestText);
      setSelectedVersionState(undefined);
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("conflict.reloadedLatestToast", { latest: latestVersion }), "success");
      return;
    }

    reloadingLatestRef.current = true;
    try {
      const latestDetail = await getArtifact(artifactId, { hostId });
      if (activeScopeKeyRef.current !== scopeKey) return;
      const latestVersion = latestDetail.artifact.headVersion;
      let latestText = "";
      if (shouldLoadTextContent(latestDetail.artifact.kind, latestDetail.artifact.entryPath)) {
        const latestFile = await readArtifactFile(artifactId, {
          version: latestVersion,
          path: latestDetail.artifact.entryPath,
          hostId,
        });
        if (activeScopeKeyRef.current !== scopeKey) return;
        latestText = latestFile.content;
      }
      contentRef.current = latestText;
      draftRef.current = latestText;
      draftBaseVersionRef.current = latestVersion;
      followingLatestRef.current = true;
      explicitHistoricalRef.current = false;
      setDetail(latestDetail);
      setContent(latestText);
      setDraft(latestText);
      setSelectedVersionState(undefined);
      artifactsStore.recordSummary(latestDetail.artifact, hostId);
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("conflict.reloadedLatestToast", { latest: latestVersion }), "success");
    } catch {
      if (activeScopeKeyRef.current !== scopeKey) return;
      if (currentConflict !== null) {
        setConflict({ ...currentConflict });
      }
      onNotify(t("error.loadFailed"));
    } finally {
      if (activeScopeKeyRef.current === scopeKey) {
        reloadingLatestRef.current = false;
      }
    }
  }, [artifactId, conflict, hostId, onNotify, t]);

  const handleSave = useCallback(
    async (overrideBaseVersion?: number) => {
      if (detail === null || saving) return;
      const scopeKey = `${hostId ?? ""}:${artifactId}`;
      const submittedDraft = draft;
      const baseVersion =
        overrideBaseVersion ?? draftBaseVersionRef.current ?? detail.artifact.headVersion;
      setSaving(true);
      try {
        const updated = await updateArtifactUserEdit({
          artifactId,
          baseVersion,
          content: submittedDraft,
          path: detail.artifact.entryPath,
          hostId,
        });
        artifactsStore.recordSummary(updated.artifact, hostId);
        artifactsStore.notifyMutation(artifactId, hostId);
        if (activeScopeKeyRef.current !== scopeKey) return;
        setDetail(updated);
        setContent(submittedDraft);
        draftBaseVersionRef.current = updated.version.version;
        followingLatestRef.current = true;
        explicitHistoricalRef.current = false;
        setSelectedVersionState(undefined);
        setConflict(null);
        // Preserve edit mode and newer edits if the user kept typing while save was in flight.
        if (draftRef.current === submittedDraft) {
          setMode("read");
        }
        onNotify(t("toast.saved", { version: updated.version.version }), "success");
      } catch (error: unknown) {
        if (activeScopeKeyRef.current !== scopeKey) return;
        if (isArtifactsVersionConflict(error)) {
          let latestVersion = error.conflictLatestVersion ?? baseVersion + 1;
          let latestContent: string | null = null;
          try {
            const latestDetail = await getArtifact(artifactId, { hostId });
            if (activeScopeKeyRef.current !== scopeKey) return;
            latestVersion = latestDetail.artifact.headVersion;
            const latestFile = await readArtifactFile(artifactId, {
              version: latestVersion,
              path: latestDetail.artifact.entryPath,
              hostId,
            });
            if (activeScopeKeyRef.current !== scopeKey) return;
            latestContent = latestFile.content;
          } catch {
            // Preserve draft even if fetching latest comparison fails.
          }
          setConflict({ latestVersion, latestContent });
        } else {
          onNotify(t("error.saveFailed"));
        }
      } finally {
        if (activeScopeKeyRef.current === scopeKey) {
          setSaving(false);
        }
      }
    },
    [artifactId, detail, draft, hostId, onNotify, saving, t],
  );

  const saveRawContent = useCallback(
    async (nextText: string): Promise<boolean> => {
      if (detail === null || saving) return false;
      const scopeKey = `${hostId ?? ""}:${artifactId}`;
      setSaving(true);
      try {
        const updated = await updateArtifactUserEdit({
          artifactId,
          baseVersion: detail.artifact.headVersion,
          content: nextText,
          path: detail.artifact.entryPath,
          hostId,
        });
        artifactsStore.recordSummary(updated.artifact, hostId);
        artifactsStore.notifyMutation(artifactId, hostId);
        if (activeScopeKeyRef.current !== scopeKey) return true;
        setDetail(updated);
        setContent(nextText);
        if (
          updated.artifact.kind === "document" &&
          !isBinaryArtifactPath(updated.artifact.entryPath)
        ) {
          setDraft(nextText);
          draftBaseVersionRef.current = updated.version.version;
        }
        followingLatestRef.current = true;
        explicitHistoricalRef.current = false;
        setSelectedVersionState(undefined);
        setConflict(null);
        onNotify(t("toast.saved", { version: updated.version.version }), "success");
        return true;
      } catch (error: unknown) {
        if (isArtifactsVersionConflict(error)) {
          artifactsStore.notifyMutation(artifactId, hostId);
        }
        if (activeScopeKeyRef.current === scopeKey) {
          onNotify(t("error.saveFailed"));
        }
        return false;
      } finally {
        if (activeScopeKeyRef.current === scopeKey) {
          setSaving(false);
        }
      }
    },
    [artifactId, detail, hostId, onNotify, saving, t],
  );

  const handleRename = useCallback(
    async (nextTitle: string) => {
      const scopeKey = `${hostId ?? ""}:${artifactId}`;
      try {
        const updated = await renameArtifact(artifactId, nextTitle, { hostId });
        artifactsStore.recordSummary(updated, hostId);
        artifactsStore.notifyMutation(artifactId, hostId);
        if (activeScopeKeyRef.current !== scopeKey) return;
        setDetail((prev) => (prev === null ? null : { ...prev, artifact: updated }));
        onNotify(t("toast.renamed"), "success");
      } catch {
        if (activeScopeKeyRef.current === scopeKey) {
          onNotify(t("error.renameFailed"));
        }
      }
    },
    [artifactId, hostId, onNotify, t],
  );

  const handleRestoreVersion = useCallback(
    async (targetVersion: number) => {
      if (detail === null || restoringVersion !== null) return false;
      const scopeKey = `${hostId ?? ""}:${artifactId}`;
      setRestoringVersion(targetVersion);
      try {
        const restored = await restoreArtifactVersion(
          artifactId,
          targetVersion,
          detail.artifact.headVersion,
          { hostId },
        );
        let restoredContent = "";
        const loadRestoredText = shouldLoadTextContent(
          restored.artifact.kind,
          restored.artifact.entryPath,
        );
        if (loadRestoredText) {
          const fileResult = await readArtifactFile(artifactId, {
            version: restored.version.version,
            path: restored.artifact.entryPath,
            hostId,
          });
          restoredContent = fileResult.content;
        }
        artifactsStore.recordSummary(restored.artifact, hostId);
        artifactsStore.notifyMutation(artifactId, hostId);
        if (activeScopeKeyRef.current !== scopeKey) return true;
        setDetail(restored);
        setContent(restoredContent);
        setDraft(loadRestoredText && restored.artifact.kind === "document" ? restoredContent : "");
        draftBaseVersionRef.current = restored.version.version;
        followingLatestRef.current = true;
        explicitHistoricalRef.current = false;
        setSelectedVersionState(undefined);
        setMode("read");
        onNotify(t("toast.restored", { version: restored.version.version }), "success");
        return true;
      } catch (error: unknown) {
        if (isArtifactsVersionConflict(error)) {
          artifactsStore.notifyMutation(artifactId, hostId);
        }
        if (activeScopeKeyRef.current === scopeKey) {
          onNotify(t("error.restoreFailed"));
        }
        return false;
      } finally {
        if (activeScopeKeyRef.current === scopeKey) {
          setRestoringVersion(null);
        }
      }
    },
    [artifactId, detail, hostId, onNotify, restoringVersion, t],
  );

  const handleDelete = useCallback(async () => {
    const scopeKey = `${hostId ?? ""}:${artifactId}`;
    try {
      const deleted = await deleteArtifact(artifactId, { hostId });
      artifactsStore.recordSummary(deleted, hostId);
      artifactsStore.notifyMutation(artifactId, hostId);
      if (activeScopeKeyRef.current !== scopeKey) return;
      onNotify(t("toast.deleted"), "success");
      onDeleted?.(artifactId);
    } catch {
      if (activeScopeKeyRef.current === scopeKey) {
        onNotify(t("error.saveFailed"));
      }
    }
  }, [artifactId, hostId, onDeleted, onNotify, t]);

  return {
    detail,
    reconnectRevision: storeSnap.reconnectRevision,
    content,
    versions,
    loading,
    loadGen,
    versionsLoading,
    loadError,
    loadErrorDetail,
    selectedVersion,
    setSelectedVersion,
    mode,
    setMode,
    compareFrom,
    setCompareFrom,
    compareTo,
    setCompareTo,
    diff,
    diffLoading,
    draft,
    setDraft,
    syncDraftBaseVersion,
    saving,
    restoringVersion,
    conflict,
    setConflict,
    handleReloadLatest,
    handleSave,
    saveRawContent,
    handleRename,
    handleRestoreVersion,
    handleDelete,
  };
}
