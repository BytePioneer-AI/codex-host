import type { HostClientUpdate } from "@codexhost/desktop-control";
import { DELEGATED_THREAD_ACTIVITY_METHOD } from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { isInitialHistoryUnavailable } from "./ch-thread-history.ts";

const DEFAULT_DEBOUNCE_MS = 100;
const FOLLOW_RETRY_MS = 1000;
const MAX_BUFFERED_DELTAS_PER_THREAD = 256;
const MAX_BUFFERED_DELTA_BYTES_PER_THREAD = 256 * 1024;

const DELTA_ONLY_METHODS: ReadonlySet<string> = new Set([
  "item/agentMessage/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/commandExecution/outputDelta",
]);

export type ChRealtimeItemDelta = Extract<HostClientUpdate, { type: "item-delta" }>;

export interface ChRealtimeDeltaOptions {
  readonly allowStart?: boolean;
  readonly allowOverlap?: boolean;
  readonly onAutoStart?: () => void;
}

export interface ChRealtimeThreadTrigger {
  reset: boolean;
  turnStarted: boolean;
  turnCompleted: boolean;
  statusChanged: boolean;
  configChanged: boolean;
  goalChanged: boolean;
  realtimeTranscriptChanged?: boolean;
  uiCardsChanged?: boolean;
  artifactsChanged?: boolean;
}

export interface ChRealtimeOptions {
  /** Debounce interval for streaming followed-thread refreshes (defaults to 100ms). */
  threadDebounceMs?: number;
}

export function isInteractionChange(method: string): boolean {
  return (
    method === "serverRequest/resolved" ||
    method === "mcpServer/elicitation/request" ||
    method === "item/tool/requestUserInput" ||
    method === "codexhost/thread/questions/updated" ||
    method.endsWith("/requestApproval")
  );
}

export function isThreadStatusChange(method: string): boolean {
  return (
    method === "turn/start" ||
    method === "turn/started" ||
    method === "turn/completed" ||
    method === "turn/interrupt" ||
    method === "thread/status/changed"
  );
}

function isUrgentThreadChange(method: string): boolean {
  return (
    method === "turn/started" ||
    method === "turn/completed" ||
    method === "thread/status/changed" ||
    method === "codexhost/thread/configuration/updated" ||
    method === "nativeInteractionError" ||
    isInteractionChange(method)
  );
}

interface FollowedThread {
  count: number;
  controller: AbortController;
  ready?: Promise<void>;
}

/** Coalesce invalidations and project offset-checked live deltas for followed Threads.
 * Any offset mismatch or structural event falls back to bounded absolute snapshots. */
