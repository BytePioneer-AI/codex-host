/** Cohesive multi-root local workspace path resolution, validation, and discovery helpers. */
import { existsSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  desktopProjectPathKey,
  type GitRepoDescriptor,
  type GitRepoKind,
  type ThreadCatalogReadParams,
  type WebGitReposResult,
} from "@codexhost/shared-contracts";
import { nativeProjectRootOwners } from "./ch-project-groups.ts";
import { expandHomePath } from "./data-paths.ts";
import { RpcError } from "./transport.ts";
import type { WorkspaceView } from "./workspaces.ts";

/** Expand `~` and validate that a local workspace folder path is absolute. */
export function resolveAbsoluteWorkspacePath(path: string): string {
  const expanded = expandHomePath(path);
  if (!isAbsolute(expanded)) {
    throw new RpcError("workspace/invalid-path", `Workspace path must be absolute: ${path}`, {
      path,
    });
  }
  return resolve(expanded);
}

/** Validate, normalize, and deduplicate local workspace source folders. */
export function normalizeLocalRootPaths(
  rawPaths: readonly string[],
  resolveWorkspacePath: (raw: string) => string,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPaths) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new RpcError("workspace/invalid-path", "Choose an existing absolute folder.", {
        path: String(raw ?? ""),
      });
    }
    const absolute = resolveWorkspacePath(raw.trim());
    if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
      throw new RpcError("workspace/invalid-path", `Not a directory: ${absolute}`, { path: raw });
    }
    const key = desktopProjectPathKey(absolute);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(absolute);
  }
  if (result.length === 0) {
    throw new RpcError("workspace/invalid-path", "A workspace requires at least one folder.", {
      path: "",
    });
  }
  return result;
}

/** Find a local Web-owned Workspace containing `path`, optionally preferring single-root matches. */
export function findLocalWorkspaceByRootPath(
  items: readonly WorkspaceView[],
  path: string,
  preferSingleRoot: boolean,
): WorkspaceView | undefined {
  const key = desktopProjectPathKey(path);
  let multiRootMatch: WorkspaceView | undefined;
  for (const item of items) {
    const roots = item.rootPaths?.length ? item.rootPaths : [item.path];
    if (item.path !== path && !roots.some((root) => desktopProjectPathKey(root) === key)) continue;
    if (!preferSingleRoot || roots.length === 1) return item;
    multiRootMatch ??= item;
  }
  return multiRootMatch;
}

/** Apply validated title and/or multi-root folder updates to one local Web-owned Workspace. */
export function applyLocalWorkspacePatch(
  workspace: WorkspaceView,
  patch: { title?: string; rootPaths?: readonly string[] },
  resolveWorkspacePath: (raw: string) => string,
): void {
  if (workspace.remote) {
    throw new RpcError("workspace/invalid-request", "Remote workspaces cannot be edited here.");
  }
  const title = patch.title?.trim();
  if (title === "") {
    throw new RpcError("workspace/invalid-request", "Workspace name cannot be empty.");
  }
  const normalized =
    patch.rootPaths === undefined
      ? undefined
      : normalizeLocalRootPaths(patch.rootPaths, resolveWorkspacePath);

  if (title !== undefined) workspace.title = title;
  if (normalized !== undefined) {
    workspace.path = normalized[0]!;
    if (normalized.length > 1) workspace.rootPaths = normalized;
    else delete workspace.rootPaths;
  }
  workspace.origin = "web";
}

/** Return ordered source folder paths for one Workspace (`[path]` for single-root Workspaces). */
export function orderedWorkspaceRootPaths(
  workspace: WorkspaceView | undefined,
  nativeRoots: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!workspace) return [];
  if (workspace.projectId) {
    const native = nativeRoots.get(workspace.projectId);
    if (native && native.length > 0) return [...native];
  }
  if (workspace.rootPaths && workspace.rootPaths.length > 0) return [...workspace.rootPaths];
  return workspace.path ? [workspace.path] : [];
}

/** Deduplicate ordered workspace roots while keeping `primary` first (e.g. worktree `cwd`). */
export function mergeWorkspaceRoots(
  primary: string | undefined,
  extra: readonly string[],
): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    if (!candidate) return;
    const key = desktopProjectPathKey(resolve(candidate));
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(candidate);
  };
  add(primary);
  for (const root of extra) add(root);
  return roots;
}

export interface WorkspaceRootLookup {
  byProjectId(projectId: string): WorkspaceView | undefined;
  ownerOf(sessionId: string): WorkspaceView | undefined;
  byPath(path: string): WorkspaceView | undefined;
  rootPathsOf(workspaceId: string): string[];
}

