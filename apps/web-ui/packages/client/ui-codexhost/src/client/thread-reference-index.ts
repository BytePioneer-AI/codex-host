/** Pure catalog indexing and delegated-descendant lookup for Thread `@` / `#` discovery. */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import { threadReferenceOf } from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";
import {
  roleAvatarsVersion,
  sessionRoleAvatar,
  type RoleAvatarIdentity,
} from "@deepseek-ai/dsh-client-ui-primitives";

export interface IndexedThreadReference {
  readonly id: SessionId;
  readonly title: string;
  readonly titleLower: string;
  readonly workspace: string;
  readonly workspaceLower: string;
  readonly threadId: string;
  readonly threadIdLower: string;
  readonly hostId: string;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly origin?: string | undefined;
  readonly parentId: string | null;
  readonly roleAvatar?: RoleAvatarIdentity | undefined;
  readonly roleName?: string | undefined;
  readonly roleNameLower: string;
  readonly roleSlugLower: string;
  readonly harnessId?: string | undefined;
  readonly harnessIdLower: string;
  readonly harnessName?: string | undefined;
  readonly harnessNameLower: string;
  readonly remoteHostOnline?: boolean | undefined;
}

export interface DescendantMatch {
  readonly entry: IndexedThreadReference;
  readonly depth: number;
  readonly parentTitle?: string | undefined;
}

export interface DescendantLookupResult {
  readonly items: readonly DescendantMatch[];
  readonly ids: ReadonlySet<SessionId>;
}

export interface ThreadReferenceIndex {
  readonly entries: readonly IndexedThreadReference[];
  readonly byId: ReadonlyMap<SessionId, IndexedThreadReference>;
}

function sessionHostIdOf(
  row:
    | {
        readonly projectionValues?: {
          readonly threadReference?: { readonly hostId: string } | null;
          readonly remoteHost?: { readonly hostId: string } | null;
        };
      }
    | undefined,
): string {
  return (
    row?.projectionValues?.threadReference?.hostId ??
    row?.projectionValues?.remoteHost?.hostId ??
    "local"
  );
}

