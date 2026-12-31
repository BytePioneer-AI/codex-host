import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  idleReleaseSettingsSchema,
  type IdleReleaseSettings,
  type LoadedSession,
} from "@codexhost/shared-contracts";
import type { DesktopRequestQueue } from "./desktop-request-queue.js";
import { ClientChannelRequestError } from "./client-channel-error.js";

const CHECK_INTERVAL_MS = 60_000;
const UNSUBSCRIBE_TIMEOUT_MS = 30_000;

interface TrackedNativeThread {
  lastActivity: number;
  ephemeral: boolean;
  title?: string | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function nativeThreadIdFromParams(params: Record<string, unknown>): string | undefined {
  const direct = nonEmptyString(params.threadId);
  if (direct) return direct;
  const thread = isRecord(params.thread) ? nonEmptyString(params.thread.id) : undefined;
  if (thread) return thread;
  const turn = isRecord(params.turn) ? nonEmptyString(params.turn.threadId) : undefined;
  if (turn) return turn;
  return isRecord(params.item) ? nonEmptyString(params.item.threadId) : undefined;
}

function nativeThreadTitle(thread: unknown): string | undefined {
  if (!isRecord(thread)) return undefined;
  return (
    nonEmptyString(thread.name) ?? nonEmptyString(thread.title) ?? nonEmptyString(thread.preview)
  );
}

const NATIVE_ACTIVITY_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "thread/name/set",
  "thread/settings/update",
  "thread/compact/start",
  "thread/rollback",
  "thread/revert",
  "codexhost/thread/rewind",
  "thread/shellCommand",
  "thread/inject_items",
  "thread/queue/add",
  "thread/queue/update",
  "thread/queue/delete",
  "thread/queue/reorder",
  "thread/queue/start",
  "codexhost/thread/collaboration-mode/select",
  "codexhost/thread/queue/send-now",
]);

/** Read-only metadata/history RPCs must not refresh an idle native Thread's release clock. */
export function isNativeThreadActivityMethod(method: string): boolean {
  return (
    NATIVE_ACTIVITY_METHODS.has(method) ||
    method.startsWith("turn/") ||
    method.startsWith("review/") ||
    method.startsWith("thread/realtime/") ||
    method.startsWith("thread/backgroundTerminals/")
  );
}

/**
 * Unsubscribes idle native Codex Threads held by the shared Host's own official
 * connection so `app-server` can unload them and reap per-Thread MCP children.
 */
export class NativeThreadIdleRelease {
  readonly #threads = new Map<string, TrackedNativeThread>();
  readonly #followers = new Map<string, number>();
  readonly #operations = new Map<string, number>();
  readonly #closing = new Map<string, { settled: Promise<void>; deadline: Promise<void> }>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #scheduled = new Set<string>();
  /** Nothing is released until the Host applies the saved or default preference. */
  #settings: IdleReleaseSettings = { ...DEFAULT_IDLE_RELEASE_SETTINGS, enabled: false };
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(
    private readonly options: {
      isRunning(threadId: string): boolean;
      canRelease(threadId: string): boolean;
      mustStaySubscribed?(threadId: string, ephemeral: boolean): Promise<boolean>;
      unsubscribe(threadId: string): Promise<void>;
      onUnsubscribed?(threadId: string): void;
      queue: DesktopRequestQueue;
      diagnose(error: unknown): void;
      unsubscribeTimeoutMs?: number;
    },
  ) {}

  configure(value: unknown): IdleReleaseSettings {
    const settings = idleReleaseSettingsSchema.parse(value);
    if (this.#stopped) throw new Error("Host is shutting down");
    this.#settings = settings;
    if (settings.enabled && !this.#timer) {
      this.#timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
      this.#timer.unref();
    } else if (!settings.enabled && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    return { ...settings };
  }

  track(threadId: string, title?: string, ephemeral?: boolean): void {
    const previous = this.#threads.get(threadId);
    const resolvedTitle = title ?? previous?.title;
    this.#threads.set(threadId, {
      lastActivity: Date.now(),
      ephemeral: ephemeral ?? previous?.ephemeral ?? false,
      ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
    });
  }

  touch(threadId: string, title?: string): void {
    const state = this.#threads.get(threadId);
    if (!state) return;
    state.lastActivity = Date.now();
    if (title !== undefined) state.title = title;
  }

