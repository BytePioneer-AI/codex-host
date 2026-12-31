/** Per-Thread Web gateway state, keyed once by canonical Thread id. */
import { WEB_INITIAL_HISTORY_PROJECTION } from "@codexhost/shared-contracts";
import type { ChThreadHistory } from "./ch-thread-history.ts";
import type { RpcError } from "./transport.ts";
import { isRecord, threadSidebar } from "./ch-thread-time.ts";
import type { WebGroupsSidebarVisibility } from "./group-sidebar-visibility.ts";
import type { ChThread } from "./ch-thread-types.ts";
import {
  MAX_IDLE_VIEW_BYTES,
  MAX_LIVE_VIEWS,
  VIEW_OPEN_GRACE_MS,
  createViewPressureDiagnostics,
  recordPressureEviction,
  resolveViewMemoryBudget,
  selectPressureEvictions,
  type PressureEvictionCandidate,
  type PressureEvictionResult,
  type ResolvedViewMemoryBudget,
  type ViewMemoryBudgetOptions,
  type ViewPressureDiagnostics,
} from "./view-memory-budget.ts";

export {
  MAX_IDLE_VIEW_BYTES,
  MAX_LIVE_VIEWS,
  VIEW_OPEN_GRACE_MS,
  type PressureEvictionResult,
  type ViewMemoryBudgetOptions,
  type ViewPressureDiagnostics,
};

export interface UsageLoad {
  view: ChThreadHistory;
  dirty: boolean;
  operation: Promise<void>;
}

/** Everything the gateway derives for one Thread. All of it is disposable except
 * `viewOrigin`, which outlives views so a rebuilt journal never looks stale. */
export interface WebThreadState {
  /** The memory-only history journal browsers follow. */
  view?: ChThreadHistory;
  /** The in-flight read that produces `view`. */
  reading?: Promise<ChThreadHistory>;
  /** True while `reading` is a background SWR reconciliation for an already-loaded view. */
  swrReading?: boolean;
  /** True once `session/follow` has warmed this live `view`. */
  followedOnce?: boolean;
  /** The in-flight model/permission control load for `view`. */
  controls?: Promise<void>;
  /** Confirmed configuration writes supersede reads started at an older revision. */
  configurationRevision?: number;
  /** The in-flight usage load for `view`. */
  usage?: UsageLoad;
  usageReadAt?: number;
  historyReadAt?: number;
  /** Harness confirmed as owner by the last catalog or create. */
  harnessId?: string;
  /** First sequence a rebuilt journal may use. */
  viewOrigin?: number;
  /** Preserve the browser's last list metadata, without retaining the history journal. */
  retiredListMetadata?: Record<string, unknown>;
  /** Foreground read hint for a just-created local official Thread, until its first non-empty
   * history is installed. `new`: nothing sent; `turnSeen`: a Turn is known to exist. */
  nativeFirstHistory?: "new" | "turnSeen";
}

/** How long a view may go unfollowed before `discardIdleViews` drops it. */
export const IDLE_VIEW_MS = 10 * 60_000;
/** Bound retired-only `viewOrigin` watermarks so long-running gateways cannot leak unbounded Map entries. */
export const MAX_RETIRED_VIEW_ORIGINS = 512;

/**
 * Deleting, invalidating or superseding a Thread's view, and replacing the Host
 * generation, each touch one place. The catalog rows (replaced as a whole by each
 * directory read) and unsent drafts (not Host Threads yet) have other lifecycles
 * and stay in `ChSessions`.
 */
export class WebThreadStates {
  private readonly states = new Map<string, WebThreadState>();
  /** Monotonic floor across evicted retired-only `viewOrigin` watermarks so rebuilt views never regress sequences. */
  private retiredOriginFloor = 0;
  /** When a periodic check first found each view without a follower. */
  private readonly unfollowedSince = new WeakMap<ChThreadHistory, number>();
  /** Active `session/page` reads holding each view against idle eviction. */
  private readonly paging = new WeakMap<ChThreadHistory, number>();
  /** When each live view was first installed or observed (protects pre-first-follow grace window). */
  private readonly viewCreatedAt = new WeakMap<ChThreadHistory, number>();
  private readonly budget: ResolvedViewMemoryBudget;
  private readonly diagnostics = createViewPressureDiagnostics();

