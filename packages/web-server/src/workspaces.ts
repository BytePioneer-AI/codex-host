/** Workspace registry and the `workspace/*` Remote surface. */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import {
  THREAD_SECTION_CAPABILITY,
  desktopProjectPathKey,
  harnessIdSchema,
  projectHarnessSelectionSchema,
  type ClientThreadSectionAppearance,
  type ProjectHarnessSelection,
  type ThreadCatalogReadParams,
} from "@codexhost/shared-contracts";

import { nativeProjectRootOwners } from "./ch-project-groups.ts";
import { expandHomePath } from "./data-paths.ts";
import { type DataDir, requestOf } from "./store.ts";
import { RpcError, type RpcRegistry, type StreamRegistry, type StreamSink } from "./transport.ts";

export interface WorkspaceView {
  remote?: { hostId: string; displayName: string; state: string; color?: string };
  workspaceId: string;
  path: string;
  title: string;
  sessionIds: string[];
  createdAt: string;
  updatedAt: string;
  origin?: "web" | "codexhost";
  projectId?: string;
}

export interface ProjectCommands {
  create(path: string): Promise<{ workspace: WorkspaceView; created: boolean } | undefined>;
  rename(workspaceId: string, title: string): Promise<{ workspace: WorkspaceView } | undefined>;
  delete(workspaceId: string): Promise<{ deleted: true } | undefined>;
  insertBefore(
    workspaceId: string,
    beforeWorkspaceId?: string,
  ): Promise<{ workspaceIds: string[] } | undefined>;
  insertSessionBefore(
    workspaceId: string,
    sessionId: string,
    beforeSessionId?: string,
  ): Promise<{ workspace: WorkspaceView } | undefined>;
}

const NATIVE_PROJECT_WORKSPACE_PREFIX = "codex-project:";

export function nativeProjectWorkspaceId(projectId: string): string {
  return `${NATIVE_PROJECT_WORKSPACE_PREFIX}${projectId}`;
}

function insertSessionId(ids: readonly string[], sessionId: string, beforeId?: string): string[] {
  const rest = ids.filter((id) => id !== sessionId);
  const index = beforeId === undefined ? rest.length : rest.indexOf(beforeId);
  rest.splice(index < 0 ? rest.length : index, 0, sessionId);
  return rest;
}

interface ProjectSectionOverride {
  official: string | null;
  target: string | null;
  /** Older saved moves omit this and keep their position after official projects. */
  prepend?: true;
}

interface PinnedWorkspaceOverride {
  official: boolean;
  target: boolean;
  pinnedAt?: number;
}

interface NativeTitleOverride {
  official: string;
  target: string;
}

interface WorkspaceHarnessPreference {
  selection: ProjectHarnessSelection;
  lastHarnessId?: string;
}

interface WorkspaceState {
  /** Web defaults keyed by the stable local Workspace ID. */
  harnessPreferences?: Record<string, WorkspaceHarnessPreference>;
  /** Web sidebar placement, tied to the official placement it supersedes. */
  projectSectionOverrides?: Record<string, ProjectSectionOverride>;
  /** Web sidebar order of projects within each custom section. */
  projectSectionOrder?: Record<string, string[]>;
  /** Web sidebar workspace pins, anchored to the official Desktop pin state they supersede. */
  pinnedWorkspaceOverrides?: Record<string, PinnedWorkspaceOverride>;
  /** Explicit user display titles for non-native local workspaces, keyed by workspaceId. */
  customTitles?: Record<string, string>;
  /** Anchored title overrides for native projects when legacy Desktop labels mask a reset. */
  nativeTitleOverrides?: Record<string, NativeTitleOverride>;
  /** Web-created assignments keyed by the Host-qualified Web Session ID. */
  remoteProjectIds?: Record<string, string>;
  items: WorkspaceView[];
  archivedSessionIds: string[];
  pinnedSessionIds: string[];
  /** Local folders explicitly removed from the Web workspace list. */
  deletedPaths?: string[];
  /** Set once workspaces are reordered in Web; native project roots then stop following the
   * GUI project order. */
  manualOrder?: boolean;
  /** Unified sidebar display order across local and remote workspaces (local Hub only). */
  displayOrder?: string[];
}

const FILE = "workspaces.json";

function remoteWorkspaceHostId(workspaceId: string): string | undefined {
  if (!workspaceId.startsWith("remote-workspace:")) return undefined;
  const payload = workspaceId.slice("remote-workspace:".length);
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      parsed[0]
    ) {
      return parsed[0];
    }
  } catch {
    /* Non-base64url remote workspace IDs have no encoded hostId. */
  }
  return undefined;
}

/**
 * Merge persisted `displayOrder` (retaining offline remote slots) with currently visible workspaces.
 * Unseen remote workspaces whose host already appears in `displayOrder` slot right after that
 * host's last known entry; all other unseen workspaces append to the tail in incoming order.
 */
function mergeDisplayOrder(
  displayOrder: readonly string[] | undefined,
  visible: readonly WorkspaceView[],
): string[] {
  if (!displayOrder || displayOrder.length === 0) {
    return [...new Set(visible.map((workspace) => workspace.workspaceId))];
  }
  const knownOrder: string[] = [];
  const knownSet = new Set<string>();
  for (const id of displayOrder) {
    if (!knownSet.has(id)) {
      knownSet.add(id);
      knownOrder.push(id);
    }
  }
  const visibleById = new Map(visible.map((workspace) => [workspace.workspaceId, workspace]));
  const lastHostIndex = new Map<string, number>();
  for (const [i, id] of knownOrder.entries()) {
    const hostId = visibleById.get(id)?.remote?.hostId ?? remoteWorkspaceHostId(id);
    if (hostId !== undefined) lastHostIndex.set(hostId, i);
  }
  const insertAfter = new Map<number, string[]>();
  const tail: string[] = [];
  for (const workspace of visible) {
    const id = workspace.workspaceId;
    if (knownSet.has(id)) continue;
    knownSet.add(id);
    const hostId = workspace.remote?.hostId ?? remoteWorkspaceHostId(id);
    const hostSlot = hostId === undefined ? undefined : lastHostIndex.get(hostId);
    if (hostSlot !== undefined) {
      let bucket = insertAfter.get(hostSlot);
      if (!bucket) {
        bucket = [];
        insertAfter.set(hostSlot, bucket);
      }
      bucket.push(id);
    } else {
      tail.push(id);
    }
  }
  const merged: string[] = [];
  for (const [i, id] of knownOrder.entries()) {
    merged.push(id);
    const after = insertAfter.get(i);
    if (after) merged.push(...after);
  }
  merged.push(...tail);
  return merged;
}

function workspacePath(path: string): string {
  const expanded = expandHomePath(path);
  if (!isAbsolute(expanded))
    throw new RpcError("workspace/invalid-path", `Workspace path must be absolute: ${path}`, {
      path,
    });
  return resolve(expanded);
}

interface NativeProject {
  name: string;
  rootPaths: string[];
}

/** One native project root folder and every project that lists it. */
interface ProjectRoot {
  path: string;
  title: string;
  /** Each project listing the folder, with the folder's position among its roots. */
  listings: { project: NativeProject; index: number }[];
}

/** The distinct root folders of the native projects, in project order then root order.
 *
 * Several projects may list the same folder. A folder that is the first root of a project
 * carries that project's name (the earliest such project); any other folder uses its folder
 * name, or the full path when that name is empty (the filesystem root). Titles are compared
 * between different folders only. Duplicate project names fall back to full paths; a folder
 * name falls back to its full path if it matches another folder or a project name. */
function projectRoots(projects: readonly NativeProject[]): ProjectRoot[] {
  const named = new Map<string, NativeProject>();
  for (const project of projects) {
    const first = project.rootPaths[0];
    if (first !== undefined && !named.has(resolve(first))) named.set(resolve(first), project);
  }
  const roots = new Map<string, ProjectRoot & { named: boolean }>();
  for (const project of projects)
    for (const [index, root] of project.rootPaths.entries()) {
      const path = resolve(root);
      const listed = roots.get(path);
      if (listed) {
        listed.listings.push({ project, index });
        continue;
      }
      const owner = named.get(path);
      roots.set(path, {
        path,
        title: owner ? owner.name : basename(path) || path,
        listings: [{ project, index }],
        named: owner !== undefined,
      });
    }
  const counts = new Map<string, number>();
  const nameCounts = new Map<string, number>();
  for (const root of roots.values()) {
    counts.set(root.title, (counts.get(root.title) ?? 0) + 1);
    if (root.named) nameCounts.set(root.title, (nameCounts.get(root.title) ?? 0) + 1);
  }
  return [...roots.values()].map(({ named: isNamed, ...root }) => {
    // A project name only conflicts with another project name; a folder name
    // conflicts with any other root title.
    const conflicting = ((isNamed ? nameCounts : counts).get(root.title) ?? 0) > 1;
    return conflicting ? { ...root, title: root.path } : root;
  });
}

/** Sidebar title of every native project root folder, keyed by resolved path. */
export function projectRootTitles(projects: readonly NativeProject[]): Map<string, string> {
  return new Map(projectRoots(projects).map((root) => [root.path, root.title]));
}

/** One native Thread section and its visible project Workspaces in sidebar order. */
export interface ThreadSectionView {
  id: string;
  name: string;
  threadIds: string[];
  appearance?: ClientThreadSectionAppearance;
  /** Omitted when the section contains no registered project. */
  workspaceIds?: string[];
}

/**
 * The root folders of the Desktop projects in each section, in the section's project order and
 * then root order.
 *
 * A Workspace is one folder, and a project may list several folders. A folder titled after a
 * project (its first root) takes that project's place, so it stays out of sections when that
 * project does; any other folder joins the first section and project listing it.
 */
function sectionRootPaths(
  projects: readonly { id: string; rootPaths: readonly string[] }[],
  sectionProjects: Readonly<Record<string, readonly string[]>>,
  sectionIds: readonly string[],
): Map<string, string[]> {
  // Same naming owner as `projectRoots`: the earliest project whose first root is the folder.
  const namedBy = new Map<string, string>();
  for (const project of projects) {
    const first = project.rootPaths[0];
    if (first !== undefined && !namedBy.has(resolve(first)))
      namedBy.set(resolve(first), project.id);
  }
  const byId = new Map(projects.map((project) => [project.id, project]));
  const listed = new Set<string>();
  const placed = new Set<string>();
  const result = new Map<string, string[]>();
  for (const sectionId of sectionIds) {
    const paths: string[] = [];
    for (const projectId of sectionProjects[sectionId] ?? []) {
      if (listed.has(projectId)) continue;
      listed.add(projectId);
      for (const root of byId.get(projectId)?.rootPaths ?? []) {
        const path = resolve(root);
        const owner = namedBy.get(path);
        if (placed.has(path) || (owner !== undefined && owner !== projectId)) continue;
        placed.add(path);
        paths.push(path);
      }
    }
    result.set(sectionId, paths);
  }
  return result;
}

