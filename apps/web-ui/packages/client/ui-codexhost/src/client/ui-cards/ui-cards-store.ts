import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { UiCardRecord, UiCardSpecState, UiCardSubmission } from "@codexhost/shared-contracts";
import {
  buildUiCardAssetUrl,
  dismissUiCard,
  getUiCard,
  listUiCards,
  submitUiCard,
  type UiCardsChangedEventPayload,
} from "./ui-cards-api.ts";

export { buildUiCardAssetUrl };

export type UiCardLoadStatus = "idle" | "loading" | "ready" | "error";

export interface UiCardEntrySnapshot {
  readonly status: UiCardLoadStatus;
  readonly card: UiCardRecord | null;
  readonly submitting: boolean;
  readonly error?: string | undefined;
}

export interface UiCardScopeSnapshot {
  readonly status: UiCardLoadStatus;
  readonly cards: readonly UiCardRecord[];
  readonly error?: string | undefined;
}

export interface OffscreenPendingCard {
  readonly cardId: string;
  readonly title: string;
  readonly scrollIntoView: (() => void) | undefined;
}

export interface UiCardDecideDraft {
  readonly kind: "decide";
  readonly selectedOptionId?: string | undefined;
  readonly note: string;
}

export interface UiCardSpecDraft {
  readonly kind: "spec";
  readonly state: UiCardSpecState;
}

export interface UiCardHtmlDraft {
  readonly kind: "html";
  readonly state: unknown;
}

export type UiCardDraft = UiCardDecideDraft | UiCardSpecDraft | UiCardHtmlDraft;

export interface UiCardsTransport {
  readonly list: typeof listUiCards;
  readonly get: typeof getUiCard;
  readonly submit: typeof submitUiCard;
  readonly dismiss: typeof dismissUiCard;
}

const DEFAULT_TRANSPORT: UiCardsTransport = {
  list: listUiCards,
  get: getUiCard,
  submit: submitUiCard,
  dismiss: dismissUiCard,
};

const EMPTY_CARD_ENTRY: UiCardEntrySnapshot = Object.freeze({
  status: "idle",
  card: null,
  submitting: false,
});

const EMPTY_SCOPE_SNAPSHOT: UiCardScopeSnapshot = Object.freeze({
  status: "idle",
  cards: Object.freeze([]),
});

const EMPTY_OFFSCREEN_PENDING: readonly OffscreenPendingCard[] = Object.freeze([]);

const MAX_CACHED_CARDS = 256;
const MAX_CACHED_SCOPES = 64;
const PENDING_REVEAL_TTL_MS = 3_000;

const REMOTE_SESSION_PREFIX = "web-remote:";
const REMOTE_GROUP_PREFIX = "remote:";

function normalizeRemoteHostId(hostId: string | undefined): string | undefined {
  const trimmed = hostId?.trim();
  if (!trimmed || trimmed === "local") return undefined;
  return trimmed;
}

function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function normalizeScopedCardId(kind: "thread" | "room", id: string, hostId?: string): string {
  const remoteHostId = normalizeRemoteHostId(hostId);
  if (!remoteHostId) return id;
  if (kind === "thread") {
    if (id.startsWith(REMOTE_SESSION_PREFIX)) return id;
    return `${REMOTE_SESSION_PREFIX}${encodeBase64UrlUtf8(JSON.stringify([remoteHostId, id]))}`;
  }
  if (id.startsWith(REMOTE_GROUP_PREFIX)) return id;
  return `${REMOTE_GROUP_PREFIX}${encodeBase64UrlUtf8(JSON.stringify([remoteHostId, id]))}`;
}

export function threadCardScopeKey(threadId: string): string {
  return `thread:${threadId}`;
}

export function roomCardScopeKey(roomId: string): string {
  return `room:${roomId}`;
}

function scopeKeyOfCard(card: UiCardRecord, hostId?: string): string {
  return card.scope.kind === "thread"
    ? threadCardScopeKey(normalizeScopedCardId("thread", card.scope.threadId, hostId))
    : roomCardScopeKey(normalizeScopedCardId("room", card.scope.roomId, hostId));
}

