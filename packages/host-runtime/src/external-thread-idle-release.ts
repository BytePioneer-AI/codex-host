import {
  DEFAULT_IDLE_RELEASE_SETTINGS,
  IDLE_RELEASE_MAX_IDLE_SESSIONS_DEFAULT,
  idleReleaseSettingsSchema,
  type IdleReleaseSettings,
  type LoadedSession,
} from "@codexhost/shared-contracts";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import type { ExternalThread } from "./external-thread-runtime.js";
import type { DesktopRequestQueue } from "./desktop-request-queue.js";

const CHECK_INTERVAL_MS = 60_000;
const CLOSE_TIMEOUT_MS = 60_000;
const DRAFT_IDLE_RELEASE_TIMEOUT_MS = 2 * 60_000;
const CLOSE_RETRY_INITIAL_BACKOFF_MS = 60_000;
const CLOSE_RETRY_MAX_BACKOFF_MS = 15 * 60_000;
const CLOSE_FAILURE =
  "External Session shutdown could not be confirmed. Retry to confirm release after the current shutdown attempt settles. If the Session stays blocked, stop any residual Harness processes and restart the codexhost Host.";

interface Activity {
  lastActivity: number;
  outputFailed: boolean;
  closeFailed: boolean;
  closeConfirmed: boolean;
  // Retained through output drain and cleanup, even after the native close settles.
  closingSession: Promise<void> | undefined;
  closeAttempts: number;
  nextCloseRetryAt: number;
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

/** Output that reports on a finished Turn and must not postpone idle release. */
export function isPassiveTelemetryOutput(output: HarnessOutput): boolean {
  if (output.kind !== "event") return false;
  switch (output.event.type) {
    case "session.usage.changed":
    case "session.accountCredits.changed":
    case "usage.request":
    case "usage.request.timing":
    case "usage.history":
    case "turn.suggestion":
      return true;
    default:
      return false;
  }
}

/** Host-only coordination. Native background work is judged by `canRelease` (via `HarnessSession.hasBackgroundWork`). */
export class ExternalThreadIdleRelease {
  readonly #activity = new WeakMap<ExternalThread, Activity>();
  readonly #operations = new Map<string, number>();
  readonly #closing = new Map<string, Promise<boolean>>();
  readonly #pending = new Set<Promise<unknown>>();
  readonly #scheduled = new Set<string>();
  readonly #archivedReleases = new Map<string, { thread: ExternalThread }>();
  /** Nothing is released until the Host applies the saved or default preference. */
  #settings: IdleReleaseSettings = { ...DEFAULT_IDLE_RELEASE_SETTINGS, enabled: false };
  #configured = false;
  #timer: NodeJS.Timeout | undefined;
  #safetyTimer: NodeJS.Timeout | undefined;
  #safetyTimerDeadline: number | undefined;
  #stopped = false;

