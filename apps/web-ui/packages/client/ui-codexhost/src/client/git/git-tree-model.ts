/**
 * Pure hierarchical file-tree model for the JetBrains-style Commit panel.
 *
 * Merges `staged`, `unstaged`, and `conflicted` entries by path into a unified
 * change list (tracked vs untracked) with tri-state checkbox rollups (`checked`,
 * `unchecked`, `partial`), compacted single-child folder chains, and flat file
 * order for prev/next diff file navigation.
 */
import type {
  GitDiffTarget,
  GitFileEntry,
  GitFileStatus,
  GitRepoDescriptor,
  WebGitStatusResult,
} from "./git-workbench-types.ts";

export type TriCheckState = "checked" | "unchecked" | "partial";

export interface UnifiedChangeFile {
  readonly path: string;
  readonly originalPath?: string;
  readonly status: GitFileStatus;
  readonly stagedState: TriCheckState;
  readonly hasStaged: boolean;
  readonly hasUnstaged: boolean;
  readonly isConflicted: boolean;
  readonly isUntracked: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
  readonly repoRoot?: string;
}

export interface ChangeTreeDirNode {
  readonly kind: "dir";
  readonly path: string;
  readonly name: string;
  readonly checkState: TriCheckState;
  readonly fileCount: number;
  readonly filePaths: readonly string[];
  readonly children: readonly ChangeTreeNode[];
}

export interface ChangeTreeFileNode {
  readonly kind: "file";
  readonly name: string;
  readonly file: UnifiedChangeFile;
}

export type ChangeTreeNode = ChangeTreeDirNode | ChangeTreeFileNode;

export interface RepoUnifiedChanges {
  readonly repoRoot: string | undefined;
  readonly tracked: readonly UnifiedChangeFile[];
  readonly untracked: readonly UnifiedChangeFile[];
  readonly conflicted: readonly UnifiedChangeFile[];
  readonly trackedTree: readonly ChangeTreeNode[];
  readonly untrackedTree: readonly ChangeTreeNode[];
  readonly trackedCheckState: TriCheckState;
  readonly untrackedCheckState: TriCheckState;
  readonly stagedPaths: readonly string[];
  readonly checkedCount: number;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function combineTriStates(states: readonly TriCheckState[]): TriCheckState {
  if (states.length === 0) return "unchecked";
  let hasChecked = false;
  let hasUnchecked = false;
  for (const s of states) {
    if (s === "partial") return "partial";
    if (s === "checked") hasChecked = true;
    else hasUnchecked = true;
    if (hasChecked && hasUnchecked) return "partial";
  }
  return hasChecked ? "checked" : "unchecked";
}

function splitDirAndName(filePath: string): { readonly dir: string; readonly name: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx === -1) return { dir: "", name: filePath };
  return { dir: filePath.slice(0, idx), name: filePath.slice(idx + 1) };
}

function matchesQuery(file: UnifiedChangeFile, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return (
    file.path.toLowerCase().includes(q) ||
    (file.originalPath !== undefined && file.originalPath.toLowerCase().includes(q))
  );
}

/**
 * Merge a single repo's `staged`, `unstaged`, and `conflicted` entries into
 * unified tracked + untracked file lists with accurate tri-state staging status.
 */
