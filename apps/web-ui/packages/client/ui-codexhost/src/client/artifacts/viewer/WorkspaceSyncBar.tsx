/** Workspace `.md` bind/status/diff/pull/push controller and restrained bound strip for document artifacts. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDataTransferHorizontalIcon,
  Download01Icon,
  GitCompareIcon,
  RefreshIcon,
  Unlink01Icon,
  Upload01Icon,
} from "@hugeicons/core-free-icons";
import {
  ARTIFACT_ERROR_CODES,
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
  type DiffHunk,
  type TagTone,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { ArtifactsApiError } from "../artifacts-api.ts";
import { syncArtifactWorkspace } from "../artifacts-api-extra.ts";
import { artifactsStore } from "../artifacts-store.ts";
import { buildArtifactDiffLabels } from "../artifact-format.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import css from "./WorkspaceSyncBar.module.css";

export interface WorkspaceSyncBarProps {
  readonly artifactId: string;
  readonly title: string;
  readonly headVersion: number;
  readonly workspaceSyncPath: string | null;
  readonly bindModalOpen: boolean;
  readonly onBindModalOpenChange: (open: boolean) => void;
  readonly hostId?: string | undefined;
  readonly onSynced: () => void;
  readonly onNotify: (text: string, tone?: "success") => void;
  readonly t: ArtifactsTranslate;
}

function suggestWorkspaceMdPath(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  return `docs/${slug.length > 0 ? slug.slice(0, 60) : "artifact"}.md`;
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
  headVersion,
  workspaceSyncPath,
  bindModalOpen,
  onBindModalOpenChange,
  hostId,
  onSynced,
  onNotify,
  t,
}: WorkspaceSyncBarProps): ReactNode {
  const [syncInfo, setSyncInfo] = useState<ArtifactWorkspaceSyncResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [pathDraft, setPathDraft] = useState(
    () => workspaceSyncPath ?? suggestWorkspaceMdPath(title),
  );
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [diffResult, setDiffResult] = useState<ArtifactWorkspaceSyncResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const activeArtifactIdRef = useRef(artifactId);
  activeArtifactIdRef.current = artifactId;
  const prevWorkspaceSyncPathRef = useRef(workspaceSyncPath);

  const diffLabels = useMemo(() => buildArtifactDiffLabels(t), [t]);

  useEffect(() => {
    setSyncInfo(null);
    setDiffResult(null);
    setDiffModalOpen(false);
    setModalError(null);
  }, [artifactId]);

  useEffect(() => {
    if (!bindModalOpen) return;
    setModalError(null);
    setPathDraft(workspaceSyncPath ?? suggestWorkspaceMdPath(title));
  }, [bindModalOpen, title, workspaceSyncPath]);

  const refreshStatus = useCallback(async () => {
    const requestedArtifactId = artifactId;
    setLoading(true);
    try {
      const res = await syncArtifactWorkspace({
        artifactId: requestedArtifactId,
        action: "status",
        hostId,
      });
      if (activeArtifactIdRef.current !== requestedArtifactId) return;
      setSyncInfo(res);
      if (res.boundPath) setPathDraft(res.boundPath);
    } catch {
      // Keep previous state on transient error.
    } finally {
      if (activeArtifactIdRef.current === requestedArtifactId) setLoading(false);
    }
  }, [artifactId, hostId]);

  useEffect(() => {
    const prevPath = prevWorkspaceSyncPathRef.current;
    prevWorkspaceSyncPathRef.current = workspaceSyncPath;
    if (workspaceSyncPath === null) {
      if (prevPath !== null) setSyncInfo(null);
      return;
    }
    void refreshStatus();
  }, [refreshStatus, headVersion, workspaceSyncPath]);

  const handleBind = async (): Promise<void> => {
    const trimmed = pathDraft.trim();
    if (trimmed.length === 0 || busy) return;
    setBusy(true);
    setModalError(null);
    try {
      const res = await syncArtifactWorkspace({
        artifactId,
        action: "bind",
        path: trimmed,
        hostId,
      });
      setSyncInfo(res);
      onBindModalOpenChange(false);
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("sync.boundToast"), "success");
    } catch (error: unknown) {
      setModalError(
        error instanceof ArtifactsApiError &&
          error.code === ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_FORBIDDEN_PATH
          ? t("sync.forbiddenPath")
          : error instanceof Error
            ? error.message
            : t("sync.actionFailed"),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleUnbind = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await syncArtifactWorkspace({ artifactId, action: "unbind", hostId });
      setSyncInfo(res);
      artifactsStore.notifyMutation(artifactId, hostId);
      onNotify(t("sync.unboundToast"), "success");
    } catch {
      onNotify(t("sync.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenDiff = async (): Promise<void> => {
    setBusy(true);
    setModalError(null);
    try {
      const res = await syncArtifactWorkspace({ artifactId, action: "diff", hostId });
      setSyncInfo(res);
      setDiffResult(res);
      setDiffModalOpen(true);
    } catch {
      onNotify(t("sync.actionFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleTransfer = async (action: "pull" | "push"): Promise<void> => {
    const source = diffResult ?? syncInfo;
    if (source === null || busy) return;
    setBusy(true);
    setModalError(null);
    try {
      const res = await syncArtifactWorkspace({
        artifactId,
        action,
        baseVersion: source.headVersion,
        expectedDiskSha256: source.diskSha256,
        hostId,
      });
      setSyncInfo(res);
      setDiffResult(null);
      setDiffModalOpen(false);
      artifactsStore.notifyMutation(artifactId, hostId);
      onSynced();
      onNotify(action === "pull" ? t("sync.pulledToast") : t("sync.pushedToast"), "success");
    } catch (error: unknown) {
      if (
        error instanceof ArtifactsApiError &&
        error.code === ARTIFACT_ERROR_CODES.WORKSPACE_SYNC_CONFLICT
      ) {
        setModalError(t("sync.conflictError"));
        const latest = await syncArtifactWorkspace({ artifactId, action: "diff", hostId }).catch(
          () => null,
        );
        if (latest !== null) {
          setSyncInfo(latest);
          setDiffResult(latest);
        }
      } else {
        setModalError(error instanceof Error ? error.message : t("sync.actionFailed"));
      }
    } finally {
      setBusy(false);
    }
  };

  const state: ArtifactWorkspaceSyncState =
    syncInfo?.state ?? (workspaceSyncPath ? "synced" : "unbound");
  const boundPath = syncInfo !== null ? syncInfo.boundPath : workspaceSyncPath;
  const needsSync = state !== "unbound" && state !== "synced";
  const showStrip = boundPath !== null && boundPath.length > 0;

  const diffHunks = useMemo<DiffHunk[]>(() => {
    if (diffResult === null) return [];
    const oldText = diffResult.oldText ?? "";
    const newText = diffResult.newText ?? "";
    if (oldText === newText) return [];
    return [
      {
        path: diffResult.boundPath ?? "document.md",
        oldText,
        newText,
      },
    ];
  }, [diffResult]);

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
              <UiIcon icon={ArrowDataTransferHorizontalIcon} size={12} />
            </span>
            <span className={css.pathText} title={boundPath}>
              {boundPath}
            </span>
            <Tag tone={stateTone(state)}>{t(`sync.state.${state}`)}</Tag>
          </div>

          <div className={css.actions}>
            <Button
              variant={needsSync ? "tinted" : "ghost"}
              size="sm"
              className={css.actionBtn}
              disabled={busy || loading}
              icon={<UiIcon icon={GitCompareIcon} size={12} />}
              onClick={() => void handleOpenDiff()}
            >
              {t("sync.compareAndSync")}
            </Button>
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
              icon={<UiIcon icon={Unlink01Icon} size={12} />}
              onClick={() => void handleUnbind()}
            />
          </div>
        </div>
      )}

      <Modal
        open={bindModalOpen}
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
            placeholder="docs/design.md"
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
                icon={<UiIcon icon={Download01Icon} size={14} />}
                onClick={() => void handleTransfer("pull")}
              >
                {t("sync.pullFromDisk")}
              </Button>
            )}
            <Button
              variant="primary"
              disabled={busy}
              icon={<UiIcon icon={Upload01Icon} size={14} />}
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
