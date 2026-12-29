import type {
  WatchSetDeliveryState,
  WatchSetProgress,
  WatchSetsChangedEvent,
} from "@codexhost/shared-contracts";
import { listWatchSets } from "./watch-sets-api.ts";

const LOCAL_HOST_ID = "local";
const MAX_CACHED_BUCKETS = 64;
const MAX_DISMISSED_ENTRIES = 256;
const DRAFT_SESSION_PREFIX = "draft-";
const REMOTE_SESSION_PREFIX = "web-remote:";
const READONLY_SESSION_PREFIX = "readonly:";

const TERMINAL_DELIVERY_STATES: ReadonlySet<WatchSetDeliveryState> = new Set([
  "settled",
  "delivered",
  "revoked",
  "undeliverable",
  "deliveryUnknown",
]);

export function isTerminalWatchSet(watchSet: Pick<WatchSetProgress, "deliveryState">): boolean {
  return TERMINAL_DELIVERY_STATES.has(watchSet.deliveryState);
}

export function allMembersCompleted(ws: WatchSetProgress): boolean {
  return (
    ws.completedCount === ws.members.length &&
    ws.members.every((member) => member.state === "completed")
  );
}

export function canDismissWatchSet(ws: WatchSetProgress): boolean {
  return isTerminalWatchSet(ws) || allMembersCompleted(ws);
}

export function isEligibleWatchSetThread(threadId: string): boolean {
  return (
    Boolean(threadId) &&
    !threadId.startsWith(DRAFT_SESSION_PREFIX) &&
    !threadId.startsWith(REMOTE_SESSION_PREFIX) &&
    !threadId.startsWith(READONLY_SESSION_PREFIX)
  );
}

export interface WatchSetsBucketSnapshot {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly watchSets: readonly WatchSetProgress[];
  readonly visibleWatchSets: readonly WatchSetProgress[];
  readonly error?: string;
}

export interface WatchSetsTransport {
  readonly list: typeof listWatchSets;
}

export interface WatchSetsReconnectConnection {
  readonly generation: {
    getSnapshot(): { readonly id: number } | undefined;
    subscribe(listener: () => void): () => void;
  };
  readonly state: {
    getSnapshot(): string | undefined;
    subscribe(listener: () => void): () => void;
  };
}

/**
 * Bind `store.handleReconnect()` to both `connection/reset` and new connected generations
 * (`connection.generation` incrementing while connected), deduplicating when both fire for
 * the same generation.
 */
export function bindWatchSetsReconnect(
  store: Pick<WatchSetsStore, "handleReconnect">,
  options: {
    readonly connection?: WatchSetsReconnectConnection | undefined;
    readonly onConnectionReset?: ((listener: () => void) => () => void) | undefined;
  },
): () => void {
  const { connection, onConnectionReset } = options;
  let lastGenerationId = connection?.generation.getSnapshot()?.id ?? 0;
  let lastHandledGenerationId = 0;

  const checkGeneration = (): void => {
    if (connection === undefined) return;
    if (connection.state.getSnapshot() !== "connected") return;
    const nextId = connection.generation.getSnapshot()?.id;
    if (nextId === undefined || nextId <= lastGenerationId) return;
    lastGenerationId = nextId;
    lastHandledGenerationId = nextId;
    store.handleReconnect();
  };

  const offGeneration = connection?.generation.subscribe(checkGeneration);
  const offState = connection?.state.subscribe(checkGeneration);
  const offReset = onConnectionReset?.(() => {
    const currentId = connection?.generation.getSnapshot()?.id;
    if (currentId !== undefined && currentId === lastHandledGenerationId) {
      return;
    }
    if (currentId !== undefined && currentId > lastGenerationId) {
      lastGenerationId = currentId;
      lastHandledGenerationId = currentId;
    }
    store.handleReconnect();
  });

  return () => {
    offGeneration?.();
    offState?.();
    offReset?.();
  };
}

const DEFAULT_TRANSPORT: WatchSetsTransport = {
  list: listWatchSets,
};

const EMPTY_BUCKET: WatchSetsBucketSnapshot = Object.freeze({
  status: "idle",
  watchSets: Object.freeze([]),
  visibleWatchSets: Object.freeze([]),
});

interface BucketEntry {
  snapshot: WatchSetsBucketSnapshot;
  listeners: Set<() => void>;
  requestToken: number;
  abort?: AbortController;
  inFlight: boolean;
  pendingRefresh: boolean;
  stale: boolean;
}

function dismissKey(threadId: string, watchSetId: string): string {
  return `${threadId}\0${watchSetId}`;
}

function isNewerOrEqualWatchSet(incoming: WatchSetProgress, existing: WatchSetProgress): boolean {
  if (incoming.revision !== existing.revision) {
    return incoming.revision > existing.revision;
  }
  return incoming.updatedAt >= existing.updatedAt;
}