/** Title the pre-deduplication logic assigned to a project root. */
function legacyProjectRootTitle(project: { name: string }, index: number, path: string): string {
  return index === 0 ? project.name : basename(path);
}

/**
 * Whether a Web workspace title is a default an older build gave this folder, not a custom one.
 * Older builds used the project name for every root, then folder names, then the full path for
 * a folder shared by several projects; a shared folder could get its default from any project
 * listing it.
 */
function isLegacyDefaultTitle(
  title: string,
  path: string,
  listings: ProjectRoot["listings"],
): boolean {
  return (
    title === path ||
    listings.some(
      ({ project, index }) =>
        title === project.name || title === legacyProjectRootTitle(project, index, path),
    )
  );
}

export class Workspaces {
  private state: WorkspaceState;
  private nativeWorkspaces: WorkspaceView[] | undefined;
  private nativeRoots = new Map<string, string[]>();
  private nativeRootOwners: ReadonlyMap<string, { path: string; projectId: string }> = new Map();
  private legacyAssignments: Readonly<Record<string, string>> = {};
  private readonly followers = new Map<StreamSink, boolean>();
  private referenceGroups: Map<string, string | undefined> | undefined;
  private referenceProjectless: ReadonlySet<string> = new Set();
  private referencePins: string[] | undefined;
  private remotePins: readonly string[] = [];
  private pinnedSetCache: ReadonlySet<string> | undefined;
  private referenceProjectRoots: ReadonlySet<string> = new Set();
  private referenceArchives: string[] | undefined;
  private remoteArchives: readonly string[] = [];
  private remoteGroups: WorkspaceView[] = [];
  private officialPinnedWorkspaceIds: string[] = [];
  private publishedPinnedWorkspaces: string[] = [];

  setRemoteGroups(groups: WorkspaceView[]): void {
    const previousOrder = this.list().map((group) => group.workspaceId);
    const previous = new Map(this.remoteGroups.map((group) => [group.workspaceId, group]));
    this.remoteGroups = groups;
    const current = new Set(groups.map((group) => group.workspaceId));
    for (const id of previous.keys())
      if (!current.has(id)) this.broadcast({ type: "remove", workspaceId: id });
    for (const workspace of groups)
      if (JSON.stringify(previous.get(workspace.workspaceId)) !== JSON.stringify(workspace))
        this.broadcast({ type: "upsert", workspace });
    const nextOrder = this.list().map((group) => group.workspaceId);
    if (JSON.stringify(previousOrder) !== JSON.stringify(nextOrder))
      this.broadcast({
        type: "order",
        workspaceIds: nextOrder,
      });
    this.publishPinnedWorkspaces();
  }

  /** Remove persisted sidebar order and pin overrides belonging to a permanently removed remote host. */
  removeRemoteHostOrder(hostId: string): void {
    const remoteHostIds = new Map(
      this.remoteGroups.flatMap((group) =>
        group.remote ? [[group.workspaceId, group.remote.hostId] as const] : [],
      ),
    );
    const encodedPrefix = `remote-workspace:${encodeURIComponent(hostId)}:`;
    const belongsToHost = (id: string): boolean =>
      remoteWorkspaceHostId(id) === hostId ||
      remoteHostIds.get(id) === hostId ||
      id.startsWith(encodedPrefix);

    const currentOrder = this.state.displayOrder;
    const nextOrder = currentOrder?.filter((id) => !belongsToHost(id));
    const orderChanged =
      currentOrder !== undefined &&
      nextOrder !== undefined &&
      nextOrder.length !== currentOrder.length;

    const currentPins = this.pinnedWorkspaceOverrides();
    const nextPins = Object.fromEntries(
      Object.entries(currentPins).filter(([id]) => !belongsToHost(id)),
    );
    const pinsChanged = Object.keys(nextPins).length !== Object.keys(currentPins).length;

    if (!orderChanged && !pinsChanged) return;
    const { displayOrder, pinnedWorkspaceOverrides, ...rest } = this.state;
    void displayOrder;
    void pinnedWorkspaceOverrides;
    const state: WorkspaceState = {
      ...rest,
      ...(nextOrder && nextOrder.length > 0 ? { displayOrder: nextOrder } : {}),
      ...(Object.keys(nextPins).length > 0 ? { pinnedWorkspaceOverrides: nextPins } : {}),
    };
    this.data.writeJson(FILE, state);
    this.state = state;
    if (pinsChanged) this.publishPinnedWorkspaces();
  }

  constructor(
    private readonly data: DataDir,
    private readonly defaultDirectory: string,
    private readonly referenceOnlyDefault = false,
  ) {
    this.state = data.readJson<WorkspaceState>(FILE, {
      items: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    });
    this.publishedPinnedWorkspaces = this.pinnedWorkspaceIds();
  }

  private save(): void {
    this.data.writeJson(FILE, this.state);
  }

  /** Resolve a derived data file path under the Web server data directory. */
  dataPath(...parts: string[]): string {
    return this.data.path(...parts);
  }

  rememberRemoteProject(sessionId: string, projectId: string): void {
    (this.state.remoteProjectIds ??= {})[sessionId] = projectId;
    this.save();
  }

  remoteProjectId(sessionId: string): string | undefined {
    return this.state.remoteProjectIds?.[sessionId];
  }

  private broadcast(frame: unknown, sectionCapability?: boolean): void {
    for (const [sink, capable] of this.followers)
      if (sectionCapability === undefined || capable === sectionCapability) sink.push(frame);
  }

  private touch(workspace: WorkspaceView): void {
    workspace.updatedAt = new Date().toISOString();
    this.save();
    const visible = this.list().find((item) => item.workspaceId === workspace.workspaceId);
    if (visible) this.broadcast({ type: "upsert", workspace: visible });
  }

  list(): readonly WorkspaceView[] {
    const references = this.referenceGroups;
    const items = this.state.items;
    let base: WorkspaceView[];
    if (this.nativeWorkspaces) {
      base = [...this.remoteGroups, ...this.nativeWorkspaces];
    } else if (!references) {
      base = [...this.remoteGroups, ...items];
    } else {
      const allowedRoots = new Set(
        [...references.values()].filter((path): path is string => path !== undefined),
      );
      base = [
        ...this.remoteGroups,
        ...items
          .filter((workspace) => {
            // Legacy automatic rows from the previous build are hidden, not deleted.
            const legacyReference =
              workspace.origin === undefined &&
              workspace.sessionIds.length > 0 &&
              workspace.sessionIds.some((id) => references.has(id)) &&
              workspace.sessionIds.every((id) => references.has(id) || id.startsWith("draft-"));
            return (
              workspace.origin === "web" ||
              !(workspace.origin === "codexhost" || legacyReference) ||
              allowedRoots.has(workspace.path) ||
              this.referenceProjectRoots.has(workspace.path)
            );
          })
          .map((workspace) => ({
            ...workspace,
            sessionIds: workspace.sessionIds.filter(
              (id) =>
                !references.has(id) ||
                references.get(id) === workspace.path ||
                (workspace.origin === "web" &&
                  references.get(id) === undefined &&
                  !this.referenceProjectless.has(id)),
            ),
          })),
      ];
    }
    if (!this.state.displayOrder || this.state.displayOrder.length === 0) return base;
    const visibleById = new Map(base.map((workspace) => [workspace.workspaceId, workspace]));
    return mergeDisplayOrder(this.state.displayOrder, base).flatMap((id) => {
      const workspace = visibleById.get(id);
      return workspace ? [workspace] : [];
    });
  }

  isRemote(workspaceId: string): boolean {
    return this.remoteGroups.some((group) => group.workspaceId === workspaceId);
  }

  private localWorkspaceIds(): Set<string> {
    return new Set(
      this.list()
        .filter((workspace) => !workspace.remote && !this.isRemote(workspace.workspaceId))
        .map((workspace) => workspace.workspaceId),
    );
  }

  private isLocalWorkspace(workspaceId: string): boolean {
    if (this.isRemote(workspaceId)) return false;
    const workspace = this.list().find((item) => item.workspaceId === workspaceId);
    return workspace !== undefined && !workspace.remote;
  }

  appendToDisplayOrderIfPresent(workspaceId: string): void {
    const current = this.state.displayOrder;
    if (!current || current.length === 0 || current.includes(workspaceId)) return;
    const state: WorkspaceState = {
      ...this.state,
      displayOrder: [...current, workspaceId],
    };
    this.data.writeJson(FILE, state);
    this.state = state;
  }

  removeFromDisplayOrder(workspaceId: string): void {
    const current = this.state.displayOrder;
    if (!current || !current.includes(workspaceId)) return;
    const next = current.filter((id) => id !== workspaceId);
    const { displayOrder, ...rest } = this.state;
    void displayOrder;
    const state: WorkspaceState = next.length > 0 ? { ...rest, displayOrder: next } : rest;
    this.data.writeJson(FILE, state);
    this.state = state;
  }

  reorderDisplayOrder(workspaceId: string, beforeWorkspaceId?: string): { workspaceIds: string[] } {
    const visible = this.list();
    if (!visible.some((item) => item.workspaceId === workspaceId))
      throw new RpcError("workspace/not-found", `Unknown workspace ${workspaceId}`, {
        workspaceId,
      });
    const currentVisibleIds = visible.map((item) => item.workspaceId);
    if (beforeWorkspaceId === workspaceId) return { workspaceIds: currentVisibleIds };
    const merged = mergeDisplayOrder(this.state.displayOrder, visible);
    const rest = merged.filter((id) => id !== workspaceId);
    const index = beforeWorkspaceId === undefined ? rest.length : rest.indexOf(beforeWorkspaceId);
    rest.splice(index < 0 ? rest.length : index, 0, workspaceId);
    if (rest.every((id, i) => id === merged[i])) return { workspaceIds: currentVisibleIds };
    const rank = new Map(rest.map((id, i) => [id, i]));
    const nextItems = [...this.state.items].sort(
      (left, right) =>
        (rank.get(left.workspaceId) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(right.workspaceId) ?? Number.MAX_SAFE_INTEGER),
    );
    const state: WorkspaceState = {
      ...this.state,
      items: nextItems,
      displayOrder: rest,
      manualOrder: true,
    };
    this.data.writeJson(FILE, state);
    this.state = state;
    const workspaceIds = this.list().map((item) => item.workspaceId);
    this.broadcast({ type: "order", workspaceIds });
    return { workspaceIds };
  }

  reorderDisplayOrderIfPresent(workspaceId: string, beforeWorkspaceId?: string): void {
    if (!this.state.displayOrder || this.state.displayOrder.length === 0) return;
    this.reorderDisplayOrder(workspaceId, beforeWorkspaceId);
  }

  get usesNativeProjects(): boolean {
    return this.nativeWorkspaces !== undefined;
  }

