/** Client-side Workspace state model shared by Remote transport and UI projection. */

import { notifySubscribers } from "@deepseek-ai/dsh-client-store";
import type {} from "@deepseek-ai/dsh-api-workspace-controller/remote";
import { isRemoteFailure } from "@deepseek-ai/dsh-api-gateway/client";
import type {
  RemoteFailure,
  RemoteResult,
  TypertClientRemote,
} from "@deepseek-ai/dsh-typert-protocol";
import type {
  WorkspaceArchiveSessionRequest,
  WorkspaceArchiveValue,
  WorkspaceBaseline,
  WorkspaceCreateRequest,
  WorkspaceCreateThreadSectionRequest,
  WorkspaceCreateThreadSectionValue,
  WorkspaceCreateValue,
  WorkspaceDeleteSessionRequest,
  WorkspaceDeleteSessionValue,
  WorkspaceDeleteThreadSectionRequest,
  WorkspaceDeleteThreadSectionValue,
  WorkspaceDeleteValue,
  WorkspaceInsertSessionBeforeRequest,
  WorkspaceOrderValue,
  WorkspacePinSessionRequest,
  WorkspaceReorderPinnedSessionRequest,
  WorkspacePinValue,
  WorkspacePinnedWorkspacesValue,
  WorkspaceSetPinnedRequest,
  WorkspaceUnarchiveSessionRequest,
  WorkspaceUnpinSessionRequest,
  WorkspaceUpdateThreadSectionRequest,
  WorkspaceUpdateThreadSectionValue,
  WorkspaceValue,
  WorkspaceId,
  WorkspaceView,
  WorkspaceThreadSection,
  WorkspaceMoveSessionToSectionRequest,
  WorkspaceMoveSessionToSectionValue,
  WorkspaceMoveWorkspaceToSectionRequest,
  WorkspaceSetDraftSectionRequest,
  WorkspaceSetDraftSectionValue,
  WorkspaceMoveToSectionValue,
} from "../types.ts";

/** Complete generated `ctx.remote.workspace` namespace. */
export type WorkspaceRemote = TypertClientRemote["workspace"];

/** Monotone Workspace-list arrival lifecycle. */
export type WorkspaceListPhase = "pending" | "ready";

/** Immutable Client Workspace state. */
export interface WorkspaceSnapshot {
  readonly canStartProjectless?: boolean;
  readonly items: readonly WorkspaceView[];
  /** Host archive set with pending local archives projected immediately. */
  readonly archivedSessionIds: WorkspaceArchiveValue["archivedSessionIds"];
  /** Complete Host-ordered pin set. */
  readonly pinnedSessionIds: WorkspacePinValue["pinnedSessionIds"];
  /** Complete registry-global pinned Workspaces, recent Web pins first then Desktop order. */
  readonly pinnedWorkspaceIds?: WorkspacePinnedWorkspacesValue["pinnedWorkspaceIds"];
  readonly threadSections?: readonly WorkspaceThreadSection[];
  readonly threadSectionsV1?: true;
  readonly threadSectionsComplete?: true;
  readonly state: "idle" | "loading" | "error";
  readonly phase: WorkspaceListPhase;
  readonly error: RemoteFailure | null;
}

/** State operations emitted by a decoded Workspace follow generation. */
export interface WorkspaceFollowSink {
  /** Replace all state from the generation baseline. */
  replaceBaseline(value: WorkspaceBaseline): void;
  /** Merge one Workspace row. */
  upsertView(workspace: WorkspaceView): void;
  /** Remove one Workspace row. */
  removeView(workspaceId: WorkspaceId): void;
  /** Replace the Host-confirmed Workspace order. */
  replaceOrder(workspaceIds: readonly WorkspaceId[]): void;
  /** Replace the complete archived Session set. */
  replaceArchived(sessionIds: WorkspaceArchiveValue["archivedSessionIds"]): void;
  /** Replace the complete pinned Session set. */
  replacePinned(pinnedSessionIds: WorkspacePinValue["pinnedSessionIds"]): void;
  /** Replace the complete pinned Workspace set. */
  replacePinnedWorkspaces(
    pinnedWorkspaceIds: WorkspacePinnedWorkspacesValue["pinnedWorkspaceIds"],
  ): void;
  replaceThreadSections(
    sections: readonly WorkspaceThreadSection[],
    capability?: true,
    complete?: true,
  ): void;
}

