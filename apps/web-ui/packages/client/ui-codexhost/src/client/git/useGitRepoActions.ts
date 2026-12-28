/**
 * Repository and managed worktree action handlers with user notice feedback for `GitWorkbench`.
 */
import { useCallback } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { AddRepoOutcome, GitWorkbenchStore, RemoveWorktreeOutcome } from "./git-store.ts";
import type { GitRepoDescriptor } from "./git-workbench-types.ts";

export interface GitRepoActions {
  readonly handleAddRepo: (rawPath: string) => Promise<AddRepoOutcome>;
  readonly handleRemoveRepo: (repo: GitRepoDescriptor) => void;
  readonly handleRemoveWorktree: (
    repo: GitRepoDescriptor,
    force?: boolean,
  ) => Promise<RemoveWorktreeOutcome>;
}

export function useGitRepoActions(
  store: GitWorkbenchStore,
  sessionId: string,
  t: PropsLocale<"codexhostGit">["t"],
): GitRepoActions {
  const handleAddRepo = useCallback(
    async (rawPath: string): Promise<AddRepoOutcome> => {
      const outcome = await store.addRepo(sessionId, rawPath);
      if (outcome.ok) {
        store.showNotice(sessionId, "success", t("repos.addedNotice", { name: outcome.repo.name }));
      }
      return outcome;
    },
    [store, sessionId, t],
  );

  const handleRemoveRepo = useCallback(
    (repo: GitRepoDescriptor) => {
      void store.removeRepo(sessionId, repo.repoRoot).then((ok) => {
        if (ok) {
          store.showNotice(sessionId, "info", t("repos.removedNotice", { name: repo.name }));
        }
      });
    },
    [store, sessionId, t],
  );

  const handleRemoveWorktree = useCallback(
    async (repo: GitRepoDescriptor, force = false) => {
      const outcome = await store.removeWorktree(sessionId, repo.repoRoot, force);
      if (outcome.ok) {
        store.showNotice(
          sessionId,
          "info",
          t("worktrees.removedNotice", { name: repo.branch ?? repo.name }),
        );
      }
      return outcome;
    },
    [store, sessionId, t],
  );

  return { handleAddRepo, handleRemoveRepo, handleRemoveWorktree };
}
