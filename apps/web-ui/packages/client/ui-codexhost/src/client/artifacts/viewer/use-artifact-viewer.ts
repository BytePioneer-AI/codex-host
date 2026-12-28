/** Data loading, editing, optimistic-lock conflict handling, and version mutations for ArtifactViewer. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  ArtifactDetail,
  ArtifactDiffResult,
  ArtifactVersionSummary,
} from "@codexhost/shared-contracts/artifacts";
import {
  ArtifactsApiError,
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
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(initialVersion);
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
  const contentRef = useRef(content);
  contentRef.current = content;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const storeSnap = useSyncExternalStore(
    artifactsStore.subscribe,
    artifactsStore.getSnapshot,
    artifactsStore.getSnapshot,
  );
  const artifactRevision = storeSnap.artifactRevisions[artifactId] ?? 0;

  useEffect(() => {
    const nextKey = `${hostId ?? ""}:${artifactId}`;
    if (prevArtifactKeyRef.current !== nextKey) {
      prevArtifactKeyRef.current = nextKey;
      setDetail(null);
      setContent("");
      setDraft("");
      setDiff(null);
      diffKeyRef.current = null;
      setVersions([]);
      setLoadError(null);
    }
    setSelectedVersion(initialVersion);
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
    void (async () => {
      try {
        const fetched = await getArtifact(artifactId, {
          version: selectedVersion,
          hostId,
          signal: controller.signal,
        });
        if (controller.signal.aborted || loadGenRef.current !== gen) return;
        const resolvedVersion = fetched.version.version;
        let nextContent = "";
        if (fetched.artifact.kind === "document" || fetched.artifact.kind === "diagram") {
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
        if (fetched.artifact.kind === "document" || fetched.artifact.kind === "diagram") {
          setDraft((prev) =>
            modeRef.current === "edit" && prev !== contentRef.current ? prev : nextContent,
          );
        }
        artifactsStore.recordSummary(fetched.artifact, hostId);
        setCompareTo((prev) => (modeRef.current === "compare" ? prev : resolvedVersion));
        setCompareFrom((prev) =>
          modeRef.current === "compare" ? prev : Math.max(1, resolvedVersion - 1),
        );
      } catch (error: unknown) {
        if (controller.signal.aborted || loadGenRef.current !== gen) return;
        setLoadError(
          error instanceof ArtifactsApiError && error.code === "ARTIFACT_NOT_FOUND"
            ? t("error.notFound")
            : t("error.loadFailed"),
        );
      } finally {
        if (!controller.signal.aborted && loadGenRef.current === gen) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [artifactId, selectedVersion, hostId, artifactRevision, t]);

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
  }, [artifactId, hostId, artifactRevision, detail?.artifact.headVersion]);

  useEffect(() => {
    if (mode === "edit") return;
    if (detail !== null && detail.artifact.kind !== "document") {
      setDiff(null);
      diffKeyRef.current = null;
      setDiffLoading(false);
      return;
    }

    const isReadMode = mode === "read";
    if (isReadMode && detail === null) return;

    const targetTo = isReadMode ? detail!.version.version : compareTo;
    const targetFrom = isReadMode ? targetTo - 1 : compareFrom;

    if (targetFrom === targetTo || targetFrom < 1 || targetTo < 1) {
      setDiff(null);
      diffKeyRef.current = null;
      setDiffLoading(false);
      return;
    }

    const requestKey = `${hostId ?? ""}:${artifactId}:${artifactRevision}:${targetFrom}:${targetTo}`;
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
  }, [artifactId, artifactRevision, compareFrom, compareTo, detail, hostId, mode]);

  const handleSave = useCallback(
    async (overrideBaseVersion?: number) => {
      if (detail === null || saving) return;
      const baseVersion = overrideBaseVersion ?? detail.artifact.headVersion;
      setSaving(true);
      try {
        const updated = await updateArtifactUserEdit({
          artifactId,
          baseVersion,
          content: draft,
          path: detail.artifact.entryPath,
          hostId,
        });
        setDetail(updated);
        setContent(draft);
        setSelectedVersion(undefined);
        setConflict(null);
        setMode("read");
        artifactsStore.recordSummary(updated.artifact, hostId);
        artifactsStore.notifyMutation(artifactId, hostId);
        onNotify(t("toast.saved", { version: updated.version.version }), "success");
      } catch (error: unknown) {
        if (isArtifactsVersionConflict(error)) {
          let latestVersion = error.conflictLatestVersion ?? baseVersion + 1;
          let latestContent: string | null = null;
          try {
            const latestDetail = await getArtifact(artifactId, { hostId });
            latestVersion = latestDetail.artifact.headVersion;
            const latestFile = await readArtifactFile(artifactId, {
              version: latestVersion,
              path: latestDetail.artifact.entryPath,
              hostId,
            });
            latestContent = latestFile.content;
          } catch {
            // Preserve draft even if fetching latest comparison fails.
          }
          setConflict({ latestVersion, latestContent });
        } else {
          onNotify(t("error.saveFailed"));
        }
      } finally {
        setSaving(false);
      }
    },
    [artifactId, detail, draft, hostId, onNotify, saving, t],
  );

  const handleRename = useCallback(
    async (nextTitle: string) => {
      try {
        const updated = await renameArtifact(artifactId, nextTitle, { hostId });
        setDetail((prev) => (prev === null ? null : { ...prev, artifact: updated }));
        artifactsStore.recordSummary(updated, hostId);
        artifactsStore.notifyMutation(artifactId, hostId);
        onNotify(t("toast.renamed"), "success");
      } catch {
        onNotify(t("error.renameFailed"));
      }
    },
    [artifactId, hostId, onNotify, t],
  );

  const handleRestoreVersion = useCallback(
    async (targetVersion: number) => {
      if (detail === null || restoringVersion !== null) return false;
      setRestoringVersion(targetVersion);
      try {
        const restored = await restoreArtifactVersion(
          artifactId,
          targetVersion,
          detail.artifact.headVersion,
          { hostId },
        );
        let restoredContent = "";
        if (restored.artifact.kind === "document" || restored.artifact.kind === "diagram") {
          const fileResult = await readArtifactFile(artifactId, {
            version: restored.version.version,
            path: restored.artifact.entryPath,
            hostId,
          });
          restoredContent = fileResult.content;
        }
        setDetail(restored);
        setContent(restoredContent);
        setDraft(restoredContent);
        setSelectedVersion(undefined);
        setMode("read");
        artifactsStore.recordSummary(restored.artifact, hostId);
        artifactsStore.notifyMutation(artifactId, hostId);
        onNotify(t("toast.restored", { version: restored.version.version }), "success");
        return true;
      } catch (error: unknown) {
        if (isArtifactsVersionConflict(error)) {
          artifactsStore.notifyMutation(artifactId, hostId);
        }
        onNotify(t("error.restoreFailed"));
        return false;
      } finally {
        setRestoringVersion(null);
      }
    },
    [artifactId, detail, hostId, onNotify, restoringVersion, t],
  );

  const handleDelete = useCallback(async () => {
    try {
      const deleted = await deleteArtifact(artifactId, { hostId });
      artifactsStore.recordSummary(deleted, hostId);
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("toast.deleted"), "success");
      onDeleted?.(artifactId);
    } catch {
      onNotify(t("error.saveFailed"));
    }
  }, [artifactId, hostId, onDeleted, onNotify, t]);

  return {
    detail,
    content,
    versions,
    loading,
    loadGen,
    versionsLoading,
    loadError,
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
    saving,
    restoringVersion,
    conflict,
    setConflict,
    handleSave,
    handleRename,
    handleRestoreVersion,
    handleDelete,
  };
}