export function buildRepoUnifiedChanges(
  status: WebGitStatusResult | undefined,
  repoRoot?: string,
  filterQuery = "",
): RepoUnifiedChanges {
  if (!status || !status.isGitRepo) {
    return {
      repoRoot,
      tracked: [],
      untracked: [],
      conflicted: [],
      trackedTree: [],
      untrackedTree: [],
      trackedCheckState: "unchecked",
      untrackedCheckState: "unchecked",
      stagedPaths: [],
      checkedCount: 0,
    };
  }

  const stagedByPath = new Map<string, GitFileEntry>();
  const unstagedByPath = new Map<string, GitFileEntry>();
  const conflictedByPath = new Map<string, GitFileEntry>();

  for (const entry of status.staged) stagedByPath.set(entry.path, entry);
  for (const entry of status.unstaged) unstagedByPath.set(entry.path, entry);
  for (const entry of status.conflicted) conflictedByPath.set(entry.path, entry);

  const allPaths = new Set<string>([
    ...stagedByPath.keys(),
    ...unstagedByPath.keys(),
    ...conflictedByPath.keys(),
  ]);

  const tracked: UnifiedChangeFile[] = [];
  const untracked: UnifiedChangeFile[] = [];
  const conflicted: UnifiedChangeFile[] = [];

  for (const path of allPaths) {
    const s = stagedByPath.get(path);
    const u = unstagedByPath.get(path);
    const c = conflictedByPath.get(path);

    const isConflicted = c !== undefined;
    const isUntracked = !s && !c && u?.status === "untracked";
    const hasStaged = s !== undefined;
    const hasUnstaged = u !== undefined;

    let stagedState: TriCheckState;
    if (hasStaged && hasUnstaged) {
      stagedState = "partial";
    } else if (hasStaged) {
      stagedState = "checked";
    } else {
      stagedState = "unchecked";
    }

    const primary = c ?? s ?? u!;
    const resolvedStatus: GitFileStatus = isConflicted
      ? "conflicted"
      : s && u && s.status === "added"
        ? "added"
        : primary.status;

    const additions = (s?.additions ?? 0) + (u?.additions ?? 0);
    const deletions = (s?.deletions ?? 0) + (u?.deletions ?? 0);
    const binary = Boolean(s?.binary || u?.binary || c?.binary);
    const originalPath = s?.originalPath ?? u?.originalPath ?? c?.originalPath;

    const unified: UnifiedChangeFile = {
      path,
      ...(originalPath ? { originalPath } : {}),
      status: resolvedStatus,
      stagedState,
      hasStaged,
      hasUnstaged,
      isConflicted,
      isUntracked,
      additions,
      deletions,
      binary,
      ...(repoRoot ? { repoRoot } : {}),
    };

    if (!matchesQuery(unified, filterQuery)) continue;

    if (isUntracked) {
      untracked.push(unified);
    } else {
      tracked.push(unified);
      if (isConflicted) conflicted.push(unified);
    }
  }

  tracked.sort((a, b) => collator.compare(a.path, b.path));
  untracked.sort((a, b) => collator.compare(a.path, b.path));
  conflicted.sort((a, b) => collator.compare(a.path, b.path));

  const trackedTree = buildChangeTree(tracked);
  const untrackedTree = buildChangeTree(untracked);
  const trackedCheckState = combineTriStates(tracked.map((f) => f.stagedState));
  const untrackedCheckState = combineTriStates(untracked.map((f) => f.stagedState));
  const stagedPaths = tracked.filter((f) => f.hasStaged).map((f) => f.path);
  const checkedCount = stagedPaths.length;

  return {
    repoRoot,
    tracked,
    untracked,
    conflicted,
    trackedTree,
    untrackedTree,
    trackedCheckState,
    untrackedCheckState,
    stagedPaths,
    checkedCount,
  };
}

interface MutableDir {
  path: string;
  name: string;
  children: (MutableDir | ChangeTreeFileNode)[];
}

export function buildChangeTree(files: readonly UnifiedChangeFile[]): readonly ChangeTreeNode[] {
  const rootChildren: (MutableDir | ChangeTreeFileNode)[] = [];
  const dirMap = new Map<string, MutableDir>();

  const ensureDir = (dirPath: string): MutableDir => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const { dir: parentPath, name } = splitDirAndName(dirPath);
    const node: MutableDir = { path: dirPath, name, children: [] };
    dirMap.set(dirPath, node);
    if (parentPath) {
      ensureDir(parentPath).children.push(node);
    } else {
      rootChildren.push(node);
    }
    return node;
  };

  for (const file of files) {
    const { dir, name } = splitDirAndName(file.path);
    const fileNode: ChangeTreeFileNode = { kind: "file", name, file };
    if (dir) {
      ensureDir(dir).children.push(fileNode);
    } else {
      rootChildren.push(fileNode);
    }
  }

  const finalize = (nodes: (MutableDir | ChangeTreeFileNode)[]): ChangeTreeNode[] => {
    const mapped: ChangeTreeNode[] = nodes.map((node): ChangeTreeNode => {
      if ("kind" in node) return node;
      const curr: MutableDir = node;
      let children = finalize(curr.children);
      let name = curr.name;
      let dirPath = curr.path;

      // Compact single-child directory chains like `src/client/git`.
      while (children.length === 1 && children[0]!.kind === "dir") {
        const onlyDir = children[0]!;
        name = `${name}/${onlyDir.name}`;
        dirPath = onlyDir.path;
        children = [...onlyDir.children];
      }

      const filePaths: string[] = [];
      const childStates: TriCheckState[] = [];
      for (const child of children) {
        if (child.kind === "file") {
          filePaths.push(child.file.path);
          childStates.push(child.file.stagedState);
        } else {
          filePaths.push(...child.filePaths);
          childStates.push(child.checkState);
        }
      }

      return {
        kind: "dir",
        path: dirPath,
        name,
        checkState: combineTriStates(childStates),
        fileCount: filePaths.length,
        filePaths,
        children,
      };
    });

    mapped.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return collator.compare(a.name, b.name);
    });
    return mapped;
  };

  return finalize(rootChildren);
}

