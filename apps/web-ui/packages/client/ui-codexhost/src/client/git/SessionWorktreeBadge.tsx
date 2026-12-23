/** Header and sidebar worktree/branch badges for sessions running inside a linked Git worktree. */
import { useSyncExternalStore, type ReactNode } from "react";
import type { SessionListState, UseSessions } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable, PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SessionWorktreeInfo } from "@codexhost/shared-contracts";
import type {} from "./draft-worktree-api.ts";
import { GitBranchIcon } from "./git-workbench-icons.tsx";
import css from "./SessionWorktreeBadge.module.css";

/** Resolve a concise branch/commit label for a linked Git worktree session. */
export function formatWorktreeBranchLabel(
  info: SessionWorktreeInfo,
  formatDetached: (sha: string) => string,
): string {
  if (info.branch) return info.branch;
  if (info.headSha) return formatDetached(info.headSha);
  return "HEAD";
}

export interface SessionHeaderWorktreeBadgeInjected {
  readonly openGitChanges: (sessionId: SessionId) => void;
}

type SessionHeaderWorktreeBadgeProps = PropsLocale<"codexhostGit"> &
  SessionHeaderWorktreeBadgeInjected & {
    readonly sessionId: SessionId;
    readonly useSessions: UseSessions;
  };

export function SessionHeaderWorktreeBadge({
  sessionId,
  useSessions,
  openGitChanges,
  t,
}: SessionHeaderWorktreeBadgeProps): ReactNode {
  const worktreeInfo = useSessions(
    (s) => s.byId[sessionId]?.projectionValues?.worktreeInfo ?? null,
  );
  if (!worktreeInfo) return null;

  const label = formatWorktreeBranchLabel(worktreeInfo, (sha) =>
    t("worktree.headerDetached", { sha }),
  );
  const tooltip = t("worktree.headerTooltip", {
    branch: label,
    path: worktreeInfo.path,
  });

  return (
    <Tooltip portal side="bottom" label={tooltip}>
      <button
        type="button"
        className={css.headerBadge}
        data-worktree-header-badge=""
        aria-label={tooltip}
        onClick={(event) => {
          event.stopPropagation();
          openGitChanges(sessionId);
        }}
      >
        <GitBranchIcon size={11} className={css.headerBadgeIcon} />
        <span className={css.headerBadgeText}>{label}</span>
      </button>
    </Tooltip>
  );
}

export function SessionSidebarWorktreeBadge({
  sessionId,
  list,
  t,
}: PropsLocale<"codexhostGit"> & {
  readonly sessionId: SessionId;
  readonly list: HostObservable<SessionListState>;
}): ReactNode {
  const worktreeInfo = useSyncExternalStore(
    (fn) => list.subscribe(fn),
    () => list.getSnapshot().byId[sessionId]?.projectionValues?.worktreeInfo ?? null,
  );
  if (!worktreeInfo) return null;

  const label = formatWorktreeBranchLabel(worktreeInfo, (sha) => sha);
  const tooltip = t("worktree.sidebarTooltip", {
    branch: label,
    path: worktreeInfo.path,
  });

  return (
    <span className={css.sidebarBadge} data-worktree-sidebar-badge="" title={tooltip}>
      <GitBranchIcon size={10} className={css.sidebarBadgeIcon} />
      <span className={css.sidebarBadgeText}>{label}</span>
    </span>
  );
}
