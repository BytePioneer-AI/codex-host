/** Pure hierarchical directory tree builder and keyboard adjacency helpers for Project Knowledge Book view. */
import type { ArtifactKind, ArtifactSummary } from "@codexhost/shared-contracts/artifacts";
import { projectShortName } from "../session-binding.ts";

export const PROJECT_BOOK_ALL_KEY = "__all__" as const;
export const PROJECT_BOOK_UNLINKED_KEY = "__unlinked__" as const;

const KIND_ORDER: readonly ArtifactKind[] = ["document", "diagram", "web", "data", "image"];

export type ProjectBookFolderKind = "project" | "folder" | "category";

export interface ProjectBookFolderNode {
  readonly type: "folder";
  readonly id: string;
  readonly folderKind: ProjectBookFolderKind;
  readonly name: string;
  readonly subtitle?: string | undefined;
  readonly count: number;
  readonly children: readonly ProjectBookTreeNode[];
}

export interface ProjectBookArtifactNode {
  readonly type: "artifact";
  readonly id: string;
  readonly artifact: ArtifactSummary;
  readonly displayPath?: string | undefined;
}

export type ProjectBookTreeNode = ProjectBookFolderNode | ProjectBookArtifactNode;

export interface ProjectBookProjectOption {
  readonly key: string;
  readonly label: string;
  readonly subtitle?: string | undefined;
  readonly count: number;
  readonly isUnlinked?: boolean | undefined;
}

export interface BuildProjectBookTreeOptions {
  readonly projectKey: string;
  readonly query?: string | undefined;
  readonly kindLabels: Record<ArtifactKind, string>;
  readonly unlinkedProjectLabel?: string | undefined;
}

export interface ProjectBookTreeModel {
  readonly projectKey: string;
  readonly nodes: readonly ProjectBookTreeNode[];
  readonly flatOrder: readonly ArtifactSummary[];
  readonly totalCount: number;
  readonly projects: readonly ProjectBookProjectOption[];
}

interface MutableFolderTrie {
  readonly name: string;
  readonly fullPath: string;
  readonly folders: Map<string, MutableFolderTrie>;
  readonly artifacts: { readonly artifact: ArtifactSummary; readonly displayPath: string }[];
}

/** Normalize a workspace project path into a stable book project key. */
export function normalizeBookProjectKey(projectPath: string | null | undefined): string {
  const trimmed = projectPath?.trim() ?? "";
  if (trimmed.length === 0) return PROJECT_BOOK_UNLINKED_KEY;
  const stripped = trimmed.replace(/[\\/]+$/u, "");
  return stripped.length > 0 ? stripped : trimmed;
}

function normalizeSyncPath(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const normalized = rawPath
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/^\/+|\/+$/gu, "");
  if (normalized.length === 0) return null;
  const segments = normalized
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..");
  return segments.length > 0 ? segments.join("/") : null;
}

function matchesBookQuery(item: ArtifactSummary, needle: string): boolean {
  if (needle.length === 0) return true;
  if (item.title.toLowerCase().includes(needle)) return true;
  if (item.excerpt.toLowerCase().includes(needle)) return true;
  if (item.workspaceSyncPath && item.workspaceSyncPath.toLowerCase().includes(needle)) return true;
  return false;
}

function createFolderTrie(name: string, fullPath: string): MutableFolderTrie {
  return {
    name,
    fullPath,
    folders: new Map(),
    artifacts: [],
  };
}

function finalizeFolderTrie(
  trie: MutableFolderTrie,
  idPrefix: string,
): { readonly nodes: readonly ProjectBookTreeNode[]; readonly count: number } {
  const folderEntries = [...trie.folders.values()].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );
  const nodes: ProjectBookTreeNode[] = [];
  let total = 0;

  for (const childTrie of folderEntries) {
    const resolved = finalizeFolderTrie(childTrie, idPrefix);
    if (resolved.count === 0) continue;
    total += resolved.count;
    nodes.push({
      type: "folder",
      id: `${idPrefix}:dir:${childTrie.fullPath}`,
      folderKind: "folder",
      name: childTrie.name,
      count: resolved.count,
      children: resolved.nodes,
    });
  }

  const sortedArtifacts = [...trie.artifacts].sort(
    (a, b) =>
      a.displayPath.localeCompare(b.displayPath, undefined, { sensitivity: "base" }) ||
      a.artifact.title.localeCompare(b.artifact.title, undefined, { sensitivity: "base" }),
  );

  for (const entry of sortedArtifacts) {
    total += 1;
    nodes.push({
      type: "artifact",
      id: `artifact:${entry.artifact.id}`,
      artifact: entry.artifact,
      displayPath: entry.displayPath,
    });
  }

  return { nodes, count: total };
}

