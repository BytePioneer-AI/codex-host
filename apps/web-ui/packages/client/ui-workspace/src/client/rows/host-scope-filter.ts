/**
 * Pure state, persistence, and filtering helpers for the sidebar host &
 * workspace scope filter. Keeps storage parsing defensive and preserves saved
 * per-host workspace subsets when a remote host disconnects or disappears.
 */
import { scopeRelayV2StorageKey } from "@deepseek-ai/dsh-client-store";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";

export const HOST_SCOPE_FILTER_STORAGE_KEY = "codexhost.sidebar.hostScopeFilter.v1";
export const APPLY_HOST_SCOPE_WORKSPACE_SELECTION_EVENT =
  "codexhost:apply-host-scope-workspace-selection";

export interface ApplyHostScopeWorkspaceSelectionDetail {
  hostId: string;
  workspaceIds: string[];
}

export type HostScopeTarget = "all" | "local" | string;

export interface PerHostWorkspaceScope {
  mode: "all" | "selected";
  workspaceIds: string[];
}

export interface HostScopeFilterState {
  /** Which host to display: "all", "local", or a specific remote hostId. */
  selectedHost: HostScopeTarget;
  /** Per-host workspace subset configuration (keyed by "local" or remote hostId). */
  perHost: Record<string, PerHostWorkspaceScope>;
  /** Optional user-defined display order of host keys (excluding "all"). */
  hostOrder?: string[];
}

export interface HostSummary {
  /** Stable host key: "local" or a remote hostId. */
  key: string;
  /** Remote host identifier; absent for the local host. */
  hostId?: string;
  /** Remote host display name; absent for the local host. */
  displayName?: string;
  /** Remote connection state ("connected" | "connecting" | "disconnected" | ...). */
  state?: string;
  /** Optional configured host tag color. */
  color?: string;
  /** Number of workspaces belonging to this host. */
  workspaceCount: number;
  /** Workspaces belonging to this host in their incoming order. */
  workspaces: WorkspaceView[];
}

export type SessionFilterInput =
  | string
  | {
      readonly id: string;
      readonly remote?: { readonly hostId: string } | null | undefined;
      readonly projectionValues?:
        { readonly remoteHost?: { readonly hostId: string } | null | undefined } | undefined;
    };

export const DEFAULT_HOST_SCOPE_FILTER_STATE: HostScopeFilterState = {
  selectedHost: "all",
  perHost: {},
};

/** Whether any workspace belongs to a remote host. */
export function hasRemoteWorkspaces(workspaces: readonly WorkspaceView[]): boolean {
  return workspaces.some((workspace) => workspace.remote !== undefined);
}

/**
 * Whether a workspace or derived group is the synthetic per-host fallback bucket
 * for remote sessions outside any registered remote project (or a host placeholder
 * when a remote host has zero projects).
 */
export function isRemoteFallbackWorkspace(workspace: {
  readonly remote?: unknown;
  readonly path?: string | undefined;
  readonly cwd?: string | undefined;
}): boolean {
  if (workspace.remote === undefined) return false;
  const dir = workspace.path ?? workspace.cwd;
  return dir === undefined || dir.trim() === "";
}

/** Use Host membership before scope filtering, linked-root projection and sidebar folding. */
export function assignedSessionIds(workspaces: readonly WorkspaceView[]): ReadonlySet<SessionId> {
  const assigned = new Set<SessionId>();
  for (const workspace of workspaces) {
    if (isRemoteFallbackWorkspace(workspace)) continue;
    for (const id of workspace.sessionIds) assigned.add(id);
  }
  return assigned;
}

/** Whether any workspace belongs to a peer-hub remote host (`remote-peer:*`). */
export function hasRemotePeerWorkspaces(workspaces: readonly WorkspaceView[]): boolean {
  return workspaces.some(
    (workspace) => workspace.remote?.hostId.startsWith("remote-peer:") === true,
  );
}

/**
 * Derive available hosts from the workspace list: `"local"` (whenever local
 * workspaces exist or any remote workspace exists) followed by each unique
 * `remote.hostId` with online/connecting hosts first and offline hosts sunk to
 * the bottom in stable appearance order. When `hostOrder` is supplied, matching
 * hosts strictly follow that user order while unseen hosts append using the
 * same online-first, offline-last default order and absent keys are ignored.
 */
