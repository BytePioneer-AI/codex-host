import type { StoredSectionPlacementV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type {
  DecodedThreadListRequest,
  JsonObject,
  ThreadListExternalAnchor,
  ThreadListSortDirection,
  ThreadListSortKey,
} from "@codexhost/protocol-core";

import { externalThreadValue } from "./external-thread-repository.js";

export interface ExternalThreadListRuntimeState {
  running: boolean;
  loaded?: boolean;
  preview?: string;
  activeFlags?: readonly ("waitingOnApproval" | "waitingOnUserInput")[];
  /** Submitted work remains visible while the Harness is establishing its native identity. */
  hasSubmittedTurn?: boolean;
}

export interface ThreadListEntry {
  source: "external" | "official";
  thread: JsonObject;
  timestamp: number;
}

export interface ExternalThreadListPage {
  data: ThreadListEntry[];
  hasMore: boolean;
}

function unixTimestamp(value: string, field: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`External Thread ${field} is invalid`);
  return Math.floor(parsed / 1_000);
}

function threadId(thread: JsonObject): string {
  if (typeof thread.id !== "string" || thread.id.length === 0) {
    throw new Error("Thread list row has no stable ID");
  }
  return thread.id;
}

export function threadListTimestamp(thread: JsonObject, sortKey: ThreadListSortKey): number {
  const field =
    sortKey === "created_at"
      ? thread.createdAt
      : sortKey === "updated_at"
        ? thread.updatedAt
        : (thread.recencyAt ?? thread.updatedAt);
  if (!Number.isSafeInteger(field)) {
    throw new Error(`Thread list row has no valid ${sortKey} timestamp`);
  }
  return field as number;
}

function compareTimestamp(left: number, right: number, direction: ThreadListSortDirection): number {
  if (left === right) return 0;
  return direction === "asc" ? left - right : right - left;
}

export function compareThreadListEntries(
  left: ThreadListEntry,
  right: ThreadListEntry,
  direction: ThreadListSortDirection,
): number {
  const byTimestamp = compareTimestamp(left.timestamp, right.timestamp, direction);
  if (byTimestamp !== 0) return byTimestamp;
  if (left.source !== right.source) return left.source === "external" ? -1 : 1;
  if (left.source === "official") return 0;
  const leftId = threadId(left.thread);
  const rightId = threadId(right.thread);
  return leftId === rightId ? 0 : leftId < rightId ? -1 : 1;
}

function compareExternalAnchor(
  entry: ThreadListEntry,
  anchor: ThreadListExternalAnchor,
  direction: ThreadListSortDirection,
): number {
  const byTimestamp = compareTimestamp(entry.timestamp, anchor.timestamp, direction);
  if (byTimestamp !== 0) return byTimestamp;
  const id = threadId(entry.thread);
  return id === anchor.threadId ? 0 : id < anchor.threadId ? -1 : 1;
}

export function externalAnchor(entry: ThreadListEntry): ThreadListExternalAnchor {
  if (entry.source !== "external") throw new Error("Expected an External Thread list entry");
  return { timestamp: entry.timestamp, threadId: threadId(entry.thread) };
}

