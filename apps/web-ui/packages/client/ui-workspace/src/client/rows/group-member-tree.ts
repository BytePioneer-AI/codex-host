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
  readonly formerThreadIds?: readonly SessionId[] | undefined;
  readonly displayName: string;
  readonly openable: boolean;
  readonly remote?: SidebarGroupMemberItem["remote"] | undefined;
}

export interface ResolveGroupMemberNodesOptions {
  /**
   * Attach each seat's earlier bound Threads (`formerThreadIds`) and their delegation
   * subtrees beneath that member row (Activity View group rows).
   */
  readonly includeFormerThreads?: boolean | undefined;
}

function isTransitiveRemoteMember(candidate: CandidateMember, room: SidebarGroupRoomItem): boolean {
  return (
    room.remote !== undefined &&
    candidate.remote !== undefined &&
    candidate.remote.hostId !== room.remote.hostId
  );
}

function expectedMemberHostId(candidate: CandidateMember, room: SidebarGroupRoomItem): string {
  return candidate.remote?.hostId ?? room.remote?.hostId ?? "local";
}

function nodeHostId(node: SessionNode): string {
  return node.remote?.hostId ?? node.reference?.hostId ?? "local";
}

function summaryHostId(summary: SessionListState["byId"][SessionId]): string {
  return (
    summary?.projectionValues?.remoteHost?.hostId ??
    summary?.projectionValues?.threadReference?.hostId ??
    "local"
  );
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
  const transitiveRemote = isTransitiveRemoteMember(candidate, room);
  const expectedHostId = expectedMemberHostId(candidate, room);
  const rawSummary = transitiveRemote ? undefined : context?.list?.byId[candidate.threadId];
  const summary =
    rawSummary !== undefined && summaryHostId(rawSummary) === expectedHostId
      ? rawSummary
      : undefined;
  const hostMatchesContext =
    !transitiveRemote &&
    (rawSummary !== undefined
      ? summary !== undefined
      : expectedHostId === "local" || candidate.threadId.startsWith("web-remote:"));
  const archived =
    hostMatchesContext && (context?.archivedSessionIds?.includes(candidate.threadId) ?? false);
  const pinned =
    hostMatchesContext &&
    !archived &&
    (context?.pinnedSessionIds?.includes(candidate.threadId) ?? false);
  const status = hostMatchesContext ? context?.statuses?.get(candidate.threadId) : undefined;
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
    (summary !== undefined ? (summary.projectionValues?.remoteHost ?? undefined) : undefined);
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
 * - Uses `forestById` (preserving full delegation subtrees) for host-matched loaded members
 *   (both local and direct remote Peer members, while excluding transitive foreign-peer seats).
 * - Drops members already covered as descendants of another member in the same room,
 *   independently of member ordering (`[B, A]` vs `[A, B]`).
 * - Retains fallback rows for active members absent from `rawForest` (offline/transitive
 *   remote members as disabled rows with remote markers; blank/unloaded/archived reachable
 *   members as clickable entries that load/open by ID).
 * - Optionally attaches former seat Threads and their subtrees beneath their member row.
 */
export function resolveGroupMemberNodes(
  room: SidebarGroupRoomItem | undefined,
  parentRowKey: string,
  forestById: ReadonlyMap<string, SessionNode>,
  context?: GroupMemberTreeContext,
  options?: ResolveGroupMemberNodesOptions,
): SessionNode[] {
  if (room === undefined) return [];
  const rawMembers: readonly CandidateMember[] =
    room.members !== undefined
      ? room.members
      : (room.memberThreadIds ?? []).map((threadId) => ({
          threadId,
          displayName: threadId,
          openable: room.remote === undefined || room.remote.state === "connected",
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
  for (const candidate of candidates) {
    if (isTransitiveRemoteMember(candidate, room)) continue;
    const node = forestById.get(candidate.threadId);
    if (node === undefined) continue;
    if (nodeHostId(node) !== expectedMemberHostId(candidate, room)) continue;
    resolvedForest.set(candidate.threadId, node);
    for (const descendantId of node.tree?.descendantIds ?? []) {
      coveredByAncestor.add(descendantId);
    }
  }

  const formerChildrenByThreadId = new Map<string, SessionNode[]>();
  if (
    options?.includeFormerThreads === true &&
    candidates.some((candidate) => (candidate.formerThreadIds?.length ?? 0) > 0)
  ) {
    const memberRootIds = new Set(candidates.map((candidate) => candidate.threadId));
    const claimedFormerIds = new Set<string>();
    const pendingFormer: { readonly owner: CandidateMember; readonly node: SessionNode }[] = [];
    for (const candidate of candidates) {
      if (isTransitiveRemoteMember(candidate, room)) continue;
      const expectedHostId = expectedMemberHostId(candidate, room);
      for (const formerThreadId of candidate.formerThreadIds ?? []) {
        if (formerThreadId === candidate.threadId) continue;
        if (memberRootIds.has(formerThreadId)) continue;
        if (coveredByAncestor.has(formerThreadId)) continue;
        if (claimedFormerIds.has(formerThreadId)) continue;
        const node = forestById.get(formerThreadId);
        if (node === undefined || nodeHostId(node) !== expectedHostId) continue;
        claimedFormerIds.add(formerThreadId);
        pendingFormer.push({ owner: candidate, node });
      }
    }
    // A subtree holding a current member root stays in place so that member keeps its own row;
    // drop such candidates first so they never swallow mountable earlier Threads beneath them.
    const mountableFormer = pendingFormer.filter(
      ({ node }) =>
        !(node.tree?.descendantIds ?? []).some((descendantId) => memberRootIds.has(descendantId)),
    );
    const formerRootIds = new Set(mountableFormer.map(({ node }) => node.id));
    const nestedFormerIds = new Set<string>();
    for (const { node } of mountableFormer) {
      for (const descendantId of node.tree?.descendantIds ?? []) {
        if (formerRootIds.has(descendantId)) nestedFormerIds.add(descendantId);
      }
    }
    for (const { owner, node } of mountableFormer) {
      if (nestedFormerIds.has(node.id)) continue;
      for (const descendantId of node.tree?.descendantIds ?? []) {
        coveredByAncestor.add(descendantId);
      }
      const siblings = formerChildrenByThreadId.get(owner.threadId) ?? [];
      siblings.push(node);
      formerChildrenByThreadId.set(owner.threadId, siblings);
    }
  }

  const nodes: SessionNode[] = [];
  const attachedSeatIds = new Set<string>();
  for (const candidate of candidates) {
    if (coveredByAncestor.has(candidate.threadId)) continue;
    const forestNode = resolvedForest.get(candidate.threadId);
    let node: SessionNode;
    if (forestNode !== undefined) {
      node = shiftThreadTreeDepth(forestNode, 1, parentRowKey);
    } else {
      node = buildFallbackMemberNode(candidate, room, parentRowKey, context);
    }
    const formerNodes = formerChildrenByThreadId.get(candidate.threadId);
    if (formerNodes !== undefined && formerNodes.length > 0) {
      node = appendTreeNodeChildren(
        node,
        formerNodes.map((formerNode) => shiftThreadTreeDepth(formerNode, 2, node.id)),
      );
      attachedSeatIds.add(candidate.threadId);
    }
    nodes.push(node);
  }
  // A seat nested inside another member's subtree keeps no row of its own, so its earlier
  // Threads attach to that nested node instead.
  const nestedFormer = new Map(
    [...formerChildrenByThreadId].filter(([threadId]) => !attachedSeatIds.has(threadId)),
  );
  return nestedFormer.size === 0
    ? nodes
    : nodes.map((node) => attachEarlierThreads(node, nestedFormer));
}

/**
 * Attach still-pending earlier Threads to their seat's row wherever it sits inside `node`,
 * rolling each changed subtree's totals up to `node`. Each seat's Threads attach once.
 */
function attachEarlierThreads(
  node: SessionNode,
  pending: Map<string, readonly SessionNode[]>,
): SessionNode {
  const info = node.tree;
  if (info === undefined || pending.size === 0) return node;
  let changed = false;
  const children = info.children.map((child) => {
    const next = attachEarlierThreads(child, pending);
    if (next !== child) changed = true;
    return next;
  });
  const formerNodes = pending.get(node.id);
  if (formerNodes !== undefined) {
    pending.delete(node.id);
    return appendTreeNodeChildren(
      { ...node, tree: { ...info, children } },
      formerNodes.map((formerNode) => shiftThreadTreeDepth(formerNode, info.depth + 1, node.id)),
    );
  }
  return changed ? withChildren(node, children) : node;
}

/** Recompute a node's ThreadTreeInfo after attaching extra children (e.g. former seat subtrees). */
function appendTreeNodeChildren(root: SessionNode, extras: readonly SessionNode[]): SessionNode {
  const info = root.tree;
  if (info === undefined || extras.length === 0) return root;
  return withChildren(
    root,
    [...info.children, ...extras].sort(
      (left, right) =>
        right.updatedAt - left.updatedAt || String(left.id).localeCompare(String(right.id)),
    ),
  );
}

/** Rebuild a node's subtree totals (`descendantIds`, activity, `updatedAt`) from its children. */
function withChildren(root: SessionNode, children: SessionNode[]): SessionNode {
  const info = root.tree;
  if (info === undefined) return root;
  const descendantIds: string[] = [];
  let unarchivedDescendantCount = 0;
  let running = 0;
  let pendingInteraction = 0;
  let completed = 0;
  let updatedAt = root.updatedAt;
  for (const child of children) {
    descendantIds.push(child.id, ...(child.tree?.descendantIds ?? []));
    unarchivedDescendantCount +=
      Number(child.archived !== true) +
      (child.tree?.unarchivedDescendantCount ?? child.tree?.descendantCount ?? 0);
    updatedAt = Math.max(updatedAt, child.tree?.updatedAt ?? child.updatedAt);
    running +=
      Number(Boolean(child.running) || (child.runningSubagentCount ?? 0) > 0) +
      (child.tree?.activity.running ?? 0);
    pendingInteraction +=
      Number(child.pendingInteraction !== undefined) +
      (child.tree?.activity.pendingInteraction ?? 0);
    completed += Number(Boolean(child.completed)) + (child.tree?.activity.completed ?? 0);
  }
  return {
    ...root,
    tree: {
      ...info,
      children,
      descendantIds,
      descendantCount: descendantIds.length,
      unarchivedDescendantCount,
      activity: { running, pendingInteraction, completed },
      updatedAt,
    },
  };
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
