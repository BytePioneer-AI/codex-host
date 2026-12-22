/**
 * Pure interaction logic for custom Thread section drag-and-drop, mobile/keyboard
 * reordering, and per-session in-flight locking.
 *
 * Kept framework-free so anchor calculations, drop/copy/cancel boundaries, and
 * concurrency guarantees can be verified directly by focused logic tests.
 */
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { WorkspaceThreadSection } from "@deepseek-ai/dsh-api-workspace-controller/types";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { orderByRecency, type ArchivedFilter, type SessionOrderBy } from "../tree.ts";

/** Reserved built-in Pinned section ID in the native app-server protocol. */
export const PINNED_THREAD_SECTION_ID = "01984de2-8f74-7c91-a3b2-5c5e937cf318";

/** True when a section is a user-manageable custom section rather than the built-in Pinned section. */
export function isManageableCustomSection(
  section: Pick<WorkspaceThreadSection, "id"> | null | undefined,
): boolean {
  return section != null && section.id.length > 0 && section.id !== PINNED_THREAD_SECTION_ID;
}

/** Authoritative move request dispatched to the Host/Web section move RPC. */
export interface SectionMovePayload {
  readonly sessionId: SessionId;
  readonly sectionId: string | null;
  /**
   * Optional positioning anchor within `sectionId`.
   * - Omitted (`undefined`): move out to unsectioned (`sectionId: null`) or legacy call.
   * - `null`: explicit append to the end of `sectionId`.
   * - `SessionId`: insert before that target member in `sectionId`.
   */
  readonly beforeSessionId?: SessionId | null;
  /** For drag-out only: move only if the session still belongs to this custom section. */
  readonly expectedSourceSectionId?: string;
}

/** Drag source identity when a section-eligible session starts dragging. */
export interface SectionDragSource {
  readonly sessionId: SessionId;
  /** Current custom section id, or `null` when dragged from an unsectioned list. */
  readonly sourceSectionId: string | null;
}

/** Valid drop target inside the sidebar for a section drag. */
export type SectionDropTarget =
  | { readonly kind: "section-end"; readonly sectionId: string }
  | {
      readonly kind: "section-row";
      readonly sectionId: string;
      readonly targetSessionId: SessionId;
      readonly half: "before" | "after";
    }
  | { readonly kind: "unsectioned" };

/** Local transient drag-hover state (never triggers RPC during dragover). */
export interface SectionDragState {
  readonly source: SectionDragSource;
  readonly over: SectionDropTarget | null;
}

export interface SectionSessionEligibilityInput {
  readonly sessionId: SessionId;
  readonly nativeThreadIds: ReadonlySet<SessionId>;
  readonly pinnedSessionIds: readonly SessionId[];
  readonly archivedSessionIds: readonly SessionId[];
  readonly blank?: boolean;
  readonly archived?: boolean;
  readonly pinned?: boolean;
  readonly remote?: boolean;
  readonly depth?: number;
  readonly movingSessionIds?: ReadonlySet<SessionId>;
}

export interface VisibleSectionMemberContext {
  readonly byId: SessionListState["byId"];
  readonly pinnedSessionIds: readonly SessionId[];
  readonly archivedSessionIds: readonly SessionId[];
  readonly archivedFilter: ArchivedFilter;
  /**
   * Optional set of session IDs currently visible after Host/Workspace filtering
   * (or the active `list.ids` set). When provided, members outside this set are
   * excluded so menu step anchors match the rendered sidebar rows.
   */
  readonly visibleSessionIds?: ReadonlySet<SessionId> | null;
}

export type SectionMoveOutcome =
  | { readonly status: "committed" }
  | { readonly status: "skipped-in-flight" }
  | { readonly status: "unknown" }
  | { readonly status: "failed"; readonly error: unknown };

export interface SectionMoveCoordinator {
  /** Observable snapshot of sessions that currently have a move RPC in flight. */
  readonly movingSessionIds: HostObservable<ReadonlySet<SessionId>>;
  /** True while `sessionId` already has a move request in flight. */
  isMoving(sessionId: SessionId): boolean;
  /**
   * Commit one section move under a per-session in-flight lock.
   * Never mutates local snapshots optimistically; authoritative stream updates own order.
   */
  move(
    payload: SectionMovePayload,
    options?: { readonly notifyOnError?: boolean },
  ): Promise<SectionMoveOutcome>;
}

/** Media query identifying desktop fine-pointer environments that allow section drag-and-drop. */
export const FINE_POINTER_MEDIA_QUERY = "(hover: hover) and (pointer: fine)";

