import type { HostClientUpdate } from "@codexhost/desktop-control";
import type { ChHostClient } from "./ch-host-client.ts";

const DEFAULT_DEBOUNCE_MS = 100;
const FOLLOW_RETRY_MS = 1000;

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

/** Coalesce invalidations, not tokens. Only followed Threads read bounded absolute
 * state; a change arriving during a read schedules another reconciliation. */
export class ChRealtime {
  private watched = new Map<string, FollowedThread>();
  private dirty = new Set<string>();
  private urgent = new Set<string>();
  private running = new Set<string>();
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
      thread: (id: string) => Promise<unknown>;
      interaction?: (id: string) => void | Promise<unknown>;
      usage: (id: string) => void;
      catalog: (reason: "hello" | "changed", requireSections: boolean) => Promise<void>;
      sections?: () => Promise<void>;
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
    this.unsubscribe = this.host.subscribe((event) => this.receive(event));
  }
  invalidate(id: string): void {
    if (this.watched.has(id)) this.schedule(id, DEFAULT_DEBOUNCE_MS);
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
          if (invalidate()) this.schedule(id, FOLLOW_RETRY_MS);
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
        for (const watched of this.watched.values()) delete watched.ready;
      } else if (this.dirty.size > 0) {
        for (const id of [...this.dirty]) {
          if (id && !this.watched.has(id)) {
            this.dirty.delete(id);
            continue;
          }
          this.schedule(id, DEFAULT_DEBOUNCE_MS);
        }
      }
      return;
    }
    if (event.type === "hello") {
      this.callbacks.reset(event.cursor.epoch, event.reset);
      for (const id of this.watched.keys()) this.schedule(id, DEFAULT_DEBOUNCE_MS);
      this.catalogReason ??= "hello";
      this.schedule("", DEFAULT_DEBOUNCE_MS);
    } else if (event.type === "projects-changed") {
      this.catalogReason = "changed";
      this.schedule("", DEFAULT_DEBOUNCE_MS);
    } else if (event.type === "sections-changed" && this.callbacks.sections) {
      this.sectionsDirty = true;
      this.schedule("", DEFAULT_DEBOUNCE_MS);
    } else if (event.type === "changed") {
      if (
        event.method === "codexhost/thread/usage/updated" ||
        event.method === "thread/tokenUsage/updated"
      ) {
        if (this.online && this.watched.has(event.threadId)) this.callbacks.usage(event.threadId);
        return;
      }
      if (event.method === "thread/closed") return;
      if (event.method === "thread/archived" || event.method === "thread/unarchived")
        this.callbacks.archived?.(event.threadId, event.method === "thread/archived");
      if (event.method === "thread/deleted") {
        this.watched.get(event.threadId)?.controller.abort();
        this.watched.delete(event.threadId);
        this.dirty.delete(event.threadId);
        this.urgent.delete(event.threadId);
        const timer = this.timers.get(event.threadId);
        if (timer) {
          clearTimeout(timer.handle);
          this.timers.delete(event.threadId);
        }
        this.callbacks.deleted?.(event.threadId);
      } else if (this.watched.has(event.threadId)) {
        this.schedule(
          event.threadId,
          isUrgentThreadChange(event.method) ? DEFAULT_DEBOUNCE_MS : this.threadDebounceMs,
        );
      } else if (this.online && isInteractionChange(event.method)) {
        void Promise.resolve(this.callbacks.interaction?.(event.threadId)).catch(
          (error: unknown) => {
            this.callbacks.error(event.threadId, error);
          },
        );
      }
      if (
        event.method.startsWith("thread/") ||
        event.method === "turn/started" ||
        event.method === "turn/completed" ||
        event.method === "codexhost/thread/pins/changed" ||
        event.method === "codexhost/thread/tree/changed"
      ) {
        this.catalogReason = "changed";
        this.schedule("", DEFAULT_DEBOUNCE_MS);
      }
    }
  }
  private schedule(id: string, delay?: number): void {
    const effectiveDelay = delay ?? (id ? this.threadDebounceMs : DEFAULT_DEBOUNCE_MS);
    this.dirty.add(id);
    if (id && effectiveDelay <= DEFAULT_DEBOUNCE_MS) this.urgent.add(id);
    if (!this.online || this.closed || this.running.has(id)) return;
    const fireAt = Date.now() + effectiveDelay;
    const existing = this.timers.get(id);
    if (existing) {
      if (fireAt >= existing.fireAt) return;
      clearTimeout(existing.handle);
    }
    const handle = setTimeout(() => {
      this.timers.delete(id);
      void this.reconcile(id);
    }, effectiveDelay);
    handle.unref();
    this.timers.set(id, { handle, fireAt });
  }
  private async reconcile(id: string): Promise<void> {
    this.dirty.delete(id);
    this.urgent.delete(id);
    if (this.closed || !this.online || (id && !this.watched.has(id))) return;
    this.running.add(id);
    const catalogReason = id ? undefined : this.catalogReason;
    if (!id) this.catalogReason = undefined;
    const sections = !id && this.sectionsDirty ? this.callbacks.sections : undefined;
    if (sections) this.sectionsDirty = false;
    let retryDelay: number | undefined;
    try {
      if (id) await this.callbacks.thread(id);
      else if (catalogReason) await this.callbacks.catalog(catalogReason, Boolean(sections));
      else if (sections) await sections();
    } catch (error) {
      if (sections) this.sectionsDirty = true;
      this.callbacks.error(id, error);
      this.dirty.add(id);
      if (catalogReason) this.catalogReason ??= catalogReason;
      retryDelay = 1000;
    } finally {
      this.running.delete(id);
      if (this.dirty.has(id)) {
        const nextDelay =
          retryDelay ??
          (id
            ? this.urgent.has(id)
              ? DEFAULT_DEBOUNCE_MS
              : this.threadDebounceMs
            : DEFAULT_DEBOUNCE_MS);
        this.schedule(id, nextDelay);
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
  }
}
