/** Browser-only display lineage; native Subagent lineage never enters this forest. */
export interface ThreadTreeRow {
  id: string;
  updatedAt: number;
  running: boolean;
  runningSubagentCount?: number;
  pendingInteraction?: string;
  completed: boolean;
  archived?: boolean;
}

export interface ThreadTreeInfo<T> {
  depth: number;
  parentId: string | null;
  children: ThreadTreeNode<T>[];
  descendantIds: readonly string[];
  descendantCount: number;
  /** Loaded unarchived descendants only, matching server-reported unarchived totals. */
  unarchivedDescendantCount?: number;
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
        unarchivedDescendantCount: 0,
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
    let unarchivedCount = 0;
    for (const child of node.tree.children) {
      ids.push(child.id, ...child.tree.descendantIds);
      unarchivedCount +=
        Number(child.archived !== true) +
        (child.tree.unarchivedDescendantCount ?? child.tree.descendantCount);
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
    node.tree.unarchivedDescendantCount = unarchivedCount;
  }
  return roots;
}

/** Default visible direct children per expanded parent before showing "Show more". */
export const THREAD_CHILDREN_INITIAL_LIMIT = 5;
/** Additional direct children revealed per "Show more" click. */
export const THREAD_CHILDREN_PAGE_SIZE = 20;
/** Bounded batch size requested from the server when local loaded children are exhausted. */
export const THREAD_CHILDREN_REMOTE_PAGE_SIZE = 25;

export type ThreadChildrenLoadState = "idle" | "loading" | "retry" | "done";

export interface ThreadChildrenMoreInfo {
  readonly visible: boolean;
  readonly remainingCount: number;
  readonly unloadedCount: number;
  readonly needsServerFetch: boolean;
  readonly loading: boolean;
  readonly retry: boolean;
}

interface ThreadDescendantCounts {
  readonly serverDescendantCount?: number | undefined;
  readonly tree?:
    | {
        readonly descendantCount: number;
        readonly unarchivedDescendantCount?: number | undefined;
      }
    | undefined;
}

/** Number of unarchived descendants still expected by this browser's session list. */
export function unloadedThreadDescendantCount(
  node: ThreadDescendantCounts,
  loadState: ThreadChildrenLoadState = "idle",
): number {
  if (loadState === "done") return 0;
  const loadedUnarchived = node.tree?.unarchivedDescendantCount ?? node.tree?.descendantCount ?? 0;
  const server =
    typeof node.serverDescendantCount === "number" &&
    Number.isFinite(node.serverDescendantCount) &&
    node.serverDescendantCount > 0
      ? Math.floor(node.serverDescendantCount)
      : 0;
  return Math.max(0, server - loadedUnarchived);
}

/** Use the live display tree after the last page. Until then, include the server's estimate. */
export function effectiveThreadDescendantCount(
  node: ThreadDescendantCounts,
  loadState: ThreadChildrenLoadState = "idle",
): number {
  return (node.tree?.descendantCount ?? 0) + unloadedThreadDescendantCount(node, loadState);
}

/** Derive overflow-button visibility, remaining count, and local-vs-server pagination state. */
export function threadChildrenMoreInfo(
  node: ThreadDescendantCounts,
  localHiddenCount: number,
  loadState: ThreadChildrenLoadState = "idle",
): ThreadChildrenMoreInfo {
  const unloadedCount = unloadedThreadDescendantCount(node, loadState);
  const loading = localHiddenCount === 0 && loadState === "loading";
  const retry = localHiddenCount === 0 && loadState === "retry" && unloadedCount > 0;
  const needsServerFetch = localHiddenCount === 0 && unloadedCount > 0;
  const remainingCount = localHiddenCount + unloadedCount;
  return {
    visible: localHiddenCount > 0 || unloadedCount > 0 || loading,
    remainingCount,
    unloadedCount,
    needsServerFetch,
    loading,
    retry,
  };
}

export interface ThreadChildrenWindowOptions {
  readonly currentId?: string | undefined;
  readonly revealId?: string | undefined;
}

