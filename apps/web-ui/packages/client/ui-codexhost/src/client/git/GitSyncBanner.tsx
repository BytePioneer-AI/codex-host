/**
 * Compact status banner shown below the left sidebar tabs only when the active
 * repository needs attention: merge/rebase/cherry-pick/revert conflicts or
 * in-progress operations, branch divergence, or unpushed / unpublished commits.
 * Renders `null` (zero height) when everything is in sync.
 */
import { useEffect, useState, type ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import type { GitBusyAction } from "./git-store.ts";
import {
  AlertTriangleIcon,
  DiscardIcon,
  PullIcon,
  PushIcon,
  SparkleIcon,
} from "./git-workbench-icons.tsx";
import type { GitInProgressOperation, WebGitStatusResult } from "./git-workbench-types.ts";
import css from "./GitSyncBanner.module.css";

export type GitSyncBannerKind = "conflict" | "diverged" | "ahead" | "noUpstream" | null;

export function resolveSyncBannerKind(status: WebGitStatusResult | undefined): GitSyncBannerKind {
  if (!status || !status.isGitRepo) return null;
  if (status.conflicted.length > 0 || status.inProgressOperation !== undefined) return "conflict";
  if (status.ahead > 0 && status.behind > 0) return "diverged";
  if (status.ahead > 0) return "ahead";
  if (!status.upstream && !status.detached && Boolean(status.headSha) && Boolean(status.branch)) {
    return "noUpstream";
  }
  return null;
}

function abortActionLabel(op: GitInProgressOperation, t: TranslateNS<"codexhostGit">): string {
  switch (op) {
    case "merge":
      return t("sync.abortMerge");
    case "rebase":
      return t("sync.abortRebase");
    case "cherry-pick":
      return t("sync.abortCherryPick");
    case "revert":
      return t("sync.abortRevert");
  }
}

function inProgressSummaryLabel(
  op: GitInProgressOperation,
  t: TranslateNS<"codexhostGit">,
): string {
  switch (op) {
    case "merge":
      return t("sync.inProgressMerge");
    case "rebase":
      return t("sync.inProgressRebase");
    case "cherry-pick":
      return t("sync.inProgressCherryPick");
    case "revert":
      return t("sync.inProgressRevert");
  }
}

export interface GitSyncBannerProps {
  readonly status: WebGitStatusResult | undefined;
  readonly busyAction: GitBusyAction | undefined;
  readonly sessionKey?: string;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onAbortOperation?: () => void;
  readonly onHandOffConflict: () => void;
  readonly onHandOffDiverged: () => void;
}

export function GitSyncBanner({
  status,
  busyAction,
  sessionKey,
  t,
  onPull,
  onPush,
  onAbortOperation,
  onHandOffConflict,
  onHandOffDiverged,
}: GitSyncBannerProps): ReactNode {
  const kind = resolveSyncBannerKind(status);
  const [confirmingAbort, setConfirmingAbort] = useState(false);

  useEffect(() => {
    setConfirmingAbort(false);
  }, [sessionKey, status?.repoRoot, status?.inProgressOperation, kind]);

  if (!kind || !status) return null;

  const canWrite = status.canWrite;
  const isBusy = busyAction !== undefined;

  if (kind === "conflict") {
    const op = status.inProgressOperation;
    const summaryText =
      status.conflicted.length > 0
        ? t("sync.conflicts", { count: String(status.conflicted.length) })
        : op
          ? inProgressSummaryLabel(op, t)
          : t("sync.conflicts", { count: "0" });

    return (
      <div className={`${css.banner} ${css.conflict}`} role="status">
        <div className={css.summary}>
          <AlertTriangleIcon size={13} className={css.icon} />
          <span className={css.text}>{summaryText}</span>
        </div>
        <div className={css.actions}>
          <button
            type="button"
            className={`${css.actionBtn} ${css.actionBtnAccent}`}
            onClick={onHandOffConflict}
          >
            <SparkleIcon size={12} />
            <span>{t("sync.handOffConflict")}</span>
          </button>
          {op !== undefined && onAbortOperation && !confirmingAbort && (
            <button
              type="button"
              className={css.actionBtn}
              disabled={!canWrite || isBusy}
              onClick={() => setConfirmingAbort(true)}
            >
              <DiscardIcon size={12} />
              <span>{abortActionLabel(op, t)}</span>
            </button>
          )}
        </div>
        {confirmingAbort && op !== undefined && onAbortOperation && (
          <div className={css.confirmBar} role="alert">
            <span className={css.confirmText}>
              {t("sync.abortConfirm", { action: abortActionLabel(op, t) })}
            </span>
            <div className={css.confirmActions}>
              <button
                type="button"
                className={css.confirmDangerBtn}
                disabled={!canWrite || isBusy}
                onClick={() => {
                  setConfirmingAbort(false);
                  onAbortOperation();
                }}
              >
                {t("sync.confirmAbort")}
              </button>
              <button
                type="button"
                className={css.confirmCancelBtn}
                onClick={() => setConfirmingAbort(false)}
              >
                {t("group.cancel")}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  if (kind === "diverged") {
    return (
      <div className={`${css.banner} ${css.diverged}`} role="status">
        <div className={css.summary}>
          <AlertTriangleIcon size={13} className={css.icon} />
          <span className={css.text}>
            {t("sync.diverged", {
              ahead: String(status.ahead),
              behind: String(status.behind),
            })}
          </span>
        </div>
        <div className={css.actions}>
          <button
            type="button"
            className={css.actionBtn}
            disabled={!canWrite || isBusy}
            onClick={onPull}
          >
            <PullIcon size={12} />
            <span>{t("branch.pull")}</span>
          </button>
          <button
            type="button"
            className={`${css.actionBtn} ${css.actionBtnAccent}`}
            onClick={onHandOffDiverged}
          >
            <SparkleIcon size={12} />
            <span>{t("sync.handOffDiverged")}</span>
          </button>
        </div>
      </div>
    );
  }

  const label =
    kind === "ahead" ? t("sync.ahead", { count: String(status.ahead) }) : t("sync.noUpstream");

  return (
    <div className={`${css.banner} ${css.ahead}`} role="status">
      <div className={css.summary}>
        <PushIcon size={12} className={css.icon} />
        <span className={css.text}>{label}</span>
      </div>
      <div className={css.actions}>
        <button
          type="button"
          className={css.actionBtn}
          disabled={!canWrite || isBusy}
          onClick={onPush}
        >
          <PushIcon size={12} />
          <span>{t("branch.push")}</span>
        </button>
      </div>
    </div>
  );
}
