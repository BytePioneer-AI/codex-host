import type { HarnessAdapter, InspectHarnessAccountInput } from "@codexhost/harness-adapter";
import {
  harnessAccountInspectResultSchema,
  harnessAccountSnapshotSchema,
  harnessAccountSourceListResultSchema,
  type HarnessAccountInspectResult,
  type HarnessAccountListResult,
  type HarnessAccountSnapshot,
  type HarnessAccountSourceListResult,
  type HarnessId,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";

const DEFAULT_ACCOUNT_INSPECTION_TIMEOUT_MS = 12_000;
const DEFAULT_ACCOUNT_CACHE_TTL_MS = 15_000;

function harnessName(
  harnessId: HarnessId,
  descriptors: readonly HarnessPluginDescriptor[],
): string {
  return descriptors.find((plugin) => plugin.id === harnessId)?.name ?? harnessId;
}

/** Only Adapters with native account telemetry become progressive query sources. */
export function listHarnessAccountSources(
  adapters: Iterable<HarnessAdapter>,
  descriptors: readonly HarnessPluginDescriptor[],
): HarnessAccountSourceListResult {
  return harnessAccountSourceListResultSchema.parse({
    sources: [...adapters].flatMap((adapter) =>
      adapter.inspectAccount || adapter.inspectAccounts
        ? [
            {
              harnessId: adapter.harnessId,
              harnessName: harnessName(adapter.harnessId, descriptors),
            },
          ]
        : [],
    ),
  });
}

/** A failed, unsupported, or malformed plugin produces an empty result without leaking diagnostics. */
export async function inspectHarnessAccount(
  adapter: HarnessAdapter,
  descriptors: readonly HarnessPluginDescriptor[],
  timeoutMs = DEFAULT_ACCOUNT_INSPECTION_TIMEOUT_MS,
  options?: InspectHarnessAccountInput,
): Promise<HarnessAccountInspectResult> {
  const identity = {
    harnessId: adapter.harnessId,
    harnessName: harnessName(adapter.harnessId, descriptors),
  };
  if (!adapter.inspectAccount && !adapter.inspectAccounts) {
    return harnessAccountInspectResultSchema.parse({ ...identity, account: null });
  }
  const refreshInput = options?.refresh === true;
  const allowCredentialRefresh = options?.allowCredentialRefresh === false;
  const input =
    refreshInput || allowCredentialRefresh || options?.billingSourceId
      ? {
          ...(options?.billingSourceId ? { billingSourceId: options.billingSourceId } : {}),
          ...(refreshInput ? { refresh: true } : {}),
          ...(allowCredentialRefresh ? { allowCredentialRefresh: false } : {}),
        }
      : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      Promise.resolve().then(async (): Promise<unknown> =>
        adapter.inspectAccounts
          ? input
            ? adapter.inspectAccounts(input)
            : adapter.inspectAccounts()
          : input
            ? adapter.inspectAccount?.(input)
            : adapter.inspectAccount?.(),
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    const accounts = projectAccountSnapshots(value);
    if (
      options?.billingSourceId &&
      (accounts.length !== 1 || accounts[0]?.billingSourceId !== options.billingSourceId)
    ) {
      return { ...identity, account: null };
    }
    return harnessAccountInspectResultSchema.parse({
      ...identity,
      account: accounts[0] ?? null,
      ...(accounts.length > 1 ? { accounts } : {}),
    });
  } catch {
    return harnessAccountInspectResultSchema.parse({ ...identity, account: null });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const MAX_HARNESS_ACCOUNT_SNAPSHOTS = 8;

function projectAccountSnapshots(value: unknown): HarnessAccountSnapshot[] {
  const candidates = Array.isArray(value) ? value : value == null ? [] : [value];
  const accounts: HarnessAccountSnapshot[] = [];
  for (const candidate of candidates) {
    if (accounts.length >= MAX_HARNESS_ACCOUNT_SNAPSHOTS) break;
    const parsed = harnessAccountSnapshotSchema.safeParse(candidate);
    if (parsed.success) accounts.push(parsed.data);
  }
  return accounts;
}

/** Keep both strict v0.68 response shapes intact without editing shared cache entries. */
function legacyAccount({
  freshness: _freshness,
  billingSourceId: _source,
  ...account
}: HarnessAccountSnapshot) {
  return account;
}

export function projectAccountInspection(
  result: HarnessAccountInspectResult,
  includeMetadata = false,
): HarnessAccountInspectResult {
  if (includeMetadata) return result;
  return {
    ...result,
    account: result.account && legacyAccount(result.account),
    ...(result.accounts ? { accounts: result.accounts.map(legacyAccount) } : {}),
  };
}

/** Rows exposed to settings, including every Billing Source from one inspection. */
export function listedHarnessAccounts(
  result: HarnessAccountInspectResult,
): HarnessAccountListResult["accounts"] {
  const rows = result.accounts ?? (result.account ? [result.account] : []);
  return rows.map((account) => ({
    ...legacyAccount(account),
    harnessId: result.harnessId,
    harnessName: result.harnessName,
  }));
}

interface CachedHarnessAccountInspection {
  readonly result: HarnessAccountInspectResult;
  readonly freshUntil: number;
}

function accountCacheVersion(adapter: HarnessAdapter) {
  try {
    return adapter.accountCacheVersion?.();
  } catch {
    // Treat an unreadable version as a cache miss without exposing plugin errors.
    return Symbol();
  }
}

const NO_CREDENTIAL_REFRESH_SUFFIX = "\0no-credential-refresh";

function harnessAccountCacheKey(harnessId: HarnessId, allowCredentialRefresh: boolean): string {
  return allowCredentialRefresh ? harnessId : `${harnessId}${NO_CREDENTIAL_REFRESH_SUFFIX}`;
}

/** Per-Harness result cache shared by progressive and legacy account inspection routes. */
export class HarnessAccountInspectionCache {
  readonly #versions = new Map<HarnessId, string | null | symbol>();
  readonly #results = new Map<string, CachedHarnessAccountInspection>();
  readonly #flights = new Map<string, Promise<HarnessAccountInspectResult>>();
  readonly #listeners = new Set<
    (harnessId: HarnessId, result: HarnessAccountInspectResult) => void
  >();

  constructor(
    private readonly ttlMs = DEFAULT_ACCOUNT_CACHE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Called after a forced refresh (`inspect(..., true)`) stored its new snapshot, never after a
   * cached or read-only answer, so a notification cannot feed back into another refresh.
   * One cache may serve several Host connections; each subscriber forwards to its own clients.
   * Listener exceptions are discarded so they cannot fail the refresh that stored the snapshot.
   */
  subscribe(
    listener: (harnessId: HarnessId, result: HarnessAccountInspectResult) => void,
  ): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /**
   * Drops the cached snapshot of one Harness, or of every Harness. A read-only inspection that is
   * already in flight keeps running and still answers its callers, but no longer refills the
   * cache, and later read-only calls start a fresh inspection instead of joining it.
   */
  invalidate(harnessId?: HarnessId): void {
    if (harnessId === undefined) {
      this.#results.clear();
      this.#versions.clear();
      this.#flights.clear();
    } else {
      this.#versions.delete(harnessId);
      for (const key of [
        harnessAccountCacheKey(harnessId, true),
        harnessAccountCacheKey(harnessId, false),
      ]) {
        this.#results.delete(key);
        this.#flights.delete(key);
      }
    }
  }

  /** A single-source reply is never a complete Harness snapshot. Patch only matching
   * cached rows, preserving sibling lifetimes and any concurrent invalidation. */
  async #inspectSource(
    adapter: HarnessAdapter,
    descriptors: readonly HarnessPluginDescriptor[],
    billingSourceId: string,
    allowCredentialRefresh: boolean,
  ): Promise<HarnessAccountInspectResult> {
    const keys = (allowCredentialRefresh ? [true, false] : [false]).map((allow) =>
      harnessAccountCacheKey(adapter.harnessId, allow),
    );
    const previous = keys.map((key) => this.#results.get(key));
    const result = await inspectHarnessAccount(
      adapter,
      descriptors,
      DEFAULT_ACCOUNT_INSPECTION_TIMEOUT_MS,
      {
        billingSourceId,
        refresh: true,
        allowCredentialRefresh,
      },
    );
    const fresh = result.account;
    if (!fresh || fresh.freshness === "cached") return result;
    for (const [index, key] of keys.entries()) {
      const cached = previous[index];
      if (!cached || this.#results.get(key) !== cached) continue;
      const replace = (item: HarnessAccountSnapshot) =>
        item.billingSourceId === billingSourceId ? fresh : item;
      const old = cached.result;
      this.#results.set(key, {
        freshUntil: cached.freshUntil,
        result: {
          ...old,
          account: old.account && replace(old.account),
          ...(old.accounts ? { accounts: old.accounts.map(replace) } : {}),
        },
      });
    }
    return result;
  }

  inspect(
    adapter: HarnessAdapter,
    descriptors: readonly HarnessPluginDescriptor[],
    refresh = false,
    options?: InspectHarnessAccountInput,
  ): Promise<HarnessAccountInspectResult> {
    const version = accountCacheVersion(adapter);
    if (version !== undefined && version !== this.#versions.get(adapter.harnessId)) {
      this.invalidate(adapter.harnessId);
      this.#versions.set(adapter.harnessId, version);
    }
    const allowCredentialRefresh = options?.allowCredentialRefresh !== false;
    if (options?.billingSourceId) {
      return this.#inspectSource(
        adapter,
        descriptors,
        options.billingSourceId,
        allowCredentialRefresh,
      );
    }
    const cacheKey = harnessAccountCacheKey(adapter.harnessId, allowCredentialRefresh);
    const cached = this.#results.get(cacheKey);
    if (!refresh && cached && this.now() < cached.freshUntil) {
      return Promise.resolve(cached.result);
    }
    if (!refresh && !allowCredentialRefresh) {
      // A fresh credential-enabled snapshot is strictly authoritative for read-only callers too.
      const credentialCached = this.#results.get(harnessAccountCacheKey(adapter.harnessId, true));
      if (credentialCached && this.now() < credentialCached.freshUntil) {
        return Promise.resolve(credentialCached.result);
      }
    }
    const active = this.#flights.get(cacheKey);
    if (!refresh && active) return active;
    const flight = inspectHarnessAccount(
      adapter,
      descriptors,
      DEFAULT_ACCOUNT_INSPECTION_TIMEOUT_MS,
      {
        ...(refresh ? { refresh: true } : {}),
        ...(options?.allowCredentialRefresh === false ? { allowCredentialRefresh: false } : {}),
      },
    )
      .then((result) => {
        if (version !== undefined && version !== accountCacheVersion(adapter)) {
          return { harnessId: result.harnessId, harnessName: result.harnessName, account: null };
        }
        // Only the flight still registered for this Harness may write back: one that
        // `invalidate()` dropped while it was running must not put its stale snapshot back.
        if (this.#flights.get(cacheKey) === flight) {
          const snapshot = { result, freshUntil: this.now() + this.ttlMs };
          this.#results.set(cacheKey, snapshot);
          if (refresh) {
            // A credential-enabled forced refresh is authoritative for the read-only bucket
            // too, so a queued silent notification cannot replay an older maintenance null.
            // Drop any older read-only flight so its late result cannot overwrite this snapshot.
            // The reverse is not allowed: a maintenance result must never suppress settings.
            if (allowCredentialRefresh) {
              const readOnlyKey = harnessAccountCacheKey(adapter.harnessId, false);
              this.#flights.delete(readOnlyKey);
              this.#results.set(readOnlyKey, snapshot);
            }
            // The snapshot is already stored; a failed notification must not fail the refresh.
            for (const listener of [...this.#listeners]) {
              try {
                listener(adapter.harnessId, result);
              } catch {
                // Keep notifying the remaining subscribers.
              }
            }
          }
        }
        return result;
      })
      .finally(() => {
        if (this.#flights.get(cacheKey) === flight) {
          this.#flights.delete(cacheKey);
        }
      });
    this.#flights.set(cacheKey, flight);
    return flight;
  }
}

/** Legacy aggregate interface retained for older Renderer clients. */
export async function inspectHarnessAccounts(
  adapters: Iterable<HarnessAdapter>,
  descriptors: readonly HarnessPluginDescriptor[],
  timeoutMs = DEFAULT_ACCOUNT_INSPECTION_TIMEOUT_MS,
): Promise<HarnessAccountListResult> {
  const inspections = await Promise.all(
    [...adapters].map((adapter) => inspectHarnessAccount(adapter, descriptors, timeoutMs)),
  );
  return {
    accounts: inspections.flatMap((result) => listedHarnessAccounts(result)),
  };
}