export interface VisibleThreadRowsOptions extends ThreadChildrenWindowOptions {
  readonly childLimits?: Readonly<Record<string, number>> | undefined;
  readonly defaultChildLimit?: number | undefined;
  readonly hasMoreChildren?:
    | ((node: {
        readonly id: string;
        readonly serverDescendantCount?: number | undefined;
        readonly tree?:
          | {
              readonly descendantCount: number;
              readonly unarchivedDescendantCount?: number | undefined;
            }
          | undefined;
      }) => boolean)
    | undefined;
}

interface ThreadWindowChild {
  id: string;
  running?: boolean;
  runningSubagentCount?: number;
  pendingInteraction?: string;
  tree?: {
    descendantIds?: readonly string[];
    activity?: { running: number; pendingInteraction: number };
  };
}

function isAlwaysVisibleChild(child: ThreadWindowChild): boolean {
  return (
    Boolean(child.running) ||
    (child.runningSubagentCount ?? 0) > 0 ||
    child.pendingInteraction !== undefined ||
    Boolean(child.tree?.activity?.running) ||
    Boolean(child.tree?.activity?.pendingInteraction)
  );
}

function isTargetChild(child: ThreadWindowChild, currentId?: string, revealId?: string): boolean {
  if (currentId === undefined && revealId === undefined) return false;
  return (
    child.id === currentId ||
    child.id === revealId ||
    child.tree?.descendantIds?.some((id) => id === currentId || id === revealId) === true
  );
}

/**
 * Presentation window for one expanded parent's direct children:
 * keeps active subtrees (running / pending interaction) and the current or
 * revealed target visible in place while capping ordinary siblings to `limit`.
 */
export function threadChildrenWindow<T extends ThreadWindowChild>(
  children: readonly T[],
  limit = THREAD_CHILDREN_INITIAL_LIMIT,
  options?: ThreadChildrenWindowOptions,
): { rows: readonly T[]; hiddenCount: number } {
  let ordinary = 0;
  const rows = children.filter((child) => {
    if (isAlwaysVisibleChild(child)) return true;
    return ordinary++ < limit || isTargetChild(child, options?.currentId, options?.revealId);
  });
  return { rows, hiddenCount: children.length - rows.length };
}

/**
 * Row-key projection prefix (e.g. `session:`, `recent:`, `linked:<group>:`,
 * `group:<roomId>:`, `pinned-group:<roomId>:`, `recent-group:<roomId>:`,
 * `activity-group:<roomId>:`).
 */
export function threadTreeRowKeyPrefix(rowKey: string): string {
  if (rowKey.startsWith("linked:")) {
    const secondColon = rowKey.indexOf(":", "linked:".length);
    if (secondColon !== -1) return rowKey.slice(0, secondColon + 1);
  }
  if (
    rowKey.startsWith("activity-group:") ||
    rowKey.startsWith("recent-group:") ||
    rowKey.startsWith("pinned-group:") ||
    rowKey.startsWith("group:")
  ) {
    const firstColon = rowKey.indexOf(":");
    const secondColon = rowKey.indexOf(":", firstColon + 1);
    if (secondColon !== -1) return rowKey.slice(0, secondColon + 1);
  }
  return rowKey.startsWith("recent:") ? "recent:" : "session:";
}

/** Row key for an expanded parent's "Show more children" control, matching its tree prefix for keyboard navigation. */
export function threadChildrenOverflowKey(parentId: string, parentRowKey: string): string {
  return `${threadTreeRowKeyPrefix(parentRowKey)}overflow-children:${parentId}`;
}

/** Preorder rows for one browser's explicit expansion state and optional per-parent child window. */
export function visibleThreadRows<
  T extends {
    id: string;
    running?: boolean;
    runningSubagentCount?: number;
    pendingInteraction?: string;
    tree?: ThreadTreeInfo<T>;
  },
>(
  roots: readonly T[],
  expansion: Readonly<Record<string, boolean>>,
  options?: VisibleThreadRowsOptions,
): T[] {
  const windowed = options?.defaultChildLimit !== undefined || options?.childLimits !== undefined;
  const fallbackLimit = options?.defaultChildLimit ?? THREAD_CHILDREN_INITIAL_LIMIT;
  const result: T[] = [];
  const stack = [...roots].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    result.push(node);
    if (expansion[node.id]) {
      const children = node.tree?.children ?? [];
      const shown = windowed
        ? threadChildrenWindow(children, options?.childLimits?.[node.id] ?? fallbackLimit, options)
            .rows
        : children;
      stack.push(...[...shown].reverse());
    }
  }
  return result;
}