/** True when the current environment supports desktop fine-pointer drag-and-drop. */
export function isFinePointerDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia(FINE_POINTER_MEDIA_QUERY).matches;
}

/**
 * Check whether a session is eligible to participate in custom section moves.
 * Only local, harness-backed, non-draft, non-archived, non-pinned, top-level sessions are allowed.
 */
export function isSectionMovableSession(input: SectionSessionEligibilityInput): boolean {
  if (!input.nativeThreadIds.has(input.sessionId)) return false;
  if (input.blank === true) return false;
  if (input.archived === true || input.archivedSessionIds.includes(input.sessionId)) return false;
  if (input.pinned === true || input.pinnedSessionIds.includes(input.sessionId)) return false;
  if (input.remote === true) return false;
  if ((input.depth ?? 0) > 0) return false;
  if (input.movingSessionIds?.has(input.sessionId) === true) return false;
  return true;
}

/** True when a top-level active row should render an in-flight section-move pending state. */
export function isSectionRowMoving(input: {
  readonly depth?: number;
  readonly blank?: boolean;
  readonly archived?: boolean;
  readonly moving: boolean;
}): boolean {
  return (
    input.moving && (input.depth ?? 0) === 0 && input.blank !== true && input.archived !== true
  );
}

/** Find the manageable custom section currently owning `sessionId`, if any. */
export function findSessionCustomSection(
  sessionId: SessionId,
  sections: readonly WorkspaceThreadSection[] | undefined,
): WorkspaceThreadSection | undefined {
  if (sections === undefined) return undefined;
  return sections.find(
    (section) => isManageableCustomSection(section) && section.threadIds.includes(sessionId),
  );
}

/**
 * Derive the ordered visible, active, non-pinned, non-archived member IDs of a custom section.
 * Matches sidebar presentation while excluding archived/pinned/unloaded rows from anchor math.
 */
export function visibleCustomSectionThreadIds(
  section: WorkspaceThreadSection,
  context: VisibleSectionMemberContext,
): SessionId[] {
  if (!isManageableCustomSection(section) || context.archivedFilter === "only") return [];
  const pinned = new Set(context.pinnedSessionIds);
  const archived = new Set(context.archivedSessionIds);
  const seen = new Set<SessionId>();
  const result: SessionId[] = [];
  for (const threadId of section.threadIds) {
    if (seen.has(threadId)) continue;
    if (context.visibleSessionIds != null && !context.visibleSessionIds.has(threadId)) continue;
    const summary = context.byId[threadId];
    if (summary === undefined || summary.blank || summary.origin === "subagent") continue;
    if (archived.has(threadId) || pinned.has(threadId)) continue;
    seen.add(threadId);
    result.push(threadId);
  }
  return result;
}

/** Keep explicit choices across live updates; never silently replace a missing target. */
export function resolveMoveSectionDialogState(
  current: string,
  sections: readonly WorkspaceThreadSection[],
  choice: string | undefined,
  blocked: boolean,
) {
  const effectiveTarget = choice ?? current;
  const targetDeleted =
    effectiveTarget !== "" && !sections.some(({ id }) => id === effectiveTarget);
  const canSubmit = !blocked && choice !== undefined && !targetDeleted && choice !== current;
  return { effectiveTarget, targetDeleted, canSubmit };
}

/** Return the row immediately above the pointer's gap, optionally restricted to one pinned block. */
export function localReorderGapTarget(
  event: { target: EventTarget | null; currentTarget: HTMLElement; clientY: number },
  pinned: boolean | null,
): { id: SessionId; half: "after" } | null {
  if (event.target !== event.currentTarget) return null;
  const expected = pinned === null ? null : String(pinned);
  let previousId: string | null = null;
  let previousBottom = 0;
  for (const branch of event.currentTarget.children) {
    const id = branch.getAttribute("data-thread-branch");
    if (
      id === null ||
      (expected !== null &&
        branch.querySelector("[data-thread-pinned]")?.getAttribute("data-thread-pinned") !==
          expected)
    ) {
      previousId = null;
      continue;
    }
    const { top, bottom } = branch.getBoundingClientRect();
    if (previousId !== null && previousBottom <= event.clientY && event.clientY <= top) {
      return { id: previousId as SessionId, half: "after" };
    }
    previousId = id;
    previousBottom = bottom;
  }
  return null;
}

