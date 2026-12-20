/**
 * Cycle-safe, visibility-aligned thread tree descendant counting and collection.
 * Mirrors `buildThreadTree` + `pruneThreadTree` in the Web sidebar so authoritative
 * server counts and paginated descendant queries agree with browser tree rules.
 */

export interface ThreadTreeCountNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly archived?: boolean;
  readonly pinned?: boolean;
  readonly sectioned?: boolean;
  readonly hidden?: boolean;
  readonly subagent?: boolean;
}

export interface ThreadTreeVisibilityOptions {
  /** Include archived nodes in the tree (used when paginating with `includeArchived: true`). */
  readonly includeArchived?: boolean;
  /** Group member thread IDs hidden from the sidebar (`showInSidebar: false`); hides their non-pinned descendants too. */
  readonly hiddenGroupMemberIds?: ReadonlySet<string>;
  /** Group member thread IDs explicitly visible in at least one room; stops descendant hiding. */
  readonly visibleGroupMemberIds?: ReadonlySet<string>;
}

interface BuiltVisibilityTree {
  readonly activeIds: ReadonlySet<string>;
  readonly parents: ReadonlyMap<string, string>;
  readonly children: ReadonlyMap<string, string[]>;
  readonly preorder: readonly string[];
  readonly effectivelyHidden: ReadonlySet<string>;
}

function buildVisibilityTree(
  nodes: Iterable<ThreadTreeCountNode>,
  options?: ThreadTreeVisibilityOptions,
): BuiltVisibilityTree {
  const includeArchived = options?.includeArchived === true;
  const hiddenGroupMemberIds = options?.hiddenGroupMemberIds;
  const visibleGroupMemberIds = options?.visibleGroupMemberIds;

  const activeById = new Map<string, ThreadTreeCountNode>();
  for (const node of nodes) {
    if (node.subagent === true) continue;
    if (!includeArchived && node.archived === true) continue;
    activeById.set(node.id, node);
  }

  const parents = new Map<string, string>();
  for (const node of activeById.values()) {
    if (node.pinned === true || node.sectioned === true) continue;
    if (node.parentId !== null && node.parentId !== node.id && activeById.has(node.parentId)) {
      parents.set(node.id, node.parentId);
    }
  }

  // Break all cycles iteratively so cycle members become roots instead of looping.
  const visited = new Set<string>();
  for (const id of activeById.keys()) {
    const path: string[] = [];
    const indexes = new Map<string, number>();
    let next: string | undefined = id;
    while (next !== undefined && !visited.has(next)) {
      const cycleStart = indexes.get(next);
      if (cycleStart !== undefined) {
        for (const member of path.slice(cycleStart)) parents.delete(member);
        break;
      }
      indexes.set(next, path.length);
      path.push(next);
      next = parents.get(next);
    }
    for (const member of path) visited.add(member);
  }

  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const id of activeById.keys()) {
    const parentId = parents.get(id);
    if (parentId === undefined) {
      roots.push(id);
    } else {
      const list = children.get(parentId);
      if (list === undefined) children.set(parentId, [id]);
      else list.push(id);
    }
  }

  // Iterative preorder traversal + cascading hidden group member evaluation.
  const preorder: string[] = [];
  const effectivelyHidden = new Set<string>();
  const stack: Array<{ readonly id: string; readonly parentHiddenGroup: boolean }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push({ id: roots[i]!, parentHiddenGroup: false });
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    const node = activeById.get(current.id)!;
    preorder.push(current.id);

    let inHiddenGroupSubtree = false;
    let isHidden = false;
    if (node.pinned === true || visibleGroupMemberIds?.has(current.id) === true) {
      inHiddenGroupSubtree = false;
      isHidden = false;
    } else if (current.parentHiddenGroup || hiddenGroupMemberIds?.has(current.id) === true) {
      inHiddenGroupSubtree = true;
      isHidden = true;
    } else if (node.hidden === true) {
      inHiddenGroupSubtree = false;
      isHidden = true;
    }

    if (isHidden) effectivelyHidden.add(current.id);

    const kids = children.get(current.id);
    if (kids !== undefined) {
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push({ id: kids[i]!, parentHiddenGroup: inHiddenGroupSubtree });
      }
    }
  }

  return {
    activeIds: new Set(activeById.keys()),
    parents,
    children,
    preorder,
    effectivelyHidden,
  };
}