/**
 * Owns the Client Workspace projection, mutation echoes, and stream/unary race resolution.
 */
export class ClientWorkspaceModel implements WorkspaceFollowSink {
  private canStartProjectless = false;
  private items: readonly WorkspaceView[] = [];
  private archivedSessionIds: WorkspaceArchiveValue["archivedSessionIds"] = [];
  private pinnedSessionIds: WorkspacePinValue["pinnedSessionIds"] = [];
  private pinnedWorkspaceIds: WorkspacePinnedWorkspacesValue["pinnedWorkspaceIds"] = [];
  private threadSections: readonly WorkspaceThreadSection[] = [];
  private threadSectionsV1: true | undefined;
  private threadSectionsComplete: true | undefined;
  private state: WorkspaceSnapshot["state"] = "loading";
  private phase: WorkspaceListPhase = "pending";
  private error: RemoteFailure | null = null;
  /** Latest local reorder request; only its unary echo may install order. */
  private orderRequestGeneration = 0;
  /** Increments on stream orders so a later remote commit outranks an older unary echo. */
  private orderFrameGeneration = 0;
  /** Last complete order accepted from a baseline, increment, or current unary echo. */
  private committedOrder: WorkspaceId[] = [];
  /** Guards complete unarchive echoes against later writes and pushed sets. */
  private archiveRequestSeq = 0;
  /** In-flight archives overlay Host state until their writes settle. */
  private readonly pendingArchives = new Map<
    WorkspaceArchiveSessionRequest["sessionId"],
    {
      observed: boolean;
      scope: "single" | "tree";
      stopActivity: boolean;
      /** A restore or root deletion cancelled this request's root overlay; confirmed descendants still merge. */
      detached?: boolean;
      promise: Promise<RemoteResult<WorkspaceArchiveValue>>;
    }
  >();
  /** Archive sequence when each Session was restored, so stale tree merges skip it. */
  private readonly restoredArchiveSeq = new Map<
    WorkspaceArchiveSessionRequest["sessionId"],
    number
  >();
  /**
   * Deletion sequence when each Session was deleted, so stale tree merges skip it.
   * Separate from `archiveRequestSeq`: incrementing that would supersede an
   * in-flight unarchive reply.
   */
  private deletedRequestSeq = 0;
  private readonly deletedArchiveSeq = new Map<
    WorkspaceArchiveSessionRequest["sessionId"],
    number
  >();
  /** Latest complete archive set installed by a baseline, push, or unarchive reply. */
  private completeArchivedSessionIds = new Set<WorkspaceArchiveSessionRequest["sessionId"]>();
  /** Archive sequence of the latest reconnect baseline. */
  private baselineArchiveSeq = 0;
  /** Latest pin-set request; a later request or a pushed set supersedes it. */
  private pinRequestSeq = 0;
  /** Latest pinned-workspace request; a later request or a pushed set supersedes it. */
  private pinnedWorkspaceRequestSeq = 0;
  /** Locally deleted Workspace ids so delayed snapshots or echoes cannot resurrect them. */
  private readonly removedIds = new Set<WorkspaceId>();
  private readonly listeners = new Set<() => void>();
  private snapshotCache: WorkspaceSnapshot;
  private snapshotDirty = false;
  private notificationPending = false;
  private notificationScheduled = false;
  private notificationGeneration = 0;

  /** @param remote - generated Workspace Remote namespace. */
  constructor(private readonly remote: WorkspaceRemote) {
    this.snapshotCache = this.buildSnapshot();
  }

  /**
   * Create or resolve a Workspace and merge the unary result immediately.
   * @param input - existing absolute path to adopt.
   * @returns generated Remote result.
   */
  async create(input: WorkspaceCreateRequest): Promise<RemoteResult<WorkspaceCreateValue>> {
    const result = await this.remote.create(input);
    if (result.ok) this.upsert(result.value.workspace);
    return result;
  }