interface CardBucket {
  snapshot: UiCardEntrySnapshot;
  listeners: Set<() => void>;
  hostId: string | undefined;
  requestToken: number;
  abort?: AbortController | undefined;
  inFlight: boolean;
  pendingRefresh: boolean;
  stale: boolean;
}

interface ScopeBucket {
  kind: "thread" | "room";
  id: string;
  hostId: string | undefined;
  cardIds: string[];
  snapshot: UiCardScopeSnapshot;
  listeners: Set<() => void>;
  requestToken: number;
  abort?: AbortController | undefined;
  inFlight: boolean;
  pendingRefresh: boolean;
  stale: boolean;
}

interface VisibilityEntry {
  readonly cardId: string;
  readonly scopeKey: string;
  inViewport: boolean;
  scrollIntoView: () => void;
}

function isNewerOrEqualCard(incoming: UiCardRecord, existing: UiCardRecord): boolean {
  const incomingTime = Date.parse(incoming.updatedAt);
  const existingTime = Date.parse(existing.updatedAt);
  if (Number.isFinite(incomingTime) && Number.isFinite(existingTime)) {
    if (incomingTime !== existingTime) return incomingTime > existingTime;
  }
  return (incoming.version ?? 0) >= (existing.version ?? 0);
}

export class UiCardsStore {
  private readonly transport: UiCardsTransport;
  private readonly cards = new Map<string, CardBucket>();
  private readonly scopes = new Map<string, ScopeBucket>();
  private readonly visibility = new Map<string, VisibilityEntry>();
  private readonly revealHandlers = new Map<string, () => void>();
  private readonly pendingReveals = new Map<string, number>();
  private readonly scopeLocators = new Map<string, (cardId: string) => boolean>();
  private readonly offscreenListeners = new Map<string, Set<() => void>>();
  private readonly offscreenSnapshots = new Map<string, readonly OffscreenPendingCard[]>();
  private readonly drafts = new Map<string, UiCardDraft>();
  private readonly draftListeners = new Map<string, Set<() => void>>();
  private disposed = false;

  constructor(transport: UiCardsTransport = DEFAULT_TRANSPORT) {
    this.transport = transport;
  }

  dispose(): void {
    this.disposed = true;
    for (const bucket of this.cards.values()) {
      bucket.abort?.abort();
      bucket.listeners.clear();
    }
    for (const bucket of this.scopes.values()) {
      bucket.abort?.abort();
      bucket.listeners.clear();
    }
    this.cards.clear();
    this.scopes.clear();
    this.visibility.clear();
    this.revealHandlers.clear();
    this.pendingReveals.clear();
    this.scopeLocators.clear();
    this.offscreenListeners.clear();
    this.offscreenSnapshots.clear();
    this.drafts.clear();
    this.draftListeners.clear();
  }

  getCardSnapshot(cardId: string): UiCardEntrySnapshot {
    if (!cardId) return EMPTY_CARD_ENTRY;
    return this.cards.get(cardId)?.snapshot ?? EMPTY_CARD_ENTRY;
  }

  subscribeCard(cardId: string, listener: () => void): () => void {
    if (this.disposed || !cardId) return () => {};
    const bucket = this.ensureCardBucket(cardId);
    bucket.listeners.add(listener);
    return () => {
      bucket.listeners.delete(listener);
    };
  }

  ensureCardLoaded(cardId: string, hostId?: string): void {
    if (this.disposed || !cardId) return;
    const bucket = this.ensureCardBucket(cardId, hostId);
    if (bucket.inFlight) return;
    if (!bucket.stale && bucket.snapshot.status !== "idle" && bucket.snapshot.status !== "error") {
      return;
    }
    void this.fetchCard(cardId, hostId ?? bucket.hostId);
  }

  refreshCard(cardId: string, hostId?: string): void {
    if (this.disposed || !cardId) return;
    const bucket = this.ensureCardBucket(cardId, hostId);
    if (bucket.inFlight) {
      bucket.pendingRefresh = true;
      return;
    }
    void this.fetchCard(cardId, hostId ?? bucket.hostId);
  }

  getScopeSnapshot(scopeKey: string): UiCardScopeSnapshot {
    if (!scopeKey) return EMPTY_SCOPE_SNAPSHOT;
    return this.scopes.get(scopeKey)?.snapshot ?? EMPTY_SCOPE_SNAPSHOT;
  }

