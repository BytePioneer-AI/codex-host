import path from "node:path";

import type {
  HarnessAuthParams,
  HarnessAuthStatus,
  HarnessInspectParams,
  HarnessInspection,
} from "@codexhost/shared-contracts";

export const DEFAULT_HARNESS_INSPECT_CACHE_TTL_MS = 60_000;
export const DEFAULT_HARNESS_AUTH_STATUS_CACHE_TTL_MS = 30_000;

export interface HarnessProbeCacheOptions {
  readonly inspectTtlMs?: number;
  readonly authStatusTtlMs?: number;
  readonly now?: () => number;
}

interface CacheEntry<T> {
  readonly value: T;
  readonly expiresAt: number;
}

type HarnessAuthStatusParams = Extract<HarnessAuthParams, { action: "status" }>;

function normalizeCwd(cwd: string | undefined): string {
  if (!cwd) return "";
  return path.resolve(cwd);
}

function inspectCacheKey(params: HarnessInspectParams): string {
  const credentialAccess =
    params.credentialAccess === "retry" ? "" : (params.credentialAccess ?? "");
  return JSON.stringify([
    params.harnessId,
    normalizeCwd(params.cwd),
    params.purpose ?? "",
    credentialAccess,
  ]);
}

function authStatusCacheKey(params: HarnessAuthStatusParams): string {
  const skip = params.skipAccountIds ? [...params.skipAccountIds].sort() : [];
  return JSON.stringify([params.harnessId, params.accountId ?? "", skip]);
}

function isCacheableAuthStatus(status: HarnessAuthStatus): boolean {
  if (status.error !== undefined) return false;
  if (status.activeInstallation !== undefined) return false;
  const loginState = status.activeLogin?.state;
  if (loginState === "starting" || loginState === "waiting") return false;
  return true;
}

/**
 * In-memory TTL cache + in-flight deduplication for read-only Harness inspect and
 * auth status RPCs. Generation counters fence in-flight probes so an invalidation
 * caused by any mutation never lets an older probe repopulate stale data.
 */
export class HarnessProbeCache {
  readonly #inspectTtlMs: number;
  readonly #authStatusTtlMs: number;
  readonly #now: () => number;

  readonly #inspectEntries = new Map<string, CacheEntry<HarnessInspection>>();
  readonly #inspectFlights = new Map<string, Promise<unknown>>();
  readonly #inspectGenerations = new Map<string, number>();

  readonly #authEntries = new Map<string, CacheEntry<HarnessAuthStatus>>();
  readonly #authFlights = new Map<string, Promise<HarnessAuthStatus>>();
  readonly #authGenerations = new Map<string, number>();