  constructor(budget?: ViewMemoryBudgetOptions) {
    this.budget = resolveViewMemoryBudget(budget);
  }

  markViewInstalled(view: ChThreadHistory, now = Date.now()): void {
    this.viewCreatedAt.set(view, now);
  }

  pressureDiagnostics(): ViewPressureDiagnostics {
    return { ...this.diagnostics };
  }

  get(id: string): WebThreadState | undefined {
    return this.states.get(id);
  }

  ensure(id: string): WebThreadState {
    let state = this.states.get(id);
    if (!state) this.states.set(id, (state = {}));
    return state;
  }

  view(id: string): ChThreadHistory | undefined {
    return this.states.get(id)?.view;
  }

  /** A Turn is known to exist: later empty or shell-only first pages are no longer a valid opening. */
  noteTurnSeen(id: string): void {
    const state = this.states.get(id);
    if (state?.nativeFirstHistory) state.nativeFirstHistory = "turnSeen";
    const log = state?.view?.log;
    if (log?.projections[WEB_INITIAL_HISTORY_PROJECTION] === "waiting")
      log.setProjection(WEB_INITIAL_HISTORY_PROJECTION, "accepted");
  }

  /** End this read, keeping the independent control stream informed of confirmed admission. */
  endInitialHistoryFollow(id: string, error: RpcError): void {
    const state = this.states.get(id);
    if (!state) return;
    delete state.followedOnce;
    state.view?.log.setProjection(
      WEB_INITIAL_HISTORY_PROJECTION,
      state.nativeFirstHistory === "turnSeen" || this.awaitingFirstHistory(id)
        ? "accepted"
        : "waiting",
    );
    state.view?.log.invalidate(String(error.code), error.message);
  }

  /** A resync clears the Host read hint, but the page still needs its ready signal. */
  awaitingFirstHistory(id: string): boolean {
    return this.view(id)?.log.projections[WEB_INITIAL_HISTORY_PROJECTION] === "accepted";
  }

  /** A validated, nonempty page lets failed readers follow again. */
  finishFirstHistory(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    delete state.nativeFirstHistory;
    const log = state.view?.log;
    const status = log?.projections[WEB_INITIAL_HISTORY_PROJECTION];
    if (log && (status === "accepted" || status === "waiting"))
      log.setProjection(WEB_INITIAL_HISTORY_PROJECTION, "ready");
  }

  harnessId(id: string): string | undefined {
    return this.states.get(id)?.harnessId;
  }

  hasHarness(id: string): boolean {
    return this.harnessId(id) !== undefined;
  }

  setHarness(id: string, harnessId: string): void {
    this.ensure(id).harnessId = harnessId;
  }

  /** Live views, in the order their Threads were first tracked. */
  views(): Array<[string, ChThreadHistory]> {
    return [...this.states].flatMap(([id, state]) => (state.view ? [[id, state.view]] : []));
  }

  /** Whether any live view currently has an attached browser follower. */
  hasFollowers(): boolean {
    for (const state of this.states.values()) {
      if (state.view?.log.hasFollowers) return true;
    }
    return false;
  }

  /** Update only membership. History owns blank, recency, visibility and schedule fields.
   * Live journals notify followers directly. A dropped view needs a control frame. */
  syncListWorkspace(row: ChThread): true | undefined {
    const state = this.states.get(row.id);
    if (!state || (state.view && !state.view.isLoaded)) return;
    const log = state.view?.log;
    const current = log ? log.projections.sessionListMetadata : state.retiredListMetadata;
    if (!isRecord(current)) return;
    const projectless = row.workspaceKind === "projectless" && !row.projectId;
    if (
      current.projectless === (projectless || undefined) &&
      current.projectPath === row.projectPath
    )
      return;
    const next = { ...current };
    delete next.projectless;
    delete next.projectPath;
    if (projectless) next.projectless = true;
    else if (row.projectPath !== undefined) next.projectPath = row.projectPath;
    if (log) {
      log.setProjection("sessionListMetadata", next);
      return;
    }
    state.retiredListMetadata = next;
    return true;
  }