/**
 * Compute authoritative recursive unarchived visible descendant counts for every active node.
 * Excludes archived, subagent, pinned (detached as roots), sectioned (detached as roots),
 * and hidden group member subtrees; breaks cycles safely.
 */
export function computeThreadTreeDescendantCounts(
  nodes: Iterable<ThreadTreeCountNode>,
  options?: Omit<ThreadTreeVisibilityOptions, "includeArchived">,
): Map<string, number> {
  const { children, preorder, effectivelyHidden } = buildVisibilityTree(nodes, {
    ...options,
    includeArchived: false,
  });

  const counts = new Map<string, number>();
  for (let i = preorder.length - 1; i >= 0; i--) {
    const id = preorder[i]!;
    const kids = children.get(id);
    let total = 0;
    if (kids !== undefined) {
      for (const childId of kids) {
        total += (effectivelyHidden.has(childId) ? 0 : 1) + (counts.get(childId) ?? 0);
      }
    }
    counts.set(id, total);
  }
  return counts;
}

/**
 * Compute recursive unarchived descendant counts under the archive cascade's reachability:
 * all non-subagent nodes stay in the topology (archived bridges are traversed, sectioned and
 * hidden nodes keep their parent edge); pinned nodes detach from their parent as roots; cycles break
 * iteratively. Each node counts its unarchived descendants (an archived node contributes nothing
 * for itself but its unarchived descendants still count for ancestors).
 */
export function computeThreadTreeArchiveDescendantCounts(
  nodes: Iterable<ThreadTreeCountNode>,
): Map<string, number> {
  const activeById = new Map<string, ThreadTreeCountNode>();
  for (const node of nodes) {
    if (node.subagent === true) continue;
    activeById.set(node.id, node);
  }
  const parents = new Map<string, string>();
  for (const node of activeById.values()) {
    if (node.pinned === true) continue;
    if (node.parentId !== null && node.parentId !== node.id && activeById.has(node.parentId)) {
      parents.set(node.id, node.parentId);
    }
  }
  // Break all cycles iteratively so cycle members become roots instead of looping.
  const visited = new Set<string>();
  for (const id of activeById.keys()) {
    const path: string[] = [];
    const indexes = new Map<string, number>();
    let next: string | undefined = id;
    while (next !== undefined && !visited.has(next)) {
      const cycleStart = indexes.get(next);
      if (cycleStart !== undefined) {
        for (const member of path.slice(cycleStart)) parents.delete(member);
        break;
      }
      indexes.set(next, path.length);
      path.push(next);
      next = parents.get(next);
    }
    for (const member of path) visited.add(member);
  }
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const id of activeById.keys()) {
    const parentId = parents.get(id);
    if (parentId === undefined) {
      roots.push(id);
    } else {
      const list = children.get(parentId);
      if (list === undefined) children.set(parentId, [id]);
      else list.push(id);
    }
  }
  const order: string[] = [];
  const stack = [...roots];
  while (stack.length > 0) {
    const id = stack.pop()!;
    order.push(id);
    const kids = children.get(id);
    if (kids !== undefined) {
      for (const kid of kids) stack.push(kid);
    }
  }
  const counts = new Map<string, number>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i]!;
    let total = 0;
    const kids = children.get(id);
    if (kids !== undefined) {
      for (const childId of kids) {
        const child = activeById.get(childId)!;
        total += (child.archived === true ? 0 : 1) + (counts.get(childId) ?? 0);
      }
    }
    counts.set(id, total);
  }
  return counts;
}

/**
 * Collect all visible recursive descendant IDs of `parentId` under the same tree visibility
 * rules used by `computeThreadTreeDescendantCounts`.
 */
export function collectThreadTreeDescendants(
  nodes: Iterable<ThreadTreeCountNode>,
  parentId: string,
  options?: ThreadTreeVisibilityOptions,
): string[] {
  const { activeIds, children, effectivelyHidden } = buildVisibilityTree(nodes, options);
  if (!activeIds.has(parentId)) return [];

  const descendants: string[] = [];
  const stack = [...(children.get(parentId) ?? [])].reverse();
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (!effectivelyHidden.has(id)) {
      descendants.push(id);
    }
    const kids = children.get(id);
    if (kids !== undefined) {
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i]!);
      }
    }
  }
  return descendants;
}
