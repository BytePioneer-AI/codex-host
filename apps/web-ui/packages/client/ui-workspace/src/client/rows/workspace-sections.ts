import type { WorkspaceThreadSection } from "@deepseek-ai/dsh-api-workspace-controller/types";
import { PINNED_SECTION_KEY } from "../stores.ts";
import { UNGROUPED_KEY } from "../tree.ts";

/**
 * Resolve sidebar section ownership for Workspaces.
 * `nativeSectionOf` preserves each Workspace's underlying native custom section so unpinning
 * returns it there; `sectionOf` overlays the Pinned section for currently pinned Workspaces.
 */
export function resolveWorkspaceSectionOwners(
  nativeSections: readonly Pick<WorkspaceThreadSection, "id" | "workspaceIds">[],
  pinnedWorkspaceIds: ReadonlySet<string>,
): {
  nativeSectionOf: Map<string, string>;
  sectionOf: Map<string, string>;
} {
  const nativeSectionOf = new Map<string, string>();
  for (const section of nativeSections) {
    for (const id of section.workspaceIds ?? []) {
      if (!nativeSectionOf.has(id)) nativeSectionOf.set(id, section.id);
    }
  }
  const sectionOf = new Map(nativeSectionOf);
  for (const id of pinnedWorkspaceIds) sectionOf.set(id, PINNED_SECTION_KEY);
  return { nativeSectionOf, sectionOf };
}

/**
 * Partition root Workspace groups into Pinned (in `pinnedWorkspaceIds` order), native custom
 * sections (in each section's order, excluding pinned Workspaces), and the default Workspaces
 * section (preserving original order).
 */
export function partitionRootWorkspaceGroups<T extends { readonly key: string }>(
  rootGroups: readonly T[],
  nativeSections: readonly Pick<WorkspaceThreadSection, "id" | "workspaceIds">[],
  pinnedWorkspaceIds: readonly string[],
  sectionOf: ReadonlyMap<string, string>,
): {
  pinnedGroups: T[];
  sectionRoots: Map<string, T[]>;
  workspaceRoots: T[];
} {
  const rootsByKey = new Map(rootGroups.map((group) => [group.key, group]));
  const pinnedGroups = pinnedWorkspaceIds.flatMap((id) => rootsByKey.get(id) ?? []);
  const sectionRoots = new Map(
    nativeSections.map((section) => [
      section.id,
      (section.workspaceIds ?? []).flatMap((id) => {
        const group = rootsByKey.get(id);
        return group !== undefined && sectionOf.get(id) === section.id ? [group] : [];
      }),
    ]),
  );
  const workspaceRoots = rootGroups.filter(
    (group) => group.key !== UNGROUPED_KEY && !sectionOf.has(group.key),
  );
  return { pinnedGroups, sectionRoots, workspaceRoots };
}

/** Project with an optional latest conversation activity time. */
interface ActivityGroup {
  readonly key: string;
  readonly lastActivityAt?: number | undefined;
}

/**
 * Stable sort by latest activity, newest first. Projects without a known time keep their
 * relative order after those with one; equal times keep the incoming (manual) order.
 */
export function sortGroupsByActivity<T extends ActivityGroup>(groups: readonly T[]): T[] {
  return [...groups].sort((a, b) => {
    const left = a.lastActivityAt;
    const right = b.lastActivityAt;
    if (left === undefined || right === undefined) {
      return left === right ? 0 : left === undefined ? 1 : -1;
    }
    return right - left;
  });
}
