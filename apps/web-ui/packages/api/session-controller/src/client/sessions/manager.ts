/** Host catalog, durable projection caches, and explicitly retained Client instances. */

import type { SubagentAddress } from "@deepseek-ai/dsh-subagent/client";
import {
  WEB_FOLLOW_PROJECTION_KEYS,
  WEB_INITIAL_HISTORY_PROJECTION,
  type StateVector,
  type StateVectorKey,
} from "@codexhost/shared-contracts/constants";
import { SessionSeq, type SessionId, type SessionSeqCursor } from "@deepseek-ai/dsh-session/types";
import type { SessionProjectionMap } from "@deepseek-ai/dsh-session-projection/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";
import type {
  SessionControlBaseline,
  SessionControlFrame,
  SessionCreateRequest,
  SessionProjectionHints,
  SessionRenameValue,
  SessionSummary,
} from "../../types.ts";
import { mergeOrderedBaseline } from "../ordered-baseline.ts";
import { isRemoteFailure } from "@deepseek-ai/dsh-api-gateway/client";
import { assertNever } from "@deepseek-ai/dsh-util-values";
import {
  RemoteError,
  type RemoteFailure,
  type RemoteResult,
} from "@deepseek-ai/dsh-typert-protocol";
import type { SessionListEntry, TitledSessionSummary } from "./lineage.ts";
import { flattenLineage } from "./lineage.ts";
// Type-only merge edge: the title domain's client-namespace outlet declares
// the 'title' projection key this manager projects into list rows (and any
// useProjection('title') consumer reads). Zero value imports by construction.
import type {} from "@deepseek-ai/dsh-session-title/client";
import { Notifier } from "./notifier.ts";
import { ProjectionValueStore } from "./projection-store.ts";
import { Session } from "./session.ts";
import { RecentSessionViews } from "./recent-views.ts";
import { InitialListRetryController, isTransientSessionListError } from "./list-retry.ts";
import type { SessionRemotes } from "./remotes.ts";
import type { SessionTarget } from "../contract/sessions.ts";

function sessionSeqCursor(value: number): SessionSeqCursor {
  return value === -1 ? -1 : SessionSeq(value);
}

/**
 * List arrival lifecycle, orthogonal to the pull-activity `state` axis:
 * `pending` (no successful pull yet — an empty items array means "nothing
 * arrived", not "nothing exists") → `ready` (at least one pull landed).
 * Monotone: `ready` never steps back — later pull failures and reconnect
 * re-pulls ride the `state`/`error` axis, which is where failure is modeled
 * (no `error` phase here; that would duplicate `state`).
 */
export type SessionListPhase = "pending" | "ready";

export type WorkspaceHistoryState = "search" | "continue" | "loading" | "retry" | "done";

export type ParentChildrenState = "idle" | "loading" | "retry" | "done";

const DEFAULT_CHILDREN_PAGE_LIMIT = 25;
const MAX_CHILDREN_SKIP_PAGES = 12;

interface WorkspaceHistoryPage {
  cursor: string | null;
  state: WorkspaceHistoryState;
  pending?: Promise<void>;
}

interface ParentChildrenPage {
  cursor: string | null | undefined;
  state: ParentChildrenState;
  pending?: Promise<void>;
}

/** Request-local content hit returned to sidebar search consumers. */
export interface SessionSearchResultItem {
  sessionId: SessionId;
  snippet: string;
}

/** Immutable session-list snapshot for useSessionList. */
export interface SessionListSnapshot {
  items: readonly SessionListEntry[];
  state: "idle" | "loading" | "error";
  /** Arrival lifecycle (see {@link SessionListPhase}); `state` stays the pull-activity axis. */
  phase: SessionListPhase;
  error: RemoteFailure | null;
  /** Which existing list operation retries the failed request, independent of hasMore. */
  errorPage: "head" | "more" | null;
  hasMore: boolean;
  canSearchWorkspaceHistory: boolean;
  workspaceHistory: Readonly<Partial<Record<WorkspaceId, WorkspaceHistoryState>>>;
  parentChildrenHistory: Readonly<Partial<Record<SessionId, ParentChildrenState>>>;
  workspaceOnlyIds: readonly SessionId[];
  /** Accepted successful head refreshes only; not a catalog-membership completeness claim. */
  headRefreshRevision?: number;
  /** Header-only discoveries are not automatic background-history discovery. */
  summaryOnlyIds?: readonly SessionId[];
  projectionsBySession: Readonly<Record<SessionId, SessionProjectionSnapshot>>;
}

/** Shared projection values and the lifecycle of their explicit baseline read. */
export interface SessionProjectionSnapshot {
  readonly values: Readonly<Partial<SessionProjectionMap>>;
  readonly state: "idle" | "loading" | "ready" | "error";
  readonly error: RemoteFailure | null;
}

interface ProjectionInflight {
  readonly promise: Promise<void>;
  readonly controller: AbortController;
}

type ProjectionLoad = Omit<SessionProjectionSnapshot, "values">;

type SessionListMutation =
  | { kind: "upsert" | "placeholder"; summary: SessionSummary }
  | { kind: "remove"; sessionId: SessionId }
  | { kind: "status"; sessionId: SessionId; running: boolean; agentAvailable: boolean }
  | { kind: "activity"; sessionId: SessionId; updatedAt: number }
  /** Local first-send flip: the sender clears blank without waiting for a host frame. */
  | { kind: "engaged"; sessionId: SessionId };

/**
 * Read-only display projections that keep their last value while a reconnect
 * re-syncs, so sidebar identities, avatars, tree metadata, titles, and the
 * usage dock do not blank out. Behavioral keys (permissions, queue, inbox,
 * questions) are always cleared.
 */
const RECONNECT_DISPLAY_KEYS: ReadonlySet<string> = new Set([
  "title",
  "codexhostUsage",
  "contextPressure",
  "contextBreakdown",
  "harnessIdentity",
  "roleSnapshot",
  "draftRoleSlug",
  "remoteHost",
  "threadTreeParent",
  "threadTreeDescendantCount",
  "threadReference",
  "sessionListMetadata",
]);

/**
 * High-frequency conversation-only projection keys that are consumed per-key via
 * `useProjection` and never affect sidebar/list snapshots.
 */
const LIST_IGNORED_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  ...WEB_FOLLOW_PROJECTION_KEYS,
  "codexhostTurnTimes",
  "codexhostUsage",
  "contextPressure",
  "contextBreakdown",
  "inbox",
  "queueState",
  "turnOutline",
  "sessionStats",
  "compacting",
  "goal",
  "agentPreset",
  "plan",
  "todos",
  "permissions",
  "nativePermissions",
  "modelSelection",
  "draftSelectionExplicit",
  "attachmentInput",
  "imageLimits",
  "sentMessageEdit",
]);

const SYNC_BRIDGE_KEY = Symbol.for("codexhost.connection.sync-bridge.v1");
const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

interface LatestConnectionGeneration {
  readonly id: number;
  readonly stateVector: StateVector | undefined;
  readonly changedSubsystems: ReadonlySet<StateVectorKey> | undefined;
}

