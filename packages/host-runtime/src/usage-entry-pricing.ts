import type { HarnessUsageEntry } from "@codexhost/harness-adapter";

import { cacheWrite1hPrice, type ModelPrice } from "./model-prices.js";
import type { UsageEntryView } from "./usage-statistics-store.js";

const TOKENS_PER_PRICE_UNIT = 1_000_000;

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
 * Estimated USD saved by prompt cache reads relative to full uncached input pricing.
 * Returns null when the model price, cache read price, or cached token count is unavailable.
 */
export function usageEntryCacheSavingsUsd(
  price: ModelPrice | null,
  entry: HarnessUsageEntry | UsageEntryView,
): number | null {
  if (!price || entry.tokensUnknown || entry.cachedInputTokens === undefined) return null;
  if (price.cacheRead === undefined) return null;
  const savedPerMillion = Math.max(0, price.input - price.cacheRead);
  return (entry.cachedInputTokens * savedPerMillion) / TOKENS_PER_PRICE_UNIT;
}
