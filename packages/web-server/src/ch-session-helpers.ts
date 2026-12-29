/** Pure data-shaping helpers and internal types extracted from `ch-sessions.ts`. */
import {
  WEB_FOLLOW_PROJECTION_KEYS,
  harnessModelRefKey,
  isArchivedOfficialThread,
  type DraftWorktreeSelection,
  type HarnessModelRef,
  type ThreadCatalogReadParams,
  type WorktreeCreateResult,
} from "@codexhost/shared-contracts";
import type { ModelSelection } from "./ch-harness-catalog.ts";
import type { CatalogPage } from "./ch-session-page.ts";
import type { ChThread } from "./ch-thread-view.ts";
import type { ThreadTreeCountNode } from "./thread-tree-counts.ts";

// Native thread/read can report archive state only through the rollout path.
export function withArchiveState(thread: ChThread, owner: "codex" | "external"): ChThread {
  return owner === "codex" && thread.archived === undefined && isArchivedOfficialThread(thread)
    ? { ...thread, archived: true }
    : thread;
}

export type CatalogScope = NonNullable<ThreadCatalogReadParams["scope"]>;
export type WorkspaceCatalog = { workspaceId: string; scope: CatalogScope };

export interface Draft {
  id: string;
  /** Preserve the explicit owner when a folder belongs to several local workspaces. */
  workspaceId?: string;
  cwd?: string;
  projectId?: string;
  projectHarnessId?: string;
  selection: ModelSelection;
  permissionModeId?: string;
  codexPlanMode?: boolean;
  createdAt: number;
  canonicalId?: string;
  creating?: Promise<string>;
  /** Host-confirmed Thread awaiting project assignment; retries reuse it instead of starting another. */
  started?: { thread: ChThread; harnessId: string; nativeAutoTitle: boolean };
  titleRequested?: boolean;
  /** Agent Role the first prompt starts with; its Model choices are already in `selection`. */
  roleSlug?: string;
  /** True when thinking was explicitly cleared or rejected for the selected Model on a Role draft. */
  thinkingCleared?: boolean;
  /** True once the user explicitly selected a Role, Harness, or Model on this blank draft. */
  explicitSelection?: boolean;
  /** Custom Thread section the started Thread joins (New conversation from a section heading). */
  sectionId?: string;
  /** Draft worktree creation configuration; default absent means Local (current workspace). */
  worktree?: DraftWorktreeSelection;
  /** Created managed worktree retained across retries if thread/start or project assignment fails. */
  createdWorktree?: WorktreeCreateResult;
  /** Selection parameters used when `createdWorktree` was allocated. */
  createdWorktreeSelection?: { readonly base?: string; readonly branch?: string };
}

export interface OwnerConfigurationSnapshot {
  effectiveModel?: HarnessModelRef | undefined;
  effectiveThinkingOptionId?: string | undefined;
  effectivePermissionModeId?: string | undefined;
}

export function extractOwnerConfiguration(
  inspection: OwnerConfigurationSnapshot,
): OwnerConfigurationSnapshot | undefined {
  if (
    inspection.effectiveModel === undefined &&
    inspection.effectiveThinkingOptionId === undefined &&
    inspection.effectivePermissionModeId === undefined
  ) {
    return undefined;
  }
  return {
    effectiveModel: inspection.effectiveModel,
    effectiveThinkingOptionId: inspection.effectiveThinkingOptionId,
    effectivePermissionModeId: inspection.effectivePermissionModeId,
  };
}

/** Canonical selection shared by the confirmed RPC reply and its Session projection. */
export function ownerModelSelection(
  provider: string,
  owner: OwnerConfigurationSnapshot,
): ModelSelection {
  return {
    provider,
    model: owner.effectiveModel ? harnessModelRefKey(owner.effectiveModel) : "harness",
    ...(owner.effectiveThinkingOptionId
      ? { reasoningEffort: owner.effectiveThinkingOptionId }
      : {}),
  };
}

export function applyOwnerConfiguration(
  log: { setProjection(key: string, value: unknown): void },
  harnessId: string,
  owner: OwnerConfigurationSnapshot,
): void {
  log.setProjection("permissions", { currentValue: owner.effectivePermissionModeId ?? "" });
  const selection = ownerModelSelection(harnessId, owner);
  log.setProjection("modelSelectionError", null);
  log.setProjection("modelSelection", { lastUsed: selection, next: selection });
}