function includesExternalRecord(
  record: StoredThreadSummaryV1,
  query: DecodedThreadListRequest,
  byId: ReadonlyMap<string, StoredThreadSummaryV1>,
  sectionId: string | null,
  hasSubmittedTurn: boolean,
): boolean {
  const hasPendingInjection =
    record.state === "creating" && (record.pendingInjectedText?.length ?? 0) > 0;
  if (
    (record.state !== "ready" || !record.nativeSessionRef) &&
    !hasSubmittedTurn &&
    !hasPendingInjection
  )
    return false;
  // Rollback retains old records for historical links, but only rebound children
  // belong to the parent's current Native Session (including nested children).
  let current = record;
  const owners = new Set<string>();
  while (current.subagent) {
    if (owners.has(current.hostThreadId)) return false;
    owners.add(current.hostThreadId);
    const parent = byId.get(current.subagent.parentHostThreadId);
    if (
      !parent ||
      parent.state !== "ready" ||
      parent.harnessId !== current.harnessId ||
      parent.nativeSessionRef?.nativeSessionId !== current.nativeSessionRef?.nativeSessionId
    )
      return false;
    current = parent;
  }
  const sourceKind = record.subagent ? "subAgentThreadSpawn" : "vscode";
  const scoped = query.parentThreadId !== null || query.ancestorThreadId !== null;
  if (
    record.subagent &&
    !scoped &&
    !query.sourceKinds?.some((kind) => kind === "subAgent" || kind === "subAgentThreadSpawn")
  )
    return false;
  if (query.parentThreadId !== null && record.subagent?.parentHostThreadId !== query.parentThreadId)
    return false;
  if (query.ancestorThreadId !== null) {
    let parentId = record.subagent?.parentHostThreadId;
    const visited = new Set<string>([record.hostThreadId]);
    while (parentId && parentId !== query.ancestorThreadId && !visited.has(parentId)) {
      visited.add(parentId);
      parentId = byId.get(parentId)?.subagent?.parentHostThreadId;
    }
    if (record.hostThreadId === query.ancestorThreadId || parentId !== query.ancestorThreadId)
      return false;
  }
  // As in native Codex, a Side Chat is listed under its source or by a search that asks for it.
  if (
    query.attachedToThreadId !== null
      ? record.attachedToThreadId !== query.attachedToThreadId
      : record.attachedToThreadId !== undefined && !query.includeAttachedThreads
  )
    return false;
  if (record.archived !== query.archived) return false;
  if (query.projectId !== undefined && (record.projectId ?? null) !== query.projectId) return false;
  if (query.cwd !== null && !query.cwd.includes(record.cwd)) return false;
  if (
    query.modelProviders !== null &&
    query.modelProviders.length > 0 &&
    !query.modelProviders.includes("codexhost")
  ) {
    return false;
  }
  if (
    query.sourceKinds !== null &&
    query.sourceKinds.length > 0 &&
    !query.sourceKinds.includes(sourceKind) &&
    !(record.subagent && query.sourceKinds.includes("subAgent"))
  ) {
    return false;
  }
  if (
    query.searchTerm !== null &&
    !record.title.toLowerCase().includes(query.searchTerm.toLowerCase())
  ) {
    return false;
  }
  if (query.isPinned === true) return false;
  if (query.sectionId !== undefined && query.sectionId !== sectionId) return false;
  return true;
}

export function resolveExternalSessionTreeIds(
  records: readonly StoredThreadSummaryV1[],
): Map<string, string> {
  const byId = new Map(records.map((record) => [record.hostThreadId, record] as const));
  const resolved = new Map<string, string>();

  const resolve = (start: StoredThreadSummaryV1): string => {
    const cached = resolved.get(start.hostThreadId);
    if (cached) return cached;
    const path: StoredThreadSummaryV1[] = [];
    const visited = new Set<string>();
    let current = start;
    while (true) {
      const known = resolved.get(current.hostThreadId);
      if (known) {
        for (const record of path) resolved.set(record.hostThreadId, known);
        return known;
      }
      if (visited.has(current.hostThreadId)) {
        throw new Error("External Thread Fork tree contains a cycle");
      }
      visited.add(current.hostThreadId);
      path.push(current);
      const sourceId = current.subagent?.parentHostThreadId ?? current.forkSource?.hostThreadId;
      const source = sourceId ? byId.get(sourceId) : undefined;
      if (!source) {
        const root = current.hostThreadId;
        for (const record of path) resolved.set(record.hostThreadId, root);
        return root;
      }
      current = source;
    }
  };

  for (const record of records) resolve(record);
  return resolved;
}

export interface ExternalThreadListInput {
  records: readonly StoredThreadSummaryV1[];
  query: DecodedThreadListRequest;
  runtimeFor(threadId: string): ExternalThreadListRuntimeState | null;
  placementOf?(threadId: string): StoredSectionPlacementV1 | undefined;
  isHiddenFromSidebar?(threadId: string): boolean;
}

/** Filter metadata without reading native history; submitted runtime work is also visible. */
export function filterExternalThreadListRecords(
  input: Pick<ExternalThreadListInput, "records" | "query" | "placementOf" | "runtimeFor">,
): StoredThreadSummaryV1[] {
  const byId = new Map(input.records.map((record) => [record.hostThreadId, record]));
  return input.records.filter((record) =>
    includesExternalRecord(
      record,
      input.query,
      byId,
      input.placementOf?.(record.hostThreadId)?.section.id ?? null,
      record.state === "creating" &&
        input.runtimeFor(record.hostThreadId)?.hasSubmittedTurn === true,
    ),
  );
}

