type WorkspaceDraft = {
  readonly kind: "role" | "harness" | "existing";
  readonly hostId?: string | undefined;
  readonly cwd?: string | undefined;
};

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
  return drafts.map((draft) =>
    needsRemoteWorkspaceUpdate(draft, hostId, cwd)
      ? { ...draft, cwd: cwd.trim() || undefined }
      : draft,
  );
}
