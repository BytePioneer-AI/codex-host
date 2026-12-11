import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  IDLE_RELEASE_MAX_IDLE_SESSIONS_DEFAULT,
  idleReleaseSettingsSchema,
  type IdleReleaseSettings,
  type LoadedSession,
} from "@codexhost/shared-contracts";
import type { ExternalThread } from "./external-thread-runtime.js";
import type { DesktopRequestQueue } from "./desktop-request-queue.js";

const CHECK_INTERVAL_MS = 60_000;
const CLOSE_TIMEOUT_MS = 60_000;
const CLOSE_FAILURE =
  "External Session shutdown could not be confirmed. Retry after shutdown completes. If the Session stays blocked, stop any residual Harness processes and restart the codexhost Host.";

interface Activity {
  lastActivity: number;
  outputFailed: boolean;
  closeFailed: boolean;
  closeConfirmed: boolean;
}

/** Why a Thread is not idle, in `list()` precedence order. */
type ReleaseBlocker =
  "closeFailed" | "closing" | "running" | "persistence" | "identity" | "operation" | "background";

export interface ReleaseIdleResult {
  readonly released: Array<{ readonly threadId: string; readonly harnessId: string }>;
  readonly skipped: Array<{
    readonly threadId: string;
    readonly harnessId: string;
    readonly reason: LoadedSession["reason"];
  }>;
}

/** Host-only coordination. Native background work is judged by `canRelease` (via `HarnessSession.hasBackgroundWork`). */
export class ExternalThreadIdleRelease {
  readonly #activity = new WeakMap<ExternalThread, Activity>();
  readonly #operations = new Map<string, number>();
  readonly #closing = new Map<string, Promise<void>>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #scheduled = new Set<string>();
  readonly #archivedReleases = new Map<string, { thread: ExternalThread }>();
  /** Nothing is released until the Host applies the saved or default preference. */
  #settings: IdleReleaseSettings = { ...DEFAULT_IDLE_RELEASE_SETTINGS, enabled: false };
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(
    private readonly options: {
      threads(): ExternalThread[];
      get(id: string): ExternalThread | undefined;
      remove(id: string): void;
      canRelease(thread: ExternalThread): boolean;
      onClosed?(thread: ExternalThread): Promise<void>;
      queue: DesktopRequestQueue;
      diagnose(error: unknown): void;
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

  touch(thread: ExternalThread): void {
    const state = this.#activity.get(thread);
    if (state) state.lastActivity = Date.now();
    else
      this.#activity.set(thread, {
        lastActivity: Date.now(),
        outputFailed: false,
        closeFailed: false,
        closeConfirmed: false,
      });
  }

  outputFailed(thread: ExternalThread): void {
    this.touch(thread);
    const state = this.#activity.get(thread);
    if (state) state.outputFailed = true;
  }

  /** After a successful Session revival, allow idle release again. */
  clearOutputFailed(thread: ExternalThread): void {
    const state = this.#activity.get(thread);
    if (state) {
      state.outputFailed = false;
      state.lastActivity = Date.now();
    } else {
      this.touch(thread);
    }
  }

  failure(thread: ExternalThread): string | undefined {
    return this.#activity.get(thread)?.closeFailed ? CLOSE_FAILURE : undefined;
  }

  /** Called from the Thread's serialized lifecycle after waiting for the bounded close. */
  retireConfirmedRelease(thread: ExternalThread): boolean {
    const state = this.#activity.get(thread);
    if (
      !state?.closeFailed ||
      !state.closeConfirmed ||
      !this.#hasPersistedIdentity(thread, state) ||
      this.options.get(thread.id) !== thread
    ) {
      return false;
    }
    this.options.remove(thread.id);
    return true;
  }

