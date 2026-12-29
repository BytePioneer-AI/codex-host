import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import type {
  HarnessUsageEntry,
  HarnessUsageStatisticsCapability,
  HarnessUsageSubagentEdge,
} from "@codexhost/harness-adapter";
import type { StoredDelegationRecordV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type {
  UsageStatisticsParams,
  UsageStatisticsRange,
  UsageStatisticsResult,
  UsageStatisticsSession,
  UsageStatisticsTotals,
} from "@codexhost/shared-contracts";

import { withHostSessionTitles, type UsageSessionTitleRecord } from "./usage-session-titles.js";
import { readUsageStatisticsSources } from "./usage-statistics-sources.js";
import {
  createUsageStatisticsCalendar,
  shiftUsageDate,
  type UsageStatisticsCalendar,
} from "./usage-statistics-calendar.js";
import {
  USAGE_CACHE_VERSION,
  createHarnessUsageCache,
  forEachDeduplicatedHarnessEntry,
  listCachedSessionIds,
  persistHarnessCache,
  readPersistedHarnessCache,
  removeHarnessSource,
  stageHarnessSource,
  usageCacheFilePath,
  verifyPersistedHarnessCache,
  type HarnessUsageCache,
  type UsageEntryView,
  type UtcRangeBounds,
} from "./usage-statistics-store.js";
import {
  collectUnifiedSubagentEdges,
  rollupUsageStatisticsSessions,
  sessionCompositeKey,
  type SubagentRelationEdge,
} from "./usage-subagent-rollup.js";

import {
  cacheWrite1hPrice,
  type ModelPrice,
  type ModelPriceCatalog,
  type ModelPriceLookup,
} from "./model-prices.js";

const STALE_AFTER_MS = 10_000;
const DEFAULT_WARMUP_DELAY_MS = 5_000;
const REFRESH_WAIT_MS = 2_000;
/** Without a request for this long, the parsed fingerprints leave memory until the next request. */
const IDLE_RELEASE_MS = 10 * 60_000;
/** At most one checkpoint flush of a Harness's cache per interval while its sessions keep growing. */
const PERSIST_INTERVAL_MS = 60_000;
const TOKENS_PER_PRICE_UNIT = 1_000_000;
const HOUR_MS = 3_600_000;

export interface UsageStatisticsSource {
  harness: string;
  capability: HarnessUsageStatisticsCapability;
}

export interface UsageStatisticsOptions {
  /** Holds the parse cache; it can be deleted at any time and is rebuilt from native storage. */
  directory: string;
  prices: ModelPriceCatalog;
  /** Freshness window before a warm read triggers a background refresh; defaults to 10s. */
  staleAfterMs?: number;
  now?: () => number;
  diagnose?: (message: string) => void;
}

export interface UsageStatisticsSnapshot {
  readonly now: number;
  readonly lookup: ModelPriceLookup;
  readonly reading: {
    readonly refreshed: boolean;
    readonly refreshing: boolean;
    readonly sources: number;
    readonly read: number;
  };
  readonly failures: readonly { readonly harness: string; readonly message: string }[];
  readonly caches: ReadonlyMap<
    string,
    {
      readonly filePath: string;
      readonly cache: HarnessUsageCache;
      readonly modelLabels: Readonly<Record<string, string>> | undefined;
    }
  >;
  readThreadTitles(): Promise<readonly UsageSessionTitleRecord[]>;
  reportUnlistedModel(): void;
  reportCorruptCache(): void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseIsoDateUtcMs(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
}

function computeUtcRangeBounds(
  from: string | null,
  to: string,
  zone: string,
): UtcRangeBounds | null {
  if (from === null) return null;
  if (zone === Intl.DateTimeFormat().resolvedOptions().timeZone) {
    const start = new Date(`${from}T00:00:00`);
    const end = new Date(`${to}T00:00:00`);
    end.setDate(end.getDate() + 1);
    // A midnight transition can repeat or skip part of a civil date. Keep the padded path
    // around offset changes and for viewers in a different time zone.
    const stable = (boundary: Date) =>
      new Date(boundary.getTime() - 24 * HOUR_MS).getTimezoneOffset() ===
      new Date(boundary.getTime() + 24 * HOUR_MS).getTimezoneOffset();
    if (start < end && stable(start) && stable(end)) {
      return { minMs: start.getTime(), maxMs: end.getTime() - 1 };
    }
  }
  // Pad generously around UTC midnights to cover all IANA offsets (UTC-12..UTC+14) and DST shifts.
  return {
    minMs: parseIsoDateUtcMs(from) - 36 * HOUR_MS,
    maxMs: parseIsoDateUtcMs(to) + 60 * HOUR_MS,
  };
}

const SESSIONS_PER_MEASURE = 50;
const MODELS_PER_SESSION = 16;
const TEXT_COLLATOR = new Intl.Collator();
const MAX_CALENDAR_CACHE = 8;
const MAX_OPTIONS_CACHE = 16;
const MAX_RESULT_CACHE = 24;

type PureUsageStatisticsResult = Omit<UsageStatisticsResult, "reading" | "failures">;

type RangeOptionsSnapshot = Readonly<Pick<UsageStatisticsResult, "options" | "modelLabels">>;

interface CachedAggregation {
  readonly result: PureUsageStatisticsResult;
  readonly unlistedModel: boolean;
  readonly incomplete?: boolean;
}

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function filterKey(value: string | null | undefined): string {
  if (value === undefined) return "u";
  if (value === null) return "n";
  return `v:${value}`;
}

function sameModelLabels(
  left: ReadonlyMap<string, Readonly<Record<string, string>>>,
  right: ReadonlyMap<string, Readonly<Record<string, string>>>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [harness, leftMap] of left) {
    const rightMap = right.get(harness);
    if (!rightMap) return false;
    const leftKeys = Object.keys(leftMap);
    const rightKeys = Object.keys(rightMap);
    if (leftKeys.length !== rightKeys.length) return false;
    for (let i = 0; i < leftKeys.length; i += 1) {
      const key = leftKeys[i]!;
      if (!Object.hasOwn(rightMap, key) || leftMap[key] !== rightMap[key]) return false;
    }
  }
  return true;
}

function sameSubagentEdges(
  left: ReadonlyMap<string, readonly HarnessUsageSubagentEdge[]>,
  right: ReadonlyMap<string, readonly HarnessUsageSubagentEdge[]>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [harness, leftEdges] of left) {
    const rightEdges = right.get(harness);
    if (!rightEdges || leftEdges.length !== rightEdges.length) return false;
    for (let i = 0; i < leftEdges.length; i += 1) {
      const a = leftEdges[i]!;
      const b = rightEdges[i]!;
      if (
        a.parentSessionId !== b.parentSessionId ||
        a.childSessionId !== b.childSessionId ||
        a.childTitle !== b.childTitle ||
        a.parentTitle !== b.parentTitle ||
        a.parentCwd !== b.parentCwd ||
        a.childUpdatedAtMs !== b.childUpdatedAtMs
      ) {
        return false;
      }
    }
  }
  return true;
}

