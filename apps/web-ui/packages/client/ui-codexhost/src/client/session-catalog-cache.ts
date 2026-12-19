import type { SessionId } from "@deepseek-ai/dsh-session/types";

export interface SessionCatalogEntry<T> {
  readonly key: string;
  resolved?: T;
  snapshotToken?: object;
  inFlight?: Promise<T>;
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
      entry = { key, needsRevalidate: false };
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

  /** Soft invalidation: keep resolved snapshots visible while requiring a fresh revalidation. */
  markStale(): void {
    let touched = false;
    for (const [id, entry] of this.entries) {
      if (entry.resolved === undefined && entry.inFlight === undefined) {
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

  fetch(
    id: SessionId,
    entry: SessionCatalogEntry<T>,
    epoch: object | undefined,
    notifyOnSettle = false,
  ): Promise<T> {
    if (entry.inFlight) {
      if (epoch !== undefined) entry.refreshedEpoch = epoch;
      return entry.inFlight;
    }
    if (epoch !== undefined) entry.refreshedEpoch = epoch;
    entry.needsRevalidate = false;
    const promise = this.options
      .fetch(id)
      .then((next): T => {
        if (this.entries.get(id) === entry) {
          const hadResolved = entry.resolved !== undefined;
          const hadError = entry.lastError !== undefined;
          const differed = !hadResolved || !this.options.equals(entry.resolved!, next);
          entry.inFlight = undefined;
          entry.lastError = undefined;
          if (differed) {
            entry.resolved = next;
            entry.snapshotToken = {};
          }
          if (notifyOnSettle && hadResolved && (differed || hadError || entry.needsRevalidate)) {
            this.options.onChange();
          }
        }
        return next;
      })
      .catch((error: unknown) => {
        if (this.entries.get(id) === entry) {
          const activeEpoch = entry.refreshedEpoch ?? epoch;
          entry.inFlight = undefined;
          entry.lastError = { epoch: activeEpoch, error };
          if (notifyOnSettle && entry.resolved !== undefined) {
            this.options.onChange();
          }
        }
        throw error;
      });
    entry.inFlight = promise;
    return promise;
  }
}
