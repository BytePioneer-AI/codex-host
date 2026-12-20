/**
 * Pure “Next request” selection for Activity View: oldest reachable pending
 * interaction under a visible parent SessionNode, without answering or submitting.
 */
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SessionNode, SessionPendingInteractionStatus, SessionStatuses } from "./tree.ts";

/** Pending kinds Activity can surface for Next request. */
export type ActivityNextRequestKind = SessionPendingInteractionStatus;

/** One reachable pending interaction under an Activity parent (or the parent itself). */
export interface ActivityNextRequest {
  readonly sessionId: SessionId;
  readonly kind: ActivityNextRequestKind;
  /** Stable request identity from SessionStatus; replacements use a new key. */
  readonly interactionKey: string;
  /** Display title / group-member name for the owning session. */
  readonly ownerLabel: string;
  /** Parent of the pending session when the pending seat is a descendant. */
  readonly parentId: SessionId | undefined;
  readonly hostId: string | undefined;
  readonly hostDisplayName: string | undefined;
  /** Sort instant: pending timestamp when present, otherwise session `updatedAt`. */
  readonly sortAt: number;
}

function asPendingKind(kind: string | undefined): ActivityNextRequestKind | undefined {
  if (kind === "approval" || kind === "plan-review" || kind === "question") return kind;
  return undefined;
}

/** Whether a session row can be opened for a pending interaction. */
export function isPendingSessionReachable(node: SessionNode): boolean {
  if (node.archived || node.blank) return false;
  if (node.groupMemberFallback?.openable === false) return false;
  const remote = node.remote;
  if (remote !== undefined && remote.state !== "connected") return false;
  return true;
}

function ownerLabelOf(node: SessionNode): string {
  const fallback = node.groupMemberFallback?.displayName?.trim();
  if (fallback) return fallback;
  const title = node.title.trim();
  return title.length > 0 ? title : node.id;
}

function visitPendingCandidates(
  node: SessionNode,
  parentId: SessionId | undefined,
  statuses: SessionStatuses,
  into: ActivityNextRequest[],
): void {
  if (!node.archived && !node.blank) {
    const status = statuses.get(node.id);
    const pending = status?.pendingInteraction;
    const kind = asPendingKind(pending?.kind);
    if (
      pending?.sessionId === node.id &&
      !("review" in pending && pending.review !== undefined) &&
      kind !== undefined &&
      isPendingSessionReachable(node)
    ) {
      into.push({
        sessionId: node.id,
        kind,
        interactionKey: pending.key,
        ownerLabel: ownerLabelOf(node),
        parentId,
        hostId: node.remote?.hostId,
        hostDisplayName: node.remote?.displayName,
        sortAt: status?.pendingSince ?? node.updatedAt,
      });
    }
  }
  for (const child of node.tree?.children ?? []) {
    visitPendingCandidates(child, node.id, statuses, into);
  }
}

/**
 * Collect reachable pending interactions under `parent` (including the parent itself)
 * using the Activity projection’s visible child tree.
 */
export function collectReachablePendingUnderParent(
  parent: SessionNode,
  statuses: SessionStatuses,
): ActivityNextRequest[] {
  const collected: ActivityNextRequest[] = [];
  visitPendingCandidates(parent, undefined, statuses, collected);
  return collected;
}

/** Deterministic oldest-first ordering: sortAt asc, then sessionId asc. */
export function compareActivityNextRequests(
  left: ActivityNextRequest,
  right: ActivityNextRequest,
): number {
  return left.sortAt - right.sortAt || left.sessionId.localeCompare(right.sessionId);
}

/**
 * Oldest reachable pending request under a visible Activity parent.
 * Returns `undefined` when none are reachable (offline, hidden, inactive, or none pending).
 */
export function selectOldestPendingUnderParent(
  parent: SessionNode,
  statuses: SessionStatuses,
): ActivityNextRequest | undefined {
  const candidates = collectReachablePendingUnderParent(parent, statuses);
  if (candidates.length === 0) return undefined;
  let oldest = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (compareActivityNextRequests(candidate, oldest) < 0) oldest = candidate;
  }
  return oldest;
}

/**
 * Whether activating `candidate` should navigate. Blocks repeating the same
 * interaction key after it was already opened until that request is gone / replaced.
 */
export function shouldActivateNextRequest(
  lastActivated:
    | {
        readonly parentId: SessionId;
        readonly sessionId: SessionId;
        readonly interactionKey: string;
      }
    | undefined,
  parentId: SessionId,
  candidate: ActivityNextRequest | undefined,
): boolean {
  if (candidate === undefined) return false;
  if (
    lastActivated !== undefined &&
    lastActivated.parentId === parentId &&
    lastActivated.sessionId === candidate.sessionId &&
    lastActivated.interactionKey === candidate.interactionKey
  ) {
    return false;
  }
  return true;
}

/** Map pending kind to locale key suffix used by Activity Next request copy. */
export function activityNextRequestKindLocaleKey(
  kind: ActivityNextRequestKind,
): "permission" | "question" | "planReview" {
  switch (kind) {
    case "approval":
      return "permission";
    case "question":
      return "question";
    case "plan-review":
      return "planReview";
  }
}