function readLatestConnectionGeneration(): LatestConnectionGeneration | undefined {
  const bridge = (globalThis as Record<PropertyKey, unknown>)[SYNC_BRIDGE_KEY] as
    { readonly latestGeneration?: LatestConnectionGeneration } | undefined;
  return bridge?.latestGeneration;
}

/** Optional reconnect revision metadata passed directly in tests or callers. */
export interface SessionManagerConnectedOptions {
  readonly stateVector?: StateVector;
  readonly changedSubsystems?: ReadonlySet<StateVectorKey>;
}

/** Instance cluster + frame entry + the session list. */
export class SessionManager {
  private readonly sessions = new Map<SessionId, Session>();
  private readonly recentViews = new RecentSessionViews();
  /** In-flight Session disposals remain here after instances leave `sessions`, so manager disposal can await quiescence. */
  private readonly sessionDisposals = new Set<Promise<void>>();
  /**
   * Accepted/running presentation must survive a later empty-history list
   * response. Host-asserted running is recorded even before a row, instance, or
   * address holds the identity — the listing that would hold it may not have
   * landed yet — while the client-local acceptance callback requires a current
   * holder, because it can arrive from a replaced or already-dropped Session.
   */
  private readonly engagedSessions = new Set<SessionId>();
  private disposed = false;
  /** Per-session projection value stores, retained independently of instance arrival (the
   *  title-snapshot precedent, generalized): push frames land here whether or not the Session
   *  is instantiated (list rows read the 'title' key), and an instantiated Session adopts the
   *  same store so history-baseline seeding and frames converge on one row set. */
  private readonly projectionStores = new Map<SessionId, ProjectionValueStore>();
  private summaries: SessionSummary[] = [];
  private readonly summaryOnlyIds = new Set<SessionId>();
  private readonly workspaceOnlyIds = new Set<SessionId>();
  private listState: "idle" | "loading" | "error" = "idle";
  /** Arrival phase; the pending → ready edge fires on the first successful pull (see SessionListPhase). */
  private listPhase: SessionListPhase = "pending";
  private listError: RemoteFailure | null = null;
  private listRequestIsMore = false;
  private headRefreshRevision = 0;
  private listInflight: Promise<void> | null = null;
  /** Last catalog revision observed across a ready connection generation. */
  private lastCatalogRev: number | undefined;
  /** Browser-local query scope, retained across reconnects and automatic refreshes. */
  private includeArchived = false;
  private nextCursor: string | null | undefined;
  private workspaceStartCursor: string | null | undefined;
  private workspaceHistory = new Map<WorkspaceId, WorkspaceHistoryPage>();
  private parentChildrenHistory = new Map<SessionId, ParentChildrenPage>();
  private activeWorkspacePage: WorkspaceId | undefined;
  private activeListCursor: string | undefined;
  /** Active list request's mutation log; its identity also fences completion after reconnect. */
  private listMutations: SessionListMutation[] | null = null;
  private readonly addresses = new Map<SessionId, SubagentAddress>();
  private readonly projectionLoads = new Map<SessionId, ProjectionLoad>();
  private readonly projectionInflight = new Map<SessionId, ProjectionInflight>();

  private listSnapshotCache: SessionListSnapshot;
  /** Entry-identity cache (reference stability): list rebuilds reuse the previous entry
   *  object when every field matches — wire refreshes mint all-new summary objects, so identity
   *  must be recovered by value or every SessionListItem memo misses on every refresh. */
  private entryCache = new Map<SessionId, SessionListEntry>();
  private itemsCache: readonly SessionListEntry[] = [];
  private projectionSnapshotCache = new Map<SessionId, SessionProjectionSnapshot>();
  private projectionsBySessionCache: Readonly<Record<SessionId, SessionProjectionSnapshot>> = {};
  private readonly notifier = new Notifier(() => {
    this.listSnapshotCache = this.buildListSnapshot();
  });
  private readonly initialListRetry: InitialListRetryController;
  private readonly stopSustainedHiddenTrim: (() => void) | undefined;