  subscribeScope(
    kind: "thread" | "room",
    id: string,
    listener: () => void,
    hostId?: string,
  ): () => void {
    if (this.disposed || !id) return () => {};
    const bucket = this.ensureScopeBucket(kind, id, hostId);
    bucket.listeners.add(listener);
    return () => {
      bucket.listeners.delete(listener);
    };
  }

  ensureScopeLoaded(kind: "thread" | "room", id: string, hostId?: string): void {
    if (this.disposed || !id) return;
    const bucket = this.ensureScopeBucket(kind, id, hostId);
    if (bucket.inFlight) return;
    if (!bucket.stale && bucket.snapshot.status !== "idle" && bucket.snapshot.status !== "error") {
      return;
    }
    void this.fetchScope(bucket);
  }

  refreshScope(kind: "thread" | "room", id: string, hostId?: string): void {
    if (this.disposed || !id) return;
    const bucket = this.ensureScopeBucket(kind, id, hostId);
    if (bucket.inFlight) {
      bucket.pendingRefresh = true;
      return;
    }
    void this.fetchScope(bucket);
  }

  async submitCard(
    cardId: string,
    submission: UiCardSubmission,
    hostId?: string,
  ): Promise<UiCardRecord | null> {
    if (this.disposed || !cardId) return null;
    const bucket = this.ensureCardBucket(cardId, hostId);
    if (bucket.snapshot.submitting) return null;
    bucket.snapshot = {
      ...bucket.snapshot,
      submitting: true,
      error: undefined,
    };
    this.emitCard(bucket);

    try {
      const result = await this.transport.submit(cardId, submission, {
        hostId: hostId ?? bucket.hostId,
      });
      if (this.disposed) return result.card;
      this.ingestCard(result.card, hostId ?? bucket.hostId, true);
      return result.card;
    } catch (error) {
      if (this.disposed) return null;
      bucket.snapshot = {
        ...bucket.snapshot,
        submitting: false,
        error: error instanceof Error ? error.message : String(error),
      };
      this.emitCard(bucket);
      return null;
    }
  }

  async dismissCard(
    cardId: string,
    reason?: string,
    hostId?: string,
  ): Promise<UiCardRecord | null> {
    if (this.disposed || !cardId) return null;
    const bucket = this.ensureCardBucket(cardId, hostId);
    if (bucket.snapshot.submitting) return null;
    bucket.snapshot = {
      ...bucket.snapshot,
      submitting: true,
      error: undefined,
    };
    this.emitCard(bucket);

    try {
      const result = await this.transport.dismiss(cardId, reason, {
        hostId: hostId ?? bucket.hostId,
      });
      if (this.disposed) return result.card;
      this.ingestCard(result.card, hostId ?? bucket.hostId, true);
      return result.card;
    } catch (error) {
      if (this.disposed) return null;
      bucket.snapshot = {
        ...bucket.snapshot,
        submitting: false,
        error: error instanceof Error ? error.message : String(error),
      };
      this.emitCard(bucket);
      return null;
    }
  }

  clearCardError(cardId: string): void {
    const bucket = this.cards.get(cardId);
    if (!bucket || bucket.snapshot.error === undefined) return;
    bucket.snapshot = { ...bucket.snapshot, error: undefined };
    this.emitCard(bucket);
  }

  /* ---------- Shared uncommitted drafts across inline & wide stage ---------- */

  getCardDraft(cardId: string): UiCardDraft | undefined {
    if (!cardId) return undefined;
    return this.drafts.get(cardId);
  }

  setCardDraft(cardId: string, draft: UiCardDraft, options?: { readonly notify?: boolean }): void {
    if (this.disposed || !cardId) return;
    this.drafts.set(cardId, draft);
    if (options?.notify !== false) {
      this.emitDraft(cardId);
    }
  }

  clearCardDraft(cardId: string): void {
    if (!cardId || !this.drafts.has(cardId)) return;
    this.drafts.delete(cardId);
    this.emitDraft(cardId);
  }

  subscribeCardDraft(cardId: string, listener: () => void): () => void {
    if (this.disposed || !cardId) return () => {};
    let set = this.draftListeners.get(cardId);
    if (!set) {
      set = new Set();
      this.draftListeners.set(cardId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.draftListeners.delete(cardId);
      }
    };
  }