export function deriveAvailableHosts(
  workspaces: readonly WorkspaceView[],
  hostOrder?: readonly string[],
): HostSummary[] {
  const localWorkspaces: WorkspaceView[] = [];
  const remoteByHostId = new Map<string, HostSummary>();

  for (const workspace of workspaces) {
    const remote = workspace.remote;
    if (remote === undefined) {
      localWorkspaces.push(workspace);
      continue;
    }
    const existing = remoteByHostId.get(remote.hostId);
    if (existing !== undefined) {
      existing.workspaces.push(workspace);
      existing.workspaceCount += 1;
      if (existing.color === undefined && remote.color !== undefined) {
        existing.color = remote.color;
      }
    } else {
      remoteByHostId.set(remote.hostId, {
        key: remote.hostId,
        hostId: remote.hostId,
        displayName: remote.displayName,
        state: remote.state,
        ...(remote.color !== undefined ? { color: remote.color } : {}),
        workspaceCount: 1,
        workspaces: [workspace],
      });
    }
  }

  if (localWorkspaces.length === 0 && remoteByHostId.size === 0) return [];

  const onlineOrConnectingRemotes: HostSummary[] = [];
  const offlineRemotes: HostSummary[] = [];
  for (const remoteHost of remoteByHostId.values()) {
    if (remoteHost.state === "connected" || remoteHost.state === "connecting") {
      onlineOrConnectingRemotes.push(remoteHost);
    } else {
      offlineRemotes.push(remoteHost);
    }
  }

  const defaultOrdered: HostSummary[] = [
    {
      key: "local",
      workspaceCount: localWorkspaces.length,
      workspaces: localWorkspaces,
    },
    ...onlineOrConnectingRemotes,
    ...offlineRemotes,
  ];

  if (hostOrder === undefined || hostOrder.length === 0) return defaultOrdered;

  const remaining = new Map(defaultOrdered.map((host) => [host.key, host]));
  const ordered: HostSummary[] = [];
  for (const key of hostOrder) {
    const match = remaining.get(key);
    if (match !== undefined) {
      ordered.push(match);
      remaining.delete(key);
    }
  }
  for (const host of remaining.values()) {
    ordered.push(host);
  }
  return ordered;
}

/**
 * Reconcile saved filter state against current workspaces: if `selectedHost`
 * points to a host that is no longer present, fall back to `"all"` in the
 * effective view while preserving saved `perHost` subset preferences.
 */
export function reconcileHostScopeFilter(
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
): HostScopeFilterState {
  if (state.selectedHost === "all") return state;
  const hosts = deriveAvailableHosts(workspaces);
  if (hosts.some((host) => host.key === state.selectedHost)) return state;
  return {
    ...state,
    selectedHost: "all",
  };
}

/**
 * Prune persisted filter state against a loaded workspace snapshot: reset a
 * disappeared remote `selectedHost` back to `"all"`, drop disappeared remote
 * `perHost` entries (except hosts still awaiting initial sync in
 * `options.preserveHostKeys`), and remove stale `workspaceIds` from remaining
 * hosts. Returns the original reference when nothing changed.
 */