  constructor(options: HarnessProbeCacheOptions = {}) {
    this.#inspectTtlMs = options.inspectTtlMs ?? DEFAULT_HARNESS_INSPECT_CACHE_TTL_MS;
    this.#authStatusTtlMs = options.authStatusTtlMs ?? DEFAULT_HARNESS_AUTH_STATUS_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  /** Invalidates both inspect and auth status caches for a single Harness. */
  invalidate(harnessId: string): void {
    this.invalidateInspect(harnessId);
    this.invalidateAuth(harnessId);
  }

  /** Invalidates all cached inspect and auth status entries across every Harness. */
  invalidateAll(): void {
    const ids = new Set<string>([
      ...this.#inspectGenerations.keys(),
      ...this.#authGenerations.keys(),
    ]);
    for (const key of this.#inspectEntries.keys()) {
      const harnessId = this.#harnessIdFromKey(key);
      if (harnessId) ids.add(harnessId);
    }
    for (const key of this.#inspectFlights.keys()) {
      const harnessId = this.#harnessIdFromKey(key);
      if (harnessId) ids.add(harnessId);
    }
    for (const key of this.#authEntries.keys()) {
      const harnessId = this.#harnessIdFromKey(key);
      if (harnessId) ids.add(harnessId);
    }
    for (const key of this.#authFlights.keys()) {
      const harnessId = this.#harnessIdFromKey(key);
      if (harnessId) ids.add(harnessId);
    }
    for (const id of ids) {
      this.#inspectGenerations.set(id, (this.#inspectGenerations.get(id) ?? 0) + 1);
      this.#authGenerations.set(id, (this.#authGenerations.get(id) ?? 0) + 1);
    }
    this.#inspectEntries.clear();
    this.#inspectFlights.clear();
    this.#authEntries.clear();
    this.#authFlights.clear();
  }

  /** Invalidates cached and in-flight inspect entries for a single Harness. */
  invalidateInspect(harnessId: string): void {
    this.#inspectGenerations.set(harnessId, (this.#inspectGenerations.get(harnessId) ?? 0) + 1);
    this.#deleteByHarness(this.#inspectEntries, harnessId);
    this.#deleteByHarness(this.#inspectFlights, harnessId);
  }

  /** Invalidates cached and in-flight auth status entries for a single Harness. */
  invalidateAuth(harnessId: string): void {
    this.#authGenerations.set(harnessId, (this.#authGenerations.get(harnessId) ?? 0) + 1);
    this.#deleteByHarness(this.#authEntries, harnessId);
    this.#deleteByHarness(this.#authFlights, harnessId);
  }

  async inspect(
    params: HarnessInspectParams,
    probe: () => Promise<unknown>,
    validateReady: (value: unknown) => HarnessInspection | undefined,
  ): Promise<unknown> {
    const { harnessId } = params;
    const isRetry = params.credentialAccess === "retry";
    const bypass = params.refresh === true || isRetry;
    const key = inspectCacheKey(params);

    if (bypass) {
      this.invalidateInspect(harnessId);
      const generation = this.#inspectGenerations.get(harnessId) ?? 0;
      const value = await probe();
      if (!isRetry && (this.#inspectGenerations.get(harnessId) ?? 0) === generation) {
        const ready = validateReady(value);
        if (ready && ready.status === "ready") {
          this.#inspectEntries.set(key, {
            value: structuredClone(ready),
            expiresAt: this.#now() + this.#inspectTtlMs,
          });
        }
      }
      return value;
    }

    const cached = this.#inspectEntries.get(key);
    if (cached) {
      if (this.#now() < cached.expiresAt) {
        return structuredClone(cached.value);
      }
      this.#inspectEntries.delete(key);
    }

    const active = this.#inspectFlights.get(key);
    if (active) {
      const value = await active;
      return value !== undefined && typeof value === "object" ? structuredClone(value) : value;
    }

    const generation = this.#inspectGenerations.get(harnessId) ?? 0;
    const flight = (async () => probe())()
      .then((value) => {
        if ((this.#inspectGenerations.get(harnessId) ?? 0) === generation) {
          const ready = validateReady(value);
          if (ready && ready.status === "ready") {
            this.#inspectEntries.set(key, {
              value: structuredClone(ready),
              expiresAt: this.#now() + this.#inspectTtlMs,
            });
          }
        }
        return value;
      })
      .finally(() => {
        if (this.#inspectFlights.get(key) === flight) {
          this.#inspectFlights.delete(key);
        }
      });

    this.#inspectFlights.set(key, flight);
    const value = await flight;
    return value !== undefined && typeof value === "object" ? structuredClone(value) : value;
  }

  async authStatus(
    params: HarnessAuthStatusParams,
    probe: () => Promise<HarnessAuthStatus>,
  ): Promise<HarnessAuthStatus> {
    const { harnessId } = params;
    const bypass = params.refresh === true;
    const key = authStatusCacheKey(params);

    if (bypass) {
      this.invalidateAuth(harnessId);
      const generation = this.#authGenerations.get(harnessId) ?? 0;
      const value = await probe();
      if (
        (this.#authGenerations.get(harnessId) ?? 0) === generation &&
        isCacheableAuthStatus(value)
      ) {
        this.#authEntries.set(key, {
          value: structuredClone(value),
          expiresAt: this.#now() + this.#authStatusTtlMs,
        });
      }
      return value;
    }

    const cached = this.#authEntries.get(key);
    if (cached) {
      if (this.#now() < cached.expiresAt) {
        return structuredClone(cached.value);
      }
      this.#authEntries.delete(key);
    }

    const active = this.#authFlights.get(key);
    if (active) {
      return structuredClone(await active);
    }

    const generation = this.#authGenerations.get(harnessId) ?? 0;
    const flight = (async () => probe())()
      .then((value) => {
        if (
          (this.#authGenerations.get(harnessId) ?? 0) === generation &&
          isCacheableAuthStatus(value)
        ) {
          this.#authEntries.set(key, {
            value: structuredClone(value),
            expiresAt: this.#now() + this.#authStatusTtlMs,
          });
        }
        return value;
      })
      .finally(() => {
        if (this.#authFlights.get(key) === flight) {
          this.#authFlights.delete(key);
        }
      });

    this.#authFlights.set(key, flight);
    return structuredClone(await flight);
  }

  #harnessIdFromKey(key: string): string | undefined {
    try {
      const parsed: unknown = JSON.parse(key);
      return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : undefined;
    } catch {
      return undefined;
    }
  }

  #deleteByHarness<T>(map: Map<string, T>, harnessId: string): void {
    const prefix = `[${JSON.stringify(harnessId)},`;
    for (const key of [...map.keys()]) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }
}