function buildProjectSubtree(
  projectItems: readonly ArtifactSummary[],
  idPrefix: string,
  kindLabels: Record<ArtifactKind, string>,
): readonly ProjectBookTreeNode[] {
  const rootTrie = createFolderTrie("", "");
  const unsyncedByKind = new Map<ArtifactKind, ArtifactSummary[]>();

  for (const item of projectItems) {
    const syncPath = normalizeSyncPath(item.workspaceSyncPath);
    if (syncPath !== null) {
      const segments = syncPath.split("/");
      const dirSegments = segments.slice(0, -1);
      let cursor = rootTrie;
      let builtPath = "";
      for (const segment of dirSegments) {
        builtPath = builtPath.length > 0 ? `${builtPath}/${segment}` : segment;
        let child = cursor.folders.get(segment);
        if (child === undefined) {
          child = createFolderTrie(segment, builtPath);
          cursor.folders.set(segment, child);
        }
        cursor = child;
      }
      cursor.artifacts.push({ artifact: item, displayPath: syncPath });
      continue;
    }

    const bucket = unsyncedByKind.get(item.kind);
    if (bucket !== undefined) bucket.push(item);
    else unsyncedByKind.set(item.kind, [item]);
  }

  const nodes: ProjectBookTreeNode[] = [...finalizeFolderTrie(rootTrie, idPrefix).nodes];

  for (const kind of KIND_ORDER) {
    const kindItems = unsyncedByKind.get(kind);
    if (kindItems === undefined || kindItems.length === 0) continue;
    nodes.push({
      type: "folder",
      id: `${idPrefix}:kind:${kind}`,
      folderKind: "category",
      name: kindLabels[kind],
      count: kindItems.length,
      children: kindItems.map((artifact) => ({
        type: "artifact",
        id: `artifact:${artifact.id}`,
        artifact,
      })),
    });
  }

  return nodes;
}

function collectFlatOrder(nodes: readonly ProjectBookTreeNode[], out: ArtifactSummary[]): void {
  for (const node of nodes) {
    if (node.type === "artifact") {
      out.push(node.artifact);
    } else {
      collectFlatOrder(node.children, out);
    }
  }
}

function buildProjectOptions(
  items: readonly ArtifactSummary[],
  unlinkedLabel: string,
): readonly ProjectBookProjectOption[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = normalizeBookProjectKey(item.projectPath);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const linked: ProjectBookProjectOption[] = [];
  let unlinkedCount = 0;

  for (const [key, count] of counts) {
    if (key === PROJECT_BOOK_UNLINKED_KEY) {
      unlinkedCount = count;
      continue;
    }
    linked.push({
      key,
      label: projectShortName(key) ?? key,
      subtitle: key,
      count,
    });
  }

  if (unlinkedCount > 0) {
    linked.push({
      key: PROJECT_BOOK_UNLINKED_KEY,
      label: unlinkedLabel,
      count: unlinkedCount,
      isUnlinked: true,
    });
  }

  return linked;
}

/**
 * Build a hierarchical Project Knowledge Book tree from library artifacts.
 * Synced artifacts (`workspaceSyncPath`) form nested folder nodes; unsynced artifacts
 * group cleanly by kind without empty categories.
 */