  syncNativeProjects(
    projects: readonly { id: string; name: string; rootPaths: string[] }[],
    groups: ReadonlyMap<string, string | undefined>,
    legacyAssignments: Readonly<Record<string, string>>,
    roots: ReadonlyMap<string, { path: string; projectId: string }>,
  ): void {
    const before = this.list();
    const previous = new Map(this.nativeWorkspaces?.map((item) => [item.projectId, item]));
    const members = new Map<string, string[]>();
    for (const [sessionId, projectId] of groups) {
      if (projectId === undefined) continue;
      const entries = members.get(projectId) ?? [];
      if (!members.has(projectId)) members.set(projectId, entries);
      entries.push(sessionId);
    }
    const now = new Date().toISOString();
    this.nativeRoots = new Map(projects.map((project) => [project.id, project.rootPaths]));
    this.nativeRootOwners = roots;
    this.legacyAssignments = legacyAssignments;
    const savedTitleOverrides = this.nativeTitleOverridesRecord();
    const validTitleOverrides: Record<string, NativeTitleOverride> = {};
    const projectByWorkspaceId = new Map(
      projects.map((project) => [nativeProjectWorkspaceId(project.id), project]),
    );
    for (const [id, entry] of Object.entries(savedTitleOverrides)) {
      const project = projectByWorkspaceId.get(id);
      if (!project || project.name === entry.target || project.name !== entry.official) continue;
      validTitleOverrides[id] = entry;
    }
    if (Object.keys(validTitleOverrides).length !== Object.keys(savedTitleOverrides).length) {
      this.saveNativeTitleOverrides(validTitleOverrides);
    }
    this.nativeWorkspaces = projects.map((project) => {
      const workspaceId = nativeProjectWorkspaceId(project.id);
      const current = members.get(project.id) ?? [];
      const memberIds = new Set(current);
      // Keep the order sessions already had in Web; only newly listed members are appended.
      const kept = (previous.get(project.id)?.sessionIds ?? []).filter((id) => memberIds.has(id));
      const keptIds = new Set(kept);
      return {
        workspaceId,
        projectId: project.id,
        path: project.rootPaths[0] ?? "",
        title: validTitleOverrides[workspaceId]?.target ?? project.name,
        sessionIds: [...kept, ...current.filter((id) => !keptIds.has(id))],
        createdAt: previous.get(project.id)?.createdAt ?? now,
        updatedAt: previous.get(project.id)?.updatedAt ?? now,
        origin: "codexhost",
      };
    });
    const registeredNative = new Set(this.nativeWorkspaces.map((item) => item.workspaceId));
    const existingPreferences = this.harnessPreferencesRecord();
    if (
      Object.keys(existingPreferences).some(
        (id) => id.startsWith(NATIVE_PROJECT_WORKSPACE_PREFIX) && !registeredNative.has(id),
      )
    ) {
      const remaining = Object.fromEntries(
        Object.entries(existingPreferences).filter(
          ([id]) => !id.startsWith(NATIVE_PROJECT_WORKSPACE_PREFIX) || registeredNative.has(id),
        ),
      );
      this.saveHarnessPreferences(remaining);
    }
    this.publishWorkspaceChanges(before);
    this.publishPinnedWorkspaces();
    this.reconcileNativeProjectSectionWorkspaceIds(registeredNative);
  }

  private reconcileNativeProjectSectionWorkspaceIds(registeredNative: ReadonlySet<string>): void {
    const migratedIds = new Map<string, string>();
    for (const item of this.state.items) {
      const matched = this.byPath(item.path);
      if (matched) migratedIds.set(item.workspaceId, matched.workspaceId);
    }

    const saved = this.state.projectSectionOverrides;
    const savedOrder = this.state.projectSectionOrder;
    let nextOverrides = saved;
    if (saved) {
      const entries: Array<[string, ProjectSectionOverride]> = [];
      const nativePresent = new Set<string>(
        Object.keys(saved).filter(
          (id) => id.startsWith(NATIVE_PROJECT_WORKSPACE_PREFIX) && registeredNative.has(id),
        ),
      );
      for (const [id, placement] of Object.entries(saved)) {
        if (id.startsWith(NATIVE_PROJECT_WORKSPACE_PREFIX)) {
          if (registeredNative.has(id)) entries.push([id, placement]);
          continue;
        }
        const matchedNative = migratedIds.get(id);
        if (matchedNative) {
          if (!nativePresent.has(matchedNative)) {
            nativePresent.add(matchedNative);
            entries.push([matchedNative, placement]);
          }
          continue;
        }
        // Keep non-native local workspace placements when no native project owns the folder.
        entries.push([id, placement]);
      }
      nextOverrides = Object.fromEntries(entries);
    }

    let nextOrder = savedOrder;
    if (savedOrder) {
      nextOrder = Object.fromEntries(
        Object.entries(savedOrder).flatMap(([sectionId, ids]) => {
          const rewritten: string[] = [];
          const seen = new Set<string>();
          for (const id of ids) {
            const target = id.startsWith(NATIVE_PROJECT_WORKSPACE_PREFIX)
              ? registeredNative.has(id)
                ? id
                : undefined
              : (migratedIds.get(id) ?? id);
            if (!target || seen.has(target)) continue;
            seen.add(target);
            rewritten.push(target);
          }
          return rewritten.length > 1 ? [[sectionId, rewritten]] : [];
        }),
      );
    }

    const overridesChanged = JSON.stringify(nextOverrides ?? {}) !== JSON.stringify(saved ?? {});
    const orderChanged = JSON.stringify(nextOrder ?? {}) !== JSON.stringify(savedOrder ?? {});
    if (overridesChanged || orderChanged) {
      this.saveProjectSections(nextOverrides ?? {}, nextOrder);
    }
    if (this.officialThreadSections) {
      this.officialThreadSections = this.officialThreadSections.map((section) => {
        const workspaceIds = section.workspaceIds?.filter((id) => registeredNative.has(id));
        if (!section.workspaceIds || workspaceIds?.length === section.workspaceIds.length)
          return section;
        if (workspaceIds?.length) return { ...section, workspaceIds };
        const projected = { ...section };
        delete projected.workspaceIds;
        return projected;
      });
    }
    this.publishProjectSections();
  }

  updateNativeProjectMember(sessionId: string, projectId: string | undefined): void {
    if (!this.nativeWorkspaces || !projectId) return;
    const item = this.nativeWorkspaces.find((workspace) => workspace.projectId === projectId);
    if (!item) return;
    this.detachFromOtherNativeProjects(sessionId, item, new Date().toISOString());
    if (item.sessionIds.includes(sessionId)) return;
    item.sessionIds = [...item.sessionIds, sessionId];
    this.broadcast({ type: "upsert", workspace: item });
  }

  addCatalogMembers(workspaceId: string, sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return;
    const workspace = this.get(workspaceId);
    if (!workspace) return;
    if (workspace.projectId) {
      const next = [...new Set([...workspace.sessionIds, ...sessionIds])];
      const now = new Date().toISOString();
      for (const sessionId of sessionIds)
        this.detachFromOtherNativeProjects(sessionId, workspace, now);
      if (next.length !== workspace.sessionIds.length) {
        workspace.sessionIds = next;
        this.broadcast({ type: "upsert", workspace });
      }
      return;
    }
    const before = this.list();
    const groups = new Map(this.referenceGroups);
    const projectless = new Set(this.referenceProjectless);
    for (const id of sessionIds) {
      groups.set(id, workspace.path);
      projectless.delete(id);
    }
    const next = [...new Set([...workspace.sessionIds, ...sessionIds])];
    if (next.length !== workspace.sessionIds.length) {
      const state = {
        ...this.state,
        items: this.state.items.map((entry) =>
          entry.workspaceId === workspaceId
            ? { ...entry, sessionIds: [...new Set([...entry.sessionIds, ...sessionIds])] }
            : entry,
        ),
      };
      this.data.writeJson(FILE, state);
      this.state = state;
    }
    this.referenceGroups = groups;
    this.referenceProjectless = projectless;
    this.publishWorkspaceChanges(before);
  }

  /** Show a session only in its native project, at the requested place; Codex owns membership. */
  placeNativeSession(
    workspaceId: string,
    sessionId: string,
    beforeSessionId?: string,
  ): WorkspaceView {
    const workspace = this.require(workspaceId);
    const now = new Date().toISOString();
    this.detachFromOtherNativeProjects(sessionId, workspace, now);
    workspace.sessionIds = insertSessionId(workspace.sessionIds, sessionId, beforeSessionId);
    workspace.updatedAt = now;
    this.broadcast({ type: "upsert", workspace });
    return workspace;
  }

  private detachFromOtherNativeProjects(
    sessionId: string,
    target: WorkspaceView,
    now: string,
  ): void {
    for (const other of this.nativeWorkspaces ?? []) {
      if (other === target || !other.sessionIds.includes(sessionId)) continue;
      other.sessionIds = other.sessionIds.filter((id) => id !== sessionId);
      other.updatedAt = now;
      this.broadcast({ type: "upsert", workspace: other });
    }
  }

  private publishWorkspaceChanges(before: readonly WorkspaceView[]): void {
    const previous = new Map(
      before.map((workspace) => [workspace.workspaceId, JSON.stringify(workspace)]),
    );
    const after = this.list();
    const ids = new Set(after.map((workspace) => workspace.workspaceId));
    for (const workspaceId of previous.keys())
      if (!ids.has(workspaceId)) this.broadcast({ type: "remove", workspaceId });
    for (const workspace of after)
      if (previous.get(workspace.workspaceId) !== JSON.stringify(workspace))
        this.broadcast({ type: "upsert", workspace });
    const workspaceIds = [...ids];
    if (JSON.stringify([...previous.keys()]) !== JSON.stringify(workspaceIds))
      this.broadcast({ type: "order", workspaceIds });
  }

  /** Replace only the shared navigation view; never delete user records or any directories. */
  addDraftReference(sessionId: string, cwd: string | undefined): void {
    const projectless = new Set(this.referenceProjectless);
    if (cwd) projectless.delete(sessionId);
    else projectless.add(sessionId);
    this.setReferenceGroups(
      new Map([...(this.referenceGroups ?? []), [sessionId, cwd ? resolve(cwd) : undefined]]),
      projectless,
    );
  }

  setReferenceGroups(
    groups: Map<string, string | undefined>,
    projectless: ReadonlySet<string> = new Set(),
  ): void {
    const before = this.list();
    this.referenceGroups = groups;
    this.referenceProjectless = projectless;
    const after = this.list();
    const ids = new Set(after.map((workspace) => workspace.workspaceId));
    for (const workspace of before)
      if (!ids.has(workspace.workspaceId))
        this.broadcast({ type: "remove", workspaceId: workspace.workspaceId });
    for (const workspace of after) {
      const old = before.find((item) => item.workspaceId === workspace.workspaceId);
      if (JSON.stringify(old) !== JSON.stringify(workspace))
        this.broadcast({ type: "upsert", workspace });
    }
    const beforeIds = before.map((workspace) => workspace.workspaceId);
    const afterIds = after.map((workspace) => workspace.workspaceId);
    if (JSON.stringify(beforeIds) !== JSON.stringify(afterIds))
      this.broadcast({ type: "order", workspaceIds: afterIds });
  }