  /**
   * Initialize the default Workspace and merge its authoritative row.
   * @param signal - caller lifetime.
   * @returns generated Remote result.
   */
  async initializeDefault(signal?: AbortSignal): Promise<RemoteResult<WorkspaceValue | undefined>> {
    const result = await this.remote.initializeDefault(signal);
    if (result.ok && result.value !== undefined) this.upsert(result.value.workspace);
    return result;
  }

  /**
   * Rename a Workspace and merge the unary result immediately.
   * @param workspaceId - target Workspace.
   * @param title - new display title.
   * @returns generated Remote result.
   */
  async rename(workspaceId: WorkspaceId, title: string): Promise<RemoteResult<WorkspaceValue>> {
    const result = await this.remote.rename({ workspaceId, title });
    if (result.ok) this.upsert(result.value.workspace);
    return result;
  }

  /**
   * Delete a Workspace and remove it from the local projection immediately.
   * @param workspaceId - target Workspace.
   * @returns generated Remote result.
   */
  async delete(workspaceId: WorkspaceId): Promise<RemoteResult<WorkspaceDeleteValue>> {
    const result = await this.remote.delete({ workspaceId });
    if (result.ok) this.remove(workspaceId, { immediate: true, recordRemoved: true });
    return result;
  }

  /**
   * Optimistically move a Workspace and reconcile the returned complete order.
   * @param workspaceId - Workspace to move.
   * @param beforeWorkspaceId - anchor Workspace; omitted appends.
   * @returns generated Remote result.
   */
  async insertBefore(
    workspaceId: WorkspaceId,
    beforeWorkspaceId?: WorkspaceId,
  ): Promise<RemoteResult<WorkspaceOrderValue>> {
    const requestGeneration = ++this.orderRequestGeneration;
    const frameGeneration = this.orderFrameGeneration;
    const localOrder = this.items.map((workspace) => workspace.workspaceId);
    this.installOrder(insertIdBefore(localOrder, workspaceId, beforeWorkspaceId));
    const result = await this.remote.insertBefore({
      workspaceId,
      ...(beforeWorkspaceId === undefined ? {} : { beforeWorkspaceId }),
    });
    if (
      requestGeneration === this.orderRequestGeneration &&
      frameGeneration === this.orderFrameGeneration
    ) {
      this.installOrder(result.ok ? result.value.workspaceIds : this.committedOrder, result.ok);
    }
    return result;
  }

  /**
   * Move a Session within its Workspace and merge the returned row.
   * @param workspaceId - owning Workspace.
   * @param sessionId - accounted Session to move.
   * @param beforeSessionId - accounted anchor; omitted appends.
   * @returns generated Remote result.
   */
  async insertSessionBefore(
    workspaceId: WorkspaceInsertSessionBeforeRequest["workspaceId"],
    sessionId: WorkspaceInsertSessionBeforeRequest["sessionId"],
    beforeSessionId?: WorkspaceInsertSessionBeforeRequest["beforeSessionId"],
  ): Promise<RemoteResult<WorkspaceValue>> {
    const result = await this.remote.insertSessionBefore({
      workspaceId,
      sessionId,
      ...(beforeSessionId === undefined ? {} : { beforeSessionId }),
    });
    if (result.ok) this.upsert(result.value.workspace);
    return result;
  }

