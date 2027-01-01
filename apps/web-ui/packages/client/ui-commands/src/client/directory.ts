/**
 * Command-directory cache keyed by session with optional host+agent persistent
 * hydration and stale-while-revalidate (SWR) across reconnects and refreshes.
 * Each entry keeps single-flight / epoch-guard behavior so stale pulls never
 * overwrite newer catalogs, and reconnects keep the last known snapshot visible
 * while revalidating silently in the background.
 */
import type { CommandDescriptor } from "@deepseek-ai/dsh-commands/types";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { commandCatalogsEqual } from "./persistent-cache.ts";
import { resolveCommand } from "./resolution.ts";

export type { CommandDescriptor } from "@deepseek-ai/dsh-commands/types";

/**
 * cold = never pulled; pending = pull in flight with nothing servable;
 * ready = snapshot serving (SWR repulls keep this status);
 * failed = last winning pull rejected with no cached snapshot to fall back to.
 */
export type DirectoryStatus = "cold" | "pending" | "ready" | "failed";

/** Injected pull (the service binds command.list off the root connection). */
export type FetchCommands = (sessionId: SessionId) => Promise<readonly CommandDescriptor[]>;

const DEFAULT_FAILED_WARM_COOLDOWN_MS = 10_000;

export interface CommandDirectoryOptions {
  /** Optional persistent cache key for a session (e.g. hostId + agentId). */
  readonly cacheKeyOf?: ((sessionId: SessionId) => string | undefined) | undefined;
  readonly readPersisted?:
    ((cacheKey: string) => readonly CommandDescriptor[] | undefined) | undefined;
  readonly writePersisted?:
    ((cacheKey: string, commands: readonly CommandDescriptor[]) => void) | undefined;
  /** Fired when a session's observable catalog or pending state changes. */
  readonly onChange?: ((sessionId: SessionId) => void) | undefined;
  /** Cooldown before `warm()` retries a failed cold pull (defaults to 10s). */
  readonly failedWarmCooldownMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface DirectorySnapshot {
  readonly status: DirectoryStatus;
  readonly commands: readonly CommandDescriptor[] | undefined;
  readonly stale: boolean;
}

/** One session key's cache cell. */
class Entry {
  state: DirectoryStatus = "cold";
  commands: readonly CommandDescriptor[] = [];
  /** True when the ready snapshot came from persisted cache or was marked stale (SWR). */
  stale = false;
  /** True while a refresh promise is actively flying for the latest epoch. */
  inFlight = false;
  /** Bumped at each pull start; only the latest pull may publish its outcome. */
  epoch = 0;
  /** Timestamp when the latest cold pull failed, used to prevent warm() spin loops. */
  failedAt = 0;
  lastError: unknown;
  waiters: Array<() => void> = [];
}

/** The session-keyed directory cache. Plain class — the owning service wires events and RPC. */
export class CommandDirectory {
  private readonly entries = new Map<SessionId, Entry>();

  constructor(
    private readonly fetchCommands: FetchCommands,
    private readonly options: CommandDirectoryOptions = {},
  ) {}

  /**
   * Current cache status for one session (after attempting persistent hydration when cold).
   * @param sessionId - session key.
   * @returns the entry status (cold when never touched and uncached).
   */
  status(sessionId: SessionId): DirectoryStatus {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) {
      const hydrated = this.readPersistedFor(sessionId);
      return hydrated !== undefined ? "ready" : "cold";
    }
    return entry.state;
  }

  /**
   * Synchronous read of the currently servable catalog for a session, hydrating
   * from persistent cache on cold start so menus open immediately without a
   * skeleton flash while a background refresh runs.
   */
  snapshot(sessionId: SessionId): DirectorySnapshot {
    const entry = this.entry(sessionId);
    this.hydrateIfCold(sessionId, entry);
    return {
      status: entry.state,
      commands: entry.state === "ready" ? entry.commands : undefined,
      stale: entry.stale,
    };
  }

  /**
   * Synchronous command lookup over one Session's ready catalog; exact names precede localized aliases.
   * @param sessionId - session key.
   * @param name - typed command spelling without the leading slash.
   * @returns the descriptor, or undefined when absent or the entry is not ready.
   */
  resolve(sessionId: SessionId, name: string): CommandDescriptor | undefined {
    const snap = this.snapshot(sessionId);
    if (snap.commands === undefined) return undefined;
    return resolveCommand(name, snap.commands);
  }

  /** Soft invalidation (commands-changed): background repull on every touched key; ready snapshots keep serving. */
  invalidateAll(): void {
    for (const [key, entry] of this.entries) {
      if (entry.state === "ready") entry.stale = true;
      void this.refresh(key);
    }
  }

  /** Soft invalidation for one session (commands/change): keeps current snapshot visible while refreshing. */
  invalidateSession(sessionId: SessionId): void {
    const entry = this.entry(sessionId);
    this.hydrateIfCold(sessionId, entry);
    if (entry.state === "ready") entry.stale = true;
    void this.refresh(sessionId);
  }

  /**
   * Drop one Session's obsolete composition-specific snapshot (e.g. agent preset switch)
   * and refresh its replacement without re-hydrating the obsolete persisted cache.
   * @param sessionId - Session whose effective command composition changed.
   */
  resetSession(sessionId: SessionId): void {
    const entry = this.entry(sessionId);
    entry.state = "cold";
    entry.commands = [];
    entry.stale = false;
    entry.failedAt = 0;
    entry.lastError = undefined;
    // Start refresh synchronously so state becomes "pending" before listeners read snapshot()
    // and cannot re-hydrate the pre-reset persisted cache.
    void this.refresh(sessionId);
    this.options.onChange?.(sessionId);
  }

