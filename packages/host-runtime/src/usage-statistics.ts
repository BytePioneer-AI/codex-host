import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import type {
  HarnessUsageEntry,
  HarnessUsageStatisticsCapability,
} from "@codexhost/harness-adapter";
import type {
  UsageStatisticsParams,
  UsageStatisticsRange,
  UsageStatisticsResult,
  UsageStatisticsSession,
  UsageStatisticsTotals,
} from "@codexhost/shared-contracts";

import { withHostSessionTitles, type UsageSessionTitleRecord } from "./usage-session-titles.js";
import { readUsageStatisticsSources } from "./usage-statistics-sources.js";
import { createUsageStatisticsCalendar, shiftUsageDate } from "./usage-statistics-calendar.js";
import {
  USAGE_CACHE_VERSION,
  createHarnessUsageCache,
  iterateDeduplicatedHarnessEntries,
  persistHarnessCache,
  readPersistedHarnessCache,
  removeHarnessSource,
  stageHarnessSource,
  usageCacheFilePath,
  verifyPersistedHarnessCache,
  type HarnessUsageCache,
  type UtcRangeBounds,
} from "./usage-statistics-store.js";

import {
  cacheWrite1hPrice,
  type ModelPrice,
  type ModelPriceCatalog,
  type ModelPriceLookup,
} from "./model-prices.js";

const STALE_AFTER_MS = 10_000;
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
  now?: () => number;
  diagnose?: (message: string) => void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseIsoDateUtcMs(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
}

function computeUtcRangeBounds(from: string | null, to: string): UtcRangeBounds | null {
  if (from === null) return null;
  // Pad generously around UTC midnights to cover all IANA offsets (UTC-12..UTC+14) and DST shifts.
  return {
    minMs: parseIsoDateUtcMs(from) - 36 * HOUR_MS,
    maxMs: parseIsoDateUtcMs(to) + 60 * HOUR_MS,
  };
}

const SESSIONS_PER_MEASURE = 50;
const MODELS_PER_SESSION = 16;
const TEXT_COLLATOR = new Intl.Collator();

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