/** Resolve ordered local source folders for one Session, draft, or `cwd`/`projectId` pair. */
export function resolveSessionWorkspaceRoots(
  workspaces: WorkspaceRootLookup,
  primary: string | undefined,
  projectId: string | null | undefined,
  sessionId?: string,
): string[] {
  const owner =
    (projectId ? workspaces.byProjectId(projectId) : undefined) ??
    (sessionId ? workspaces.ownerOf(sessionId) : undefined) ??
    (primary ? workspaces.byPath(resolve(primary)) : undefined);
  return mergeWorkspaceRoots(primary, owner ? workspaces.rootPathsOf(owner.workspaceId) : []);
}

export interface DiscoveredRepoCandidate {
  repoRoot: string;
  kind: GitRepoKind;
  removable: boolean;
}

/** Scan additional source folders of a multi-root workspace for Git repositories. */
export async function collectExtraWorkspaceGitRepos(options: {
  workspaceRoot: string;
  extraRoots: readonly string[];
  candidates: Map<string, DiscoveredRepoCandidate>;
  maxRepos: number;
  signal?: AbortSignal | undefined;
  resolveTopLevel: (dir: string, signal?: AbortSignal | undefined) => Promise<string | undefined>;
  scanShallowSubrepos: (
    dir: string,
    candidates: Map<string, DiscoveredRepoCandidate>,
    signal?: AbortSignal | undefined,
  ) => Promise<unknown>;
}): Promise<void> {
  const { workspaceRoot, extraRoots, candidates, maxRepos, signal } = options;
  for (const extraRoot of extraRoots) {
    if (candidates.size >= maxRepos) break;
    if (!extraRoot || extraRoot === workspaceRoot) continue;
    let canonicalExtra: string;
    try {
      const info = await stat(extraRoot);
      if (!info.isDirectory()) continue;
      canonicalExtra = await realpath(extraRoot);
    } catch {
      continue;
    }
    if (canonicalExtra === workspaceRoot) continue;
    const topLevel = await options.resolveTopLevel(canonicalExtra, signal);
    if (topLevel) {
      if (!candidates.has(topLevel)) {
        candidates.set(topLevel, { repoRoot: topLevel, kind: "subrepo", removable: false });
      }
    } else {
      await options.scanShallowSubrepos(canonicalExtra, candidates, signal);
    }
  }
}

/** Find a native Codex project matching an exact absolute root path (single-root preferred). */
export function findNativeWorkspaceByExactPath(
  nativeWorkspaces: readonly WorkspaceView[],
  nativeRoots: ReadonlyMap<string, readonly string[]>,
  path: string,
): WorkspaceView | undefined {
  if (!isAbsolute(path)) return undefined;
  const absolute = resolve(path);
  let multiRootMatch: WorkspaceView | undefined;
  for (const item of nativeWorkspaces) {
    if (!item.projectId) continue;
    const roots = nativeRoots.get(item.projectId);
    if (!roots?.some((root) => isAbsolute(root) && resolve(root) === absolute)) continue;
    if (roots.length === 1) return item;
    multiRootMatch ??= item;
  }
  return multiRootMatch;
}

/** Find a native Codex project owning `path` via precomputed root owners or fallback map. */
export function findNativeWorkspaceByPath(
  nativeWorkspaces: readonly WorkspaceView[],
  nativeRoots: ReadonlyMap<string, readonly string[]>,
  nativeRootOwners: ReadonlyMap<string, { projectId: string }>,
  byProjectId: (projectId: string) => WorkspaceView | undefined,
  path: string,
): WorkspaceView | undefined {
  const key = desktopProjectPathKey(path);
  const owner = nativeRootOwners.get(key);
  if (owner) return byProjectId(owner.projectId);
  if (nativeRootOwners.size > 0) return undefined;
  const fallback = nativeProjectRootOwners(
    nativeWorkspaces.flatMap((item) =>
      item.projectId
        ? [
            {
              id: item.projectId,
              name: item.title,
              rootPaths: [...(nativeRoots.get(item.projectId) ?? [])],
            },
          ]
        : [],
    ),
  ).get(key);
  return fallback ? byProjectId(fallback.projectId) : undefined;
}

/** Return `{ runtimeWorkspaceRoots }` when a workspace has multiple source folders. */
export function runtimeWorkspaceRootsSpread(roots: readonly string[]): {
  runtimeWorkspaceRoots?: readonly string[];
} {
  return roots.length > 1 ? { runtimeWorkspaceRoots: roots } : {};
}

/** Extract the started Turn ID from an official or external `turn/start` response payload. */
export function extractStartedTurnId(startedRaw: unknown): string | undefined {
  if (typeof startedRaw !== "object" || startedRaw === null) return undefined;
  const rec = startedRaw as Record<string, unknown>;
  const turn =
    typeof rec.turn === "object" && rec.turn !== null
      ? (rec.turn as Record<string, unknown>)
      : undefined;
  if (typeof turn?.id === "string" && turn.id.length > 0) return turn.id;
  if (typeof rec.turnId === "string" && rec.turnId.length > 0) return rec.turnId;
  return undefined;
}