export function pruneUnavailableHostScopeFilter(
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
  options?: { readonly preserveHostKeys?: ReadonlySet<string> },
): HostScopeFilterState {
  const hosts = deriveAvailableHosts(workspaces);
  const hostByKey = new Map(hosts.map((host) => [host.key, host]));
  const preserveHostKeys = options?.preserveHostKeys;

  const selectedHost =
    state.selectedHost !== "all" &&
    state.selectedHost !== "local" &&
    !hostByKey.has(state.selectedHost)
      ? "all"
      : state.selectedHost;

  let changed = selectedHost !== state.selectedHost;
  const nextPerHost: Record<string, PerHostWorkspaceScope> = {};

  for (const [hostKey, scope] of Object.entries(state.perHost)) {
    const host = hostByKey.get(hostKey);
    if (host === undefined) {
      if (hostKey !== "local") {
        if (preserveHostKeys?.has(hostKey) === true) {
          nextPerHost[hostKey] = scope;
        } else {
          changed = true;
        }
        continue;
      }
      if (scope.workspaceIds.length > 0) {
        changed = true;
        nextPerHost[hostKey] = { mode: scope.mode, workspaceIds: [] };
      } else {
        nextPerHost[hostKey] = scope;
      }
      continue;
    }

    if (
      hostKey !== "local" &&
      (host.state !== "connected" || preserveHostKeys?.has(hostKey) === true)
    ) {
      nextPerHost[hostKey] = scope;
      continue;
    }

    const validIds = new Set<string>(host.workspaces.map((workspace) => workspace.workspaceId));
    const filteredIds = scope.workspaceIds.filter((id) => validIds.has(id));
    if (filteredIds.length !== scope.workspaceIds.length) {
      changed = true;
      if (hostKey !== "local" && filteredIds.length === 0) {
        // Drop exhausted remote subsets back to "all" instead of trapping the host in an empty selection.
        continue;
      }
      nextPerHost[hostKey] = { mode: scope.mode, workspaceIds: filteredIds };
    } else {
      nextPerHost[hostKey] = scope;
    }
  }

  if (!changed) return state;
  return {
    selectedHost,
    perHost: nextPerHost,
    ...(state.hostOrder !== undefined && state.hostOrder.length > 0
      ? { hostOrder: state.hostOrder }
      : {}),
  };
}

/**
 * Whether any host or visible per-host workspace subset filter is currently active.
 */
export function isHostScopeFiltered(
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
): boolean {
  const effective = reconcileHostScopeFilter(state, workspaces);
  if (effective.selectedHost !== "all") return true;
  const hosts = deriveAvailableHosts(workspaces);
  return hosts.some((host) => effective.perHost[host.key]?.mode === "selected");
}

/** Filter workspaces by selected host and per-host workspace subsets. */
export function filterWorkspacesByHostScope(
  workspaces: readonly WorkspaceView[],
  state: HostScopeFilterState,
): WorkspaceView[] {
  const effective = reconcileHostScopeFilter(state, workspaces);
  return workspaces.filter((workspace) => {
    const hostKey = workspace.remote?.hostId ?? "local";
    if (effective.selectedHost === "local") {
      if (workspace.remote !== undefined) return false;
    } else if (effective.selectedHost !== "all") {
      if (workspace.remote?.hostId !== effective.selectedHost) return false;
    }
    const hostScope = effective.perHost[hostKey];
    if (hostScope?.mode === "selected") {
      return hostScope.workspaceIds.includes(workspace.workspaceId);
    }
    return true;
  });
}

function sessionIdOf(session: SessionFilterInput): string {
  return typeof session === "string" ? session : session.id;
}

function sessionHostKey(session: SessionFilterInput): string {
  if (typeof session === "string") return "local";
  return session.remote?.hostId ?? session.projectionValues?.remoteHost?.hostId ?? "local";
}

/**
 * Whether ungrouped local sessions are included under the active host scope.
 * Gates local-only projectless session creation in Recents.
 */
export function hostScopeIncludesUngroupedLocal(
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
): boolean {
  if (!hasRemoteWorkspaces(workspaces)) return true;
  const effective = reconcileHostScopeFilter(state, workspaces);
  const localIncluded = effective.selectedHost === "all" || effective.selectedHost === "local";
  return localIncluded && effective.perHost["local"]?.mode !== "selected";
}

/**
 * Whether local catalog pagination (`list.hasMore` / `list.loading`) can still
 * yield sessions within the active host & workspace scope.
 */
export function hostScopeIncludesLocalSessions(
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
  visibleWorkspaces: readonly WorkspaceView[] = filterWorkspacesByHostScope(workspaces, state),
): boolean {
  if (!hasRemoteWorkspaces(workspaces)) return true;
  const effective = reconcileHostScopeFilter(state, workspaces);
  const localIncluded = effective.selectedHost === "all" || effective.selectedHost === "local";
  if (!localIncluded) return false;
  if (effective.perHost["local"]?.mode !== "selected") return true;
  return visibleWorkspaces.some((workspace) => workspace.remote === undefined);
}