  /**
   * Reconnect refresh: keep already-servable snapshots on screen (SWR) instead
   * of wiping to cold skeletons, and revalidate silently in the background.
   */
  resetConnected(): void {
    for (const [key, entry] of this.entries) {
      this.hydrateIfCold(key, entry);
      if (entry.state === "ready") {
        entry.stale = true;
      } else {
        entry.state = "cold";
        entry.commands = [];
      }
      void this.refresh(key);
    }
  }

  /**
   * Fire-and-forget prewarm or SWR revalidation of one session.
   * @param sessionId - session key.
   */
  warm(sessionId: SessionId): void {
    const entry = this.entry(sessionId);
    this.hydrateIfCold(sessionId, entry);
    if (entry.inFlight) return;
    if (entry.state === "cold" || entry.stale) {
      void this.refresh(sessionId);
      return;
    }
    if (entry.state === "failed") {
      const now = this.options.now ?? Date.now;
      const cooldown = this.options.failedWarmCooldownMs ?? DEFAULT_FAILED_WARM_COOLDOWN_MS;
      if (now() - entry.failedAt >= cooldown) {
        void this.refresh(sessionId);
      }
    }
  }

  /**
   * Start one pull for one session. Publishes ready/failed only while it is
   * still the key's latest pull (epoch guard); a ready snapshot is preserved
   * both while the pull flies and if a background SWR refresh fails.
   * @param sessionId - session key.
   * @returns settled when this pull's outcome is published or discarded.
   */
  async refresh(sessionId: SessionId): Promise<void> {
    const entry = this.entry(sessionId);
    const epoch = ++entry.epoch;
    const prevState = entry.state;
    const prevCommands = entry.commands;
    entry.inFlight = true;
    if (entry.state !== "ready") entry.state = "pending";
    try {
      const commands = await this.fetchCommands(sessionId);
      if (epoch !== entry.epoch) return;
      const changed = prevState !== "ready" || !commandCatalogsEqual(prevCommands, commands);
      entry.commands = commands;
      entry.state = "ready";
      entry.stale = false;
      entry.failedAt = 0;
      entry.lastError = undefined;
      entry.inFlight = false;
      this.writePersistedFor(sessionId, commands);
      if (changed) this.options.onChange?.(sessionId);
    } catch (error) {
      if (epoch !== entry.epoch) return;
      entry.inFlight = false;
      entry.lastError = error;
      if (entry.state === "ready") {
        // Keep serving the cached snapshot across transient failures or reconnects.
        entry.stale = true;
      } else {
        const now = this.options.now ?? Date.now;
        entry.commands = [];
        entry.state = "failed";
        entry.failedAt = now();
        if (prevState !== "failed") this.options.onChange?.(sessionId);
      }
    } finally {
      if (epoch === entry.epoch) notifyWaiters(entry);
    }
  }

  /**
   * Strong-wait until one session's catalog is servable (the enter-
   * adjudication "directory must be reached" rule): ready returns at once
   * (triggering silent SWR when stale); cold/failed launch a fresh pull;
   * pending joins the flying one. Rejects when a cold pull fails or the signal aborts.
   * @param sessionId - session key.
   * @param signal - attempt-scoped abort (the SubmitAttempt signal).
   * @returns the hot command snapshot.
   */
  async ensureReady(
    sessionId: SessionId,
    signal: AbortSignal,
  ): Promise<readonly CommandDescriptor[]> {
    const entry = this.entry(sessionId);
    this.hydrateIfCold(sessionId, entry);
    while (true) {
      if (entry.state === "ready") {
        if (entry.stale && !entry.inFlight) void this.refresh(sessionId);
        return entry.commands;
      }
      if (entry.state !== "pending") void this.refresh(sessionId);
      await settled(entry, signal);
      if (entry.state === "failed") {
        throw new Error(
          `command directory warmup failed: ${entry.lastError instanceof Error ? entry.lastError.message : String(entry.lastError)}`,
        );
      }
      // Still pending (the awaited pull was superseded) → wait for the winner.
    }
  }

  private entry(sessionId: SessionId): Entry {
    let entry = this.entries.get(sessionId);
    if (entry === undefined) {
      entry = new Entry();
      this.entries.set(sessionId, entry);
    }
    return entry;
  }

  private readPersistedFor(sessionId: SessionId): readonly CommandDescriptor[] | undefined {
    const key = this.options.cacheKeyOf?.(sessionId);
    if (!key) return undefined;
    return this.options.readPersisted?.(key);
  }

  private writePersistedFor(sessionId: SessionId, commands: readonly CommandDescriptor[]): void {
    const key = this.options.cacheKeyOf?.(sessionId);
    if (!key) return;
    this.options.writePersisted?.(key, commands);
  }

  private hydrateIfCold(sessionId: SessionId, entry: Entry): void {
    if (entry.state !== "cold") return;
    const cached = this.readPersistedFor(sessionId);
    if (cached === undefined) return;
    entry.commands = cached;
    entry.state = "ready";
    entry.stale = true;
  }
}

/** One settlement tick for one entry: resolves at the next winning publish, rejects on abort. */
function settled(entry: Entry, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const waiter = (): void => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = (): void => {
      entry.waiters = entry.waiters.filter((w) => w !== waiter);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    entry.waiters.push(waiter);
  });
}

function notifyWaiters(entry: Entry): void {
  const woken = entry.waiters;
  entry.waiters = [];
  for (const wake of woken) wake();
}

/** Normalize an abort into an Error rejection. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("command directory wait aborted");
}