  #hasPersistedIdentity(thread: ExternalThread, state: Activity): boolean {
    return (
      !state.outputFailed &&
      !thread.persistenceError &&
      thread.record.state === "ready" &&
      !!thread.record.nativeSessionRef
    );
  }

  async waitForClose(id: string): Promise<void> {
    await this.#closing.get(id);
  }

  /** Acquire before resolving a Session, not after an await has exposed its reference. */
  async runOperation<T>(
    id: string | undefined,
    operation: () => Promise<T>,
    options?: { touch?: boolean },
  ): Promise<T> {
    if (this.#stopped) throw new Error("Host is shutting down");
    if (id) {
      while (this.#closing.has(id)) await this.#closing.get(id);
    }
    if (this.#stopped) throw new Error("Host is shutting down");
    return this.#track(id, operation, true, options?.touch ?? true);
  }

  /** Closing may emit outputs: consume them without waiting on the close being drained. */
  consumeOutput<T>(
    thread: ExternalThread,
    operation: () => Promise<T>,
    options?: { touch?: boolean },
  ): Promise<T> {
    const touch = options?.touch ?? true;
    if (touch) this.touch(thread);
    return this.#track(thread.id, operation, false, touch);
  }

  #track<T>(
    id: string | undefined,
    operation: () => Promise<T>,
    drain = true,
    touch = true,
  ): Promise<T> {
    if (id) this.#operations.set(id, (this.#operations.get(id) ?? 0) + 1);
    const task = Promise.resolve()
      .then(operation)
      .finally(() => {
        if (id) {
          if (touch) {
            const thread = this.options.get(id);
            if (thread) this.touch(thread);
          }
          const remaining = (this.#operations.get(id) ?? 1) - 1;
          if (remaining) this.#operations.set(id, remaining);
          else this.#operations.delete(id);
        }
        this.#pending.delete(task);
      });
    if (drain) this.#pending.add(task);
    return task;
  }

  /** Read only: never resolve a Session or touch its activity clock. */
  list(): LoadedSession[] {
    const now = Date.now();
    const overCapIds = this.#collectOverCapThreadIds();
    return this.options.threads().flatMap<LoadedSession>((thread) => {
      const activity = this.#activity.get(thread);
      const inactiveMs = Math.max(0, now - (activity?.lastActivity ?? now));
      const blocker = this.#releaseBlocker(thread, activity);
      let state: LoadedSession["state"] = "idle";
      let reason: LoadedSession["reason"] = "none";
      switch (blocker) {
        case "closeFailed":
          state = "failed";
          reason = "closeFailed";
          break;
        case "closing":
          state = "closing";
          break;
        case "running":
          state = "running";
          reason = "operation";
          break;
        case "persistence":
          state = "blocked";
          reason = "persistence";
          break;
        case "identity":
          // Keep the Host Thread for failed-Turn history and retries after the native process exits.
          if (
            thread.session.failedStartupReleased &&
            !thread.record.subagent &&
            !thread.record.nativeSessionRef &&
            thread.record.failedTurns?.length &&
            !this.#operations.has(thread.id) &&
            this.options.canRelease(thread)
          )
            return [];
          state = "blocked";
          reason = "identity";
          break;
        case "operation":
        case "background":
          state = "busy";
          reason = blocker;
          break;
        default:
          if (!this.#settings.enabled) reason = "disabled";
          else if (
            inactiveMs < this.#settings.timeoutMinutes * 60_000 &&
            !overCapIds.has(thread.id)
          ) {
            reason = "timeout";
          }
      }
      return {
        threadId: thread.id,
        title: thread.record.title ?? thread.id,
        harnessId: thread.harnessId,
        state,
        reason,
        inactiveMs,
      };
    });
  }

  #maxIdleSessions(): number {
    return this.#settings.maxIdleSessions ?? IDLE_RELEASE_MAX_IDLE_SESSIONS_DEFAULT;
  }

  /**
   * Safety gate for timeout expiration, per-Harness LRU soft-cap eviction, and explicit release.
   * Explicit `enabled: false` disables automatic release only: `requireEnabled: false` drops that
   * single preference check and keeps every other gate.
   */
  #canEvictWhenIdle(
    thread: ExternalThread,
    options?: { requireEnabled?: boolean },
  ): Activity | undefined {
    if (this.#releaseSkipReason(thread, options?.requireEnabled ?? true)) return undefined;
    return this.#activity.get(thread);
  }

  /**
   * The `list()` reason a Thread cannot release its Native Session now; `undefined` when it can.
   * `requireEnabled: false` is the explicit-release view, which drops only the `disabled` reason.
   */
  #releaseSkipReason(
    thread: ExternalThread,
    requireEnabled: boolean,
  ): LoadedSession["reason"] | undefined {
    const state = this.#activity.get(thread);
    if (this.#stopped || (requireEnabled && !this.#settings.enabled)) return "disabled";
    // Without an activity clock a Thread reads as never idle, as `list()` reports it.
    if (!state) return "timeout";
    // A Thread another instance replaced is no longer this instance's to release.
    if (this.options.get(thread.id) !== thread) return "operation";
    const blocker = this.#releaseBlocker(thread, state);
    switch (blocker) {
      case undefined:
        return undefined;
      case "closing":
      case "running":
        return "operation";
      default:
        return blocker;
    }
  }

  #releaseBlocker(
    thread: ExternalThread,
    activity: Activity | undefined,
  ): ReleaseBlocker | undefined {
    if (activity?.closeFailed) return "closeFailed";
    if (this.#closing.has(thread.id)) return "closing";
    if (thread.running || thread.activeTurnId || thread.admittingTurnId) return "running";
    if (thread.persistenceError || activity?.outputFailed) return "persistence";
    if (
      thread.record.subagent ||
      thread.record.state !== "ready" ||
      !thread.record.nativeSessionRef ||
      (thread.pendingIdentityTurns?.length ?? 0) > 0
    )
      return "identity";
    if (this.#operations.has(thread.id)) return "operation";
    if (!this.options.canRelease(thread)) return "background";
    return undefined;
  }

  #collectOverCapThreadIds(selfId?: string): Set<string> {
    const overCap = new Set<string>();
    if (this.#stopped || !this.#settings.enabled) return overCap;
    const maxIdle = this.#maxIdleSessions();
    const byHarness = new Map<string, Array<{ thread: ExternalThread; lastActivity: number }>>();
    for (const thread of this.options.threads()) {
      if (thread.id !== selfId && this.#scheduled.has(thread.id)) continue;
      const state = this.#canEvictWhenIdle(thread);
      if (!state) continue;
      let group = byHarness.get(thread.harnessId);
      if (!group) {
        group = [];
        byHarness.set(thread.harnessId, group);
      }
      group.push({ thread, lastActivity: state.lastActivity });
    }
    for (const group of byHarness.values()) {
      if (group.length <= maxIdle) continue;
      group.sort((a, b) => a.lastActivity - b.lastActivity);
      const excess = group.length - maxIdle;
      for (let index = 0; index < excess; index += 1) {
        const candidate = group[index];
        if (candidate) overCap.add(candidate.thread.id);
      }
    }
    return overCap;
  }

  #eligible(thread: ExternalThread, overCapIds?: ReadonlySet<string>): boolean {
    const state = this.#canEvictWhenIdle(thread);
    if (!state) return false;
    if (Date.now() - state.lastActivity >= this.#settings.timeoutMinutes * 60_000) return true;
    return (overCapIds ?? this.#collectOverCapThreadIds(thread.id)).has(thread.id);
  }

  check(): void {
    const overCapIds = this.#collectOverCapThreadIds();
    const candidates: Array<{ thread: ExternalThread; lastActivity: number }> = [];
    for (const thread of this.options.threads()) {
      if (this.#scheduled.has(thread.id)) continue;
      const state = this.#canEvictWhenIdle(thread);
      if (!state || !this.#eligible(thread, overCapIds)) continue;
      candidates.push({ thread, lastActivity: state.lastActivity });
    }
    candidates.sort((a, b) => a.lastActivity - b.lastActivity);
    for (const { thread } of candidates) {
      this.#scheduled.add(thread.id);
      const task = this.options.queue
        .run(thread.id, async () => {
          // Requests and settings may have changed while this candidate was queued.
          if (!this.#eligible(thread)) return;
          if (thread.session.readBackgroundWork) {
            if (await thread.session.readBackgroundWork()) return;
            if (!this.#eligible(thread)) return;
          }
          const closing = this.#close(thread);
          this.#closing.set(thread.id, closing);
          try {
            await closing;
          } finally {
            this.#closing.delete(thread.id);
          }
        })
        .catch(this.options.diagnose)
        .finally(() => this.#scheduled.delete(thread.id));
      this.#pending.add(task);
      void task.finally(() => this.#pending.delete(task));
    }
  }

  /**
   * Best-effort release after an archive response and notification have been sent.
   * This ignores only the automatic-release preference and timeout; every safety gate and the
   * normal bounded close remain unchanged. A Thread that is busy at the attempt is left loaded.
   */
  releaseArchived(thread: ExternalThread): void {
    if (
      this.#stopped ||
      !thread.record.archived ||
      this.options.get(thread.id) !== thread ||
      this.#archivedReleases.has(thread.id)
    )
      return;
    const release = { thread };
    this.#archivedReleases.set(thread.id, release);
    const immediate = setImmediate(() => {
      if (this.#archivedReleases.get(thread.id) !== release) return;
      if (this.#stopped || !thread.record.archived || this.options.get(thread.id) !== thread)
        return this.#archivedReleases.delete(thread.id);
      if (this.#scheduled.has(thread.id)) {
        this.#archivedReleases.delete(thread.id);
        return;
      }
      this.#scheduled.add(thread.id);
      const task = this.options.queue
        .run(thread.id, async () => {
          // Unarchive or another request may have changed the Thread while this release waited.
          const current = (): boolean =>
            this.#archivedReleases.get(thread.id) === release &&
            !this.#stopped &&
            thread.record.archived &&
            this.options.get(thread.id) === thread;
          if (!current() || this.#releaseSkipReason(thread, false)) return;
          if (thread.session.readBackgroundWork) {
            let background: boolean;
            try {
              background = await thread.session.readBackgroundWork();
            } catch (error) {
              this.options.diagnose(error);
              return;
            }
            if (background || !current() || this.#releaseSkipReason(thread, false)) return;
          }
          const closing = this.#close(thread);
          this.#closing.set(thread.id, closing);
          try {
            await closing;
          } finally {
            this.#closing.delete(thread.id);
          }
        })
        .catch(this.options.diagnose)
        .finally(() => {
          if (this.#archivedReleases.get(thread.id) === release)
            this.#archivedReleases.delete(thread.id);
          this.#scheduled.delete(thread.id);
        });
      this.#pending.add(task);
      void task.finally(() => this.#pending.delete(task));
    });
    immediate.unref();
  }

  cancelArchivedRelease(threadId: string): void {
    if (!this.#archivedReleases.has(threadId)) return;
    this.#archivedReleases.delete(threadId);
  }

  /**
   * Explicit release of every idle Thread, optionally for one Harness. It ignores the `enabled`
   * preference and the timeout, and keeps every other gate plus the per-Thread request queue, so a
   * working Session is reported in `skipped` with its live `list()` reason instead of being closed.
   */
  async releaseIdle(options?: { readonly harnessId?: string }): Promise<ReleaseIdleResult> {
    const released: ReleaseIdleResult["released"] = [];
    const skipped: ReleaseIdleResult["skipped"] = [];
    if (this.#stopped) return { released, skipped };
    const snapshot = this.options.threads();
    // Report in Thread order rather than in the order the queued closes settle.
    const position = new Map<string, number>(
      snapshot.map((thread, index) => [thread.id, index] as const),
    );
    const tasks: Array<Promise<void>> = [];
    for (const thread of snapshot) {
      if (options?.harnessId !== undefined && thread.harnessId !== options.harnessId) continue;
      const skip = (reason: LoadedSession["reason"]): void => {
        skipped.push({ threadId: thread.id, harnessId: thread.harnessId, reason });
      };
      // A concurrent scan or release already owns this Thread's close.
      if (this.#scheduled.has(thread.id)) {
        skip(this.#releaseSkipReason(thread, false) ?? "operation");
        continue;
      }
      const blocked = this.#releaseSkipReason(thread, false);
      if (blocked) {
        skip(blocked);
        continue;
      }
      this.#scheduled.add(thread.id);
      const task = this.options.queue
        .run(thread.id, async () => {
          // Requests and state may have changed while this candidate was queued.
          const reason = this.#releaseSkipReason(thread, false);
          if (reason) return skip(reason);
          if (thread.session.readBackgroundWork) {
            let background: boolean;
            try {
              background = await thread.session.readBackgroundWork();
            } catch (error) {
              // Without a native answer the Session is held as if it were still working.
              this.options.diagnose(error);
              return skip("background");
            }
            if (background) return skip("background");
            const changed = this.#releaseSkipReason(thread, false);
            if (changed) return skip(changed);
          }
          const closing = this.#close(thread);
          this.#closing.set(thread.id, closing);
          try {
            await closing;
          } finally {
            this.#closing.delete(thread.id);
          }
          // `#close` reports its own failure; the Thread leaves the registry only once closed.
          if (this.#activity.get(thread)?.closeFailed || this.options.get(thread.id) === thread)
            return skip("closeFailed");
          released.push({ threadId: thread.id, harnessId: thread.harnessId });
        })
        .catch((error: unknown) => {
          this.options.diagnose(error);
          skip(this.#releaseSkipReason(thread, false) ?? "closeFailed");
        })
        .finally(() => this.#scheduled.delete(thread.id));
      this.#pending.add(task);
      void task.finally(() => this.#pending.delete(task));
      tasks.push(task);
    }
    await Promise.all(tasks);
    const byPosition = (a: { threadId: string }, b: { threadId: string }) =>
      (position.get(a.threadId) ?? 0) - (position.get(b.threadId) ?? 0);
    released.sort(byPosition);
    skipped.sort(byPosition);
    return { released, skipped };
  }

  async #close(thread: ExternalThread): Promise<void> {
    const state = this.#activity.get(thread);
    if (!state) return;
    let timeout: NodeJS.Timeout | undefined;
    // Late completion records proof without changing which instance owns the Thread.
    const closed = Promise.resolve().then(async () => {
      await thread.session.close();
      await thread.outputTask;
      await this.options.onClosed?.(thread);
      state.closeConfirmed = true;
    });
    try {
      await Promise.race([
        closed,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("Session release timed out")),
            CLOSE_TIMEOUT_MS,
          );
          timeout.unref();
        }),
      ]);
      if (!this.#hasPersistedIdentity(thread, state)) {
        throw new Error("Session release could not confirm persisted history and identity");
      }
      if (this.options.get(thread.id) !== thread) throw new Error("Session changed during release");
      this.options.remove(thread.id);
    } catch (error) {
      state.closeFailed = true;
      this.options.diagnose(error);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  disable(): void {
    this.#settings = { ...this.#settings, enabled: false };
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  stop(): void {
    this.#stopped = true;
    this.#archivedReleases.clear();
    this.disable();
  }

  async drain(): Promise<void> {
    while (this.#pending.size) await Promise.allSettled([...this.#pending]);
  }
}