  /** Ephemeral view of the native owner's pins. Never overwrite legacy local pin records. */
  setReferencePins(ids: readonly string[]): void {
    const next = [...new Set(ids)];
    if (JSON.stringify(next) === JSON.stringify(this.referencePins)) return;
    this.referencePins = next;
    this.pinnedSetCache = undefined;
    this.broadcast({ type: "pinned", pinnedSessionIds: this.pinnedSessionIds() });
  }

  /** Confirmed remote Peer pins augment, never replace, the local owner's projection. */
  setRemotePins(ids: readonly string[]): void {
    const next = [...new Set(ids)];
    if (JSON.stringify(next) === JSON.stringify(this.remotePins)) return;
    this.remotePins = next;
    this.pinnedSetCache = undefined;
    this.broadcast({ type: "pinned", pinnedSessionIds: this.pinnedSessionIds() });
  }

  /** Unmodified official snapshot and the projection delivered to Web clients. */
  private officialThreadSections: ThreadSectionView[] | undefined;
  private officialThreadSectionsV1: true | undefined;
  private referenceThreadSections: ThreadSectionView[] = [];
  private legacyThreadSections: ThreadSectionView[] = [];
  private referenceThreadSectionsV1: true | undefined;
  private referenceThreadSectionsComplete = false;
  private referenceSectionWorkspaceIdsDirty = false;

  hasThreadSection(id: string): boolean {
    return this.referenceThreadSections.some((section) => section.id === id);
  }

  sectionMemberIds(): Set<string> {
    return new Set(this.referenceThreadSections.flatMap(({ threadIds }) => threadIds));
  }

  /**
   * Publish native sections. Desktop's project members become the Workspaces of their root
   * folders, so call this after the project roots are synced into Workspaces.
   */
  setReferenceThreadSections(
    sections: ReadonlyArray<Omit<ThreadSectionView, "workspaceIds">> | undefined,
    projects: readonly { id: string; rootPaths: readonly string[] }[] = [],
    sectionProjects: Readonly<Record<string, readonly string[]>> = {},
    threadSectionsV1?: true,
    officialUnavailable = false,
  ): void {
    if (!sections) {
      this.officialThreadSectionsV1 = undefined;
      this.publishProjectSections(false);
      return;
    }
    const paths = this.nativeWorkspaces
      ? undefined
      : sectionRootPaths(
          projects,
          sectionProjects,
          sections.map((section) => section.id),
        );
    const next = sections.map((section): ThreadSectionView => {
      const workspaceIds = this.nativeWorkspaces
        ? (sectionProjects[section.id] ?? []).flatMap((id) => {
            const workspace = this.nativeWorkspaces?.find((item) => item.projectId === id);
            return workspace ? [workspace.workspaceId] : [];
          })
        : (paths?.get(section.id) ?? []).flatMap((path) => {
            const workspace = this.byPath(path);
            return workspace ? [workspace.workspaceId] : [];
          });
      return workspaceIds.length > 0 ? { ...section, workspaceIds } : { ...section };
    });
    const saved = this.state.projectSectionOverrides;
    const registered = this.localWorkspaceIds();
    if (registered.size > 0) {
      const located = new Set(next.flatMap((section) => section.workspaceIds ?? []));
      for (const section of next) {
        // An absent renderer row is unknown; an observed empty row confirms that the projects left.
        if (Object.hasOwn(sectionProjects, section.id)) continue;
        const previous =
          this.officialThreadSections?.find((item) => item.id === section.id)?.workspaceIds ?? [];
        const anchors = Object.entries(saved ?? {}).flatMap(([id, placement]) =>
          placement.official === section.id ? [id] : [],
        );
        const retained = [...new Set([...previous, ...anchors])].filter(
          (id) => registered.has(id) && !located.has(id),
        );
        if (retained.length) {
          section.workspaceIds = retained;
          for (const id of retained) located.add(id);
        }
      }
    }
    // Only prune persisted overrides when official sections and native workspaces are complete;
    // a degraded or non-native snapshot must never wipe temporarily invisible preferences.
    if (saved && !officialUnavailable && this.nativeWorkspaces) {
      const available = new Set(next.map((section) => section.id));
      const valid = Object.fromEntries(
        Object.entries(saved).filter(([id, placement]) => {
          const targetExists = placement.target === null || available.has(placement.target);
          if (!id.startsWith(NATIVE_PROJECT_WORKSPACE_PREFIX)) return targetExists;
          return (
            registered.has(id) &&
            targetExists &&
            this.projectSection(next, id) === placement.official
          );
        }),
      );
      if (Object.keys(valid).length !== Object.keys(saved).length) this.saveProjectSections(valid);
    }
    this.officialThreadSections = next;
    this.referenceSectionWorkspaceIdsDirty = false;
    this.officialThreadSectionsV1 = threadSectionsV1;
    this.publishProjectSections(threadSectionsV1 === true && !officialUnavailable);
  }

  /** Keep the last projection during a failed read without confirming deletions. */
  invalidateThreadSectionCatalog(): void {
    if (this.referenceThreadSectionsComplete) this.publishProjectSections(false);
  }

  /** Removes persisted workspace section placements/order for an explicitly deleted section. */
  pruneDeletedSection(sectionId: string): void {
    const saved = this.state.projectSectionOverrides;
    const savedOrder = this.state.projectSectionOrder;
    const nextOverrides = saved
      ? Object.fromEntries(
          Object.entries(saved).filter(
            ([, placement]) => placement.target !== sectionId && placement.official !== sectionId,
          ),
        )
      : undefined;
    const nextOrder =
      savedOrder && Object.hasOwn(savedOrder, sectionId)
        ? Object.fromEntries(Object.entries(savedOrder).filter(([id]) => id !== sectionId))
        : savedOrder;
    const overridesChanged =
      saved !== undefined && Object.keys(nextOverrides ?? {}).length !== Object.keys(saved).length;
    const orderChanged = nextOrder !== savedOrder;
    if (overridesChanged || orderChanged) {
      this.saveProjectSections(nextOverrides ?? {}, nextOrder);
      this.publishProjectSections();
    }
  }

  private projectSection(
    sections: readonly ThreadSectionView[],
    workspaceId: string,
  ): string | null {
    return sections.find((section) => section.workspaceIds?.includes(workspaceId))?.id ?? null;
  }

  private saveProjectSections(
    overrides: Record<string, ProjectSectionOverride>,
    order = this.state.projectSectionOrder,
  ): void {
    const state = { ...this.state };
    if (Object.keys(overrides).length) state.projectSectionOverrides = overrides;
    else delete state.projectSectionOverrides;
    if (order && Object.keys(order).length) state.projectSectionOrder = order;
    else delete state.projectSectionOrder;
    this.data.writeJson(FILE, state);
    this.state = state;
  }

  /** A move cannot change definitions or project membership. */
  applyThreadSectionMove(
    sections: ReadonlyArray<Omit<ThreadSectionView, "workspaceIds">>,
    threadSectionsV1: true | undefined,
    movedId?: string,
    officialUnavailable = false,
  ): boolean {
    const current = this.officialThreadSections ?? [];
    if (
      this.referenceSectionWorkspaceIdsDirty ||
      threadSectionsV1 !== this.officialThreadSectionsV1 ||
      sections.length !== current.length ||
      !sections.every((section, i) => {
        const previous = current[i];
        return (
          previous?.id === section.id &&
          previous.name === section.name &&
          JSON.stringify(previous.appearance) === JSON.stringify(section.appearance)
        );
      })
    )
      return false;

    const remaining = new Set<string>();
    if (movedId !== undefined) {
      for (const { threadIds } of current)
        for (const id of threadIds) if (id !== movedId) remaining.add(id);
    }
    const seen = new Set<string>();
    for (const { threadIds } of sections) {
      for (const id of threadIds) {
        if (seen.has(id) || (movedId !== undefined && id !== movedId && !remaining.delete(id)))
          return false;
        seen.add(id);
      }
    }
    if (remaining.size !== 0) return false;
    this.officialThreadSections = sections.map((section, i) => {
      const workspaceIds = current[i]?.workspaceIds;
      return workspaceIds === undefined ? section : { ...section, workspaceIds };
    });
    this.publishProjectSections(threadSectionsV1 === true && !officialUnavailable);
    return true;
  }

  private publishProjectSections(
    threadSectionsComplete = this.referenceThreadSectionsComplete,
  ): void {
    const official = this.officialThreadSections ?? [];
    const registered = this.localWorkspaceIds();
    const rawOverrides = this.state.projectSectionOverrides;
    const overrides = rawOverrides
      ? Object.fromEntries(Object.entries(rawOverrides).filter(([id]) => registered.has(id)))
      : undefined;
    const order = this.state.projectSectionOrder;
    const hasOverrides = overrides !== undefined && Object.keys(overrides).length > 0;
    const hasOrder = order !== undefined && Object.keys(order).length > 0;
    const next =
      !hasOverrides && !hasOrder
        ? official
        : official.map(({ workspaceIds, ...section }) => {
            const ids = (workspaceIds ?? []).filter(
              (id) => !overrides || !Object.hasOwn(overrides, id),
            );
            const newArrivals: string[] = [];
            for (const [id, placement] of Object.entries(overrides ?? {})) {
              if (placement.target !== section.id) continue;
              (placement.prepend ? newArrivals : ids).push(id);
            }
            const members = [...newArrivals.reverse(), ...ids];
            const savedOrder = order?.[section.id];
            let orderedIds = members;
            if (savedOrder) {
              const present = new Set(members);
              const ranked = savedOrder.filter((id) => present.has(id));
              const rankedIds = new Set(ranked);
              let index = 0;
              // Apply manual order only to projects that were present when it was set.
              orderedIds = members.map((id) => (rankedIds.has(id) ? (ranked[index++] ?? id) : id));
            }
            return orderedIds.length ? { ...section, workspaceIds: orderedIds } : section;
          });
    const threadSectionsV1 = this.officialThreadSectionsV1;
    const legacy = next.some((section) => section.appearance !== undefined)
      ? next.map((section) => {
          const legacySection = { ...section };
          delete legacySection.appearance;
          return legacySection;
        })
      : next;
    const projected = threadSectionsV1 ? next : legacy;
    if (
      threadSectionsV1 === this.referenceThreadSectionsV1 &&
      threadSectionsComplete === this.referenceThreadSectionsComplete &&
      JSON.stringify(projected) === JSON.stringify(this.referenceThreadSections)
    )
      return;
    const legacyChanged = JSON.stringify(legacy) !== JSON.stringify(this.legacyThreadSections);
    this.referenceThreadSections = projected;
    this.referenceThreadSectionsV1 = threadSectionsV1;
    this.referenceThreadSectionsComplete = threadSectionsComplete;
    this.legacyThreadSections = legacy;
    this.broadcast(
      {
        type: "threadSections",
        threadSections: projected,
        ...(threadSectionsV1 ? { [THREAD_SECTION_CAPABILITY]: true } : {}),
        ...(threadSectionsComplete ? { threadSectionsComplete: true } : {}),
      },
      true,
    );
    if (legacyChanged) this.broadcast({ type: "threadSections", threadSections: legacy }, false);
  }