export function buildProjectBookTree(
  items: readonly ArtifactSummary[],
  options: BuildProjectBookTreeOptions,
): ProjectBookTreeModel {
  const unlinkedLabel = options.unlinkedProjectLabel ?? "No project";
  const projects = buildProjectOptions(items, unlinkedLabel);
  const rawProjectKey = options.projectKey.trim();
  const normalizedTargetKey =
    rawProjectKey.length === 0 || rawProjectKey === PROJECT_BOOK_ALL_KEY
      ? PROJECT_BOOK_ALL_KEY
      : rawProjectKey === PROJECT_BOOK_UNLINKED_KEY
        ? PROJECT_BOOK_UNLINKED_KEY
        : normalizeBookProjectKey(rawProjectKey);
  const needle = options.query?.trim().toLowerCase() ?? "";

  const scopedItems = items.filter((item) => {
    if (
      normalizedTargetKey !== PROJECT_BOOK_ALL_KEY &&
      normalizeBookProjectKey(item.projectPath) !== normalizedTargetKey
    ) {
      return false;
    }
    return matchesBookQuery(item, needle);
  });

  let nodes: readonly ProjectBookTreeNode[];

  if (normalizedTargetKey === PROJECT_BOOK_ALL_KEY) {
    const grouped = new Map<string, ArtifactSummary[]>();
    for (const item of scopedItems) {
      const key = normalizeBookProjectKey(item.projectPath);
      const bucket = grouped.get(key);
      if (bucket !== undefined) bucket.push(item);
      else grouped.set(key, [item]);
    }

    const projectFolders: ProjectBookFolderNode[] = [];
    let unlinkedItems: ArtifactSummary[] | undefined;

    for (const [key, groupItems] of grouped) {
      if (key === PROJECT_BOOK_UNLINKED_KEY) {
        unlinkedItems = groupItems;
        continue;
      }
      const children = buildProjectSubtree(groupItems, `project:${key}`, options.kindLabels);
      projectFolders.push({
        type: "folder",
        id: `project:${key}`,
        folderKind: "project",
        name: projectShortName(key) ?? key,
        subtitle: key,
        count: groupItems.length,
        children,
      });
    }

    if (unlinkedItems !== undefined && unlinkedItems.length > 0) {
      const children = buildProjectSubtree(
        unlinkedItems,
        `project:${PROJECT_BOOK_UNLINKED_KEY}`,
        options.kindLabels,
      );
      projectFolders.push({
        type: "folder",
        id: `project:${PROJECT_BOOK_UNLINKED_KEY}`,
        folderKind: "project",
        name: unlinkedLabel,
        count: unlinkedItems.length,
        children,
      });
    }

    nodes = projectFolders;
  } else {
    nodes = buildProjectSubtree(scopedItems, `project:${normalizedTargetKey}`, options.kindLabels);
  }

  const flatOrder: ArtifactSummary[] = [];
  collectFlatOrder(nodes, flatOrder);

  return {
    projectKey: normalizedTargetKey,
    nodes,
    flatOrder,
    totalCount: flatOrder.length,
    projects,
  };
}

/** Resolve the previous (`-1`) or next (`1`) artifact in the book's flattened reading order. */
export function resolveAdjacentBookArtifact(
  flatOrder: readonly ArtifactSummary[],
  activeId: string | null,
  delta: -1 | 1,
): ArtifactSummary | null {
  if (flatOrder.length === 0) return null;
  if (activeId === null) {
    return delta === 1 ? (flatOrder[0] ?? null) : (flatOrder[flatOrder.length - 1] ?? null);
  }
  const index = flatOrder.findIndex((item) => item.id === activeId);
  if (index === -1) {
    return delta === 1 ? (flatOrder[0] ?? null) : (flatOrder[flatOrder.length - 1] ?? null);
  }
  const targetIndex = index + delta;
  if (targetIndex < 0 || targetIndex >= flatOrder.length) return null;
  return flatOrder[targetIndex] ?? null;
}

/** Return ancestor folder IDs containing `artifactId` so collapsed branches can expand automatically. */
export function findBookAncestorFolderIds(
  nodes: readonly ProjectBookTreeNode[],
  artifactId: string,
): readonly string[] {
  const path: string[] = [];

  function walk(branch: readonly ProjectBookTreeNode[]): boolean {
    for (const node of branch) {
      if (node.type === "artifact") {
        if (node.artifact.id === artifactId) return true;
        continue;
      }
      path.push(node.id);
      if (walk(node.children)) return true;
      path.pop();
    }
    return false;
  }

  return walk(nodes) ? path : [];
}
