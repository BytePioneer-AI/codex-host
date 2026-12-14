/**
 * Compact status banner shown below the left sidebar tabs only when the active
 * repository needs attention: merge conflicts, branch divergence, or unpushed /
 * unpublished commits. Renders `null` (zero height) when everything is in sync.
 */
import type { ReactNode } from "react";
import type { TranslateNS } from "@deepseek-ai/dsh-client-locale/client";
import type { GitBusyAction } from "./git-store.ts";
import { AlertTriangleIcon, PullIcon, PushIcon, SparkleIcon } from "./git-workbench-icons.tsx";
import type { WebGitStatusResult } from "./git-workbench-types.ts";
import css from "./GitSyncBanner.module.css";

export type GitSyncBannerKind = "conflict" | "diverged" | "ahead" | "noUpstream" | null;

export function resolveSyncBannerKind(status: WebGitStatusResult | undefined): GitSyncBannerKind {
  if (!status || !status.isGitRepo) return null;
  if (status.conflicted.length > 0) return "conflict";
  if (status.ahead > 0 && status.behind > 0) return "diverged";
  if (status.ahead > 0) return "ahead";
  if (!status.upstream && !status.detached && Boolean(status.headSha) && Boolean(status.branch)) {
    return "noUpstream";
  }
  return null;
}

export interface GitSyncBannerProps {
  readonly status: WebGitStatusResult | undefined;
  readonly busyAction: GitBusyAction | undefined;
  readonly t: TranslateNS<"codexhostGit">;
  readonly onPull: () => void;
  readonly onPush: () => void;
  readonly onHandOffConflict: () => void;
  readonly onHandOffDiverged: () => void;
}

export function GitSyncBanner({
  status,
  busyAction,
  t,
  onPull,
  onPush,
  onHandOffConflict,
  onHandOffDiverged,
}: GitSyncBannerProps): ReactNode {
  const kind = resolveSyncBannerKind(status);
  if (!kind || !status) return null;

  const canWrite = status.canWrite;
  const isBusy = busyAction !== undefined;

  if (kind === "conflict") {
    return (
      <div className={`${css.banner} ${css.conflict}`} role="status">
        <div className={css.summary}>
          <AlertTriangleIcon size={13} className={css.icon} />
          <span className={css.text}>
            {t("sync.conflicts", { count: String(status.conflicted.length) })}
          </span>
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
        </div>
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
