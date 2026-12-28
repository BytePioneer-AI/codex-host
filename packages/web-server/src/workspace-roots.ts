/** Cohesive multi-root local workspace path resolution, validation, and discovery helpers. */
import { existsSync, statSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  MAX_WORKSPACE_ROOT_PATHS,
  desktopProjectPathKey,
  workspaceRootPathKey,
  type GitRepoDescriptor,
  type GitRepoKind,
  type ThreadCatalogReadParams,
  type WebGitReposResult,
} from "@codexhost/shared-contracts";
import {
  insideProjectFolder,
  nativeProjectRootOwners,
  projectGroupRoot,
} from "./ch-project-groups.ts";
import type { ChProjectSnapshot } from "./ch-host-client.ts";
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

/** Fail stale directory edits at the commit boundary, not before awaited lookups. */
export function assertWorkspaceRootRevision(
  expected: readonly string[] | undefined,
  current: readonly string[],
): void {
  if (
    expected &&
    (expected.length !== current.length ||
      expected.some((path, i) => workspaceRootPathKey(path) !== workspaceRootPathKey(current[i]!)))
  ) {
    throw new RpcError(
      "workspace/conflict",
      "Workspace folders changed. Reopen workspace settings.",
    );
  }
}

/** Filesystem-backed identity for an existing local directory (distinguishes case-sensitive volumes). */
export function localRootIdentityKey(
  absolute: string,
  info: { readonly dev: bigint; readonly ino: bigint },
): string {
  if (process.platform !== "win32" && info.ino > 0n) {
    return `fs:${info.dev.toString()}:${info.ino.toString()}`;
  }
  return workspaceRootPathKey(absolute);
}

/** Validate, normalize, and deduplicate local workspace source folders. */
export function normalizeLocalRootPaths(
  rawPaths: readonly string[],
  resolveWorkspacePath: (raw: string) => string,
): string[] {
  const result: string[] = [];
  const seenLexical = new Set<string>();
  const seenFs = new Set<string>();
  for (const raw of rawPaths) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new RpcError("workspace/invalid-path", "Choose an existing absolute folder.", {
        path: String(raw ?? ""),
      });
    }
    const absolute = resolveWorkspacePath(raw.trim());
    if (!existsSync(absolute)) {
      throw new RpcError("workspace/invalid-path", `Not a directory: ${absolute}`, { path: raw });
    }
    const info = statSync(absolute, { bigint: true });
    if (!info.isDirectory()) {
      throw new RpcError("workspace/invalid-path", `Not a directory: ${absolute}`, { path: raw });
    }
    const lexicalKey = workspaceRootPathKey(absolute);
    const fsKey = localRootIdentityKey(absolute, info);
    if (seenLexical.has(lexicalKey) || seenFs.has(fsKey)) continue;
    seenLexical.add(lexicalKey);
    seenFs.add(fsKey);
    result.push(absolute);
    if (result.length > MAX_WORKSPACE_ROOT_PATHS) {
      throw new RpcError(
        "workspace/invalid-path",
        `A workspace can include at most ${MAX_WORKSPACE_ROOT_PATHS} source folders.`,
        { path: raw },
      );
    }
  }
  if (result.length === 0) {
    throw new RpcError("workspace/invalid-path", "A workspace requires at least one folder.", {
      path: "",
    });
  }
  return result;
}

/** Return the ordered source folders configured on a local Web-owned Workspace. */
export function localWorkspaceRootPaths(
  workspace: Pick<WorkspaceView, "path" | "rootPaths">,
): readonly string[] {
  return workspace.rootPaths?.length ? workspace.rootPaths : [workspace.path];
}

/** Whether `candidate` matches any source folder configured on `workspace`. */
export function localWorkspaceHasRoot(
  workspace: Pick<WorkspaceView, "path" | "rootPaths">,
  candidate: string | undefined,
): boolean {
  if (!candidate) return false;
  const key = workspaceRootPathKey(candidate);
  return localWorkspaceRootPaths(workspace).some((root) => workspaceRootPathKey(root) === key);
}

/**
 * Index local Web-owned Workspaces across all configured roots with ownership priority:
 * dedicated single-root primary (2) > multi-root primary (1) > multi-root secondary (0).
 */