  /**
   * Optimistically archive one Session, rolling back to Host state on failure.
   * Repeated clicks with the same options share a write; a different scope or activity
   * option waits for the in-flight write and then runs; pushed confirmation supersedes
   * the local overlay.
   * @param sessionId - Session to archive.
   * @param options - `stopActivity` asks the Host to stop the Session's running
   *   work instead of refusing; `scope` defaults to `"single"` and `"tree"`
   *   archives the Host's complete descendant tree.
   * @returns generated Remote result.
   */
  archiveSession(
    sessionId: WorkspaceArchiveSessionRequest["sessionId"],
    options: Pick<WorkspaceArchiveSessionRequest, "stopActivity" | "scope"> = {},
  ): Promise<RemoteResult<WorkspaceArchiveValue>> {
    const scope = options.scope ?? "single";
    const stopActivity = options.stopActivity === true;
    const pending = this.pendingArchives.get(sessionId);
    if (pending !== undefined) {
      if (pending.scope === scope && pending.stopActivity === stopActivity) return pending.promise;
      // Different options must still reach the Host, so wait for the in-flight write first.
      return pending.promise
        .catch(() => undefined)
        .then(() => this.archiveSession(sessionId, options));
    }
    const requestSeq = ++this.archiveRequestSeq;
    const deleteSeq = this.deletedRequestSeq;
    const request: {
      observed: boolean;
      scope: "single" | "tree";
      stopActivity: boolean;
      detached?: boolean;
      promise: Promise<RemoteResult<WorkspaceArchiveValue>>;
    } = {
      observed: false,
      scope,
      stopActivity,
      promise: Promise.resolve().then(async () => {
        try {
          const result = await this.remote.archiveSession({
            sessionId,
            scope,
            ...(stopActivity ? { stopActivity: true } : {}),
          });
          const active = this.pendingArchives.get(sessionId) === request;
          // Restoring or deleting the root cancels only its optimistic overlay; a detached tree
          // request still reconciles the descendants it confirmed.
          const detachedTree = !active && scope === "tree" && request.detached === true;
          if (result.ok && (active || detachedTree)) {
            // Apply this write only: complete unary sets can predate other writes or frames.
            if (scope === "tree") {
              // A tree archive confirms descendants the sidebar never loaded; merge every
              // confirmed id into the local set and drop their pins. A pushed root does not
              // make the rest of the response stale: skip only sessions restored or
              // deleted while the write was in flight, and keep a root re-archived
              // by a newer push.
              const confirmed = result.value.archivedSessionIds;
              const restored = this.restoredSince(requestSeq);
              const deleted = this.deletedSince(deleteSeq);
              if (detachedTree) restored.add(sessionId);
              // A reconnect baseline installed after this request started supersedes the
              // request's view, including descendants the local set never received.
              const current =
                this.baselineArchiveSeq > requestSeq ? this.completeArchivedSessionIds : undefined;
              let nextArchived = this.archivedSessionIds;
              if (!detachedTree && !confirmed.includes(sessionId) && !request.observed) {
                nextArchived = nextArchived.filter((id) => id !== sessionId);
              }
              const mergeable = confirmed.filter(
                (id) =>
                  !restored.has(id) &&
                  !deleted.has(id) &&
                  (current === undefined || current.has(id)),
              );
              if (mergeable.length > 0) {
                nextArchived = [...new Set([...nextArchived, ...mergeable])];
              }
              if (!sameSessionIds(nextArchived, this.archivedSessionIds)) {
                this.installArchived(nextArchived);
              }
              const mergeableSet = new Set(mergeable);
              const nextPinned = this.pinnedSessionIds.filter((id) => !mergeableSet.has(id));
              if (!sameSessionIds(nextPinned, this.pinnedSessionIds)) {
                this.installPinned(nextPinned);
              }
            } else if (!request.observed && result.value.archivedSessionIds.includes(sessionId)) {
              this.installArchived([...new Set([...this.archivedSessionIds, sessionId])]);
              this.installPinned(this.pinnedSessionIds.filter((id) => id !== sessionId));
            }
          }
          return result;
        } finally {
          if (this.pendingArchives.get(sessionId) === request) {
            this.pendingArchives.delete(sessionId);
            this.invalidate();
          }
        }
      }),
    };
    this.pendingArchives.set(sessionId, request);
    this.invalidate();
    return request.promise;
  }

  /**
   * Unarchive one Session and install the returned complete archive set.
   * A reply superseded by a later archive request or a pushed set installs nothing.
   * @param sessionId - Session to unarchive.
   * @returns generated Remote result.
   */
  async unarchiveSession(
    sessionId: WorkspaceUnarchiveSessionRequest["sessionId"],
  ): Promise<RemoteResult<WorkspaceArchiveValue>> {
    const requestSeq = ++this.archiveRequestSeq;
    const pending = this.pendingArchives.get(sessionId);
    if (pending !== undefined) pending.detached = true;
    this.pendingArchives.delete(sessionId);
    this.invalidate();
    const result = await this.remote.unarchiveSession({ sessionId, scope: "single" });
    if (result.ok) {
      this.markRestored([sessionId], requestSeq);
      if (requestSeq === this.archiveRequestSeq) {
        this.installArchivedRecordingRestores(result.value.archivedSessionIds, requestSeq);
      }
    }
    return result;
  }