  /** @param remote - generated Remote namespaces used by catalog and history readers. */
  constructor(private readonly remote: SessionRemotes) {
    this.listSnapshotCache = this.buildListSnapshot();
    this.initialListRetry = new InitialListRetryController({
      isDisposed: () => this.disposed,
      canAutoRetry: () => this.listPhase === "pending" && this.listInflight === null,
      canRecover: () =>
        this.listPhase === "pending" &&
        this.listState === "error" &&
        this.listError !== null &&
        this.listInflight === null &&
        isTransientSessionListError(this.listError),
      triggerRetry: () => {
        void this.executeRefreshList(undefined, undefined, true);
      },
    });
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onSustainedHidden = (): void => {
        this.trimDetachedViews();
        // Also sweep detached views created synchronously by downstream listeners
        // (e.g. SessionKeepalive releasing stopped warm sessions on the same event).
        queueMicrotask(() => {
          if (!this.disposed) this.trimDetachedViews();
        });
      };
      window.addEventListener(SUSTAINED_WINDOW_HIDDEN_EVENT, onSustainedHidden);
      this.stopSustainedHiddenTrim = () => {
        window.removeEventListener(SUSTAINED_WINDOW_HIDDEN_EVENT, onSustainedHidden);
      };
    }
  }

  /**
   * Drop detached cached session views and their follow-scoped projection keys
   * while leaving currently resident sessions intact.
   */
  trimDetachedViews(): number {
    if (this.disposed) return 0;
    const evicted = this.recentViews.clear();
    let invalidated = false;
    for (const sessionId of evicted) {
      if (!this.sessions.has(sessionId)) {
        if (this.projectionStores.get(sessionId)?.discard(WEB_FOLLOW_PROJECTION_KEYS) === true) {
          this.projectionLoads.delete(sessionId);
          invalidated = true;
        }
      }
    }
    if (invalidated) this.notifier.markDirty();
    return evicted.length;
  }

  /**
   * Resolve an acquisition target without materializing a Session.
   * @param target - known identity or durable direct-parent address.
   * @returns the resolved identity with its explicit or catalog-derived history route installed.
   */
  resolveTarget(target: SessionTarget): SessionId {
    const id = typeof target === "string" ? target : target.childSessionId;
    const address = typeof target === "string" ? this.subagentAddress(id) : target;
    if (
      typeof target === "string" &&
      !this.sessions.has(id) &&
      !this.summaries.some((summary) => summary.sessionId === id) &&
      address === undefined
    ) {
      throw new Error(`sessions.retain: unknown session ${id}`);
    }
    if (address !== undefined) this.addresses.set(id, address);
    this.sessions
      .get(id)
      ?.configureSubagent(
        address,
        address === undefined ? undefined : this.agentAvailable(address.parentSessionId),
      );
    return id;
  }

  /**
   * Resolve an address for breadcrumb navigation without retaining transport authority.
   * @param sessionId - possible child id in an already-loaded catalog.
   * @returns A retained or catalog-derived direct-parent address.
   */
  subagentAddress(sessionId: SessionId): SubagentAddress | undefined {
    const retained = this.addresses.get(sessionId);
    if (retained !== undefined) return retained;
    for (const parentSessionId of this.projectionStores.keys()) {
      const child = this.projectionStores
        .get(parentSessionId)
        ?.values()
        .subagentCatalog?.find((entry) => entry.id === sessionId);
      if (child !== undefined) {
        return {
          parentSessionId,
          childSessionId: sessionId,
          mode: child.mode,
        };
      }
    }
    return undefined;
  }

  // ---- Instance management ----

  /**
   * Withdraw an exact Client instance before running its teardown callbacks.
   * @param sessionId - identity to withdraw.
   * @param expected - instance being released; a replacement is left untouched.
   * @returns completion of the detached instance's stream teardown.
   */
  drop(sessionId: SessionId, expected: Session): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session !== expected) return Promise.resolve();
    const view = session.captureView();
    if (view) {
      for (const evicted of this.recentViews.remember(sessionId, view)) {
        this.projectionStores.get(evicted)?.discard(WEB_FOLLOW_PROJECTION_KEYS);
      }
    }
    this.sessions.delete(sessionId);
    this.addresses.delete(sessionId);
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries));
    return this.startSessionDisposal(session);
  }

  /**
   * Stop catalog requests and dispose every resident Session.
   * @returns once catalog requests and every Session stream have stopped.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.initialListRetry.dispose();
    this.stopSustainedHiddenTrim?.();
    this.resetListQueries();
    this.engagedSessions.clear();
    const reads = [...this.projectionInflight.values()];
    for (const { controller } of reads) controller.abort();
    this.projectionInflight.clear();
    await Promise.all(reads.map((read) => read.promise));
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.recentViews.clear();
    this.addresses.clear();
    for (const session of sessions) void this.startSessionDisposal(session);
    await this.drainSessionDisposals();
  }

  private startSessionDisposal(session: Session): Promise<void> {
    const disposal = session.dispose();
    this.sessionDisposals.add(disposal);
    void disposal.then(
      () => {
        this.sessionDisposals.delete(disposal);
      },
      () => {
        this.sessionDisposals.delete(disposal);
      },
    );
    return disposal;
  }

  private async drainSessionDisposals(): Promise<void> {
    while (this.sessionDisposals.size > 0) {
      await Promise.allSettled([...this.sessionDisposals]);
    }
  }

  /**
   * Lazy build: return the existing instance or construct one (no auto-open —
   * the reference allocator opens history after binding the scope).
   * New instances reconcile retained metadata before returning.
   * @param sessionId - the session to get.
   * @returns the resident instance.
   */
  get(sessionId: SessionId): Session {
    let session = this.sessions.get(sessionId);
    if (session === undefined) {
      session = this.createSession(sessionId);
      this.sessions.set(sessionId, session);
      // Sync the running and blank bits from the list snapshot into the new
      // instance (consistency when the list precedes open).
      const summary = this.summaries.find((s) => s.sessionId === sessionId);
      if (summary !== undefined) {
        session.handleBlank(this.effectiveBlank(summary));
        session.handleRunning(summary.running);
      } else {
        const address = this.addresses.get(sessionId);
        const child =
          address === undefined
            ? undefined
            : this.projectionStores
                .get(address.parentSessionId)
                ?.values()
                .subagentCatalog?.find((entry) => entry.id === sessionId);
        if (child !== undefined) {
          // A catalogued child exists only after its delegated session has
          // durable history, even though child rows do not carry `blank`.
          session.handleBlank(false);
          session.handleRunning(false);
        } else {
          // Retained metadata may have notified before this Session existed.
          session.handleBlank(true);
        }
      }
    }
    return session;
  }

  private createSession(sessionId: SessionId): Session {
    const address = this.addresses.get(sessionId);
    const parentAvailable =
      address === undefined ? undefined : this.agentAvailable(address.parentSessionId);
    return new Session(sessionId, this.remote, {
      ...(address === undefined
        ? {}
        : {
            address,
            ...(parentAvailable === undefined ? {} : { parentAvailable }),
          }),
      // The sender's local first-send flip mirrors into the list row so the
      // session surfaces (lists filter on blank) before any host frame lands.
      onEngaged: (engaged) => {
        if (this.disposed || !this.retainedIds(this.summaries).has(engaged.sessionId)) return;
        // An identity already on the ledger needs no second row mutation.
        if (!this.engagedSessions.has(engaged.sessionId)) {
          this.engagedSessions.add(engaged.sessionId);
          this.recordMutation({ kind: "engaged", sessionId: engaged.sessionId });
        }
        this.sessions.get(engaged.sessionId)?.handleBlank(false);
      },
      projections: this.projectionStore(sessionId),
      cachedView: this.recentViews.take(sessionId),
    });
  }

  private effectiveBlank(summary: SessionSummary): boolean {
    return summary.blank && !this.engagedSessions.has(summary.sessionId);
  }

  /**
   * Identities an engagement may still belong to: the given list rows, resident
   * Session instances, and retained child addresses.
   * @param summaries - list rows of the caller's snapshot.
   * @returns the retained identity set.
   */
  private retainedIds(summaries: readonly SessionSummary[]): Set<SessionId> {
    const retained = new Set(summaries.map((summary) => summary.sessionId));
    for (const sessionId of this.sessions.keys()) retained.add(sessionId);
    for (const sessionId of this.addresses.keys()) retained.add(sessionId);
    return retained;
  }

  /**
   * Forget one engagement that no retained identity holds.
   * @param sessionId - identity whose engagement may be dropped.
   * @param retained - identities from {@link retainedIds} for the caller's snapshot.
   */
  private pruneEngagement(sessionId: SessionId, retained: ReadonlySet<SessionId>): void {
    if (!retained.has(sessionId)) this.engagedSessions.delete(sessionId);
  }

  /** Resident per-session projection store (create-on-demand; outlives instantiation). */
  private projectionStore(sessionId: SessionId): ProjectionValueStore {
    let store = this.projectionStores.get(sessionId);
    if (store === undefined) {
      store = new ProjectionValueStore(LIST_IGNORED_PROJECTION_KEYS);
      const projections = store;
      store.subscribeAny(() => {
        // Newer history or control metadata corrects a resident Session's stale list hint.
        if (projections.values().sessionListMetadata?.blank === false) {
          this.sessions.get(sessionId)?.handleBlank(false);
        }
        this.notifier.markFrameDirty();
      });
      this.projectionStores.set(sessionId, store);
    }
    return store;
  }

  /**
   * Load a complete projection baseline once per connection unless a fresh read is requested.
   * @param sessionId - Session to inspect without opening its conversation.
   * @param force - bypass a previously loaded baseline.
   * @returns completion of the current or newly started read.
   */
  refreshProjections(sessionId: SessionId, force = false): Promise<void> {
    const existing = this.projectionInflight.get(sessionId);
    if (existing !== undefined) return existing.promise;
    if (!force && this.projectionLoads.get(sessionId)?.state === "ready") return Promise.resolve();
    const controller = new AbortController();
    const store = this.projectionStore(sessionId);
    const initialRevision = store.revision;
    this.projectionLoads.set(sessionId, { state: "loading", error: null });
    this.notifier.markDirty();
    const operation = (async () => {
      try {
        const result = await this.remote.session.projections({ sessionId }, controller.signal);
        if (controller.signal.aborted) return;
        if (result.ok) {
          if (result.value !== null) {
            // A concurrent frame may have updated same-seq keys while the RPC was in flight;
            // only let a fresh baseline override equal-seq rows.
            store.seed(
              { ...result.value, asOfSeq: sessionSeqCursor(result.value.asOfSeq) },
              undefined,
              undefined,
              store.revision === initialRevision,
            );
          } else if (store.revision === initialRevision) {
            // A later frame proves existence independently of an earlier missing read.
            store.clear();
          }
          this.projectionLoads.set(sessionId, { state: "ready", error: null });
        } else {
          this.projectionLoads.set(sessionId, { state: "error", error: result.error });
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        if (!isRemoteFailure(error)) throw error;
        this.projectionLoads.set(sessionId, { state: "error", error });
      } finally {
        if (!controller.signal.aborted) {
          this.projectionInflight.delete(sessionId);
          this.notifier.markDirty();
        }
      }
    })();
    this.projectionInflight.set(sessionId, { promise: operation, controller });
    return operation;
  }

  private agentAvailable(sessionId: SessionId): boolean | undefined {
    return (
      this.summaries.find((summary) => summary.sessionId === sessionId)?.agentAvailable ??
      (this.listPhase === "ready" ? false : undefined)
    );
  }

  private updateParentAvailability(): void {
    for (const [childId, address] of this.addresses) {
      const available = this.agentAvailable(address.parentSessionId);
      if (available !== undefined)
        this.sessions.get(childId)?.handleSubagentParentAvailable(available);
    }
  }

  // ---- List API ----

  /** Change only this browser's list scope; an old-scope response cannot satisfy it. */
  setIncludeArchived(includeArchived: boolean): Promise<void> {
    if (this.includeArchived === includeArchived) return this.listInflight ?? Promise.resolve();
    this.includeArchived = includeArchived;
    this.resetListQueries();
    return this.refreshList();
  }

  private resetListQueries(): void {
    this.initialListRetry.reset();
    this.nextCursor = undefined;
    this.workspaceStartCursor = undefined;
    this.workspaceHistory = new Map();
    this.parentChildrenHistory = new Map();
    this.activeWorkspacePage = undefined;
    this.activeListCursor = undefined;
    this.listMutations = null;
    this.listInflight = null;
  }

  /** Report whether a summary is already cached, even before the next frame flush. */
  hasSummary(sessionId: SessionId): boolean {
    return this.summaries.some((row) => row.sessionId === sessionId);
  }

  /** Resolve a direct link without loading any preceding catalog pages. */
  async loadSummary(sessionId: SessionId): Promise<void> {
    if (this.summaries.some((row) => row.sessionId === sessionId)) return;
    const result = await this.remote.session.list({ sessionId });
    if (!result.ok) throw result.error;
    if (this.disposed) return;
    for (const summary of result.value.items) {
      if (!this.summaries.some((row) => row.sessionId === summary.sessionId))
        this.summaryOnlyIds.add(summary.sessionId);
      this.handleSessionAdded(summary, false);
    }
  }

  /** Load one bounded batch of unloaded descendants for an expanded parent Session. */
  loadMoreChildren(parentSessionId: SessionId, limit = DEFAULT_CHILDREN_PAGE_LIMIT): Promise<void> {
    const history = this.parentChildrenHistory;
    const existing = history.get(parentSessionId);
    if (existing?.pending) return existing.pending;
    if (existing?.state === "done" || existing?.cursor === null || this.disposed) {
      return Promise.resolve();
    }
    const page: ParentChildrenPage = {
      cursor: existing?.cursor,
      state: "loading",
    };
    history.set(parentSessionId, page);
    this.notifier.markDirty();
    const batchLimit = Math.max(1, Math.floor(limit));
    page.pending = (async () => {
      try {
        for (let attempt = 0; attempt < MAX_CHILDREN_SKIP_PAGES; attempt++) {
          if (this.disposed || history !== this.parentChildrenHistory) return;
          const result = await this.remote.session.list({
            parentSessionId,
            includeArchived: this.includeArchived,
            limit: batchLimit,
            ...(page.cursor !== undefined && page.cursor !== null ? { cursor: page.cursor } : {}),
          });
          if (this.disposed || history !== this.parentChildrenHistory) return;
          if (!result.ok) {
            page.state = "retry";
            return;
          }
          const knownIds = new Set(this.summaries.map((summary) => summary.sessionId));
          let addedCount = 0;
          for (const summary of result.value.items) {
            if (!knownIds.has(summary.sessionId)) addedCount += 1;
            this.handleSessionAdded(summary, true);
          }
          const nextCursor = result.value.nextCursor ?? null;
          page.cursor = nextCursor;
          if (nextCursor === null) {
            page.state = "done";
            return;
          }
          if (addedCount > 0) {
            page.state = "idle";
            return;
          }
        }
        page.state = "idle";
      } catch (error: unknown) {
        if (this.disposed || history !== this.parentChildrenHistory) return;
        if (isRemoteFailure(error)) {
          page.state = "retry";
          return;
        }
        page.state = "retry";
      }
    })().finally(() => {
      delete page.pending;
      if (history === this.parentChildrenHistory) this.notifier.markDirty();
    });
    return page.pending;
  }

  /** Search a Workspace independently of the recent Sessions and other Workspaces. */
  loadMore(workspaceId?: WorkspaceId): Promise<void> {
    if (workspaceId === undefined)
      return this.nextCursor ? this.refreshList(this.nextCursor) : Promise.resolve();
    const history = this.workspaceHistory;
    const existing = history.get(workspaceId);
    if (existing?.pending) return existing.pending;
    const cursor = existing ? existing.cursor : this.workspaceStartCursor;
    if (!cursor || this.disposed) return Promise.resolve();
    const page: WorkspaceHistoryPage = { cursor, state: "loading" };
    history.set(workspaceId, page);
    this.notifier.markDirty();
    page.pending = (async () => {
      if (history === this.workspaceHistory) await this.refreshList(cursor, workspaceId);
    })().finally(() => {
      delete page.pending;
      if (history === this.workspaceHistory) this.notifier.markDirty();
    });
    return page.pending;
  }

  /** Refresh the head or an explicit page, single-flight within this browser and scope. */
  refreshList(cursor?: string, workspaceId?: WorkspaceId): Promise<void> {
    return this.executeRefreshList(cursor, workspaceId, false);
  }

  private executeRefreshList(
    cursor: string | undefined,
    workspaceId: WorkspaceId | undefined,
    fromAutoRetry: boolean,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const isHeadRefresh = cursor === undefined && workspaceId === undefined;
    if (isHeadRefresh) {
      if (fromAutoRetry) this.initialListRetry.cancelTimer();
      else this.initialListRetry.reset();
    }
    if (this.listInflight !== null) {
      if (workspaceId === this.activeWorkspacePage && cursor === this.activeListCursor)
        return this.listInflight;
      const history = this.workspaceHistory;
      return this.listInflight
        .catch(() => undefined)
        .then(() => {
          if (history === this.workspaceHistory) return this.refreshList(cursor, workspaceId);
        });
    }
    const includeArchived = this.includeArchived;
    this.activeWorkspacePage = workspaceId;
    this.activeListCursor = cursor;
    const workspacePage =
      workspaceId === undefined ? undefined : this.workspaceHistory.get(workspaceId);
    if (!workspacePage) {
      this.listState = "loading";
      this.listError = null;
      this.listRequestIsMore = cursor !== undefined;
    }
    let failedHeadError: RemoteFailure | null = null;
    const reportError = (error: RemoteFailure): void => {
      if (workspacePage) workspacePage.state = "retry";
      else {
        this.listState = "error";
        this.listError = error;
        if (isHeadRefresh) failedHeadError = error;
      }
    };
    const established = this.summaries;
    const mutations: SessionListMutation[] = [];
    this.listMutations = mutations;
    this.notifier.markDirty();
    this.listInflight = (async () => {
      try {
        const result = await this.remote.session.list({
          includeArchived,
          ...(cursor ? { cursor, ...(workspaceId ? { workspaceId } : {}) } : {}),
        });
        if (this.listMutations !== mutations) return;
        if (result.ok) {
          const archived = new Set(result.value.archivedSessionIds);
          const received = new Set(result.value.items.map((summary) => summary.sessionId));
          const partial = workspacePage !== undefined || result.value.nextCursor !== undefined;
          const nextCursor = result.value.nextCursor ?? null;
          if (workspacePage) {
            const knownIds = new Set(this.summaries.map((summary) => summary.sessionId));
            const added = result.value.items.filter(
              (summary) => !summary.blank && !knownIds.has(summary.sessionId),
            );
            for (const summary of added) this.workspaceOnlyIds.add(summary.sessionId);
            workspacePage.cursor = nextCursor;
            workspacePage.state = nextCursor ? (added.length > 0 ? "search" : "continue") : "done";
          } else {
            for (const id of received) this.workspaceOnlyIds.delete(id);
            if (cursor !== undefined || this.nextCursor === undefined) this.nextCursor = nextCursor;
            if (cursor === undefined && this.workspaceStartCursor == null)
              this.workspaceStartCursor = nextCursor;
          }
          // Partial pages cannot remove already-loaded identities, including hidden archives.
          const rows = [
            ...result.value.items,
            ...established.filter(
              (s) =>
                !received.has(s.sessionId) &&
                (partial || (!includeArchived && archived.has(s.sessionId))),
            ),
          ];
          const baseline =
            this.listPhase === "pending"
              ? rows
              : mergeOrderedBaseline(established, rows, (summary) => summary.sessionId);
          // A removal supersedes running observed in the pull, including after re-addition.
          const removedSincePull = new Set<SessionId>();
          for (const mutation of mutations) {
            if (mutation.kind === "remove") removedSincePull.add(mutation.sessionId);
          }
          for (const s of baseline) {
            if (s.running && !removedSincePull.has(s.sessionId))
              this.engagedSessions.add(s.sessionId);
          }
          const summaries = mutations.reduce(applyMutation, baseline);
          this.summaries = summaries;
          const knownIds = new Set(summaries.map((summary) => summary.sessionId));
          for (const id of this.summaryOnlyIds) {
            if (received.has(id) || !knownIds.has(id)) this.summaryOnlyIds.delete(id);
          }
          for (const id of this.workspaceOnlyIds) {
            if (!knownIds.has(id)) this.workspaceOnlyIds.delete(id);
          }
          // A full list can remove identities without a removal frame.
          const retained = this.retainedIds(summaries);
          for (const sessionId of this.engagedSessions) this.pruneEngagement(sessionId, retained);
          if (!workspacePage) {
            this.listState = "idle";
            this.listPhase = "ready";
            this.initialListRetry.reset();
          }
          this.updateParentAvailability();
          // Resident Sessions and list rows share one display blank, reconciled with the metadata projection.
          for (const s of this.summaries) {
            const session = this.sessions.get(s.sessionId);
            if (session === undefined) continue;
            session.handleBlank(this.effectiveBlank(s));
            session.handleRunning(s.running);
          }
          // Land each row's projection block in the per-session value store
          // (cold titles surface without opening the session). A list block is
          // partial — only the keys its source holds — so an absent key never
          // clears; how the present keys merge depends on the block's kind.
          for (const s of result.value.items) {
            if (s.projections !== undefined) this.applyListBlock(s.sessionId, s.projections);
          }
          if (cursor === undefined && this.listMutations === mutations) {
            this.headRefreshRevision += 1;
            // Replies from pages started before this refresh cannot complete the new catalog.
            this.parentChildrenHistory = new Map();
          }
        } else reportError(result.error);
      } catch (error) {
        if (this.listMutations !== mutations) return;
        if (workspacePage) workspacePage.state = "retry";
        else if (isRemoteFailure(error)) reportError(error);
        else throw error;
      } finally {
        if (this.listMutations === mutations) {
          this.activeWorkspacePage = undefined;
          this.activeListCursor = undefined;
          this.listMutations = null;
          this.listInflight = null;
          if (failedHeadError !== null && this.listPhase === "pending") {
            this.initialListRetry.scheduleAfterFailure(failedHeadError);
          }
          this.notifier.markDirty();
        }
      }
    })();
    return this.listInflight;
  }

  /**
   * Search visible session message content without adding transient query
   * state to the list snapshot.
   * @param query - non-blank literal phrase.
   * @param signal - cancellation for superseded UI queries.
   * @returns the Host result or a folded transport error.
   */
  async search(
    query: string,
    signal: AbortSignal,
  ): Promise<RemoteResult<{ items: SessionSearchResultItem[]; hasMore: boolean }>> {
    const result = await this.remote.session.search({ query }, signal);
    if (!result.ok) return result;
    return {
      ok: true,
      value: {
        items: result.value.items.filter((item) =>
          this.summaries.some((row) => row.sessionId === item.sessionId),
        ),
        hasMore: result.value.hasMore,
      },
    };
  }

  /**
   * Contract session.create; on success merge into summaries immediately (no
   * wait for the next refresh). A created session is blank by definition
   * (entity birth precedes the first message).
   * @param opts - target workspace or working directory, plus an optional caller-owned id.
   *   `matchProjectDefault` rejects adopting a blank draft whose Harness no longer matches
   *   the project's current default.
   * @returns the create result.
   */
  async create(
    opts: Omit<SessionCreateRequest, "agentPreset"> = {},
  ): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const shared = {
      ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
      ...(opts.initialModel === undefined ? {} : { initialModel: opts.initialModel }),
      ...(opts.matchProjectDefault ? { matchProjectDefault: true } : {}),
      ...(opts.roleSlug === undefined ? {} : { roleSlug: opts.roleSlug }),
    };
    const payload =
      opts.workspaceId !== undefined
        ? { workspaceId: opts.workspaceId, ...shared }
        : { ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }), ...shared };
    const result = await this.remote.session.create(payload);
    if (result.ok) {
      this.recordMutation({
        kind: "placeholder",
        summary: {
          agentAvailable: true,
          sessionId: result.value.sessionId,
          updatedAt: Date.now(),
          running: false,
          blank: true,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        },
      });
    } else {
      const publishedSessionId = workspaceAttachSessionId(result.error);
      // Publication precedes attachment. The error's id is a real Session,
      // so expose it immediately as Ungrouped while the caller keeps the
      // prompt buffer and decides whether to retry attachment.
      if (publishedSessionId !== undefined) {
        this.recordMutation({
          kind: "placeholder",
          summary: {
            agentAvailable: true,
            sessionId: publishedSessionId,
            updatedAt: Date.now(),
            running: false,
            blank: true,
          },
        });
      }
    }
    return result;
  }

  /**
   * Contract session.fork; on success merge the child into summaries
   * immediately (same synchronous-addressability guarantee as create).
   * Blankness starts provisionally true so the authoritative Host summary can
   * preserve it or lower it after an exact cut before the first `turn/start`;
   * lineage rides parentSessionId. A child published before Workspace
   * attachment fails is also reconciled into the list.
   * @param opts - source session and the optional exact inclusive boundary seq.
   * @returns the fork result (the child session id).
   */
  async fork(opts: {
    sessionId: SessionId;
    atSeq?: SessionSeq;
  }): Promise<RemoteResult<{ sessionId: SessionId }>> {
    const retained = this.sessions.get(opts.sessionId);
    if (retained && retained.getSnapshot().openState !== "open")
      return {
        ok: false,
        error: new RemoteError(
          "session/syncing",
          "Wait for the Session history to finish synchronizing.",
          {},
        ),
      };
    const source = this.summaries.find((s) => s.sessionId === opts.sessionId);
    const result = await this.remote.session.fork({
      sessionId: opts.sessionId,
      ...(opts.atSeq === undefined ? {} : { atSeq: opts.atSeq }),
    });
    const childId = result.ok ? result.value.sessionId : workspaceAttachSessionId(result.error);
    if (childId !== undefined) {
      this.recordMutation({
        kind: "placeholder",
        summary: {
          agentAvailable: true,
          sessionId: childId,
          updatedAt: Date.now(),
          running: false,
          blank: true,
          parentSessionId: opts.sessionId,
          ...(source?.cwd !== undefined ? { cwd: source.cwd } : {}),
        },
      });
    }
    return result;
  }

  /**
   * Rename a Session and update its title projection without opening its history.
   * @param sessionId - Session to rename.
   * @param title - raw title text for Host normalization.
   * @returns the accepted title and event position, or the Remote failure.
   */
  async rename(sessionId: SessionId, title: string): Promise<RemoteResult<SessionRenameValue>> {
    const result = await this.remote.session.rename({ sessionId, title });
    if (result.ok) {
      if (
        this.projectionStore(sessionId).apply(
          "title",
          result.value.title,
          SessionSeq(result.value.seq),
        )
      ) {
        this.notifier.markDirty();
      }
    }
    return result;
  }

  /**
   * Merge a Host summary, replacing live state and filling missing metadata.
   * Local create/fork placeholders only fill metadata on an existing row.
   */
  private mergeSummary(summary: SessionSummary): boolean {
    const updated = this.recordMutation({ kind: "upsert", summary }, "frame");
    this.updateParentAvailability();
    return updated;
  }

  /** Apply immediately and retain for replay when a list response is in flight. */
  private recordMutation(
    mutation: SessionListMutation,
    delivery: "microtask" | "frame" = "microtask",
  ): boolean {
    if (this.disposed) return false;
    this.listMutations?.push(mutation);
    const next = applyMutation(this.summaries, mutation);
    if (next === this.summaries) return false;
    this.summaries = next;
    if (delivery === "frame") this.notifier.markFrameDirty();
    else this.notifier.markDirty();
    return true;
  }

  // ---- Subscription API (for useSessionList) ----

  /**
   * uSES subscription entry for useSessionList.
   * @param listener - change callback.
   * @returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void {
    return this.notifier.subscribe(listener);
  }

  /**
   * Cached list snapshot (rebuilt lazily when dirty with no listeners).
   * @returns the cached reference (stable until the next flush).
   */
  getListSnapshot(): SessionListSnapshot {
    this.notifier.ensureFresh();
    return this.listSnapshotCache;
  }

  /**
   * Read cached projection values for a Session that may exist only in a loaded subagent catalog.
   * @param sessionId - Session whose control or history baseline supplied projections.
   * @returns current values, or undefined before any projection store exists.
   */
  projectionValues(sessionId: SessionId): Readonly<Partial<SessionProjectionMap>> | undefined {
    return this.projectionStores.get(sessionId)?.values();
  }

  // ---- Live control and Host-event sinks ----

  /**
   * Apply a complete control baseline or one later replacement frame.
   * @param frame - baseline or live control replacement from Session Controller.
   */
  handleControlFrame(frame: SessionControlFrame): void {
    if (frame.type === "baseline") {
      this.replaceControlBaseline(frame.value);
      return;
    }
    const changed = this.projectionStore(frame.sessionId).applyLive(
      frame.key,
      frame.value,
      SessionSeq(frame.seq),
    );
    if (changed && frame.key === WEB_INITIAL_HISTORY_PROJECTION && frame.value === "ready") {
      // Only reopen a retained reader that lost its first page. Never replay a submission.
      const session = this.sessions.get(frame.sessionId);
      const snapshot = session?.getSnapshot();
      if (!snapshot?.removed && snapshot?.openError?.code === "host/initial-history-unavailable")
        void session?.open();
    }
    if (changed && !LIST_IGNORED_PROJECTION_KEYS.has(frame.key)) {
      this.notifier.markFrameDirty();
    }
  }

  private replaceControlBaseline(baseline: SessionControlBaseline): void {
    for (const [sessionId, block] of Object.entries(baseline.projections)) {
      const store = this.projectionStore(sessionId as SessionId);
      const asOfSeq = sessionSeqCursor(block.asOfSeq);
      store.seed({ ...block, asOfSeq }, undefined, WEB_FOLLOW_PROJECTION_KEYS);
    }
    this.notifier.markFrameDirty();
  }

  /**
   * Apply one Session-list addition forwarded through `ctx.remote.$on`.
   * @param summary - current Host summary for the added Session.
   * @param catalogEntry - false for the direct metadata lookup path, not catalog discovery.
   */
  handleSessionAdded(summary: SessionSummary, catalogEntry = true): void {
    const clearedSummaryOnly = catalogEntry && this.summaryOnlyIds.delete(summary.sessionId);
    const clearedWorkspaceOnly = catalogEntry && this.workspaceOnlyIds.delete(summary.sessionId);
    const updatedSummary = this.mergeSummary(summary);
    if ((clearedSummaryOnly || clearedWorkspaceOnly) && !updatedSummary)
      this.notifier.markFrameDirty();
    if (!this.disposed && summary.running) this.engagedSessions.add(summary.sessionId);
    const session = this.sessions.get(summary.sessionId);
    session?.handleRestored();
    session?.handleBlank(this.effectiveBlank(summary));
    if (summary.projections !== undefined)
      this.applyListBlock(summary.sessionId, summary.projections);
  }

  /**
   * Merge one list-surface projection block by the sequence space it declares.
   * A `sequenced` block came from the Host's live registry for an attached
   * Session, so each key lands under higher-seq-wins against that Session's
   * baselines and frames. A `cached` block was viewed from the persisted
   * checkpoint by a header-only listing: its watermark is not comparable with
   * this connection's seqs, so it only fills keys no sequenced row holds.
   */
  private applyListBlock(sessionId: SessionId, block: SessionProjectionHints): void {
    const store = this.projectionStore(sessionId);
    switch (block.kind) {
      case "sequenced": {
        const seq = sessionSeqCursor(block.asOfSeq);
        for (const [key, value] of Object.entries(block.values)) store.apply(key, value, seq);
        return;
      }
      case "cached":
        store.applyCached(block.values);
        return;
      default:
        assertNever(block.kind, "session list projection block kind");
    }
  }

  /**
   * Apply one Session removal forwarded through `ctx.remote.$on`.
   * @param sessionId - removed Session identity.
   */
  handleSessionRemoved(sessionId: SessionId): void {
    const clearedSummaryOnly = this.summaryOnlyIds.delete(sessionId);
    const clearedWorkspaceOnly = this.workspaceOnlyIds.delete(sessionId);
    const durableSubagent =
      this.subagentAddress(sessionId) !== undefined ||
      this.summaries.some(
        (summary) => summary.sessionId === sessionId && summary.origin === "subagent",
      );
    const updatedSummary = this.recordMutation(
      durableSubagent
        ? { kind: "status", sessionId, running: false, agentAvailable: false }
        : { kind: "remove", sessionId },
      "frame",
    );
    let subagentStopped = false;
    if (durableSubagent) {
      const session = this.sessions.get(sessionId);
      subagentStopped = session?.getSnapshot().running === true;
      session?.handleRunning(false);
    } else {
      this.recentViews.delete(sessionId);
      this.sessions.get(sessionId)?.handleRemoved();
    }
    const catalog = this.projectionStores.get(sessionId)?.values().subagentCatalog;
    const deletedProjectionStore =
      !durableSubagent && (!Array.isArray(catalog) || catalog.length === 0)
        ? this.projectionStores.delete(sessionId)
        : false;
    this.pruneEngagement(sessionId, this.retainedIds(this.summaries));
    this.projectionInflight.get(sessionId)?.controller.abort();
    this.projectionInflight.delete(sessionId);
    const deletedProjectionLoad = this.projectionLoads.delete(sessionId);
    if (
      !updatedSummary &&
      (clearedSummaryOnly ||
        clearedWorkspaceOnly ||
        deletedProjectionStore ||
        deletedProjectionLoad ||
        subagentStopped)
    ) {
      this.notifier.markFrameDirty();
    }
    for (const [childId, address] of this.addresses) {
      if (address.parentSessionId === sessionId) {
        this.sessions.get(childId)?.handleSubagentParentAvailable(false);
      }
    }
  }

  /**
   * Apply one live Agent running-state change.
   * @param sessionId - Session whose Agent state changed.
   * @param running - current Agent running state.
   */
  handleSessionStatus(sessionId: SessionId, running: boolean): void {
    if (!this.disposed && running) this.engagedSessions.add(sessionId);
    const updatedSummary = this.recordMutation(
      { kind: "status", sessionId, running, agentAvailable: true },
      "frame",
    );
    this.updateParentAvailability();
    const session = this.sessions.get(sessionId);
    const previousRunning = session?.getSnapshot().running;
    session?.handleRunning(running);
    if (!updatedSummary && session !== undefined && previousRunning !== running) {
      this.notifier.markFrameDirty();
    }
  }

  /**
   * Advance Session-list activity from one user-authored durable message.
   * @param sessionId - Session whose activity changed.
   * @param updatedAt - durable message timestamp.
   */
  handleSessionActivity(sessionId: SessionId, updatedAt: number): void {
    this.recordMutation({ kind: "activity", sessionId, updatedAt }, "frame");
  }

  /**
   * Surface one live Agent failure on an already-materialized Session.
   * @param sessionId - Session whose Agent failed.
   * @param message - caller-visible failure description.
   */
  handleSessionError(sessionId: SessionId, message: string): void {
    this.sessions.get(sessionId)?.handleAgentError(message);
  }

  /**
   * Repair one re-established Host-event generation with queryable baselines.
   * When the server advertises a monotonic `StateVector` whose `catalogRev` is unchanged
   * and this browser already has a ready catalog, skip redundant `session/list` and
   * `session/projections` HTTP reloads and preserve display projections without flicker.
   * Opened Session follow streams resume independently through API Gateway.
   */
  handleConnected(options?: SessionManagerConnectedOptions): void {
    for (const session of this.sessions.values()) {
      if (session.getSnapshot().openState === "error") void session.resync();
    }
    const bridgeGeneration = readLatestConnectionGeneration();
    const stateVector = options?.stateVector ?? bridgeGeneration?.stateVector;
    const changedSubsystems =
      options?.changedSubsystems ??
      (options?.stateVector === undefined ? bridgeGeneration?.changedSubsystems : undefined);
    if (stateVector !== undefined) {
      const catalogUnchanged =
        (changedSubsystems !== undefined && !changedSubsystems.has("catalogRev")) ||
        (this.lastCatalogRev !== undefined && this.lastCatalogRev === stateVector.catalogRev);
      this.lastCatalogRev = stateVector.catalogRev;
      if (catalogUnchanged && this.listPhase === "ready" && this.listState !== "error") {
        return;
      }
    } else {
      this.lastCatalogRev = undefined;
    }
    for (const store of this.projectionStores.values()) store.clear(RECONNECT_DISPLAY_KEYS);
    this.resetListQueries();
    void this.refreshList();
    const parents = new Set(this.projectionLoads.keys());
    for (const id of this.sessions.keys()) {
      const address = this.addresses.get(id);
      if (address !== undefined) parents.add(address.parentSessionId);
    }
    for (const { controller } of this.projectionInflight.values()) controller.abort();
    this.projectionInflight.clear();
    this.projectionLoads.clear();
    for (const parentSessionId of parents) void this.refreshProjections(parentSessionId);
  }

  private buildListSnapshot(): SessionListSnapshot {
    const merged: TitledSessionSummary[] = this.summaries.map((summary) => {
      // List rows read the generic 'title' projection key (host-computed unit
      // value; there is no dedicated title frame).
      const projectionStore = this.projectionStores.get(summary.sessionId);
      const title = projectionStore?.get("title");
      const projectionValues = projectionStore?.values();
      const metadata = projectionValues?.sessionListMetadata;
      return {
        ...summary,
        // Cached list hints can precede a history opening or control update.
        blank: this.effectiveBlank(summary) && metadata?.blank !== false,
        updatedAt: Math.max(summary.updatedAt, metadata?.lastPromptAt ?? 0),
        ...(typeof title === "string" && title !== "" ? { title } : {}),
        ...(projectionValues === undefined ? {} : { projectionValues }),
      };
    });
    const fresh = flattenLineage(merged);
    const items = fresh.map((entry) => {
      const prev = this.entryCache.get(entry.sessionId);
      if (
        prev !== undefined &&
        prev.updatedAt === entry.updatedAt &&
        prev.running === entry.running &&
        prev.agentAvailable === entry.agentAvailable &&
        prev.blank === entry.blank &&
        prev.parentSessionId === entry.parentSessionId &&
        prev.cwd === entry.cwd &&
        prev.origin === entry.origin &&
        prev.title === entry.title &&
        prev.depth === entry.depth &&
        prev.projectionValues === entry.projectionValues
      )
        return prev;
      this.entryCache.set(entry.sessionId, entry);
      return entry;
    });
    const itemIds = new Set(items.map((entry) => entry.sessionId));
    for (const id of this.entryCache.keys()) {
      if (!itemIds.has(id)) this.entryCache.delete(id);
    }
    const sameOrder =
      items.length === this.itemsCache.length && items.every((e, i) => e === this.itemsCache[i]);
    if (!sameOrder) this.itemsCache = items;
    let projectionsChanged = this.projectionSnapshotCache.size !== this.projectionStores.size;
    for (const [sessionId, store] of this.projectionStores) {
      const values = store.values();
      const load = this.projectionLoads.get(sessionId);
      const state = load?.state ?? "idle";
      const error = load?.error ?? null;
      const prev = this.projectionSnapshotCache.get(sessionId);
      if (
        prev !== undefined &&
        prev.values === values &&
        prev.state === state &&
        prev.error === error
      ) {
        continue;
      }
      this.projectionSnapshotCache.set(sessionId, { values, state, error });
      projectionsChanged = true;
    }
    if (projectionsChanged) {
      for (const sessionId of this.projectionSnapshotCache.keys()) {
        if (!this.projectionStores.has(sessionId)) this.projectionSnapshotCache.delete(sessionId);
      }
      this.projectionsBySessionCache = Object.fromEntries(this.projectionSnapshotCache);
    }
    return {
      items: this.itemsCache,
      hasMore: !!this.nextCursor,
      canSearchWorkspaceHistory: !!this.workspaceStartCursor,
      workspaceHistory: Object.fromEntries(
        [...this.workspaceHistory].map(([id, page]) => [id, page.pending ? "loading" : page.state]),
      ),
      parentChildrenHistory: Object.fromEntries(
        [...this.parentChildrenHistory].map(([id, page]) => [
          id,
          page.pending ? "loading" : page.state,
        ]),
      ),
      workspaceOnlyIds: [...this.workspaceOnlyIds],
      headRefreshRevision: this.headRefreshRevision,
      summaryOnlyIds: [...this.summaryOnlyIds],
      state: this.listState,
      phase: this.listPhase,
      error: this.listError,
      errorPage: this.listError ? (this.listRequestIsMore ? "more" : "head") : null,
      projectionsBySession: this.projectionsBySessionCache,
    };
  }
}

