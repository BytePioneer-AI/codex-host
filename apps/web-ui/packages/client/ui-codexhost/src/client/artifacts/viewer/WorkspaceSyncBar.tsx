/** Project file bind/status/diff/pull/push/auto-sync controller and restrained bound strip for all artifact kinds. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  DownloadIcon,
  GitDiffIcon,
  RefreshIcon,
  SparklesIcon,
  TransferHorizontalIcon,
  UnlinkIcon,
  UploadIcon,
} from "@solar-icons/react/linear";
import {
  ARTIFACT_ERROR_CODES,
  normalizeArtifactRelPath,
  type ArtifactKind,
  type ArtifactWorkspaceSyncResult,
  type ArtifactWorkspaceSyncState,
} from "@codexhost/shared-contracts/artifacts";
import {
  Button,
  DiffBlock,
  Input,
  Modal,
  Tag,
  UiIcon,
  writeClipboard,
  type DiffHunk,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { ArtifactsApiError } from "../artifacts-api.ts";
import { syncArtifactWorkspace } from "../artifacts-api-extra.ts";
import { artifactsStore, resolveDefaultAskTarget } from "../artifacts-store.ts";
import { buildArtifactDiffLabels } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { isSvgDiagramPath } from "./diagram-utils.ts";
import css from "./WorkspaceSyncBar.module.css";

export interface WorkspaceSyncBarProps {
  readonly artifactId: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly entryPath?: string | undefined;
  readonly headVersion: number;
  readonly workspaceSyncPath: string | null;
  readonly originThreadId?: string | null | undefined;
  readonly projectPath?: string | null | undefined;
  readonly bindModalOpen: boolean;
  readonly onBindModalOpenChange: (open: boolean) => void;
  readonly hasUnsavedChanges?: boolean | undefined;
  readonly hostId?: string | undefined;
  readonly onSynced: () => void;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

const FOCUS_REFRESH_COOLDOWN_MS = 800;
const MERGE_SNIPPET_MAX_CHARS = 2400;

/** Allowed project-relative file extensions per artifact kind (aligned with mapping-store workspace-sync). */
export const WORKSPACE_SYNC_EXTENSION_BY_KIND: Readonly<Record<ArtifactKind, RegExp>> = {
  document: /\.(?:md|markdown|pdf|docx|pptx)$/iu,
  diagram: /\.(?:mmd|mermaid|svg|excalidraw)$/iu,
  web: /\.(?:html|htm|jsx|tsx)$/iu,
  data: /\.(?:csv|tsv|xlsx|xls|json|yaml|yml|toml|xml)$/iu,
  image: /\.(?:png|jpg|jpeg|webp|gif)$/iu,
};

export function isValidWorkspaceSyncPathForKind(rawRelPath: string, kind: ArtifactKind): boolean {
  const normalized = normalizeArtifactRelPath(rawRelPath.trim());
  return normalized !== null && WORKSPACE_SYNC_EXTENSION_BY_KIND[kind].test(normalized);
}

function extractMatchingEntryExtension(
  entryPath: string | undefined,
  kind: ArtifactKind,
): string | null {
  if (!entryPath) return null;
  const clean = entryPath.trim().split(/[?#]/u, 1)[0] ?? "";
  if (!WORKSPACE_SYNC_EXTENSION_BY_KIND[kind].test(clean)) return null;
  const dotIdx = clean.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === clean.length - 1) return null;
  return clean.slice(dotIdx + 1).toLowerCase();
}

export function suggestWorkspacePath(
  title: string,
  kind: ArtifactKind = "document",
  entryPath?: string,
): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  const baseName = slug.length > 0 ? slug.slice(0, 60) : "artifact";
  const matchedExt = extractMatchingEntryExtension(entryPath, kind);
  switch (kind) {
    case "web":
      return `reports/${baseName}.${matchedExt ?? "html"}`;
    case "diagram": {
      const ext =
        matchedExt ?? (entryPath !== undefined && isSvgDiagramPath(entryPath) ? "svg" : "mmd");
      return `docs/${baseName}.${ext}`;
    }
    case "data":
      return `data/${baseName}.${matchedExt ?? "csv"}`;
    case "image":
      return `assets/${baseName}.${matchedExt ?? "png"}`;
    case "document":
    default:
      return `docs/${baseName}.${matchedExt ?? "md"}`;
  }
}

