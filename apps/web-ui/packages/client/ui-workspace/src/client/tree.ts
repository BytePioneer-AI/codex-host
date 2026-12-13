/**
 * Derives the workspace browser tree from caller-projected Workspace and
 * Session order. Recents includes Sessions from every Workspace; blank Sessions
 * stay in the composer and do not enter navigation until the first prompt.
 */
import {
  type SessionListState,
  type SessionSearchResultItem,
  type SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import {
  threadReferenceOf,
  type ThreadReference,
} from "@deepseek-ai/dsh-client-ui-conversation/thread-reference";

import { buildThreadTree, pruneThreadTree, type ThreadTreeInfo } from "./thread-tree.ts";

/** Only the shared external catalog advertises this capability; absence is unsupported. */
declare module "@deepseek-ai/dsh-session-projection/types" {
  interface SessionProjectionMap {
    codexhostHandoffTarget?: SessionId | null;
    threadReference: { hostId: string; threadId?: string } | null;
    threadTreeParent: string | null;
    threadTreeDescendantCount?: number | null;
    archiveForkParent: string | null;
    remoteHost: {
      hostId: string;
      displayName: string;
      state: string;
      color?: string;
      filePreview?: boolean;
      workspaceFiles?: boolean;
      officePreview?: boolean;
    } | null;
  }
}

/** Recents group key, also used for the browser-local unassigned Session account. */
export const UNGROUPED_KEY = "";

/**
 * Resolve the Workspace browser group that owns one Session.
 * @param workspaces - authoritative Workspace membership.
 * @param sessionId - Session whose browser group is required.
 * @returns owning Workspace id, or {@link UNGROUPED_KEY} when no Workspace accounts for it.
 */
export function owningGroupKey(workspaces: readonly WorkspaceView[], sessionId: SessionId): string {
  return (
    (workspaces.find((workspace) => workspace.sessionIds.includes(sessionId))?.workspaceId as
      string | undefined) ?? UNGROUPED_KEY
  );
}

/** Pending interaction kinds with dedicated Workspace-row presentation. */
export type SessionPendingInteractionStatus = "approval" | "plan-review" | "question";
export type SessionStatuses = SessionStatusSnapshot;

function mainSessionId(list: SessionListState): SessionId | undefined {
  return Object.values(list.byId).find((session) => (session.retainedBy.mainView ?? 0) > 0)?.id;
}

/** One Session row, with optional display-tree lineage in sidebar lists. */
export interface SessionNode {
  tree?: ThreadTreeInfo<SessionNode>;
  /** Authoritative unarchived recursive descendant count from server-side full lineage. */
  serverDescendantCount?: number;
  remote?: WorkspaceView["remote"];
  id: SessionId;
  reference?: ThreadReference | undefined;
  /** Stored title, or empty; the renderer localizes blank and unnamed row labels. */
  title: string;
  cwd?: string;
  /** Domain blank marker; browser navigation filters these provisional Sessions out. */
  blank: boolean;
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus;
  running: boolean;
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number;
  /** Finished running while not selected and not yet opened (the green "done" reminder dot). */
  completed: boolean;
  /** Shared Host pin membership. */
  pinned: boolean;
  /** In the registry-global archive set: shown grayed in place and not openable. */
  archived: boolean;
  updatedAt: number;
}

/**
 * The "mark child Threads read" callback for one Session's menu: present
 * only for an unarchived Session with unread-completed loaded descendants.
 * Shared by the sidebar row menu and the header session menu (through the
 * published session-menu renderer) so both offer the same actions.
 * @param node - the Session's browser node, when it is in the forest.
 * @param markCompletionsRead - acknowledge unread completions for the given Sessions.
 * @returns the callback, or undefined when the action does not apply.
 */
export function markChildThreadsReadOf(
  node: Pick<SessionNode, "archived" | "tree"> | undefined,
  markCompletionsRead: (sessionIds: Iterable<SessionId>) => void,
): (() => void) | undefined {
  const tree = node?.tree;
  if (
    node === undefined ||
    node.archived ||
    tree === undefined ||
    tree.descendantIds.length === 0 ||
    tree.activity.completed <= 0
  ) {
    return undefined;
  }
  return () => {
    markCompletionsRead(tree.descendantIds.map(SessionId));
  };
}

/** Session order selected by the Workspace browser. */
export type SessionOrderBy = "manual" | "updated";

/** One workspace group section: header row facts + visible top-level session rows. */
export interface GroupNode {
  remote?: WorkspaceView["remote"];
  /** Group key: the workspace id or {@link UNGROUPED_KEY}. */
  key: string;
  /** Backing Workspace id; absent for Recents. */
  workspaceId: WorkspaceId | undefined;
  cwd: string | undefined;
  /** Workspace creation time (epoch ms); absent for Recents. */
  createdAt: number | undefined;
  label: string;
  /** Total visible root Threads in the group. */
  sessionCount: number;
  expanded: boolean;
  /** The group contains the selected session (active folder tint; supplied here so the renderer never scans). */
  containsCurrent: boolean;
  /** Activity of every unarchived Thread in the group, at any depth, also while it is folded. */
  activity: ThreadTreeInfo<SessionNode>["activity"];
  /** Visible session rows (empty while the group is folded). */
  sessions: readonly SessionNode[];
}

/** One flat search row combining list metadata with an optional content match. */
export interface SearchResultNode {
  remote?: WorkspaceView["remote"];
  id: SessionId;
  title: string;
  workspace: string;
  parentTitle?: string;
  /** A Session-scoped UI consumer is awaiting this user. */
  pendingInteraction?: SessionPendingInteractionStatus;
  running: boolean;
  /** Running direct children in the loaded subagent catalog. */
  runningSubagentCount: number;
  /** Finished running while not selected and not yet opened (the green "done" reminder dot). */
  completed: boolean;
  /** In the registry-global archive set: shown grayed and not openable. */
  archived: boolean;
  snippet?: string;
}

/** Bounded merged search projection plus the refine-query hint bit. */
export interface SearchResultSet {
  items: readonly SearchResultNode[];
  hasMore: boolean;
}

/** Viewing state consumed by the derivation. */
export interface TreeView {
  expandedGroups: readonly string[];
  /**
   * Omit active pins from Workspace groups and sectioned rows everywhere when
   * dedicated sections render them; Recents keeps pinned rows in recency order.
   * Membership is unchanged.
   */
  excludePinned?: boolean;
  /**
   * Omit non-pinned hidden group member sessions from Workspace groups while
   * keeping Recents unfiltered so `recentSidebarWindow` can derive group order
   * and activity from all members.
   */
  hiddenSessionIds?: ReadonlySet<string>;
}

interface Group {
  remote?: WorkspaceView["remote"];
  key: string;
  workspaceId: WorkspaceId | undefined;
  cwd: string | undefined;
  createdAt: number | undefined;
  label: string;
  sessions: SessionSummary[];
}

/**
 * Directory display label: basename of the path (both separators accepted).
 * Ungrouped-bucket fallback for surfaces without a workspace title.
 * @param cwd - directory path, or undefined for the ungrouped bucket.
 * @returns basename, the raw cwd when it has no basename, or an empty ungrouped marker.
 */
export function workspaceLabel(cwd: string | undefined): string {
  if (cwd === undefined || cwd === "") return "";
  const base = workspaceTitleOf(cwd);
  return base !== "" ? base : cwd;
}

/**
 * Project known account members by current Session recency.
 * @param sessionIds - authoritative account membership.
 * @param summaries - current Session summaries; members without a summary are omitted until it arrives.
 * @returns known members newest first, with Session identity as the deterministic tie-break.
 */
export function orderByRecency(
  sessionIds: readonly SessionId[],
  summaries: SessionListState["byId"],
): SessionId[] {
  return sessionIds
    .flatMap((id) => {
      const summary = summaries[id];
      if (summary === undefined) return [];
      return [{ id, rank: summary.updatedAt }];
    })
    .sort((a, b) => {
      if (a.rank !== b.rank) return b.rank - a.rank;
      return a.id < b.id ? -1 : 1;
    })
    .map((member) => member.id);
}

/**
 * Reconcile a browser-local manual order with current account membership.
 * New ordinary forks precede their sources without changing saved entries' relative order.
 * @param memberIds - authoritative account membership.
 * @param savedOrder - previously saved browser-local order.
 * @param summaries - current Session metadata; unknown new members wait for their summaries.
 * @param rowState - global pin and archive membership; only account members can supplement the order.
 * @returns saved relative positions plus missing members ordered by pin, fork source, recency, and archive status.
 */
export function reconcileManualOrder(
  memberIds: readonly SessionId[],
  savedOrder: readonly string[] | undefined,
  summaries: SessionListState["byId"],
  rowState?: Pick<SessionRowState, "pinnedSessionIds" | "archivedSessionIds">,
): SessionId[] {
  const members = new Map(memberIds.map((id) => [id as string, id]));
  const included = new Set<string>();
  const ordered: SessionId[] = [];
  for (const key of savedOrder ?? []) {
    const id = members.get(key);
    if (id === undefined || included.has(key)) continue;
    ordered.push(id);
    included.add(key);
  }
  const archived = new Set(rowState?.archivedSessionIds);
  const pins: SessionId[] = [];
  for (const sessionId of rowState?.pinnedSessionIds ?? []) {
    const id = members.get(sessionId);
    if (id === undefined || included.has(id) || archived.has(id) || summaries[id] === undefined)
      continue;
    pins.push(id);
    included.add(id);
  }
  const ordinary: SessionId[] = [];
  const archives: SessionId[] = [];
  for (const id of orderByRecency(
    [...members.values()].filter((id) => !included.has(id)),
    summaries,
  )) {
    if (archived.has(id)) archives.push(id);
    else ordinary.push(id);
  }
  const result = [...pins, ...ordered, ...ordinary, ...archives];
  const pending = new Set(ordinary);
  const placeFork = (id: SessionId): void => {
    if (!pending.delete(id)) return;
    const parentId = summaries[id]?.parentId;
    if (parentId === undefined || parentId === id || !result.includes(parentId)) return;
    placeFork(parentId);
    result.splice(result.indexOf(id), 1);
    result.splice(result.indexOf(parentId), 0, id);
  };
  for (const id of [...ordinary].reverse()) placeFork(id);
  return result;
}

/**
 * Keep the selected provisional New Session ahead of either base order.
 * @param order - recency or reconciled manual order.
 * @param currentBlank - selected blank Session in this account, when present.
 * @returns a copy with the selected blank first and no duplicate slot.
 */
export function pinCurrentBlank(
  order: readonly SessionId[],
  currentBlank: SessionId | undefined,
): SessionId[] {
  if (currentBlank === undefined) return [...order];
  return [currentBlank, ...order.filter((id) => id !== currentBlank)];
}

/** Apply a visible drop to the complete account without removing hidden members. */
export function sessionDragOrder(
  order: readonly SessionId[],
  rows: readonly SessionNode[],
  drag: { readonly sessionId: SessionNode["id"]; readonly pinned: boolean },
  over: { readonly id: SessionNode["id"]; readonly half: "before" | "after" },
  partitionByPinned = true,
): SessionId[] | undefined {
  const source = rows.find((row) => row.id === drag.sessionId);
  const target = rows.find((row) => row.id === over.id);
  if (
    source === undefined ||
    target === undefined ||
    source.blank ||
    (partitionByPinned && (source.pinned !== drag.pinned || target.pinned !== drag.pinned)) ||
    source.id === target.id ||
    !order.includes(source.id)
  )
    return;
  const section = partitionByPinned ? rows.filter((row) => row.pinned === drag.pinned) : rows;
  const sourceIndex = section.findIndex((row) => row.id === source.id);
  const withoutSource = section.filter((row) => row.id !== source.id);
  const insertAt =
    withoutSource.findIndex((row) => row.id === target.id) + (over.half === "after" ? 1 : 0);
  if (insertAt === sourceIndex) return;
  const next = order.filter((id) => id !== source.id);
  const targetIndex = next.indexOf(target.id);
  if (targetIndex === -1) return;
  next.splice(targetIndex + (over.half === "after" ? 1 : 0), 0, source.id);
  return pinCurrentBlank(next, rows.find((row) => row.blank)?.id);
}

/**
 * Archived-row visibility choice: the default hides archived rows, `show`
 * mixes them into their kept slots, and `only` restricts the view (and
 * search) to archived rows.
 */
export type ArchivedFilter = "default" | "show" | "only";

/**
 * Only Sessions with submitted work enter navigation. Blank drafts remain in
 * the composer until their first prompt, matching Codex's sidebar behavior.
 * Subagent children use their parent header catalog; archived sessions follow
 * the archived filter, while their accounting slots remain either way so
 * unarchiving restores position.
 */
function sessionVisible(
  session: SessionSummary,
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
): boolean {
  if (session.origin === "subagent" || session.blank) return false;
  switch (archivedFilter) {
    case "default":
      return !archived.has(session.id);
    case "show":
      return true;
    case "only":
      return archived.has(session.id);
    /* v8 ignore next 2 -- closed-union backstop; only reached if the filter is forged */
    default:
      return assertNever(archivedFilter);
  }
}

/** Registry-global row state consumed by every tree derivation. */
export interface SessionRowState {
  /** Registry-global pin ids; pinned rows lead their section in the local order. */
  pinnedSessionIds: readonly SessionId[];
  sectionedSessionIds?: ReadonlySet<SessionId>;
  /** Archive set; members keep their slots and show grayed while visible. */
  archivedSessionIds: readonly SessionId[];
  /** Archived-row visibility choice applied to lists and search alike. */
  archivedFilter: ArchivedFilter;
}

/**
 * Partition visible rows into pinned and ordinary sections without changing
 * either partition's caller order. Blank drafts are filtered before this step.
 */
function sectionMembers<T extends { id: SessionId }>(
  members: readonly T[],
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
): T[] {
  const leading: T[] = [];
  const rest: T[] = [];
  for (const member of members) {
    if (!archived.has(member.id) && pinned.has(member.id)) leading.push(member);
    else rest.push(member);
  }
  return [...leading, ...rest];
}

/**
 * Blank drafts have no navigation title and never enter search. Unnamed
 * history also yields an empty title for localization and does not match a
 * directory-name title search.
 */
function sessionTitle(session: SessionSummary): string {
  return session.blank ? "" : (session.title?.trim() ?? "");
}

/** Parse a Workspace creation timestamp, treating invalid or epoch-zero placeholders as absent. */
function parseCreatedAt(createdAt: string): number | undefined {
  const ts = Date.parse(createdAt);
  return Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

/** Build one group without projecting session lineage into presentation. */
function buildGroup(
  key: string,
  workspaceId: WorkspaceId | undefined,
  cwd: string | undefined,
  createdAt: number | undefined,
  label: string,
  members: readonly SessionSummary[],
  remote?: WorkspaceView["remote"],
): Group {
  return { key, workspaceId, cwd, createdAt, label, sessions: [...members], remote };
}

/**
 * Group Sessions by Workspace: one group per caller-ordered entity, with
 * members resolved from caller-ordered sessionIds. Recents follows the general
 * catalog, newest first.
 */
function groupByWorkspace(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  archived: ReadonlySet<SessionId>,
  archivedFilter: ArchivedFilter,
): Group[] {
  const workspaceOnly = new Set(list.workspaceOnlyIds);
  const workspaceHistoryMembers = new Set<SessionId>();
  const groups: Group[] = [];
  for (const workspace of workspaces) {
    const members: SessionSummary[] = [];
    for (const id of workspace.sessionIds) {
      const summary = list.byId[id];
      if (summary === undefined) continue; // account may lead the list pull; the row appears when the summary lands
      if (!sessionVisible(summary, archived, archivedFilter)) continue;
      members.push(summary);
      if (workspaceOnly.has(id)) workspaceHistoryMembers.add(id);
    }
    // The archived-only view lists archives, not the Workspace inventory, so
    // a Workspace without archived Sessions contributes no group.
    if (archivedFilter === "only" && members.length === 0) continue;
    groups.push(
      buildGroup(
        workspace.workspaceId,
        workspace.workspaceId,
        workspace.path,
        parseCreatedAt(workspace.createdAt),
        workspace.title,
        members,
        workspace.remote,
      ),
    );
  }
  const recent = orderByRecency(
    list.ids.filter((id) => !workspaceHistoryMembers.has(id)),
    list.byId,
  )
    .map((id) => list.byId[id])
    .filter(
      (s): s is SessionSummary => s !== undefined && sessionVisible(s, archived, archivedFilter),
    );
  if (recent.length > 0) {
    groups.push(buildGroup(UNGROUPED_KEY, undefined, undefined, undefined, "", recent));
  }
  return groups;
}

/** Keep navigation presentation independent from domain-owned interaction objects. */
function visiblePendingKind(kind: string | undefined): SessionPendingInteractionStatus | undefined {
  switch (kind) {
    case "approval":
    case "plan-review":
    case "question":
      return kind;
    default:
      return undefined;
  }
}

const delegatedChildrenCache = new WeakMap<SessionListState, Map<SessionId, SessionSummary[]>>();

/** Index delegated child sessions by parent id once per SessionListState snapshot. */
export function delegatedChildrenByParent(
  list: SessionListState,
): Map<SessionId, SessionSummary[]> {
  const cached = delegatedChildrenCache.get(list);
  if (cached !== undefined) return cached;
  const byParent = new Map<SessionId, SessionSummary[]>();
  for (const summary of Object.values(list.byId)) {
    const parentId = threadTreeParentOf(summary, list);
    if (parentId === null || parentId === summary.id) continue;
    const key = SessionId(parentId);
    const children = byParent.get(key);
    if (children === undefined) byParent.set(key, [summary]);
    else children.push(summary);
  }
  delegatedChildrenCache.set(list, byParent);
  return byParent;
}

function ancestorsOf(list: SessionListState, sessionId: SessionId): Set<SessionId> {
  const ancestors = new Set<SessionId>([sessionId]);
  let current = list.byId[sessionId];
  while (current !== undefined) {
    const parentId = threadTreeParentOf(current, list);
    if (parentId === null) break;
    const key = SessionId(parentId);
    if (ancestors.has(key)) break;
    ancestors.add(key);
    current = list.byId[key];
  }
  return ancestors;
}

function runningChildCount(
  list: SessionListState,
  parentId: SessionId,
  statuses: SessionStatuses,
): number {
  const catalog = list.projectionsBySession[parentId]?.values.subagentCatalog;
  if (!catalog || catalog.length === 0) return 0;
  const seen = new Set<SessionId>();
  let count = 0;
  for (const child of catalog) {
    if (child.id === parentId || seen.has(child.id)) continue;
    seen.add(child.id);
    if ((statuses.get(child.id)?.running ?? list.byId[child.id]?.running) === true) count += 1;
  }
  return count;
}

function hasRunningDelegatedChild(
  list: SessionListState,
  parentId: SessionId,
  statuses: SessionStatuses,
  archived?: ReadonlySet<SessionId>,
  childrenByParent?: ReadonlyMap<SessionId, readonly SessionSummary[]>,
): boolean {
  const byParent = childrenByParent ?? delegatedChildrenByParent(list);
  const direct = byParent.get(parentId);
  if (direct === undefined || direct.length === 0) return false;
  const visited = ancestorsOf(list, parentId);
  const stack: SessionSummary[] = [...direct];
  while (stack.length > 0) {
    const child = stack.pop()!;
    if (visited.has(child.id)) continue;
    visited.add(child.id);
    if (
      !archived?.has(child.id) &&
      ((statuses.get(child.id)?.running ?? child.running) === true ||
        runningChildCount(list, child.id, statuses) > 0)
    ) {
      return true;
    }
    const nested = byParent.get(child.id);
    if (nested !== undefined) {
      for (const next of nested) {
        if (!visited.has(next.id)) stack.push(next);
      }
    }
  }
  return false;
}

/** Existing list/status facts shared by sidebar and visit-only navigation, without opening a Session. */
export function sessionActivity(
  summary: SessionSummary,
  list: SessionListState,
  statuses: SessionStatuses,
  archived?: ReadonlySet<SessionId>,
  childrenByParent?: ReadonlyMap<SessionId, readonly SessionSummary[]>,
): Pick<SessionNode, "pendingInteraction" | "running" | "runningSubagentCount" | "completed"> {
  const status = statuses.get(summary.id);
  const pendingInteraction = visiblePendingKind(status?.pendingInteraction?.kind);
  const running = status?.running ?? summary.running;
  const runningSubagentCount = runningChildCount(list, summary.id, statuses);
  return {
    running,
    runningSubagentCount,
    completed:
      !running &&
      runningSubagentCount === 0 &&
      !hasRunningDelegatedChild(list, summary.id, statuses, archived, childrenByParent) &&
      status?.pendingInteraction === undefined &&
      status?.completionUnread === true,
    ...(pendingInteraction === undefined ? {} : { pendingInteraction }),
  };
}

function sessionNode(
  s: SessionSummary,
  list: SessionListState,
  statuses: SessionStatuses,
  pinned: ReadonlySet<SessionId>,
  archived: ReadonlySet<SessionId>,
  includeServerDescendantCount: boolean,
  childrenByParent: ReadonlyMap<SessionId, readonly SessionSummary[]>,
): SessionNode {
  const activity = sessionActivity(s, list, statuses, archived, childrenByParent);
  const isArchived = archived.has(s.id);
  const rawServerCount = s.projectionValues?.threadTreeDescendantCount;
  const serverDescendantCount =
    includeServerDescendantCount &&
    !isArchived &&
    typeof rawServerCount === "number" &&
    Number.isFinite(rawServerCount) &&
    rawServerCount > 0
      ? Math.floor(rawServerCount)
      : undefined;
  return {
    id: s.id,
    reference: threadReferenceOf(s),
    remote: s.projectionValues?.remoteHost ?? undefined,
    title: sessionTitle(s),
    ...(s.cwd === undefined ? {} : { cwd: s.cwd }),
    blank: s.blank,
    ...activity,
    completed: !isArchived && activity.completed,
    pinned: !isArchived && pinned.has(s.id),
    archived: isArchived,
    updatedAt: s.updatedAt,
    ...(serverDescendantCount === undefined ? {} : { serverDescendantCount }),
  };
}

/** Same-host delegation parent, independent of native Subagent lineage. */
export function threadTreeParentOf(
  summary: SessionSummary,
  list?: SessionListState,
): string | null {
  const parentId = summary.projectionValues?.threadTreeParent ?? null;
  if (parentId === null) return null;
  const parent = list?.byId[SessionId(parentId)];
  if (parent === undefined) return null;
  const host =
    summary.projectionValues?.threadReference?.hostId ??
    summary.projectionValues?.remoteHost?.hostId ??
    "local";
  const parentHost =
    parent.projectionValues?.threadReference?.hostId ??
    parent.projectionValues?.remoteHost?.hostId ??
    "local";
  return host === parentHost ? parentId : null;
}

const MAX_DEFAULT_FOREST_NODE_CACHE = 8_192;
const defaultForestNodeCache = new Map<SessionId, SessionNode>();
const defaultPrunedForestNodeCache = new Map<SessionId, SessionNode>();

function sameRemote(
  a: WorkspaceView["remote"] | undefined,
  b: WorkspaceView["remote"] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.hostId === b.hostId &&
    a.displayName === b.displayName &&
    a.state === b.state &&
    a.color === b.color &&
    a.filePreview === b.filePreview &&
    a.workspaceFiles === b.workspaceFiles &&
    a.officePreview === b.officePreview
  );
}

function sameThreadReference(
  a: ThreadReference | undefined,
  b: ThreadReference | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return a.hostId === b.hostId && a.threadId === b.threadId && a.title === b.title;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameNodeArray(a: readonly SessionNode[], b: readonly SessionNode[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSessionNodeOwnFields(a: SessionNode, b: SessionNode): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.cwd === b.cwd &&
    a.blank === b.blank &&
    a.pendingInteraction === b.pendingInteraction &&
    a.running === b.running &&
    a.runningSubagentCount === b.runningSubagentCount &&
    a.completed === b.completed &&
    a.pinned === b.pinned &&
    a.archived === b.archived &&
    a.updatedAt === b.updatedAt &&
    a.serverDescendantCount === b.serverDescendantCount &&
    sameRemote(a.remote, b.remote) &&
    sameThreadReference(a.reference, b.reference)
  );
}

function sameTreeInfo(
  a: ThreadTreeInfo<SessionNode> | undefined,
  b: ThreadTreeInfo<SessionNode> | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.depth === b.depth &&
    a.parentId === b.parentId &&
    a.descendantCount === b.descendantCount &&
    a.unarchivedDescendantCount === b.unarchivedDescendantCount &&
    a.updatedAt === b.updatedAt &&
    a.activity.running === b.activity.running &&
    a.activity.pendingInteraction === b.activity.pendingInteraction &&
    a.activity.completed === b.activity.completed &&
    sameStringArray(a.descendantIds, b.descendantIds) &&
    sameNodeArray(a.children, b.children)
  );
}

function reconcileForestNodes(
  roots: SessionNode[],
  cache: Map<SessionId, SessionNode>,
  pruneAbsent: boolean,
): SessionNode[] {
  const seen = pruneAbsent ? new Set<SessionId>() : undefined;
  const reconcile = (node: SessionNode): SessionNode => {
    seen?.add(node.id);
    const info = node.tree;
    let candidate = node;
    if (info !== undefined && info.children.length > 0) {
      let anyChildReplaced = false;
      const children = info.children.map((child) => {
        const reconciledChild = reconcile(child);
        if (reconciledChild !== child) anyChildReplaced = true;
        return reconciledChild as typeof child;
      });
      if (anyChildReplaced) {
        candidate = { ...node, tree: { ...info, children } };
      }
    }
    const previous = cache.get(candidate.id);
    if (
      previous !== undefined &&
      sameSessionNodeOwnFields(previous, candidate) &&
      sameTreeInfo(previous.tree, candidate.tree)
    ) {
      // Refresh recency when using bounded default caches.
      if (!pruneAbsent) {
        cache.delete(candidate.id);
        cache.set(candidate.id, previous);
      }
      return previous;
    }
    cache.delete(candidate.id);
    cache.set(candidate.id, candidate);
    return candidate;
  };
  const reconciled = roots.map(reconcile);
  if (seen !== undefined) {
    for (const id of cache.keys()) {
      if (!seen.has(id)) cache.delete(id);
    }
  } else if (cache.size > MAX_DEFAULT_FOREST_NODE_CACHE) {
    let excess = cache.size - MAX_DEFAULT_FOREST_NODE_CACHE;
    for (const id of cache.keys()) {
      if (excess <= 0) break;
      cache.delete(id);
      excess -= 1;
    }
  }
  return reconciled;
}

/** Build once across Workspaces so children follow their root's group. */
export function deriveThreadForest(
  list: SessionListState,
  rowState: SessionRowState,
  statuses: SessionStatuses,
  hiddenSessionIds?: ReadonlySet<string>,
  previousNodes?: Map<SessionId, SessionNode>,
): SessionNode[] {
  const archived = new Set(rowState.archivedSessionIds);
  const pinned = new Set(rowState.pinnedSessionIds);
  const includeServerDescendantCount = rowState.archivedFilter !== "only";
  const childrenByParent = delegatedChildrenByParent(list);
  const visibleIds = visibleSessionIds(list, rowState.archivedSessionIds, rowState.archivedFilter);
  const visibleIdSet = new Set(visibleIds);
  const rows = visibleIds.flatMap((id) => {
    const summary = list.byId[id];
    const continuation = summary?.projectionValues?.codexhostHandoffTarget;
    const status = statuses.get(id);
    const hasLoadedVisibleChild =
      childrenByParent
        .get(id)
        ?.some(
          (child) => visibleIdSet.has(child.id) && !rowState.sectionedSessionIds?.has(child.id),
        ) === true;
    const rawServerCount = summary?.projectionValues?.threadTreeDescendantCount;
    const hasServerDescendant =
      includeServerDescendantCount &&
      typeof rawServerCount === "number" &&
      Number.isFinite(rawServerCount) &&
      rawServerCount > 0;
    if (
      continuation &&
      continuation !== id &&
      list.byId[continuation] &&
      !archived.has(continuation) &&
      !archived.has(id) &&
      !pinned.has(id) &&
      !(status?.running ?? summary?.running) &&
      runningChildCount(list, id, statuses) === 0 &&
      status?.pendingInteraction === undefined &&
      !hasLoadedVisibleChild &&
      !hasServerDescendant
    ) {
      return [];
    }
    return summary === undefined
      ? []
      : [
          sessionNode(
            summary,
            list,
            statuses,
            pinned,
            archived,
            includeServerDescendantCount,
            childrenByParent,
          ),
        ];
  });
  const forest = buildThreadTree(rows, (row) => {
    if (rowState.sectionedSessionIds?.has(row.id)) return null;
    const summary = list.byId[row.id];
    return summary === undefined ? null : threadTreeParentOf(summary, list);
  });
  const pruned = Boolean(hiddenSessionIds && hiddenSessionIds.size > 0);
  const result = pruned
    ? pruneThreadTree(forest, (node) => !node.pinned && hiddenSessionIds!.has(node.id))
    : forest;
  const cache = previousNodes ?? (pruned ? defaultPrunedForestNodeCache : defaultForestNodeCache);
  return reconcileForestNodes(result, cache, previousNodes !== undefined);
}

/**
 * Derive the workspace browser groups from display-tree roots.
 *
 * Every group shows, except that the archived-only filter drops groups
 * without visible members; sessions populate under expanded groups with
 * pinned rows leading in the selected local order. Blank sessions stay out of
 * the sidebar until the first prompt; archived sessions keep their slots and
 * appear per the archived filter. Content
 * search lives outside this derivation (see {@link deriveSearchResults}).
 * @param list - sessions list snapshot (`mainView` retention feeds containsCurrent).
 * @param workspaces - real Workspaces in Host group order with caller-projected Session order.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @param view - local expansion arrays.
 * @returns group sections in render order.
 */
export function deriveGroups(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
  view: TreeView,
  precomputedRoots?: ReadonlyMap<SessionId, SessionNode>,
): GroupNode[] {
  const archived = new Set(rowState.archivedSessionIds);
  const pinned = new Set(rowState.pinnedSessionIds);
  const expandedGroups = new Set(view.expandedGroups);
  const current = mainSessionId(list);
  const roots =
    precomputedRoots ??
    new Map(deriveThreadForest(list, rowState, statuses).map((node) => [node.id, node]));
  const workspaceRoots =
    view.hiddenSessionIds && view.hiddenSessionIds.size > 0
      ? new Map(
          pruneThreadTree(
            [...roots.values()],
            (node) => !node.pinned && view.hiddenSessionIds!.has(node.id),
          ).map((node) => [node.id, node]),
        )
      : roots;
  const groups: GroupNode[] = [];
  for (const g of groupByWorkspace(list, workspaces, archived, rowState.archivedFilter)) {
    const expanded = expandedGroups.has(g.key);
    const isRecent = g.key === UNGROUPED_KEY;
    const groupRoots = isRecent ? roots : workspaceRoots;
    const members = g.sessions.flatMap((session) => {
      const root = groupRoots.get(session.id);
      return root === undefined ||
        (view.excludePinned &&
          ((!isRecent && root.pinned) || rowState.sectionedSessionIds?.has(root.id)))
        ? []
        : [root];
    });
    if (isRecent)
      members.sort(
        (a, b) =>
          (b.tree?.updatedAt ?? b.updatedAt) - (a.tree?.updatedAt ?? a.updatedAt) ||
          a.id.localeCompare(b.id),
      );
    const activity = { running: 0, pendingInteraction: 0, completed: 0 };
    for (const node of members) {
      if (node.archived) continue;
      activity.running +=
        Number(node.running || node.runningSubagentCount > 0) + (node.tree?.activity.running ?? 0);
      activity.pendingInteraction +=
        Number(node.pendingInteraction !== undefined) +
        (node.tree?.activity.pendingInteraction ?? 0);
      activity.completed += Number(node.completed) + (node.tree?.activity.completed ?? 0);
    }
    groups.push({
      key: g.key,
      workspaceId: g.workspaceId,
      cwd: g.cwd,
      createdAt: g.createdAt,
      label: g.label,
      remote: g.remote,
      sessionCount: members.length,
      expanded,
      activity,
      containsCurrent: members.some(
        (node) =>
          node.id === current ||
          (current !== undefined && node.tree?.descendantIds.includes(current)),
      ),
      sessions: expanded
        ? isRecent && view.excludePinned
          ? members
          : sectionMembers(members, pinned, archived)
        : [],
    });
  }
  return groups;
}

/**
 * Select complete flat-list membership, independently of archive visibility.
 * @param list - sessions list snapshot.
 * @param archivedSessionIds - known archive IDs whose unloaded order slots must survive.
 * @returns ordinary Session ids and unloaded archive slots, excluding known blank drafts.
 */
export function sessionMemberIds(
  list: SessionListState,
  archivedSessionIds: readonly SessionId[] = [],
): SessionId[] {
  return [
    ...visibleSessionIds(list, [], "show"),
    ...archivedSessionIds.filter((id) => list.byId[id] === undefined),
  ];
}

/**
 * Select visible flat-list members without deriving row presentation or ordering.
 * @param list - sessions list snapshot.
 * @param archivedSessionIds - registry-global archive set.
 * @param archivedFilter - archived-row visibility choice.
 * @returns known visible Session ids in list order, including ordinary forks and excluding blank drafts.
 */
export function visibleSessionIds(
  list: SessionListState,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
): SessionId[] {
  const archived = new Set(archivedSessionIds);
  return list.ids.filter((id) => {
    const s = list.byId[id];
    return s !== undefined && sessionVisible(s, archived, archivedFilter);
  });
}

/**
 * Derive flat rows from the browser's complete ordered Session ids, optionally
 * fronting pinned rows ahead of the supplied order.
 * @param list - sessions list snapshot used to select the ids.
 * @param sessionIds - complete account members in the selected order, including hidden archives.
 * @param rowState - registry-global pin and archive sets plus the archived filter.
 * @param statuses - unified UI status by Session.
 * @param precomputedRoots - optional precomputed display-tree root map.
 * @param options - pass `floatPinned: false` to keep supplied order when a dedicated Pinned section renders pins.
 * @returns flat rows in the selected order with current status indicators.
 */
export function deriveFlat(
  list: SessionListState,
  sessionIds: readonly SessionId[],
  rowState: SessionRowState,
  statuses: SessionStatuses,
  precomputedRoots?: ReadonlyMap<SessionId, SessionNode>,
  options?: {
    readonly floatPinned?: boolean;
    readonly hiddenSessionIds?: ReadonlySet<string>;
  },
): SessionNode[] {
  if (sessionIds.length === 0) return [];
  const archived = new Set(rowState.archivedSessionIds);
  const pinned = new Set(rowState.pinnedSessionIds);
  const roots =
    precomputedRoots ??
    new Map(
      deriveThreadForest(list, rowState, statuses, options?.hiddenSessionIds).map((node) => [
        node.id,
        node,
      ]),
    );
  const members = sessionIds.flatMap((id) => {
    const node = roots.get(id);
    return node === undefined ? [] : [node];
  });
  return options?.floatPinned === false ? members : sectionMembers(members, pinned, archived);
}

/**
 * Merge immediate title/Workspace substring matches with ranked Host content
 * matches. Local rows lead newest-first, content-only rows retain backend
 * order, and duplicate sessions receive the backend snippet in place.
 * @param list - session metadata authority.
 * @param workspaces - Workspace membership and display labels.
 * @param query - caller text; surrounding whitespace is ignored.
 * @param archivedSessionIds - registry-global archive set (members match per the archived filter).
 * @param archivedFilter - archived-row visibility choice; search follows it.
 * @param statuses - unified UI status by Session.
 * @param content - ranked Host content-search page.
 * @param limit - protocol-owned maximum merged row count.
 * @returns bounded deduplicated flat rows and a refine-query hint bit.
 */
export function deriveSearchResults(
  list: SessionListState,
  workspaces: readonly WorkspaceView[],
  query: string,
  archivedSessionIds: readonly SessionId[],
  archivedFilter: ArchivedFilter,
  statuses: SessionStatuses,
  content: { items: readonly SessionSearchResultItem[]; hasMore: boolean },
  limit: number,
): SearchResultSet {
  const q = query.trim().toLowerCase();
  if (q === "") return { items: [], hasMore: false };
  const archived = new Set(archivedSessionIds);
  const workspaceBySession = new Map<SessionId, string>();
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds) {
      if (!workspaceBySession.has(sessionId)) workspaceBySession.set(sessionId, workspace.title);
    }
  }
  const labelOf = (summary: SessionSummary): string =>
    workspaceBySession.get(summary.id) ?? workspaceLabel(summary.cwd);
  const contentBySession = new Map<SessionId, SessionSearchResultItem>();
  for (const item of content.items) {
    if (!contentBySession.has(item.sessionId)) contentBySession.set(item.sessionId, item);
  }

  const local: SessionSummary[] = [];
  for (const id of list.ids) {
    const summary = list.byId[id];
    // Blank placeholders never match a query (their canonical title displays
    // localized, so matching it would tie search to one language).
    if (
      summary === undefined ||
      summary.blank ||
      !sessionVisible(summary, archived, archivedFilter)
    )
      continue;
    if (
      sessionTitle(summary).toLowerCase().includes(q) ||
      labelOf(summary).toLowerCase().includes(q)
    ) {
      local.push(summary);
    }
  }
  const localById = new Map(local.map((summary) => [summary.id, summary]));
  const orderedLocal = orderByRecency(
    local.map((summary) => summary.id),
    list.byId,
  ).map((id) => localById.get(id) as SessionSummary);

  const ordered: SessionSummary[] = [];
  const included = new Set<SessionId>();
  const include = (summary: SessionSummary): void => {
    if (included.has(summary.id)) return;
    included.add(summary.id);
    ordered.push(summary);
  };
  for (const summary of orderedLocal) include(summary);
  for (const item of content.items) {
    const summary = list.byId[item.sessionId];
    if (
      summary !== undefined &&
      !summary.blank &&
      sessionVisible(summary, archived, archivedFilter)
    )
      include(summary);
  }

  const childrenByParent = delegatedChildrenByParent(list);
  return {
    items: ordered.slice(0, limit).map((summary) => {
      const match = contentBySession.get(summary.id);
      const activity = sessionActivity(summary, list, statuses, archived, childrenByParent);
      const isArchived = archived.has(summary.id);
      const parentId = threadTreeParentOf(summary, list);
      return {
        id: summary.id,
        title: sessionTitle(summary),
        workspace: labelOf(summary),
        ...(parentId === null
          ? {}
          : {
              parentTitle: list.byId[SessionId(parentId)]?.title ?? "",
            }),
        remote: summary.projectionValues?.remoteHost ?? undefined,
        running: activity.running,
        runningSubagentCount: activity.runningSubagentCount,
        ...(activity.pendingInteraction === undefined
          ? {}
          : { pendingInteraction: activity.pendingInteraction }),
        completed: !isArchived && activity.completed,
        archived: isArchived,
        ...(match === undefined ? {} : { snippet: match.snippet }),
      };
    }),
    hasMore: content.hasMore || ordered.length > limit,
  };
}

/** Normalize separators for comparison without interpreting POSIX backslashes as separators. */
function folderPath(path: string): string {
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith("\\\\");
  return (windows ? path.replaceAll("\\", "/") : path).replace(/\/+$/, "");
}

/**
 * Find the nearest registered ancestor, excluding the Workspace directory itself.
 * Paths use Host spelling; matching is case-sensitive, like Workspace identity.
 * @param path - Workspace directory.
 * @param parents - registered Workspace directory paths.
 * @returns the owning parent path, or undefined when no parent contains the Workspace.
 */
export function owningParentFolder(path: string, parents: readonly string[]): string | undefined {
  const child = folderPath(path);
  let owner: string | undefined;
  let length = -1;
  for (const parent of parents) {
    const root = folderPath(parent);
    if (root.length > length && child !== root && child.startsWith(`${root}/`)) {
      owner = parent;
      length = root.length;
    }
  }
  return owner;
}