function emptyTotals(): UsageStatisticsTotals {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheKnownInputTokens: 0,
    cacheHitCachedInputTokens: 0,
    cacheHitInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    costUsd: 0,
    unpricedRequests: 0,
    unmeteredRequests: 0,
  };
}

function addEntry(totals: UsageStatisticsTotals, entry: UsageEntryView, cost: number | null) {
  totals.requests += 1;
  // Without token counts there is nothing to sum or price.
  if (entry.tokensUnknown) {
    totals.unmeteredRequests += 1;
    return;
  }
  totals.inputTokens += entry.inputTokens;
  totals.outputTokens += entry.outputTokens;
  totals.reasoningOutputTokens += entry.reasoningOutputTokens ?? 0;
  if (entry.cachedInputTokens !== undefined) {
    totals.cacheHitCachedInputTokens += entry.cachedInputTokens;
    totals.cacheHitInputTokens += entry.inputTokens;
    totals.cachedInputTokens += entry.cachedInputTokens;
    totals.cacheWriteInputTokens += entry.cacheWriteInputTokens ?? 0;
    totals.cacheKnownInputTokens += entry.inputTokens;
  }
  if (cost === null) totals.unpricedRequests += 1;
  else totals.costUsd += cost;
}

/** Input that neither came from nor went to the cache, plus output: the page's "tokens". */
function tokensWithoutCache(totals: UsageStatisticsTotals): number {
  return (
    totals.inputTokens -
    totals.cachedInputTokens -
    totals.cacheWriteInputTokens +
    totals.outputTokens
  );
}

function grouped<K, T extends object>(
  map: Map<K, UsageStatisticsTotals>,
  shape: (key: K) => T,
): Array<T & UsageStatisticsTotals> {
  return [...map]
    .map(([key, totals]) => ({ ...shape(key), ...totals }))
    .sort(
      (left, right) =>
        right.costUsd - left.costUsd || tokensWithoutCache(right) - tokensWithoutCache(left),
    );
}

function bucket<K>(map: Map<K, UsageStatisticsTotals>, key: K): UsageStatisticsTotals {
  let totals = map.get(key);
  if (!totals) {
    totals = emptyTotals();
    map.set(key, totals);
  }
  return totals;
}

const RANGE_DAYS: Record<UsageStatisticsRange, number | null> = {
  today: 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
  all: null,
};

/**
 * One request's API-equivalent cost at `price`; null when it cannot be priced.
 * Requires `cachedInputTokens` to be known; missing `cacheWriteInputTokens` is treated as 0
 * (no cache write surcharge).
 */
export function usageEntryCostUsd(
  price: ModelPrice | null,
  entry: HarnessUsageEntry | UsageEntryView,
): number | null {
  const cacheRead = entry.cachedInputTokens;
  if (!price || cacheRead === undefined) return null;
  const cacheWrite = entry.cacheWriteInputTokens ?? 0;
  const cacheWrite1h = cacheWrite > 0 ? (entry.cacheWrite1hInputTokens ?? 0) : 0;
  const cacheWrite5m = Math.max(0, cacheWrite - cacheWrite1h);
  if (
    (cacheRead > 0 && price.cacheRead === undefined) ||
    (cacheWrite5m > 0 && price.cacheWrite === undefined)
  ) {
    return null;
  }
  return (
    ((entry.inputTokens - cacheRead - cacheWrite) * price.input +
      cacheRead * (price.cacheRead ?? 0) +
      cacheWrite5m * (price.cacheWrite ?? 0) +
      cacheWrite1h * cacheWrite1hPrice(price) +
      entry.outputTokens * price.output) /
    TOKENS_PER_PRICE_UNIT
  );
}

/**
 * Machine-wide usage from the Harnesses' local storage. Each source is parsed once per
 * fingerprint and stored incrementally in SQLite; a request copied into several sources (a fork,
 * a resume) is counted once; cost is priced when read, so a new or changed price restates history.
 */
export class UsageStatistics {
  readonly #options: UsageStatisticsOptions;
  readonly #directory: string;
  readonly #staleAfterMs: number;
  readonly #abort = new AbortController();
  readonly #caches = new Map<string, HarnessUsageCache>();
  readonly #failures = new Map<string, string>();
  #sources: (() => readonly UsageStatisticsSource[]) | null = null;
  #readThreadTitles: (() => Promise<readonly UsageSessionTitleRecord[]>) | undefined;
  #readHostRecords: (() => Promise<readonly StoredThreadSummaryV1[]>) | undefined;
  #readDelegations: (() => Promise<readonly StoredDelegationRecordV1[]>) | undefined;
  #loaded: Promise<void> | null = null;
  #verifying: Promise<boolean> | null = null;
  #refreshing: Promise<void> | null = null;
  #warming: Promise<void> | null = null;
  readonly #refreshWaiters = new Set<() => void>();
  #refreshedAtMs = 0;
  #invalidationEpoch = 0;
  #modelLabels = new Map<string, Readonly<Record<string, string>>>();
  #modelLabelsRevision = 0;
  #subagentEdges = new Map<string, readonly HarnessUsageSubagentEdge[]>();
  #subagentEdgesRevision = 0;
  #calendars = new Map<string, UsageStatisticsCalendar>();
  #optionsCache = new Map<string, RangeOptionsSnapshot>();
  #resultCache = new Map<string, CachedAggregation>();
  #inFlightAggregations = new Map<string, Promise<CachedAggregation>>();
  #progress = { sources: 0, read: 0 };
  #requestedAtMs = 0;
  #releaseTimer: NodeJS.Timeout | undefined;
  #warmupTimer: NodeJS.Timeout | undefined;
  #warmupScheduled = false;
  #warmupAwaitingSources = false;

  constructor(options: UsageStatisticsOptions) {
    this.#options = options;
    this.#directory = path.join(options.directory, `v${USAGE_CACHE_VERSION}`);
    this.#staleAfterMs = options.staleAfterMs ?? STALE_AFTER_MS;
  }

  /** Attach native storage and, optionally, fresh persisted Desktop title and delegation metadata. */
  attach(
    sources: () => readonly UsageStatisticsSource[],
    readThreadTitles?: () => Promise<readonly UsageSessionTitleRecord[]>,
    readSubagentMetadata?: {
      readonly listThreadSummaries?: () => Promise<readonly StoredThreadSummaryV1[]>;
      readonly listDelegations?: () => Promise<readonly StoredDelegationRecordV1[]>;
    },
  ): void {
    this.#sources = sources;
    this.#readThreadTitles = readThreadTitles;
    this.#readHostRecords = readSubagentMetadata?.listThreadSummaries;
    this.#readDelegations = readSubagentMetadata?.listDelegations;
    if (this.#warmupAwaitingSources && !this.#abort.signal.aborted) {
      this.#warmupAwaitingSources = false;
      void this.#startWarmup();
    }
  }