export function collectTreeDirKeys(
  nodes: readonly ChangeTreeNode[],
  prefix: string,
  out: string[] = [],
): string[] {
  for (const node of nodes) {
    if (node.kind === "dir") {
      out.push(`${prefix}:${node.path}`);
      collectTreeDirKeys(node.children, prefix, out);
    }
  }
  return out;
}

/**
 * Flatten all working-tree changes across repos in display order (tracked first,
 * then untracked) for prev/next file navigation (`← i/N 个文件 →`).
 */
export function flattenAllChangeTargets(
  repos: readonly GitRepoDescriptor[],
  statusByRepo: Readonly<Record<string, WebGitStatusResult | undefined>>,
  fallbackStatus: WebGitStatusResult | undefined,
): readonly GitDiffTarget[] {
  const targets: GitDiffTarget[] = [];
  const appendStatus = (st: WebGitStatusResult | undefined, repoRoot?: string): void => {
    const model = buildRepoUnifiedChanges(st, repoRoot);
    for (const f of model.tracked) {
      targets.push({ scope: "head", path: f.path, ...(repoRoot ? { repoRoot } : {}) });
    }
    for (const f of model.untracked) {
      targets.push({ scope: "head", path: f.path, ...(repoRoot ? { repoRoot } : {}) });
    }
  };

  if (repos.length > 0) {
    for (const repo of repos) {
      appendStatus(statusByRepo[repo.repoRoot], repo.repoRoot);
    }
  } else {
    appendStatus(fallbackStatus, fallbackStatus?.repoRoot);
  }
  return targets;
}

/**
 * Look up a single file's tri-state staging status in `status` for syncing the
 * right-side Diff header checkbox.
 */
export function lookupFileStagingState(
  status: WebGitStatusResult | undefined,
  path: string,
): TriCheckState {
  if (!status || !status.isGitRepo) return "unchecked";
  const hasStaged = status.staged.some((e) => e.path === path);
  const hasUnstaged = status.unstaged.some((e) => e.path === path);
  if (hasStaged && hasUnstaged) return "partial";
  return hasStaged ? "checked" : "unchecked";
}

/**
 * Format a compact parent-directory hint for flat-list mode, showing at most
 * the last `maxSegments` parent directories (prefixed with `…/` when truncated).
 */
export function formatCompactDirHint(filePath: string, maxSegments = 2): string {
  const slash = filePath.lastIndexOf("/");
  if (slash <= 0) return "";
  const dir = filePath.slice(0, slash);
  const parts = dir.split("/").filter(Boolean);
  if (parts.length <= maxSegments) return parts.join("/");
  return `…/${parts.slice(-maxSegments).join("/")}`;
}

export interface DiffStatBlocks {
  readonly added: number;
  readonly deleted: number;
  readonly neutral: number;
}

/**
 * Compute a 5-slot proportional green/red/neutral diffstat block distribution.
 * Returns all zeros when both `additions` and `deletions` are 0.
 */
export function computeDiffStatBlocks(
  additions: number,
  deletions: number,
  totalSlots = 5,
): DiffStatBlocks {
  const add = Math.max(0, Math.floor(additions));
  const del = Math.max(0, Math.floor(deletions));
  const total = add + del;
  if (total === 0 || totalSlots <= 0) {
    return { added: 0, deleted: 0, neutral: 0 };
  }
  if (total <= totalSlots) {
    return { added: add, deleted: del, neutral: totalSlots - total };
  }
  if (add === 0) {
    return { added: 0, deleted: totalSlots, neutral: 0 };
  }
  if (del === 0) {
    return { added: totalSlots, deleted: 0, neutral: 0 };
  }
  let addedSlots = Math.round((add / total) * totalSlots);
  addedSlots = Math.max(1, Math.min(totalSlots - 1, addedSlots));
  return { added: addedSlots, deleted: totalSlots - addedSlots, neutral: 0 };
}