/**
 * Whether catalog pagination (`list.hasMore` / `list.loading`) can still yield
 * sessions within the active host & workspace scope, covering both local paging
 * and unloaded sessions on scoped remote hosts.
 */
export function hostScopeHasMoreSessions(
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
  visibleWorkspaces: readonly WorkspaceView[],
  list: {
    readonly hasMore?: boolean | undefined;
    readonly byId: Readonly<Record<string, unknown>>;
  },
  options?: {
    readonly archivedSessionIds?: ReadonlySet<string> | undefined;
    readonly archivedFilter?: "default" | "show" | "only" | undefined;
    readonly unassignedOnly?: boolean;
  },
): boolean {
  if (list.hasMore !== true) return false;
  const includesLocal = options?.unassignedOnly
    ? hostScopeIncludesUngroupedLocal(state, workspaces)
    : hostScopeIncludesLocalSessions(state, workspaces, visibleWorkspaces);
  if (includesLocal) return true;
  const archived = options?.archivedSessionIds;
  const filter = options?.archivedFilter ?? "default";
  return visibleWorkspaces.some(
    (workspace) =>
      workspace.remote !== undefined &&
      (!options?.unassignedOnly || isRemoteFallbackWorkspace(workspace)) &&
      workspace.sessionIds.some((id) => {
        if (list.byId[id] !== undefined) return false;
        const isArchived = archived?.has(id) === true;
        if (filter === "show") return true;
        if (filter === "only") return isArchived;
        return !isArchived;
      }),
  );
}

/**
 * Filter flat-list sessions by the active host & workspace scope:
 * - Unfiltered: returns all sessions unchanged.
 * - Filtered: keeps sessions belonging to the visible workspaces, plus
 *   ungrouped sessions of any included host that is in `mode: "all"`.
 *   When `rootOf` is provided, non-root delegation descendants follow their top-level
 *   root's host & workspace visibility so filtered trees stay intact.
 */
export function filterSessionsByHostScope<T extends SessionFilterInput>(
  sessions: readonly T[],
  visibleWorkspaceIds: ReadonlySet<string> | readonly string[],
  workspaces: readonly WorkspaceView[],
  state: HostScopeFilterState,
  rootOf?: ReadonlyMap<string, string>,
): T[] {
  const effective = reconcileHostScopeFilter(state, workspaces);
  if (!isHostScopeFiltered(effective, workspaces)) return [...sessions];

  const visibleIds =
    visibleWorkspaceIds instanceof Set ? visibleWorkspaceIds : new Set(visibleWorkspaceIds);
  const allWorkspaceSessionIds = new Set<string>();
  const visibleWorkspaceSessionIds = new Set<string>();

  for (const workspace of workspaces) {
    const isVisible = visibleIds.has(workspace.workspaceId);
    for (const sessionId of workspace.sessionIds) {
      allWorkspaceSessionIds.add(sessionId);
      if (isVisible) visibleWorkspaceSessionIds.add(sessionId);
    }
  }

  return sessions.filter((session) => {
    const id = sessionIdOf(session);
    const targetId = rootOf?.get(id) ?? id;
    if (visibleWorkspaceSessionIds.has(targetId)) return true;
    if (!allWorkspaceSessionIds.has(targetId)) {
      const hostKey = sessionHostKey(session);
      const hostIncluded = effective.selectedHost === "all" || effective.selectedHost === hostKey;
      return hostIncluded && effective.perHost[hostKey]?.mode !== "selected";
    }
    return false;
  });
}

/**
 * Hide custom Thread sections that have no visible rows under a narrowed host
 * & workspace scope. Truly empty sections (no assigned Threads or Workspaces)
 * stay visible whenever the local host is in scope (`"all"` or `"local"`),
 * even when a per-host workspace subset is active, so freshly created sections
 * stay manageable; pure remote-host tabs keep empty sections hidden. Non-empty
 * sections whose members are all outside the narrowed scope stay hidden.
 * Sections that contain visible Workspaces (via `workspaceIds`) stay rendered
 * too, matching how the sidebar keeps their Workspace rows under the section.
 */