export interface DiscoveredRepoEntry extends DiscoveredRepoCandidate {
  branch?: string;
  headSha?: string;
  detached?: boolean;
  isMainWorktree?: boolean;
}

/** Format, disambiguate, and sort discovered Git repository descriptors for one workspace. */
export function formatDiscoveredGitRepos(
  list: readonly DiscoveredRepoEntry[],
  workspaceRoot: string,
  formatDisplayPath: (
    repoRoot: string,
    workspaceRoot: string,
  ) => { name: string; displayPath: string },
  priority: Readonly<Record<GitRepoKind, number>>,
): WebGitReposResult {
  const preliminary = list.map((item) => {
    const formatted = formatDisplayPath(item.repoRoot, workspaceRoot);
    return { item, name: formatted.name, displayPath: formatted.displayPath };
  });
  const nameCounts = new Map<string, number>();
  for (const entry of preliminary) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  const repos: GitRepoDescriptor[] = preliminary.map(({ item, name, displayPath }) => {
    let finalName = name;
    if ((nameCounts.get(name) ?? 0) > 1 && !name.includes("/")) {
      const parentName = basename(dirname(item.repoRoot));
      if (parentName) finalName = `${parentName}/${name}`;
    }
    return {
      repoRoot: item.repoRoot,
      name: finalName,
      displayPath,
      kind: item.kind,
      ...(item.branch ? { branch: item.branch } : {}),
      ...(item.detached === undefined ? {} : { detached: item.detached }),
      ...(item.headSha ? { headSha: item.headSha } : {}),
      ...(item.isMainWorktree === undefined ? {} : { isMainWorktree: item.isMainWorktree }),
      canWrite: true,
      removable: item.removable,
    };
  });
  repos.sort((a, b) => priority[a.kind] - priority[b.kind] || a.name.localeCompare(b.name));
  const defaultRepoRoot = repos[0]?.repoRoot;
  return { workspaceRoot, repos, ...(defaultRepoRoot ? { defaultRepoRoot } : {}) };
}

/** Build the Thread catalog scope for one local Workspace, excluding nested local Workspaces. */
export function buildWorkspaceCatalogScope(
  local: readonly WorkspaceView[],
  workspaceId: string,
  legacyAssignments: Readonly<Record<string, string>>,
  nativeRootOwners: ReadonlyMap<string, { projectId: string; path: string }>,
): ThreadCatalogReadParams["scope"] {
  const workspace = local.find((item) => item.workspaceId === workspaceId);
  if (!workspace) return undefined;
  if (workspace.projectId) {
    return {
      projectId: workspace.projectId,
      legacyThreadIds: Object.keys(legacyAssignments)
        .filter((id) => legacyAssignments[id] === workspace.projectId)
        .slice(0, 1024),
      rootPaths: [...nativeRootOwners.values()]
        .filter((root) => root.projectId === workspace.projectId)
        .slice(0, 1024)
        .map((root) => root.path),
    };
  }
  const excludeCwds = local.flatMap((item) => {
    const nested = relative(workspace.path, item.path);
    return nested !== "" && !isAbsolute(nested) && nested !== ".." && !nested.startsWith(`..${sep}`)
      ? [item.path]
      : [];
  });
  return { cwd: workspace.path, excludeCwds: excludeCwds.slice(0, 1_024) };
}

/** Remember a successfully submitted Turn's Harness on its owning local project (if any). */
export function rememberAcceptedTurnHarness(options: {
  row?: { workspaceKind?: string | undefined; projectId?: string | null | undefined } | undefined;
  threadId: string;
  harnessId: string;
  workspaces: {
    usesNativeProjects: boolean;
    byProjectId(projectId: string): WorkspaceView | undefined;
    ownerOf(threadId: string): WorkspaceView | undefined;
    rememberHarness(workspaceId: string, harnessId: string): void;
  };
  onError: (message: string) => void;
}): void {
  const { row, threadId, harnessId, workspaces, onError } = options;
  const project =
    row?.workspaceKind === "projectless"
      ? undefined
      : ((workspaces.usesNativeProjects && row?.projectId
          ? workspaces.byProjectId(row.projectId)
          : undefined) ?? workspaces.ownerOf(threadId));
  if (!project) return;
  try {
    workspaces.rememberHarness(project.workspaceId, harnessId);
  } catch {
    // Sending already succeeded; a preference failure must not invite a duplicate send.
    onError("The project's last Harness could not be saved.");
  }
}