  private reorderWorkspaceInSection(
    sectionId: string,
    workspaceId: string,
    beforeWorkspaceId: string | null,
  ): void {
    const ids = this.referenceThreadSections.find(
      (section) => section.id === sectionId,
    )?.workspaceIds;
    const pinned = this.pinnedWorkspaceIds();
    if (
      !ids?.includes(workspaceId) ||
      pinned.includes(workspaceId) ||
      (beforeWorkspaceId !== null &&
        (!ids.includes(beforeWorkspaceId) || pinned.includes(beforeWorkspaceId)))
    )
      throw new RpcError(
        "workspace/section-invalid",
        "Projects must be in the same sidebar section.",
      );
    if (beforeWorkspaceId === workspaceId) return;
    const next = ids.filter((id) => id !== workspaceId);
    const index = beforeWorkspaceId === null ? next.length : next.indexOf(beforeWorkspaceId);
    next.splice(index, 0, workspaceId);
    if (next.every((id, i) => id === ids[i])) return;
    this.saveProjectSections(this.state.projectSectionOverrides ?? {}, {
      ...this.state.projectSectionOrder,
      [sectionId]: next,
    });
    this.publishProjectSections();
  }

  private moveWorkspaceToSection(
    workspaceId: unknown,
    sectionId: unknown,
    beforeWorkspaceId?: unknown,
  ): { sectionId: string | null } {
    if (
      typeof workspaceId !== "string" ||
      !this.officialThreadSections ||
      !this.isLocalWorkspace(workspaceId) ||
      !(sectionId === null || (typeof sectionId === "string" && this.hasThreadSection(sectionId)))
    )
      throw new RpcError("workspace/section-invalid", "Unknown local project or sidebar section.");
    if (beforeWorkspaceId !== undefined) {
      if (
        typeof sectionId !== "string" ||
        (beforeWorkspaceId !== null && typeof beforeWorkspaceId !== "string")
      )
        throw new RpcError(
          "workspace/section-invalid",
          "Unknown sidebar section or project anchor.",
        );
      this.reorderWorkspaceInSection(sectionId, workspaceId, beforeWorkspaceId);
      return { sectionId };
    }
    const official = this.projectSection(this.officialThreadSections, workspaceId);
    if (this.projectSection(this.referenceThreadSections, workspaceId) !== sectionId) {
      // Reinsert at the tail so the most recent move is projected first.
      const overrides = Object.fromEntries(
        Object.entries(this.state.projectSectionOverrides ?? {}).filter(
          ([id]) => id !== workspaceId,
        ),
      );
      if (sectionId !== official) {
        overrides[workspaceId] = {
          official,
          target: sectionId,
          ...(sectionId !== null && { prepend: true }),
        };
      }
      const order = Object.fromEntries(
        Object.entries(this.state.projectSectionOrder ?? {}).flatMap(([id, ids]) => {
          const remaining = ids.filter((id) => id !== workspaceId);
          return remaining.length > 1 ? [[id, remaining]] : [];
        }),
      );
      this.saveProjectSections(overrides, order);
      this.publishProjectSections();
    }
    return { sectionId };
  }

  /** Ephemeral Host archive projection; shared Threads never use legacy Web archive flags. */
  setReferenceArchives(ids: readonly string[]): void {
    const next = [...new Set(ids)];
    if (JSON.stringify(next) === JSON.stringify(this.referenceArchives)) return;
    this.referenceArchives = next;
    this.broadcast({ type: "archived", archivedSessionIds: this.archivedSessionIds() });
  }

  /** Confirmed remote archives augment, never replace, the local owner's projection. */
  setRemoteArchives(ids: readonly string[]): void {
    const next = [...new Set(ids)];
    if (JSON.stringify(next) === JSON.stringify(this.remoteArchives)) return;
    this.remoteArchives = next;
    this.broadcast({ type: "archived", archivedSessionIds: this.archivedSessionIds() });
  }

  /** Local owner pin facts used independently of remote Peer projections. */
  localPinnedSessionIds(): string[] {
    return this.referencePins === undefined
      ? [...this.state.pinnedSessionIds]
      : [...new Set(this.referencePins)];
  }

  /** Authoritative visible pin list used by both the stream and RPC replies. */
  pinnedSessionIds(): string[] {
    return [...this.pinnedSessionSet()];
  }

  /** Cached membership lookup avoiding per-row Set/Array allocations in catalog hot paths. */
  isPinnedSession(id: string): boolean {
    return this.pinnedSessionSet().has(id);
  }

  private pinnedSessionSet(): ReadonlySet<string> {
    if (this.pinnedSetCache === undefined) {
      const local =
        this.referencePins === undefined ? this.state.pinnedSessionIds : this.referencePins;
      const set = new Set<string>(local);
      for (const id of this.remotePins) set.add(id);
      this.pinnedSetCache = set;
    }
    return this.pinnedSetCache;
  }