/** Return the Recents entry immediately above the pointer's gap inside the same priority bucket. */
export function recentReorderGapTarget(
  event: { target: EventTarget | null; currentTarget: HTMLElement; clientY: number },
  priority: 0 | 1 | 2,
): { key: string; half: "after" } | null {
  if (event.target !== event.currentTarget) return null;
  const expected = String(priority);
  let previousKey: string | null = null;
  let previousBottom = 0;
  for (const child of event.currentTarget.children) {
    const key = child.getAttribute("data-recent-entry-key");
    const childPriority = child.getAttribute("data-recent-priority");
    if (key === null || childPriority !== expected) {
      previousKey = null;
      continue;
    }
    const { top, bottom } = child.getBoundingClientRect();
    if (previousKey !== null && previousBottom <= event.clientY && event.clientY <= top) {
      return { key: previousKey, half: "after" };
    }
    previousKey = key;
    previousBottom = bottom;
  }
  return null;
}

/**
 * Decide whether a drop event is allowed to commit a section move.
 * Rejects duplicate commits, cancelled drags (Escape / invalid area), and Composer copy drops.
 */
export function canCommitSectionDrop(input: {
  readonly committed: boolean;
  readonly cancelled: boolean;
  readonly dropEffect?: string | null;
}): boolean {
  if (input.committed || input.cancelled) return false;
  if (input.dropEffect === "copy") return false;
  return true;
}

/**
 * Project a custom section's member IDs for sidebar display without mutating `threadIds`.
 * `manual` preserves the native order verbatim; `updated` sorts by subtree recency
 * descending via `orderByRecency`.
 */
export function orderSectionThreadIds(
  threadIds: readonly SessionId[],
  orderBy: SessionOrderBy,
  summaries: SessionListState["byId"],
): readonly SessionId[] {
  return orderBy === "updated" ? orderByRecency(threadIds, summaries) : threadIds;
}

/**
 * Normalize a section drag target for the active sort mode.
 * Under `updated` ordering, same-section targets are blocked (`null`) and
 * cross-section row targets collapse to the destination section container
 * (`section-end`) so hover feedback and drops match the recency-sorted result.
 */
export function normalizeSectionDropTarget(
  source: SectionDragSource,
  target: SectionDropTarget,
  orderBy: SessionOrderBy = "manual",
): SectionDropTarget | null {
  if (orderBy !== "updated" || target.kind === "unsectioned") return target;
  if (source.sourceSectionId === target.sectionId) return null;
  return { kind: "section-end", sectionId: target.sectionId };
}

/**
 * Resolve a validated sidebar drop into a single authoritative section-move payload,
 * or `null` when the drop is invalid or results in no position change.
 */
export function resolveSectionDropMove(
  source: SectionDragSource,
  target: SectionDropTarget,
  sections: readonly WorkspaceThreadSection[],
  visibleSectionRows?: ReadonlyMap<string, readonly SessionId[]>,
  orderBy: SessionOrderBy = "manual",
): SectionMovePayload | null {
  const resolvedTarget = normalizeSectionDropTarget(source, target, orderBy);
  if (resolvedTarget === null) return null;

  if (resolvedTarget.kind === "unsectioned") {
    const section = sections.find((candidate) => candidate.id === source.sourceSectionId);
    if (
      section === undefined ||
      !isManageableCustomSection(section) ||
      !section.threadIds.includes(source.sessionId)
    ) {
      return null;
    }
    return { sessionId: source.sessionId, sectionId: null, expectedSourceSectionId: section.id };
  }

  const section = sections.find((candidate) => candidate.id === resolvedTarget.sectionId);
  if (section === undefined || !isManageableCustomSection(section)) return null;

  if (resolvedTarget.kind === "section-end") {
    if (
      source.sourceSectionId === section.id &&
      section.threadIds.length > 0 &&
      section.threadIds[section.threadIds.length - 1] === source.sessionId
    ) {
      return null;
    }
    return {
      sessionId: source.sessionId,
      sectionId: section.id,
      beforeSessionId: null,
    };
  }

  if (resolvedTarget.targetSessionId === source.sessionId) return null;
  if (!section.threadIds.includes(resolvedTarget.targetSessionId)) return null;

  const visibleIds = visibleSectionRows?.get(section.id) ?? section.threadIds;
  const targetIndex = visibleIds.indexOf(resolvedTarget.targetSessionId);
  if (targetIndex === -1) return null;

  if (resolvedTarget.half === "before") {
    if (source.sourceSectionId === section.id) {
      const sourceIndex = visibleIds.indexOf(source.sessionId);
      if (sourceIndex !== -1 && targetIndex === sourceIndex + 1) return null;
    }
    return {
      sessionId: source.sessionId,
      sectionId: section.id,
      beforeSessionId: resolvedTarget.targetSessionId,
    };
  }

  const nextId = visibleIds[targetIndex + 1];
  if (nextId === source.sessionId) return null;
  if (nextId === undefined) {
    if (
      source.sourceSectionId === section.id &&
      section.threadIds.length > 0 &&
      section.threadIds[section.threadIds.length - 1] === source.sessionId
    ) {
      return null;
    }
    return {
      sessionId: source.sessionId,
      sectionId: section.id,
      beforeSessionId: null,
    };
  }
  if (!section.threadIds.includes(nextId)) {
    return {
      sessionId: source.sessionId,
      sectionId: section.id,
      beforeSessionId: null,
    };
  }
  return {
    sessionId: source.sessionId,
    sectionId: section.id,
    beforeSessionId: nextId,
  };
}