export function placeholderWorkspacePath(kind: ArtifactKind, entryPath?: string): string {
  const matchedExt = extractMatchingEntryExtension(entryPath, kind);
  switch (kind) {
    case "web":
      return `reports/index.${matchedExt ?? "html"}`;
    case "diagram": {
      const ext =
        matchedExt ?? (entryPath !== undefined && isSvgDiagramPath(entryPath) ? "svg" : "mmd");
      return `docs/diagram.${ext}`;
    }
    case "data":
      return `data/dataset.${matchedExt ?? "csv"}`;
    case "image":
      return `assets/image.${matchedExt ?? "png"}`;
    case "document":
    default:
      return `docs/design.${matchedExt ?? "md"}`;
  }
}

function truncateMergeText(text: string): string {
  if (text.length <= MERGE_SNIPPET_MAX_CHARS) return text;
  return `${text.slice(0, MERGE_SNIPPET_MAX_CHARS)}\n...(truncated, total ${text.length} chars)`;
}

function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split(/\r?\n/u).length;
}

export function buildWorkspaceMergePrompt(params: {
  readonly artifactId: string;
  readonly title: string;
  readonly headVersion: number;
  readonly boundPath: string;
  readonly diffResult?: ArtifactWorkspaceSyncResult | null | undefined;
}): string {
  const safeTitle = params.title.trim().replace(/[\r\n]+/gu, " ") || params.artifactId;
  const escapedLabel = safeTitle.replace(/\[/gu, "(").replace(/\]/gu, ")");
  const link = `[${escapedLabel}](codexhost://artifact/${params.artifactId}?v=${params.headVersion})`;
  const sections: string[] = [
    link,
    `本地文件同步冲突合并请求：产物「${safeTitle}」(v${params.headVersion}) 与项目本地文件 \`${params.boundPath}\` 出现双边修改分歧。`,
    "请仔细比对产物版本与本地磁盘文件的双方改动，在不丢失任一方有效内容的前提下完成智能合并，并同步更新产物与本地项目文件。",
  ];

  const diff = params.diffResult;
  if (
    diff !== undefined &&
    diff !== null &&
    (diff.oldText !== undefined || diff.newText !== undefined)
  ) {
    const diskText = diff.state === "disk_ahead" ? (diff.newText ?? "") : (diff.oldText ?? "");
    const artifactText = diff.state === "disk_ahead" ? (diff.oldText ?? "") : (diff.newText ?? "");
    sections.push(
      `差异摘要：产物 v${params.headVersion}（${countLines(artifactText)} 行，${artifactText.length} 字符）vs 本地文件 \`${params.boundPath}\`（${countLines(diskText)} 行，${diskText.length} 字符）。`,
      "",
      `### 产物当前版本 (v${params.headVersion})`,
      "```",
      truncateMergeText(artifactText),
      "```",
      "",
      `### 本地项目文件 (${params.boundPath})`,
      "```",
      truncateMergeText(diskText),
      "```",
    );
  }

  return sections.join("\n");
}

function stateTone(state: ArtifactWorkspaceSyncState): TagTone {
  switch (state) {
    case "synced":
      return "success";
    case "diverged":
    case "missing":
      return "warning";
    case "disk_ahead":
    case "artifact_ahead":
      return "info";
    case "unbound":
    default:
      return "neutral";
  }
}