/** Order active watch sets first, then newest `updatedAt` / `startedAt`, with stable id tie-break. */
export function sortWatchSets(list: readonly WatchSetProgress[]): readonly WatchSetProgress[] {
  if (list.length <= 1) return [...list];
  return [...list].sort((a, b) => {
    const aTerminal = isTerminalWatchSet(a) ? 1 : 0;
    const bTerminal = isTerminalWatchSet(b) ? 1 : 0;
    if (aTerminal !== bTerminal) return aTerminal - bTerminal;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return a.watchSetId.localeCompare(b.watchSetId);
  });
}

function mergeMonotonicWatchSets(
  previous: readonly WatchSetProgress[],
  incoming: readonly WatchSetProgress[],
): readonly WatchSetProgress[] {
  const previousById = new Map<string, WatchSetProgress>();
  for (const item of previous) {
    previousById.set(item.watchSetId, item);
  }
  const mergedById = new Map<string, WatchSetProgress>();
  for (const candidate of incoming) {
    const existing = mergedById.get(candidate.watchSetId) ?? previousById.get(candidate.watchSetId);
    if (!existing || isNewerOrEqualWatchSet(candidate, existing)) {
      mergedById.set(candidate.watchSetId, candidate);
    } else {
      mergedById.set(candidate.watchSetId, existing);
    }
  }
  return sortWatchSets(Array.from(mergedById.values()));
}

/**
 * Per-parent-thread external store for read-only watch-set progress.
 * Strictly zero-polling: refreshes only on mount/subscription, Host push events, reconnect, or tab visibility.
 */
export class WatchSetsStore {
  private readonly transport: WatchSetsTransport;
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly dismissedRevisions = new Map<
    string,
    { revision: number; awaitingDelivery: boolean }
  >();
  private disposed = false;