  /** Delete one Session from the Host and prune any local archive/pin projection for it. */
  async deleteSession(
    sessionId: WorkspaceDeleteSessionRequest["sessionId"],
  ): Promise<RemoteResult<WorkspaceDeleteSessionValue>> {
    const result = await this.remote.deleteSession({ sessionId });
    if (result.ok) {
      this.deletedArchiveSeq.set(sessionId, ++this.deletedRequestSeq);
      const pending = this.pendingArchives.get(sessionId);
      if (pending !== undefined) pending.detached = true;
      this.pendingArchives.delete(sessionId);
      if (this.archivedSessionIds.includes(sessionId)) {
        this.installArchived(this.archivedSessionIds.filter((id) => id !== sessionId));
      }
      if (this.pinnedSessionIds.includes(sessionId)) {
        this.installPinned(this.pinnedSessionIds.filter((id) => id !== sessionId));
      }
    }
    return result;
  }

  /**
   * Pin one Session and install the returned complete pin set.
   * A reply superseded by a later pin request or a pushed set installs nothing.
   * @param sessionId - Session to pin.
   * @returns generated Remote result.
   */
  async pinSession(
    sessionId: WorkspacePinSessionRequest["sessionId"],
  ): Promise<RemoteResult<WorkspacePinValue>> {
    const requestSeq = ++this.pinRequestSeq;
    const result = await this.remote.pinSession({ sessionId });
    if (result.ok && requestSeq === this.pinRequestSeq) {
      this.installPinned(result.value.pinnedSessionIds);
    }
    return result;
  }

  /** A newer push or pin command takes precedence over this reply. */
  async reorderPinnedSession(
    request: WorkspaceReorderPinnedSessionRequest,
  ): Promise<RemoteResult<WorkspacePinValue>> {
    const requestSeq = ++this.pinRequestSeq;
    const result = await this.remote.reorderPinnedSession(request);
    if (result.ok && requestSeq === this.pinRequestSeq)
      this.installPinned(result.value.pinnedSessionIds);
    return result;
  }

  /**
   * Unpin one Session and install the returned complete pin set.
   * A reply superseded by a later pin request or a pushed set installs nothing.
   * @param sessionId - Session to unpin.
   * @returns generated Remote result.
   */
  async unpinSession(
    sessionId: WorkspaceUnpinSessionRequest["sessionId"],
  ): Promise<RemoteResult<WorkspacePinValue>> {
    const requestSeq = ++this.pinRequestSeq;
    const result = await this.remote.unpinSession({ sessionId });
    if (result.ok && requestSeq === this.pinRequestSeq) {
      this.installPinned(result.value.pinnedSessionIds);
    }
    return result;
  }

  /**
   * Replace the projection from one complete stream-generation baseline.
   * @param baseline - complete Workspace and archive projection.
   */
  replaceBaseline(baseline: WorkspaceBaseline): void {
    this.orderFrameGeneration++;
    const archiveSeq = ++this.archiveRequestSeq;
    this.baselineArchiveSeq = archiveSeq;
    this.pinRequestSeq++;
    this.pinnedWorkspaceRequestSeq++;
    this.canStartProjectless = baseline.canStartProjectless === true;
    this.installViews(baseline.items);
    this.installArchivedRecordingRestores(baseline.archivedSessionIds, archiveSeq);
    this.installPinned(baseline.pinnedSessionIds);
    this.installPinnedWorkspaces(baseline.pinnedWorkspaceIds ?? []);
    this.threadSections = baseline.threadSections ?? [];
    this.threadSectionsV1 = baseline.threadSectionsV1;
    this.threadSectionsComplete = baseline.threadSectionsComplete;
    this.state = "idle";
    this.phase = "ready";
    this.error = null;
    this.invalidate();
  }

  /**
   * Pin or unpin one Workspace and install the returned complete pinned Workspace set.
   * A reply superseded by a later pin request or a pushed set installs nothing.
   */
  async setWorkspacePinned(
    request: WorkspaceSetPinnedRequest,
  ): Promise<RemoteResult<WorkspacePinnedWorkspacesValue>> {
    const requestSeq = ++this.pinnedWorkspaceRequestSeq;
    const result = await this.remote.setWorkspacePinned(request);
    if (result.ok && requestSeq === this.pinnedWorkspaceRequestSeq) {
      this.installPinnedWorkspaces(result.value.pinnedWorkspaceIds);
    }
    return result;
  }