  /**
   * Schedules a low-priority, abortable background warm-up so persisted SQLite metadata and the
   * default 30-day aggregation are ready before the first user visit. The timer is `.unref()`'d
   * and cancelled on `close()` so shutdown and tests never hang.
   */
  scheduleWarmup(delayMs = DEFAULT_WARMUP_DELAY_MS): void {
    if (this.#abort.signal.aborted || this.#warmupScheduled) return;
    this.#warmupScheduled = true;
    this.#warmupTimer = setTimeout(() => {
      this.#warmupTimer = undefined;
      void this.#startWarmup();
    }, delayMs);
    this.#warmupTimer.unref();
  }

  close(): void {
    clearTimeout(this.#warmupTimer);
    this.#warmupTimer = undefined;
    this.#warmupAwaitingSources = false;
    clearTimeout(this.#releaseTimer);
    this.#abort.abort();
    for (const finish of this.#refreshWaiters) finish();
    this.#calendars.clear();
    this.#optionsCache.clear();
    this.#resultCache.clear();
    this.#inFlightAggregations.clear();
  }

  /**
   * What is known now; a stale result starts a background refresh for the next request. The
   * first request, and the first after an idle release, waits for the disk cache metadata.
   */
  async get(params: UsageStatisticsParams | UsageStatisticsRange): Promise<UsageStatisticsResult> {
    const waitForRefresh = typeof params !== "string" && Boolean(params.waitForRefresh);
    const { now, lookup } = await this.#prepareRead(waitForRefresh);
    const normalizedParams = typeof params === "string" ? { range: params } : params;
    let unifiedSubagentEdges: readonly SubagentRelationEdge[] | undefined;
    let hostEdgesCacheKey = "";
    if (normalizedParams.includeSubagents === true) {
      let hostRecords: readonly StoredThreadSummaryV1[] | undefined;
      let hostDelegations: readonly StoredDelegationRecordV1[] | undefined;
      if (this.#readHostRecords) {
        try {
          hostRecords = await this.#readHostRecords();
        } catch (error) {
          this.#options.diagnose?.(`Usage statistics host records unavailable: ${message(error)}`);
        }
      }
      if (this.#readDelegations) {
        try {
          hostDelegations = await this.#readDelegations();
        } catch (error) {
          this.#options.diagnose?.(`Usage statistics delegations unavailable: ${message(error)}`);
        }
      }
      unifiedSubagentEdges = collectUnifiedSubagentEdges({
        pluginEdgesByHarness: this.#subagentEdges,
        ...(hostRecords ? { hostRecords } : {}),
        ...(hostDelegations ? { hostDelegations } : {}),
      });
      if (hostRecords || hostDelegations) {
        hostEdgesCacheKey = JSON.stringify(
          unifiedSubagentEdges.map((edge) => [
            edge.parentHarness,
            edge.parentSessionId,
            edge.childHarness,
            edge.childSessionId,
            edge.childUpdatedAtMs ?? null,
            edge.parentTitle ?? null,
            edge.childTitle ?? null,
            edge.parentProject ?? null,
          ]),
        );
      }
    }
    const aggregated = await this.#resolveAggregation(
      normalizedParams,
      now,
      lookup,
      unifiedSubagentEdges,
      hostEdgesCacheKey,
    );
    if (aggregated.unlistedModel) this.#options.prices.missing();
    const pure = aggregated.result;
    const result: UsageStatisticsResult = {
      range: pure.range,
      from: pure.from,
      to: pure.to,
      filters: pure.filters,
      reading: {
        complete: !aggregated.incomplete && this.#refreshedAtMs > 0 && this.#refreshing === null,
        sources: this.#progress.sources,
        read: this.#progress.read,
      },
      failures: [...this.#failures].map(([name, text]) => ({
        harness: name,
        message: text.slice(0, 2048),
      })),
      options: pure.options,
      modelLabels: pure.modelLabels,
      credits: pure.credits,
      totals: pure.totals,
      daily: pure.daily,
      hourly: pure.hourly,
      byHarness: pure.byHarness,
      byModel: pure.byModel,
      byProject: pure.byProject,
      sessions: pure.sessions,
      recentSessions: pure.recentSessions,
    };
    if (this.#readThreadTitles && (result.sessions.length || result.recentSessions?.length)) {
      try {
        return withHostSessionTitles(result, await this.#readThreadTitles());
      } catch (error) {
        this.#options.diagnose?.(`Usage statistics Thread titles unavailable: ${message(error)}`);
      }
    }
    return result;
  }

  /**
   * Read-only access to the verified SQLite caches, refresh progress, and price lookup so sibling
   * aggregators (such as AnnualReportService) share cache state without rescanning native storage.
   */
  async prepareSnapshot(options?: {
    readonly waitForRefresh?: boolean | undefined;
  }): Promise<UsageStatisticsSnapshot> {
    const { now, lookup } = await this.#prepareRead(Boolean(options?.waitForRefresh));
    const caches = new Map<
      string,
      {
        readonly filePath: string;
        readonly cache: HarnessUsageCache;
        readonly modelLabels: Readonly<Record<string, string>> | undefined;
      }
    >();
    for (const [harness, cache] of this.#caches) {
      caches.set(harness, {
        filePath: this.#file(harness),
        cache,
        modelLabels: this.#modelLabels.get(harness),
      });
    }
    return {
      now,
      lookup,
      reading: {
        refreshed: this.#refreshedAtMs > 0,
        refreshing: this.#refreshing !== null,
        sources: this.#progress.sources,
        read: this.#progress.read,
      },
      failures: [...this.#failures].map(([name, text]) => ({
        harness: name,
        message: text.slice(0, 2048),
      })),
      caches,
      readThreadTitles: async () => {
        if (!this.#readThreadTitles) return [];
        try {
          return await this.#readThreadTitles();
        } catch (error) {
          this.#options.diagnose?.(`Usage statistics Thread titles unavailable: ${message(error)}`);
          return [];
        }
      },
      reportUnlistedModel: () => {
        this.#options.prices.missing();
      },
      reportCorruptCache: () => {
        this.#invalidateCacheEpoch();
        if (!this.#refreshing) this.#startRefresh();
      },
    };
  }

  async #prepareRead(waitForRefresh: boolean): Promise<{ now: number; lookup: ModelPriceLookup }> {
    this.#requestedAtMs = this.#now();
    if (!this.#releaseTimer) this.#scheduleRelease(IDLE_RELEASE_MS);
    // Only follow-up reads wait. Check disk state, enabled plugins, prices and midnight after waiting.
    if (waitForRefresh && this.#refreshing) {
      // Detach timed-out callers even if a reader never settles.
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          this.#refreshWaiters.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, REFRESH_WAIT_MS);
        this.#refreshWaiters.add(finish);
      });
    }
    await this.#load();
    if (this.#sources) {
      const enabled = new Set(this.#sources().map(({ harness }) => harness));
      for (const harness of this.#caches.keys()) {
        if (enabled.has(harness)) continue;
        this.#caches.delete(harness);
        this.#failures.delete(harness);
        if (this.#modelLabels.delete(harness)) {
          this.#modelLabelsRevision += 1;
        }
      }
    }
    const invalidated = await this.#verifyPersistedCaches();
    if (invalidated) {
      this.#invalidateCacheEpoch();
    }
    const now = this.#now();
    if (
      !this.#refreshing &&
      (this.#refreshedAtMs === 0 || now - this.#refreshedAtMs > STALE_AFTER_MS)
    ) {
      this.#startRefresh();
    }
    const lookup = await this.#options.prices.lookup();
    return { now, lookup };
  }

  /** Completes the current refresh (including any recovery pass), for tests and settled callers. */
  async settled(): Promise<void> {
    while (this.#warming || this.#refreshing) {
      if (this.#warming) await this.#warming;
      if (this.#refreshing) await this.#refreshing;
    }
  }

  #pruneDisabledCaches(): void {
    if (!this.#sources) return;
    const enabled = new Set(this.#sources().map(({ harness }) => harness));
    for (const harness of this.#caches.keys()) {
      if (enabled.has(harness)) continue;
      this.#caches.delete(harness);
      this.#failures.delete(harness);
      if (this.#modelLabels.delete(harness)) {
        this.#modelLabelsRevision += 1;
      }
      if (this.#subagentEdges.delete(harness)) {
        this.#subagentEdgesRevision += 1;
      }
    }
  }

  #startWarmup(): Promise<void> {
    if (this.#warming) return this.#warming;
    const run = this.#runWarmup()
      .catch((error: unknown) =>
        this.#options.diagnose?.(`Usage statistics warmup: ${message(error)}`),
      )
      .finally(() => {
        if (this.#warming === run) this.#warming = null;
      });
    this.#warming = run;
    return run;
  }

  async #runWarmup(): Promise<void> {
    await yieldToEventLoop();
    if (this.#abort.signal.aborted) return;
    if (this.#requestedAtMs === 0) this.#requestedAtMs = this.#now();
    if (!this.#releaseTimer) this.#scheduleRelease(IDLE_RELEASE_MS);
    await this.#load();
    if (this.#abort.signal.aborted) return;
    this.#pruneDisabledCaches();
    const invalidated = await this.#verifyPersistedCaches();
    if (invalidated) this.#invalidateCacheEpoch();
    if (this.#abort.signal.aborted) return;
    const lookup = await this.#options.prices.lookup().catch(() => null);
    if (this.#abort.signal.aborted) return;
    if (!this.#sources) {
      this.#warmupAwaitingSources = true;
      if (lookup && this.#caches.size > 0) {
        await this.#resolveAggregation({ range: "30d" }, this.#now(), lookup).catch(
          () => undefined,
        );
      }
      return;
    }
    if (!this.#refreshing && this.#refreshedAtMs === 0) {
      this.#startRefresh();
    }
    if (this.#refreshing) await this.#refreshing;
    if (this.#abort.signal.aborted || !lookup) return;
    await this.#resolveAggregation({ range: "30d" }, this.#now(), lookup).catch(() => undefined);
  }

  #verifyPersistedCaches(): Promise<boolean> {
    if (this.#verifying) return this.#verifying;
    const run = (async () => {
      const checks = await Promise.all(
        [...this.#caches].map(([harness, cache]) =>
          verifyPersistedHarnessCache(this.#file(harness), cache),
        ),
      );
      return checks.some((valid) => !valid);
    })().finally(() => {
      if (this.#verifying === run) this.#verifying = null;
    });
    this.#verifying = run;
    return run;
  }

  #calendar(timeZone?: string): UsageStatisticsCalendar {
    const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const resolvedZone = timeZone ?? localZone;
    const key =
      resolvedZone === localZone
        ? `local:${localZone}:${process.env.TZ ?? ""}`
        : `iana:${resolvedZone}`;
    const cached = lruGet(this.#calendars, key);
    if (cached) return cached;
    const created = createUsageStatisticsCalendar(resolvedZone);
    lruSet(this.#calendars, key, created, MAX_CALENDAR_CACHE);
    return created;
  }

  #dataStateKey(): string {
    const parts: string[] = [
      String(this.#modelLabelsRevision),
      String(this.#subagentEdgesRevision),
    ];
    for (const [harness, cache] of this.#caches) {
      parts.push(
        `${harness}#${cache.cacheId}:${cache.dataRevision}:${cache.persistedOnDisk ? 1 : 0}:${cache.diskFileSignature}:${cache.stagedUpserts.size}:${cache.stagedDeletes.size}`,
      );
    }
    return parts.join("|");
  }

  #invalidateCacheEpoch(): void {
    this.#invalidationEpoch += 1;
    this.#refreshedAtMs = 0;
    this.#optionsCache.clear();
    this.#resultCache.clear();
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #scheduleRelease(delayMs: number): void {
    if (this.#abort.signal.aborted) return;
    this.#releaseTimer = setTimeout(() => {
      void this.#releaseWhenIdle().catch((error: unknown) => {
        this.#options.diagnose?.(`Usage statistics release: ${message(error)}`);
        this.#scheduleRelease(IDLE_RELEASE_MS);
      });
    }, delayMs);
    this.#releaseTimer.unref();
  }

  /**
   * Returns to the state before the first request once no request has arrived for
   * IDLE_RELEASE_MS. A running refresh or a cache that could not be written keeps everything
   * for another period.
   */
  async #releaseWhenIdle(): Promise<void> {
    if (this.#abort.signal.aborted) return;
    const requestedAtMs = this.#requestedAtMs;
    const idleMs = this.#now() - requestedAtMs;
    if (idleMs < IDLE_RELEASE_MS) {
      this.#scheduleRelease(IDLE_RELEASE_MS - idleMs);
      return;
    }
    if (!this.#refreshing) {
      for (const [harness, cache] of this.#caches) await this.#persist(harness, cache);
      if (this.#abort.signal.aborted) return;
      const unsaved = [...this.#caches.values()].some((cache) => cache.dirty);
      // A request that arrived while the caches were being written keeps them.
      if (!unsaved && this.#requestedAtMs === requestedAtMs) {
        this.#releaseTimer = undefined;
        this.#caches.clear();
        this.#failures.clear();
        this.#modelLabels.clear();
        this.#modelLabelsRevision += 1;
        this.#subagentEdges.clear();
        this.#subagentEdgesRevision += 1;
        this.#calendars.clear();
        this.#optionsCache.clear();
        this.#resultCache.clear();
        this.#inFlightAggregations.clear();
        this.#progress = { sources: 0, read: 0 };
        this.#refreshedAtMs = 0;
        this.#loaded = null;
        this.#warmupAwaitingSources = false;
        return;
      }
    }
    this.#scheduleRelease(IDLE_RELEASE_MS);
  }

  #startRefresh(): void {
    const epochAtStart = this.#invalidationEpoch;
    this.#refreshing = this.#refresh(epochAtStart)
      .catch((error: unknown) => this.#options.diagnose?.(`Usage statistics: ${message(error)}`))
      .finally(() => {
        this.#refreshing = null;
        if (!this.#abort.signal.aborted && this.#invalidationEpoch !== epochAtStart) {
          this.#startRefresh();
        } else {
          for (const finish of this.#refreshWaiters) finish();
        }
      });
  }

  async #refresh(epochAtStart: number): Promise<void> {
    const signal = this.#abort.signal;
    const listed: Array<{
      harness: string;
      capability: HarnessUsageStatisticsCapability;
      ids: { id: string; fingerprint: string }[];
    }> = [];
    this.#progress = { sources: 0, read: 0 };
    // Let the caller return its warm or persisted snapshot before adapters scan disk or SQLite.
    await yieldToEventLoop();
    if (signal.aborted) return;
    const sources = this.#sources?.() ?? [];
    const discovered = await Promise.all(
      sources.map(async ({ harness, capability }) => {
        let labels: Readonly<Record<string, string>> | undefined;
        try {
          const raw = await capability.readModelLabels?.(signal);
          if (raw) {
            labels = Object.fromEntries(
              Object.entries(raw).filter(
                ([id, label]) =>
                  id.length > 0 &&
                  id.length <= 512 &&
                  typeof label === "string" &&
                  label.length > 0 &&
                  label.length <= 512,
              ),
            );
          }
        } catch {
          // Optional display metadata must never prevent usage collection or pricing.
        }
        let subagentEdges: readonly HarnessUsageSubagentEdge[] | undefined;
        let subagentEdgesFailed = false;
        try {
          const rawEdges = await capability.readSubagentEdges?.(signal);
          if (rawEdges && rawEdges.length > 0) subagentEdges = rawEdges;
        } catch {
          // Optional subagent relations must never prevent usage collection or pricing.
          subagentEdgesFailed = true;
        }
        try {
          const ids = [...(await capability.listSources(signal))];
          return { harness, capability, labels, subagentEdges, subagentEdgesFailed, ids };
        } catch (error) {
          return {
            harness,
            capability,
            labels,
            subagentEdges,
            subagentEdgesFailed,
            error: message(error),
          };
        }
      }),
    );
    if (signal.aborted) return;
    const nextModelLabels = new Map<string, Readonly<Record<string, string>>>();
    const nextSubagentEdges = new Map<string, readonly HarnessUsageSubagentEdge[]>();
    for (const item of discovered) {
      if (item.labels && Object.keys(item.labels).length > 0) {
        nextModelLabels.set(item.harness, item.labels);
      }
      if (item.subagentEdgesFailed) {
        const previous = this.#subagentEdges.get(item.harness);
        if (previous && previous.length > 0) {
          nextSubagentEdges.set(item.harness, previous);
        }
      } else if (item.subagentEdges && item.subagentEdges.length > 0) {
        nextSubagentEdges.set(item.harness, item.subagentEdges);
      }
      if ("ids" in item && item.ids) {
        listed.push({ harness: item.harness, capability: item.capability, ids: item.ids });
        this.#progress.sources += item.ids.length;
        this.#failures.delete(item.harness);
      } else if ("error" in item && item.error !== undefined) {
        this.#failures.set(item.harness, item.error);
      }
    }
    if (!sameModelLabels(this.#modelLabels, nextModelLabels)) {
      this.#modelLabels = nextModelLabels;
      this.#modelLabelsRevision += 1;
    }
    if (!sameSubagentEdges(this.#subagentEdges, nextSubagentEdges)) {
      this.#subagentEdges = nextSubagentEdges;
      this.#subagentEdgesRevision += 1;
    }
    for (const { harness, capability, ids } of listed) {
      // First discovery of an empty reader cannot change the data. Existing readers still need
      // the deletion pass when their last source disappears.
      if (!ids.length && !this.#caches.has(harness)) continue;
      const cache = this.#cache(harness);
      await verifyPersistedHarnessCache(this.#file(harness), cache);
      if (signal.aborted) return;
      const present = new Set(ids.map(({ id }) => id));
      let failed: string | null = null;
      const pending = ids.filter(
        ({ id, fingerprint }) => cache.fingerprints.get(id) !== fingerprint,
      );
      this.#progress.read += ids.length - pending.length;
      let checkpointFromMs =
        Math.max(cache.persistedAtMs, cache.persistAttemptedAtMs) || this.#now();
      let yieldedAtMs = performance.now();
      try {
        for await (const result of readUsageStatisticsSources(capability, pending, signal)) {
          const { id, fingerprint } = result.source;
          if ("entries" in result) {
            stageHarnessSource(cache, id, fingerprint, result.entries);
          } else if ("error" in result) failed ??= message(result.error);
          else present.delete(id);
          this.#progress.read += 1;
          if (cache.dirty && this.#now() - checkpointFromMs >= PERSIST_INTERVAL_MS) {
            await this.#persist(harness, cache);
            checkpointFromMs =
              Math.max(cache.persistedAtMs, cache.persistAttemptedAtMs) || this.#now();
            yieldedAtMs = performance.now();
          } else if (performance.now() - yieldedAtMs >= 12) {
            // Large histories are parsed in pieces; other Host requests run in between.
            await yieldToEventLoop();
            yieldedAtMs = performance.now();
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      for (const id of new Set([...cache.fingerprints.keys(), ...cache.sourceOrds.keys()])) {
        if (!present.has(id)) {
          removeHarnessSource(cache, id);
        }
      }
      if (pending.length > 0 && capability.readSubagentEdges) {
        try {
          const refreshedEdges = await capability.readSubagentEdges(signal);
          if (signal.aborted) return;
          const updatedEdges = new Map(this.#subagentEdges);
          if (refreshedEdges.length > 0) updatedEdges.set(harness, refreshedEdges);
          else updatedEdges.delete(harness);
          if (!sameSubagentEdges(this.#subagentEdges, updatedEdges)) {
            this.#subagentEdges = updatedEdges;
            this.#subagentEdgesRevision += 1;
          }
        } catch {
          // Optional post-read subagent edges must never block usage refresh.
        }
      }
      if (failed) this.#failures.set(harness, failed);
      const hasStagedChanges = cache.stagedUpserts.size > 0 || cache.stagedDeletes.size > 0;
      const flushWithoutBackoff =
        !cache.lastPersistFailed && (!cache.persistedOnDisk || hasStagedChanges);
      if (
        flushWithoutBackoff ||
        this.#now() - Math.max(cache.persistedAtMs, cache.persistAttemptedAtMs) >=
          PERSIST_INTERVAL_MS
      ) {
        await this.#persist(harness, cache);
      }
    }
    if (this.#invalidationEpoch === epochAtStart) {
      this.#refreshedAtMs = this.#now();
    }
  }

  #cache(harness: string): HarnessUsageCache {
    let cache = this.#caches.get(harness);
    if (!cache) {
      cache = createHarnessUsageCache();
      this.#caches.set(harness, cache);
    }
    return cache;
  }

  #file(harness: string): string {
    return usageCacheFilePath(this.#directory, harness);
  }

  #load(): Promise<void> {
    this.#loaded ??= this.#readCaches().catch(() => undefined);
    return this.#loaded;
  }

  async #readCaches(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".sqlite")) continue;
      let harness: string;
      try {
        harness = decodeURIComponent(name.slice(0, -".sqlite".length));
      } catch {
        continue;
      }
      const loaded = readPersistedHarnessCache(path.join(this.#directory, name), this.#now());
      if (loaded) {
        this.#caches.set(harness, loaded);
      }
      await yieldToEventLoop();
    }
    await this.#removeOutdatedCaches();
  }

  /**
   * Remove caches of all versions older than `USAGE_CACHE_VERSION` once the current cache
   * version directory is ready; newer format directories are left untouched.
   */
  async #removeOutdatedCaches(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.#options.directory);
    } catch {
      return;
    }
    for (const name of names) {
      const version = /^v(\d+)$/.exec(name)?.[1];
      if (version === undefined || Number(version) >= USAGE_CACHE_VERSION) continue;
      await rm(path.join(this.#options.directory, name), { recursive: true, force: true }).catch(
        (error: unknown) =>
          this.#options.diagnose?.(`Usage statistics old cache ${name}: ${message(error)}`),
      );
    }
  }

  async #persist(harness: string, cache: HarnessUsageCache): Promise<void> {
    if (!cache.dirty) return;
    try {
      await persistHarnessCache(this.#file(harness), cache, this.#now());
      await this.#removeOutdatedCaches();
    } catch (error) {
      cache.dirty = true;
      cache.lastPersistFailed = true;
      cache.persistAttemptedAtMs = this.#now();
      this.#options.diagnose?.(`Usage statistics cache for ${harness}: ${message(error)}`);
    }
  }

  #resolveAggregation(
    params: UsageStatisticsParams,
    now: number,
    lookup: ModelPriceLookup,
    subagentEdges?: readonly SubagentRelationEdge[],
    hostEdgesCacheKey = "",
  ): Promise<CachedAggregation> {
    const { range } = params;
    const includeSubagents = params.includeSubagents === true;
    const days = RANGE_DAYS[range];
    const calendar = this.#calendar(params.timeZone);
    const to = calendar.at(now).date;
    const from = days !== null ? shiftUsageDate(to, -days + 1) : null;
    const day =
      params.date !== undefined && (from === null || params.date >= from) && params.date <= to
        ? params.date
        : null;
    const harnessFilter = params.harness ?? null;
    const modelFilter = params.model;
    const projectFilter = params.project;
    const dataStateKey = this.#dataStateKey();
    const optionsKey = (start: string | null) =>
      JSON.stringify([dataStateKey, start, to, calendar.timeZone]);
    const rangeOptionsKey = optionsKey(from);
    const resultKey = (span: UsageStatisticsRange, options: string, date: string | null) =>
      JSON.stringify([
        options,
        lookup.revision,
        span,
        harnessFilter,
        filterKey(modelFilter),
        filterKey(projectFilter),
        date,
        includeSubagents,
        hostEdgesCacheKey,
      ]);
    const resultCacheKey = resultKey(range, rangeOptionsKey, day);

    const cached = lruGet(this.#resultCache, resultCacheKey);
    if (cached) return Promise.resolve(cached);

    const existingInFlight = this.#inFlightAggregations.get(resultCacheKey);
    if (existingInFlight) return existingInFlight;

    const promise = Promise.resolve().then(() => {
      const hitAfterMicrotask = lruGet(this.#resultCache, resultCacheKey);
      if (hitAfterMicrotask) return hitAfterMicrotask;
      // Selecting a day keeps the full trend and filter choices. Only that day's detail changes.
      const whole = day
        ? lruGet(this.#resultCache, resultKey(range, rangeOptionsKey, null))
        : undefined;
      const today =
        whole && day === to
          ? lruGet(this.#resultCache, resultKey("today", optionsKey(to), null))
          : undefined;
      if (whole && today) {
        const selected = {
          unlistedModel: whole.unlistedModel,
          result: {
            ...today.result,
            range,
            from,
            filters: { ...whole.result.filters, date: day },
            daily: whole.result.daily,
            options: whole.result.options,
            modelLabels: whole.result.modelLabels,
          },
        };
        lruSet(this.#resultCache, resultCacheKey, selected, MAX_RESULT_CACHE);
        return selected;
      }
      const aggregated = this.#aggregate({
        range,
        calendar,
        from,
        to,
        day,
        harnessFilter,
        modelFilter,
        projectFilter,
        includeSubagents,
        subagentEdges: subagentEdges ?? [],
        lookup,
        rangeOptionsKey,
        whole,
      });
      if (!aggregated.incomplete) {
        lruSet(this.#resultCache, resultCacheKey, aggregated, MAX_RESULT_CACHE);
      }
      return aggregated;
    });
    this.#inFlightAggregations.set(resultCacheKey, promise);
    const cleanup = (): void => {
      if (this.#inFlightAggregations.get(resultCacheKey) === promise) {
        this.#inFlightAggregations.delete(resultCacheKey);
      }
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  #aggregate(context: {
    range: UsageStatisticsRange;
    calendar: UsageStatisticsCalendar;
    from: string | null;
    to: string;
    day: string | null;
    harnessFilter: string | null;
    modelFilter: string | null | undefined;
    projectFilter: string | null | undefined;
    includeSubagents: boolean;
    subagentEdges: readonly SubagentRelationEdge[];
    lookup: ModelPriceLookup;
    rangeOptionsKey: string;
    whole: CachedAggregation | undefined;
  }): CachedAggregation {
    const {
      range,
      calendar,
      from,
      to,
      day,
      harnessFilter,
      modelFilter,
      projectFilter,
      includeSubagents,
      subagentEdges,
      lookup,
      rangeOptionsKey,
      whole,
    } = context;

    const cachedOptions = whole?.result ?? lruGet(this.#optionsCache, rangeOptionsKey);
    const pruneToSingleHarness = harnessFilter !== null && cachedOptions !== undefined;

    const resolvedPrices = new Map<
      string,
      { userPrice: ModelPrice | null; listPrice: ModelPrice | null; listLookedUp: boolean }
    >();
    let unlistedModel = whole?.unlistedModel ?? false;
    const priceInfoOf = (model: string) => {
      let info = resolvedPrices.get(model);
      if (info === undefined) {
        info = { userPrice: lookup.userPrice(model), listPrice: null, listLookedUp: false };
        resolvedPrices.set(model, info);
      }
      return info;
    };

    const harnesses = cachedOptions ? null : new Set<string>();
    const models = cachedOptions ? null : new Set<string | null>();
    const modelLabelsByHarness = cachedOptions
      ? null
      : new Map<string, Map<string, { harness: string; model: string; label: string }>>();
    let modelLabelCount = 0;
    const projects = cachedOptions ? null : new Set<string | null>();

    const totals = emptyTotals();
    let trend = whole?.result.daily;
    const dailyByHarness = new Map<string, Map<string, UsageStatisticsTotals>>();
    const hourlySlots: Array<UsageStatisticsTotals | undefined> = new Array(168);
    const byHarness = new Map<string, UsageStatisticsTotals>();
    const byModel = new Map<string | null, UsageStatisticsTotals>();
    const creditsByHarness = new Map<
      string,
      Map<string | null, NonNullable<UsageStatisticsResult["credits"]>[number]>
    >();
    const harnessPriced = new Map<string | null, number>();
    const byProject = new Map<string | null, UsageStatisticsTotals>();
    type SessionGroup = {
      harness: string;
      sessionId: string;
      project: string | null;
      title?: string;
      titleAtMs?: number;
      models: Map<string, number>;
      firstAtMs: number;
      lastAtMs: number;
      totals: UsageStatisticsTotals;
    };
    const sessionsByHarness = new Map<string, Map<string, SessionGroup>>();
    const utcBounds =
      whole && day
        ? computeUtcRangeBounds(day, day, calendar.timeZone)
        : computeUtcRangeBounds(from, to, calendar.timeZone);
    let cacheCorruptedDuringRead = false;
    let scanIncomplete = false;

    const scanTargets: Iterable<[string, HarnessUsageCache]> = pruneToSingleHarness
      ? (() => {
          const targetCache = this.#caches.get(harnessFilter);
          return targetCache ? [[harnessFilter, targetCache]] : [];
        })()
      : this.#caches;

    for (const [harness, cache] of scanTargets) {
      const matchesHarness = harnessFilter === null || harness === harnessFilter;
      const rawLabels = this.#modelLabels.get(harness);
      let harnessLabels: Map<string, { harness: string; model: string; label: string }> | null =
        null;
      let harnessDaily: Map<string, UsageStatisticsTotals> | null = null;
      let harnessCredits: Map<
        string | null,
        NonNullable<UsageStatisticsResult["credits"]>[number]
      > | null = null;
      let harnessSessions: Map<string, SessionGroup> | null = null;
      let harnessTotals: UsageStatisticsTotals | null = null;
      let lastDate = "";
      let lastDailyBucket: UsageStatisticsTotals | null = null;
      let lastSessionId: string | undefined;
      let lastSession: SessionGroup | null = null;
      let harnessSeenInRange = false;

      const scanStatus = forEachDeduplicatedHarnessEntry(
        this.#file(harness),
        cache,
        utcBounds,
        (entry) => {
          const { date, weekday, hour } = calendar.at(entry.occurredAtMs);
          if ((from !== null && date < from) || date > to) return;
          if (whole && date !== day) return;
          const model = entry.model ?? null;
          const project = entry.cwd ?? null;
          if (!cachedOptions) {
            if (!harnessSeenInRange) {
              harnesses!.add(harness);
              harnessSeenInRange = true;
            }
            models!.add(model);
            if (model !== null && modelLabelCount < 4096) {
              if (harnessLabels === null) {
                harnessLabels = new Map();
                modelLabelsByHarness!.set(harness, harnessLabels);
              }
              if (!harnessLabels.has(model)) {
                const label =
                  rawLabels && Object.hasOwn(rawLabels, model) ? rawLabels[model] : undefined;
                harnessLabels.set(model, { harness, model, label: label ?? model });
                modelLabelCount += 1;
              }
            }
            projects!.add(project);
          }
          if (!matchesHarness) return;
          if (modelFilter !== undefined && model !== modelFilter) return;
          if (projectFilter !== undefined && project !== projectFilter) return;

          let userPrice: ModelPrice | null = null;
          let cost: number | null;
          const entryModel = entry.model;
          if (entry.tokensUnknown) {
            if (entry.costUsd !== undefined && entryModel !== undefined) {
              userPrice = priceInfoOf(entryModel).userPrice;
            }
            cost = null;
          } else {
            const info = entryModel !== undefined ? priceInfoOf(entryModel) : null;
            userPrice = info ? info.userPrice : null;
            if (userPrice !== null) {
              cost = usageEntryCostUsd(userPrice, entry);
            } else if (entry.costUsd !== undefined) {
              cost = entry.costUsd;
            } else if (info !== null) {
              if (!info.listLookedUp) {
                info.listPrice = lookup.find(entryModel!);
                info.listLookedUp = true;
              }
              if (info.listPrice === null) unlistedModel = true;
              cost = usageEntryCostUsd(info.listPrice, entry);
            } else {
              cost = null;
            }
          }

          if (!trend && date === lastDate && lastDailyBucket !== null) {
            addEntry(lastDailyBucket, entry, cost);
          } else if (!trend) {
            if (harnessDaily === null) {
              harnessDaily = new Map();
              dailyByHarness.set(harness, harnessDaily);
            }
            lastDate = date;
            lastDailyBucket = bucket(harnessDaily, date);
            addEntry(lastDailyBucket, entry, cost);
          }

          if (day !== null && date !== day) return;
          addEntry(totals, entry, cost);

          if (harnessCredits === null) {
            harnessCredits = new Map();
            creditsByHarness.set(harness, harnessCredits);
          }
          let creditGroup = harnessCredits.get(model);
          if (!creditGroup) {
            creditGroup = { harness, model, credits: 0, reportedRequests: 0, requests: 0 };
            harnessCredits.set(model, creditGroup);
          }
          creditGroup.requests += 1;
          if (entry.credits !== undefined) {
            creditGroup.credits += entry.credits;
            creditGroup.reportedRequests += 1;
          }

          const hourSlot = weekday * 24 + hour;
          let hourTotals = hourlySlots[hourSlot];
          if (hourTotals === undefined) {
            hourTotals = emptyTotals();
            hourlySlots[hourSlot] = hourTotals;
          }
          addEntry(hourTotals, entry, cost);

          if (harnessTotals === null) {
            harnessTotals = emptyTotals();
            byHarness.set(harness, harnessTotals);
          }
          addEntry(harnessTotals, entry, cost);

          addEntry(bucket(byModel, model), entry, cost);
          if (entry.costUsd !== undefined && userPrice === null) {
            harnessPriced.set(model, (harnessPriced.get(model) ?? 0) + 1);
          }
          addEntry(bucket(byProject, project), entry, cost);

          const sessionId = entry.sessionId;
          if (sessionId !== undefined) {
            let session: SessionGroup | undefined;
            if (sessionId === lastSessionId && lastSession !== null) {
              session = lastSession;
            } else {
              if (harnessSessions === null) {
                harnessSessions = new Map();
                sessionsByHarness.set(harness, harnessSessions);
              }
              session = harnessSessions.get(sessionId);
              if (!session) {
                session = {
                  harness,
                  sessionId,
                  project,
                  models: new Map(),
                  firstAtMs: entry.occurredAtMs,
                  lastAtMs: entry.occurredAtMs,
                  totals: emptyTotals(),
                };
                harnessSessions.set(sessionId, session);
              }
              lastSessionId = sessionId;
              lastSession = session;
            }
            session.project ??= project;
            if (
              entry.sessionTitle &&
              (session.titleAtMs === undefined || entry.occurredAtMs >= session.titleAtMs)
            ) {
              session.title = entry.sessionTitle;
              session.titleAtMs = entry.occurredAtMs;
            }
            if (model !== null) session.models.set(model, (session.models.get(model) ?? 0) + 1);
            if (entry.occurredAtMs < session.firstAtMs) session.firstAtMs = entry.occurredAtMs;
            if (entry.occurredAtMs > session.lastAtMs) session.lastAtMs = entry.occurredAtMs;
            addEntry(session.totals, entry, cost);
          }
        },
        cachedOptions ? { model: modelFilter, project: projectFilter } : undefined,
      );
      if (scanStatus !== "complete") {
        if (scanStatus === "corrupt") cacheCorruptedDuringRead = true;
        scanIncomplete = true;
        trend = trend?.filter((row) => row.harness !== harness);
      }
    }

    // The top sessions by cost and by tokens without cache: a cheap model's long session and an
    // expensive model's short one both make the list. Latest sessions are a second list, newest
    // last activity first, as magpie's Usage → Sessions page does.
    const allSessions: SessionGroup[] = [];
    for (const harnessSessions of sessionsByHarness.values()) {
      for (const session of harnessSessions.values()) allSessions.push(session);
    }
    const toSession = (session: SessionGroup): UsageStatisticsSession => ({
      harness: session.harness,
      sessionId: session.sessionId,
      project: session.project,
      ...(session.title ? { title: session.title } : {}),
      models: [...session.models]
        .sort((left, right) => right[1] - left[1])
        .slice(0, MODELS_PER_SESSION)
        .map(([name]) => name),
      firstAtMs: session.firstAtMs,
      lastAtMs: session.lastAtMs,
      ...session.totals,
    });
    let rankedSessions: UsageStatisticsSession[];
    if (includeSubagents && subagentEdges.length > 0) {
      const knownSessionKeys = new Set<string>();
      let knownSessionKeysComplete = true;
      for (const [harness, cache] of this.#caches) {
        if (harnessFilter !== null && harness !== harnessFilter) continue;
        const listedSessions = listCachedSessionIds(this.#file(harness), cache);
        if (!listedSessions.complete) {
          knownSessionKeysComplete = false;
          scanIncomplete = true;
          break;
        }
        for (const id of listedSessions.sessionIds) {
          knownSessionKeys.add(sessionCompositeKey(harness, id));
        }
      }
      rankedSessions = rollupUsageStatisticsSessions({
        sessions: allSessions,
        edges: subagentEdges,
        harnessFilter,
        ...(knownSessionKeysComplete ? { knownSessionKeys } : {}),
        rangeUtcBounds: utcBounds,
        isTimestampInRange: (timestampMs) => {
          const { date } = calendar.at(timestampMs);
          if (day !== null) return date === day;
          if (from !== null && date < from) return false;
          return date <= to;
        },
        hasNarrowingFilter:
          day !== null ||
          modelFilter !== undefined ||
          projectFilter !== undefined ||
          range !== "all",
      });
    } else {
      rankedSessions = allSessions.map(toSession);
    }
    const top = new Set([
      ...[...rankedSessions]
        .sort((left, right) => right.costUsd - left.costUsd)
        .slice(0, SESSIONS_PER_MEASURE),
      ...[...rankedSessions]
        .sort((left, right) => tokensWithoutCache(right) - tokensWithoutCache(left))
        .slice(0, SESSIONS_PER_MEASURE),
    ]);
    const sessionList: UsageStatisticsSession[] = [...top].sort(
      (left, right) =>
        right.costUsd - left.costUsd || tokensWithoutCache(right) - tokensWithoutCache(left),
    );
    const recentSessions: UsageStatisticsSession[] = [...rankedSessions]
      .sort(
        (left, right) =>
          right.lastAtMs - left.lastAtMs ||
          right.firstAtMs - left.firstAtMs ||
          TEXT_COLLATOR.compare(left.sessionId, right.sessionId),
      )
      .slice(0, SESSIONS_PER_MEASURE);

    if (cacheCorruptedDuringRead) {
      this.#invalidateCacheEpoch();
      if (!this.#refreshing) this.#startRefresh();
    }

    const byName = (left: string | null, right: string | null): number =>
      left === right
        ? 0
        : left === null
          ? 1
          : right === null
            ? -1
            : TEXT_COLLATOR.compare(left, right);

    let optionsSnapshot: RangeOptionsSnapshot;
    if (cachedOptions) {
      optionsSnapshot = cachedOptions;
    } else {
      const modelLabels: Array<{ harness: string; model: string; label: string }> = [];
      for (const harnessLabels of modelLabelsByHarness!.values()) {
        for (const item of harnessLabels.values()) modelLabels.push(item);
      }
      optionsSnapshot = {
        options: {
          harnesses: [...harnesses!].sort(),
          models: [...models!].sort(byName).slice(0, 4096),
          projects: [...projects!].sort(byName).slice(0, 4096),
        },
        modelLabels,
      };
      if (!scanIncomplete) {
        lruSet(this.#optionsCache, rangeOptionsKey, optionsSnapshot, MAX_OPTIONS_CACHE);
      }
    }

    const creditRows: NonNullable<UsageStatisticsResult["credits"]> = [];
    for (const harnessCredits of creditsByHarness.values()) {
      for (const row of harnessCredits.values()) {
        if (row.reportedRequests > 0) creditRows.push(row);
      }
    }
    const dailyRows: UsageStatisticsResult["daily"] = [];
    for (const [harness, harnessDaily] of dailyByHarness) {
      for (const [date, value] of harnessDaily) dailyRows.push({ date, harness, ...value });
    }
    const hourlyRows: UsageStatisticsResult["hourly"] = [];
    for (let slot = 0; slot < 168; slot += 1) {
      const value = hourlySlots[slot];
      if (value !== undefined) {
        hourlyRows.push({ weekday: Math.floor(slot / 24), hour: slot % 24, ...value });
      }
    }

    return {
      incomplete: scanIncomplete,
      unlistedModel,
      result: {
        range,
        from,
        to,
        filters: {
          harness: harnessFilter,
          model: modelFilter ?? null,
          unknownModel: modelFilter === null,
          project: projectFilter ?? null,
          unknownProject: projectFilter === null,
          date: day,
          ...(includeSubagents ? { includeSubagents: true } : {}),
        },
        options: optionsSnapshot.options,
        modelLabels: optionsSnapshot.modelLabels,
        credits: creditRows
          .sort(
            (left, right) =>
              TEXT_COLLATOR.compare(left.harness, right.harness) || byName(left.model, right.model),
          )
          .slice(0, 4096),
        totals,
        daily:
          trend ??
          dailyRows.sort(
            (left, right) =>
              (left.date < right.date ? -1 : left.date > right.date ? 1 : 0) ||
              TEXT_COLLATOR.compare(left.harness, right.harness),
          ),
        hourly: hourlyRows,
        byHarness: grouped(byHarness, (name) => ({ harness: name })),
        byModel: grouped(byModel, (name) => ({ model: name }))
          .slice(0, 4096)
          .map((row) => ({ ...row, harnessPricedRequests: harnessPriced.get(row.model) ?? 0 })),
        byProject: grouped(byProject, (name) => ({ project: name })).slice(0, 4096),
        sessions: sessionList,
        recentSessions,
      },
    };
  }
}
