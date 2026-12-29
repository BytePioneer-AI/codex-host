import { randomUUID } from "node:crypto";

import type { JsonObject } from "@codexhost/protocol-core";
import {
  EXTERNAL_THREAD_QUEUE_STORE_VERSION,
  FileExternalThreadQueueStore,
  serializeExternalThreadQueueRecord,
  type ExternalThreadQueuePersistence,
  type PersistedExternalThreadQueue,
} from "./external-thread-queue-store.js";
import { externalTurnInputText, restoreExternalSkillInput } from "./external-turn-input.js";

export class ExternalQueueError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export type ExternalQueuePausedReason = "interrupted" | "outcome-unknown" | "failed";

export interface ExternalQueuedSubmission extends JsonObject {
  id: string;
  clientUserMessageId: string;
  input: JsonObject[];
  presentationInput: JsonObject[] | null;
  sourceHostId: string | null;
}

export interface ExternalThreadQueueSnapshot {
  items: ExternalQueuedSubmission[];
  pausedReason: ExternalQueuePausedReason | null;
}

interface TakenSubmission {
  submission: ExternalQueuedSubmission;
  sourceHostId: string | undefined;
  /** Number of visible entries preceding this reservation. */
  index: number;
  pausedReason: ExternalQueuePausedReason | null;
  automaticStartAllowed: boolean;
}

export function nativeQueuedSubmission(item: ExternalQueuedSubmission): JsonObject {
  return {
    id: item.id,
    clientUserMessageId: item.clientUserMessageId,
    // Desktop's queue parser requires text_elements; preserve explicit native annotations.
    input: item.input.map((part) =>
      part.type === "text" ? { ...part, text_elements: part.text_elements ?? [] } : part,
    ),
  };
}

const MAX_QUEUED_SUBMISSIONS = 32;

