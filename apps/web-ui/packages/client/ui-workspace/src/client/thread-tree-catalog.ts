/** Catalog-wide display lineage for actions, independent of the current sidebar filter. */
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { RowToast } from "./contract/slots.ts";
import { threadTreeParentOf } from "./tree.ts";

export function sessionDescendantIds(
  list: SessionListState,
  id: string,
  includeForks = false,
): ReadonlySet<string> {
  const children = new Map<string, string[]>();
  for (const summary of Object.values(list.byId)) {
    if (includeForks && !isLocalThreadTreeMember(summary)) continue;
    const parent =
      threadTreeParentOf(summary, list) ??
      (includeForks ? summary.projectionValues?.archiveForkParent : null);
    if (!parent) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(summary.id);
    children.set(parent, siblings);
  }
  const seen = new Set([id]);
  const stack = [...(children.get(id) ?? [])];
  for (let child = stack.pop(); child !== undefined; child = stack.pop()) {
    if (seen.has(child)) continue;
    seen.add(child);
    stack.push(...(children.get(child) ?? []));
  }
  seen.delete(id);
  return seen;
}

export function isLocalThreadTreeMember(summary: SessionSummary | undefined): boolean {
  return (
    summary !== undefined &&
    !summary.blank &&
    summary.origin !== "subagent" &&
    summary.projectionValues?.threadTreeParent !== undefined
  );
}

/** Fix the candidate set at the moment the Archive action is invoked. */
export function archiveCandidates(
  list: SessionListState,
  parent: SessionId,
  archived: ReadonlySet<SessionId>,
): { id: SessionId; title: string }[] {
  const result: { id: SessionId; title: string }[] = [];
  for (const descendant of sessionDescendantIds(list, parent, true)) {
    const id = SessionId(descendant);
    const summary = list.byId[id];
    if (archived.has(id) || !summary) continue;
    result.push({ id, title: summary.displayTitle });
  }
  return result;
}

/**
 * Unarchived descendant count promised by the archive confirmation. Prefer the
 * authoritative archive projection, which shares the cascade's reachability
 * (delegation tree plus discovered unpinned Fork rows, across archived bridges).
 * Old Hosts and remote Peers fall back to the sidebar visible count, combined
 * with loaded candidates.
 */
export function archiveDescendantTotal(
  summary: SessionSummary | undefined,
  loadedCount: number,
): number {
  const rawArchive = summary?.projectionValues?.threadTreeArchiveDescendantCount;
  if (typeof rawArchive === "number" && Number.isFinite(rawArchive) && rawArchive >= 0)
    return Math.floor(rawArchive);
  const raw = summary?.projectionValues?.threadTreeDescendantCount;
  const serverCount =
    typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  return Math.max(loadedCount, serverCount);
}

/** Archive scope used for the parent-only or full-tree choice. */
export function archiveScopeFor(includeChildren: boolean): "single" | "tree" {
  return includeChildren ? "tree" : "single";
}

function archivePartial(reason: unknown): { readonly details: unknown } | undefined {
  if (!(reason instanceof Error) || reason.name !== "WorkspaceArchiveError") return undefined;
  const rpcError = (reason as { rpcError?: { code?: unknown; details?: unknown } }).rpcError;
  if (rpcError?.code !== "session/archive-partial") return undefined;
  return { details: rpcError.details };
}

/** Failed descendant count reported by a `session/archive-partial` error, if any. */
export function archivePartialFailureCount(reason: unknown): number | undefined {
  const partial = archivePartial(reason);
  if (partial === undefined) return undefined;
  const details = partial.details as { failedSessionIds?: unknown } | undefined;
  return Array.isArray(details?.failedSessionIds) ? details.failedSessionIds.length : 0;
}

/** Where the parent of an archive write ended once the write settled. */
export type ArchiveParentOutcome = "archived" | "restored" | "deleted";

