import type {
  RelatedSideChatCreateRequest,
  RelatedSideChatCreateResponse,
  RelatedSideChatInterruptRequest,
  RelatedSideChatInterruptResponse,
  RelatedSideChatQuote,
  RelatedSideChatSendRequest,
  RelatedSideChatSendResponse,
  RelatedThreadBodyUnavailableReason,
  RelatedThreadFollowFrame,
  RelatedThreadKind,
  RelatedThreadsChangedEvent,
  RelatedThreadSummary,
  RelatedThreadTarget,
  RelatedThreadTurn,
} from "@codexhost/shared-contracts";
import { relatedThreadAddress } from "./related-threads-address.ts";
import {
  createSideChat,
  deleteSideChat,
  followRelatedThread,
  interruptSideChat,
  isRetryableRelatedThreadReadError,
  listRelatedThreads,
  readRelatedThread,
  RELATED_PARENT_UNAVAILABLE,
  RelatedThreadsApiError,
  sendSideChatMessage,
  type FollowRelatedThreadCallbacks,
} from "./related-threads-api.ts";

export interface PendingSideChatQuote {
  readonly id: string;
  readonly quote: RelatedSideChatQuote;
}

const LOCAL_HOST_ID = "local";
const MAX_CACHED_CATALOGS = 64;
const INITIAL_RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;
const REMOTE_SESSION_PREFIX = "web-remote:";

const NEGATIVE_RECEIVER_CODES = new Set([
  "related-thread/relation-mismatch",
  "related-thread/relation-conflict",
  "related-thread/kind-mismatch",
  "related-thread/ownership-mismatch",
  "related-thread/unsupported-host",
]);

// Pagination can fail even when the viewer is still authorized (for example, a stale cursor).
// Only an explicit denial or failure to verify this target invalidates all of its cached pages.
const RELATED_ACCESS_ERRORS = new Set([
  ...NEGATIVE_RECEIVER_CODES,
  RELATED_PARENT_UNAVAILABLE,
  "related-thread/deleted",
  "related-thread/not-found",
  "related-thread/unavailable",
  "related-thread/ownership-unconfirmed",
  "gateway/access-denied",
  // A generic Host rejection may wrap a denied relation; known transport errors have distinct codes.
  "host/rejected",
]);

function isRelatedAccessError(error: unknown): error is RelatedThreadsApiError {
  if (!(error instanceof RelatedThreadsApiError)) return false;
  const { code } = error;
  return (
    RELATED_ACCESS_ERRORS.has(code) ||
    (code.startsWith("auth/") &&
      code !== "auth/request-too-large" &&
      !isRetryableRelatedThreadReadError(code))
  );
}

export interface ParentCatalogSnapshot {
  /** Successful first-page refreshes, independent of pagination and live summary updates. */
  readonly headRevision: number;
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly items: readonly RelatedThreadSummary[];
  readonly nextCursor: string | null;
  readonly epoch: string | null;
  readonly loadingMore: boolean;
  readonly error?: string;
}

export interface RelatedViewerSnapshot {
  readonly target: RelatedThreadTarget;
  readonly imageRetryGeneration: number;
  /** The last explicit Refresh failed while its verified snapshot stayed readable and no retry was scheduled. */
  readonly manualRefreshFailed?: true;
  readonly status: "loading" | "ready" | "reconnecting" | "unavailable" | "error";
  readonly epoch: string | null;
  readonly summary: RelatedThreadSummary | null;
  readonly turns: readonly RelatedThreadTurn[];
  readonly nextCursor: string | null;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly liveSupported: boolean;
  readonly bodyUnavailableReason?: RelatedThreadBodyUnavailableReason;
  readonly olderErrorMessage?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface RelatedNoticeState {
  readonly id: number;
  readonly message: string;
}

export interface RelatedThreadsTransport {
  /** Without a live transport, follow only performs a one-shot HTTP read. */
  readonly canStream?: () => boolean;
  readonly list: typeof listRelatedThreads;
  readonly read: typeof readRelatedThread;
  readonly follow: (
    request: Parameters<typeof followRelatedThread>[0],
    callbacks: FollowRelatedThreadCallbacks,
  ) => () => void;
  readonly createSideChat?: typeof createSideChat;
  readonly sendSideChat?: typeof sendSideChatMessage;
  readonly deleteSideChat?: typeof deleteSideChat;
  readonly interruptSideChat?: typeof interruptSideChat;
}

const DEFAULT_TRANSPORT: RelatedThreadsTransport = {
  canStream: () => typeof WebSocket !== "undefined",
  list: listRelatedThreads,
  read: readRelatedThread,
  follow: followRelatedThread,
  createSideChat,
  sendSideChat: sendSideChatMessage,
  interruptSideChat,
};

const EMPTY_CATALOG: ParentCatalogSnapshot = {
  headRevision: 0,
  status: "idle",
  items: [],
  nextCursor: null,
  epoch: null,
  loadingMore: false,
};

function catalogKey(parentId: string, kind: RelatedThreadKind): string {
  return `${parentId}\0${kind}`;
}

export function isEligibleLocalParent(parentId: string): boolean {
  return (
    Boolean(parentId) &&
    !parentId.startsWith("draft-") &&
    !parentId.startsWith(REMOTE_SESSION_PREFIX)
  );
}

interface CatalogEntry {
  // Replacing this object invalidates lookups started against the old parent/kind catalog.
  proof: { epoch?: string | null; invalidated?: true };
  snapshot: ParentCatalogSnapshot;
  listeners: Set<() => void>;
  requestToken: number;
  abort?: AbortController;
  inFlightHead?: boolean;
  pendingHeadRefresh?: boolean;
  stale?: boolean;
}

interface ViewerEntry {
  snapshot: RelatedViewerSnapshot;
  loadOlderToken: number;
  snapshotRevision: number;
  reconnectDelayMs: number;
  headRead?: AbortController;
  imageReads: AbortController;
  listeners: Set<() => void>;
  refCount: number;
  stopStream?: () => void;
  streamEnded: boolean;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  disposed: boolean;
}

/** Preserve existing older pages only across overlapping, ordered heads from the same epoch. */
function reconcileViewerHistory(
  previous: RelatedViewerSnapshot,
  frame: Extract<RelatedThreadFollowFrame, { type: "snapshot" }>,
) {
  const { turns, nextCursor, hasOlder } = frame;
  const head = { turns, nextCursor, hasOlder };
  const epochChanged = previous.epoch !== null && previous.epoch !== frame.epoch;
  if (epochChanged || !previous.turns.length) return { ...head, resetHistory: epochChanged };

  const first = turns[0];
  if (!first) return { turns, nextCursor: null, hasOlder: false, resetHistory: true };

  const overlap = previous.turns.findIndex((turn) => turn.id === first.id);
  if (overlap < 0) return { ...head, resetHistory: true };
  const prefix = previous.turns.slice(0, overlap);
  const incomingIds = new Set(turns.map((turn) => turn.id));
  if (prefix.some((turn) => incomingIds.has(turn.id))) return { ...head, resetHistory: true };

  return {
    turns: [...prefix, ...turns],
    nextCursor: previous.nextCursor,
    hasOlder: previous.hasOlder,
    resetHistory: false,
  };
}

/**
 * Private client store for parent-scoped subagents & persistent Side Chats.
 * Never writes into global `sessions.list` or global `subagentCatalog`.
 */
export class RelatedThreadsStore {
  private readonly transport: RelatedThreadsTransport;
  private readonly catalogs = new Map<string, CatalogEntry>();
  private readonly viewers = new Map<string, ViewerEntry>();
  private readonly knownSummaries = new Map<
    string,
    { summary: RelatedThreadSummary; epoch: string | null }
  >();
  private readonly summaryListeners = new Set<() => void>();
  private readonly noticeListeners = new Set<() => void>();
  private readonly sideChatNotices = new Map<string, string>();
  private readonly pendingSideChatQuotes = new Map<string, readonly PendingSideChatQuote[]>();
  private readonly pendingQuoteListeners = new Map<string, Set<() => void>>();
  private notice: RelatedNoticeState | null = null;
  private noticeSeq = 0;
  private noticeTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(transport: RelatedThreadsTransport = DEFAULT_TRANSPORT) {
    this.transport = transport;
  }