  private emitDraft(cardId: string): void {
    const listeners = this.draftListeners.get(cardId);
    if (!listeners) return;
    for (const listener of [...listeners]) listener();
  }

  handleChangedEvent(payload: UiCardsChangedEventPayload = {}): void {
    if (this.disposed) return;
    const { cardId, threadId, roomId, hostId } = payload;

    if (cardId) {
      const bucket = this.cards.get(cardId);
      if (bucket) {
        if (bucket.listeners.size === 0) bucket.stale = true;
        else this.refreshCard(cardId, hostId ?? bucket.hostId);
      }
    }

    if (threadId) {
      const scopedThreadId = normalizeScopedCardId("thread", threadId, hostId);
      const scope = this.scopes.get(threadCardScopeKey(scopedThreadId));
      if (scope) {
        if (scope.listeners.size === 0) scope.stale = true;
        else this.refreshScope("thread", scopedThreadId, hostId ?? scope.hostId);
      }
    }

    if (roomId) {
      const scopedRoomId = normalizeScopedCardId("room", roomId, hostId);
      const scope = this.scopes.get(roomCardScopeKey(scopedRoomId));
      if (scope) {
        if (scope.listeners.size === 0) scope.stale = true;
        else this.refreshScope("room", scopedRoomId, hostId ?? scope.hostId);
      }
    }

    if (!cardId && !threadId && !roomId) {
      for (const [id, bucket] of [...this.cards.entries()]) {
        if (bucket.listeners.size === 0) bucket.stale = true;
        else this.refreshCard(id, bucket.hostId);
      }
      for (const scope of [...this.scopes.values()]) {
        if (scope.listeners.size === 0) scope.stale = true;
        else this.refreshScope(scope.kind, scope.id, scope.hostId);
      }
    }
  }

  handleReconnect(): void {
    if (this.disposed) return;
    for (const [id, bucket] of [...this.cards.entries()]) {
      if (bucket.listeners.size === 0) {
        bucket.abort?.abort();
        this.cards.delete(id);
        continue;
      }
      this.refreshCard(id, bucket.hostId);
    }
    for (const [key, scope] of [...this.scopes.entries()]) {
      if (scope.listeners.size === 0) {
        scope.abort?.abort();
        this.scopes.delete(key);
        continue;
      }
      this.refreshScope(scope.kind, scope.id, scope.hostId);
    }
  }

  /* ---------- Visibility tracking for PendingCardDock ---------- */

  registerScopeLocator(scopeKey: string, locator: (cardId: string) => boolean): () => void {
    this.scopeLocators.set(scopeKey, locator);
    this.recomputeOffscreenPending(scopeKey);
    return () => {
      if (this.scopeLocators.get(scopeKey) === locator) {
        this.scopeLocators.delete(scopeKey);
        this.recomputeOffscreenPending(scopeKey);
      }
    };
  }

  markPendingReveal(cardId: string): void {
    if (this.disposed || !cardId) return;
    this.pendingReveals.set(cardId, Date.now() + PENDING_REVEAL_TTL_MS);
  }

  private consumePendingReveal(cardId: string): boolean {
    const expiresAt = this.pendingReveals.get(cardId);
    if (expiresAt === undefined) return false;
    this.pendingReveals.delete(cardId);
    return expiresAt >= Date.now();
  }

  revealMountedCard(cardId: string): boolean {
    const reveal = this.revealHandlers.get(cardId);
    if (!reveal) return false;
    this.pendingReveals.delete(cardId);
    reveal();
    return true;
  }

  registerCardReveal(cardId: string, reveal: () => void): () => void {
    this.revealHandlers.set(cardId, reveal);
    if (this.consumePendingReveal(cardId)) {
      reveal();
    }
    return () => {
      if (this.revealHandlers.get(cardId) === reveal) {
        this.revealHandlers.delete(cardId);
      }
    };
  }