  /** Retain history's blank and recency values, but resolve current sidebar
   * visibility for both a periodic move and a control reconnect. */
  droppedListFrame(
    row: ChThread,
    visibility: WebGroupsSidebarVisibility | undefined,
    seq = this.reserveDroppedProjectionSeq(row.id),
  ) {
    const saved = this.states.get(row.id)?.retiredListMetadata;
    if (!saved || seq === undefined) return;
    const show = threadSidebar.effective(row, visibility);
    const value = { ...saved };
    if (show === undefined) delete value.showInSidebar;
    else value.showInSidebar = show;
    return { type: "projection", sessionId: row.id, key: "sessionListMetadata", value, seq };
  }

  /** Thread ids whose view was dropped and still have a reserved sequence floor. */
  droppedViewIds(): string[] {
    return [...this.states].flatMap(([id, state]) =>
      !state.view && state.viewOrigin !== undefined ? [id] : [],
    );
  }

  /** First sequence a rebuilt journal for `id` may use, never below any evicted watermark. */
  originFor(id: string): number | undefined {
    const origin = this.states.get(id)?.viewOrigin;
    if (origin === undefined) {
      return this.retiredOriginFloor > 0 ? this.retiredOriginFloor : undefined;
    }
    return this.retiredOriginFloor > origin ? this.retiredOriginFloor : origin;
  }

  /** Reserve the next sequence below a dropped view's future origin so repeated
   * catalog updates and control reconnects strictly advance past prior watermarks. */
  reserveDroppedProjectionSeq(id: string): number | undefined {
    const state = this.states.get(id);
    if (!state || state.view || state.viewOrigin === undefined) return undefined;
    const effectiveOrigin = Math.max(state.viewOrigin, this.retiredOriginFloor);
    const seq = effectiveOrigin - 1;
    state.viewOrigin = seq + 2;
    this.touchOrder(id, state);
    return seq;
  }

  /** Protect an in-flight `session/page` read from idle eviction and refresh
   * `historyReadAt` once it settles on the same live view. */
  async trackPageRead<T>(
    id: string,
    view: ChThreadHistory,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.paging.set(view, (this.paging.get(view) ?? 0) + 1);
    this.unfollowedSince.delete(view);
    try {
      return await operation();
    } finally {
      const remaining = (this.paging.get(view) ?? 1) - 1;
      if (remaining > 0) this.paging.set(view, remaining);
      else this.paging.delete(view);
      const state = this.states.get(id);
      if (state?.view === view) {
        state.historyReadAt = Date.now();
        this.unfollowedSince.delete(view);
      }
    }
  }

  /** The catalog read replaces every confirmed owner at once. */
  replaceHarnesses(next: ReadonlyMap<string, string>): void {
    for (const [id, state] of this.states) {
      if (next.has(id)) continue;
      delete state.harnessId;
      this.prune(id);
    }
    for (const [id, harnessId] of next) this.setHarness(id, harnessId);
    this.evictRetiredOrigins();
  }

  /** Retire a view and reserve sequence space above everything it published. */
  private retire(id: string, view: ChThreadHistory): void {
    view.retire();
    const state = this.ensure(id);
    state.viewOrigin = Math.max(view.log.lastSeq + 2, this.retiredOriginFloor);
    this.touchOrder(id, state);
  }

  private touchOrder(id: string, state: WebThreadState): void {
    this.states.delete(id);
    this.states.set(id, state);
  }

  private isRetiredOriginOnly(state: WebThreadState): boolean {
    return (
      state.viewOrigin !== undefined &&
      state.view === undefined &&
      state.reading === undefined &&
      state.controls === undefined &&
      state.usage === undefined &&
      state.harnessId === undefined
    );
  }

  private evictRetiredOrigins(): void {
    let retiredCount = 0;
    for (const state of this.states.values()) {
      if (this.isRetiredOriginOnly(state)) retiredCount++;
    }
    if (retiredCount <= MAX_RETIRED_VIEW_ORIGINS) return;
    for (const [id, state] of this.states) {
      if (retiredCount <= MAX_RETIRED_VIEW_ORIGINS) break;
      if (!this.isRetiredOriginOnly(state)) continue;
      if (state.viewOrigin !== undefined && state.viewOrigin > this.retiredOriginFloor) {
        this.retiredOriginFloor = state.viewOrigin;
      }
      this.states.delete(id);
      retiredCount--;
    }
  }

