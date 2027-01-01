import type { SessionId } from "@deepseek-ai/dsh-session/types";

export interface SessionCatalogEntry<T> {
  readonly key: string;
  resolved?: T;
  snapshotToken?: object;
  inFlight?: Promise<T>;
  notifyOnSettle?: boolean;
  refreshedEpoch?: object;
  needsRevalidate: boolean;
  lastError?: { epoch: object | undefined; error: unknown };
}

export interface SessionCatalogCacheOptions<T> {
  keyOf(id: SessionId): string;
  allowSwr(id: SessionId): boolean;
  fetch(id: SessionId): Promise<T>;
  equals(left: T, right: T): boolean;
  onChange(): void;
  /** Optional persistent-cache hydration called when creating a cold SWR entry. */
  hydrate?(id: SessionId): T | undefined;
  /** Optional persistent-cache write called after a successful fetch. */
  persist?(id: SessionId, value: T): void;
}

/**
 * Per-session async catalog cache with local-only cross-menu SWR, in-flight
 * deduplication, soft stale marking, and token-validated snapshots.
 */
export class SessionCatalogCache<T> {
  private readonly entries = new Map<SessionId, SessionCatalogEntry<T>>();

  constructor(private readonly options: SessionCatalogCacheOptions<T>) {}

  ensure(id: SessionId, epoch: object | undefined): SessionCatalogEntry<T> {
    const key = this.options.keyOf(id);
    const swr = this.options.allowSwr(id);
    let entry = this.entries.get(id);
    if (
      !entry ||
      entry.key !== key ||
      (!swr && epoch !== undefined && entry.refreshedEpoch !== epoch)
    ) {
      const hydrated = swr ? this.options.hydrate?.(id) : undefined;
      entry =
        hydrated !== undefined
          ? {
              key,
              resolved: hydrated,
              snapshotToken: {},
              needsRevalidate: true,
            }
          : { key, needsRevalidate: false };
      this.entries.set(id, entry);
    }
    return entry;
  }

  get(id: SessionId): SessionCatalogEntry<T> | undefined {
    return this.entries.get(id);
  }

  delete(id: SessionId): void {
    this.entries.delete(id);
  }

  clear(): void {
    this.entries.clear();
  }

  /**
   * Reconnect invalidation: keep SWR entries serving their cached snapshot while
   * superseding any pre-reconnect in-flight request so post-reconnect refreshes
   * start immediately and late old-connection replies are discarded; drop
   * non-SWR/cold entries.
   */
  markAllStale(): void {
    let touched = false;
    for (const [id, entry] of this.entries) {
      if (!this.options.allowSwr(id) || entry.resolved === undefined) {
        this.entries.delete(id);
      } else {
        this.entries.set(id, {
          key: entry.key,
          resolved: entry.resolved,
          ...(entry.snapshotToken !== undefined ? { snapshotToken: entry.snapshotToken } : {}),
          needsRevalidate: true,
        });
      }
      touched = true;
    }
    if (touched) this.options.onChange();
  }

  /** Soft invalidation: keep local resolved snapshots visible; evict non-SWR remote entries. */
  markStale(): void {
    let touched = false;
    for (const [id, entry] of this.entries) {
      if (
        !this.options.allowSwr(id) ||
        (entry.resolved === undefined && entry.inFlight === undefined)
      ) {
        this.entries.delete(id);
      } else {
        entry.needsRevalidate = true;
      }
      touched = true;
    }
    if (touched) this.options.onChange();
  }

  /** Drop entries whose session identity key changed (e.g. Harness switch, draft->Thread, reconnect). */
  reconcileKeys(): void {
    let invalidated = false;
    for (const [id, entry] of this.entries) {
      if (entry.key !== this.options.keyOf(id)) {
        this.entries.delete(id);
        invalidated = true;
      }
    }
    if (invalidated) this.options.onChange();
  }

  /** Verify that a picked row still belongs to the active cached snapshot. */
  isCurrentToken(id: SessionId, token: object | undefined): boolean {
    if (!token) return false;
    const entry = this.entries.get(id);
    return entry !== undefined && entry.snapshotToken === token;
  }

  needsRevalidation(entry: SessionCatalogEntry<T>, epoch: object | undefined): boolean {
    return entry.needsRevalidate || (epoch !== undefined && entry.refreshedEpoch !== epoch);
  }

  warm(id: SessionId): void {
    if (!this.options.allowSwr(id)) return;
    const entry = this.ensure(id, undefined);
    if (entry.resolved !== undefined || entry.inFlight !== undefined) return;
    void this.fetch(id, entry, undefined, false).catch(() => undefined);
  }

  notifyOnSettle(entry: SessionCatalogEntry<T>): void {
    if (entry.inFlight) entry.notifyOnSettle = true;
  }

  fetch(
    id: SessionId,
    entry: SessionCatalogEntry<T>,
    epoch: object | undefined,
    notifyOnSettle = false,
  ): Promise<T> {
    if (epoch !== undefined) entry.refreshedEpoch = epoch;
    if (notifyOnSettle) entry.notifyOnSettle = true;
    if (entry.inFlight) {
      if (!entry.needsRevalidate) return entry.inFlight;
      return this.startFetch(id, entry, epoch, entry.inFlight);
    }
    return this.startFetch(id, entry, epoch);
  }

  private startFetch(
    id: SessionId,
    entry: SessionCatalogEntry<T>,
    epoch: object | undefined,
    after?: Promise<T>,
  ): Promise<T> {
    entry.needsRevalidate = false;
    const run = (): Promise<T> => {
      if (this.entries.get(id) !== entry) {
        return after ?? Promise.reject(new Error("Catalog entry invalidated"));
      }
      return this.options.fetch(id);
    };
    const promise: Promise<T> = (after ? after.then(run, run) : run())
      .then((next): T => {
        if (this.entries.get(id) === entry && entry.inFlight === promise) {
          const hadResolved = entry.resolved !== undefined;
          const hadError = entry.lastError !== undefined;
          const shouldNotify = entry.notifyOnSettle === true;
          const differed = !hadResolved || !this.options.equals(entry.resolved!, next);
          entry.inFlight = undefined;
          entry.notifyOnSettle = undefined;
          entry.lastError = undefined;
          if (differed) {
            entry.resolved = next;
            entry.snapshotToken = {};
          }
          this.options.persist?.(id, next);
          if (shouldNotify && hadResolved && (differed || hadError || entry.needsRevalidate)) {
            this.options.onChange();
          }
        }
        return next;
      })
      .catch((error: unknown) => {
        if (this.entries.get(id) === entry && entry.inFlight === promise) {
          const activeEpoch = entry.refreshedEpoch ?? epoch;
          const shouldNotify = entry.notifyOnSettle === true;
          entry.inFlight = undefined;
          entry.notifyOnSettle = undefined;
          entry.lastError = { epoch: activeEpoch, error };
          if (shouldNotify && entry.resolved !== undefined) {
            this.options.onChange();
          }
        }
        throw error;
      });
    entry.inFlight = promise;
    return promise;
  }
}