  /**
   * Reveal and scroll to a mounted card (expanding if collapsed), or fall back to
   * a scope-level virtualized locator. Returns `false` when the card is outside the
   * currently loaded history window so callers can open a fallback wide-stage preview.
   */
  revealCard(scopeKey: string, cardId: string): boolean {
    if (this.revealMountedCard(cardId)) {
      return true;
    }
    const vis = this.visibility.get(cardId);
    if (vis && vis.scopeKey === scopeKey) {
      vis.scrollIntoView();
      return true;
    }
    const locator = this.scopeLocators.get(scopeKey);
    if (locator) {
      const located = locator(cardId);
      if (located && !this.revealHandlers.has(cardId)) {
        this.markPendingReveal(cardId);
      }
      return located;
    }
    return false;
  }

  registerCardVisibility(
    cardId: string,
    scopeKey: string,
    scrollIntoView: () => void,
    initialInViewport = true,
  ): () => void {
    const entry: VisibilityEntry = {
      cardId,
      scopeKey,
      inViewport: initialInViewport,
      scrollIntoView,
    };
    this.visibility.set(cardId, entry);
    this.recomputeOffscreenPending(scopeKey);
    return () => {
      if (this.visibility.get(cardId) === entry) {
        this.visibility.delete(cardId);
        this.recomputeOffscreenPending(scopeKey);
      }
    };
  }

  setCardVisibility(cardId: string, inViewport: boolean): void {
    const entry = this.visibility.get(cardId);
    if (!entry || entry.inViewport === inViewport) return;
    entry.inViewport = inViewport;
    this.recomputeOffscreenPending(entry.scopeKey);
  }

  getOffscreenPendingCards(scopeKey: string): readonly OffscreenPendingCard[] {
    if (!scopeKey) return EMPTY_OFFSCREEN_PENDING;
    return this.offscreenSnapshots.get(scopeKey) ?? EMPTY_OFFSCREEN_PENDING;
  }

