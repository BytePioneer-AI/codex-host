import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SidebarGroupMemberItem, SidebarGroupRoomItem } from "../contract/slots.ts";
import { shiftThreadTreeDepth } from "../thread-tree.ts";
import type { SessionNode, SessionStatuses } from "../tree.ts";

export interface GroupMemberTreeContext {
  readonly list?: SessionListState | undefined;
  readonly pinnedSessionIds?: readonly SessionId[] | undefined;
  readonly archivedSessionIds?: readonly SessionId[] | undefined;
  readonly statuses?: SessionStatuses | undefined;
}

interface CandidateMember {
  readonly threadId: SessionId;
  readonly displayName: string;
  readonly openable: boolean;
  readonly remote?: SidebarGroupMemberItem["remote"] | undefined;
}

function resolveRemoteInfo(
  remote: SidebarGroupMemberItem["remote"] | SidebarGroupRoomItem["remote"],
): WorkspaceView["remote"] | undefined {
  if (remote === undefined) return undefined;
  const online = "online" in remote ? remote.online : undefined;
  return {
    hostId: remote.hostId,
    displayName: remote.displayName,
    state: remote.state ?? (online === false ? "offline" : "connected"),
    ...(remote.color !== undefined ? { color: remote.color } : {}),
  };
}

function buildFallbackMemberNode(
  candidate: CandidateMember,
  room: SidebarGroupRoomItem,
  parentRowKey: string,
  context: GroupMemberTreeContext | undefined,
): SessionNode {
  const isLocalRoom = room.remote === undefined;
  const summary = isLocalRoom ? context?.list?.byId[candidate.threadId] : undefined;
  const archived =
    isLocalRoom && (context?.archivedSessionIds?.includes(candidate.threadId) ?? false);
  const pinned =
    isLocalRoom && !archived && (context?.pinnedSessionIds?.includes(candidate.threadId) ?? false);
  const status = isLocalRoom ? context?.statuses?.get(candidate.threadId) : undefined;
  const pendingKind = status?.pendingInteraction?.kind;
  const pendingInteraction =
    pendingKind === "approval" || pendingKind === "plan-review" || pendingKind === "question"
      ? pendingKind
      : undefined;
  const running = status?.running ?? summary?.running ?? false;
  const completed =
    !archived && !running && pendingInteraction === undefined && status?.completionUnread === true;
  const remote =
    resolveRemoteInfo(candidate.remote) ??
    resolveRemoteInfo(room.remote) ??
    (isLocalRoom ? (summary?.projectionValues?.remoteHost ?? undefined) : undefined);
  const hasLoadedNonBlankSummary = summary !== undefined && !summary.blank;
  const updatedAt = summary?.updatedAt ?? room.updatedAt;

  return {
    id: candidate.threadId,
    title: hasLoadedNonBlankSummary ? (summary.title?.trim() ?? "") : "",
    ...(summary?.cwd === undefined ? {} : { cwd: summary.cwd }),
    blank: hasLoadedNonBlankSummary && archived ? false : true,
    groupMemberFallback: {
      displayName: candidate.displayName,
      openable: candidate.openable,
    },
    ...(remote === undefined ? {} : { remote }),
    ...(pendingInteraction === undefined ? {} : { pendingInteraction }),
    running,
    runningSubagentCount: 0,
    completed,
    pinned,
    archived,
    updatedAt,
    tree: {
      depth: 1,
      parentId: parentRowKey,
      children: [],
      descendantIds: [],
      descendantCount: 0,
      unarchivedDescendantCount: 0,
      activity: { running: 0, pendingInteraction: 0, completed: 0 },
      updatedAt,
    },
  };
}

/**
 * Resolve top-level member nodes for an expanded Group Chat row in roster order:
 * - Uses `forestById` (preserving full delegation subtrees) for loaded local members.
 * - Drops members already covered as descendants of another member in the same room,
 *   independently of member ordering (`[B, A]` vs `[A, B]`).
 * - Retains fallback rows for active members absent from `rawForest` (remote/offline
 *   members as disabled rows with remote markers; blank/unloaded/archived local members
 *   as clickable entries that load/open by ID).
 */
export function resolveGroupMemberNodes(
  room: SidebarGroupRoomItem | undefined,
  parentRowKey: string,
  forestById: ReadonlyMap<string, SessionNode>,
  context?: GroupMemberTreeContext,
): SessionNode[] {
  if (room === undefined) return [];
  const rawMembers: readonly CandidateMember[] =
    room.members !== undefined
      ? room.members
      : (room.memberThreadIds ?? []).map((threadId) => ({
          threadId,
          displayName: threadId,
          openable: room.remote === undefined,
        }));
  if (rawMembers.length === 0) return [];

  const seenThreadIds = new Set<string>();
  const candidates: CandidateMember[] = [];
  for (const member of rawMembers) {
    if (seenThreadIds.has(member.threadId)) continue;
    seenThreadIds.add(member.threadId);
    candidates.push(member);
  }

  const resolvedForest = new Map<string, SessionNode>();
  const coveredByAncestor = new Set<string>();
  if (room.remote === undefined) {
    for (const candidate of candidates) {
      const node = forestById.get(candidate.threadId);
      if (node === undefined) continue;
      resolvedForest.set(candidate.threadId, node);
      for (const descendantId of node.tree?.descendantIds ?? []) {
        coveredByAncestor.add(descendantId);
      }
    }
  }

  const nodes: SessionNode[] = [];
  for (const candidate of candidates) {
    if (coveredByAncestor.has(candidate.threadId)) continue;
    const forestNode = resolvedForest.get(candidate.threadId);
    if (forestNode !== undefined) {
      nodes.push(shiftThreadTreeDepth(forestNode, 1, parentRowKey));
    } else {
      nodes.push(buildFallbackMemberNode(candidate, room, parentRowKey, context));
    }
  }
  return nodes;
}

/** Collect every session ID already rendered inside a group's member tree (roots + descendants). */
export function collectGroupShownMemberIds(memberNodes: readonly SessionNode[]): Set<string> {
  const shown = new Set<string>();
  for (const node of memberNodes) {
    shown.add(node.id);
    for (const descendantId of node.tree?.descendantIds ?? []) {
      shown.add(descendantId);
    }
  }
  return shown;
}