  /** Authoritative visible pinned Workspaces: recent Web pins first, then Desktop pins in order. */
  pinnedWorkspaceIds(): string[] {
    const visibleIds = new Set(this.list().map((workspace) => workspace.workspaceId));
    const overrides = this.pinnedWorkspaceOverrides();
    const webPinned = Object.entries(overrides)
      .filter(([id, entry]) => entry.target && visibleIds.has(id))
      .sort(([, a], [, b]) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0))
      .map(([id]) => id);
    const webPinnedSet = new Set(webPinned);
    const officialPinned = this.officialPinnedWorkspaceIds.filter(
      (id) => visibleIds.has(id) && !webPinnedSet.has(id) && overrides[id]?.target !== false,
    );
    return [...webPinned, ...officialPinned];
  }

  /**
   * Reconcile Desktop's read-only `pinned-project-ids` snapshot against Web overrides.
   * Any override whose official Desktop state now matches `target` (or diverged from its
   * recorded `official` anchor) is automatically cleared so Desktop and Web never conflict
   * or duplicate a pinned workspace.
   */
  setReferencePinnedProjects(
    projects: readonly { id: string; rootPaths: readonly string[] }[] = [],
    pinnedProjects?: readonly string[],
  ): void {
    const resolvedOfficial: string[] = [];
    const seen = new Set<string>();
    const incoming = pinnedProjects ?? [];
    if (this.nativeWorkspaces) {
      for (const projectId of incoming) {
        const workspace = this.nativeWorkspaces.find((item) => item.projectId === projectId);
        if (workspace && !seen.has(workspace.workspaceId)) {
          seen.add(workspace.workspaceId);
          resolvedOfficial.push(workspace.workspaceId);
        }
      }
    } else if (incoming.length > 0) {
      const paths =
        sectionRootPaths(projects, { pinned: incoming }, ["pinned"]).get("pinned") ?? [];
      for (const rootPath of paths) {
        const workspace = this.byPath(rootPath);
        if (workspace && !seen.has(workspace.workspaceId)) {
          seen.add(workspace.workspaceId);
          resolvedOfficial.push(workspace.workspaceId);
        }
      }
    }
    const officialSet = new Set(resolvedOfficial);
    const saved = this.pinnedWorkspaceOverrides();
    const savedKeys = Object.keys(saved);
    if (savedKeys.length > 0) {
      const registeredNative = this.nativeWorkspaces
        ? new Set(this.nativeWorkspaces.map((item) => item.workspaceId))
        : undefined;
      const localItems = new Set(this.state.items.map((item) => item.workspaceId));
      const valid: Record<string, PinnedWorkspaceOverride> = {};
      for (const [id, entry] of Object.entries(saved)) {
        const isRemoteId = id.startsWith("remote-workspace:");
        if (!isRemoteId) {
          if (registeredNative) {
            if (id.startsWith("codex-project:") && !registeredNative.has(id)) continue;
          } else if (!localItems.has(id)) {
            continue;
          }
        }
        const currentOfficial = officialSet.has(id);
        if (currentOfficial === entry.target || currentOfficial !== entry.official) continue;
        valid[id] = entry;
      }
      if (Object.keys(valid).length !== savedKeys.length) {
        this.savePinnedWorkspaces(valid);
      }
    }
    this.officialPinnedWorkspaceIds = resolvedOfficial;
    this.publishPinnedWorkspaces();
  }

  private customTitlesRecord(): Record<string, string> {
    const raw = this.state.customTitles;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const valid: Record<string, string> = {};
    for (const [id, title] of Object.entries(raw)) {
      if (typeof title === "string" && title.trim() !== "") valid[id] = title.trim();
    }
    return valid;
  }

  private nativeTitleOverridesRecord(): Record<string, NativeTitleOverride> {
    const raw = this.state.nativeTitleOverrides;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const valid: Record<string, NativeTitleOverride> = {};
    for (const [id, entry] of Object.entries(raw)) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.official === "string" &&
        typeof entry.target === "string" &&
        entry.target.trim() !== ""
      ) {
        valid[id] = { official: entry.official, target: entry.target.trim() };
      }
    }
    return valid;
  }

  private saveNativeTitleOverrides(overrides: Record<string, NativeTitleOverride>): void {
    const state: WorkspaceState = { ...this.state };
    if (Object.keys(overrides).length > 0) state.nativeTitleOverrides = overrides;
    else delete state.nativeTitleOverrides;
    this.data.writeJson(FILE, state);
    this.state = state;
  }

  setNativeTitleOverride(workspaceId: string, official: string, target: string): WorkspaceView {
    const trimmed = target.trim();
    if (!trimmed) {
      throw new RpcError("workspace/invalid-name", "Workspace name cannot be empty.");
    }
    const workspace = this.nativeWorkspaces?.find((item) => item.workspaceId === workspaceId);
    if (!workspace)
      throw new RpcError("workspace/not-found", `Unknown workspace ${workspaceId}`, {
        workspaceId,
      });
    const overrides = {
      ...this.nativeTitleOverridesRecord(),
      [workspaceId]: { official, target: trimmed },
    };
    this.saveNativeTitleOverrides(overrides);
    workspace.title = trimmed;
    workspace.updatedAt = new Date().toISOString();
    const visible = this.list().find((item) => item.workspaceId === workspaceId) ?? workspace;
    this.broadcast({ type: "upsert", workspace: visible });
    return visible;
  }

  removeNativeTitleOverride(workspaceId: string): void {
    const existing = this.nativeTitleOverridesRecord();
    if (!Object.hasOwn(existing, workspaceId)) return;
    const overrides = Object.fromEntries(
      Object.entries(existing).filter(([id]) => id !== workspaceId),
    );
    this.saveNativeTitleOverrides(overrides);
  }

  removePinnedWorkspaceOverride(workspaceId: string): void {
    const existing = this.pinnedWorkspaceOverrides();
    if (!Object.hasOwn(existing, workspaceId)) return;
    const overrides = Object.fromEntries(
      Object.entries(existing).filter(([id]) => id !== workspaceId),
    );
    this.savePinnedWorkspaces(overrides);
    this.publishPinnedWorkspaces();
  }

  private pinnedWorkspaceOverrides(): Record<string, PinnedWorkspaceOverride> {
    const raw = this.state.pinnedWorkspaceOverrides;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const valid: Record<string, PinnedWorkspaceOverride> = {};
    for (const [id, entry] of Object.entries(raw)) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.official === "boolean" &&
        typeof entry.target === "boolean"
      ) {
        valid[id] =
          typeof entry.pinnedAt === "number" && Number.isFinite(entry.pinnedAt)
            ? { official: entry.official, target: entry.target, pinnedAt: entry.pinnedAt }
            : { official: entry.official, target: entry.target };
      }
    }
    return valid;
  }

  private savePinnedWorkspaces(overrides: Record<string, PinnedWorkspaceOverride>): void {
    const state: WorkspaceState = { ...this.state };
    if (Object.keys(overrides).length > 0) state.pinnedWorkspaceOverrides = overrides;
    else delete state.pinnedWorkspaceOverrides;
    this.data.writeJson(FILE, state);
    this.state = state;
  }

  private publishPinnedWorkspaces(): void {
    const next = this.pinnedWorkspaceIds();
    if (
      next.length === this.publishedPinnedWorkspaces.length &&
      next.every((id, index) => id === this.publishedPinnedWorkspaces[index])
    )
      return;
    this.publishedPinnedWorkspaces = next;
    this.broadcast({ type: "pinnedWorkspaces", pinnedWorkspaceIds: next });
  }

  private setWorkspacePinned(
    workspaceId: unknown,
    pinned: unknown,
  ): { pinnedWorkspaceIds: string[] } {
    if (typeof workspaceId !== "string" || !workspaceId || typeof pinned !== "boolean")
      throw new RpcError("workspace/pin-invalid", "Invalid workspace pin request.");
    const visible = this.list();
    if (!visible.some((item) => item.workspaceId === workspaceId))
      throw new RpcError("workspace/not-found", `Unknown workspace ${workspaceId}`, {
        workspaceId,
      });
    const current = this.pinnedWorkspaceIds();
    if (current.includes(workspaceId) === pinned) {
      return { pinnedWorkspaceIds: current };
    }
    const official = this.officialPinnedWorkspaceIds.includes(workspaceId);
    const existing = this.pinnedWorkspaceOverrides();
    const overrides = Object.fromEntries(
      Object.entries(existing).filter(([id]) => id !== workspaceId),
    );
    if (pinned !== official) {
      if (pinned) {
        let maxPinnedAt = 0;
        for (const entry of Object.values(overrides)) {
          if (entry.pinnedAt !== undefined && entry.pinnedAt > maxPinnedAt)
            maxPinnedAt = entry.pinnedAt;
        }
        overrides[workspaceId] = {
          official,
          target: true,
          pinnedAt: Math.max(Date.now(), maxPinnedAt + 1),
        };
      } else {
        overrides[workspaceId] = { official, target: false };
      }
    }
    this.savePinnedWorkspaces(overrides);
    this.publishPinnedWorkspaces();
    return { pinnedWorkspaceIds: this.pinnedWorkspaceIds() };
  }

  get(workspaceId: string): WorkspaceView | undefined {
    if (this.remoteGroups.some((group) => group.workspaceId === workspaceId))
      throw new RpcError(
        "workspace/remote-read-only",
        "This operation requires a local workspace; remote project paths belong to their Host.",
      );
    return (this.nativeWorkspaces ?? this.state.items).find(
      (item) => item.workspaceId === workspaceId,
    );
  }

  harnessPreference(workspaceId: string): WorkspaceHarnessPreference {
    this.require(workspaceId);
    const raw = this.harnessPreferencesRecord();
    if (!Object.hasOwn(raw, workspaceId)) return { selection: { mode: "global" } };
    return this.parseHarnessPreference(raw[workspaceId]);
  }

  setHarnessSelection(workspaceId: string, selection: ProjectHarnessSelection): void {
    const current = this.harnessPreference(workspaceId);
    this.saveHarnessPreference(workspaceId, { ...current, selection });
  }

  rememberHarness(workspaceId: string, harnessId: string): void {
    const current = this.harnessPreference(workspaceId);
    if (current.lastHarnessId === harnessId) return;
    this.saveHarnessPreference(workspaceId, { ...current, lastHarnessId: harnessId });
  }

  removeHarnessPreference(workspaceId: string): void {
    const existing = this.harnessPreferencesRecord();
    if (!Object.hasOwn(existing, workspaceId)) return;
    const preferences = Object.fromEntries(
      Object.entries(existing).filter(([id]) => id !== workspaceId),
    );
    this.saveHarnessPreferences(preferences);
  }

  private harnessPreferencesRecord(): Record<string, WorkspaceHarnessPreference> {
    const raw: unknown = this.state.harnessPreferences;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return raw as Record<string, WorkspaceHarnessPreference>;
  }

  private parseHarnessPreference(raw: unknown): WorkspaceHarnessPreference {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { selection: { mode: "global" } };
    }
    const record = raw as Record<string, unknown>;
    const selection = projectHarnessSelectionSchema.safeParse(record.selection);
    if (!selection.success) return { selection: { mode: "global" } };
    const lastHarnessId = harnessIdSchema.safeParse(record.lastHarnessId);
    return lastHarnessId.success
      ? { selection: selection.data, lastHarnessId: String(lastHarnessId.data) }
      : { selection: selection.data };
  }

  private saveHarnessPreferences(preferences: Record<string, WorkspaceHarnessPreference>): void {
    const state: WorkspaceState = { ...this.state };
    if (Object.keys(preferences).length > 0) state.harnessPreferences = preferences;
    else delete state.harnessPreferences;
    this.data.writeJson(FILE, state);
    this.state = state;
  }

  private saveHarnessPreference(workspaceId: string, preference: WorkspaceHarnessPreference): void {
    this.saveHarnessPreferences({ ...this.harnessPreferencesRecord(), [workspaceId]: preference });
  }

  byExactPath(path: string): WorkspaceView | undefined {
    if (this.nativeWorkspaces) {
      if (!isAbsolute(path)) return undefined;
      const absolute = resolve(path);
      let multiRootMatch: WorkspaceView | undefined;
      for (const item of this.nativeWorkspaces) {
        if (!item.projectId) continue;
        const roots = this.nativeRoots.get(item.projectId);
        if (!roots?.some((root) => isAbsolute(root) && resolve(root) === absolute)) continue;
        if (roots.length === 1) return item;
        multiRootMatch ??= item;
      }
      return multiRootMatch;
    }
    return this.state.items.find((item) => item.path === path);
  }

  byPath(path: string): WorkspaceView | undefined {
    if (this.nativeWorkspaces) {
      const key = desktopProjectPathKey(path);
      const owner = this.nativeRootOwners.get(key);
      if (owner) return this.byProjectId(owner.projectId);
      if (this.nativeRootOwners.size > 0) return undefined;
      const fallback = nativeProjectRootOwners(
        this.nativeWorkspaces.flatMap((item) =>
          item.projectId
            ? [
                {
                  id: item.projectId,
                  name: item.title,
                  rootPaths: this.nativeRoots.get(item.projectId) ?? [],
                },
              ]
            : [],
        ),
      ).get(key);
      return fallback ? this.byProjectId(fallback.projectId) : undefined;
    }
    return this.state.items.find((item) => item.path === path);
  }

  /**
   * The folder whose Threads a local Workspace lists, without the folders of nested local
   * Workspaces, which list their own Threads. Remote or unknown Workspaces have none.
   */
  catalogScope(workspaceId: string): ThreadCatalogReadParams["scope"] {
    const local = this.list().filter((item) => !item.remote);
    const workspace = local.find((item) => item.workspaceId === workspaceId);
    if (!workspace) return undefined;
    if (workspace.projectId)
      return {
        projectId: workspace.projectId,
        legacyThreadIds: Object.keys(this.legacyAssignments)
          .filter((id) => this.legacyAssignments[id] === workspace.projectId)
          .slice(0, 1024),
        rootPaths: [...this.nativeRootOwners.values()]
          .filter((root) => root.projectId === workspace.projectId)
          .slice(0, 1024)
          .map((root) => root.path),
      };
    const excludeCwds = local.flatMap((item) => {
      const nested = relative(workspace.path, item.path);
      return nested !== "" &&
        !isAbsolute(nested) &&
        nested !== ".." &&
        !nested.startsWith(`..${sep}`)
        ? [item.path]
        : [];
    });
    return { cwd: workspace.path, excludeCwds: excludeCwds.slice(0, 1_024) };
  }

  ownerOf(sessionId: string): WorkspaceView | undefined {
    return this.list().find((item) => item.sessionIds.includes(sessionId));
  }

  /** The native-project Workspace of a Thread whose sidebar membership has not caught up. */
  byProjectId(projectId: string | null | undefined): WorkspaceView | undefined {
    return projectId == null
      ? undefined
      : this.nativeWorkspaces?.find((item) => item.projectId === projectId);
  }

  isArchived(sessionId: string): boolean {
    return this.archivedSessionIds().includes(sessionId);
  }
  /** Local owner facts used for local catalog reconciliation and archive notifications. */
  localArchivedSessionIds(): string[] {
    return [...(this.referenceArchives ?? this.state.archivedSessionIds)];
  }
  /** Combined navigation projection; never an input to either owner's reconciliation. */
  archivedSessionIds(): string[] {
    return [...new Set([...this.localArchivedSessionIds(), ...this.remoteArchives])];
  }

  create(path: string, referenceOnly = false): { workspace: WorkspaceView; created: boolean } {
    const absolute = workspacePath(path);
    if (!referenceOnly && (!existsSync(absolute) || !statSync(absolute).isDirectory())) {
      throw new RpcError("workspace/invalid-path", `Not a directory: ${absolute}`, { path });
    }
    const existing = this.byPath(absolute);
    if (existing !== undefined) {
      if (!referenceOnly && existing.origin !== "web") {
        existing.origin = "web";
        this.touch(existing);
      }
      return { workspace: existing, created: false };
    }
    const now = new Date().toISOString();
    const workspace: WorkspaceView = {
      workspaceId: randomUUID(),
      path: absolute,
      title: basename(absolute) || absolute,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
      origin: referenceOnly ? "codexhost" : "web",
    };
    const displayOrder =
      this.state.displayOrder && this.state.displayOrder.length > 0
        ? [
            ...this.state.displayOrder.filter((id) => id !== workspace.workspaceId),
            workspace.workspaceId,
          ]
        : this.state.displayOrder;
    const state: WorkspaceState = {
      ...this.state,
      items: [...this.state.items, workspace],
      deletedPaths: (this.state.deletedPaths ?? []).filter(
        (deletedPath) => deletedPath !== absolute,
      ),
      ...(displayOrder !== undefined ? { displayOrder } : {}),
    };
    this.data.writeJson(FILE, state);
    this.state = state;
    if (this.referenceProjectRoots.has(absolute)) this.referenceSectionWorkspaceIdsDirty = true;
    this.broadcast({ type: "upsert", workspace });
    this.broadcast({
      type: "order",
      workspaceIds: this.list().map((item) => item.workspaceId),
    });
    return { workspace, created: true };
  }

  /** Attach a session to the workspace owning `cwd` (creating one when needed). */
  attachSession(
    sessionId: string,
    workspaceId: string | undefined,
    cwd: string | undefined,
  ): WorkspaceView {
    let workspace = workspaceId === undefined ? undefined : this.get(workspaceId);
    if (workspace === undefined && cwd !== undefined)
      workspace = this.byPath(resolve(cwd)) ?? this.create(cwd).workspace;
    if (workspace === undefined)
      throw new RpcError("workspace/invalid-path", "Session needs a workspace or cwd", {
        path: cwd ?? "",
      });
    if (!workspace.sessionIds.includes(sessionId)) {
      workspace.sessionIds.unshift(sessionId);
      this.touch(workspace);
    }
    return workspace;
  }

  /** Mirror an authoritative CH cwd as a Web navigation entry, never mkdir or change the Thread. */
  attachReferencedSession(
    sessionId: string,
    cwd: string,
    title?: string,
  ): WorkspaceView | undefined {
    const workspace = this.referenceWorkspace(cwd);
    if (!workspace) return undefined;
    const customTitle = this.customTitlesRecord()[workspace.workspaceId];
    if (
      customTitle === undefined &&
      title &&
      workspace.origin !== "web" &&
      workspace.title !== title
    ) {
      workspace.title = title;
      this.touch(workspace);
    }
    if (!workspace.sessionIds.includes(sessionId)) {
      workspace.sessionIds.push(sessionId);
      this.touch(workspace);
    }
    return workspace;
  }

  /** Mirror one complete CH workspace snapshot, saving and publishing only final changes. */
  syncReferencedSessions(
    sessions: readonly { sessionId: string; cwd: string; title?: string }[],
    groups: Map<string, string | undefined>,
    projectless: ReadonlySet<string> = new Set(),
    projects: readonly NativeProject[] = [],
  ): void {
    const before = new Map(
      this.list().map((workspace) => [workspace.workspaceId, JSON.stringify(workspace)]),
    );
    const items = this.state.items.map((workspace) => ({
      ...workspace,
      sessionIds: [...workspace.sessionIds],
    }));
    const customTitles = this.customTitlesRecord();
    const byPath = new Map(items.map((workspace) => [workspace.path, workspace]));
    const members = new Map<string, Set<string>>();
    const now = new Date().toISOString();
    const deletedPaths = new Set(this.state.deletedPaths);
    const roots = projectRoots(projects);
    const rootPaths = new Set(roots.map((root) => root.path));
    for (const { path, title, listings } of roots) {
      if (deletedPaths.has(path)) continue;
      let workspace = byPath.get(path);
      if (!workspace) {
        workspace = {
          workspaceId: randomUUID(),
          path,
          title,
          sessionIds: [],
          createdAt: now,
          updatedAt: now,
          origin: "codexhost",
        };
        items.push(workspace);
        byPath.set(path, workspace);
      } else {
        const customTitle = customTitles[workspace.workspaceId];
        if (customTitle !== undefined) workspace.title = customTitle;
        else if (workspace.origin !== "web") workspace.title = title;
        else if (isLegacyDefaultTitle(workspace.title, path, listings)) workspace.title = title;
      }
    }
    for (const { sessionId, cwd, title } of sessions) {
      let workspace = byPath.get(resolve(cwd));
      if (!workspace) {
        const path = workspacePath(cwd);
        if (deletedPaths.has(path)) continue;
        workspace = byPath.get(path);
        if (!workspace) {
          workspace = {
            workspaceId: randomUUID(),
            path,
            title: basename(path) || path,
            sessionIds: [],
            createdAt: now,
            updatedAt: now,
            origin: "codexhost",
          };
          items.push(workspace);
          byPath.set(path, workspace);
        }
      }
      const customTitle = customTitles[workspace.workspaceId];
      if (customTitle !== undefined) workspace.title = customTitle;
      else if (title && workspace.origin !== "web") workspace.title = title;
      let ids = members.get(workspace.workspaceId);
      if (!ids) {
        ids = new Set(workspace.sessionIds);
        members.set(workspace.workspaceId, ids);
      }
      if (!ids.has(sessionId)) {
        ids.add(sessionId);
        workspace.sessionIds.push(sessionId);
      }
    }
    // Native project roots follow the GUI project order until workspaces are reordered in Web;
    // every other workspace keeps its place after them.
    const ordered = this.state.manualOrder
      ? items
      : [
          ...roots.flatMap((root) => byPath.get(root.path) ?? []),
          ...items.filter((workspace) => !rootPaths.has(workspace.path)),
        ];
    let changed =
      ordered.length !== this.state.items.length ||
      ordered.some(
        (workspace, index) => workspace.workspaceId !== this.state.items[index]?.workspaceId,
      );
    const originals = new Map(
      this.state.items.map((workspace) => [workspace.workspaceId, workspace]),
    );
    for (const workspace of ordered) {
      const original = originals.get(workspace.workspaceId);
      if (
        !original ||
        original.title !== workspace.title ||
        original.sessionIds.length !== workspace.sessionIds.length ||
        original.sessionIds.some((id, index) => id !== workspace.sessionIds[index])
      ) {
        workspace.updatedAt = now;
        changed = true;
      }
    }
    if (changed) {
      const currentOrder = this.state.displayOrder;
      const appendedIds =
        currentOrder && currentOrder.length > 0
          ? ordered
              .filter(
                (workspace) =>
                  !originals.has(workspace.workspaceId) &&
                  !currentOrder.includes(workspace.workspaceId),
              )
              .map((workspace) => workspace.workspaceId)
          : [];
      const state: WorkspaceState = {
        ...this.state,
        items: ordered,
        ...(appendedIds.length > 0
          ? { displayOrder: [...(currentOrder ?? []), ...appendedIds] }
          : {}),
      };
      this.data.writeJson(FILE, state);
      this.state = state;
    }
    this.referenceProjectRoots = rootPaths;
    this.referenceGroups = groups;
    this.referenceProjectless = projectless;
    const after = this.list();
    const ids = new Set(after.map((workspace) => workspace.workspaceId));
    for (const workspaceId of before.keys())
      if (!ids.has(workspaceId)) this.broadcast({ type: "remove", workspaceId });
    for (const workspace of after)
      if (before.get(workspace.workspaceId) !== JSON.stringify(workspace))
        this.broadcast({ type: "upsert", workspace });
    const workspaceIds = [...ids];
    if (JSON.stringify([...before.keys()]) !== JSON.stringify(workspaceIds))
      this.broadcast({ type: "order", workspaceIds });
    this.publishPinnedWorkspaces();
  }

  /** An actual Web submission makes its selected folder an explicit Web workspace. */
  selectReferenceWorkspace(cwd: string): void {
    const workspace = this.referenceWorkspace(cwd);
    if (workspace && workspace.origin !== "web") {
      workspace.origin = "web";
      this.touch(workspace);
    }
  }

  private referenceWorkspace(cwd: string): WorkspaceView | undefined {
    const path = workspacePath(cwd);
    if (this.state.deletedPaths?.includes(path)) return undefined;
    return this.byPath(path) ?? this.create(path, true).workspace;
  }

  detachSession(sessionId: string): void {
    if (this.nativeWorkspaces) {
      for (const workspace of this.nativeWorkspaces) {
        if (!workspace.sessionIds.includes(sessionId)) continue;
        workspace.sessionIds = workspace.sessionIds.filter((id) => id !== sessionId);
        this.broadcast({ type: "upsert", workspace });
      }
      return;
    }
    for (const workspace of this.state.items) {
      const index = workspace.sessionIds.indexOf(sessionId);
      if (index >= 0) {
        workspace.sessionIds.splice(index, 1);
        this.touch(workspace);
      }
    }
  }

  /** Removes a deleted Session ID from persisted workspace lists, pins, and archives. */
  forgetSession(sessionId: string): void {
    if (!sessionId) return;
    let changed = false;
    const nextArchived = this.state.archivedSessionIds.filter((id) => id !== sessionId);
    if (nextArchived.length !== this.state.archivedSessionIds.length) {
      this.state.archivedSessionIds = nextArchived;
      this.broadcast({ type: "archived", archivedSessionIds: this.archivedSessionIds() });
      changed = true;
    }
    const nextPinned = this.state.pinnedSessionIds.filter((id) => id !== sessionId);
    if (nextPinned.length !== this.state.pinnedSessionIds.length) {
      this.state.pinnedSessionIds = nextPinned;
      this.pinnedSetCache = undefined;
      this.broadcast({ type: "pinned", pinnedSessionIds: this.pinnedSessionIds() });
      changed = true;
    }
    for (const workspace of this.state.items) {
      if (workspace.sessionIds.includes(sessionId)) {
        workspace.sessionIds = workspace.sessionIds.filter((id) => id !== sessionId);
        changed = true;
      }
    }
    if (changed) this.save();
  }

  register(rpc: RpcRegistry, streams: StreamRegistry, commands?: ProjectCommands): void {
    rpc.register("workspace/create", async (args) => {
      const { path } = requestOf<{ path: string }>(args);
      return (await commands?.create(path)) ?? this.create(path);
    });
    rpc.register("workspace/initializeDefault", async () => {
      if (this.usesNativeProjects) return undefined;
      if (this.state.items.length > 0 || this.state.deletedPaths?.includes(this.defaultDirectory))
        return undefined;
      if (!this.referenceOnlyDefault) mkdirSync(this.defaultDirectory, { recursive: true });
      return {
        workspace:
          (this.referenceOnlyDefault ? this.list()[0] : undefined) ??
          this.create(this.defaultDirectory, this.referenceOnlyDefault).workspace,
      };
    });
    rpc.register("workspace/rename", async (args) => {
      const request = requestOf<{ workspaceId: string; title: string }>(args);
      const trimmed = typeof request.title === "string" ? request.title.trim() : "";
      if (!trimmed) {
        throw new RpcError("workspace/invalid-name", "Workspace name cannot be empty.");
      }
      const native = await commands?.rename(request.workspaceId, trimmed);
      if (native) return native;
      const workspace = this.require(request.workspaceId);
      workspace.title = trimmed;
      const defaultTitle = basename(workspace.path) || workspace.path;
      const nextCustomTitles = { ...this.customTitlesRecord() };
      if (trimmed === defaultTitle && !this.referenceProjectRoots.has(workspace.path)) {
        delete nextCustomTitles[workspace.workspaceId];
      } else {
        nextCustomTitles[workspace.workspaceId] = trimmed;
      }
      if (Object.keys(nextCustomTitles).length > 0) {
        this.state.customTitles = nextCustomTitles;
      } else {
        delete this.state.customTitles;
      }
      this.touch(workspace);
      return { workspace };
    });
    rpc.register("workspace/delete", async (args) => {
      const request = requestOf<{ workspaceId: string }>(args);
      const native = await commands?.delete(request.workspaceId);
      if (native) return native;
      const workspace = this.require(request.workspaceId);
      const {
        displayOrder: currentDisplayOrder,
        pinnedWorkspaceOverrides: currentPinnedOverrides,
        harnessPreferences: currentHarnessPreferences,
        customTitles: currentCustomTitles,
        nativeTitleOverrides: currentNativeTitleOverrides,
        ...stateWithoutOrderOrPins
      } = this.state;
      void currentPinnedOverrides;
      void currentHarnessPreferences;
      void currentCustomTitles;
      void currentNativeTitleOverrides;
      const nextDisplayOrder = currentDisplayOrder?.filter((id) => id !== request.workspaceId);
      const nextPinnedOverrides = Object.fromEntries(
        Object.entries(this.pinnedWorkspaceOverrides()).filter(
          ([id]) => id !== request.workspaceId,
        ),
      );
      const nextHarnessPreferences = Object.fromEntries(
        Object.entries(this.harnessPreferencesRecord()).filter(
          ([id]) => id !== request.workspaceId,
        ),
      );
      const nextCustomTitles = Object.fromEntries(
        Object.entries(this.customTitlesRecord()).filter(([id]) => id !== request.workspaceId),
      );
      const nextNativeTitleOverrides = Object.fromEntries(
        Object.entries(this.nativeTitleOverridesRecord()).filter(
          ([id]) => id !== request.workspaceId,
        ),
      );
      const nextProjectSectionOverrides = Object.fromEntries(
        Object.entries(this.state.projectSectionOverrides ?? {}).filter(
          ([id]) => id !== request.workspaceId,
        ),
      );
      const nextProjectSectionOrder = Object.fromEntries(
        Object.entries(this.state.projectSectionOrder ?? {}).flatMap(([sectionId, ids]) => {
          const remaining = ids.filter((id) => id !== request.workspaceId);
          return remaining.length > 1 ? [[sectionId, remaining]] : [];
        }),
      );
      const hadSectionOverride =
        Object.keys(nextProjectSectionOverrides).length !==
          Object.keys(this.state.projectSectionOverrides ?? {}).length ||
        JSON.stringify(nextProjectSectionOrder) !==
          JSON.stringify(this.state.projectSectionOrder ?? {});
      const {
        projectSectionOverrides: _prevSectionOverrides,
        projectSectionOrder: _prevSectionOrder,
        ...restState
      } = stateWithoutOrderOrPins;
      void _prevSectionOverrides;
      void _prevSectionOrder;
      const state: WorkspaceState = {
        ...restState,
        items: this.state.items.filter((item) => item.workspaceId !== request.workspaceId),
        deletedPaths: [...(this.state.deletedPaths ?? []), workspace.path],
        ...(nextDisplayOrder && nextDisplayOrder.length > 0
          ? { displayOrder: nextDisplayOrder }
          : {}),
        ...(Object.keys(nextPinnedOverrides).length > 0
          ? { pinnedWorkspaceOverrides: nextPinnedOverrides }
          : {}),
        ...(Object.keys(nextHarnessPreferences).length > 0
          ? { harnessPreferences: nextHarnessPreferences }
          : {}),
        ...(Object.keys(nextCustomTitles).length > 0 ? { customTitles: nextCustomTitles } : {}),
        ...(Object.keys(nextNativeTitleOverrides).length > 0
          ? { nativeTitleOverrides: nextNativeTitleOverrides }
          : {}),
        ...(Object.keys(nextProjectSectionOverrides).length > 0
          ? { projectSectionOverrides: nextProjectSectionOverrides }
          : {}),
        ...(Object.keys(nextProjectSectionOrder).length > 0
          ? { projectSectionOrder: nextProjectSectionOrder }
          : {}),
      };
      this.data.writeJson(FILE, state);
      this.state = state;
      this.broadcast({ type: "remove", workspaceId: request.workspaceId });
      this.publishPinnedWorkspaces();
      if (
        hadSectionOverride ||
        this.officialThreadSections?.some(({ workspaceIds }) =>
          workspaceIds?.includes(workspace.workspaceId),
        )
      ) {
        if (this.officialThreadSections) {
          this.officialThreadSections = this.officialThreadSections.map((section) => {
            if (!section.workspaceIds?.includes(workspace.workspaceId)) return section;
            const { workspaceIds, ...rest } = section;
            const remaining = workspaceIds.filter((id) => id !== workspace.workspaceId);
            return remaining.length ? { ...rest, workspaceIds: remaining } : rest;
          });
        }
        this.publishProjectSections();
      }
      return { deleted: true };
    });
    rpc.register("workspace/moveWorkspaceToSection", async (args) => {
      const request = requestOf<{
        workspaceId?: unknown;
        sectionId?: unknown;
        beforeWorkspaceId?: unknown;
      } | null>(args);
      return this.moveWorkspaceToSection(
        request?.workspaceId,
        request?.sectionId,
        request?.beforeWorkspaceId,
      );
    });
    rpc.register("workspace/setWorkspacePinned", async (args) => {
      const request = requestOf<{ workspaceId?: unknown; pinned?: unknown } | null>(args);
      return this.setWorkspacePinned(request?.workspaceId, request?.pinned);
    });
    rpc.register("workspace/insertBefore", async (args) => {
      const request = requestOf<{ workspaceId: string; beforeWorkspaceId?: string }>(args);
      const native = await commands?.insertBefore(request.workspaceId, request.beforeWorkspaceId);
      if (native) return native;
      return this.reorderDisplayOrder(request.workspaceId, request.beforeWorkspaceId);
    });
    rpc.register("workspace/insertSessionBefore", async (args) => {
      const request = requestOf<{
        workspaceId: string;
        sessionId: string;
        beforeSessionId?: string;
      }>(args);
      const native = await commands?.insertSessionBefore(
        request.workspaceId,
        request.sessionId,
        request.beforeSessionId,
      );
      if (native) return native;
      const workspace = this.require(request.workspaceId);
      if (!this.state.items.includes(workspace))
        throw new RpcError(
          "workspace/not-found",
          `Unknown local workspace ${request.workspaceId}`,
          {
            workspaceId: request.workspaceId,
          },
        );
      const updatedAt = new Date().toISOString();
      const updates = new Map<WorkspaceView, WorkspaceView>();
      for (const item of this.state.items) {
        if (item === workspace) {
          updates.set(item, {
            ...item,
            sessionIds: insertSessionId(
              item.sessionIds,
              request.sessionId,
              request.beforeSessionId,
            ),
            updatedAt,
          });
        } else if (item.sessionIds.includes(request.sessionId)) {
          updates.set(item, {
            ...item,
            sessionIds: item.sessionIds.filter((id) => id !== request.sessionId),
            updatedAt,
          });
        }
      }
      const before = this.list().map((item) => ({ ...item }));
      this.data.writeJson(FILE, {
        ...this.state,
        items: this.state.items.map((item) => updates.get(item) ?? item),
      });
      // Keep existing Workspace references current after the complete move is saved.
      for (const [item, next] of updates) Object.assign(item, next);
      this.publishWorkspaceChanges(before);
      return { workspace };
    });
    const setMembership =
      (
        key: "archivedSessionIds" | "pinnedSessionIds",
        frame: "archived" | "pinned",
        add: boolean,
      ) =>
      async (args: Record<string, unknown>) => {
        const { sessionId } = requestOf<{ sessionId: string }>(args);
        const current = this.state[key].filter((id) => id !== sessionId);
        if (add) current.push(sessionId);
        this.state[key] = current;
        if (key === "pinnedSessionIds") this.pinnedSetCache = undefined;
        this.save();
        const visible =
          key === "pinnedSessionIds" ? this.pinnedSessionIds() : this.archivedSessionIds();
        this.broadcast({ type: frame, [key]: visible });
        return { [key]: visible };
      };
    rpc.register("workspace/archiveSession", setMembership("archivedSessionIds", "archived", true));
    rpc.register(
      "workspace/unarchiveSession",
      setMembership("archivedSessionIds", "archived", false),
    );
    rpc.register("workspace/deleteSession", (args) => {
      const sessionId = String(requestOf<{ sessionId?: string }>(args).sessionId ?? "");
      if (sessionId) this.forgetSession(sessionId);
      return {};
    });
    rpc.register("workspace/pinSession", setMembership("pinnedSessionIds", "pinned", true));
    rpc.register("workspace/unpinSession", setMembership("pinnedSessionIds", "pinned", false));
    streams.register("workspace/follow", (args, sink) => {
      const capable =
        Object.hasOwn(args, THREAD_SECTION_CAPABILITY) && args[THREAD_SECTION_CAPABILITY] === true;
      this.followers.set(sink, capable);
      sink.onClose(() => this.followers.delete(sink));
      sink.push({
        type: "baseline",
        value: {
          items: this.list(),
          pinnedSessionIds: this.pinnedSessionIds(),
          pinnedWorkspaceIds: this.pinnedWorkspaceIds(),
          threadSections: capable ? this.referenceThreadSections : this.legacyThreadSections,
          ...(capable && this.referenceThreadSectionsV1
            ? { [THREAD_SECTION_CAPABILITY]: true }
            : {}),
          ...(capable && this.referenceThreadSectionsComplete
            ? { threadSectionsComplete: true }
            : {}),
          archivedSessionIds: this.archivedSessionIds(),
          ...(this.referenceOnlyDefault ? { canStartProjectless: true } : {}),
        },
      });
    });
  }

  private require(workspaceId: string): WorkspaceView {
    const workspace = this.get(workspaceId);
    if (workspace === undefined)
      throw new RpcError("workspace/not-found", `Unknown workspace ${workspaceId}`, {
        workspaceId,
      });
    return workspace;
  }
}