export function WorkspaceSyncBar({
  artifactId,
  title,
  kind,
  entryPath,
  headVersion,
  workspaceSyncPath,
  originThreadId,
  projectPath,
  bindModalOpen,
  onBindModalOpenChange,
  hasUnsavedChanges = false,
  hostId,
  onSynced,
  onNotify,
  t,
}: WorkspaceSyncBarProps): ReactNode {
  const [syncInfo, setSyncInfo] = useState<ArtifactWorkspaceSyncResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [pathDraft, setPathDraft] = useState(
    () => workspaceSyncPath ?? suggestWorkspacePath(title, kind, entryPath),
  );
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [diffResult, setDiffResult] = useState<ArtifactWorkspaceSyncResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const activeArtifactIdRef = useRef(artifactId);
  activeArtifactIdRef.current = artifactId;
  const activeScopeKeyRef = useRef(`${hostId ?? ""}:${artifactId}`);
  activeScopeKeyRef.current = `${hostId ?? ""}:${artifactId}`;
  const prevWorkspaceSyncPathRef = useRef(workspaceSyncPath);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const hasUnsavedRef = useRef(hasUnsavedChanges);
  hasUnsavedRef.current = hasUnsavedChanges;
  const diffModalOpenRef = useRef(diffModalOpen);
  diffModalOpenRef.current = diffModalOpen;
  const autoSyncingRef = useRef(false);
  const lastFocusRefreshAtRef = useRef(0);

  const diffLabels = useMemo(() => buildArtifactDiffLabels(t), [t]);

  useEffect(() => {
    setSyncInfo(null);
    setDiffResult(null);
    setDiffModalOpen(false);
    setModalError(null);
    setBusy(false);
    setLoading(false);
  }, [artifactId, hostId]);

  useEffect(() => {
    if (!bindModalOpen) return;
    setModalError(null);
    setPathDraft(workspaceSyncPath ?? suggestWorkspacePath(title, kind, entryPath));
  }, [bindModalOpen, entryPath, kind, title, workspaceSyncPath]);

  const refreshStatus = useCallback(
    async (options?: {
      readonly silent?: boolean | undefined;
      readonly autoPullIfDiskAhead?: boolean | undefined;
    }) => {
      const requestedArtifactId = artifactId;
      const requestedHostId = hostId;
      const scopeKey = `${requestedHostId ?? ""}:${requestedArtifactId}`;
      const isCurrentArtifact = (): boolean =>
        activeArtifactIdRef.current === requestedArtifactId &&
        activeScopeKeyRef.current === scopeKey;
      const silent = options?.silent === true;
      if (!silent) setLoading(true);
      try {
        const res = await syncArtifactWorkspace({
          artifactId: requestedArtifactId,
          action: "status",
          hostId: requestedHostId,
        });
        if (!isCurrentArtifact()) return;
        setSyncInfo(res);
        if (res.boundPath) setPathDraft(res.boundPath);

        if (
          options?.autoPullIfDiskAhead === true &&
          res.state === "disk_ahead" &&
          !hasUnsavedRef.current &&
          !busyRef.current &&
          !diffModalOpenRef.current &&
          !autoSyncingRef.current
        ) {
          autoSyncingRef.current = true;
          try {
            const pulled = await syncArtifactWorkspace({
              artifactId: requestedArtifactId,
              action: "pull",
              baseVersion: res.headVersion,
              expectedDiskSha256: res.diskSha256,
              hostId: requestedHostId,
            });
            artifactsStore.notifyMutation(requestedArtifactId, requestedHostId);
            if (!isCurrentArtifact()) return;
            setSyncInfo(pulled);
            onSynced();
            onNotify(t("sync.autoSyncedToast"), "success");
          } catch {
            // Keep disk_ahead indicator if auto-pull raced with another edit.
          } finally {
            autoSyncingRef.current = false;
          }
        }
      } catch {
        // Keep previous state on transient error.
      } finally {
        if (!silent && isCurrentArtifact()) setLoading(false);
      }
    },
    [artifactId, hostId, onNotify, onSynced, t],
  );

  useEffect(() => {
    const prevPath = prevWorkspaceSyncPathRef.current;
    prevWorkspaceSyncPathRef.current = workspaceSyncPath;
    if (workspaceSyncPath === null) {
      if (prevPath !== null) setSyncInfo(null);
      return;
    }
    void refreshStatus();
  }, [refreshStatus, headVersion, workspaceSyncPath]);

  useEffect(() => {
    if (workspaceSyncPath === null || typeof window === "undefined") return;
    const triggerSeamlessRefresh = (): void => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastFocusRefreshAtRef.current < FOCUS_REFRESH_COOLDOWN_MS) return;
      lastFocusRefreshAtRef.current = now;
      void refreshStatus({ silent: true, autoPullIfDiskAhead: true });
    };
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "visible") triggerSeamlessRefresh();
    };
    window.addEventListener("focus", triggerSeamlessRefresh);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
    return () => {
      window.removeEventListener("focus", triggerSeamlessRefresh);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, [refreshStatus, workspaceSyncPath]);

  const handleBind = async (): Promise<void> => {
    const trimmed = pathDraft.trim();
    if (trimmed.length === 0 || busy) return;
    if (!isValidWorkspaceSyncPathForKind(trimmed, kind)) {
      setModalError(t("sync.forbiddenPath"));
      return;
    }
    const requestedArtifactId = artifactId;
    const requestedHostId = hostId;
    const scopeKey = `${requestedHostId ?? ""}:${requestedArtifactId}`;
    const isCurrentArtifact = (): boolean =>
      activeArtifactIdRef.current === requestedArtifactId && activeScopeKeyRef.current === scopeKey;
    setBusy(true);
    setModalError(null);
    try {
      const res = await syncArtifactWorkspace({
        artifactId: requestedArtifactId,
        action: "bind",
        path: trimmed,
        hostId: requestedHostId,
      });
      artifactsStore.notifyMutation(requestedArtifactId, requestedHostId);
      if (!isCurrentArtifact()) return;
      setSyncInfo(res);
      onBindModalOpenChange(false);
      onNotify(t("sync.boundToast"), "success");
    } catch (error: unknown) {
      if (!isCurrentArtifact()) return;
      setModalError(
        error instanceof ArtifactsApiError &&
          error.code === ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH
          ? t("sync.forbiddenPath")
          : error instanceof Error
            ? error.message
            : t("sync.actionFailed"),
      );
    } finally {
      if (isCurrentArtifact()) setBusy(false);
    }
  };

  const handleUnbind = async (): Promise<void> => {
    if (busy) return;
    const requestedArtifactId = artifactId;
    const requestedHostId = hostId;
    const scopeKey = `${requestedHostId ?? ""}:${requestedArtifactId}`;
    const isCurrentArtifact = (): boolean =>
      activeArtifactIdRef.current === requestedArtifactId && activeScopeKeyRef.current === scopeKey;
    setBusy(true);
    try {
      const res = await syncArtifactWorkspace({
        artifactId: requestedArtifactId,
        action: "unbind",
        hostId: requestedHostId,
      });
      artifactsStore.notifyMutation(requestedArtifactId, requestedHostId);
      if (!isCurrentArtifact()) return;
      setSyncInfo(res);
      onNotify(t("sync.unboundToast"), "success");
    } catch {
      if (!isCurrentArtifact()) return;
      onNotify(t("sync.actionFailed"));
    } finally {
      if (isCurrentArtifact()) setBusy(false);
    }
  };

  const handleOpenDiff = async (): Promise<void> => {
    if (busy) return;
    const requestedArtifactId = artifactId;
    const requestedHostId = hostId;
    const scopeKey = `${requestedHostId ?? ""}:${requestedArtifactId}`;
    const isCurrentArtifact = (): boolean =>
      activeArtifactIdRef.current === requestedArtifactId && activeScopeKeyRef.current === scopeKey;
    setBusy(true);
    setModalError(null);
    try {
      const res = await syncArtifactWorkspace({
        artifactId: requestedArtifactId,
        action: "diff",
        hostId: requestedHostId,
      });
      if (!isCurrentArtifact()) return;
      setSyncInfo(res);
      setDiffResult(res);
      setDiffModalOpen(true);
    } catch {
      if (!isCurrentArtifact()) return;
      onNotify(t("sync.actionFailed"));
    } finally {
      if (isCurrentArtifact()) setBusy(false);
    }
  };

  const handleTransfer = async (action: "pull" | "push"): Promise<void> => {
    if (busy) return;
    const requestedArtifactId = artifactId;
    const requestedHostId = hostId;
    const scopeKey = `${requestedHostId ?? ""}:${requestedArtifactId}`;
    const isCurrentArtifact = (): boolean =>
      activeArtifactIdRef.current === requestedArtifactId && activeScopeKeyRef.current === scopeKey;
    setBusy(true);
    setModalError(null);
    try {
      const source =
        diffResult ??
        syncInfo ??
        (await syncArtifactWorkspace({
          artifactId: requestedArtifactId,
          action: "status",
          hostId: requestedHostId,
        }));
      if (!isCurrentArtifact()) return;
      const res = await syncArtifactWorkspace({
        artifactId: requestedArtifactId,
        action,
        baseVersion: source.headVersion,
        expectedDiskSha256: source.diskSha256,
        hostId: requestedHostId,
      });
      artifactsStore.notifyMutation(requestedArtifactId, requestedHostId);
      if (!isCurrentArtifact()) return;
      setSyncInfo(res);
      setDiffResult(null);
      setDiffModalOpen(false);
      onSynced();
      onNotify(action === "pull" ? t("sync.pulledToast") : t("sync.pushedToast"), "success");
    } catch (error: unknown) {
      if (!isCurrentArtifact()) return;
      if (
        error instanceof ArtifactsApiError &&
        error.code === ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT
      ) {
        setModalError(t("sync.conflictError"));
        const latest = await syncArtifactWorkspace({
          artifactId: requestedArtifactId,
          action: "diff",
          hostId: requestedHostId,
        }).catch(() => null);
        if (!isCurrentArtifact()) return;
        if (latest !== null) {
          setSyncInfo(latest);
          setDiffResult(latest);
          setDiffModalOpen(true);
        }
      } else {
        const message = error instanceof Error ? error.message : t("sync.actionFailed");
        if (diffModalOpenRef.current) setModalError(message);
        else onNotify(message);
      }
    } finally {
      if (isCurrentArtifact()) setBusy(false);
    }
  };

  const handleAskAgentMerge = async (): Promise<void> => {
    if (busy) return;
    const targetPath = (syncInfo !== null ? syncInfo.boundPath : workspaceSyncPath) ?? "";
    if (targetPath.length === 0) return;

    const requestedArtifactId = artifactId;
    const requestedHostId = hostId;
    const scopeKey = `${requestedHostId ?? ""}:${requestedArtifactId}`;
    const isCurrentArtifact = (): boolean =>
      activeArtifactIdRef.current === requestedArtifactId && activeScopeKeyRef.current === scopeKey;

    setBusy(true);
    setModalError(null);
    try {
      let latestDiff = diffResult;
      if (
        latestDiff === null ||
        (latestDiff.oldText === undefined && latestDiff.newText === undefined)
      ) {
        latestDiff = await syncArtifactWorkspace({
          artifactId: requestedArtifactId,
          action: "diff",
          hostId: requestedHostId,
        }).catch(() => null);
        if (!isCurrentArtifact()) return;
        if (latestDiff !== null) {
          setSyncInfo(latestDiff);
          setDiffResult(latestDiff);
        }
      }

      const prompt = buildWorkspaceMergePrompt({
        artifactId: requestedArtifactId,
        title,
        headVersion: latestDiff?.headVersion ?? syncInfo?.headVersion ?? headVersion,
        boundPath: latestDiff?.boundPath ?? targetPath,
        diffResult: latestDiff,
      });
      const normalizedOriginThreadId = originThreadId?.trim() || null;
      const normalizedProjectPath = projectPath?.trim() || null;
      const defaultTarget = resolveDefaultAskTarget({
        hasOriginThread: normalizedOriginThreadId !== null,
        hasCurrentThread: artifactsStore.hasCurrentThread(),
        inLibrary: artifactsStore.isLibraryActive(),
      });

      const outcome = await artifactsStore.dispatchAskAgent({
        target: defaultTarget,
        prompt,
        originThreadId: normalizedOriginThreadId,
        hostId: requestedHostId,
        projectPath: normalizedProjectPath,
      });
      if (!isCurrentArtifact()) return;

      if (outcome === "sent_current" || outcome === "sent_origin" || outcome === "started_new") {
        setDiffModalOpen(false);
        onNotify(t("sync.askAgentMergeSent"), "success");
        return;
      }
      if (outcome === "inserted_draft" || artifactsStore.insertTextIntoActiveComposer(prompt)) {
        setDiffModalOpen(false);
        onNotify(t("viewer.askAgentSent"), "success");
        return;
      }
      try {
        await writeClipboard(prompt);
        if (!isCurrentArtifact()) return;
        setDiffModalOpen(false);
        onNotify(t("toast.copiedDraft"), "success");
      } catch {
        if (!isCurrentArtifact()) return;
        onNotify(t("sync.actionFailed"));
      }
    } finally {
      if (isCurrentArtifact()) setBusy(false);
    }
  };

  const state: ArtifactWorkspaceSyncState =
    syncInfo?.state ?? (workspaceSyncPath ? "synced" : "unbound");
  const boundPath = syncInfo !== null ? syncInfo.boundPath : workspaceSyncPath;
  const needsSync = state !== "unbound" && state !== "synced";
  const isDiverged = state === "diverged";
  const isDiffDiverged = (diffResult?.state ?? state) === "diverged";
  const showStrip = boundPath !== null && boundPath.length > 0;

  const diffHunks = useMemo<DiffHunk[]>(() => {
    if (diffResult === null) return [];
    const oldText = diffResult.oldText ?? "";
    const newText = diffResult.newText ?? "";
    if (oldText === newText) return [];
    return [
      {
        path: diffResult.boundPath ?? entryPath ?? "document.md",
        oldText,
        newText,
      },
    ];
  }, [diffResult, entryPath]);

  return (
    <>
      {showStrip && (
        <div
          className={css.bar}
          data-artifact-workspace-sync={state}
          data-needs-sync={needsSync ? "true" : undefined}
        >
          <div className={css.lead}>
            <span className={css.leadIcon} aria-hidden="true">
              <UiIcon icon={TransferHorizontalIcon} size={12} />
            </span>
            <span className={css.pathText} title={boundPath}>
              {boundPath}
            </span>
            <Tag tone={stateTone(state)}>{t(`sync.state.${state}`)}</Tag>
          </div>

          <div className={css.actions}>
            <Button
              variant={isDiverged ? "outline" : needsSync ? "tinted" : "ghost"}
              size="sm"
              className={isDiverged || needsSync ? undefined : css.actionBtn}
              disabled={busy || loading}
              icon={<UiIcon icon={GitDiffIcon} size={12} />}
              onClick={() => void handleOpenDiff()}
            >
              {t("sync.compareAndSync")}
            </Button>
            {isDiverged && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || loading}
                  icon={<UiIcon icon={DownloadIcon} size={12} />}
                  onClick={() => void handleTransfer("pull")}
                >
                  {t("sync.pullFromDisk")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy || loading}
                  icon={<UiIcon icon={UploadIcon} size={12} />}
                  onClick={() => void handleTransfer("push")}
                >
                  {t("sync.pushToDisk")}
                </Button>
                <Button
                  variant="tinted"
                  size="sm"
                  disabled={busy || loading}
                  icon={<UiIcon icon={SparklesIcon} size={12} />}
                  onClick={() => void handleAskAgentMerge()}
                >
                  {t("sync.askAgentMerge")}
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              size="sm"
              className={css.actionBtn}
              disabled={busy || loading}
              aria-label={t("action.refresh")}
              icon={<UiIcon icon={RefreshIcon} size={12} />}
              onClick={() => void refreshStatus()}
            />
            <Button
              variant="ghost"
              size="sm"
              className={css.actionBtn}
              disabled={busy}
              aria-label={t("sync.unbind")}
              icon={<UiIcon icon={UnlinkIcon} size={12} />}
              onClick={() => void handleUnbind()}
            />
          </div>
        </div>
      )}

      <Modal
        open={bindModalOpen}
        dismissible={!busy}
        title={t("sync.bindModalTitle")}
        closeLabel={t("action.close")}
        onClose={() => {
          if (!busy) onBindModalOpenChange(false);
        }}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={() => onBindModalOpenChange(false)}>
              {t("action.cancel")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || pathDraft.trim().length === 0}
              onClick={() => void handleBind()}
            >
              {t("sync.bindConfirm")}
            </Button>
          </>
        }
      >
        <div className={css.modalBody}>
          <p className={css.modalHint}>{t("sync.bindModalHint")}</p>
          <Input
            value={pathDraft}
            placeholder={placeholderWorkspacePath(kind, entryPath)}
            disabled={busy}
            onChange={(event) => setPathDraft(event.currentTarget.value)}
          />
          {modalError !== null && (
            <p className={css.modalError} role="alert">
              {modalError}
            </p>
          )}
        </div>
      </Modal>

      <Modal
        open={diffModalOpen}
        dismissible={!busy}
        title={t("sync.diffModalTitle")}
        closeLabel={t("action.close")}
        className={css.diffModal}
        onClose={() => {
          if (!busy) setDiffModalOpen(false);
        }}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={() => setDiffModalOpen(false)}>
              {t("action.close")}
            </Button>
            {diffResult?.diskExists !== false && (
              <Button
                variant="outline"
                disabled={busy}
                icon={<UiIcon icon={DownloadIcon} size={14} />}
                onClick={() => void handleTransfer("pull")}
              >
                {t("sync.pullFromDisk")}
              </Button>
            )}
            {isDiffDiverged && (
              <Button
                variant="tinted"
                disabled={busy}
                icon={<UiIcon icon={SparklesIcon} size={14} />}
                onClick={() => void handleAskAgentMerge()}
              >
                {t("sync.askAgentMerge")}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={busy}
              icon={<UiIcon icon={UploadIcon} size={14} />}
              onClick={() => void handleTransfer("push")}
            >
              {t("sync.pushToDisk")}
            </Button>
          </>
        }
      >
        <div className={css.modalBody}>
          {diffResult !== null && (
            <p className={css.modalHint}>
              {t("sync.diffSummary", {
                path: diffResult.boundPath ?? "",
                state: t(`sync.state.${diffResult.state}`),
              })}
            </p>
          )}
          {modalError !== null && (
            <p className={css.modalError} role="alert">
              {modalError}
            </p>
          )}
          <div className={css.diffScroll}>
            {diffHunks.length === 0 ? (
              <p className={css.modalHint}>{t("sync.noDiff")}</p>
            ) : (
              <DiffBlock diffs={diffHunks} labels={diffLabels} maxLines={300} />
            )}
          </div>
        </div>
      </Modal>
    </>
  );
}