/** Preorder DOM row keys for expanded trees, including inline "Show more" child controls. */
export function visibleThreadRowKeys<
  T extends {
    id: string;
    running?: boolean;
    runningSubagentCount?: number;
    pendingInteraction?: string;
    serverDescendantCount?: number | undefined;
    tree?: ThreadTreeInfo<T>;
  },
>(
  roots: readonly T[],
  expansion: Readonly<Record<string, boolean>>,
  keyOf: (id: string) => string,
  options?: VisibleThreadRowsOptions,
): string[] {
  const windowed = options?.defaultChildLimit !== undefined || options?.childLimits !== undefined;
  const fallbackLimit = options?.defaultChildLimit ?? THREAD_CHILDREN_INITIAL_LIMIT;
  const keys: string[] = [];
  const visit = (nodes: readonly T[]): void => {
    for (const node of nodes) {
      const rowKey = keyOf(node.id);
      keys.push(rowKey);
      if (!expansion[node.id]) continue;
      const children = node.tree?.children ?? [];
      const moreOnServer = options?.hasMoreChildren?.(node) === true;
      if (children.length === 0 && !moreOnServer) continue;
      if (!windowed) {
        visit(children);
        if (moreOnServer) keys.push(threadChildrenOverflowKey(node.id, rowKey));
        continue;
      }
      const { rows, hiddenCount } = threadChildrenWindow(
        children,
        options?.childLimits?.[node.id] ?? fallbackLimit,
        options,
      );
      visit(rows);
      if (hiddenCount > 0 || moreOnServer) keys.push(threadChildrenOverflowKey(node.id, rowKey));
    }
  };
  visit(roots);
  return keys;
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
    archived?: boolean;
    tree?: {
      depth?: number;
      parentId?: string | null;
      children?: readonly T[];
      descendantIds: readonly string[];
      descendantCount?: number;
      unarchivedDescendantCount?: number;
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
    let unarchivedDescendantCount = 0;
    const activity = { running: 0, pendingInteraction: 0, completed: 0 };
    let updatedAt = node.updatedAt ?? 0;
    for (const child of children) {
      descendantIds.push(child.id, ...(child.tree?.descendantIds ?? []));
      unarchivedDescendantCount +=
        Number(child.archived !== true) +
        (child.tree?.unarchivedDescendantCount ?? child.tree?.descendantCount ?? 0);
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
        unarchivedDescendantCount,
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

/** Index every node in a display forest by id (roots and nested descendants alike). */
export function indexThreadForest<
  T extends { readonly id: string; readonly tree?: { readonly children?: readonly T[] } },
>(roots: readonly T[]): Map<string, T> {
  const byId = new Map<string, T>();
  const stack: T[] = [...roots];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    byId.set(node.id, node);
    for (const child of node.tree?.children ?? []) stack.push(child);
  }
  return byId;
}

/**
 * Project an existing thread subtree under an outer parent (such as a Group Chat row),
 * shifting every descendant's visual depth while preserving recursive delegation structure.
 */
export function shiftThreadTreeDepth<
  T extends {
    readonly id: string;
    readonly tree?: {
      readonly depth?: number;
      readonly parentId?: string | null;
      readonly children?: readonly T[];
      readonly descendantIds: readonly string[];
      readonly descendantCount?: number;
      readonly unarchivedDescendantCount?: number;
      readonly activity: {
        readonly running: number;
        readonly pendingInteraction: number;
        readonly completed?: number;
      };
      readonly updatedAt?: number;
    };
  },
>(node: T, depthOffset: number, parentId: string | null): T {
  const visit = (item: T, depth: number, nextParentId: string | null): T => {
    const info = item.tree;
    const children = info?.children ?? [];
    const shiftedChildren =
      children.length === 0 ? children : children.map((child) => visit(child, depth + 1, item.id));
    return {
      ...item,
      tree: info
        ? {
            ...info,
            depth,
            parentId: nextParentId,
            children: shiftedChildren,
          }
        : {
            depth,
            parentId: nextParentId,
            children: [],
            descendantIds: [],
            descendantCount: 0,
            unarchivedDescendantCount: 0,
            activity: { running: 0, pendingInteraction: 0, completed: 0 },
          },
    };
  };
  return visit(node, depthOffset, parentId);
}