function addEntry(totals: UsageStatisticsTotals, entry: HarnessUsageEntry, cost: number | null) {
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
  }
  if (entry.cachedInputTokens !== undefined && entry.cacheWriteInputTokens !== undefined) {
    totals.cachedInputTokens += entry.cachedInputTokens;
    totals.cacheWriteInputTokens += entry.cacheWriteInputTokens;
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
 * One request's API-equivalent cost at `price`, with the same formula and the same "unknown is
 * not zero" rule as the per-Thread meter; null when it cannot be priced.
 */
export function usageEntryCostUsd(
  price: ModelPrice | null,
  entry: HarnessUsageEntry,
): number | null {
  const cacheRead = entry.cachedInputTokens;
  const cacheWrite = entry.cacheWriteInputTokens;
  if (!price || cacheRead === undefined || cacheWrite === undefined) return null;
  const cacheWrite1h = entry.cacheWrite1hInputTokens ?? 0;
  const cacheWrite5m = cacheWrite - cacheWrite1h;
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
  readonly #abort = new AbortController();
  readonly #caches = new Map<string, HarnessUsageCache>();
  readonly #failures = new Map<string, string>();
  #sources: (() => readonly UsageStatisticsSource[]) | null = null;
  #readThreadTitles: (() => Promise<readonly UsageSessionTitleRecord[]>) | undefined;
  #loaded: Promise<void> | null = null;
  #refreshing: Promise<void> | null = null;
  #refreshedAtMs = 0;
  #invalidationEpoch = 0;
  #modelLabels = new Map<string, Readonly<Record<string, string>>>();
  #progress = { sources: 0, read: 0 };
  #requestedAtMs = 0;
  #releaseTimer: NodeJS.Timeout | undefined;

  constructor(options: UsageStatisticsOptions) {
    this.#options = options;
    this.#directory = path.join(options.directory, `v${USAGE_CACHE_VERSION}`);
  }

  /** Attach native storage and, optionally, fresh persisted Desktop title metadata. */
  attach(
    sources: () => readonly UsageStatisticsSource[],
    readThreadTitles?: () => Promise<readonly UsageSessionTitleRecord[]>,
  ): void {
    this.#sources = sources;
    this.#readThreadTitles = readThreadTitles;
  }

  close(): void {
    clearTimeout(this.#releaseTimer);
    this.#abort.abort();
  }

  /**
   * What is known now; a stale result starts a background refresh for the next request. The
   * first request, and the first after an idle release, waits for the disk cache metadata.
   */
  async get(params: UsageStatisticsParams | UsageStatisticsRange): Promise<UsageStatisticsResult> {
    this.#requestedAtMs = this.#now();
    if (!this.#releaseTimer) this.#scheduleRelease(IDLE_RELEASE_MS);
    await this.#load();
    if (this.#sources) {
      const enabled = new Set(this.#sources().map(({ harness }) => harness));
      for (const harness of this.#caches.keys()) {
        if (enabled.has(harness)) continue;
        this.#caches.delete(harness);
        this.#failures.delete(harness);
        this.#modelLabels.delete(harness);
      }
    }
    let invalidated = false;
    for (const [harness, cache] of this.#caches) {
      if (!(await verifyPersistedHarnessCache(this.#file(harness), cache))) {
        invalidated = true;
      }
    }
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
    const result = this.#aggregate(
      typeof params === "string" ? { range: params } : params,
      now,
      await this.#options.prices.lookup(),
    );
    if (this.#readThreadTitles && (result.sessions.length || result.recentSessions?.length)) {
      try {
        return withHostSessionTitles(result, await this.#readThreadTitles());
      } catch (error) {
        this.#options.diagnose?.(`Usage statistics Thread titles unavailable: ${message(error)}`);
      }
    }
    return result;
  }

  /** Completes the current refresh (including any recovery pass), for tests and settled callers. */
  async settled(): Promise<void> {
    while (this.#refreshing) {
      await this.#refreshing;
    }
  }

  #invalidateCacheEpoch(): void {
    this.#invalidationEpoch += 1;
    this.#refreshedAtMs = 0;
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
        this.#progress = { sources: 0, read: 0 };
        this.#refreshedAtMs = 0;
        this.#loaded = null;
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
    this.#modelLabels.clear();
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
        try {
          const ids = [...(await capability.listSources(signal))];
          return { harness, capability, labels, ids };
        } catch (error) {
          return { harness, capability, labels, error: message(error) };
        }
      }),
    );
    if (signal.aborted) return;
    for (const item of discovered) {
      if (item.labels) this.#modelLabels.set(item.harness, item.labels);
      if ("ids" in item && item.ids) {
        listed.push({ harness: item.harness, capability: item.capability, ids: item.ids });
        this.#progress.sources += item.ids.length;
        this.#failures.delete(item.harness);
      } else if ("error" in item && item.error !== undefined) {
        this.#failures.set(item.harness, item.error);
      }
    }
    for (const { harness, capability, ids } of listed) {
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
      if (failed) this.#failures.set(harness, failed);
      const missingOnDiskWithoutBackoff =
        !cache.persistedOnDisk && cache.persistAttemptedAtMs <= cache.persistedAtMs;
      if (
        missingOnDiskWithoutBackoff ||
        this.#now() - Math.max(cache.persistedAtMs, cache.persistAttemptedAtMs) >=
          PERSIST_INTERVAL_MS
      )
        await this.#persist(harness, cache);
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
    await this.#removeOutdatedCaches();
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
  }

  /**
   * Caches of older formats are never read again. The previous format is kept so a
   * downgraded or concurrently running older Host still starts warm; newer ones are left alone.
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
      if (version === undefined || Number(version) >= USAGE_CACHE_VERSION - 1) continue;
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
    } catch (error) {
      cache.dirty = true;
      cache.persistAttemptedAtMs = this.#now();
      this.#options.diagnose?.(`Usage statistics cache for ${harness}: ${message(error)}`);
    }
  }

  #aggregate(
    params: UsageStatisticsParams,
    now: number,
    lookup: ModelPriceLookup,
  ): UsageStatisticsResult {
    const { range } = params;
    const days = RANGE_DAYS[range];
    const calendar = createUsageStatisticsCalendar(params.timeZone);
    const to = calendar.at(now).date;
    let from: string | null = null;
    if (days !== null) from = shiftUsageDate(to, -days + 1);
    const inRange = (date: string): boolean => (from === null || date >= from) && date <= to;
    const day = params.date !== undefined && inRange(params.date) ? params.date : null;
    const harnessFilter = params.harness ?? null;
    const modelFilter = params.model;
    const projectFilter = params.project;

    const prices = new Map<string, ModelPrice | null>();
    const userPrices = new Map<string, ModelPrice | null>();
    let unlistedModel = false;
    const priceOf = (model: string | undefined): ModelPrice | null => {
      if (model === undefined) return null;
      if (!prices.has(model)) prices.set(model, lookup.find(model));
      return prices.get(model) ?? null;
    };
    const userPriceOf = (model: string | undefined): ModelPrice | null => {
      if (model === undefined) return null;
      if (!userPrices.has(model)) userPrices.set(model, lookup.userPrice(model));
      return userPrices.get(model) ?? null;
    };
    // A price the user set for the model wins; then what the Harness recorded the request cost;
    // then the list price.
    const costOf = (entry: HarnessUsageEntry): number | null => {
      if (entry.tokensUnknown) return null;
      const userPrice = userPriceOf(entry.model);
      if (userPrice) return usageEntryCostUsd(userPrice, entry);
      if (entry.costUsd !== undefined) return entry.costUsd;
      const price = priceOf(entry.model);
      if (price === null && entry.model !== undefined) unlistedModel = true;
      return usageEntryCostUsd(price, entry);
    };

    const harnesses = new Set<string>();
    const models = new Set<string | null>();
    const modelLabelsByHarness = new Map<
      string,
      Map<string, { harness: string; model: string; label: string }>
    >();
    let modelLabelCount = 0;
    const projects = new Set<string | null>();
    const totals = emptyTotals();
    const dailyByHarness = new Map<string, Map<string, UsageStatisticsTotals>>();
    const hourly = new Map<number, UsageStatisticsTotals>();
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
    const utcBounds = computeUtcRangeBounds(from, to);
    let cacheCorruptedDuringRead = false;

    for (const [harness, cache] of this.#caches) {
      for (const entry of iterateDeduplicatedHarnessEntries(
        this.#file(harness),
        cache,
        utcBounds,
        () => {
          cacheCorruptedDuringRead = true;
        },
      )) {
        const { date, weekday, hour } = calendar.at(entry.occurredAtMs);
        if (!inRange(date)) continue;
        const model = entry.model ?? null;
        const project = entry.cwd ?? null;
        harnesses.add(harness);
        models.add(model);
        if (model !== null && modelLabelCount < 4096) {
          let harnessLabels = modelLabelsByHarness.get(harness);
          if (!harnessLabels) {
            harnessLabels = new Map();
            modelLabelsByHarness.set(harness, harnessLabels);
          }
          if (!harnessLabels.has(model)) {
            const labels = this.#modelLabels.get(harness);
            const label = labels && Object.hasOwn(labels, model) ? labels[model] : undefined;
            harnessLabels.set(model, { harness, model, label: label ?? model });
            modelLabelCount += 1;
          }
        }
        projects.add(project);
        if (harnessFilter !== null && harness !== harnessFilter) continue;
        if (modelFilter !== undefined && model !== modelFilter) continue;
        if (projectFilter !== undefined && project !== projectFilter) continue;
        const cost = costOf(entry);
        let harnessDaily = dailyByHarness.get(harness);
        if (!harnessDaily) {
          harnessDaily = new Map();
          dailyByHarness.set(harness, harnessDaily);
        }
        addEntry(bucket(harnessDaily, date), entry, cost);
        if (day !== null && date !== day) continue;
        addEntry(totals, entry, cost);
        let harnessCredits = creditsByHarness.get(harness);
        if (!harnessCredits) {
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
        addEntry(bucket(hourly, weekday * 24 + hour), entry, cost);
        addEntry(bucket(byHarness, harness), entry, cost);
        addEntry(bucket(byModel, model), entry, cost);
        if (entry.costUsd !== undefined && userPriceOf(entry.model) === null) {
          harnessPriced.set(model, (harnessPriced.get(model) ?? 0) + 1);
        }
        addEntry(bucket(byProject, project), entry, cost);
        if (entry.sessionId !== undefined) {
          let harnessSessions = sessionsByHarness.get(harness);
          if (!harnessSessions) {
            harnessSessions = new Map();
            sessionsByHarness.set(harness, harnessSessions);
          }
          let session = harnessSessions.get(entry.sessionId);
          if (!session) {
            session = {
              harness,
              sessionId: entry.sessionId,
              project,
              models: new Map(),
              firstAtMs: entry.occurredAtMs,
              lastAtMs: entry.occurredAtMs,
              totals: emptyTotals(),
            };
            harnessSessions.set(entry.sessionId, session);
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
          session.firstAtMs = Math.min(session.firstAtMs, entry.occurredAtMs);
          session.lastAtMs = Math.max(session.lastAtMs, entry.occurredAtMs);
          addEntry(session.totals, entry, cost);
        }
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
    const top = new Set([
      ...[...allSessions]
        .sort((left, right) => right.totals.costUsd - left.totals.costUsd)
        .slice(0, SESSIONS_PER_MEASURE),
      ...[...allSessions]
        .sort((left, right) => tokensWithoutCache(right.totals) - tokensWithoutCache(left.totals))
        .slice(0, SESSIONS_PER_MEASURE),
    ]);
    const sessionList: UsageStatisticsSession[] = [...top]
      .map(toSession)
      .sort(
        (left, right) =>
          right.costUsd - left.costUsd || tokensWithoutCache(right) - tokensWithoutCache(left),
      );
    const recentSessions: UsageStatisticsSession[] = [...allSessions]
      .sort(
        (left, right) =>
          right.lastAtMs - left.lastAtMs ||
          right.firstAtMs - left.firstAtMs ||
          TEXT_COLLATOR.compare(left.sessionId, right.sessionId),
      )
      .slice(0, SESSIONS_PER_MEASURE)
      .map(toSession);

    if (cacheCorruptedDuringRead) {
      this.#invalidateCacheEpoch();
      if (!this.#refreshing) this.#startRefresh();
    }

    // A model without a price may have been listed since the table was fetched.
    if (unlistedModel) this.#options.prices.missing();

    const byName = (left: string | null, right: string | null): number =>
      left === right
        ? 0
        : left === null
          ? 1
          : right === null
            ? -1
            : TEXT_COLLATOR.compare(left, right);
    const modelLabels: Array<{ harness: string; model: string; label: string }> = [];
    for (const harnessLabels of modelLabelsByHarness.values()) {
      for (const item of harnessLabels.values()) modelLabels.push(item);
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
    return {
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
      },
      reading: {
        // Complete once every source has been read at least once; later refreshes only add.
        complete: this.#refreshedAtMs > 0 && this.#refreshing === null,
        sources: this.#progress.sources,
        read: this.#progress.read,
      },
      failures: [...this.#failures].map(([name, text]) => ({
        harness: name,
        message: text.slice(0, 2048),
      })),
      options: {
        harnesses: [...harnesses].sort(),
        models: [...models].sort(byName).slice(0, 4096),
        projects: [...projects].sort(byName).slice(0, 4096),
      },
      modelLabels,
      credits: creditRows
        .sort(
          (left, right) =>
            TEXT_COLLATOR.compare(left.harness, right.harness) || byName(left.model, right.model),
        )
        .slice(0, 4096),
      totals,
      daily: dailyRows.sort(
        (left, right) =>
          (left.date < right.date ? -1 : left.date > right.date ? 1 : 0) ||
          TEXT_COLLATOR.compare(left.harness, right.harness),
      ),
      hourly: [...hourly]
        .map(([slot, value]) => ({ weekday: Math.floor(slot / 24), hour: slot % 24, ...value }))
        .sort((left, right) => left.weekday - right.weekday || left.hour - right.hour),
      byHarness: grouped(byHarness, (name) => ({ harness: name })),
      byModel: grouped(byModel, (name) => ({ model: name }))
        .slice(0, 4096)
        .map((row) => ({ ...row, harnessPricedRequests: harnessPriced.get(row.model) ?? 0 })),
      byProject: grouped(byProject, (name) => ({ project: name })).slice(0, 4096),
      sessions: sessionList,
      recentSessions,
    };
  }
}