/** A filtered record with its sort key; projected to a list row only if it is returned. */
interface ExternalListCandidate {
  entry: ThreadListEntry;
  record?: StoredThreadSummaryV1;
}

function externalListCandidates(input: ExternalThreadListInput): ExternalListCandidate[] {
  return filterExternalThreadListRecords(input).map((record) => ({
    record,
    entry: {
      source: "external",
      // Sorting and anchors read only the id; the full row is built on projection.
      thread: { id: record.hostThreadId },
      timestamp:
        input.query.sortKey === "created_at"
          ? unixTimestamp(record.createdAt, "createdAt")
          : unixTimestamp(record.updatedAt, "updatedAt"),
    },
  }));
}

function externalListProjector(
  input: ExternalThreadListInput,
): (candidate: ExternalListCandidate) => ThreadListEntry {
  let sessionIds: Map<string, string> | undefined;
  return ({ entry, record }) => {
    if (!record) {
      const id = entry.thread.id;
      if (
        typeof id === "string" &&
        entry.thread.showInSidebar !== false &&
        input.isHiddenFromSidebar?.(id)
      ) {
        return { ...entry, thread: { ...entry.thread, showInSidebar: false } };
      }
      return entry;
    }
    sessionIds ??= resolveExternalSessionTreeIds(input.records);
    const runtime = input.runtimeFor(record.hostThreadId);
    const sessionId = sessionIds.get(record.hostThreadId);
    if (!sessionId) throw new Error("External Thread Session tree could not be resolved");
    const placement = input.placementOf?.(record.hostThreadId);
    const hidden =
      record.showInSidebar !== false && input.isHiddenFromSidebar?.(record.hostThreadId) === true;
    const thread = externalThreadValue({
      record: hidden ? { ...record, showInSidebar: false } : record,
      turns: [],
      sessionId,
      loaded: runtime !== null && runtime.loaded !== false,
      running: runtime?.running ?? false,
      ...(runtime?.activeFlags ? { activeFlags: runtime.activeFlags } : {}),
      fallbackPreview: runtime?.preview,
      ...(placement ? { placement } : {}),
    });
    return { ...entry, thread };
  };
}

/** External Threads that match a list query's filters, projected as list rows (unsorted). */
export function externalThreadListEntries(input: ExternalThreadListInput): ThreadListEntry[] {
  return externalListCandidates(input).map(externalListProjector(input));
}

export function listExternalThreadMetadata(
  input: ExternalThreadListInput & {
    /** Already filtered by the owning Host, merged before cursor slicing. */
    sharedThreads?: readonly JsonObject[];
    anchor?: ThreadListExternalAnchor | null;
    limit?: number;
  },
): ExternalThreadListPage {
  if (!input.query.supportsExternal || input.query.sortKey === "section_position") {
    return { data: [], hasMore: false };
  }
  const sortKey = input.query.sortKey;
  const shared = (input.sharedThreads ?? []).map((thread): ExternalListCandidate => ({
    entry: { source: "external", thread, timestamp: threadListTimestamp(thread, sortKey) },
  }));
  const sharedIds = new Set(shared.map(({ entry }) => entry.thread.id));
  const candidates = [
    ...externalListCandidates(input).filter(({ entry }) => !sharedIds.has(entry.thread.id)),
    ...shared,
  ]
    .sort((left, right) =>
      compareThreadListEntries(left.entry, right.entry, input.query.sortDirection),
    )
    .filter(
      ({ entry }) =>
        !input.anchor || compareExternalAnchor(entry, input.anchor, input.query.sortDirection) > 0,
    );
  const limit = input.limit ?? input.query.limit;
  return {
    data: candidates.slice(0, limit).map(externalListProjector(input)),
    hasMore: candidates.length > limit,
  };
}

export function officialThreadListEntry(
  thread: JsonObject,
  sortKey: ThreadListSortKey,
): ThreadListEntry {
  return { source: "official", thread, timestamp: threadListTimestamp(thread, sortKey) };
}