function normalizedTreeParent(
  row:
    | {
        readonly projectionValues?: {
          readonly threadTreeParent?: string | null;
        };
      }
    | undefined,
): string | null {
  const raw = row?.projectionValues?.threadTreeParent ?? null;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

export function matchesChildThreadQuery(entry: IndexedThreadReference, query: string): boolean {
  if (query === "") return true;
  return (
    entry.titleLower.includes(query) ||
    entry.roleNameLower.includes(query) ||
    entry.roleSlugLower.includes(query) ||
    entry.harnessNameLower.includes(query) ||
    entry.harnessIdLower.includes(query) ||
    entry.workspaceLower.includes(query) ||
    entry.threadIdLower.startsWith(query)
  );
}

export function matchesGeneralThreadQuery(entry: IndexedThreadReference, query: string): boolean {
  if (query === "") return true;
  return (
    entry.titleLower.includes(query) ||
    entry.workspaceLower.includes(query) ||
    entry.roleNameLower.includes(query) ||
    entry.roleSlugLower.includes(query) ||
    entry.threadIdLower.startsWith(query)
  );
}

/** Snapshot-keyed cache for indexed Thread rows and per-parent descendant lookups. */
export class ThreadReferenceIndexCache {
  private cachedWorkspaces: WorkspaceSnapshot | undefined;
  private cachedArchived: ReadonlySet<SessionId> = new Set();
  private cachedLabels: ReadonlyMap<SessionId, string> = new Map();
  private cachedList: SessionListState | undefined;
  private cachedIndexWorkspaces: WorkspaceSnapshot | undefined;
  private cachedAvatarsVersion = -1;
  private cachedIndex: ThreadReferenceIndex = { entries: [], byId: new Map() };
  private cachedDescendants = new Map<SessionId, DescendantLookupResult>();

  private workspaceMetaOf(workspaces: WorkspaceSnapshot) {
    if (this.cachedWorkspaces !== workspaces) {
      this.cachedWorkspaces = workspaces;
      this.cachedArchived = new Set(workspaces.archivedSessionIds);
      const labels = new Map<SessionId, string>();
      for (const workspace of workspaces.items) {
        for (const id of workspace.sessionIds) {
          if (!labels.has(id)) labels.set(id, workspace.title);
        }
      }
      this.cachedLabels = labels;
    }
    return { archived: this.cachedArchived, labels: this.cachedLabels };
  }

  indexOf(list: SessionListState, workspaces: WorkspaceSnapshot): ThreadReferenceIndex {
    const avatarsVersion = roleAvatarsVersion();
    if (
      this.cachedList === list &&
      this.cachedIndexWorkspaces === workspaces &&
      this.cachedAvatarsVersion === avatarsVersion
    ) {
      return this.cachedIndex;
    }
    const { archived, labels } = this.workspaceMetaOf(workspaces);
    const entries: IndexedThreadReference[] = [];
    for (const id of list.ids) {
      const row = list.byId[id];
      if (row === undefined || archived.has(id)) continue;
      const reference = threadReferenceOf(row);
      if (reference === undefined) continue;
      const workspace = labels.get(id) ?? (workspaceTitleOf(row.cwd ?? "") || row.cwd || "");
      const roleSnapshot = row.projectionValues?.roleSnapshot ?? null;
      const draftRoleSlug = row.projectionValues?.draftRoleSlug ?? null;
      const activeRole = sessionRoleAvatar(String(id), roleSnapshot, draftRoleSlug);
      const roleName = activeRole?.name.trim() || roleSnapshot?.name.trim() || undefined;
      const roleSlug = roleSnapshot?.slug.trim() || draftRoleSlug?.trim() || "";
      const harness = row.projectionValues?.harnessIdentity ?? null;
      const harnessId = harness?.id?.trim() || undefined;
      const harnessName = harness?.name?.trim() || harnessId;
      const remoteHost = row.projectionValues?.remoteHost;
      entries.push({
        id,
        title: reference.title,
        titleLower: reference.title.toLowerCase(),
        workspace,
        workspaceLower: workspace.toLowerCase(),
        threadId: reference.threadId,
        threadIdLower: reference.threadId.toLowerCase(),
        hostId: reference.hostId,
        updatedAt: row.updatedAt,
        running: row.running === true,
        origin: row.origin,
        parentId: normalizedTreeParent(row),
        roleAvatar: activeRole,
        roleName,
        roleNameLower: (roleName ?? "").toLowerCase(),
        roleSlugLower: roleSlug.toLowerCase(),
        harnessId,
        harnessIdLower: (harnessId ?? "").toLowerCase(),
        harnessName,
        harnessNameLower: (harnessName ?? "").toLowerCase(),
        remoteHostOnline:
          remoteHost !== undefined ? remoteHost.state !== "disconnected" : undefined,
      });
    }
    entries.sort((a, b) => b.updatedAt - a.updatedAt || a.threadId.localeCompare(b.threadId));
    const byId = new Map<SessionId, IndexedThreadReference>();
    for (const entry of entries) byId.set(entry.id, entry);
    this.cachedList = list;
    this.cachedIndexWorkspaces = workspaces;
    this.cachedAvatarsVersion = avatarsVersion;
    this.cachedIndex = { entries, byId };
    this.cachedDescendants.clear();
    return this.cachedIndex;
  }

  /**
   * Resolve delegated descendants of `sessionId` along `threadTreeParent` within the same Host.
   * Mirrors the sidebar delegation tree (pinned and detached Threads remain in general Sessions).
   */
  descendantsOf(
    sessionId: SessionId,
    list: SessionListState,
    workspaces: WorkspaceSnapshot,
  ): DescendantLookupResult {
    const { entries, byId } = this.indexOf(list, workspaces);
    const cached = this.cachedDescendants.get(sessionId);
    if (cached !== undefined) return cached;

    const rootRow = list.byId[sessionId];
    if (rootRow === undefined || rootRow.blank) {
      const empty: DescendantLookupResult = { items: [], ids: new Set() };
      this.cachedDescendants.set(sessionId, empty);
      return empty;
    }
    const rootHostId = sessionHostIdOf(rootRow);
    const items: DescendantMatch[] = [];
    const ids = new Set<SessionId>();
    for (const entry of entries) {
      if (entry.id === sessionId || entry.origin === "subagent" || entry.hostId !== rootHostId) {
        continue;
      }
      const directParentId = entry.parentId;
      if (directParentId === null) continue;
      let depth = 0;
      let cursorParent: string | null = directParentId;
      const visited = new Set<string>([entry.id]);
      while (cursorParent !== null && !visited.has(cursorParent)) {
        depth += 1;
        if (cursorParent === sessionId) {
          ids.add(entry.id);
          items.push({
            entry,
            depth,
            parentTitle: depth > 1 ? byId.get(directParentId as SessionId)?.title : undefined,
          });
          break;
        }
        visited.add(cursorParent);
        const parentRow = list.byId[cursorParent as SessionId];
        if (
          parentRow === undefined ||
          parentRow.origin === "subagent" ||
          sessionHostIdOf(parentRow) !== rootHostId
        ) {
          break;
        }
        cursorParent = normalizedTreeParent(parentRow);
      }
    }
    const result: DescendantLookupResult = { items, ids };
    this.cachedDescendants.set(sessionId, result);
    return result;
  }
}