export function createLocalWorkspaceRootIndex(items: readonly WorkspaceView[]) {
  const owners = new Map<string, { workspace: WorkspaceView; priority: number }>();
  const register = (workspace: WorkspaceView): void => {
    const roots = localWorkspaceRootPaths(workspace);
    for (let index = 0; index < roots.length; index += 1) {
      const key = workspaceRootPathKey(roots[index]!);
      const priority = roots.length === 1 ? 2 : index === 0 ? 1 : 0;
      const existing = owners.get(key);
      if (!existing || priority > existing.priority) {
        owners.set(key, { workspace, priority });
      }
    }
  };
  for (const item of items) register(item);
  return {
    get: (path: string): WorkspaceView | undefined =>
      owners.get(workspaceRootPathKey(path))?.workspace,
    register,
  };
}

/** Order synced Workspaces with Desktop project roots first without duplicating multi-root entries. */
export function orderSyncedLocalWorkspaces(
  roots: readonly { readonly path: string }[],
  items: readonly WorkspaceView[],
  findByPath: (path: string) => WorkspaceView | undefined,
): WorkspaceView[] {
  const seen = new Set<string>();
  const ordered: WorkspaceView[] = [];
  const push = (workspace: WorkspaceView | undefined): void => {
    if (!workspace || seen.has(workspace.workspaceId)) return;
    seen.add(workspace.workspaceId);
    ordered.push(workspace);
  };
  for (const root of roots) push(findByPath(root.path));
  for (const item of items) push(item);
  return ordered;
}

/** Find a local Web-owned Workspace containing `path`, optionally preferring single-root matches. */
export function findLocalWorkspaceByRootPath(
  items: readonly WorkspaceView[],
  path: string,
  preferSingleRoot: boolean,
): WorkspaceView | undefined {
  const key = workspaceRootPathKey(path);
  let multiRootMatch: WorkspaceView | undefined;
  for (const item of items) {
    const roots = localWorkspaceRootPaths(item);
    if (item.path !== path && !roots.some((root) => workspaceRootPathKey(root) === key)) continue;
    if (!preferSingleRoot || roots.length === 1) return item;
    multiRootMatch ??= item;
  }
  return multiRootMatch;
}

/** Validate, normalize, and deduplicate local workspace source folders asynchronously (for native projects). */
export async function normalizeAsyncLocalRootPaths(rawPaths: readonly string[]): Promise<string[]> {
  const normalized: string[] = [];
  const seenLexical = new Set<string>();
  const seenFs = new Set<string>();
  for (const raw of rawPaths) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new RpcError("workspace/invalid-path", "Choose an existing absolute folder.", {
        path: String(raw ?? ""),
      });
    }
    const expanded = expandHomePath(raw.trim());
    const info = isAbsolute(expanded)
      ? await stat(expanded, { bigint: true }).catch(() => undefined)
      : undefined;
    if (!info?.isDirectory()) {
      throw new RpcError("workspace/invalid-path", "Choose an existing absolute folder.", {
        path: raw,
      });
    }
    const absolute = resolve(expanded);
    const lexicalKey = workspaceRootPathKey(absolute);
    const fsKey = localRootIdentityKey(absolute, info);
    if (seenLexical.has(lexicalKey) || seenFs.has(fsKey)) continue;
    seenLexical.add(lexicalKey);
    seenFs.add(fsKey);
    normalized.push(absolute);
    if (normalized.length > MAX_WORKSPACE_ROOT_PATHS) {
      throw new RpcError(
        "workspace/invalid-path",
        `A workspace can include at most ${MAX_WORKSPACE_ROOT_PATHS} source folders.`,
        { path: raw },
      );
    }
  }
  if (normalized.length === 0) {
    throw new RpcError("workspace/invalid-path", "A workspace requires at least one folder.", {
      path: "",
    });
  }
  return normalized;
}

/** Apply a local Workspace patch with automatic in-memory rollback if persistence fails. */
export function patchLocalWorkspaceAtomically(
  workspace: WorkspaceView,
  patch: { title?: string; rootPaths?: readonly string[] },
  resolveWorkspacePath: (raw: string) => string,
  commit: (workspace: WorkspaceView) => void,
): void {
  const snapshot = {
    title: workspace.title,
    path: workspace.path,
    rootPaths: workspace.rootPaths ? [...workspace.rootPaths] : undefined,
    origin: workspace.origin,
    updatedAt: workspace.updatedAt,
  };
  try {
    applyLocalWorkspacePatch(workspace, patch, resolveWorkspacePath);
    commit(workspace);
  } catch (error) {
    workspace.title = snapshot.title;
    workspace.path = snapshot.path;
    if (snapshot.rootPaths) workspace.rootPaths = snapshot.rootPaths;
    else delete workspace.rootPaths;
    if (snapshot.origin !== undefined) workspace.origin = snapshot.origin;
    else delete workspace.origin;
    workspace.updatedAt = snapshot.updatedAt;
    throw error;
  }
}