export class ChRealtime {
  private watched = new Map<string, FollowedThread>();
  private dirty = new Set<string>();
  private urgent = new Set<string>();
  private immediate = new Set<string>();
  private running = new Set<string>();
  private triggers = new Map<string, ChRealtimeThreadTrigger>();
  private liveDeltaActive = new Set<string>();
  private structuralDirty = new Set<string>();
  private pendingItemStarts = new Map<string, { count: number; startedItems: Set<string> }>();
  private bufferedDeltas = new Map<string, { events: ChRealtimeItemDelta[]; bytes: number }>();
  private timers = new Map<string, { handle: ReturnType<typeof setTimeout>; fireAt: number }>();
  private catalogReason: "hello" | "changed" | undefined;
  private readonly threadDebounceMs: number;
  private closed = false;
  private sectionsDirty = false;
  private online = false;
  private readonly unsubscribe: () => void;
  constructor(
    private readonly host: NonNullable<ChHostClient["realtime"]>,
    private readonly callbacks: {
      thread: (id: string, trigger?: ChRealtimeThreadTrigger) => Promise<unknown>;
      /** A native `turn/started` or `turn/completed` arrived, before any read is scheduled. */
      turnSeen?: (id: string) => void;
      /** A failed first follow has ended, but the client can still receive a control update. */
      awaitingFirstHistory?: (id: string) => boolean;
      delta?: (event: ChRealtimeItemDelta, options?: ChRealtimeDeltaOptions) => boolean;
      interaction?: (id: string) => void | Promise<unknown>;
      status?: (id: string) => void | Promise<unknown>;
      usage: (id: string) => void;
      catalog: (reason: "hello" | "changed", requireSections: boolean) => Promise<void>;
      catalogInvalidated?: () => void;
      sections?: () => Promise<void>;
      harnessInspection?: () => void;
      archived?: (id: string, archived: boolean) => void;
      deleted?: (id: string) => void;
      connection: (online: boolean) => void;
      /** `full` is the hello's `reset`: the cursor could not be replayed. */
      reset: (epoch: string, full: boolean) => void;
      error: (id: string, error: unknown) => void;
    },
    options: ChRealtimeOptions = {},
  ) {
    this.threadDebounceMs = Math.max(
      DEFAULT_DEBOUNCE_MS,
      options.threadDebounceMs ?? DEFAULT_DEBOUNCE_MS,
    );
    this.unsubscribe = this.host.subscribe(
      (event) => this.receive(event),
      undefined,
      this.callbacks.delta ? { liveDelta: true } : undefined,
    );
  }
  private mergeTrigger(id: string, patch: Partial<ChRealtimeThreadTrigger>): void {
    let current = this.triggers.get(id);
    if (!current) {
      current = {
        reset: false,
        turnStarted: false,
        turnCompleted: false,
        statusChanged: false,
        configChanged: false,
        goalChanged: false,
      };
      this.triggers.set(id, current);
    }
    if (patch.reset) current.reset = true;
    if (patch.turnStarted) current.turnStarted = true;
    if (patch.turnCompleted) current.turnCompleted = true;
    if (patch.statusChanged) current.statusChanged = true;
    if (patch.configChanged) current.configChanged = true;
    if (patch.goalChanged) current.goalChanged = true;
    if (patch.realtimeTranscriptChanged) current.realtimeTranscriptChanged = true;
    if (patch.uiCardsChanged) current.uiCardsChanged = true;
    if (patch.artifactsChanged) current.artifactsChanged = true;
  }
  invalidate(id: string): void {
    if (this.watched.has(id)) {
      this.structuralDirty.add(id);
      this.schedule(id, DEFAULT_DEBOUNCE_MS);
    }
  }
  follow(id: string): () => void {
    let watched = this.watched.get(id);
    if (!watched) {
      watched = { count: 0, controller: new AbortController() };
      this.watched.set(id, watched);
    }
    watched.count++;
    return () => {
      if (--watched.count === 0 && this.watched.get(id) === watched) {
        watched.controller.abort();
        this.watched.delete(id);
        this.liveDeltaActive.delete(id);
        this.structuralDirty.delete(id);
        this.pendingItemStarts.delete(id);
        this.bufferedDeltas.delete(id);
        this.triggers.delete(id);
        this.immediate.delete(id);
      }
    };
  }
  waitForFollow(id: string): Promise<void> | undefined {
    const watched = this.watched.get(id);
    if (this.online && watched && this.host.followThread) {
      if (watched.ready) return watched.ready;
      const invalidate = () => {
        if (this.watched.get(id) !== watched || watched.ready !== ready) return false;
        delete watched.ready;
        return true;
      };
      const ready = this.host
        .followThread(id, watched.controller.signal, () => {
          // A live view must not stay unregistered until some unrelated change re-reads it.
          if (invalidate()) {
            this.structuralDirty.add(id);
            this.schedule(id, FOLLOW_RETRY_MS);
          }
        })
        .catch((error: unknown) => {
          invalidate();
          throw error;
        });
      watched.ready = ready;
      return ready;
    }
  }
  private receive(event: HostClientUpdate): void {
    if (this.closed) return;
    if (event.type === "connection") {
      this.online = event.online;
      this.callbacks.connection(event.online);
      if (!event.online) {
        for (const timer of this.timers.values()) clearTimeout(timer.handle);
        this.timers.clear();
        this.urgent.clear();
        this.immediate.clear();
        this.liveDeltaActive.clear();
        this.structuralDirty.clear();
        this.pendingItemStarts.clear();
        this.bufferedDeltas.clear();
        for (const watched of this.watched.values()) delete watched.ready;
      } else if (this.dirty.size > 0) {
        for (const id of [...this.dirty]) {
          if (id && !this.watched.has(id) && !this.callbacks.awaitingFirstHistory?.(id)) {
            this.dirty.delete(id);
            continue;
          }
          if (id) this.structuralDirty.add(id);
          this.schedule(id, DEFAULT_DEBOUNCE_MS);
        }
      }
      return;
    }
    if (event.type === "hello") {
      this.liveDeltaActive.clear();
      this.structuralDirty.clear();
      this.pendingItemStarts.clear();
      this.bufferedDeltas.clear();
      this.callbacks.reset(event.cursor.epoch, event.reset);
      this.callbacks.catalogInvalidated?.();
      for (const id of this.watched.keys()) {
        this.structuralDirty.add(id);
        this.mergeTrigger(id, { reset: true });
        this.schedule(id, DEFAULT_DEBOUNCE_MS);
      }
      this.catalogReason ??= "hello";
      this.schedule("", DEFAULT_DEBOUNCE_MS);
    } else if (event.type === "projects-changed") {
      this.callbacks.catalogInvalidated?.();
      this.catalogReason = "changed";
      this.schedule("", DEFAULT_DEBOUNCE_MS);
    } else if (event.type === "sections-changed" && this.callbacks.sections) {
      this.callbacks.catalogInvalidated?.();
      this.sectionsDirty = true;
      this.schedule("", DEFAULT_DEBOUNCE_MS);
    } else if (event.type === "harness-inspection-changed") {
      this.callbacks.harnessInspection?.();
    } else if (event.type === "ui-cards-changed") {
      if (event.threadId !== undefined) {
        if (this.watched.has(event.threadId)) {
          this.structuralDirty.add(event.threadId);
          this.mergeTrigger(event.threadId, { uiCardsChanged: true });
          this.schedule(event.threadId, DEFAULT_DEBOUNCE_MS);
        }
      } else if (event.roomId === undefined) {
        for (const id of this.watched.keys()) {
          this.structuralDirty.add(id);
          this.mergeTrigger(id, { uiCardsChanged: true });
          this.schedule(id, DEFAULT_DEBOUNCE_MS);
        }
      }
    } else if (event.type === "artifacts-changed") {
      if (event.threadId !== undefined) {
        if (this.watched.has(event.threadId)) {
          this.mergeTrigger(event.threadId, { artifactsChanged: true });
          this.schedule(event.threadId, DEFAULT_DEBOUNCE_MS);
        }
      } else if (event.roomId === undefined) {
        for (const id of this.watched.keys()) {
          this.mergeTrigger(id, { artifactsChanged: true });
          this.schedule(id, DEFAULT_DEBOUNCE_MS);
        }
      }
    } else if (event.type === "item-delta") {
      if (!this.online || !this.watched.has(event.threadId)) return;
      if (this.running.has(event.threadId)) {
        // Buffer deltas arriving while an authoritative snapshot is in flight so they can be
        // replayed by offset once the snapshot lands instead of starving the fast path.
        const bucket = this.bufferedDeltas.get(event.threadId) ?? { events: [], bytes: 0 };
        const nextBytes = bucket.bytes + Buffer.byteLength(event.delta, "utf8");
        if (
          bucket.events.length >= MAX_BUFFERED_DELTAS_PER_THREAD ||
          nextBytes > MAX_BUFFERED_DELTA_BYTES_PER_THREAD
        ) {
          this.bufferedDeltas.delete(event.threadId);
          this.liveDeltaActive.delete(event.threadId);
          this.structuralDirty.add(event.threadId);
          this.dirty.add(event.threadId);
          this.immediate.add(event.threadId);
          return;
        }
        bucket.events.push(event);
        bucket.bytes = nextBytes;
        this.bufferedDeltas.set(event.threadId, bucket);
        return;
      }
      const allowStart = this.hasPendingItemStart(event.threadId);
      let autoStarted = false;
      if (
        this.callbacks.delta?.(event, {
          allowStart,
          allowOverlap: true,
          onAutoStart: () => {
            autoStarted = true;
          },
        }) === true
      ) {
        this.liveDeltaActive.add(event.threadId);
        if (allowStart && autoStarted) {
          this.consumePendingItemStart(event.threadId, event);
        }
        if (
          !this.structuralDirty.has(event.threadId) &&
          !this.hasPendingItemStart(event.threadId)
        ) {
          this.cancelPendingDeltaTimer(event.threadId);
        }
      } else {
        this.liveDeltaActive.delete(event.threadId);
        this.pendingItemStarts.delete(event.threadId);
        this.structuralDirty.add(event.threadId);
        this.schedule(event.threadId, 0);
      }
    } else if (event.type === "changed") {
      if (
        event.method === "codexhost/thread/usage/updated" ||
        event.method === "thread/tokenUsage/updated" ||
        event.method === "thread/compacted"
      ) {
        if (this.online && this.watched.has(event.threadId)) this.callbacks.usage(event.threadId);
        if (event.method !== "thread/compacted") return;
      }
      if (event.method === "thread/closed") return;
      if (event.method === "turn/started" || event.method === "turn/completed")
        this.callbacks.turnSeen?.(event.threadId);
      if (event.method === "thread/archived" || event.method === "thread/unarchived")
        this.callbacks.archived?.(event.threadId, event.method === "thread/archived");
      if (event.method === "thread/deleted") {
        this.watched.get(event.threadId)?.controller.abort();
        this.watched.delete(event.threadId);
        this.dirty.delete(event.threadId);
        this.urgent.delete(event.threadId);
        this.immediate.delete(event.threadId);
        this.triggers.delete(event.threadId);
        this.liveDeltaActive.delete(event.threadId);
        this.structuralDirty.delete(event.threadId);
        this.pendingItemStarts.delete(event.threadId);
        this.bufferedDeltas.delete(event.threadId);
        const timer = this.timers.get(event.threadId);
        if (timer) {
          clearTimeout(timer.handle);
          this.timers.delete(event.threadId);
        }
        this.callbacks.deleted?.(event.threadId);
      } else if (event.method === DELEGATED_THREAD_ACTIVITY_METHOD) {
        this.callbacks.catalogInvalidated?.();
        this.catalogReason = "changed";
        this.schedule("", DEFAULT_DEBOUNCE_MS);
        return;
      } else if (this.watched.has(event.threadId)) {
        if (event.method === "turn/started") {
          this.mergeTrigger(event.threadId, { turnStarted: true });
        } else if (event.method === "turn/completed") {
          this.liveDeltaActive.delete(event.threadId);
          this.pendingItemStarts.delete(event.threadId);
          this.bufferedDeltas.delete(event.threadId);
          this.mergeTrigger(event.threadId, { turnCompleted: true });
        } else if (event.method === "item/started") {
          this.recordPendingItemStart(event.threadId);
        } else if (event.method === "thread/status/changed") {
          this.mergeTrigger(event.threadId, { statusChanged: true });
        } else if (
          event.method === "codexhost/thread/configuration/updated" ||
          event.method === "thread/settings/updated"
        ) {
          this.mergeTrigger(event.threadId, { configChanged: true });
        } else if (event.method.startsWith("thread/goal/")) {
          this.mergeTrigger(event.threadId, { goalChanged: true });
        }
        if (
          event.method === "thread/realtime/transcript/done" ||
          event.method === "thread/realtime/item/completed" ||
          event.method === "thread/realtime/closed"
        )
          this.mergeTrigger(event.threadId, { realtimeTranscriptChanged: true });
        if (!DELTA_ONLY_METHODS.has(event.method) && event.method !== "item/started") {
          this.structuralDirty.add(event.threadId);
        }
        if (!(DELTA_ONLY_METHODS.has(event.method) && this.liveDeltaActive.has(event.threadId))) {
          this.schedule(
            event.threadId,
            isUrgentThreadChange(event.method) ? DEFAULT_DEBOUNCE_MS : this.threadDebounceMs,
          );
        }
      } else if (
        (event.method === "turn/started" ||
          event.method === "turn/completed" ||
          event.method === "item/started" ||
          event.method === "item/completed") &&
        this.callbacks.awaitingFirstHistory?.(event.threadId)
      ) {
        this.schedule(event.threadId);
      } else if (this.online && isInteractionChange(event.method)) {
        void Promise.resolve(this.callbacks.interaction?.(event.threadId)).catch(
          (error: unknown) => {
            this.callbacks.error(event.threadId, error);
          },
        );
      } else if (this.online && isThreadStatusChange(event.method)) {
        void Promise.resolve(this.callbacks.status?.(event.threadId)).catch((error: unknown) => {
          this.callbacks.error(event.threadId, error);
        });
      }
      if (
        event.method.startsWith("thread/") ||
        event.method === "turn/started" ||
        event.method === "turn/completed" ||
        event.method === "codexhost/thread/pins/changed" ||
        event.method === "codexhost/thread/tree/changed"
      ) {
        this.callbacks.catalogInvalidated?.();
        this.catalogReason = "changed";
        this.schedule("", DEFAULT_DEBOUNCE_MS);
      }
    }
  }
  private recordPendingItemStart(id: string): void {
    const entry = this.pendingItemStarts.get(id);
    if (entry) {
      entry.count += 1;
    } else {
      this.pendingItemStarts.set(id, { count: 1, startedItems: new Set() });
    }
  }
  private hasPendingItemStart(id: string): boolean {
    return (this.pendingItemStarts.get(id)?.count ?? 0) > 0;
  }
  private consumePendingItemStart(id: string, event: ChRealtimeItemDelta): void {
    const entry = this.pendingItemStarts.get(id);
    if (!entry || entry.count <= 0) return;
    const itemKey = `${event.turnId}\0${event.itemId}`;
    if (entry.startedItems.has(itemKey)) return;
    entry.startedItems.add(itemKey);
    entry.count -= 1;
    if (entry.count <= 0) {
      this.pendingItemStarts.delete(id);
    }
  }
  private cancelPendingDeltaTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer.handle);
      this.timers.delete(id);
    }
    this.dirty.delete(id);
    this.urgent.delete(id);
    this.immediate.delete(id);
  }
  private schedule(id: string, delay?: number, firstHistoryRetry = false): void {
    const effectiveDelay = delay ?? (id ? this.threadDebounceMs : DEFAULT_DEBOUNCE_MS);
    this.dirty.add(id);
    if (id && effectiveDelay === 0) this.immediate.add(id);
    else if (id && effectiveDelay <= DEFAULT_DEBOUNCE_MS) this.urgent.add(id);
    if (!this.online || this.closed || this.running.has(id)) return;
    const fireAt = Date.now() + effectiveDelay;
    const existing = this.timers.get(id);
    if (existing) {
      if (fireAt >= existing.fireAt) return;
      clearTimeout(existing.handle);
    }
    const handle = setTimeout(() => {
      this.timers.delete(id);
      void this.reconcile(id, firstHistoryRetry);
    }, effectiveDelay);
    handle.unref();
    this.timers.set(id, { handle, fireAt });
  }
  private async reconcile(id: string, firstHistoryRetry: boolean): Promise<void> {
    const trigger: ChRealtimeThreadTrigger | undefined = id
      ? (this.triggers.get(id) ?? {
          reset: false,
          turnStarted: false,
          turnCompleted: false,
          statusChanged: false,
          configChanged: false,
          goalChanged: false,
        })
      : undefined;
    if (id) {
      this.triggers.delete(id);
      this.structuralDirty.delete(id);
      this.pendingItemStarts.delete(id);
    }
    this.dirty.delete(id);
    this.urgent.delete(id);
    this.immediate.delete(id);
    if (this.closed || !this.online) return;
    const unwatched = !!id && !this.watched.has(id);
    if (unwatched && !this.callbacks.awaitingFirstHistory?.(id)) return;
    this.running.add(id);
    const catalogReason = id ? undefined : this.catalogReason;
    if (!id) this.catalogReason = undefined;
    const sections = !id && this.sectionsDirty ? this.callbacks.sections : undefined;
    if (sections) this.sectionsDirty = false;
    let retryDelay: number | undefined;
    let waitForReconnect = false;
    let reconcileFailed = false;
    try {
      if (id) await this.callbacks.thread(id, trigger);
      else if (catalogReason) await this.callbacks.catalog(catalogReason, Boolean(sections));
      else if (sections) await sections();
    } catch (error) {
      reconcileFailed = true;
      // The dirty bit was consumed before the read. Anything queued since then
      // belongs to a newer change, even if this error closed the last follower.
      if (id && isInitialHistoryUnavailable(error)) return;
      if (unwatched) {
        if (this.closed || !this.callbacks.awaitingFirstHistory?.(id)) return;
        this.callbacks.error(id, error);
        if (this.dirty.has(id)) return;
        // A transport failure can consume the last completion. Allow one retry,
        // then leave it pending for a reconnect or a new event, without polling.
        this.dirty.add(id);
        waitForReconnect = firstHistoryRetry;
        retryDelay = FOLLOW_RETRY_MS;
        return;
      }
      if (sections) this.sectionsDirty = true;
      if (id) this.structuralDirty.add(id);
      if (
        id &&
        trigger &&
        (trigger.reset ||
          trigger.turnStarted ||
          trigger.turnCompleted ||
          trigger.statusChanged ||
          trigger.configChanged ||
          trigger.goalChanged ||
          trigger.realtimeTranscriptChanged ||
          trigger.uiCardsChanged ||
          trigger.artifactsChanged)
      ) {
        this.mergeTrigger(id, trigger);
      }
      this.callbacks.error(id, error);
      this.dirty.add(id);
      if (catalogReason) this.catalogReason ??= catalogReason;
      retryDelay = 1000;
    } finally {
      this.running.delete(id);
      if (id) {
        const queued = this.bufferedDeltas.get(id);
        this.bufferedDeltas.delete(id);
        if (
          queued &&
          queued.events.length > 0 &&
          !reconcileFailed &&
          this.online &&
          !this.closed &&
          this.watched.has(id)
        ) {
          let allApplied = true;
          for (const deltaEvent of queued.events) {
            const allowStart = this.hasPendingItemStart(id);
            let autoStarted = false;
            if (
              this.callbacks.delta?.(deltaEvent, {
                allowStart,
                allowOverlap: true,
                onAutoStart: () => {
                  autoStarted = true;
                },
              }) === true
            ) {
              if (allowStart && autoStarted) {
                this.consumePendingItemStart(id, deltaEvent);
              }
            } else {
              allApplied = false;
              break;
            }
          }
          if (allApplied) {
            this.liveDeltaActive.add(id);
            if (!this.structuralDirty.has(id) && !this.hasPendingItemStart(id)) {
              this.dirty.delete(id);
              this.urgent.delete(id);
              this.immediate.delete(id);
            }
          } else {
            this.liveDeltaActive.delete(id);
            this.pendingItemStarts.delete(id);
            this.structuralDirty.add(id);
            this.dirty.add(id);
            this.immediate.add(id);
          }
        }
      }
      if (!waitForReconnect && this.dirty.has(id)) {
        const nextDelay =
          retryDelay ??
          (id
            ? this.immediate.has(id)
              ? 0
              : this.urgent.has(id)
                ? DEFAULT_DEBOUNCE_MS
                : this.threadDebounceMs
            : DEFAULT_DEBOUNCE_MS);
        this.schedule(id, nextDelay, unwatched && retryDelay !== undefined);
      }
    }
  }
  close(): void {
    this.closed = true;
    this.unsubscribe();
    for (const timer of this.timers.values()) clearTimeout(timer.handle);
    this.timers.clear();
    for (const watched of this.watched.values()) watched.controller.abort();
    this.watched.clear();
    this.dirty.clear();
    this.urgent.clear();
    this.immediate.clear();
    this.triggers.clear();
    this.liveDeltaActive.clear();
    this.structuralDirty.clear();
    this.pendingItemStarts.clear();
    this.bufferedDeltas.clear();
  }
}