  dispose(): void {
    this.disposed = true;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.notice = null;
    this.noticeListeners.clear();
    this.pendingSideChatQuotes.clear();
    for (const listeners of this.pendingQuoteListeners.values()) listeners.clear();
    this.pendingQuoteListeners.clear();
    for (const entry of this.catalogs.values()) {
      entry.abort?.abort();
      entry.listeners.clear();
    }
    this.catalogs.clear();
    for (const viewer of this.viewers.values()) {
      viewer.disposed = true;
      viewer.headRead?.abort();
      viewer.imageReads.abort();
      if (viewer.reconnectTimer) clearTimeout(viewer.reconnectTimer);
      viewer.stopStream?.();
      viewer.listeners.clear();
    }
    this.viewers.clear();
    this.knownSummaries.clear();
    this.summaryListeners.clear();
    this.sideChatNotices.clear();
  }

  getNoticeSnapshot(): RelatedNoticeState | null {
    return this.notice;
  }

  subscribeNotice(listener: () => void): () => void {
    this.noticeListeners.add(listener);
    return () => {
      this.noticeListeners.delete(listener);
    };
  }

  showNotice(message: string, durationMs = 5_000): void {
    if (this.disposed) return;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.notice = { id: ++this.noticeSeq, message };
    for (const listener of this.noticeListeners) listener();
    this.noticeTimer = setTimeout(() => {
      this.dismissNotice();
    }, durationMs);
  }

  dismissNotice(): void {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      delete this.noticeTimer;
    }
    if (this.notice === null) return;
    this.notice = null;
    for (const listener of this.noticeListeners) listener();
  }

  getSideChatFallbackNotice(childId: string): string | undefined {
    return this.sideChatNotices.get(childId);
  }

  dismissSideChatFallbackNotice(childId: string): void {
    this.sideChatNotices.delete(childId);
  }

  /** Queue one cross-pane quote for the parent's New Side Chat composer without overwriting earlier queued quotes. */
  enqueuePendingSideChatQuote(parentId: string, pending: PendingSideChatQuote): void {
    if (this.disposed) return;
    const current = this.pendingSideChatQuotes.get(parentId) ?? [];
    this.pendingSideChatQuotes.set(parentId, [...current, pending]);
    const listeners = this.pendingQuoteListeners.get(parentId);
    if (listeners) {
      for (const listener of listeners) listener();
    }
  }

  getPendingSideChatQuote(parentId: string): PendingSideChatQuote | null {
    return this.pendingSideChatQuotes.get(parentId)?.[0] ?? null;
  }

  /** Atomically claim one queued cross-pane quote so only a single Side Chat composer consumes it. */
  claimPendingSideChatQuote(parentId: string, id: string): boolean {
    const current = this.pendingSideChatQuotes.get(parentId);
    if (!current) return false;
    const next = current.filter((item) => item.id !== id);
    if (next.length === current.length) return false;
    if (next.length === 0) {
      this.pendingSideChatQuotes.delete(parentId);
    } else {
      this.pendingSideChatQuotes.set(parentId, next);
    }
    const listeners = this.pendingQuoteListeners.get(parentId);
    if (listeners) {
      for (const listener of listeners) listener();
    }
    return true;
  }