export function filterThreadSectionsByHostScope<
  T extends {
    readonly id: string;
    readonly threadIds: readonly SessionId[];
    readonly workspaceIds?: readonly string[];
  },
>(
  sections: readonly T[],
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
  visibleSessionIds: ReadonlySet<SessionId> | null,
  options?: {
    readonly pinnedSessionIds?: ReadonlySet<SessionId>;
    readonly archivedSessionIds?: ReadonlySet<SessionId>;
    readonly archivedFilter?: "default" | "show" | "only";
    /** Workspaces visible under the active scope (from `filterWorkspacesByHostScope`). */
    readonly visibleWorkspaceIds?: ReadonlySet<string>;
  },
): T[] {
  const effective = reconcileHostScopeFilter(state, workspaces);
  if (visibleSessionIds === null) return [...sections];
  const includesLocalHost = effective.selectedHost === "all" || effective.selectedHost === "local";
  const narrowed = !includesLocalHost
    ? true
    : effective.selectedHost === "local"
      ? effective.perHost["local"]?.mode === "selected"
      : deriveAvailableHosts(workspaces).some(
          (host) => effective.perHost[host.key]?.mode === "selected",
        );
  if (!narrowed) return [...sections];
  const pinned = options?.pinnedSessionIds;
  const archived = options?.archivedSessionIds;
  const archivedFilter = options?.archivedFilter;
  const visibleWorkspaces = options?.visibleWorkspaceIds;
  return sections.filter((section) => {
    const isEmptySection =
      section.threadIds.length === 0 && (section.workspaceIds?.length ?? 0) === 0;
    if (isEmptySection) return includesLocalHost;
    if (
      visibleWorkspaces !== undefined &&
      (section.workspaceIds ?? []).some((id) => visibleWorkspaces.has(id))
    ) {
      return true;
    }
    return section.threadIds.some((id) => {
      if (!visibleSessionIds.has(id)) return false;
      const isArchived = archived?.has(id) === true;
      // Mirrors `nativeSectionLayout`: archived sessions stay section rows when
      // the archived filter shows them (pinned-archived nodes are unpinned in
      // `tree.ts`), while unarchived pinned rows lead the Pinned section instead.
      if (isArchived) return archivedFilter === "show" || archivedFilter === "only";
      if (pinned?.has(id) === true) return false;
      return true;
    });
  });
}

/**
 * Reason a freshly created empty section is hidden from the sidebar, or `null`
 * when it is immediately visible in the current view.
 */
export type EmptySectionHiddenReason = "remoteHost" | "archivedOnly" | "remoteHostAndArchivedOnly";

/**
 * Determine whether a newly created empty custom section is hidden by the
 * current host scope and archived filter.
 */
export function emptySectionHiddenReason(
  state: HostScopeFilterState,
  workspaces: readonly WorkspaceView[],
  archivedFilter: "default" | "show" | "only",
): EmptySectionHiddenReason | null {
  const effective = reconcileHostScopeFilter(state, workspaces);
  const remoteHostHidden =
    hasRemoteWorkspaces(workspaces) &&
    effective.selectedHost !== "all" &&
    effective.selectedHost !== "local";
  const archivedOnlyHidden = archivedFilter === "only";
  if (remoteHostHidden && archivedOnlyHidden) return "remoteHostAndArchivedOnly";
  if (remoteHostHidden) return "remoteHost";
  if (archivedOnlyHidden) return "archivedOnly";
  return null;
}

/** Count how many of a host's current workspaces are selected under a subset scope. */
export function countSelectedWorkspacesForHost(
  host: HostSummary,
  scope: PerHostWorkspaceScope | undefined,
): number {
  if (scope === undefined || scope.mode !== "selected") return host.workspaceCount;
  const selected = new Set(scope.workspaceIds);
  let count = 0;
  for (const workspace of host.workspaces) {
    if (selected.has(workspace.workspaceId)) count += 1;
  }
  return count;
}

/** Switch the selected host filter target. */
export function selectHostScope(
  state: HostScopeFilterState,
  selectedHost: HostScopeTarget,
): HostScopeFilterState {
  if (state.selectedHost === selectedHost) return state;
  return {
    ...state,
    selectedHost,
  };
}