  moveSessionToSection(
    request: WorkspaceMoveSessionToSectionRequest,
  ): Promise<RemoteResult<WorkspaceMoveSessionToSectionValue>> {
    return this.remote.moveSessionToSection(request);
  }

  moveWorkspaceToSection(
    request: WorkspaceMoveWorkspaceToSectionRequest,
  ): Promise<RemoteResult<WorkspaceMoveToSectionValue>> {
    return this.remote.moveWorkspaceToSection(request);
  }

  setDraftSection(
    request: WorkspaceSetDraftSectionRequest,
  ): Promise<RemoteResult<WorkspaceSetDraftSectionValue>> {
    return this.remote.setDraftSection(request);
  }

  createThreadSection(
    request: WorkspaceCreateThreadSectionRequest,
  ): Promise<RemoteResult<WorkspaceCreateThreadSectionValue>> {
    return this.remote.createThreadSection(request);
  }

  updateThreadSection(
    request: WorkspaceUpdateThreadSectionRequest,
  ): Promise<RemoteResult<WorkspaceUpdateThreadSectionValue>> {
    return this.remote.updateThreadSection(request);
  }

  deleteThreadSection(
    request: WorkspaceDeleteThreadSectionRequest,
  ): Promise<RemoteResult<WorkspaceDeleteThreadSectionValue>> {
    return this.remote.deleteThreadSection(request);
  }

  /** Merge one decoded Workspace upsert from the current follow generation. */
  upsertView(workspace: WorkspaceView): void {
    this.upsert(workspace);
  }

  /** Apply one decoded Workspace removal from the current follow generation. */
  removeView(workspaceId: WorkspaceId): void {
    this.remove(workspaceId);
  }

  /** Replace Host-confirmed order from the current follow generation. */
  replaceOrder(workspaceIds: readonly WorkspaceId[]): void {
    this.orderFrameGeneration++;
    this.installOrder(workspaceIds, true);
  }

  /**
   * Replace the archived Session set from the current follow generation.
   * @param archivedSessionIds - complete Host-confirmed archive set.
   */
  replaceArchived(archivedSessionIds: WorkspaceArchiveValue["archivedSessionIds"]): void {
    const archiveSeq = ++this.archiveRequestSeq;
    this.installArchivedRecordingRestores(archivedSessionIds, archiveSeq);
  }

  /**
   * Replace the pinned Session set from the current follow generation.
   * @param pinnedSessionIds - complete Host-confirmed pin set, most recently pinned first.
   */
  replacePinned(pinnedSessionIds: WorkspacePinValue["pinnedSessionIds"]): void {
    this.pinRequestSeq++;
    this.installPinned(pinnedSessionIds);
  }

  replacePinnedWorkspaces(
    pinnedWorkspaceIds: WorkspacePinnedWorkspacesValue["pinnedWorkspaceIds"],
  ): void {
    this.pinnedWorkspaceRequestSeq++;
    this.installPinnedWorkspaces(pinnedWorkspaceIds);
  }

  replaceThreadSections(
    sections: readonly WorkspaceThreadSection[],
    capability?: true,
    complete?: true,
  ): void {
    this.threadSections = sections;
    this.threadSectionsV1 = capability;
    this.threadSectionsComplete = complete;
    this.invalidate();
  }

  /** Keep the last complete projection visible while a lost carrier reconnects. */
  handleCarrierFailure(): void {
    this.state = "loading";
    this.error = null;
    this.invalidate();
  }

  /**
   * Publish a non-retryable stream or protocol failure.
   * @param error - terminal stream failure.
   */
  handleStreamFailure(error: unknown): void {
    if (!isRemoteFailure(error)) throw error;
    this.state = "error";
    this.error = error;
    this.invalidate();
  }

  /**
   * Subscribe to Workspace state invalidation.
   * @param listener - invalidation callback.
   * @returns unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Read the cached state, rebuilding it first when necessary.
   * @returns the current stable Workspace list snapshot.
   */
  getSnapshot(): WorkspaceSnapshot {
    this.refreshSnapshot();
    return this.snapshotCache;
  }

