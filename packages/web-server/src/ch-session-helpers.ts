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