/** Apply one list mutation without deriving display order. */
function applyMutation(
  summaries: readonly SessionSummary[],
  mutation: SessionListMutation,
): SessionSummary[] {
  switch (mutation.kind) {
    case "upsert":
    case "placeholder": {
      const index = summaries.findIndex(
        (summary) => summary.sessionId === mutation.summary.sessionId,
      );
      if (index === -1) return [mutation.summary, ...summaries];
      const existing = summaries[index]!;
      const nextUpdatedAt =
        mutation.kind === "upsert" && mutation.summary.updatedAt > existing.updatedAt
          ? mutation.summary.updatedAt
          : existing.updatedAt;
      const filled: SessionSummary = {
        ...existing,
        // Blank only lowers: a stale true (session-added racing the local
        // first send) never re-hides an already-surfaced session.
        blank: existing.blank && mutation.summary.blank,
        ...(mutation.kind === "upsert"
          ? {
              agentAvailable: mutation.summary.agentAvailable,
              running: mutation.summary.running,
              updatedAt: nextUpdatedAt,
            }
          : {}),
        ...(existing.cwd === undefined && mutation.summary.cwd !== undefined
          ? { cwd: mutation.summary.cwd }
          : {}),
        ...(existing.parentSessionId === undefined && mutation.summary.parentSessionId !== undefined
          ? { parentSessionId: mutation.summary.parentSessionId }
          : {}),
        ...(existing.origin === undefined && mutation.summary.origin !== undefined
          ? { origin: mutation.summary.origin }
          : {}),
      };
      if (
        filled.cwd === existing.cwd &&
        filled.parentSessionId === existing.parentSessionId &&
        filled.origin === existing.origin &&
        filled.blank === existing.blank &&
        filled.agentAvailable === existing.agentAvailable &&
        filled.running === existing.running &&
        filled.updatedAt === existing.updatedAt
      )
        return summaries as SessionSummary[];
      const next = [...summaries];
      next[index] = filled;
      return next;
    }
    case "remove": {
      const index = summaries.findIndex((summary) => summary.sessionId === mutation.sessionId);
      if (index === -1) return summaries as SessionSummary[];
      return summaries.filter((summary) => summary.sessionId !== mutation.sessionId);
    }
    case "status": {
      // Running converts display state; it does not establish durable history.
      const index = summaries.findIndex((summary) => summary.sessionId === mutation.sessionId);
      if (index === -1) return summaries as SessionSummary[];
      const existing = summaries[index]!;
      if (
        existing.running === mutation.running &&
        existing.agentAvailable === mutation.agentAvailable &&
        (!mutation.running || !existing.blank)
      ) {
        return summaries as SessionSummary[];
      }
      const next = [...summaries];
      next[index] = {
        ...existing,
        running: mutation.running,
        agentAvailable: mutation.agentAvailable,
        blank: existing.blank && !mutation.running,
      };
      return next;
    }
    case "activity": {
      const index = summaries.findIndex((summary) => summary.sessionId === mutation.sessionId);
      if (index === -1) return summaries as SessionSummary[];
      const existing = summaries[index]!;
      if (!(mutation.updatedAt > existing.updatedAt)) return summaries as SessionSummary[];
      const next = [...summaries];
      next[index] = { ...existing, updatedAt: mutation.updatedAt };
      return next;
    }
    case "engaged": {
      const index = summaries.findIndex((summary) => summary.sessionId === mutation.sessionId);
      if (index === -1) return summaries as SessionSummary[];
      const existing = summaries[index]!;
      if (!existing.blank) return summaries as SessionSummary[];
      const next = [...summaries];
      next[index] = { ...existing, blank: false };
      return next;
    }
  }
}

/** Temporary source-plane bridge while the Host contract and client project build independently. */
function workspaceAttachSessionId(error: RemoteFailure): SessionId | undefined {
  return error.code === "session/workspace-attach-failed" ? error.details.sessionId : undefined;
}
