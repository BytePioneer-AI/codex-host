type WorkspaceDraft = {
  readonly kind: "role" | "harness" | "existing";
  readonly hostId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly worktree?: boolean | undefined;
};

export interface DraftWorktreeInspection {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly isGitRepo: boolean;
  readonly autoInitGitSupported: boolean;
}

export type DraftWorktreeBlockReason = "checking" | "unsupported";

export function resolveRemoteWorkspaceCwd(
  selectedCwd: string | undefined,
  workspaces: readonly { readonly path?: string | null | undefined }[],
): string {
  return selectedCwd && workspaces.some(({ path }) => path === selectedCwd) ? selectedCwd : "";
}

// An omitted cwd asks the remote Host to allocate an isolated directory.
export function remoteDraftTarget(
  draft: WorkspaceDraft,
): { hostId: string; cwd?: string } | undefined {
  if (draft.kind === "existing" || draft.hostId === undefined) return undefined;
  const cwd = draft.cwd?.trim();
  return { hostId: draft.hostId, ...(cwd ? { cwd } : {}) };
}

export function remoteDraftDirectory(draft: WorkspaceDraft, autoLabel: string): string | undefined {
  const target = remoteDraftTarget(draft);
  return target ? (target.cwd ?? autoLabel) : undefined;
}

/** Block enabling worktree when the target directory cannot use it or its Git check is unfinished. */
export function draftWorktreeBlockReason(
  inspection: DraftWorktreeInspection,
  cwd: string,
): DraftWorktreeBlockReason | null {
  if (inspection.autoInitGitSupported || inspection.isGitRepo) return null;
  if (cwd.trim() === "" || inspection.status === "ready" || inspection.status === "error") {
    return "unsupported";
  }
  return "checking";
}

export function needsRemoteWorkspaceUpdate(
  draft: WorkspaceDraft,
  hostId: string,
  cwd: string,
): boolean {
  const target = remoteDraftTarget(draft);
  return target?.hostId === hostId && (target.cwd ?? "") !== cwd.trim();
}

export function applyRemoteWorkspace<T extends WorkspaceDraft>(
  drafts: readonly T[],
  hostId: string,
  cwd: string,
): T[] {
  const nextCwd = cwd.trim() || undefined;
  return drafts.map((draft) => {
    const target = remoteDraftTarget(draft);
    if (target?.hostId !== hostId) return draft;
    const cwdChanged = (target.cwd ?? "") !== (nextCwd ?? "");
    const clearWorktree = nextCwd === undefined && draft.worktree === true;
    if (!cwdChanged && !clearWorktree) return draft;
    return {
      ...draft,
      cwd: nextCwd,
      ...(nextCwd === undefined ? { worktree: false } : {}),
    };
  });
}
