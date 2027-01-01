import { randomUUID } from "node:crypto";
import { reasoningPreviewItemId, type JsonObject } from "@codexhost/protocol-core";
import {
  hostItemIdSchema,
  REASONING_TRANSCRIPT_COMMAND,
  TURN_NOTIFICATION_METHOD,
  type ClientChannelCursor,
  type ClientChannelEvent,
  type HarnessId,
  type RelatedThreadKind,
} from "@codexhost/shared-contracts";
import { bumpSectionMutationEpoch } from "./external-thread-sections.js";

export type TurnNotificationClassification =
  | { readonly kind: "none" }
  | { readonly kind: "pending" }
  | { readonly kind: "resolved"; readonly roomId: string; readonly silent: boolean };

type TurnNotificationClassifier = (
  threadId: string,
  turnId: string,
  status: unknown,
) => TurnNotificationClassification | { readonly kind: "delegation-suppressed" };

export type ItemDeltaKind = "text" | "reasoning" | "command";

export interface ItemDeltaInput {
  readonly threadId: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly kind: ItemDeltaKind;
  readonly offset: number;
  readonly delta: string;
}

export interface ClientChannelSubscribeOptions {
  /** Opt in to receiving real-time `item-delta` events directly without polling snapshots. */
  readonly liveDelta?: boolean;
  /** Opt in to receiving live-only `composer-suggestion` events. */
  readonly composerSuggestion?: boolean;
}

const DEFAULT_DELTA_COALESCE_MS = 100;
const MAX_LIVE_DELTA_BYTES = 64 * 1024;