export const NATIVE_PROJECT_WORKSPACE_PREFIX = "codex-project:";

export function nativeProjectWorkspaceId(projectId: string): string {
  return `${NATIVE_PROJECT_WORKSPACE_PREFIX}${projectId}`;
}

export function insertSessionId(
  ids: readonly string[],
  sessionId: string,
  beforeId?: string,
): string[] {
  const rest = ids.filter((id) => id !== sessionId);
  const index = beforeId === undefined ? rest.length : rest.indexOf(beforeId);
  rest.splice(index < 0 ? rest.length : index, 0, sessionId);
  return rest;
}

/** Resolve the Web workspace state filename for a Codex profile scope, or `null` when unconfirmed. */
export function workspaceStateFile(scope?: string): string | null {
  if (scope === undefined || scope === "shared") return "workspaces.json";
  return /^[0-9a-f]{32}$/u.test(scope) ? `workspace-profiles/${scope}/workspaces.json` : null;
}

/** Validate inputs and build the canonical path/rootPaths/title for creating a local Web Workspace. */
export function resolveLocalWorkspaceCreateSpec(options: {
  path: string;
  referenceOnly: boolean;
  title?: string | undefined;
  rootPaths?: readonly string[] | undefined;
  existingItems: readonly WorkspaceView[];
  resolveWorkspacePath: (raw: string) => string;
}): { absolute: string; rootPaths?: string[]; title: string; singleRoot: boolean } {
  const { path, referenceOnly, title, rootPaths, existingItems, resolveWorkspacePath } = options;
  const normalizedRoots =
    !referenceOnly && rootPaths?.length
      ? normalizeLocalRootPaths(rootPaths, resolveWorkspacePath)
      : undefined;
  const absolute = normalizedRoots ? normalizedRoots[0]! : resolveWorkspacePath(path);
  if (
    !referenceOnly &&
    !normalizedRoots &&
    (!existsSync(absolute) || !statSync(absolute).isDirectory())
  ) {
    throw new RpcError("workspace/invalid-path", `Not a directory: ${absolute}`, { path });
  }
  const customTitle = title?.trim();
  if (title !== undefined && !customTitle) {
    throw new RpcError("workspace/invalid-request", "Workspace name cannot be empty.");
  }
  if (
    customTitle &&
    existingItems.some(
      (item) => !item.remote && item.title === customTitle && item.path !== absolute,
    )
  ) {
    throw new RpcError(
      "workspace/name-conflict",
      `Workspace name '${customTitle}' is already in use.`,
      {
        name: customTitle,
      },
    );
  }
  const singleRoot = !normalizedRoots || normalizedRoots.length === 1;
  return {
    absolute,
    ...(!singleRoot && normalizedRoots ? { rootPaths: normalizedRoots } : {}),
    title: customTitle || basename(absolute) || absolute,
    singleRoot,
  };
}

/** Project visible local Web-owned Workspaces with multi-root reference membership. */
export function projectVisibleLocalWorkspaces(
  items: readonly WorkspaceView[],
  references: ReadonlyMap<string, string | undefined>,
  referenceProjectRoots: ReadonlySet<string>,
  referenceProjectless: ReadonlySet<string>,
): WorkspaceView[] {
  const allowedRoots = new Set(
    [...references.values()].filter((path): path is string => path !== undefined),
  );
  return items
    .filter((workspace) => {
      const legacyReference =
        workspace.origin === undefined &&
        workspace.sessionIds.length > 0 &&
        workspace.sessionIds.some((id) => references.has(id)) &&
        workspace.sessionIds.every((id) => references.has(id) || id.startsWith("draft-"));
      return (
        workspace.origin === "web" ||
        !(workspace.origin === "codexhost" || legacyReference) ||
        localWorkspaceRootPaths(workspace).some(
          (root) => allowedRoots.has(root) || referenceProjectRoots.has(root),
        )
      );
    })
    .map((workspace) => ({
      ...workspace,
      sessionIds: workspace.sessionIds.filter(
        (id) =>
          !references.has(id) ||
          localWorkspaceHasRoot(workspace, references.get(id)) ||
          (workspace.origin === "web" &&
            references.get(id) === undefined &&
            !referenceProjectless.has(id)),
      ),
    }));
}