  constructor(transport: WatchSetsTransport = DEFAULT_TRANSPORT) {
    this.transport = transport;
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.buckets.values()) {
      entry.abort?.abort();
      entry.listeners.clear();
    }
    this.buckets.clear();
    this.dismissedRevisions.clear();
  }

  getSnapshot(threadId: string): WatchSetsBucketSnapshot {
    if (!isEligibleWatchSetThread(threadId)) return EMPTY_BUCKET;
    const entry = this.buckets.get(threadId);
    if (!entry) return EMPTY_BUCKET;
    return entry.snapshot;
  }

  subscribe(threadId: string, listener: () => void): () => void {
    if (this.disposed || !isEligibleWatchSetThread(threadId)) return () => {};
    const entry = this.entryFor(threadId);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  ensureLoaded(threadId: string): void {
    if (this.disposed || !isEligibleWatchSetThread(threadId)) return;
    const entry = this.entryFor(threadId);
    if (entry.inFlight) return;
    if (!entry.stale && entry.snapshot.status !== "idle" && entry.snapshot.status !== "error") {
      return;
    }
    void this.fetchBucket(threadId);
  }

  refresh(threadId: string): void {
    if (this.disposed || !isEligibleWatchSetThread(threadId)) return;
    const entry = this.entryFor(threadId);
    if (entry.inFlight) {
      entry.pendingRefresh = true;
      return;
    }
    void this.fetchBucket(threadId);
  }

  /** Hiding a completed wave is local and never cancels delivery. */
  dismiss(threadId: string, ids: string | readonly string[]): boolean {
    if (this.disposed || !isEligibleWatchSetThread(threadId)) return false;
    const entry = this.buckets.get(threadId);
    if (!entry) return false;
    const selected = new Set(typeof ids === "string" ? [ids] : ids);
    const targets = entry.snapshot.visibleWatchSets.filter(
      (ws) => selected.has(ws.watchSetId) && canDismissWatchSet(ws),
    );
    if (!targets.length) return false;
    for (const target of targets) {
      this.recordDismissedRevision(dismissKey(threadId, target.watchSetId), target);
    }
    entry.snapshot = {
      ...entry.snapshot,
      visibleWatchSets: this.filterVisible(threadId, entry.snapshot.watchSets),
    };
    this.emit(entry);
    return true;
  }

  /** Refresh subscribed buckets when the Host pushes `WATCH_SETS_CHANGED_EVENT`. */
  handleServerChanged(payload?: WatchSetsChangedEvent): void {
    if (this.disposed) return;
    const targetThreadId = payload?.threadId;
    if (targetThreadId) {
      if (!isEligibleWatchSetThread(targetThreadId)) return;
      const entry = this.buckets.get(targetThreadId);
      if (!entry) return;
      if (entry.listeners.size === 0) {
        entry.stale = true;
        return;
      }
      this.refresh(targetThreadId);
      return;
    }
    for (const [threadId, entry] of [...this.buckets.entries()]) {
      if (entry.listeners.size === 0) {
        entry.stale = true;
        continue;
      }
      this.refresh(threadId);
    }
  }

  /** Retire unsubscribed buckets and re-fetch active subscribed buckets after reconnect. */
  handleReconnect(): void {
    if (this.disposed) return;
    for (const [threadId, entry] of [...this.buckets.entries()]) {
      if (entry.listeners.size === 0) {
        entry.abort?.abort();
        this.buckets.delete(threadId);
        continue;
      }
      void this.fetchBucket(threadId);
    }
  }

  /** Refresh currently subscribed buckets when the page returns to visible. */
  handleVisibilityChange(visible = true): void {
    if (this.disposed || !visible) return;
    for (const [threadId, entry] of [...this.buckets.entries()]) {
      if (entry.listeners.size === 0) continue;
      this.refresh(threadId);
    }
  }

  private recordDismissedRevision(key: string, target: WatchSetProgress): void {
    this.dismissedRevisions.delete(key);
    this.dismissedRevisions.set(key, {
      revision: target.revision,
      awaitingDelivery: !isTerminalWatchSet(target),
    });
    while (this.dismissedRevisions.size > MAX_DISMISSED_ENTRIES) {
      const oldest = this.dismissedRevisions.keys().next().value;
      if (oldest === undefined) break;
      this.dismissedRevisions.delete(oldest);
    }
  }

  private filterVisible(
    threadId: string,
    watchSets: readonly WatchSetProgress[],
  ): readonly WatchSetProgress[] {
    return watchSets.filter((ws) => {
      const key = dismissKey(threadId, ws.watchSetId);
      const dismissed = this.dismissedRevisions.get(key);
      if (!dismissed) return true;
      if (!dismissed.awaitingDelivery)
        return !isTerminalWatchSet(ws) || ws.revision > dismissed.revision;
      // Keep a pre-delivery dismissal through normal retries and success only.
      if (
        allMembersCompleted(ws) &&
        (ws.deliveryState === "pendingDelivery" ||
          ws.deliveryState === "inFlight" ||
          ws.deliveryState === "delivered" ||
          ws.deliveryState === "settled" ||
          (ws.deliveryState === "watching" && ws.revision === dismissed.revision))
      )
        return false;
      this.dismissedRevisions.delete(key);
      return true;
    });
  }

  private touchLru(threadId: string, entry: BucketEntry): void {
    this.buckets.delete(threadId);
    this.buckets.set(threadId, entry);
  }

  private pruneBuckets(): void {
    if (this.buckets.size <= MAX_CACHED_BUCKETS) return;
    for (const [threadId, entry] of this.buckets) {
      if (entry.listeners.size === 0) {
        entry.abort?.abort();
        this.buckets.delete(threadId);
        if (this.buckets.size <= MAX_CACHED_BUCKETS) break;
      }
    }
  }

  private entryFor(threadId: string): BucketEntry {
    let entry = this.buckets.get(threadId);
    if (entry) {
      this.touchLru(threadId, entry);
      return entry;
    }
    entry = {
      snapshot: EMPTY_BUCKET,
      listeners: new Set(),
      requestToken: 0,
      inFlight: false,
      pendingRefresh: false,
      stale: false,
    };
    this.buckets.set(threadId, entry);
    this.pruneBuckets();
    return entry;
  }

  private emit(entry: BucketEntry): void {
    for (const listener of entry.listeners) listener();
  }

  private async fetchBucket(threadId: string): Promise<void> {
    const entry = this.entryFor(threadId);
    const token = ++entry.requestToken;
    entry.abort?.abort();
    const controller = new AbortController();
    entry.abort = controller;
    entry.inFlight = true;
    entry.pendingRefresh = false;
    entry.stale = false;

    if (entry.snapshot.watchSets.length === 0 && entry.snapshot.status !== "loading") {
      entry.snapshot = {
        ...entry.snapshot,
        status: "loading",
        error: undefined,
      };
      this.emit(entry);
    }

    try {
      const response = await this.transport.list(
        { hostId: LOCAL_HOST_ID, threadId },
        controller.signal,
      );
      if (
        this.disposed ||
        entry.requestToken !== token ||
        controller.signal.aborted ||
        this.buckets.get(threadId) !== entry ||
        response.hostId !== LOCAL_HOST_ID ||
        response.threadId !== threadId
      ) {
        return;
      }

      const merged = mergeMonotonicWatchSets(entry.snapshot.watchSets, response.watchSets);
      const visible = this.filterVisible(threadId, merged);
      entry.snapshot = {
        status: "ready",
        watchSets: merged,
        visibleWatchSets: visible,
      };
      this.emit(entry);
    } catch (error) {
      if (
        this.disposed ||
        entry.requestToken !== token ||
        controller.signal.aborted ||
        this.buckets.get(threadId) !== entry
      ) {
        return;
      }
      entry.stale = true;
      entry.snapshot = {
        ...entry.snapshot,
        status: entry.snapshot.watchSets.length > 0 ? "ready" : "error",
        error: error instanceof Error ? error.message : String(error),
      };
      this.emit(entry);
    } finally {
      if (entry.requestToken === token) {
        entry.inFlight = false;
        if (entry.pendingRefresh && !this.disposed && this.buckets.get(threadId) === entry) {
          entry.pendingRefresh = false;
          if (entry.listeners.size > 0) {
            void this.fetchBucket(threadId);
          } else {
            entry.stale = true;
          }
        }
      }
    }
  }
}