  constructor(
    private readonly options: {
      threads(): ExternalThread[];
      get(id: string): ExternalThread | undefined;
      remove(id: string): void;
      removeDraft?(thread: ExternalThread): Promise<void>;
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
    this.#configured = true;
    if (settings.enabled) {
      this.#clearSafetyTimer();
      if (!this.#timer) {
        this.#timer = setInterval(() => this.check(), CHECK_INTERVAL_MS);
        this.#timer.unref();
      }
    } else {
      if (this.#timer) {
        clearInterval(this.#timer);
        this.#timer = undefined;
      }
      this.#scheduleSafetyCheck();
    }
    return { ...settings };
  }

  #clearSafetyTimer(): void {
    if (this.#safetyTimer) {
      clearTimeout(this.#safetyTimer);
      this.#safetyTimer = undefined;
    }
    this.#safetyTimerDeadline = undefined;
  }

  /**
   * When timeout-based release is disabled, schedule a single bounded check only if a hard-cap
   * eviction, abandoned draft timeout, or closeFailed backoff retry is actually pending.
   */
  #scheduleSafetyCheck(): void {
    if (this.#stopped || !this.#configured || this.#settings.enabled) return;
    const now = Date.now();
    let delayMs: number | undefined;
    const consider = (candidateMs: number): void => {
      delayMs = delayMs === undefined ? candidateMs : Math.min(delayMs, candidateMs);
    };
    const overCapIds = this.#collectOverCapThreadIds();
    if (overCapIds.size > 0) {
      consider(CHECK_INTERVAL_MS);
    }
    for (const thread of this.options.threads()) {
      if (this.#scheduled.has(thread.id)) continue;
      const activity = this.#activity.get(thread);
      if (activity?.closeFailed) {
        if (activity.closeConfirmed) {
          if (this.#isReclaimableDraft(thread)) {
            if (
              !activity.closingSession &&
              !thread.persistenceError &&
              !activity.outputFailed &&
              !this.#closing.has(thread.id) &&
              this.options.get(thread.id) === thread
            ) {
              const remaining = Math.max(0, activity.nextCloseRetryAt - now);
              consider(
                remaining === 0 && !this.#canRetryConfirmedDraftCleanup(thread, activity, now)
                  ? CHECK_INTERVAL_MS
                  : remaining,
              );
            }
          } else if (
            this.#hasPersistedIdentity(thread, activity) &&
            this.options.get(thread.id) === thread
          ) {
            consider(0);
            break;
          }
          continue;
        }
        if (
          !activity.closingSession &&
          !thread.persistenceError &&
          !activity.outputFailed &&
          !this.#closing.has(thread.id) &&
          !thread.running &&
          !thread.activeTurnId &&
          !thread.admittingTurnId &&
          this.options.get(thread.id) === thread
        ) {
          const remaining = Math.max(0, activity.nextCloseRetryAt - now);
          consider(
            remaining === 0 && !this.#canRetryClose(thread, activity, now)
              ? CHECK_INTERVAL_MS
              : remaining,
          );
        }
        continue;
      }
      if (
        activity &&
        this.#isReclaimableDraft(thread) &&
        !thread.persistenceError &&
        !activity.outputFailed &&
        !this.#closing.has(thread.id) &&
        !thread.running &&
        !thread.activeTurnId &&
        !thread.admittingTurnId
      ) {
        const remaining = Math.max(0, activity.lastActivity + DRAFT_IDLE_RELEASE_TIMEOUT_MS - now);
        if (remaining > 0) {
          consider(remaining);
        } else if (this.#canEvictWhenIdle(thread, { requireEnabled: false })) {
          consider(0);
        } else {
          // Draft is past its idle timeout but temporarily blocked (e.g. canRelease/operation);
          // recheck on the bounded interval instead of spinning at 0ms.
          consider(CHECK_INTERVAL_MS);
        }
      }
    }
    if (delayMs === undefined) {
      this.#clearSafetyTimer();
      return;
    }
    const desiredDeadline = now + delayMs;
    if (
      this.#safetyTimer !== undefined &&
      this.#safetyTimerDeadline !== undefined &&
      this.#safetyTimerDeadline <= desiredDeadline
    ) {
      return;
    }
    this.#clearSafetyTimer();
    this.#safetyTimerDeadline = desiredDeadline;
    this.#safetyTimer = setTimeout(() => {
      this.#safetyTimer = undefined;
      this.#safetyTimerDeadline = undefined;
      this.check();
    }, delayMs);
    this.#safetyTimer.unref();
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
        closingSession: undefined,
        closeAttempts: 0,
        nextCloseRetryAt: 0,
      });
    this.#scheduleSafetyCheck();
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
      this.#scheduleSafetyCheck();
    } else {
      this.touch(thread);
    }
  }

  failure(thread: ExternalThread): string | undefined {
    return this.#activity.get(thread)?.closeFailed ? CLOSE_FAILURE : undefined;
  }

  /** Called from the Thread's serialized lifecycle after waiting for the bounded close. */
  #retireConfirmedRelease(thread: ExternalThread): boolean {
    const state = this.#activity.get(thread);
    if (
      !state?.closeFailed ||
      !state.closeConfirmed ||
      !this.#hasPersistedIdentity(thread, state) ||
      this.options.get(thread.id) !== thread
    ) {
      return false;
    }
    state.closeFailed = false;
    state.closeAttempts = 0;
    state.nextCloseRetryAt = 0;
    this.options.remove(thread.id);
    return true;
  }

  async retryFailedRelease(thread: ExternalThread): Promise<boolean> {
    const state = this.#activity.get(thread);
    if (this.#stopped || !state?.closeFailed || this.options.get(thread.id) !== thread)
      return false;
    // The bounded wait can end before the native close, output drain, or cleanup settles.
    if (state.closingSession || this.#closing.has(thread.id)) return false;
    if (state.closeConfirmed && !this.#isReclaimableDraft(thread))
      return this.#retireConfirmedRelease(thread);
    return this.#startClose(thread, state);
  }

  async closeForShutdown(thread: ExternalThread): Promise<void> {
    const state = this.#activity.get(thread);
    if (state?.closingSession) return state.closingSession;
    if (!state?.closeConfirmed) await thread.session.close();
  }

  #isLiveOnly(thread: ExternalThread): boolean {
    return (
      thread.session.capabilities.history.liveOnly === true ||
      thread.record.historyLiveOnly === true
    );
  }

  #hasPersistedIdentity(thread: ExternalThread, state: Activity): boolean {
    return (
      !this.#isLiveOnly(thread) &&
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
          const remaining = (this.#operations.get(id) ?? 1) - 1;
          if (remaining) this.#operations.set(id, remaining);
          else this.#operations.delete(id);
          if (touch) {
            const thread = this.options.get(id);
            if (thread) this.touch(thread);
            else this.#scheduleSafetyCheck();
          } else {
            this.#scheduleSafetyCheck();
          }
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
          // A faulted live-only Thread stays in memory only as a read-only transcript view;
          // its native process has already exited.
          if (
            this.#isLiveOnly(thread) &&
            thread.sessionUnavailable &&
            !this.#operations.has(thread.id)
          )
            return [];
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
          if (
            overCapIds.has(thread.id) ||
            this.#isReclaimableDraftEligible(thread, activity, now)
          ) {
            reason = "none";
          } else if (!this.#settings.enabled) {
            reason = "disabled";
          } else if (inactiveMs < this.#settings.timeoutMinutes * 60_000) {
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
   * preference check. Failed closes are handled separately by explicit release.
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
   * Explicit release can also finish an earlier failed close once its attempt has settled.
   */
  #releaseSkipReason(
    thread: ExternalThread,
    requireEnabled: boolean,
    allowRetryFailed = false,
  ): LoadedSession["reason"] | undefined {
    const state = this.#activity.get(thread);
    if (this.#stopped || (requireEnabled && !this.#settings.enabled)) return "disabled";
    // Without an activity clock a Thread reads as never idle, as `list()` reports it.
    if (!state) return "timeout";
    // A Thread another instance replaced is no longer this instance's to release.
    if (this.options.get(thread.id) !== thread) return "operation";
    const blocker = this.#releaseBlocker(thread, state);
    if (
      allowRetryFailed &&
      !requireEnabled &&
      blocker === "closeFailed" &&
      !state.closingSession &&
      !this.#closing.has(thread.id) &&
      !this.#operations.has(thread.id) &&
      !thread.running &&
      !thread.activeTurnId &&
      !thread.admittingTurnId
    ) {
      return undefined;
    }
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

  #isReclaimableDraft(thread: ExternalThread): boolean {
    return (
      !thread.record.subagent &&
      thread.unsubmittedPrewarm &&
      thread.turns.length === 0 &&
      thread.record.turnMappings.length === 0 &&
      (thread.pendingIdentityTurns?.length ?? 0) === 0 &&
      !thread.record.failedTurns?.length &&
      !thread.record.pendingInjectedText?.length
    );
  }

  #isReclaimableDraftEligible(
    thread: ExternalThread,
    activity: Activity | undefined,
    now = Date.now(),
  ): boolean {
    return (
      activity !== undefined &&
      this.#isReclaimableDraft(thread) &&
      now - activity.lastActivity >= DRAFT_IDLE_RELEASE_TIMEOUT_MS
    );
  }

  #canRetryConfirmedDraftCleanup(thread: ExternalThread, activity: Activity, now: number): boolean {
    return (
      !this.#stopped &&
      activity.closeFailed &&
      activity.closeConfirmed &&
      !activity.closingSession &&
      this.#isReclaimableDraft(thread) &&
      !thread.persistenceError &&
      !activity.outputFailed &&
      now >= activity.nextCloseRetryAt &&
      !this.#closing.has(thread.id) &&
      !this.#operations.has(thread.id) &&
      this.options.get(thread.id) === thread
    );
  }

  #canRetryClose(thread: ExternalThread, activity: Activity, now: number): boolean {
    return (
      !this.#stopped &&
      activity.closeFailed &&
      !activity.closeConfirmed &&
      !activity.closingSession &&
      !thread.persistenceError &&
      !activity.outputFailed &&
      now >= activity.nextCloseRetryAt &&
      !this.#closing.has(thread.id) &&
      !this.#operations.has(thread.id) &&
      !thread.running &&
      !thread.activeTurnId &&
      !thread.admittingTurnId &&
      this.options.get(thread.id) === thread
    );
  }

  #releaseBlocker(
    thread: ExternalThread,
    activity: Activity | undefined,
    now = Date.now(),
  ): ReleaseBlocker | undefined {
    if (activity?.closeFailed) return "closeFailed";
    if (this.#closing.has(thread.id)) return "closing";
    if (thread.running || thread.activeTurnId || thread.admittingTurnId) return "running";
    if (thread.persistenceError || activity?.outputFailed) return "persistence";
    if (
      !this.#isReclaimableDraftEligible(thread, activity, now) &&
      (this.#isLiveOnly(thread) ||
        thread.record.subagent ||
        thread.record.state !== "ready" ||
        !thread.record.nativeSessionRef ||
        (thread.pendingIdentityTurns?.length ?? 0) > 0)
    )
      return "identity";
    if (this.#operations.has(thread.id)) return "operation";
    if (!this.options.canRelease(thread)) return "background";
    return undefined;
  }

  #collectOverCapThreadIds(selfId?: string): Set<string> {
    const overCap = new Set<string>();
    if (this.#stopped || !this.#configured) return overCap;
    const maxIdle = this.#maxIdleSessions();
    const byHarness = new Map<string, Array<{ thread: ExternalThread; lastActivity: number }>>();
    for (const thread of this.options.threads()) {
      if (thread.id !== selfId && this.#scheduled.has(thread.id)) continue;
      const state = this.#canEvictWhenIdle(thread, { requireEnabled: false });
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
    if (!this.#configured) return false;
    const state = this.#canEvictWhenIdle(thread, { requireEnabled: false });
    if (!state) return false;
    const now = Date.now();
    if (this.#isReclaimableDraftEligible(thread, state, now)) return true;
    if (
      this.#settings.enabled &&
      now - state.lastActivity >= this.#settings.timeoutMinutes * 60_000
    )
      return true;
    return (overCapIds ?? this.#collectOverCapThreadIds(thread.id)).has(thread.id);
  }

  check(): void {
    if (this.#stopped) return;
    const now = Date.now();
    const overCapIds = this.#collectOverCapThreadIds();
    const candidates: Array<{ thread: ExternalThread; lastActivity: number; retryClose: boolean }> =
      [];
    for (const thread of this.options.threads()) {
      if (this.#scheduled.has(thread.id)) continue;
      const activity = this.#activity.get(thread);
      if (activity?.closeFailed) {
        if (activity.closeConfirmed) {
          if (this.#isReclaimableDraft(thread)) {
            if (this.#canRetryConfirmedDraftCleanup(thread, activity, now)) {
              candidates.push({ thread, lastActivity: activity.lastActivity, retryClose: true });
            }
          } else {
            this.#retireConfirmedRelease(thread);
          }
          continue;
        }
        if (this.#canRetryClose(thread, activity, now)) {
          candidates.push({ thread, lastActivity: activity.lastActivity, retryClose: true });
        }
        continue;
      }
      const state = this.#canEvictWhenIdle(thread, { requireEnabled: false });
      if (!state || !this.#eligible(thread, overCapIds)) continue;
      candidates.push({ thread, lastActivity: state.lastActivity, retryClose: false });
    }
    candidates.sort((a, b) => a.lastActivity - b.lastActivity);
    for (const { thread, retryClose } of candidates) {
      this.#scheduled.add(thread.id);
      const task = this.options.queue
        .run(thread.id, async () => {
          // Requests and settings may have changed while this candidate was queued.
          if (retryClose) {
            const activity = this.#activity.get(thread);
            const nowMs = Date.now();
            if (
              !activity ||
              (!this.#canRetryClose(thread, activity, nowMs) &&
                !this.#canRetryConfirmedDraftCleanup(thread, activity, nowMs))
            )
              return;
          } else {
            if (!this.#eligible(thread)) return;
            if (thread.session.readBackgroundWork) {
              if (await thread.session.readBackgroundWork()) return;
              if (!this.#eligible(thread)) return;
            }
          }
          const state = this.#activity.get(thread);
          if (state) await this.#startClose(thread, state);
        })
        .catch(this.options.diagnose)
        .finally(() => this.#scheduled.delete(thread.id));
      this.#pending.add(task);
      void task.finally(() => {
        this.#pending.delete(task);
        this.#scheduleSafetyCheck();
      });
    }
    if (candidates.length === 0) this.#scheduleSafetyCheck();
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
          const state = this.#activity.get(thread);
          if (state) await this.#startClose(thread, state);
        })
        .catch(this.options.diagnose)
        .finally(() => {
          if (this.#archivedReleases.get(thread.id) === release)
            this.#archivedReleases.delete(thread.id);
          this.#scheduled.delete(thread.id);
        });
      this.#pending.add(task);
      void task.finally(() => {
        this.#pending.delete(task);
        this.#scheduleSafetyCheck();
      });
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
   * working Session is reported in `skipped`. A failed close can be confirmed again here.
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
        skip(this.#releaseSkipReason(thread, false, true) ?? "operation");
        continue;
      }
      const blocked = this.#releaseSkipReason(thread, false, true);
      if (blocked) {
        skip(blocked);
        continue;
      }
      this.#scheduled.add(thread.id);
      const task = this.options.queue
        .run(thread.id, async () => {
          // Requests and state may have changed while this candidate was queued.
          const reason = this.#releaseSkipReason(thread, false, true);
          if (reason) return skip(reason);
          const state = this.#activity.get(thread);
          if (!state) return skip("timeout");
          if (!state.closeFailed && thread.session.readBackgroundWork) {
            let background: boolean;
            try {
              background = await thread.session.readBackgroundWork();
            } catch (error) {
              // Without a native answer the Session is held as if it were still working.
              this.options.diagnose(error);
              return skip("background");
            }
            if (background) return skip("background");
            const changed = this.#releaseSkipReason(thread, false, true);
            if (changed) return skip(changed);
          }
          const didRelease = state.closeFailed
            ? await this.retryFailedRelease(thread)
            : await this.#startClose(thread, state);
          if (!didRelease) return skip("closeFailed");
          released.push({ threadId: thread.id, harnessId: thread.harnessId });
        })
        .catch((error: unknown) => {
          this.options.diagnose(error);
          skip(this.#releaseSkipReason(thread, false, true) ?? "closeFailed");
        })
        .finally(() => this.#scheduled.delete(thread.id));
      this.#pending.add(task);
      void task.finally(() => {
        this.#pending.delete(task);
        this.#scheduleSafetyCheck();
      });
      tasks.push(task);
    }
    await Promise.all(tasks);
    const byPosition = (a: { threadId: string }, b: { threadId: string }) =>
      (position.get(a.threadId) ?? 0) - (position.get(b.threadId) ?? 0);
    released.sort(byPosition);
    skipped.sort(byPosition);
    return { released, skipped };
  }

  #startClose(thread: ExternalThread, state: Activity): Promise<boolean> {
    const closing = this.#close(thread, state).finally(() => {
      this.#closing.delete(thread.id);
      this.#pending.delete(closing);
      this.#scheduleSafetyCheck();
    });
    this.#closing.set(thread.id, closing);
    this.#pending.add(closing);
    return closing;
  }

  async #close(thread: ExternalThread, state: Activity): Promise<boolean> {
    // Only delete an unsubmitted draft record once it has reached the 2-minute draft timeout
    // (or when retrying cleanup after a confirmed draft close); an earlier over-cap eviction on a
    // ready prewarm detaches the process without deleting the draft.
    const deleteDraft = state.closeConfirmed
      ? this.#isReclaimableDraft(thread)
      : this.#isReclaimableDraftEligible(thread, state, Date.now());
    let timeout: NodeJS.Timeout | undefined;
    try {
      if (!state.closeConfirmed) {
        let failureError: unknown;
        let hadFailure = false;
        let settledWithinRace = true;
        // Late completion records proof without changing which instance owns the Thread.
        const closingSession = Promise.resolve().then(() => thread.session.close());
        const closed = closingSession
          .then(async () => {
            await thread.outputTask;
            await this.options.onClosed?.(thread);
            state.closeConfirmed = true;
          })
          .catch((error: unknown) => {
            hadFailure = true;
            failureError = error;
            if (!settledWithinRace) {
              // The bounded wait already recorded the timeout failure and backoff; surface the
              // late close error without double-counting attempts or leaving an unhandled rejection.
              state.closeFailed = true;
              this.options.diagnose(error);
            }
          })
          .finally(() => {
            if (state.closingSession === closed) state.closingSession = undefined;
            this.#scheduleSafetyCheck();
          });
        state.closingSession = closed;
        await Promise.race([
          closed,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              settledWithinRace = false;
              reject(new Error("Session release timed out"));
            }, CLOSE_TIMEOUT_MS);
            timeout.unref();
          }),
        ]);
        if (hadFailure) throw failureError;
        if (!state.closeConfirmed) return false;
      }
      if (deleteDraft) {
        if (state.outputFailed || thread.persistenceError || !this.#isReclaimableDraft(thread)) {
          throw new Error("Draft Session release could not confirm clean shutdown");
        }
        if (this.options.get(thread.id) !== thread)
          throw new Error("Session changed during release");
        state.closeFailed = false;
        state.closeAttempts = 0;
        state.nextCloseRetryAt = 0;
        if (this.options.removeDraft) await this.options.removeDraft(thread);
        else this.options.remove(thread.id);
      } else {
        if (!this.#hasPersistedIdentity(thread, state)) {
          throw new Error("Session release could not confirm persisted history and identity");
        }
        if (this.options.get(thread.id) !== thread)
          throw new Error("Session changed during release");
        state.closeFailed = false;
        state.closeAttempts = 0;
        state.nextCloseRetryAt = 0;
        this.options.remove(thread.id);
      }
      return true;
    } catch (error) {
      state.closeFailed = true;
      state.closeAttempts += 1;
      const delayMs = Math.min(
        CLOSE_RETRY_MAX_BACKOFF_MS,
        CLOSE_RETRY_INITIAL_BACKOFF_MS * 2 ** (state.closeAttempts - 1),
      );
      state.nextCloseRetryAt = Date.now() + delayMs;
      this.options.diagnose(error);
      this.#scheduleSafetyCheck();
      return false;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  disable(): void {
    this.#settings = { ...this.#settings, enabled: false };
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#clearSafetyTimer();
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