function isStreamingDeltaMethod(method: string): boolean {
  return method.endsWith("/delta") || method.endsWith("Delta");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface StreamingCoalesceEntry {
  pendingMethod: string | null;
  timer: NodeJS.Timeout;
}

/** Bounded, process-local invalidation journal. No transcript or independent
 * Session ownership is stored here. Slow listeners detach instead of blocking GUI. */
export class ClientChannelEvents {
  readonly epoch = randomUUID();
  private sequence = 0;
  private history: Array<Exclude<ClientChannelEvent, { type: "hello" }>> = [];
  private listeners = new Map<
    (event: ClientChannelEvent) => void,
    { readonly liveDelta: boolean; readonly composerSuggestion: boolean }
  >();
  private liveDeltaListenerCount = 0;
  private streamingCoalesce = new Map<string, StreamingCoalesceEntry>();
  private turnNotificationClassifier: TurnNotificationClassifier | undefined;
  constructor(
    private readonly capacity = 512,
    private readonly deltaCoalesceMs = DEFAULT_DELTA_COALESCE_MS,
  ) {}
  get cursor(): ClientChannelCursor {
    return { epoch: this.epoch, sequence: this.sequence };
  }
  get hasLiveDeltaSubscribers(): boolean {
    return this.liveDeltaListenerCount > 0;
  }
  setTurnNotificationClassifier(classifier: TurnNotificationClassifier | undefined): void {
    this.turnNotificationClassifier = classifier;
  }
  changed(threadId: string, method: string, turnId?: string, turnStatus?: unknown): void {
    if (this.deltaCoalesceMs > 0 && isStreamingDeltaMethod(method)) {
      const existing = this.streamingCoalesce.get(threadId);
      if (existing) {
        existing.pendingMethod = method;
        return;
      }
      this.emitChanged(threadId, method, turnId);
      const entry: StreamingCoalesceEntry = {
        pendingMethod: null,
        timer: setTimeout(() => {
          this.streamingCoalesce.delete(threadId);
          if (entry.pendingMethod !== null) {
            this.emitChanged(threadId, entry.pendingMethod);
          }
        }, this.deltaCoalesceMs),
      };
      entry.timer.unref();
      this.streamingCoalesce.set(threadId, entry);
      return;
    }
    const existing = this.streamingCoalesce.get(threadId);
    if (existing) {
      clearTimeout(existing.timer);
      this.streamingCoalesce.delete(threadId);
    }
    this.emitChanged(threadId, method, turnId, turnStatus);
  }
  private emitChanged(
    threadId: string,
    method: string,
    turnId?: string,
    turnStatus?: unknown,
  ): void {
    const completedTurnId =
      method === "turn/completed" || method === TURN_NOTIFICATION_METHOD ? turnId : undefined;
    const classification =
      method === "turn/completed" && turnId
        ? this.turnNotificationClassifier?.(threadId, turnId, turnStatus)
        : undefined;
    const event: Extract<ClientChannelEvent, { type: "changed" }> = {
      type: "changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      threadId,
      method,
      ...(completedTurnId && typeof turnStatus === "string" && turnStatus.length > 0
        ? { completedTurn: { id: completedTurnId, status: turnStatus } }
        : {}),
      ...(classification?.kind === "pending" ? { groupNotificationPending: true } : {}),
      ...(classification?.kind === "resolved" ? { groupNotificationSuppressed: true } : {}),
      ...(classification?.kind === "delegation-suppressed"
        ? { delegationNotificationSuppressed: true }
        : {}),
    };
    this.publish(event);
  }
  /**
   * Push an offset-checked active-turn delta directly to `liveDeltaV1` subscribers.
   * Deliberately bypasses the durable sequence counter and 512-entry history ring so
   * high-frequency token streams never evict durable invalidations or cause `reset: true`.
   */
  emitItemDelta(input: ItemDeltaInput): void {
    if (this.liveDeltaListenerCount === 0 || input.delta.length === 0) return;
    if (
      input.delta.length > MAX_LIVE_DELTA_BYTES ||
      Buffer.byteLength(input.delta, "utf8") > MAX_LIVE_DELTA_BYTES
    ) {
      return;
    }
    const event: Extract<ClientChannelEvent, { type: "item-delta" }> = {
      type: "item-delta",
      cursor: { epoch: this.epoch, sequence: this.sequence },
      threadId: input.threadId,
      turnId: input.turnId,
      itemId: input.itemId,
      kind: input.kind,
      offset: input.offset,
      delta: input.delta,
    };
    for (const [listener, opts] of this.listeners) {
      if (!opts.liveDelta) continue;
      try {
        listener(event);
      } catch {
        this.removeListener(listener);
      }
    }
  }
  /** Ephemeral suggestion result; live-only so reconnects never replay a stale Turn's text. */
  composerSuggestion(input: { threadId: string; sourceTurnId: string; text: string }): void {
    const event: Extract<ClientChannelEvent, { type: "composer-suggestion" }> = {
      type: "composer-suggestion",
      cursor: { epoch: this.epoch, sequence: this.sequence },
      threadId: input.threadId,
      sourceTurnId: input.sourceTurnId,
      text: input.text,
    };
    for (const [listener, opts] of this.listeners) {
      if (!opts.composerSuggestion) continue;
      try {
        listener(event);
      } catch {
        this.removeListener(listener);
      }
    }
  }
  groupTurnNotification(input: {
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
    roomSettled?: boolean;
  }): void {
    this.publish({
      type: "group-turn-notification",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      threadId: input.threadId,
      turnId: input.turnId,
      ...(input.roomId !== undefined ? { roomId: input.roomId } : {}),
      silent: input.silent,
      ...(input.failed !== undefined ? { failed: input.failed } : {}),
      ...(input.roomSettled !== undefined ? { roomSettled: input.roomSettled } : {}),
    });
  }
  projectsChanged(): void {
    this.publish({
      type: "projects-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  groupsChanged(roomId?: string): void {
    this.publish({
      type: "groups-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(roomId ? { roomId } : {}),
    });
  }
  schedulesChanged(scheduleId?: string): void {
    this.publish({
      type: "schedules-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(scheduleId ? { scheduleId } : {}),
    });
  }
  uiCardsChanged(input?: {
    readonly cardId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly roomId?: string | undefined;
  }): void {
    this.publish({
      type: "ui-cards-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(input?.cardId ? { cardId: input.cardId } : {}),
      ...(input?.threadId ? { threadId: input.threadId } : {}),
      ...(input?.roomId ? { roomId: input.roomId } : {}),
    });
  }
  artifactsChanged(input?: {
    readonly artifactId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly roomId?: string | undefined;
  }): void {
    this.publish({
      type: "artifacts-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(input?.artifactId ? { artifactId: input.artifactId } : {}),
      ...(input?.threadId ? { threadId: input.threadId } : {}),
      ...(input?.roomId ? { roomId: input.roomId } : {}),
    });
  }
  rolesChanged(): void {
    this.publish({
      type: "roles-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  sectionsChanged(): void {
    bumpSectionMutationEpoch();
    this.publish({
      type: "sections-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  skillsChanged(cwd?: string): void {
    this.publish({
      type: "skills-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(cwd ? { cwd } : {}),
    });
  }
  harnessInspectionChanged(harnessId: string, directoryChanged?: boolean): void {
    this.publish({
      type: "harness-inspection-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      harnessId,
      ...(directoryChanged === undefined ? {} : { directoryChanged }),
    });
  }
  harnessAccountsChanged(harnessId?: HarnessId): void {
    this.publish({
      type: "harness-accounts-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(harnessId !== undefined ? { harnessId } : {}),
    });
  }
  displaySettingsChanged(): void {
    this.publish({
      type: "display-settings-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  preferencesChanged(revision: number): void {
    this.publish({
      type: "preferences-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      revision,
    });
  }
  extensionsChanged(revision: number): void {
    this.publish({
      type: "extensions-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      revision,
    });
  }
  watchSetsChanged(threadId: string): void {
    this.publish({
      type: "watch-sets-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      threadId,
    });
  }
  relatedThreadsChanged(parentId: string, kind: RelatedThreadKind, childId?: string): void {
    this.publish({
      type: "related-threads-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      parentId,
      kind,
      ...(childId ? { childId } : {}),
    });
  }
  private removeListener(listener: (event: ClientChannelEvent) => void): void {
    const entry = this.listeners.get(listener);
    if (!entry) return;
    this.listeners.delete(listener);
    if (entry.liveDelta) this.liveDeltaListenerCount -= 1;
  }
  private publish(event: Exclude<ClientChannelEvent, { type: "hello" }>) {
    this.history.push(event);
    if (this.history.length > this.capacity) this.history.shift();
    for (const listener of this.listeners.keys()) {
      try {
        listener(event);
      } catch {
        this.removeListener(listener);
      }
    }
  }
  subscribe(
    listener: (event: ClientChannelEvent) => void,
    after?: ClientChannelCursor,
    options?: ClientChannelSubscribeOptions,
  ): () => void {
    const cursor = this.cursor;
    const oldest = this.history[0]?.cursor.sequence ?? cursor.sequence + 1;
    const replay =
      after?.epoch === cursor.epoch &&
      after.sequence >= oldest - 1 &&
      after.sequence <= cursor.sequence;
    listener({ type: "hello", version: 1, cursor, reset: !replay });
    if (replay)
      for (const event of this.history) if (event.cursor.sequence > after.sequence) listener(event);
    const liveDelta = options?.liveDelta === true;
    const composerSuggestion = options?.composerSuggestion === true;
    this.listeners.set(listener, { liveDelta, composerSuggestion });
    if (liveDelta) this.liveDeltaListenerCount += 1;
    return () => this.removeListener(listener);
  }
  clear(): void {
    for (const entry of this.streamingCoalesce.values()) clearTimeout(entry.timer);
    this.streamingCoalesce.clear();
    this.listeners.clear();
    this.liveDeltaListenerCount = 0;
    this.history = [];
  }
}

type TrackedItemState =
  | {
      readonly threadId: string;
      readonly turnId: string;
      readonly kind: "text" | "command";
      length: number;
      ignored?: boolean;
    }
  | {
      readonly threadId: string;
      readonly turnId: string;
      readonly kind: "reasoning";
      length: number;
      summaryCount: number;
      contentCount: number;
      desynced: boolean;
    };

const MAX_TRACKED_ACTIVE_ITEMS = 512;

/**
 * Tracks pre-append UTF-16 character offsets for active streaming items across
 * both external and native threads so `emitItemDelta` matches `ChThreadView`'s
 * projected item strings exactly without retaining item text in memory.
 */
export class ItemDeltaOffsetTracker {
  readonly #items = new Map<string, TrackedItemState>();
  readonly #reasoningPreviews = new Map<string, Set<string>>();

  #key(threadId: string, turnId: string, itemId: string): string {
    return `${threadId}\u0000${turnId}\u0000${itemId}`;
  }

  #setItem(key: string, state: TrackedItemState): void {
    if (!this.#items.has(key) && this.#items.size >= MAX_TRACKED_ACTIVE_ITEMS) {
      const oldest = this.#items.keys().next().value;
      if (oldest !== undefined) this.#items.delete(oldest);
    }
    this.#items.set(key, state);
  }

  observe(threadId: string, method: string, params: JsonObject, events: ClientChannelEvents): void {
    if (method === "thread/deleted" || method === "thread/closed") {
      this.clearThread(threadId);
      return;
    }
    if (method === "turn/completed") {
      const turnId =
        isRecord(params.turn) && typeof params.turn.id === "string"
          ? params.turn.id
          : typeof params.turnId === "string"
            ? params.turnId
            : undefined;
      if (turnId) this.clearTurn(threadId, turnId);
      return;
    }

    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
    if (!turnId) return;

    if (method === "item/started" && isRecord(params.item)) {
      const item = params.item;
      const itemId = typeof item.id === "string" ? item.id : undefined;
      if (!itemId) return;
      const key = this.#key(threadId, turnId, itemId);
      if (item.type === "agentMessage") {
        const text =
          typeof item.codexhostNativeText === "string"
            ? item.codexhostNativeText
            : typeof item.text === "string"
              ? item.text
              : "";
        this.#setItem(key, { threadId, turnId, kind: "text", length: text.length });
      } else if (item.type === "reasoning") {
        const summary = Array.isArray(item.summary)
          ? item.summary.filter((v): v is string => typeof v === "string")
          : [];
        const content = Array.isArray(item.content)
          ? item.content.filter((v): v is string => typeof v === "string")
          : [];
        const combined = [...summary, ...content];
        const length = combined.join("\n\n").length;
        this.#setItem(key, {
          threadId,
          turnId,
          kind: "reasoning",
          length,
          summaryCount: summary.length,
          contentCount: content.length,
          desynced: false,
        });
        let previews = this.#reasoningPreviews.get(threadId);
        if (!previews) {
          previews = new Set();
          this.#reasoningPreviews.set(threadId, previews);
        }
        previews.add(itemId);
      } else if (item.type === "commandExecution") {
        const parsedItemId = hostItemIdSchema.safeParse(itemId);
        const isTwin =
          item.command === REASONING_TRANSCRIPT_COMMAND &&
          parsedItemId.success &&
          this.#reasoningPreviews.get(threadId)?.has(reasoningPreviewItemId(parsedItemId.data)) ===
            true;
        const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
        this.#setItem(key, {
          threadId,
          turnId,
          kind: "command",
          length: output.length,
          ...(isTwin ? { ignored: true } : {}),
        });
      }
      return;
    }

    if (method === "item/completed" && isRecord(params.item)) {
      const itemId = typeof params.item.id === "string" ? params.item.id : undefined;
      if (itemId) this.#items.delete(this.#key(threadId, turnId, itemId));
      return;
    }

    const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
    if (!itemId) return;
    const key = this.#key(threadId, turnId, itemId);

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (!delta) return;
      let entry = this.#items.get(key);
      if (!entry) {
        entry = { threadId, turnId, kind: "text", length: 0 };
        this.#setItem(key, entry);
      }
      if (entry.kind !== "text") return;
      const offset = entry.length;
      entry.length += delta.length;
      events.emitItemDelta({ threadId, turnId, itemId, kind: "text", offset, delta });
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (!delta) return;
      let entry = this.#items.get(key);
      if (!entry) {
        entry = { threadId, turnId, kind: "command", length: 0 };
        this.#setItem(key, entry);
      }
      if (entry.kind !== "command" || entry.ignored) return;
      const offset = entry.length;
      entry.length += delta.length;
      events.emitItemDelta({ threadId, turnId, itemId, kind: "command", offset, delta });
      return;
    }

    if (method === "item/reasoning/summaryPartAdded") {
      const summaryIndex =
        typeof params.summaryIndex === "number" ? params.summaryIndex : undefined;
      if (summaryIndex === undefined || summaryIndex < 0) return;
      let entry = this.#items.get(key);
      if (!entry) {
        entry = {
          threadId,
          turnId,
          kind: "reasoning",
          length: 0,
          summaryCount: 0,
          contentCount: 0,
          desynced: false,
        };
        this.#setItem(key, entry);
      }
      if (entry.kind !== "reasoning" || entry.desynced) return;
      if (entry.contentCount > 0 || summaryIndex !== entry.summaryCount) {
        if (summaryIndex >= entry.summaryCount) entry.desynced = true;
        return;
      }
      const needsSeparator = entry.summaryCount > 0;
      entry.summaryCount += 1;
      if (needsSeparator) {
        const offset = entry.length;
        entry.length += 2;
        events.emitItemDelta({
          threadId,
          turnId,
          itemId,
          kind: "reasoning",
          offset,
          delta: "\n\n",
        });
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      const rawDelta = typeof params.delta === "string" ? params.delta : "";
      if (!rawDelta) return;
      const summaryIndex = typeof params.summaryIndex === "number" ? params.summaryIndex : 0;
      let entry = this.#items.get(key);
      if (!entry) {
        entry = {
          threadId,
          turnId,
          kind: "reasoning",
          length: 0,
          summaryCount: 0,
          contentCount: 0,
          desynced: false,
        };
        this.#setItem(key, entry);
      }
      if (entry.kind !== "reasoning" || entry.desynced) return;
      if (entry.contentCount > 0) {
        entry.desynced = true;
        return;
      }
      let prefix = "";
      if (summaryIndex === entry.summaryCount) {
        if (entry.summaryCount > 0) prefix = "\n\n";
        entry.summaryCount += 1;
      } else if (summaryIndex !== entry.summaryCount - 1) {
        entry.desynced = true;
        return;
      }
      const delta = prefix ? prefix + rawDelta : rawDelta;
      const offset = entry.length;
      entry.length += delta.length;
      events.emitItemDelta({ threadId, turnId, itemId, kind: "reasoning", offset, delta });
      return;
    }

    if (method === "item/reasoning/textDelta") {
      const rawDelta = typeof params.delta === "string" ? params.delta : "";
      if (!rawDelta) return;
      const contentIndex = typeof params.contentIndex === "number" ? params.contentIndex : 0;
      let entry = this.#items.get(key);
      if (!entry) {
        entry = {
          threadId,
          turnId,
          kind: "reasoning",
          length: 0,
          summaryCount: 0,
          contentCount: 0,
          desynced: false,
        };
        this.#setItem(key, entry);
      }
      if (entry.kind !== "reasoning" || entry.desynced) return;
      let prefix = "";
      if (contentIndex === entry.contentCount) {
        if (entry.summaryCount + entry.contentCount > 0) prefix = "\n\n";
        entry.contentCount += 1;
      } else if (contentIndex !== entry.contentCount - 1) {
        entry.desynced = true;
        return;
      }
      const delta = prefix ? prefix + rawDelta : rawDelta;
      const offset = entry.length;
      entry.length += delta.length;
      events.emitItemDelta({ threadId, turnId, itemId, kind: "reasoning", offset, delta });
    }
  }

  clearTurn(threadId: string, turnId: string): void {
    const prefix = `${threadId}\u0000${turnId}\u0000`;
    for (const key of this.#items.keys()) {
      if (key.startsWith(prefix)) this.#items.delete(key);
    }
    this.#reasoningPreviews.delete(threadId);
  }

  clearThread(threadId: string): void {
    const prefix = `${threadId}\u0000`;
    for (const key of this.#items.keys()) {
      if (key.startsWith(prefix)) this.#items.delete(key);
    }
    this.#reasoningPreviews.delete(threadId);
  }

  clear(): void {
    this.#items.clear();
    this.#reasoningPreviews.clear();
  }
}