/** Parse optional multi-root and title fields from a `workspace/create` RPC payload. */
export function parseWorkspaceCreateRequest(req: {
  path?: string;
  title?: string;
  rootPaths?: readonly string[];
}): { primary: string; options?: { title?: string; rootPaths?: readonly string[] } } {
  const rootPaths =
    Array.isArray(req.rootPaths) && req.rootPaths.length > 0 ? req.rootPaths : undefined;
  const primary = req.path ?? rootPaths?.[0] ?? "";
  if (req.title === undefined && !rootPaths) return { primary };
  return {
    primary,
    options: {
      ...(req.title !== undefined ? { title: req.title } : {}),
      ...(rootPaths ? { rootPaths } : {}),
    },
  };
}

/** Store a bounded TTL entry in the Git allowed-repo cache after pruning expired entries. */
export function putBoundedTtlCache<T>(
  cache: Map<string, { readonly expiresAt: number; readonly roots: T }>,
  key: string,
  roots: T,
  maxEntries: number,
  ttlMs: number,
): void {
  const now = Date.now();
  cache.delete(key);
  for (const [entryKey, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(entryKey);
  }
  while (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
  cache.set(key, { expiresAt: now + ttlMs, roots });
}

/** Clear all cached Git repository permissions and in-flight discoveries for one session. */
export function clearSessionPrefixedCaches(
  sessionId: string,
  ...maps: Map<string, unknown>[]
): void {
  const prefix = `${sessionId}\0`;
  for (const map of maps) {
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }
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
    const key = workspaceRootPathKey(resolve(candidate));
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
    if (topLevel === canonicalExtra && !candidates.has(topLevel)) {
      candidates.set(topLevel, { repoRoot: topLevel, kind: "subrepo", removable: false });
    }
    if (candidates.size < maxRepos) {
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

/**
 * Return `{ runtimeWorkspaceRoots }` for `turn/start`:
 * Codex receives roots only for multi-root workspaces (preserving single-root payload shape),
 * while External Threads receive all configured roots so shrinking `[A, B]` -> `[A]` clears stale metadata.
 */
export function turnStartWorkspaceRootsSpread(
  owner: "codex" | "external",
  roots: readonly string[],
): { runtimeWorkspaceRoots?: readonly string[] } {
  if (owner === "external") return roots.length > 0 ? { runtimeWorkspaceRoots: roots } : {};
  return runtimeWorkspaceRootsSpread(roots);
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
  managed: (item: DiscoveredRepoEntry) => boolean,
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
      ...(managed(item) ? { managedWorktree: true } : {}),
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
  const roots = localWorkspaceRootPaths(workspace);
  const ownKeys = new Set(roots.map((root) => workspaceRootPathKey(root)));
  const excludeCwds: string[] = [];
  const seenExclude = new Set<string>();
  for (const item of local) {
    if (item.workspaceId === workspace.workspaceId) continue;
    for (const otherRoot of localWorkspaceRootPaths(item)) {
      const otherKey = workspaceRootPathKey(otherRoot);
      if (ownKeys.has(otherKey) || seenExclude.has(otherKey)) continue;
      const isNested = roots.some((root) => {
        const nested = relative(root, otherRoot);
        return (
          nested !== "" && !isAbsolute(nested) && nested !== ".." && !nested.startsWith(`..${sep}`)
        );
      });
      if (isNested) {
        seenExclude.add(otherKey);
        excludeCwds.push(otherRoot);
      }
    }
  }
  return {
    cwd: workspace.path,
    ...(roots.length > 1 ? { rootPaths: [...roots] } : {}),
    excludeCwds: excludeCwds.slice(0, 1_024),
  };
}

/** Whether a candidate row belongs to a non-native local Workspace during scoped catalog pagination. */
export function matchesLocalWorkspaceCatalogMember(options: {
  row: {
    readonly id: string;
    readonly cwd?: string;
    readonly projectId?: string | null;
    readonly workspaceKind?: string;
  };
  target: Pick<WorkspaceView, "path" | "rootPaths" | "origin">;
  projects: ChProjectSnapshot;
  targetRoots: readonly string[];
}): boolean {
  const { row, target, projects, targetRoots } = options;
  if (!row.cwd) return false;
  if (row.workspaceKind === "projectless" && !row.projectId && !projects.assignments[row.id]) {
    return false;
  }
  const groupRoot = projectGroupRoot(projects, row.id, row.cwd);
  if (groupRoot !== undefined) {
    const groupKey = workspaceRootPathKey(groupRoot);
    return targetRoots.some((root) => workspaceRootPathKey(root) === groupKey);
  }
  if (target.origin !== "web") return false;
  if (!projects.assignments[row.id] && projects.projectless.includes(row.id)) return false;
  return targetRoots.some((root) => insideProjectFolder(root, row.cwd!));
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