/**
 * Switch a host between `"all"` and `"selected"` workspace mode.
 * When entering `"selected"` for the first time on a host without a saved
 * subset, seed `workspaceIds` with `initialWorkspaceIds` so existing
 * workspaces stay checked until the user trims them.
 */
export function setHostWorkspaceScopeMode(
  state: HostScopeFilterState,
  hostKey: string,
  mode: "all" | "selected",
  initialWorkspaceIds: readonly string[],
): HostScopeFilterState {
  const existing = state.perHost[hostKey];
  const workspaceIds =
    mode === "selected"
      ? existing !== undefined && existing.workspaceIds.length > 0
        ? [...existing.workspaceIds]
        : [...new Set(initialWorkspaceIds)]
      : existing !== undefined
        ? [...existing.workspaceIds]
        : [];
  return {
    ...state,
    perHost: {
      ...state.perHost,
      [hostKey]: { mode, workspaceIds },
    },
  };
}

/** Toggle one workspace ID in a host's `"selected"` workspace subset. */
export function toggleHostWorkspaceSelection(
  state: HostScopeFilterState,
  hostKey: string,
  workspaceId: string,
  allHostWorkspaceIds: readonly string[],
): HostScopeFilterState {
  const existing = state.perHost[hostKey];
  const baseIds = existing?.mode === "selected" ? existing.workspaceIds : [...allHostWorkspaceIds];
  const nextIds = baseIds.includes(workspaceId)
    ? baseIds.filter((id) => id !== workspaceId)
    : [...baseIds, workspaceId];
  return {
    ...state,
    perHost: {
      ...state.perHost,
      [hostKey]: {
        mode: "selected",
        workspaceIds: nextIds,
      },
    },
  };
}

/** Replace a host's `"selected"` workspace IDs (used by Select all / Clear). */
export function setHostSelectedWorkspaceIds(
  state: HostScopeFilterState,
  hostKey: string,
  workspaceIds: readonly string[],
): HostScopeFilterState {
  return {
    ...state,
    perHost: {
      ...state.perHost,
      [hostKey]: {
        mode: "selected",
        workspaceIds: [...new Set(workspaceIds)],
      },
    },
  };
}

/**
 * Persist a user-defined host display order while retaining previously ordered
 * keys that are temporarily absent (e.g. disconnected remote hosts).
 */
export function reorderHostScopeHosts(
  state: HostScopeFilterState,
  orderedKeys: readonly string[],
): HostScopeFilterState {
  const normalized: string[] = [];
  const seen = new Set<string>();
  const append = (keys: readonly string[] | undefined): void => {
    if (keys === undefined) return;
    for (const key of keys) {
      if (typeof key !== "string" || key.trim() === "" || key === "all" || seen.has(key)) continue;
      seen.add(key);
      normalized.push(key);
    }
  };
  append(orderedKeys);
  append(state.hostOrder);

  const prev = state.hostOrder;
  if (
    prev !== undefined &&
    prev.length === normalized.length &&
    prev.every((key, index) => key === normalized[index])
  ) {
    return state;
  }
  if (prev === undefined && normalized.length === 0) return state;

  const { hostOrder: _ignored, ...rest } = state;
  return normalized.length > 0 ? { ...rest, hostOrder: normalized } : rest;
}

/**
 * Clear per-host selected-workspace subset filters across all hosts while
 * preserving the currently selected host and the user's manual `hostOrder`.
 */
export function resetHostWorkspaceFilters(state: HostScopeFilterState): HostScopeFilterState {
  if (Object.keys(state.perHost).length === 0) return state;
  const hostOrder =
    state.hostOrder !== undefined && state.hostOrder.length > 0 ? [...state.hostOrder] : undefined;
  return {
    selectedHost: state.selectedHost,
    perHost: {},
    ...(hostOrder !== undefined ? { hostOrder } : {}),
  };
}

/**
 * Reset the filter back to showing all hosts and all workspaces while
 * preserving the user's manual host display order when provided.
 */