  subscribeOffscreenPending(scopeKey: string, listener: () => void): () => void {
    if (this.disposed || !scopeKey) return () => {};
    let set = this.offscreenListeners.get(scopeKey);
    if (!set) {
      set = new Set();
      this.offscreenListeners.set(scopeKey, set);
    }
    set.add(listener);
    this.recomputeOffscreenPending(scopeKey, false);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.offscreenListeners.delete(scopeKey);
      }
    };
  }

  /* ---------- Internals ---------- */

  private ensureCardBucket(cardId: string, hostId?: string): CardBucket {
    let bucket = this.cards.get(cardId);
    if (bucket) {
      if (hostId !== undefined && bucket.hostId === undefined) bucket.hostId = hostId;
      this.cards.delete(cardId);
      this.cards.set(cardId, bucket);
      return bucket;
    }
    bucket = {
      snapshot: EMPTY_CARD_ENTRY,
      listeners: new Set(),
      hostId,
      requestToken: 0,
      inFlight: false,
      pendingRefresh: false,
      stale: false,
    };
    this.cards.set(cardId, bucket);
    this.pruneCards();
    return bucket;
  }

  private pruneCards(): void {
    if (this.cards.size <= MAX_CACHED_CARDS) return;
    for (const [id, bucket] of this.cards) {
      if (bucket.listeners.size === 0 && !bucket.inFlight) {
        bucket.abort?.abort();
        this.cards.delete(id);
        if (this.cards.size <= MAX_CACHED_CARDS) break;
      }
    }
  }

  private ensureScopeBucket(kind: "thread" | "room", id: string, hostId?: string): ScopeBucket {
    const key = kind === "thread" ? threadCardScopeKey(id) : roomCardScopeKey(id);
    let bucket = this.scopes.get(key);
    if (bucket) {
      if (hostId !== undefined && bucket.hostId === undefined) bucket.hostId = hostId;
      this.scopes.delete(key);
      this.scopes.set(key, bucket);
      return bucket;
    }
    bucket = {
      kind,
      id,
      hostId,
      cardIds: [],
      snapshot: EMPTY_SCOPE_SNAPSHOT,
      listeners: new Set(),
      requestToken: 0,
      inFlight: false,
      pendingRefresh: false,
      stale: false,
    };
    this.scopes.set(key, bucket);
    this.pruneScopes();
    return bucket;
  }

  private pruneScopes(): void {
    if (this.scopes.size <= MAX_CACHED_SCOPES) return;
    for (const [key, bucket] of this.scopes) {
      if (bucket.listeners.size === 0 && !bucket.inFlight) {
        bucket.abort?.abort();
        this.scopes.delete(key);
        if (this.scopes.size <= MAX_CACHED_SCOPES) break;
      }
    }
  }

  private emitCard(bucket: CardBucket): void {
    for (const listener of [...bucket.listeners]) listener();
  }

  private emitScope(bucket: ScopeBucket): void {
    for (const listener of [...bucket.listeners]) listener();
  }

  private ingestCard(card: UiCardRecord, hostId?: string, forceReplace = false): void {
    const bucket = this.ensureCardBucket(card.cardId, hostId);
    const existing = bucket.snapshot.card;
    const nextCard =
      !forceReplace && existing !== null && !isNewerOrEqualCard(card, existing) ? existing : card;
    bucket.snapshot = {
      status: "ready",
      card: nextCard,
      submitting: forceReplace
        ? false
        : bucket.snapshot.submitting && nextCard.status === "pending",
      error: undefined,
    };
    bucket.stale = false;
    if (nextCard.status !== "pending") {
      this.clearCardDraft(nextCard.cardId);
    }
    this.emitCard(bucket);

    const scopeKey = scopeKeyOfCard(nextCard, hostId ?? bucket.hostId);
    const scope = this.scopes.get(scopeKey);
    if (scope) {
      if (!scope.cardIds.includes(nextCard.cardId)) {
        scope.cardIds = [...scope.cardIds, nextCard.cardId];
      }
      this.rebuildScopeSnapshot(scope);
    }
    this.recomputeOffscreenPending(scopeKey);
  }

  private rebuildScopeSnapshot(scope: ScopeBucket): void {
    const cards: UiCardRecord[] = [];
    for (const cardId of scope.cardIds) {
      const card = this.cards.get(cardId)?.snapshot.card;
      if (card) cards.push(card);
    }
    scope.snapshot = {
      status: scope.snapshot.status === "idle" ? "ready" : scope.snapshot.status,
      cards,
      error: scope.snapshot.error,
    };
    this.emitScope(scope);
  }

  private async fetchCard(cardId: string, hostId?: string): Promise<void> {
    const bucket = this.ensureCardBucket(cardId, hostId);
    const token = ++bucket.requestToken;
    bucket.abort?.abort();
    const controller = new AbortController();
    bucket.abort = controller;
    bucket.inFlight = true;
    bucket.pendingRefresh = false;
    bucket.stale = false;

    if (bucket.snapshot.card === null && bucket.snapshot.status !== "loading") {
      bucket.snapshot = {
        ...bucket.snapshot,
        status: "loading",
        error: undefined,
      };
      this.emitCard(bucket);
    }

    try {
      const result = await this.transport.get(cardId, {
        hostId: hostId ?? bucket.hostId,
        signal: controller.signal,
      });
      if (
        this.disposed ||
        bucket.requestToken !== token ||
        controller.signal.aborted ||
        this.cards.get(cardId) !== bucket
      ) {
        return;
      }
      if (result.card === null) {
        bucket.snapshot = {
          status: "ready",
          card: null,
          submitting: false,
          error: undefined,
        };
        this.emitCard(bucket);
      } else {
        this.ingestCard(result.card, hostId ?? bucket.hostId);
      }
    } catch (error) {
      if (
        this.disposed ||
        bucket.requestToken !== token ||
        controller.signal.aborted ||
        this.cards.get(cardId) !== bucket
      ) {
        return;
      }
      bucket.stale = true;
      bucket.snapshot = {
        ...bucket.snapshot,
        status: bucket.snapshot.card !== null ? "ready" : "error",
        error: error instanceof Error ? error.message : String(error),
      };
      this.emitCard(bucket);
    } finally {
      if (bucket.requestToken === token) {
        bucket.inFlight = false;
        if (bucket.pendingRefresh && !this.disposed && this.cards.get(cardId) === bucket) {
          bucket.pendingRefresh = false;
          if (bucket.listeners.size > 0) {
            void this.fetchCard(cardId, hostId ?? bucket.hostId);
          } else {
            bucket.stale = true;
          }
        }
      }
    }
  }

  private async fetchScope(scope: ScopeBucket): Promise<void> {
    const scopeKey =
      scope.kind === "thread" ? threadCardScopeKey(scope.id) : roomCardScopeKey(scope.id);
    const token = ++scope.requestToken;
    scope.abort?.abort();
    const controller = new AbortController();
    scope.abort = controller;
    scope.inFlight = true;
    scope.pendingRefresh = false;
    scope.stale = false;

    if (scope.snapshot.cards.length === 0 && scope.snapshot.status !== "loading") {
      scope.snapshot = {
        ...scope.snapshot,
        status: "loading",
        error: undefined,
      };
      this.emitScope(scope);
    }

    try {
      const result = await this.transport.list(
        scope.kind === "thread"
          ? { threadId: scope.id, hostId: scope.hostId }
          : { roomId: scope.id, hostId: scope.hostId },
        controller.signal,
      );
      if (
        this.disposed ||
        scope.requestToken !== token ||
        controller.signal.aborted ||
        this.scopes.get(scopeKey) !== scope
      ) {
        return;
      }
      scope.cardIds = result.cards.map((card) => card.cardId);
      for (const card of result.cards) {
        const cardBucket = this.ensureCardBucket(card.cardId, scope.hostId);
        const existing = cardBucket.snapshot.card;
        const nextCard = existing !== null && !isNewerOrEqualCard(card, existing) ? existing : card;
        cardBucket.snapshot = {
          status: "ready",
          card: nextCard,
          submitting: cardBucket.snapshot.submitting,
          error: undefined,
        };
        cardBucket.stale = false;
        this.emitCard(cardBucket);
      }
      scope.snapshot = {
        status: "ready",
        cards: result.cards.map((card) => this.cards.get(card.cardId)?.snapshot.card ?? card),
        error: undefined,
      };
      this.emitScope(scope);
      this.recomputeOffscreenPending(scopeKey);
    } catch (error) {
      if (
        this.disposed ||
        scope.requestToken !== token ||
        controller.signal.aborted ||
        this.scopes.get(scopeKey) !== scope
      ) {
        return;
      }
      scope.stale = true;
      scope.snapshot = {
        ...scope.snapshot,
        status: scope.snapshot.cards.length > 0 ? "ready" : "error",
        error: error instanceof Error ? error.message : String(error),
      };
      this.emitScope(scope);
    } finally {
      if (scope.requestToken === token) {
        scope.inFlight = false;
        if (scope.pendingRefresh && !this.disposed && this.scopes.get(scopeKey) === scope) {
          scope.pendingRefresh = false;
          if (scope.listeners.size > 0) {
            void this.fetchScope(scope);
          } else {
            scope.stale = true;
          }
        }
      }
    }
  }

  private recomputeOffscreenPending(scopeKey: string, notify = true): void {
    const pendingCards: UiCardRecord[] = [];
    const seen = new Set<string>();

    const scopeBucket = this.scopes.get(scopeKey);
    if (scopeBucket) {
      for (const card of scopeBucket.snapshot.cards) {
        if (
          card.status === "pending" &&
          card.interactionMode === "blocking" &&
          !seen.has(card.cardId)
        ) {
          seen.add(card.cardId);
          pendingCards.push(card);
        }
      }
    }

    for (const entry of this.visibility.values()) {
      if (entry.scopeKey !== scopeKey || seen.has(entry.cardId)) continue;
      const card = this.cards.get(entry.cardId)?.snapshot.card;
      if (card && card.status === "pending" && card.interactionMode === "blocking") {
        seen.add(card.cardId);
        pendingCards.push(card);
      }
    }

    // Show dock only when there is at least one pending card AND none of them are in the viewport.
    let next: readonly OffscreenPendingCard[] = EMPTY_OFFSCREEN_PENDING;
    if (pendingCards.length > 0) {
      const anyVisible = pendingCards.some(
        (card) => this.visibility.get(card.cardId)?.inViewport === true,
      );
      if (!anyVisible) {
        const locator = this.scopeLocators.get(scopeKey);
        next = pendingCards.map((card) => {
          const vis = this.visibility.get(card.cardId);
          const scrollIntoView =
            vis?.scrollIntoView ??
            (locator !== undefined
              ? () => {
                  this.revealCard(scopeKey, card.cardId);
                }
              : undefined);
          return {
            cardId: card.cardId,
            title: card.payload.title,
            scrollIntoView,
          };
        });
      }
    }

    const prev = this.offscreenSnapshots.get(scopeKey) ?? EMPTY_OFFSCREEN_PENDING;
    const same =
      prev.length === next.length &&
      prev.every(
        (item, index) =>
          item.cardId === next[index]?.cardId &&
          item.title === next[index]?.title &&
          item.scrollIntoView === next[index]?.scrollIntoView,
      );
    if (same) return;

    if (next.length === 0) this.offscreenSnapshots.delete(scopeKey);
    else this.offscreenSnapshots.set(scopeKey, next);

    if (notify) {
      const listeners = this.offscreenListeners.get(scopeKey);
      if (listeners) {
        for (const listener of [...listeners]) listener();
      }
    }
  }
}