  private buildSnapshot(): WorkspaceSnapshot {
    const optimistic = new Set(
      [...this.pendingArchives].filter(([, request]) => !request.observed).map(([id]) => id),
    );
    return {
      items: this.items,
      canStartProjectless: this.canStartProjectless,
      archivedSessionIds:
        optimistic.size === 0
          ? this.archivedSessionIds
          : [...new Set([...this.archivedSessionIds, ...optimistic])],
      pinnedSessionIds:
        optimistic.size === 0
          ? this.pinnedSessionIds
          : this.pinnedSessionIds.filter((id) => !optimistic.has(id)),
      pinnedWorkspaceIds: this.pinnedWorkspaceIds,
      threadSections: this.threadSections,
      ...(this.threadSectionsV1 ? { threadSectionsV1: true } : {}),
      ...(this.threadSectionsComplete ? { threadSectionsComplete: true } : {}),
      state: this.state,
      phase: this.phase,
      error: this.error,
    };
  }

  /**
   * Install a complete archived Session set and record, at `archiveSeq`, every Session
   * the replacement restores so a stale tree merge skips it.
   */
  private installArchivedRecordingRestores(
    archivedSessionIds: WorkspaceArchiveValue["archivedSessionIds"],
    archiveSeq: number,
  ): void {
    const next = new Set(archivedSessionIds);
    this.completeArchivedSessionIds = next;
    this.markRestored(
      this.archivedSessionIds.filter((id) => !next.has(id)),
      archiveSeq,
    );
    this.installArchived(archivedSessionIds);
  }

  private markRestored(
    sessionIds: readonly WorkspaceArchiveSessionRequest["sessionId"][],
    requestSeq: number,
  ): void {
    for (const id of sessionIds) {
      const current = this.restoredArchiveSeq.get(id);
      if (current === undefined || requestSeq > current) {
        this.restoredArchiveSeq.set(id, requestSeq);
      }
    }
  }

  private restoredSince(requestSeq: number): Set<WorkspaceArchiveSessionRequest["sessionId"]> {
    const restored = new Set<WorkspaceArchiveSessionRequest["sessionId"]>();
    for (const [id, seq] of this.restoredArchiveSeq) {
      if (seq > requestSeq) restored.add(id);
    }
    return restored;
  }

  private deletedSince(deleteSeq: number): Set<WorkspaceArchiveSessionRequest["sessionId"]> {
    const deleted = new Set<WorkspaceArchiveSessionRequest["sessionId"]>();
    for (const [id, seq] of this.deletedArchiveSeq) {
      if (seq > deleteSeq) deleted.add(id);
    }
    return deleted;
  }

  private installArchived(archivedSessionIds: WorkspaceArchiveValue["archivedSessionIds"]): void {
    for (const id of archivedSessionIds) {
      const pending = this.pendingArchives.get(id);
      if (pending !== undefined) pending.observed = true;
    }
    if (
      archivedSessionIds.length === this.archivedSessionIds.length &&
      archivedSessionIds.every((id, index) => id === this.archivedSessionIds[index])
    )
      return;
    this.archivedSessionIds = [...archivedSessionIds];
    this.invalidate();
  }

  private installPinned(pinnedSessionIds: WorkspacePinValue["pinnedSessionIds"]): void {
    if (
      pinnedSessionIds.length === this.pinnedSessionIds.length &&
      pinnedSessionIds.every((id, index) => id === this.pinnedSessionIds[index])
    )
      return;
    this.pinnedSessionIds = [...pinnedSessionIds];
    this.invalidate();
  }

  private installPinnedWorkspaces(
    pinnedWorkspaceIds: WorkspacePinnedWorkspacesValue["pinnedWorkspaceIds"],
  ): void {
    if (
      pinnedWorkspaceIds.length === this.pinnedWorkspaceIds.length &&
      pinnedWorkspaceIds.every((id, index) => id === this.pinnedWorkspaceIds[index])
    )
      return;
    this.pinnedWorkspaceIds = [...pinnedWorkspaceIds];
    this.invalidate();
  }

