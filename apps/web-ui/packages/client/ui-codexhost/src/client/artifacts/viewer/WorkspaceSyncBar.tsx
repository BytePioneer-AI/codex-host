/** Workspace `.md` bind/status/diff/pull/push bar for document artifacts. */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowDataTransferHorizontalIcon,
  Download01Icon,
  GitCompareIcon,
  Link01Icon,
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
  hostId,
  onSynced,
  onNotify,
  t,
}: WorkspaceSyncBarProps): ReactNode {
  const [syncInfo, setSyncInfo] = useState<ArtifactWorkspaceSyncResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [bindModalOpen, setBindModalOpen] = useState(false);
  const [pathDraft, setPathDraft] = useState(
    () => workspaceSyncPath ?? suggestWorkspaceMdPath(title),
  );
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [diffResult, setDiffResult] = useState<ArtifactWorkspaceSyncResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const diffLabels = useMemo(() => buildArtifactDiffLabels(t), [t]);

  const refreshStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await syncArtifactWorkspace({ artifactId, action: "status", hostId });
      setSyncInfo(res);
      if (res.boundPath) setPathDraft(res.boundPath);
    } catch {
      // Keep previous state on transient error.
    } finally {
      setLoading(false);
    }
  }, [artifactId, hostId]);

  useEffect(() => {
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
      setBindModalOpen(false);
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
  const boundPath = syncInfo?.boundPath ?? workspaceSyncPath;
  const needsSync = state !== "unbound" && state !== "synced";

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
      <div className={css.bar} data-artifact-workspace-sync={state}>
        <div className={css.lead}>
          <UiIcon icon={ArrowDataTransferHorizontalIcon} size={13} />
          {boundPath ? (
            <>
              <span className={css.pathText} title={boundPath}>
                {boundPath}
              </span>
              <Tag tone={stateTone(state)}>{t(`sync.state.${state}`)}</Tag>
            </>
          ) : (
            <span>{t("sync.unboundHint")}</span>
          )}
        </div>

        <div className={css.actions}>
          {boundPath ? (
            <>
              <Button
                variant={needsSync ? "tinted" : "ghost"}
                size="sm"
                disabled={busy || loading}
                icon={<UiIcon icon={GitCompareIcon} size={13} />}
                onClick={() => void handleOpenDiff()}
              >
                {t("sync.compareAndSync")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy || loading}
                aria-label={t("action.refresh")}
                icon={<UiIcon icon={RefreshIcon} size={13} />}
                onClick={() => void refreshStatus()}
              />
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={t("sync.unbind")}
                icon={<UiIcon icon={Unlink01Icon} size={13} />}
                onClick={() => void handleUnbind()}
              />
            </>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              icon={<UiIcon icon={Link01Icon} size={13} />}
              onClick={() => {
                setModalError(null);
                setPathDraft(suggestWorkspaceMdPath(title));
                setBindModalOpen(true);
              }}
            >
              {t("sync.bindButton")}
            </Button>
          )}
        </div>
      </div>

      <Modal
        open={bindModalOpen}
        title={t("sync.bindModalTitle")}
        closeLabel={t("action.close")}
        onClose={() => {
          if (!busy) setBindModalOpen(false);
        }}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={() => setBindModalOpen(false)}>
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
            onChange={setPathDraft}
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