export function resetHostScopeFilter(prev?: HostScopeFilterState): HostScopeFilterState {
  const hostOrder =
    prev?.hostOrder !== undefined && prev.hostOrder.length > 0 ? [...prev.hostOrder] : undefined;
  return {
    selectedHost: "all",
    perHost: {},
    ...(hostOrder !== undefined ? { hostOrder } : {}),
  };
}

/**
 * Ensure a target workspace (or ungrouped local session when `workspace` is
 * undefined) is visible under the active host scope filter without discarding
 * unrelated per-host preferences.
 */
export function ensureWorkspaceVisibleInHostScope(
  state: HostScopeFilterState,
  workspace: WorkspaceView | undefined,
  workspaces: readonly WorkspaceView[],
): HostScopeFilterState {
  const effective = reconcileHostScopeFilter(state, workspaces);
  const hostKey = workspace?.remote?.hostId ?? "local";
  let selectedHost = effective.selectedHost;
  let perHost = effective.perHost;
  let changed = false;

  if (selectedHost !== "all" && selectedHost !== hostKey) {
    selectedHost = "all";
    changed = true;
  }

  const hostScope = perHost[hostKey];
  if (hostScope?.mode === "selected") {
    if (workspace === undefined) {
      perHost = { ...perHost, [hostKey]: { ...hostScope, mode: "all" } };
      changed = true;
    } else if (!hostScope.workspaceIds.includes(workspace.workspaceId)) {
      perHost = {
        ...perHost,
        [hostKey]: {
          mode: "selected",
          workspaceIds: [...hostScope.workspaceIds, workspace.workspaceId],
        },
      };
      changed = true;
    }
  }

  return changed
    ? {
        selectedHost,
        perHost,
        ...(state.hostOrder !== undefined && state.hostOrder.length > 0
          ? { hostOrder: state.hostOrder }
          : {}),
      }
    : state;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate serialized filter JSON; never throws on corrupt input. */
export function parseHostScopeFilter(raw: string | null): HostScopeFilterState {
  if (raw === null || raw === "") return resetHostScopeFilter();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return resetHostScopeFilter();
    const selectedHost =
      typeof parsed.selectedHost === "string" && parsed.selectedHost.trim() !== ""
        ? parsed.selectedHost
        : "all";
    const perHost: Record<string, PerHostWorkspaceScope> = {};
    if (isPlainRecord(parsed.perHost)) {
      for (const [hostKey, entry] of Object.entries(parsed.perHost)) {
        if (hostKey === "" || !isPlainRecord(entry)) continue;
        if (entry.mode !== "all" && entry.mode !== "selected") continue;
        const workspaceIds = Array.isArray(entry.workspaceIds)
          ? [...new Set(entry.workspaceIds.filter((id): id is string => typeof id === "string"))]
          : [];
        perHost[hostKey] = {
          mode: entry.mode,
          workspaceIds,
        };
      }
    }
    const hostOrder = Array.isArray(parsed.hostOrder)
      ? [
          ...new Set(
            parsed.hostOrder.filter(
              (key): key is string => typeof key === "string" && key.trim() !== "" && key !== "all",
            ),
          ),
        ]
      : undefined;
    return {
      selectedHost,
      perHost,
      ...(hostOrder !== undefined && hostOrder.length > 0 ? { hostOrder } : {}),
    };
  } catch {
    return resetHostScopeFilter();
  }
}

/** Load persisted host scope filter state from localStorage safely. */
export function loadHostScopeFilter(
  storage?: Pick<Storage, "getItem"> | null,
): HostScopeFilterState {
  try {
    const target =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    if (target === null) return resetHostScopeFilter();
    return parseHostScopeFilter(
      target.getItem(scopeRelayV2StorageKey(HOST_SCOPE_FILTER_STORAGE_KEY)),
    );
  } catch {
    return resetHostScopeFilter();
  }
}

/** Persist host scope filter state to localStorage safely. */
export function saveHostScopeFilter(
  state: HostScopeFilterState,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target =
      storage !== undefined ? storage : typeof window !== "undefined" ? window.localStorage : null;
    if (target === null) return;
    target.setItem(scopeRelayV2StorageKey(HOST_SCOPE_FILTER_STORAGE_KEY), JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}