  private installOrder(workspaceIds: readonly WorkspaceId[], committed = false): void {
    if (committed) this.committedOrder = [...workspaceIds];
    const rank = new Map(workspaceIds.map((id, index) => [id, index]));
    const items = [...this.items].sort(
      (left, right) =>
        (rank.get(left.workspaceId) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(right.workspaceId) ?? Number.MAX_SAFE_INTEGER),
    );
    if (items.every((item, index) => item === this.items[index])) return;
    this.items = items;
    this.invalidate();
  }

  private upsert(view: WorkspaceView): void {
    if (this.removedIds.has(view.workspaceId)) return;
    const index = this.items.findIndex((item) => item.workspaceId === view.workspaceId);
    const installed = this.items[index];
    // Unary responses and stream increments race on separate requests. Keep
    // the newest Host projection regardless of their arrival order.
    if (installed !== undefined && Date.parse(view.updatedAt) < Date.parse(installed.updatedAt))
      return;
    if (!this.committedOrder.includes(view.workspaceId)) {
      this.committedOrder = [view.workspaceId, ...this.committedOrder];
    }
    this.items =
      index === -1
        ? [view, ...this.items]
        : this.items.map((item, position) => (position === index ? view : item));
    this.invalidate();
  }

  private remove(
    workspaceId: WorkspaceId,
    options: { immediate?: boolean; recordRemoved?: boolean } = {},
  ): void {
    const { immediate = false, recordRemoved = false } = options;
    if (recordRemoved && !isRemoteWorkspaceId(workspaceId)) {
      this.removedIds.add(workspaceId);
    }
    this.committedOrder = this.committedOrder.filter((id) => id !== workspaceId);
    const nextPinnedWorkspaces = this.pinnedWorkspaceIds.filter((id) => id !== workspaceId);
    if (nextPinnedWorkspaces.length !== this.pinnedWorkspaceIds.length) {
      this.pinnedWorkspaceIds = nextPinnedWorkspaces;
    }
    const items = this.items.filter((item) => item.workspaceId !== workspaceId);
    if (items.length === this.items.length) {
      // A successful unary echo still publishes an earlier increment's
      // pending removal before the user operation resolves.
      if (immediate) this.invalidate(true);
      return;
    }
    this.items = items;
    this.invalidate(immediate);
  }

  private installViews(views: readonly WorkspaceView[]): void {
    const installed = new Map<WorkspaceId, WorkspaceView>();
    for (const view of views) {
      if (!this.removedIds.has(view.workspaceId)) installed.set(view.workspaceId, view);
    }
    this.items = [...installed.values()];
    this.committedOrder = views.map((view) => view.workspaceId);
  }

  private invalidate(immediate = false): void {
    this.snapshotDirty = true;
    this.notificationPending = true;
    if (immediate) {
      this.notificationGeneration++;
      this.notificationScheduled = false;
      this.flush();
      return;
    }
    if (this.notificationScheduled) return;
    this.notificationScheduled = true;
    const generation = ++this.notificationGeneration;
    queueMicrotask(() => {
      if (generation !== this.notificationGeneration) return;
      this.notificationScheduled = false;
      this.flush();
    });
  }

  private flush(): void {
    if (!this.notificationPending || this.listeners.size === 0) return;
    this.notificationPending = false;
    this.refreshSnapshot();
    notifySubscribers(this.listeners, "[workspace-controller]");
  }

  private refreshSnapshot(): void {
    if (!this.snapshotDirty) return;
    this.snapshotDirty = false;
    this.snapshotCache = this.buildSnapshot();
  }
}

function sameSessionIds(
  left: readonly WorkspaceArchiveSessionRequest["sessionId"][],
  right: readonly WorkspaceArchiveSessionRequest["sessionId"][],
): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function isRemoteWorkspaceId(workspaceId: WorkspaceId): boolean {
  return workspaceId.startsWith("remote-workspace:");
}

function insertIdBefore(
  ids: readonly WorkspaceId[],
  id: WorkspaceId,
  beforeId?: WorkspaceId,
): WorkspaceId[] {
  if (!ids.includes(id) || (beforeId !== undefined && !ids.includes(beforeId)) || beforeId === id) {
    return [...ids];
  }
  const without = ids.filter((candidate) => candidate !== id);
  const at = beforeId === undefined ? without.length : without.indexOf(beforeId);
  return [...without.slice(0, at), id, ...without.slice(at)];
}