  follow(threadId: string): () => void {
    this.#followers.set(threadId, (this.#followers.get(threadId) ?? 0) + 1);
    return () => {
      const count = this.#followers.get(threadId)!;
      if (count > 1) this.#followers.set(threadId, count - 1);
      else {
        this.#followers.delete(threadId);
        this.touch(threadId);
      }
    };
  }

  forget(threadId: string): void {
    this.#threads.delete(threadId);
  }

  reset(): void {
    this.#threads.clear();
    this.#closing.clear();
  }

  has(threadId: string): boolean {
    return this.#threads.has(threadId);
  }

  /** Serialize with any in-flight idle unsubscribe before checking native subscription state. */
  async runOperation<T>(
    threadId: string | undefined,
    operation: () => Promise<T>,
    options?: { touch?: boolean; waitForUnsubscribe?: boolean },
  ): Promise<T> {
    if (threadId) {
      let closing;
      while ((closing = this.#closing.get(threadId))) {
        await (options?.waitForUnsubscribe ? closing.settled : closing.deadline);
        if (this.#closing.get(threadId) === closing)
          throw new ClientChannelRequestError(
            -32078,
            "Codex is still confirming the idle unsubscribe. This request was not sent. Retry after the Thread finishes closing.",
          );
      }
    }
    const touch = options?.touch ?? true;
    if (threadId) this.#operations.set(threadId, (this.#operations.get(threadId) ?? 0) + 1);
    const task = Promise.resolve()
      .then(operation)
      .finally(() => {
        if (threadId) {
          if (touch) this.touch(threadId);
          const remaining = (this.#operations.get(threadId) ?? 1) - 1;
          if (remaining > 0) this.#operations.set(threadId, remaining);
          else this.#operations.delete(threadId);
        }
        this.#pending.delete(task);
      });
    this.#pending.add(task);
    return task;
  }

  /** Read only: never opens a Thread or refreshes its activity clock. */
  list(): LoadedSession[] {
    const now = Date.now();
    return [...this.#threads.entries()].map(([threadId, state]) => {
      const inactiveMs = Math.max(0, now - state.lastActivity);
      let status: LoadedSession["state"] = "idle";
      let reason: LoadedSession["reason"] = "none";
      // A timed-out unsubscribe is still in flight until it settles.
      if (this.#closing.has(threadId)) {
        status = "closing";
      } else if (this.options.isRunning(threadId)) {
        status = "running";
        reason = "operation";
      } else if (this.#operations.has(threadId)) {
        status = "busy";
        reason = "operation";
      } else if (this.#followers.has(threadId) || !this.options.canRelease(threadId)) {
        status = "busy";
        reason = "background";
      } else if (!this.#settings.enabled) {
        reason = "disabled";
      } else if (inactiveMs < this.#settings.timeoutMinutes * 60_000) {
        reason = "timeout";
      }
      return {
        threadId,
        title: state.title ?? threadId,
        harnessId: "codex",
        state: status,
        reason,
        inactiveMs,
      };
    });
  }

  #eligible(threadId: string): boolean {
    const state = this.#threads.get(threadId);
    return (
      !this.#stopped &&
      this.#settings.enabled &&
      !!state &&
      !this.#closing.has(threadId) &&
      !this.#operations.has(threadId) &&
      !this.#followers.has(threadId) &&
      !this.options.isRunning(threadId) &&
      this.options.canRelease(threadId) &&
      Date.now() - state.lastActivity >= this.#settings.timeoutMinutes * 60_000
    );
  }

  check(): void {
    for (const threadId of [...this.#threads.keys()]) {
      if (this.#scheduled.has(threadId) || !this.#eligible(threadId)) continue;
      this.#scheduled.add(threadId);
      const task = this.options.queue
        .run(threadId, async () => {
          // Requests, Turns, or settings may have changed while this candidate was queued.
          if (!this.#eligible(threadId)) return;
          if (this.options.mustStaySubscribed) {
            const candidate = this.#threads.get(threadId)!;
            if (await this.options.mustStaySubscribed(threadId, candidate.ephemeral)) return;
            if (candidate !== this.#threads.get(threadId) || !this.#eligible(threadId)) return;
          }
          await this.#release(threadId);
        })
        .catch(this.options.diagnose)
        .finally(() => this.#scheduled.delete(threadId));
      this.#pending.add(task);
      void task.finally(() => this.#pending.delete(task));
    }
  }

  async #release(threadId: string): Promise<void> {
    const state = this.#threads.get(threadId);
    if (!state) return;
    let timeout: NodeJS.Timeout | undefined;
    const settlement = Promise.resolve()
      .then(() => this.options.unsubscribe(threadId))
      .then(() => {
        if (this.#closing.get(threadId)?.settled !== settlement) return;
        const current = this.#threads.get(threadId);
        if (!current || current === state) {
          this.#threads.delete(threadId);
          this.options.onUnsubscribed?.(threadId);
        }
      })
      .catch(this.options.diagnose)
      .finally(() => {
        if (this.#closing.get(threadId)?.settled === settlement) this.#closing.delete(threadId);
      });
    // At the deadline free the queue and answer foreground callers. A group wake can wait for the receipt.
    const deadline = Promise.race([
      settlement,
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          this.options.diagnose(new Error("Official Thread unsubscribe timed out"));
          resolve();
        }, this.options.unsubscribeTimeoutMs ?? UNSUBSCRIBE_TIMEOUT_MS);
        timeout.unref();
      }),
    ]);
    this.#closing.set(threadId, { settled: settlement, deadline });
    try {
      await deadline;
    } finally {
      clearTimeout(timeout);
    }
  }

  disable(): void {
    this.#settings = { ...this.#settings, enabled: false };
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  stop(): void {
    this.#stopped = true;
    this.disable();
  }

  async drain(): Promise<void> {
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
  }
}

export function observeOfficialResponseForIdleRelease(
  idleRelease: NativeThreadIdleRelease,
  method: string,
  params: JsonObject,
  response: JsonObject,
  onUnsubscribed?: (threadId: string) => void,
): void {
  if (isRecord(response.error)) return;
  const threadId = nativeThreadIdFromParams(params);
  if (
    method === "thread/unsubscribe" ||
    method === "thread/archive" ||
    method === "thread/delete"
  ) {
    if (!threadId) return;
    idleRelease.forget(threadId);
    if (method === "thread/unsubscribe") onUnsubscribed?.(threadId);
    return;
  }
  if (method === "thread/name/set") {
    if (threadId) idleRelease.touch(threadId, nonEmptyString(params.name));
    return;
  }
  if (method !== "thread/start" && method !== "thread/resume" && method !== "thread/fork") return;
  if (method === "thread/start" && params.threadSource === "thread_title") return;
  const result = isRecord(response.result) ? response.result : undefined;
  const thread = result && isRecord(result.thread) ? result.thread : undefined;
  const resultId = thread ? nonEmptyString(thread.id) : undefined;
  if (method === "thread/fork" && (!resultId || resultId === params.threadId)) return;
  const openedId = resultId ?? (method === "thread/resume" ? threadId : undefined);
  if (openedId) {
    idleRelease.track(
      openedId,
      nativeThreadTitle(thread),
      typeof thread?.ephemeral === "boolean" ? thread.ephemeral : undefined,
    );
  }
}

export function observeOfficialOutputForIdleRelease(
  idleRelease: NativeThreadIdleRelease,
  value: JsonValue,
): void {
  if (!isRecord(value) || typeof value.method !== "string") return;
  const params = isRecord(value.params) ? value.params : {};
  const threadId = nativeThreadIdFromParams(params);
  if (!threadId) return;
  if (
    value.method === "thread/closed" ||
    value.method === "thread/deleted" ||
    (value.method === "thread/status/changed" &&
      isRecord(params.status) &&
      params.status.type === "notLoaded")
  ) {
    idleRelease.forget(threadId);
    return;
  }
  if (value.method === "thread/name/updated") {
    idleRelease.touch(threadId, nonEmptyString(params.threadName) ?? nonEmptyString(params.name));
    return;
  }
  if (
    value.method.startsWith("turn/") ||
    value.method.startsWith("item/") ||
    value.method === "thread/settings/updated" ||
    value.method === "thread/queue/changed" ||
    value.method === "serverRequest/resolved" ||
    "id" in value
  ) {
    idleRelease.touch(threadId);
  }
}