  subscribePendingSideChatQuote(parentId: string, listener: () => void): () => void {
    let listeners = this.pendingQuoteListeners.get(parentId);
    if (!listeners) {
      listeners = new Set();
      this.pendingQuoteListeners.set(parentId, listeners);
    }
    listeners.add(listener);
    return () => {
      const set = this.pendingQuoteListeners.get(parentId);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) this.pendingQuoteListeners.delete(parentId);
    };
  }

  async createSideChat(
    request: RelatedSideChatCreateRequest,
    signal?: AbortSignal,
  ): Promise<RelatedSideChatCreateResponse> {
    const createFn = this.transport.createSideChat ?? createSideChat;
    const response = await createFn(request, signal);
    if (response.fallbackNotice) {
      this.sideChatNotices.set(response.childId, response.fallbackNotice);
    }
    const entry = this.entryForCatalog(response.parentId, "sidechat");
    const epochChanged =
      (entry.proof.epoch !== undefined && entry.proof.epoch !== response.epoch) ||
      (entry.snapshot.epoch !== null && entry.snapshot.epoch !== response.epoch);
    // Cancel any pre-creation catalog read so a stale response cannot wipe out the new item.
    if (entry.abort) {
      entry.abort.abort();
      delete entry.abort;
    }
    entry.requestToken += 1;
    entry.inFlightHead = false;
    entry.pendingHeadRefresh = false;
    entry.stale = false;
    if (epochChanged) {
      this.invalidateCatalogProof(entry, response.parentId, "sidechat");
      entry.proof = { epoch: response.epoch };
    } else if (entry.proof.invalidated) {
      entry.proof = { epoch: response.epoch };
    } else {
      entry.proof.epoch = response.epoch;
    }
    const existing = epochChanged
      ? []
      : entry.snapshot.items.filter((item) => item.childId !== response.childId);
    entry.snapshot = {
      ...entry.snapshot,
      headRevision: entry.snapshot.headRevision + (epochChanged ? 1 : 0),
      status: "ready",
      epoch: response.epoch,
      items: [response.summary, ...existing],
      ...(epochChanged ? { nextCursor: null, loadingMore: false, error: undefined } : {}),
    };
    this.rememberSummary(response.summary, response.epoch, entry.proof);
    this.emitCatalog(entry);
    this.refreshCatalogCoalesced(response.parentId, "sidechat");
    return response;
  }

  async sendSideChatMessage(
    request: RelatedSideChatSendRequest,
    signal?: AbortSignal,
  ): Promise<RelatedSideChatSendResponse> {
    const sendFn = this.transport.sendSideChat ?? sendSideChatMessage;
    const target: RelatedThreadTarget = {
      hostId: request.hostId,
      parentId: request.parentId,
      childId: request.childId,
      kind: "sidechat",
    };
    const address = relatedThreadAddress(target);
    const viewerBefore = this.viewers.get(address);
    const revisionBefore = viewerBefore?.snapshotRevision;
    const response = await sendFn(request, signal);
    const viewer = this.viewers.get(address);
    if (viewer && !viewer.disposed) {
      const turnAlreadyTerminal =
        response.turnId !== undefined &&
        viewer.snapshot.turns.some(
          (turn) =>
            turn.id === response.turnId &&
            turn.status !== "inProgress" &&
            turn.status !== "running",
        );
      const samePreSendRevision =
        viewerBefore === undefined
          ? viewer.snapshotRevision === 0
          : viewer === viewerBefore && viewer.snapshotRevision === revisionBefore;
      if (
        samePreSendRevision &&
        !turnAlreadyTerminal &&
        viewer.snapshot.summary &&
        viewer.snapshot.summary.status !== "running"
      ) {
        viewer.snapshot = {
          ...viewer.snapshot,
          summary: { ...viewer.snapshot.summary, status: "running" },
        };
        this.emitViewer(viewer);
      }
      if (!viewer.snapshot.liveSupported) {
        void this.refreshViewer(target);
      }
    }
    return response;
  }

  async deleteSideChat(item: RelatedThreadSummary): Promise<void> {
    await (this.transport.deleteSideChat ?? deleteSideChat)(item);
    if (this.disposed) return;
    const { parentId, childId } = item;
    const address = relatedThreadAddress(item);
    this.dismissSideChatFallbackNotice(childId);
    if (this.knownSummaries.delete(address)) {
      for (const listener of this.summaryListeners) listener();
    }
    const viewer = this.viewers.get(address);
    if (viewer && !viewer.disposed) {
      viewer.stopStream?.();
      delete viewer.stopStream;
      viewer.streamEnded = true;
      viewer.snapshot = {
        ...viewer.snapshot,
        status: "unavailable",
        error: "This related Thread was deleted.",
        errorCode: "related-thread/deleted",
        liveSupported: false,
      };
      this.emitViewer(viewer);
    }
    const entry = this.catalogs.get(catalogKey(parentId, "sidechat"));
    if (!entry) return;
    entry.snapshot = {
      ...entry.snapshot,
      items: entry.snapshot.items.filter((row) => row.childId !== childId),
    };
    this.refreshCatalog(parentId, "sidechat");
  }

  async interruptSideChat(
    request: RelatedSideChatInterruptRequest,
    signal?: AbortSignal,
  ): Promise<RelatedSideChatInterruptResponse> {
    const interruptFn = this.transport.interruptSideChat ?? interruptSideChat;
    const response = await interruptFn(request, signal);
    const target: RelatedThreadTarget = {
      hostId: request.hostId,
      parentId: request.parentId,
      childId: request.childId,
      kind: "sidechat",
    };
    const viewer = this.viewers.get(relatedThreadAddress(target));
    if (viewer && !viewer.disposed && !viewer.snapshot.liveSupported) {
      void this.refreshViewer(target);
    }
    return response;
  }

  /** Refresh subscribed catalogs and restart live viewer streams after Host reconnects. */
  handleReconnect(): void {
    if (this.disposed) return;
    for (const [key, entry] of this.catalogs) {
      if (entry.listeners.size === 0) {
        this.retireCatalog(key, entry);
        continue;
      }
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const parentId = key.slice(0, sep);
      const kind = key.slice(sep + 1) as RelatedThreadKind;
      void this.fetchCatalogPage(parentId, kind, null, false);
    }
    for (const viewer of this.viewers.values()) {
      if (viewer.disposed || viewer.refCount <= 0 || !viewer.stopStream || viewer.streamEnded)
        continue;
      viewer.loadOlderToken += 1;
      if (viewer.snapshot.loadingOlder) {
        viewer.snapshot = { ...viewer.snapshot, loadingOlder: false };
        this.emitViewer(viewer);
      }
      this.startViewerStream(viewer);
    }
  }

  /** Refresh subscribed catalogs when Host reports related-thread creations or lifecycle changes. */
  handleServerChanged(payload?: RelatedThreadsChangedEvent): void {
    if (this.disposed) return;
    const targetParent = payload?.parentId;
    const targetKind = payload?.kind;
    for (const [key, entry] of this.catalogs) {
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const parentId = key.slice(0, sep);
      const kind = key.slice(sep + 1) as RelatedThreadKind;
      if (targetParent && parentId !== targetParent) continue;
      if (targetKind && kind !== targetKind) continue;
      if (entry.listeners.size === 0) {
        entry.stale = true;
        continue;
      }
      this.refreshCatalogCoalesced(parentId, kind);
    }
  }

  private refreshCatalogCoalesced(parentId: string, kind: RelatedThreadKind): void {
    if (this.disposed || !isEligibleLocalParent(parentId)) return;
    const entry = this.entryForCatalog(parentId, kind);
    if (entry.inFlightHead) {
      entry.pendingHeadRefresh = true;
      return;
    }
    void this.fetchCatalogPage(parentId, kind, null, false);
  }

  private retireCatalog(key: string, entry: CatalogEntry): void {
    entry.abort?.abort();
    this.catalogs.delete(key);
    this.forgetCatalogSummaries(key);
  }

  private pruneCatalogs(): void {
    if (this.catalogs.size <= MAX_CACHED_CATALOGS) return;
    for (const [key, entry] of this.catalogs) {
      if (entry.listeners.size === 0) {
        this.retireCatalog(key, entry);
        if (this.catalogs.size <= MAX_CACHED_CATALOGS) break;
      }
    }
  }

  private entryForCatalog(parentId: string, kind: RelatedThreadKind): CatalogEntry {
    const key = catalogKey(parentId, kind);
    let entry = this.catalogs.get(key);
    if (!entry) {
      entry = {
        proof: {},
        snapshot: EMPTY_CATALOG,
        listeners: new Set(),
        requestToken: 0,
      };
      this.catalogs.set(key, entry);
      this.pruneCatalogs();
    }
    return entry;
  }

  private emitCatalog(entry: CatalogEntry): void {
    for (const listener of entry.listeners) listener();
  }

  private invalidateCatalogProof(
    entry: CatalogEntry,
    parentId: string,
    kind: RelatedThreadKind,
  ): void {
    if (entry.proof.invalidated) return;
    entry.proof = { ...entry.proof, invalidated: true };
    entry.snapshot = {
      ...EMPTY_CATALOG,
      status: "loading",
      headRevision: entry.snapshot.headRevision,
    };
    this.forgetCatalogSummaries(catalogKey(parentId, kind));
  }

  private forgetCatalogSummaries(key: string, keepEpoch?: string | null): void {
    let removed = false;
    for (const [address, { summary, epoch }] of this.knownSummaries) {
      if (
        epoch !== keepEpoch &&
        summary.hostId === LOCAL_HOST_ID &&
        catalogKey(summary.parentId, summary.kind) === key
      ) {
        this.knownSummaries.delete(address);
        removed = true;
      }
    }
    if (removed) for (const listener of this.summaryListeners) listener();
  }

  private rememberSummary(
    summary: RelatedThreadSummary,
    epoch: string | null,
    proof: CatalogEntry["proof"],
  ): boolean {
    const catalog = this.catalogs.get(catalogKey(summary.parentId, summary.kind));
    if (
      catalog?.proof !== proof ||
      proof.invalidated ||
      (proof.epoch !== undefined && proof.epoch !== epoch)
    )
      return false;
    const address = relatedThreadAddress({
      hostId: summary.hostId,
      parentId: summary.parentId,
      childId: summary.childId,
      kind: summary.kind,
    });
    this.knownSummaries.set(address, { summary, epoch });
    const idx = catalog.snapshot.items.findIndex((item) => item.childId === summary.childId);
    if (idx >= 0) {
      const prev = catalog.snapshot.items[idx]!;
      if (prev.status !== summary.status || prev.title !== summary.title) {
        const nextItems = [...catalog.snapshot.items];
        nextItems[idx] = summary;
        catalog.snapshot = { ...catalog.snapshot, items: nextItems };
        this.emitCatalog(catalog);
      }
    }
    for (const listener of this.summaryListeners) listener();
    return true;
  }

  getKnownSummary(address: string): RelatedThreadSummary | undefined {
    return this.knownSummaries.get(address)?.summary;
  }

  subscribeKnownSummaries(listener: () => void): () => void {
    this.summaryListeners.add(listener);
    return () => {
      this.summaryListeners.delete(listener);
    };
  }

  getCatalogSnapshot(parentId: string, kind: RelatedThreadKind): ParentCatalogSnapshot {
    if (!isEligibleLocalParent(parentId)) return EMPTY_CATALOG;
    return this.catalogs.get(catalogKey(parentId, kind))?.snapshot ?? EMPTY_CATALOG;
  }

  subscribeCatalog(parentId: string, kind: RelatedThreadKind, listener: () => void): () => void {
    if (!isEligibleLocalParent(parentId)) return () => {};
    const entry = this.entryForCatalog(parentId, kind);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  findVerifiedChild(
    parentId: string,
    kind: RelatedThreadKind,
    childId: string,
  ): RelatedThreadSummary | undefined {
    const snap = this.getCatalogSnapshot(parentId, kind);
    const fromCatalog = snap.items.find((item) => item.childId === childId);
    if (fromCatalog) return fromCatalog;
    return this.getKnownSummary(
      relatedThreadAddress({ hostId: LOCAL_HOST_ID, parentId, childId, kind }),
    );
  }

  ensureLoaded(parentId: string, kind: RelatedThreadKind): void {
    if (this.disposed || !isEligibleLocalParent(parentId)) return;
    const entry = this.entryForCatalog(parentId, kind);
    if (entry.inFlightHead) return;
    if (!entry.stale && entry.snapshot.status !== "idle" && entry.snapshot.status !== "error") {
      return;
    }
    void this.fetchCatalogPage(parentId, kind, null, false);
  }

  /**
   * Coalesced catalog load/refresh for inline `CollabToolRow` mounts: skips when a head refresh is
   * already in flight or when every referenced receiver is already verified in the catalog.
   */
  ensureCatalogForReceivers(parentId: string, receiverIds: readonly string[]): void {
    if (this.disposed || !isEligibleLocalParent(parentId)) return;
    const entry = this.entryForCatalog(parentId, "subagent");
    if (entry.inFlightHead) return;
    if (entry.stale || entry.snapshot.status === "idle" || entry.snapshot.status === "error") {
      void this.fetchCatalogPage(parentId, "subagent", null, false);
      return;
    }
    if (receiverIds.some((id) => !this.findVerifiedChild(parentId, "subagent", id))) {
      void this.fetchCatalogPage(parentId, "subagent", null, false);
    }
  }

  refreshCatalog(parentId: string, kind?: RelatedThreadKind): void {
    if (this.disposed || !isEligibleLocalParent(parentId)) return;
    const kinds: RelatedThreadKind[] = kind ? [kind] : ["subagent", "sidechat"];
    for (const k of kinds) {
      void this.fetchCatalogPage(parentId, k, null, false);
    }
  }

  loadMoreCatalog(parentId: string, kind: RelatedThreadKind): void {
    if (this.disposed || !isEligibleLocalParent(parentId)) return;
    const entry = this.catalogs.get(catalogKey(parentId, kind));
    if (!entry || entry.snapshot.loadingMore || !entry.snapshot.nextCursor) return;
    void this.fetchCatalogPage(parentId, kind, entry.snapshot.nextCursor, true);
  }

  private async fetchCatalogPage(
    parentId: string,
    kind: RelatedThreadKind,
    cursor: string | null,
    append: boolean,
  ): Promise<void> {
    const entry = this.entryForCatalog(parentId, kind);
    const token = ++entry.requestToken;
    entry.abort?.abort();
    const controller = new AbortController();
    entry.abort = controller;
    if (!append) {
      entry.inFlightHead = true;
      entry.pendingHeadRefresh = false;
      entry.stale = false;
    }

    entry.snapshot = append
      ? { ...entry.snapshot, loadingMore: true, error: undefined }
      : {
          ...entry.snapshot,
          status: entry.snapshot.items.length > 0 ? "ready" : "loading",
          // A retained cursor belongs to the previous head and must not preempt this refresh.
          nextCursor: null,
          loadingMore: false,
          error: undefined,
        };
    this.emitCatalog(entry);

    try {
      const response = await this.transport.list(
        {
          hostId: LOCAL_HOST_ID,
          parentId,
          kind,
          ...(cursor ? { cursor } : {}),
        },
        controller.signal,
      );
      if (
        this.disposed ||
        entry.requestToken !== token ||
        controller.signal.aborted ||
        this.catalogs.get(catalogKey(parentId, kind)) !== entry
      )
        return;
      if (
        response.hostId !== LOCAL_HOST_ID ||
        response.parentId !== parentId ||
        response.kind !== kind ||
        response.items.some(
          (item) =>
            item.hostId !== LOCAL_HOST_ID || item.parentId !== parentId || item.kind !== kind,
        )
      ) {
        throw new Error("Related catalog response does not match its requested scope.");
      }
      const epochChanged =
        (entry.proof.epoch !== undefined && entry.proof.epoch !== response.epoch) ||
        (entry.snapshot.epoch !== null && entry.snapshot.epoch !== response.epoch);
      if (epochChanged) {
        this.invalidateCatalogProof(entry, parentId, kind);
        if (append) return this.fetchCatalogPage(parentId, kind, null, false);
      }
      const renewWatches =
        entry.proof.invalidated &&
        (entry.proof.epoch === undefined || entry.proof.epoch === response.epoch);
      if (entry.proof.invalidated) {
        // A read started during revocation must never inherit the new first-page proof.
        entry.proof = { epoch: response.epoch };
      } else {
        if (entry.proof.epoch === undefined) {
          // Direct reads can precede the first catalog. Preserve matching proofs, not older epochs.
          this.forgetCatalogSummaries(catalogKey(parentId, kind), response.epoch);
        }
        entry.proof.epoch = response.epoch;
      }
      const merged = append
        ? [
            ...entry.snapshot.items,
            ...response.items.filter(
              (item) => !entry.snapshot.items.some((prev) => prev.childId === item.childId),
            ),
          ]
        : response.items;
      entry.snapshot = {
        headRevision: entry.snapshot.headRevision + (append ? 0 : 1),
        status: "ready",
        items: merged,
        nextCursor: response.nextCursor,
        epoch: response.epoch,
        loadingMore: false,
      };
      for (const item of response.items) this.rememberSummary(item, response.epoch, entry.proof);
      if (renewWatches && this.transport.canStream?.() !== false) {
        // Same-epoch frames carry no generation. Only a new live producer can restore updates.
        for (const viewer of this.viewers.values()) {
          if (
            viewer.snapshot.target.hostId === LOCAL_HOST_ID &&
            viewer.snapshot.target.parentId === parentId &&
            viewer.snapshot.target.kind === kind &&
            viewer.stopStream &&
            !viewer.streamEnded
          )
            this.startViewerStream(viewer);
        }
      }
      this.emitCatalog(entry);
    } catch (error) {
      if (this.disposed || entry.requestToken !== token || controller.signal.aborted) return;
      const stale =
        error instanceof RelatedThreadsApiError && error.code === "related-thread/stale-epoch";
      if (
        stale ||
        (isRelatedAccessError(error) && (!append || error.code === RELATED_PARENT_UNAVAILABLE))
      ) {
        this.invalidateCatalogProof(entry, parentId, kind);
        if (stale && append) return this.fetchCatalogPage(parentId, kind, null, false);
      }
      entry.snapshot = {
        ...entry.snapshot,
        status: entry.snapshot.items.length > 0 ? "ready" : "error",
        loadingMore: false,
        error: error instanceof Error ? error.message : String(error),
      };
      this.emitCatalog(entry);
    } finally {
      if (!append && entry.requestToken === token) {
        entry.inFlightHead = false;
        if (entry.pendingHeadRefresh && !this.disposed) {
          entry.pendingHeadRefresh = false;
          if (entry.listeners.size > 0) void this.fetchCatalogPage(parentId, kind, null, false);
          else entry.stale = true;
        }
      }
    }
  }

  async verifyReceiverOnDemand(
    parentId: string,
    childId: string,
  ): Promise<RelatedThreadSummary | null> {
    const cached = this.findVerifiedChild(parentId, "subagent", childId);
    if (cached) return cached;
    if (!isEligibleLocalParent(parentId) || !childId || childId === parentId) return null;
    const catalog = this.entryForCatalog(parentId, "subagent");
    const proof = catalog.proof;
    const stale = () =>
      new RelatedThreadsApiError("The receiver catalog changed.", "related-thread/stale-epoch");
    const assertCurrent = () => {
      if (
        this.disposed ||
        this.catalogs.get(catalogKey(parentId, "subagent")) !== catalog ||
        catalog.proof !== proof ||
        proof.invalidated
      )
        throw stale();
    };
    assertCurrent();
    try {
      const res = await this.transport.read({
        hostId: LOCAL_HOST_ID,
        parentId,
        childId,
        kind: "subagent",
        limit: 1,
      });
      assertCurrent();
      if (
        res.summary.hostId !== LOCAL_HOST_ID ||
        res.summary.parentId !== parentId ||
        res.summary.kind !== "subagent" ||
        res.summary.childId !== childId
      )
        throw stale();
      if (!this.rememberSummary(res.summary, res.epoch, proof)) throw stale();
      return res.summary;
    } catch (error) {
      assertCurrent();
      // Only a confirmed negative belongs in the card's checked-ID cache. An offline Host,
      // failed read or indeterminate ownership may resolve on the next catalog refresh.
      if (error instanceof RelatedThreadsApiError && NEGATIVE_RECEIVER_CODES.has(error.code)) {
        return null;
      }
      throw error;
    }
  }

  getViewerSnapshot(
    target: RelatedThreadTarget,
    initial?: RelatedViewerSnapshot,
  ): RelatedViewerSnapshot {
    const address = relatedThreadAddress(target);
    const existing = this.viewers.get(address);
    if (existing) return existing.snapshot;
    return (
      initial ?? {
        target,
        imageRetryGeneration: 0,
        status: "loading",
        epoch: null,
        summary: this.getKnownSummary(address) ?? null,
        turns: [],
        nextCursor: null,
        hasOlder: false,
        loadingOlder: false,
        liveSupported: false,
      }
    );
  }

  subscribeViewer(target: RelatedThreadTarget, listener: () => void): () => void {
    const address = relatedThreadAddress(target);
    let entry = this.viewers.get(address);
    if (!entry) {
      entry = {
        snapshot: this.getViewerSnapshot(target),
        imageReads: new AbortController(),
        loadOlderToken: 0,
        snapshotRevision: 0,
        reconnectDelayMs: INITIAL_RECONNECT_MS,
        streamEnded: false,
        listeners: new Set(),
        refCount: 0,
        disposed: false,
      };
      this.viewers.set(address, entry);
    }
    entry.listeners.add(listener);
    entry.refCount += 1;
    if (entry.refCount === 1) {
      this.startViewerStream(entry);
    }
    return () => {
      const current = this.viewers.get(address);
      if (!current) return;
      current.listeners.delete(listener);
      current.refCount = Math.max(0, current.refCount - 1);
      if (current.refCount === 0) {
        current.disposed = true;
        current.headRead?.abort();
        current.imageReads.abort();
        current.loadOlderToken += 1;
        if (current.reconnectTimer) clearTimeout(current.reconnectTimer);
        current.stopStream?.();
        this.viewers.delete(address);
      }
    };
  }

  private emitViewer(entry: ViewerEntry): void {
    for (const listener of entry.listeners) listener();
  }

  private clearViewerReconnect(entry: ViewerEntry): void {
    if (entry.reconnectTimer !== undefined) {
      clearTimeout(entry.reconnectTimer);
      delete entry.reconnectTimer;
    }
  }

  private scheduleViewerReconnect(entry: ViewerEntry): void {
    if (
      this.disposed ||
      entry.disposed ||
      entry.refCount === 0 ||
      entry.streamEnded ||
      entry.reconnectTimer !== undefined
    )
      return;
    const delay = entry.reconnectDelayMs;
    entry.reconnectDelayMs = Math.min(delay * 2, MAX_RECONNECT_MS);
    entry.reconnectTimer = setTimeout(() => {
      delete entry.reconnectTimer;
      this.startViewerStream(entry);
    }, delay);
  }

  private hasVerifiedHead(entry: ViewerEntry): boolean {
    // A cached catalog summary is not a verified head, and an epoch reset clears the old head.
    return entry.snapshotRevision > 0 && entry.snapshot.summary !== null;
  }

  private clearViewerHistory(entry: ViewerEntry): void {
    entry.loadOlderToken += 1;
    entry.headRead?.abort();
    delete entry.headRead;
    entry.snapshot = {
      ...entry.snapshot,
      turns: [],
      nextCursor: null,
      hasOlder: false,
      loadingOlder: false,
      olderErrorMessage: undefined,
      manualRefreshFailed: undefined,
      liveSupported: false,
    };
  }

  private handleViewerAccessFailure(entry: ViewerEntry, error: unknown): boolean {
    if (!isRelatedAccessError(error)) return false;
    this.viewerReadFailed(entry, error.code, error.message);
    return true;
  }

  /** A verified auxiliary history read can revoke access, but only for its own target and epoch. */
  noteAuxiliaryHistoryReadFailure(
    target: RelatedThreadTarget,
    epoch: string | null,
    error: unknown,
  ): void {
    const entry = this.viewers.get(relatedThreadAddress(target));
    if (this.disposed || !entry || entry.disposed || entry.snapshot.epoch !== epoch) return;
    if (error instanceof RelatedThreadsApiError && error.code === "related-thread/stale-epoch") {
      this.reverifyAfterPageEpochChange(entry);
    } else {
      this.handleViewerAccessFailure(entry, error);
    }
  }

  noteAuxiliaryHistoryEpochChanged(target: RelatedThreadTarget, epoch: string | null): void {
    const entry = this.viewers.get(relatedThreadAddress(target));
    if (this.disposed || !entry || entry.disposed || entry.snapshot.epoch !== epoch) return;
    this.reverifyAfterPageEpochChange(entry);
  }

  private hideHistoryWithUnknownBoundary(entry: ViewerEntry, reverify = true): void {
    // A summary-only result is not permission to reopen a viewer already denied outright.
    if (entry.snapshot.status === "unavailable") return;
    this.clearViewerHistory(entry);
    entry.stopStream?.();
    delete entry.stopStream;
    entry.snapshot = {
      ...entry.snapshot,
      status: "ready",
      bodyUnavailableReason: "unknown-inherited-boundary",
      errorCode: undefined,
      errorMessage: undefined,
    };
    this.emitViewer(entry);
    if (reverify) this.scheduleViewerReconnect(entry);
  }

  noteAuxiliaryHistoryBoundaryUnavailable(target: RelatedThreadTarget, epoch: string | null): void {
    const entry = this.viewers.get(relatedThreadAddress(target));
    if (this.disposed || !entry || entry.disposed || entry.snapshot.epoch !== epoch) return;
    this.hideHistoryWithUnknownBoundary(entry);
  }

  private reverifyAfterPageEpochChange(entry: ViewerEntry): void {
    if (entry.snapshot.status === "unavailable" || !this.hasVerifiedHead(entry)) return;
    const staticHead = entry.streamEnded || this.transport.canStream?.() === false;
    this.clearViewerHistory(entry);
    entry.stopStream?.();
    delete entry.stopStream;
    entry.snapshot = {
      ...entry.snapshot,
      status: staticHead ? "loading" : "reconnecting",
      epoch: null,
      summary: null,
      bodyUnavailableReason: undefined,
      errorCode: "related-thread/stale-epoch",
      errorMessage: undefined,
    };
    this.emitViewer(entry);
    // An ended/HTTP-only viewer has no live producer to replace the invalidated head.
    if (staticHead) void this.readViewerHead(entry, "static-recovery");
    else this.scheduleViewerReconnect(entry);
  }

  private viewerReadFailed(
    entry: ViewerEntry,
    code: string,
    message: string,
    source: "read" | "manual" | "open-stream" | "static-recovery" = "read",
  ): void {
    if (isRetryableRelatedThreadReadError(code)) {
      // A failed re-verification cannot re-open a viewer whose last authoritative result was denial.
      const verified = this.hasVerifiedHead(entry);
      const staticManual =
        source === "manual" && verified && this.transport.canStream?.() === false;
      const willRetry =
        !staticManual && source !== "static-recovery" && !entry.streamEnded && !!entry.stopStream;
      if (entry.snapshot.status !== "unavailable") {
        const retrying = willRetry || entry.reconnectTimer !== undefined;
        const status = !verified ? "error" : retrying ? "reconnecting" : "ready";
        entry.snapshot = {
          ...entry.snapshot,
          status,
          ...(source === "manual" && status === "ready" ? { manualRefreshFailed: true } : {}),
          errorCode: code,
          errorMessage: message,
        };
        this.emitViewer(entry);
      }
      if (willRetry) this.scheduleViewerReconnect(entry);
      return;
    }

    // Keep a valid watch for unarchive, but never keep the body or a page read across lost access.
    const parentUnavailable = code === RELATED_PARENT_UNAVAILABLE;
    if (!parentUnavailable || source === "open-stream") this.clearViewerReconnect(entry);
    if (!parentUnavailable) {
      entry.stopStream?.();
      delete entry.stopStream;
    }
    this.clearViewerHistory(entry);
    entry.snapshot = {
      ...entry.snapshot,
      status: "unavailable",
      errorCode: code,
      errorMessage: message,
    };
    this.emitViewer(entry);
    if (parentUnavailable && (source === "read" || source === "manual"))
      this.scheduleViewerReconnect(entry);
  }

  private startViewerStream(entry: ViewerEntry): void {
    if (this.disposed || entry.disposed || entry.refCount === 0) return;
    entry.stopStream?.();
    this.clearViewerReconnect(entry);
    entry.streamEnded = false;
    const { target } = entry.snapshot;
    const scope = catalogKey(target.parentId, target.kind);
    let proof = this.entryForCatalog(target.parentId, target.kind).proof;
    let observedEpoch = proof.epoch;
    let disconnected = false;
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    entry.stopStream = () => {
      if (stopped) return;
      stopped = true;
      unsubscribe?.();
    };
    const active = () => !stopped && !this.disposed && !entry.disposed;
    unsubscribe = this.transport.follow(
      {
        hostId: target.hostId,
        parentId: target.parentId,
        childId: target.childId,
        kind: target.kind,
      },
      {
        onFrame: (frame: RelatedThreadFollowFrame) => {
          if (!active()) return;
          if (frame.type === "snapshot") {
            entry.snapshotRevision += 1;
            // A one-shot fallback keeps history visible, but does not mean mux recovered.
            if (!disconnected) {
              this.clearViewerReconnect(entry);
              entry.reconnectDelayMs = INITIAL_RECONNECT_MS;
            }
            // An ongoing watch may cross into the newly verified epoch. An old same-epoch
            // projection must not restore a catalog generation which has since been revoked.
            const currentProof = this.catalogs.get(scope)?.proof;
            if (
              currentProof &&
              !currentProof.invalidated &&
              currentProof !== proof &&
              currentProof.epoch === frame.epoch &&
              observedEpoch !== undefined &&
              observedEpoch !== frame.epoch
            ) {
              proof = currentProof;
            }
            if (this.rememberSummary(frame.summary, frame.epoch, proof))
              observedEpoch = frame.epoch;
            const { resetHistory, ...history } = reconcileViewerHistory(entry.snapshot, frame);
            if (resetHistory) entry.loadOlderToken += 1;
            entry.snapshot = {
              target,
              imageRetryGeneration: entry.snapshot.imageRetryGeneration,
              status: "ready",
              epoch: frame.epoch,
              summary: frame.summary,
              ...history,
              loadingOlder: !resetHistory && entry.snapshot.loadingOlder,
              liveSupported: frame.liveSupported,
              ...(!resetHistory && entry.snapshot.olderErrorMessage
                ? { olderErrorMessage: entry.snapshot.olderErrorMessage }
                : {}),
              ...(frame.bodyUnavailableReason
                ? { bodyUnavailableReason: frame.bodyUnavailableReason }
                : {}),
            };
            this.emitViewer(entry);
          } else if (frame.type === "status") {
            if (frame.state === "unavailable") {
              this.viewerReadFailed(
                entry,
                "related-thread/unavailable",
                frame.reason ?? "",
                "open-stream",
              );
              return;
            }
            entry.snapshot = {
              ...entry.snapshot,
              status: frame.state === "online" ? "ready" : frame.state,
              ...(frame.reason ? { errorMessage: frame.reason } : {}),
            };
            this.emitViewer(entry);
            if (frame.state === "reconnecting") this.scheduleViewerReconnect(entry);
            else this.clearViewerReconnect(entry);
          } else if (frame.type === "unavailable") {
            this.viewerReadFailed(entry, frame.code, frame.message, "open-stream");
          }
        },
        onClose: (reason) => {
          if (!active()) return;
          if (reason === "end") {
            entry.streamEnded = true;
            this.clearViewerReconnect(entry);
            const { status, liveSupported } = entry.snapshot;
            const settled =
              status === "unavailable" || status === "error"
                ? status
                : this.hasVerifiedHead(entry)
                  ? "ready"
                  : "error";
            if (status !== settled || liveSupported) {
              entry.snapshot = { ...entry.snapshot, status: settled, liveSupported: false };
              this.emitViewer(entry);
            }
            return;
          }
          disconnected = true;
          if (entry.snapshot.status !== "unavailable") {
            entry.snapshot = { ...entry.snapshot, status: "reconnecting", liveSupported: false };
            this.emitViewer(entry);
          }
          this.scheduleViewerReconnect(entry);
        },
        onError: (code, message) => {
          if (!active()) return;
          // A mux error reports closure first; the error, rather than a clean end, decides retry.
          entry.streamEnded = false;
          this.viewerReadFailed(entry, code, message);
        },
      },
    );
    // A synchronous follow callback may already have denied the target or unmounted the viewer.
    if (stopped) unsubscribe();
  }

  /** Retire auxiliary reads when a new authoritative manual head starts, even if it later fails. */
  imageHistorySignal(target: RelatedThreadTarget): AbortSignal {
    const entry = this.viewers.get(relatedThreadAddress(target));
    return entry && !entry.headRead ? entry.imageReads.signal : AbortSignal.abort();
  }

  async refreshViewer(target: RelatedThreadTarget): Promise<void> {
    const address = relatedThreadAddress(target);
    const entry = this.viewers.get(address);
    if (entry) await this.readViewerHead(entry, "manual");
  }

  private async readViewerHead(
    entry: ViewerEntry,
    mode: "manual" | "static-recovery",
  ): Promise<void> {
    if (this.disposed || entry.disposed || entry.headRead) return;
    const { target } = entry.snapshot;
    const proof = this.entryForCatalog(target.parentId, target.kind).proof;
    const reqToken = ++entry.loadOlderToken;
    const controller = new AbortController();
    entry.headRead = controller;
    if (mode === "manual") {
      entry.imageReads.abort();
      entry.imageReads = new AbortController();
    }
    const revision = entry.snapshotRevision;
    if (entry.snapshot.loadingOlder) {
      entry.snapshot = { ...entry.snapshot, loadingOlder: false };
      this.emitViewer(entry);
    }
    const isCurrent = () =>
      !this.disposed &&
      !entry.disposed &&
      entry.loadOlderToken === reqToken &&
      entry.snapshotRevision === revision;
    try {
      const res = await this.transport.read(
        {
          hostId: target.hostId,
          parentId: target.parentId,
          childId: target.childId,
          kind: target.kind,
        },
        controller.signal,
      );
      if (!isCurrent()) return;
      // Reads and follow projections have no common sequence number. Retire the old producer
      // before publishing the verified head; the replacement may still report genuine rollbacks.
      const renewFollow =
        mode === "manual" && !entry.streamEnded && this.transport.canStream?.() !== false;
      entry.stopStream?.();
      this.clearViewerReconnect(entry);
      entry.snapshotRevision += 1;
      this.rememberSummary(res.summary, res.epoch, proof);
      entry.snapshot = {
        target,
        // Publish the retry with the refreshed URLs, never before the read completes.
        imageRetryGeneration: entry.snapshot.imageRetryGeneration + (mode === "manual" ? 1 : 0),
        status: "ready",
        epoch: res.epoch,
        summary: res.summary,
        turns: res.turns,
        nextCursor: res.nextCursor,
        hasOlder: res.hasOlder,
        loadingOlder: false,
        liveSupported: renewFollow && res.liveSupported,
        ...(res.bodyUnavailableReason ? { bodyUnavailableReason: res.bodyUnavailableReason } : {}),
      };
      if (res.bodyUnavailableReason === "unknown-inherited-boundary") {
        this.hideHistoryWithUnknownBoundary(entry, renewFollow);
        return;
      }
      this.emitViewer(entry);
      if (renewFollow) this.startViewerStream(entry);
    } catch (error) {
      if (!isCurrent()) return;
      const code =
        error instanceof RelatedThreadsApiError
          ? error.code
          : error instanceof TypeError
            ? "related-thread/stream-unavailable"
            : "related-thread/unavailable";
      this.viewerReadFailed(
        entry,
        code,
        error instanceof Error ? error.message : String(error),
        mode,
      );
    } finally {
      if (entry.headRead === controller) delete entry.headRead;
    }
  }

  async loadOlderTurns(target: RelatedThreadTarget): Promise<void> {
    const address = relatedThreadAddress(target);
    const entry = this.viewers.get(address);
    if (
      !entry ||
      entry.disposed ||
      entry.headRead ||
      entry.snapshot.loadingOlder ||
      !entry.snapshot.nextCursor
    ) {
      return;
    }
    const { nextCursor: cursor, epoch } = entry.snapshot;
    const reqToken = ++entry.loadOlderToken;
    const isCurrent = () =>
      !this.disposed &&
      !entry.disposed &&
      entry.loadOlderToken === reqToken &&
      entry.snapshot.epoch === epoch;
    entry.snapshot = { ...entry.snapshot, loadingOlder: true, olderErrorMessage: undefined };
    this.emitViewer(entry);
    try {
      const res = await this.transport.read({
        hostId: target.hostId,
        parentId: target.parentId,
        childId: target.childId,
        kind: target.kind,
        cursor,
      });
      if (!isCurrent()) return;
      if (res.epoch !== epoch) {
        this.reverifyAfterPageEpochChange(entry);
        return;
      }
      if (res.bodyUnavailableReason === "unknown-inherited-boundary") {
        this.hideHistoryWithUnknownBoundary(entry);
        return;
      }
      const loaded = entry.snapshot.turns;
      const existingIds = new Set(loaded.map((turn) => turn.id));
      const older = res.turns.filter((turn) => !existingIds.has(turn.id));
      entry.snapshot = {
        ...entry.snapshot,
        turns: [...older, ...loaded],
        nextCursor: res.nextCursor,
        hasOlder: res.hasOlder,
        loadingOlder: false,
      };
      this.emitViewer(entry);
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof RelatedThreadsApiError && error.code === "related-thread/stale-epoch") {
        this.reverifyAfterPageEpochChange(entry);
        return;
      }
      if (this.handleViewerAccessFailure(entry, error)) return;
      entry.snapshot = {
        ...entry.snapshot,
        loadingOlder: false,
        olderErrorMessage: error instanceof Error ? error.message : String(error),
      };
      this.emitViewer(entry);
    }
  }
}