/**
 * The parent's end state after an archive write. A `session/archive-partial` response
 * carries the Host-confirmed parent outcome, which outranks the Workspace snapshot
 * because the archive push may not have arrived yet. A parent the snapshot shows
 * unarchived was restored or deleted meanwhile: a deleted Session leaves the Session
 * list, while a Subagent row stays listed after removal and cannot report a restore.
 */
export function archiveParentOutcome(
  reason: unknown,
  sessionId: SessionId,
  list: SessionListState,
  snapshotArchived: boolean,
): ArchiveParentOutcome {
  const details = archivePartial(reason)?.details as { parentArchived?: unknown } | undefined;
  if (details?.parentArchived === true) return "archived";
  if (details?.parentArchived === false) return "deleted";
  if (snapshotArchived) return "archived";
  const summary = list.byId[sessionId];
  return summary !== undefined && summary.origin !== "subagent" ? "restored" : "deleted";
}

/**
 * Notice after an archive write once the parent's end state is known. A restored or
 * deleted parent keeps the descendant failure count but offers no archive undo.
 */
export function archiveCompletionNotice(
  sessionId: SessionId,
  outcome: ArchiveParentOutcome,
  options: { readonly stopActivity: boolean; readonly failedChildren: number },
): RowToast {
  if (outcome !== "archived")
    return {
      kind: outcome,
      ...(options.failedChildren > 0 ? { failedChildren: options.failedChildren } : {}),
    };
  return {
    kind: options.stopActivity ? "stoppedAndArchived" : "archived",
    sessionId,
    failedChildren: options.failedChildren,
  };
}

/**
 * Collect display-tree descendants for a parent deletion in post-order (deepest leaves first)
 * so deleting children before their parent leaves no dangling attachments.
 */
export function deleteCandidates(
  list: SessionListState,
  parent: SessionId,
): { id: SessionId; title: string; running: boolean }[] {
  const childrenByParent = new Map<string, SessionId[]>();
  for (const summary of Object.values(list.byId)) {
    const owner = threadTreeParentOf(summary, list);
    if (!owner) continue;
    const siblings = childrenByParent.get(owner) ?? [];
    siblings.push(summary.id);
    childrenByParent.set(owner, siblings);
  }
  const visited = new Set<string>([parent]);
  const ordered: { id: SessionId; title: string; running: boolean }[] = [];
  const visit = (nodeId: string): void => {
    for (const childId of childrenByParent.get(nodeId) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      visit(childId);
      const summary = list.byId[childId];
      if (!summary) continue;
      ordered.push({ id: childId, title: summary.displayTitle, running: summary.running });
    }
  };
  visit(parent);
  return ordered;
}

/** Native Subagents retain their own confirmation lines, even below display descendants. */
export function runningSubagentsInThreadSubtree(
  list: SessionListState,
  sessionId: string,
  descendants: Iterable<string> = sessionDescendantIds(list, sessionId),
): { id: string; label?: string }[] {
  const stack = [sessionId, ...descendants];
  const seen = new Set<string>();
  const running = new Map<string, { id: string; label?: string }>();
  for (let parent = stack.pop(); parent !== undefined; parent = stack.pop()) {
    if (seen.has(parent)) continue;
    seen.add(parent);
    const catalog = list.projectionsBySession[SessionId(parent)]?.values.subagentCatalog ?? [];
    for (const child of catalog) {
      if (list.byId[child.id]?.running)
        running.set(child.id, {
          id: child.id,
          ...(child.label === undefined ? {} : { label: child.label }),
        });
      stack.push(child.id);
    }
  }
  return [...running.values()];
}

export function runningThreadSubtree(
  list: SessionListState,
  sessionId: string,
): { id: string; title: string }[] {
  const ids = new Set([sessionId, ...sessionDescendantIds(list, sessionId)]);
  return Object.values(list.byId)
    .filter((row) => ids.has(row.id) && row.running)
    .map((row) => ({ id: row.id, title: row.title?.trim() || row.displayTitle }));
}