export const uiCardsStore = new UiCardsStore();

export function useUiCard(
  cardId: string,
  hostId?: string,
  store: UiCardsStore = uiCardsStore,
): UiCardEntrySnapshot {
  const snapshot = useSyncExternalStore(
    useCallback((listener) => store.subscribeCard(cardId, listener), [cardId, store]),
    useCallback(() => store.getCardSnapshot(cardId), [cardId, store]),
    useCallback(() => store.getCardSnapshot(cardId), [cardId, store]),
  );

  useEffect(() => {
    if (!cardId) return;
    store.ensureCardLoaded(cardId, hostId);
  }, [cardId, hostId, store]);

  return snapshot;
}

export function useThreadUiCards(
  threadId: string | undefined,
  hostId?: string,
  store: UiCardsStore = uiCardsStore,
): UiCardScopeSnapshot {
  const scopeKey = threadId ? threadCardScopeKey(threadId) : "";
  const snapshot = useSyncExternalStore(
    useCallback(
      (listener) =>
        threadId ? store.subscribeScope("thread", threadId, listener, hostId) : () => {},
      [hostId, store, threadId],
    ),
    useCallback(() => store.getScopeSnapshot(scopeKey), [scopeKey, store]),
    useCallback(() => store.getScopeSnapshot(scopeKey), [scopeKey, store]),
  );

  useEffect(() => {
    if (!threadId) return;
    store.ensureScopeLoaded("thread", threadId, hostId);
  }, [hostId, store, threadId]);

  return snapshot;
}