export function shouldReprojectOwnerConfiguration(projections: Record<string, unknown>): boolean {
  if (projections.modelSelectionError != null) return true;
  const current = projections.modelSelection as { lastUsed?: unknown; next?: unknown } | undefined;
  return current === undefined || (current.lastUsed == null && current.next == null);
}

/**
 * Reproject confirmed owner configuration after a `session/modelCatalog` retry
 * when the Session previously had an owner-load error or unresolved selection.
 */
export function reconcileRecoveredOwnerProjection(
  view:
    | {
        readonly log: {
          readonly projections: Record<string, unknown>;
          setProjection(key: string, value: unknown): void;
        };
      }
    | undefined,
  owner: (OwnerConfigurationSnapshot & { handoff?: unknown; harnessId: string }) | undefined,
  handoffKey: string,
  isCurrent: () => boolean,
): void {
  if (!owner || !view || !isCurrent() || !shouldReprojectOwnerConfiguration(view.log.projections)) {
    return;
  }
  view.log.setProjection(handoffKey, owner.handoff ?? null);
  applyOwnerConfiguration(view.log, owner.harnessId, owner);
}

/**
 * When `codexhost/thread/inspect` fails during control loading, preserve any
 * already confirmed `modelSelection` or fall back to a cached owner snapshot;
 * otherwise emit an explicit unavailable/error projection so clients exit loading.
 */
export function applyOwnerLoadFallback(
  log: {
    readonly projections: Record<string, unknown>;
    setProjection(key: string, value: unknown): void;
  },
  harnessId: string,
  cachedOwner: OwnerConfigurationSnapshot | undefined,
  error: unknown,
): void {
  const current = log.projections.modelSelection as
    { lastUsed?: unknown; next?: unknown } | undefined;
  if (current && (current.lastUsed != null || current.next != null)) {
    return;
  }
  if (cachedOwner) {
    applyOwnerConfiguration(log, harnessId, cachedOwner);
    return;
  }
  if (current === undefined) {
    log.setProjection("modelSelection", { lastUsed: null, next: null });
  }
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : "Failed to load thread model configuration.";
  log.setProjection("modelSelectionError", { harnessId, message });
}

export function catalogOwnership(page: CatalogPage, rows: ReadonlyMap<string, ChThread>) {
  const ownership = new Map<string, string>();
  for (const item of page.ownership) {
    if (item.owner === "codex") ownership.set(item.threadId, "codex");
    else if (item.harnessId && rows.get(item.threadId)?.modelProvider === "codexhost")
      ownership.set(item.threadId, item.harnessId);
  }
  return ownership;
}

export function globalProjectionValues(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => !WEB_FOLLOW_PROJECTION_KEYS.has(key)),
  );
}

/** Host active-state flags for list rows; empty for idle, failed, or loadless Threads. */
export function activeFlagsOf(status: ChThread["status"]): readonly string[] {
  return Array.isArray(status.activeFlags)
    ? status.activeFlags.filter((flag): flag is string => typeof flag === "string")
    : [];
}

export interface ThreadTreeParentLookup {
  parentEntries(): Iterable<readonly [string, string]>;
  parent(id: string): string | null;
}

export function buildLocalThreadCountNodes(
  rows: ReadonlyMap<string, ChThread>,
  tree: ThreadTreeParentLookup,
  archived: ReadonlySet<string>,
  pinned: ReadonlySet<string>,
  sectioned: ReadonlySet<string>,
): ThreadTreeCountNode[] {
  const ids = new Set<string>(rows.keys());
  for (const [childId, parentId] of tree.parentEntries()) {
    ids.add(childId);
    ids.add(parentId);
  }
  const nodes: ThreadTreeCountNode[] = [];
  for (const id of ids) {
    const row = rows.get(id);
    nodes.push({
      id,
      parentId: tree.parent(id),
      archived: archived.has(id) || row?.archived === true,
      pinned: pinned.has(id),
      sectioned: sectioned.has(id),
      subagent: Boolean(row?.parentThreadId),
    });
  }
  return nodes;
}