  /** The view's history was rewritten, or nobody follows it: drop it and what was
   * derived from it. An in-flight `reading` settles on its own. */
  discardView(id: string, view: ChThreadHistory): void {
    this.unfollowedSince.delete(view);
    this.viewCreatedAt.delete(view);
    this.retire(id, view);
    const state = this.ensure(id);
    const metadata = view.log.projections.sessionListMetadata;
    // A newly allocated journal carries a placeholder until the first history read.
    if (view.isLoaded && isRecord(metadata)) state.retiredListMetadata = metadata;
    delete state.view;
    delete state.historyReadAt;
    delete state.followedOnce;
    delete state.nativeFirstHistory;
    delete state.controls;
    delete state.usage;
    delete state.usageReadAt;
    this.evictRetiredOrigins();
  }

  /** Drop the views that no browser followed at any periodic check, and that nothing
   * read, for `IDLE_VIEW_MS`. Reopening such a Thread reads it as a first open. A
   * view with a read in flight, or whose Thread `running` names, starts over. */
  discardIdleViews(now: number, running: (id: string) => boolean): void {
    for (const [id, state] of this.states) {
      const { view } = state;
      if (!view) continue;
      if (
        view.log.hasFollowers ||
        Boolean(state.reading) ||
        (this.paging.get(view) ?? 0) > 0 ||
        running(id)
      ) {
        this.unfollowedSince.delete(view);
        continue;
      }
      let since = this.unfollowedSince.get(view);
      if (since === undefined) this.unfollowedSince.set(view, (since = now));
      // A follower that came and went between two checks still read the view.
      if (now - Math.max(since, state.historyReadAt ?? 0) >= IDLE_VIEW_MS)
        this.discardView(id, view);
    }
  }

  /**
   * Under byte or live-view count pressure, evict whole unprotected idle views
   * ordered by `historyReadAt` (oldest first) via `discardView`. Never evicts
   * followed, running, paging, any in-flight reading (including SWR), or newly
   * created views awaiting first follow within `openGraceMs`.
   */
  evictUnderPressure(now: number, running: (id: string) => boolean): PressureEvictionResult {
    const candidates: PressureEvictionCandidate[] = [];
    for (const [id, state] of this.states) {
      const { view } = state;
      if (!view) continue;
      let createdAt = this.viewCreatedAt.get(view);
      if (createdAt === undefined) {
        createdAt = now;
        this.viewCreatedAt.set(view, createdAt);
      }
      const awaitingFirstFollow = !state.followedOnce && now - createdAt < this.budget.openGraceMs;
      const isProtected =
        view.log.hasFollowers ||
        running(id) ||
        Boolean(state.reading) ||
        (this.paging.get(view) ?? 0) > 0 ||
        awaitingFirstFollow;
      candidates.push({
        id,
        bytes: view.estimatedBytes(),
        lastAccessedAt: state.historyReadAt ?? 0,
        protected: isProtected,
      });
    }
    const result = selectPressureEvictions(candidates, this.budget);
    for (const id of result.evictedIds) {
      const view = this.states.get(id)?.view;
      if (view) this.discardView(id, view);
    }
    recordPressureEviction(this.diagnostics, result);
    return result;
  }

  /** A new Host generation supersedes every view and in-flight read. Confirmed
   * owners remain: the catalog read after reconnect revalidates them. Returns the
   * retired views for the caller to reconnect their followers. */
  newHostGeneration(): ChThreadHistory[] {
    const retired: ChThreadHistory[] = [];
    for (const [id, state] of this.states) {
      const { view } = state;
      delete state.retiredListMetadata;
      delete state.view;
      delete state.reading;
      delete state.swrReading;
      delete state.followedOnce;
      delete state.nativeFirstHistory;
      delete state.controls;
      delete state.usage;
      delete state.usageReadAt;
      delete state.historyReadAt;
      if (view) {
        this.retire(id, view);
        retired.push(view);
      }
    }
    return retired;
  }

  /** Same Host, cursor not replayable: held Turns can no longer be trusted. */
  forgetKnownTurns(): void {
    for (const [, view] of this.views()) view.forgetKnownTurns();
  }

  /** Forget a deleted Thread and retire any live view immediately. */
  delete(id: string): void {
    const state = this.states.get(id);
    if (!state) return;
    if (state.view) state.view.retire();
    this.states.delete(id);
  }

  /** Forget a Thread nothing is tracked for, so unknown ids cannot accumulate. */
  prune(id: string): void {
    const state = this.states.get(id);
    if (state && Object.values(state).every((value) => value === undefined)) this.states.delete(id);
  }
}
