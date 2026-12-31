import type { HarnessUsageEntry, HarnessUsageSubagentEdge } from "@codexhost/harness-adapter";
import type { UsageStatisticsRange, UsageStatisticsTotals } from "@codexhost/shared-contracts";

import { cacheWrite1hPrice, type ModelPrice } from "./model-prices.js";
import type { UsageEntryView, UtcRangeBounds } from "./usage-statistics-store.js";

const TOKENS_PER_PRICE_UNIT = 1_000_000;
const HOUR_MS = 3_600_000;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseIsoDateUtcMs(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1);
}

export function computeUtcRangeBounds(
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

export function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

export function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export function filterKey(value: string | null | undefined): string {
  if (value === undefined) return "u";
  if (value === null) return "n";
  return `v:${value}`;
}

export function sameModelLabels(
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

export function sameSubagentEdges(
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

export function emptyTotals(): UsageStatisticsTotals {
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

export function addEntry(
  totals: UsageStatisticsTotals,
  entry: UsageEntryView,
  cost: number | null,
): void {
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
export function tokensWithoutCache(totals: UsageStatisticsTotals): number {
  return (
    totals.inputTokens -
    totals.cachedInputTokens -
    totals.cacheWriteInputTokens +
    totals.outputTokens
  );
}

export function grouped<K, T extends object>(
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

export function bucket<K>(map: Map<K, UsageStatisticsTotals>, key: K): UsageStatisticsTotals {
  let totals = map.get(key);
  if (!totals) {
    totals = emptyTotals();
    map.set(key, totals);
  }
  return totals;
}

export const RANGE_DAYS: Record<UsageStatisticsRange, number | null> = {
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