function sameInput(left: JsonObject[], right: JsonObject[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export interface ExternalThreadQueueOptions {
  persistence?: ExternalThreadQueuePersistence;
}

export interface ExternalThreadQueueLoadOptions {
  autoResume: boolean;
  /** Threads already scheduled for update auto-resume; their queues advance after that Turn completes. */
  interruptedThreadIds?: ReadonlySet<string>;
  /** Threads downgraded to manual recovery (e.g. awaiting user interaction); their queues stay paused. */
  manualThreadIds?: ReadonlySet<string>;
}

export interface ExternalThreadQueueLoadResult {
  loadedThreadIds: string[];
  /** Idle threads whose persisted queues should be started automatically during smooth update recovery. */
  autoStartThreadIds: string[];
}

/** Process-owned queue for external Threads. Desktop and Web mutate this same state. */
export class ExternalThreadQueue {
  readonly #persistence: ExternalThreadQueuePersistence | undefined;
  readonly #receipts = new Map<string, ExternalQueuedSubmission | null>();
  readonly #acceptedSteers = new Map<string, string>();
  readonly #automaticStartBlocked = new Set<string>();
  readonly #starting = new Set<string>();
  /** Hidden from the live queue while steering, but still part of every on-disk snapshot. */
  readonly #pendingSteers = new Map<string, TakenSubmission[]>();
  readonly #states = new Map<
    string,
    { items: ExternalQueuedSubmission[]; pausedReason: ExternalQueuePausedReason | null }
  >();

  constructor(options?: ExternalThreadQueueOptions) {
    this.#persistence = options?.persistence;
  }

  /** Loads persisted non-empty queues on Host startup and applies restart pause rules. */
  async loadFromPersistence(
    options: ExternalThreadQueueLoadOptions,
  ): Promise<ExternalThreadQueueLoadResult> {
    if (!this.#persistence) return { loadedThreadIds: [], autoStartThreadIds: [] };
    const records = await this.#persistence.loadAll();
    const loadedThreadIds: string[] = [];
    const autoStartThreadIds: string[] = [];
    for (const record of records) {
      if (record.items.length === 0 || this.#states.has(record.threadId)) continue;
      const items = record.items.map((item) => structuredClone(item));
      // A retry can arrive after the queue was saved but before the client got its receipt.
      // Never choose between multiple persisted submissions with the same client identity.
      for (const item of items) {
        const key = this.#receiptKey(record.threadId, item.clientUserMessageId);
        this.#rememberReceipt(key, this.#receipts.has(key) ? null : item);
      }
      const itemIds = new Set(items.map((item) => item.id));
      const blockedIds = (record.blockedItemIds ?? []).filter((id) => itemIds.has(id));
      for (const id of blockedIds) this.#automaticStartBlocked.add(id);
      const keepPaused =
        !options.autoResume || (options.manualThreadIds?.has(record.threadId) ?? false);
      const pausedReason: ExternalQueuePausedReason | null = keepPaused ? "interrupted" : null;
      this.#states.set(record.threadId, { items, pausedReason });
      loadedThreadIds.push(record.threadId);
      if (pausedReason !== record.pausedReason) {
        this.#persist(record.threadId);
      }
      if (
        !keepPaused &&
        !(options.interruptedThreadIds?.has(record.threadId) ?? false) &&
        !this.isPaused(record.threadId) &&
        this.canStartAutomatically(record.threadId)
      ) {
        autoStartThreadIds.push(record.threadId);
      }
    }
    return { loadedThreadIds, autoStartThreadIds };
  }

  async flush(threadId?: string): Promise<void> {
    await this.#persistence?.flush(threadId);
  }

  threadIds(): string[] {
    return [...this.#states.keys()];
  }

  snapshot(threadId: string): ExternalThreadQueueSnapshot {
    const state = this.#states.get(threadId);
    return {
      items: state?.items.map((item) => structuredClone(item)) ?? [],
      pausedReason: this.#pausedReason(threadId),
    };
  }

  list(threadId: string, params: JsonObject): JsonObject {
    const items = this.#states.get(threadId)?.items ?? [];
    const start = params.cursor == null ? 0 : Number(params.cursor);
    if (!Number.isSafeInteger(start) || start < 0 || start > items.length)
      throw new ExternalQueueError(-32602, "Invalid thread/queue/list cursor");
    const limit =
      typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit > 0
        ? params.limit
        : 50;
    const end = Math.min(items.length, start + limit);
    return {
      data: items.slice(start, end).map((item) => nativeQueuedSubmission(structuredClone(item))),
      nextCursor: end < items.length ? String(end) : null,
    };
  }

  add(
    threadId: string,
    input: JsonObject[],
    clientUserMessageId?: string,
    presentationInput?: JsonObject[],
    sourceHostId?: unknown,
  ): ExternalQueuedSubmission {
    input = restoreExternalSkillInput(input);
    if (presentationInput) presentationInput = restoreExternalSkillInput(presentationInput);
    const existingState = this.#states.get(threadId);
    const pendingItems = this.#withSteers(threadId, existingState?.items ?? []);
    if (clientUserMessageId) {
      // Pending work can outlive the bounded receipt cache, even during startup recovery.
      // Memory-only queues still use visible entries for receipt lookup.
      const receiptItems = this.#persistence ? pendingItems : (existingState?.items ?? []);
      const pending = receiptItems.filter(
        (item) => item.clientUserMessageId === clientUserMessageId,
      );
      const cached = this.#receipts.get(this.#receiptKey(threadId, clientUserMessageId));
      if (cached === null || pending.length > 1)
        throw new ExternalQueueError(-32602, "Queued message identity is ambiguous");
      const existing = pending[0] ?? cached;
      if (existing) {
        if (
          !sameInput(existing.input, input) ||
          JSON.stringify(existing.presentationInput) !== JSON.stringify(presentationInput ?? null)
        )
          throw new Error("Message ID was already used with different input");
        return structuredClone(existing);
      }
    }
    if (pendingItems.length >= MAX_QUEUED_SUBMISSIONS)
      throw new Error("External Thread queue is full");
    const item: ExternalQueuedSubmission = {
      id: randomUUID(),
      clientUserMessageId: clientUserMessageId ?? randomUUID(),
      input: structuredClone(input),
      presentationInput: presentationInput ? structuredClone(presentationInput) : null,
      sourceHostId: typeof sourceHostId === "string" ? sourceHostId : null,
    };
    const nextItems = [...(existingState?.items ?? []), item];
    serializeExternalThreadQueueRecord(
      this.#buildPersistedRecord(threadId, nextItems, existingState?.pausedReason ?? null),
    );
    const state = this.#state(threadId);
    state.items.push(item);
    if (clientUserMessageId) {
      this.#rememberReceipt(this.#receiptKey(threadId, clientUserMessageId), item);
    }
    this.#persist(threadId);
    return structuredClone(item);
  }

  update(
    threadId: string,
    itemId: string,
    input: JsonObject[],
    presentationInput?: JsonObject[],
  ): ExternalQueuedSubmission | null {
    input = restoreExternalSkillInput(input);
    if (presentationInput) presentationInput = restoreExternalSkillInput(presentationInput);
    const state = this.#states.get(threadId);
    const item = state?.items.find((candidate) => candidate.id === itemId);
    if (!state || !item) return null;
    const nextInput = structuredClone(input);
    const nextPresentationInput = presentationInput ? structuredClone(presentationInput) : null;
    const nextItems = state.items.map((candidate) =>
      candidate === item
        ? { ...candidate, input: nextInput, presentationInput: nextPresentationInput }
        : candidate,
    );
    serializeExternalThreadQueueRecord(
      this.#buildPersistedRecord(threadId, nextItems, state.pausedReason),
    );
    item.input = nextInput;
    item.presentationInput = nextPresentationInput;
    const receipt = this.#receipts.get(this.#receiptKey(threadId, item.clientUserMessageId));
    if (receipt) {
      receipt.input = structuredClone(nextInput);
      receipt.presentationInput = nextPresentationInput
        ? structuredClone(nextPresentationInput)
        : null;
    }
    this.#persist(threadId);
    return structuredClone(item);
  }

  delete(threadId: string, itemId: string): boolean {
    const state = this.#states.get(threadId);
    if (!state) return this.#acceptedSteers.get(itemId) === threadId;
    const index = state.items.findIndex((item) => item.id === itemId);
    if (index < 0) return this.#acceptedSteers.get(itemId) === threadId;
    state.items.splice(index, 1);
    this.#removeVisible(threadId, index);
    this.#automaticStartBlocked.delete(itemId);
    this.#starting.delete(itemId);
    this.#prune(threadId, state);
    this.#persist(threadId);
    return true;
  }

  reorder(threadId: string, itemIds: string[]): boolean {
    const state = this.#states.get(threadId);
    if (!state) return itemIds.length === 0;
    if (itemIds.length > state.items.length) return false;
    const byId = new Map(state.items.map((item) => [item.id, item]));
    if (new Set(itemIds).size !== itemIds.length) return false;
    const reordered: ExternalQueuedSubmission[] = [];
    for (const id of itemIds) {
      const item = byId.get(id);
      if (!item) return false;
      reordered.push(item);
      byId.delete(id);
    }
    state.items = [...reordered, ...byId.values()];
    this.#persist(threadId);
    return true;
  }

  find(threadId: string, itemId: string): ExternalQueuedSubmission | null {
    const item = this.#states.get(threadId)?.items.find((candidate) => candidate.id === itemId);
    return item ? structuredClone(item) : null;
  }

  head(threadId: string): ExternalQueuedSubmission | null {
    const item = this.#states.get(threadId)?.items[0];
    return item ? structuredClone(item) : null;
  }

  canStartAutomatically(threadId: string): boolean {
    const item = this.#states.get(threadId)?.items[0];
    return item !== undefined && !this.#automaticStartBlocked.has(item.id);
  }

  /**
   * A queued start stays visible while it is admitted. Only the durable copy
   * needs a replay fence until the Harness can confirm what happened.
   */
  guardStart(threadId: string, itemId: string) {
    let dispatched = false;
    return {
      prepare: async () => {
        if (!this.#persistence) return;
        this.#starting.add(itemId);
        try {
          this.#persist(threadId);
          await this.flush(threadId);
        } catch {
          throw new ExternalQueueError(-32072, "Cannot save queued input before starting");
        }
        if (!this.#states.get(threadId)?.items.some((item) => item.id === itemId))
          throw new ExternalQueueError(-32072, "Queued message not found");
      },
      dispatch: () => {
        dispatched = true;
      },
      failed: async (refused: boolean) => {
        const pending = this.#starting.delete(itemId);
        if (dispatched && !refused) {
          this.preventAutomaticStart(threadId, itemId);
          return true;
        }
        if (pending && refused) {
          // Flush only waits for existing writes. Re-save the current snapshot once
          // on failure so a transient write error cannot strand a refused item.
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              this.#persist(threadId);
              await this.flush(threadId);
              return false;
            } catch {
              if (attempt === 1)
                throw new ExternalQueueError(-32072, "Cannot save queued input after refusal");
            }
          }
        } else if (pending) this.#persist(threadId);
        return false;
      },
    };
  }

  /** Unknown delivery stays visible until the user explicitly sends or removes this entry. */
  preventAutomaticStart(threadId: string, itemId: string): void {
    if (this.#states.get(threadId)?.items.some((item) => item.id === itemId)) {
      this.#automaticStartBlocked.add(itemId);
      this.#persist(threadId);
    }
  }

  /** Reserve queued input so automatic advancement cannot deliver it during steering. */
  takeSteered(
    threadId: string,
    clientUserMessageId: unknown,
    input: unknown,
  ): TakenSubmission | undefined {
    if (typeof clientUserMessageId !== "string") return;
    const state = this.#states.get(threadId);
    if (!state) return;
    const matches = state.items.filter((item) => item.clientUserMessageId === clientUserMessageId);
    const item = matches[0];
    if (!item) return;
    if (matches.length !== 1 || externalTurnInputText(item.input) !== externalTurnInputText(input))
      throw new ExternalQueueError(-32602, "Queued steering input changed before delivery");
    const index = state.items.indexOf(item);
    const automaticStartAllowed = !this.#automaticStartBlocked.has(item.id);
    const taken = {
      submission: structuredClone(item),
      sourceHostId: item.sourceHostId ?? undefined,
      index,
      pausedReason: state.pausedReason,
      automaticStartAllowed,
    };
    this.#automaticStartBlocked.delete(item.id);
    state.items.splice(index, 1);
    this.#prune(threadId, state);
    this.#removeVisible(threadId, index, taken);
    this.#persist(threadId);
    return taken;
  }

  acceptSteered(threadId: string, taken: TakenSubmission): void {
    if (!this.#releaseSteer(threadId, taken, "accept")) return;
    this.#persist(threadId);
    // Desktop may acknowledge removal after the accepted input has completed.
    this.#acceptedSteers.set(taken.submission.id, threadId);
    while (this.#acceptedSteers.size > 128) {
      this.#acceptedSteers.delete(this.#acceptedSteers.keys().next().value as string);
    }
  }

  restore(threadId: string, taken: TakenSubmission): void {
    if (!this.#releaseSteer(threadId, taken, "restore")) return;
    let state = this.#states.get(threadId);
    if (!state) {
      state = { items: [], pausedReason: taken.pausedReason };
      this.#states.set(threadId, state);
    }
    if (state.items.some((item) => item.id === taken.submission.id)) return;
    if (!taken.automaticStartAllowed) this.#automaticStartBlocked.add(taken.submission.id);
    state.items.splice(
      Math.min(taken.index, state.items.length),
      0,
      structuredClone(taken.submission),
    );
    this.#persist(threadId);
  }

  pause(threadId: string, reason: ExternalQueuePausedReason): boolean {
    const state = this.#states.get(threadId);
    if (!state?.items.length || state.pausedReason === reason) return false;
    state.pausedReason = reason;
    this.#persist(threadId);
    return true;
  }

  resume(threadId: string): boolean {
    const state = this.#states.get(threadId);
    if (!state || state.pausedReason === null) return false;
    state.pausedReason = null;
    this.#persist(threadId);
    return true;
  }

  isPaused(threadId: string): boolean {
    return this.#pausedReason(threadId) !== null;
  }

  has(threadId: string): boolean {
    return (this.#states.get(threadId)?.items.length ?? 0) > 0;
  }

  clear(threadId: string): void {
    this.#pendingSteers.delete(threadId);
    for (const item of this.#states.get(threadId)?.items ?? []) {
      this.#automaticStartBlocked.delete(item.id);
      this.#starting.delete(item.id);
    }
    this.#states.delete(threadId);
    const prefix = `${threadId}\u0000`;
    for (const key of this.#receipts.keys()) if (key.startsWith(prefix)) this.#receipts.delete(key);
    for (const [id, owner] of this.#acceptedSteers) {
      if (owner === threadId) this.#acceptedSteers.delete(id);
    }
    this.#persist(threadId);
  }

  #removeVisible(threadId: string, index: number, taken?: TakenSubmission): void {
    const pending = this.#pendingSteers.get(threadId) ?? [];
    if (taken) {
      // Equal positions are consecutive hidden entries. The new reservation follows
      // existing ones at this position, before later slots shift to the left.
      pending.push(taken);
      pending.sort((a, b) => a.index - b.index);
      this.#pendingSteers.set(threadId, pending);
    }
    for (const other of pending) if (other.index > index) other.index--;
  }

  #releaseSteer(threadId: string, taken: TakenSubmission, outcome: "accept" | "restore"): boolean {
    const pending = this.#pendingSteers.get(threadId);
    if (!pending) return false;
    const index = pending.indexOf(taken);
    if (index < 0) return false;
    pending.splice(index, 1);
    if (outcome === "restore") {
      for (const other of pending.slice(index)) other.index++;
    }
    if (pending.length === 0) this.#pendingSteers.delete(threadId);
    return true;
  }

  #withSteers(threadId: string, items: ExternalQueuedSubmission[]): ExternalQueuedSubmission[] {
    const pending = this.#pendingSteers.get(threadId);
    if (!pending) return items;
    // Work from the end so inserting an entry never shifts the next insertion point.
    const snapshot = items.slice();
    for (const taken of pending.toReversed()) snapshot.splice(taken.index, 0, taken.submission);
    return snapshot;
  }

  #buildPersistedRecord(
    threadId: string,
    items: ExternalQueuedSubmission[],
    pausedReason: ExternalQueuePausedReason | null,
  ): PersistedExternalThreadQueue {
    const blockedItemIds = items
      .map((item) => item.id)
      .filter((id) => this.#automaticStartBlocked.has(id) || this.#starting.has(id));
    for (const taken of this.#pendingSteers.get(threadId) ?? [])
      blockedItemIds.push(taken.submission.id);
    return {
      version: EXTERNAL_THREAD_QUEUE_STORE_VERSION,
      threadId,
      items: this.#withSteers(threadId, items),
      pausedReason,
      ...(blockedItemIds.length > 0 ? { blockedItemIds } : {}),
    };
  }

  #persist(threadId: string): void {
    if (!this.#persistence) return;
    const state = this.#states.get(threadId);
    const record = this.#buildPersistedRecord(
      threadId,
      state?.items ?? [],
      state?.pausedReason ?? null,
    );
    this.#persistence.save(threadId, record.items.length ? record : null);
  }

  /** Resuming other entries cannot clear an unknown-delivery pause at the queue head. */
  #pausedReason(threadId: string): ExternalQueuePausedReason | null {
    const state = this.#states.get(threadId);
    const head = state?.items[0];
    return (
      state?.pausedReason ??
      (head && this.#automaticStartBlocked.has(head.id) ? "outcome-unknown" : null)
    );
  }

  #rememberReceipt(key: string, item: ExternalQueuedSubmission | null): void {
    this.#receipts.set(key, item);
    if (this.#receipts.size > 256) {
      const oldest = this.#receipts.keys().next();
      if (!oldest.done) this.#receipts.delete(oldest.value);
    }
  }

  #receiptKey(threadId: string, clientUserMessageId: string): string {
    return `${threadId}\u0000${clientUserMessageId}`;
  }

  #state(threadId: string) {
    let state = this.#states.get(threadId);
    if (!state) {
      state = { items: [], pausedReason: null };
      this.#states.set(threadId, state);
    }
    return state;
  }

  #prune(
    threadId: string,
    state: { items: ExternalQueuedSubmission[]; pausedReason: ExternalQueuePausedReason | null },
  ): void {
    if (state.items.length === 0) this.#states.delete(threadId);
  }
}

export function createHostExternalThreadQueue(options: {
  isPrimaryQueueOwner: boolean;
  dataDirectory?: string;
  persistence?: ExternalThreadQueuePersistence;
  diagnose?: (error: unknown) => void;
}): ExternalThreadQueue {
  const persistence =
    options.persistence ??
    (options.isPrimaryQueueOwner && options.dataDirectory
      ? new FileExternalThreadQueueStore(options.dataDirectory, options.diagnose)
      : undefined);
  return new ExternalThreadQueue(persistence ? { persistence } : undefined);
}