/**
 * Compute the anchor payload for mobile/keyboard step reordering ("up" or "down")
 * within a custom section. Returns `null` when already at the boundary (first/last)
 * or when the session cannot be moved.
 */
export function resolveSectionStepMove(
  sessionId: SessionId,
  direction: "up" | "down",
  section: WorkspaceThreadSection,
  visibleIds: readonly SessionId[],
  orderBy: SessionOrderBy = "manual",
): SectionMovePayload | null {
  if (orderBy === "updated") return null;
  if (!isManageableCustomSection(section)) return null;
  const index = visibleIds.indexOf(sessionId);
  if (index === -1) return null;

  if (direction === "up") {
    if (index <= 0) return null;
    const beforeSessionId = visibleIds[index - 1];
    if (
      beforeSessionId === undefined ||
      beforeSessionId === sessionId ||
      !section.threadIds.includes(beforeSessionId)
    ) {
      return null;
    }
    return { sessionId, sectionId: section.id, beforeSessionId };
  }

  if (index >= visibleIds.length - 1) return null;
  const afterNext = visibleIds[index + 2];
  if (afterNext === sessionId) return null;
  if (afterNext === undefined || !section.threadIds.includes(afterNext)) {
    return { sessionId, sectionId: section.id, beforeSessionId: null };
  }
  return { sessionId, sectionId: section.id, beforeSessionId: afterNext };
}

/**
 * Create a per-session in-flight lock coordinator for section moves.
 * Concurrent moves for different sessions proceed independently; duplicate moves for
 * the same session are ignored until the in-flight request settles.
 */
export function createSectionMoveCoordinator(options: {
  readonly execute: (
    sessionId: SessionId,
    sectionId: string | null,
    beforeSessionId?: SessionId | null,
    expectedSourceSectionId?: string,
  ) => Promise<void | { status: "unknown" }>;
  readonly onError?: (error: unknown) => void;
  readonly onUnknown?: () => void;
  /** Another write to the Thread's placement, such as a project move, is in flight. */
  readonly isBusy?: (sessionId: SessionId) => boolean;
}): SectionMoveCoordinator {
  const inFlight = new Set<SessionId>();
  const movingSessionIds = createSnapshotStore<ReadonlySet<SessionId>>(new Set());

  return {
    movingSessionIds,
    isMoving: (sessionId) => inFlight.has(sessionId),
    async move(payload, moveOptions = {}) {
      if (inFlight.has(payload.sessionId) || options.isBusy?.(payload.sessionId)) {
        return { status: "skipped-in-flight" };
      }
      inFlight.add(payload.sessionId);
      movingSessionIds.set(new Set(inFlight));
      try {
        const outcome = await options.execute(
          payload.sessionId,
          payload.sectionId,
          payload.beforeSessionId,
          payload.expectedSourceSectionId,
        );
        if (outcome?.status === "unknown" && moveOptions.notifyOnError !== false)
          options.onUnknown?.();
        return outcome ?? { status: "committed" };
      } catch (error) {
        if (moveOptions.notifyOnError !== false) options.onError?.(error);
        return { status: "failed", error };
      } finally {
        inFlight.delete(payload.sessionId);
        movingSessionIds.set(new Set(inFlight));
      }
    },
  };
}

/** Whether a drag hits a custom section or Group Chats inside the unsectioned drop zone. */
export function isInsideSectionDropExclusion(target: EventTarget): boolean {
  return (
    target instanceof Element &&
    target.closest("[data-sidebar-custom-section], [data-sidebar-group-chats]") !== null
  );
}
