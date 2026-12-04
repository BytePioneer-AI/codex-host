/** Browser-only display lineage; native Subagent lineage never enters this forest. */
export interface ThreadTreeRow {
  id: string;
  updatedAt: number;
  running: boolean;
  runningSubagentCount?: number;
  pendingInteraction?: string;
  completed: boolean;
}

export interface ThreadTreeInfo<T> {
  depth: number;
  parentId: string | null;
  children: ThreadTreeNode<T>[];
  descendantIds: readonly string[];
  descendantCount: number;
  /** Descendants only: the row keeps its own activity indicators. */
  activity: { running: number; pendingInteraction: number; completed: number };
  updatedAt: number;
}

export type ThreadTreeNode<T> = T & { tree: ThreadTreeInfo<T> };

/**
 * Build from already-visible rows. Missing parents and every member of a cycle
 * become roots. Root order is caller-owned; siblings use their own recency.
 */
export function buildThreadTree<T extends ThreadTreeRow>(
  rows: readonly T[],
  parentOf: (row: T) => string | null | undefined,
): ThreadTreeNode<T>[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const parents = new Map<string, string>();
  for (const row of byId.values()) {
    const parent = parentOf(row);
    if (parent != null && byId.has(parent)) parents.set(row.id, parent);
  }
  const visited = new Set<string>();
  for (const id of byId.keys()) {
    const path: string[] = [];
    const indexes = new Map<string, number>();
    let next: string | undefined = id;
    while (next !== undefined && !visited.has(next)) {
      const cycle = indexes.get(next);
      if (cycle !== undefined) {
        for (const member of path.slice(cycle)) parents.delete(member);
        break;
      }
      indexes.set(next, path.length);
      path.push(next);
      next = parents.get(next);
    }
    for (const member of path) visited.add(member);
  }
  const nodes = new Map<string, ThreadTreeNode<T>>();
  for (const row of byId.values()) {
    nodes.set(row.id, {
      ...row,
      tree: {
        depth: 0,
        parentId: parents.get(row.id) ?? null,
        children: [],
        descendantIds: [],
        descendantCount: 0,
        activity: { running: 0, pendingInteraction: 0, completed: 0 },
        updatedAt: row.updatedAt,
      },
    });
  }
  const roots: ThreadTreeNode<T>[] = [];
  for (const node of nodes.values()) {
    const parent = node.tree.parentId === null ? undefined : nodes.get(node.tree.parentId);
    if (parent === undefined) roots.push(node);
    else parent.tree.children.push(node);
  }
  // Iterative traversal also accommodates imported, unusually deep trees.
  const preorder: ThreadTreeNode<T>[] = [];
  const stack = [...roots];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    preorder.push(node);
    const children = [...node.tree.children].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    );
    node.tree.children = children;
    for (const child of children) {
      child.tree.depth = node.tree.depth + 1;
      stack.push(child);
    }
  }
  for (const node of preorder.reverse()) {
    const ids: string[] = [];
    for (const child of node.tree.children) {
      ids.push(child.id, ...child.tree.descendantIds);
      node.tree.updatedAt = Math.max(node.tree.updatedAt, child.tree.updatedAt);
      node.tree.activity.running +=
        Number(child.running || (child.runningSubagentCount ?? 0) > 0) +
        child.tree.activity.running;
      node.tree.activity.pendingInteraction +=
        Number(child.pendingInteraction !== undefined) + child.tree.activity.pendingInteraction;
      node.tree.activity.completed += Number(child.completed) + child.tree.activity.completed;
    }
    node.tree.descendantIds = ids;
    node.tree.descendantCount = ids.length;
  }
  return roots;
}

/** Preorder rows for one browser's explicit expansion state. */
export function visibleThreadRows<T extends { id: string; tree?: ThreadTreeInfo<T> }>(
  roots: readonly T[],
  expansion: Readonly<Record<string, boolean>>,
): T[] {
  const result: T[] = [];
  const stack = [...roots].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    result.push(node);
    if (expansion[node.id]) stack.push(...[...(node.tree?.children ?? [])].reverse());
  }
  return result;
}

/**
 * Filter hidden nodes out of a display-tree forest without dropping their visible
 * descendants: each hidden node is removed and its visible children are promoted
 * to its parent (or to top-level roots), recomputing depth, parentId, descendants,
 * activity, and updatedAt for every affected subtree.
 */
export function pruneThreadTree<
  T extends {
    id: string;
    updatedAt?: number;
    running?: boolean;
    runningSubagentCount?: number;
    pendingInteraction?: string;
    completed?: boolean;
    tree?: {
      depth?: number;
      parentId?: string | null;
      children?: readonly T[];
      descendantIds: readonly string[];
      descendantCount?: number;
      activity: { running: number; pendingInteraction: number; completed?: number };
      updatedAt?: number;
    };
  },
>(roots: readonly T[], shouldHide: (node: T) => boolean): T[] {
  const reindex = (node: T, depth: number, parentId: string | null): T => {
    const info = node.tree;
    if (info === undefined || info.children === undefined) return node;
    const children = info.children.map((child) => reindex(child, depth + 1, node.id));
    const descendantIds: string[] = [];
    const activity = { running: 0, pendingInteraction: 0, completed: 0 };
    let updatedAt = node.updatedAt ?? 0;
    for (const child of children) {
      descendantIds.push(child.id, ...(child.tree?.descendantIds ?? []));
      updatedAt = Math.max(updatedAt, child.tree?.updatedAt ?? child.updatedAt ?? 0);
      activity.running +=
        Number(Boolean(child.running) || (child.runningSubagentCount ?? 0) > 0) +
        (child.tree?.activity.running ?? 0);
      activity.pendingInteraction +=
        Number(child.pendingInteraction !== undefined) +
        (child.tree?.activity.pendingInteraction ?? 0);
      activity.completed +=
        Number(Boolean(child.completed)) + (child.tree?.activity.completed ?? 0);
    }
    return {
      ...node,
      tree: {
        ...info,
        depth,
        parentId,
        children,
        descendantIds,
        descendantCount: descendantIds.length,
        activity,
        updatedAt,
      },
    };
  };

  const visit = (
    node: T,
    depth: number,
    parentId: string | null,
  ): { nodes: T[]; changed: boolean } => {
    const hidden = shouldHide(node);
    const info = node.tree;
    if (info === undefined || info.children === undefined) {
      return hidden ? { nodes: [], changed: true } : { nodes: [node], changed: false };
    }
    let childChanged = false;
    const nextChildren: T[] = [];
    const childDepth = hidden ? depth : depth + 1;
    const childParentId = hidden ? parentId : node.id;
    for (const child of info.children) {
      const res = visit(child, childDepth, childParentId);
      if (res.changed) childChanged = true;
      nextChildren.push(...res.nodes);
    }
    if (hidden) {
      return {
        nodes: nextChildren.map((child) => reindex(child, depth, parentId)),
        changed: true,
      };
    }
    if (!childChanged && info.depth === depth && info.parentId === parentId) {
      return { nodes: [node], changed: false };
    }
    const sortedChildren = childChanged
      ? [...nextChildren].sort(
          (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.id.localeCompare(b.id),
        )
      : nextChildren;
    const rebuilt: T = {
      ...node,
      tree: {
        ...info,
        depth,
        parentId,
        children: sortedChildren,
      },
    };
    return { nodes: [reindex(rebuilt, depth, parentId)], changed: true };
  };

  const result: T[] = [];
  for (const root of roots) {
    result.push(...visit(root, 0, null).nodes);
  }
  return result;
}