export function useRoomUiCards(
  roomId: string | undefined,
  hostId?: string,
  store: UiCardsStore = uiCardsStore,
): UiCardScopeSnapshot {
  const scopeKey = roomId ? roomCardScopeKey(roomId) : "";
  const snapshot = useSyncExternalStore(
    useCallback(
      (listener) => (roomId ? store.subscribeScope("room", roomId, listener, hostId) : () => {}),
      [hostId, roomId, store],
    ),
    useCallback(() => store.getScopeSnapshot(scopeKey), [scopeKey, store]),
    useCallback(() => store.getScopeSnapshot(scopeKey), [scopeKey, store]),
  );

  useEffect(() => {
    if (!roomId) return;
    store.ensureScopeLoaded("room", roomId, hostId);
  }, [hostId, roomId, store]);

  return snapshot;
}

export function useOffscreenPendingCards(
  scopeKey: string,
  store: UiCardsStore = uiCardsStore,
): readonly OffscreenPendingCard[] {
  return useSyncExternalStore(
    useCallback(
      (listener) => (scopeKey ? store.subscribeOffscreenPending(scopeKey, listener) : () => {}),
      [scopeKey, store],
    ),
    useCallback(() => store.getOffscreenPendingCards(scopeKey), [scopeKey, store]),
    useCallback(() => store.getOffscreenPendingCards(scopeKey), [scopeKey, store]),
  );
}

export function useUiCardDraft(
  cardId: string,
  store: UiCardsStore = uiCardsStore,
): UiCardDraft | undefined {
  return useSyncExternalStore(
    useCallback(
      (listener) => (cardId ? store.subscribeCardDraft(cardId, listener) : () => {}),
      [cardId, store],
    ),
    useCallback(() => store.getCardDraft(cardId), [cardId, store]),
    useCallback(() => store.getCardDraft(cardId), [cardId, store]),
  );
}
