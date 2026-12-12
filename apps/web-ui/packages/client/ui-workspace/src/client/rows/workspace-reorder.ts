export interface ReorderableWorkspace {
  readonly workspaceId: string;
  readonly remote?: { readonly hostId: string } | undefined;
}

export interface WorkspaceReorderContext {
  readonly sectionOf?: ReadonlyMap<string, string> | ReadonlySet<string> | undefined;
  readonly sectionOrders?: ReadonlyMap<string, readonly string[]> | undefined;
  readonly parents?: ReadonlyMap<string, string | undefined> | undefined;
}

export interface WorkspaceDropAnchor {
  readonly beforeWorkspaceId: string | undefined;
  readonly sectionId?: string;
}

function isSectioned(
  sectionOf: WorkspaceReorderContext["sectionOf"],
  workspaceId: string,
): boolean {
  return sectionOf !== undefined && sectionOf.has(workspaceId);
}

function sectionIdOf(
  sectionOf: WorkspaceReorderContext["sectionOf"],
  workspaceId: string,
): string | undefined {
  return sectionOf && "get" in sectionOf ? sectionOf.get(workspaceId) : undefined;
}

/**
 * Whether `sourceId` can be reordered onto `targetId` across local and remote workspaces.
 * Projects in custom sections can only reorder within their own local section.
 */
export function canReorderWorkspaces(
  workspaces: readonly ReorderableWorkspace[],
  sourceId: string,
  targetId: string | undefined,
  context: WorkspaceReorderContext = {},
): boolean {
  if (targetId === undefined || sourceId === targetId) return false;
  const source = workspaces.find((workspace) => workspace.workspaceId === sourceId);
  const target = workspaces.find((workspace) => workspace.workspaceId === targetId);
  if (source === undefined || target === undefined) return false;
  if (isSectioned(context.sectionOf, sourceId) || isSectioned(context.sectionOf, targetId)) {
    const sectionId = sectionIdOf(context.sectionOf, sourceId);
    const scope = sectionId === undefined ? undefined : context.sectionOrders?.get(sectionId);
    if (
      sectionId !== sectionIdOf(context.sectionOf, targetId) ||
      !scope?.includes(sourceId) ||
      !scope.includes(targetId)
    )
      return false;
  }
  if (
    context.parents !== undefined &&
    context.parents.get(sourceId) !== context.parents.get(targetId)
  ) {
    return false;
  }
  return true;
}

/**
 * Resolve the `beforeWorkspaceId` anchor for dropping `sourceId` before or after `over.id`.
 * Evaluates against the full same-parent sibling list (including collapsed or
 * host-filtered siblings) so dropping after the last visible row stays immediately after it.
 * Returns `null` when the drop is invalid or leaves the order unchanged.
 */
export function resolveWorkspaceDropAnchor(
  allWorkspaces: readonly ReorderableWorkspace[],
  sourceId: string,
  over: { readonly id: string; readonly half: "before" | "after" },
  context: WorkspaceReorderContext = {},
): WorkspaceDropAnchor | null {
  if (!canReorderWorkspaces(allWorkspaces, sourceId, over.id, context)) return null;
  const owner = context.parents?.get(sourceId);
  const sectionId = sectionIdOf(context.sectionOf, sourceId);
  const orderedIds =
    sectionId === undefined
      ? allWorkspaces.flatMap(({ workspaceId }) =>
          isSectioned(context.sectionOf, workspaceId) ? [] : [workspaceId],
        )
      : (context.sectionOrders?.get(sectionId) ?? []);
  const siblings = orderedIds.filter((id) => context.parents?.get(id) === owner);
  const rowIndex = siblings.indexOf(over.id);
  const sourceIndex = siblings.indexOf(sourceId);
  if (rowIndex === -1 || sourceIndex === -1) return null;
  const anchor = over.half === "before" ? over.id : siblings[rowIndex + 1];
  if (anchor === sourceId) return null;
  const anchorIndex = anchor === undefined ? siblings.length : siblings.indexOf(anchor);
  if (anchorIndex === sourceIndex || anchorIndex === sourceIndex + 1) return null;
  return { beforeWorkspaceId: anchor, ...(sectionId === undefined ? {} : { sectionId }) };
}
