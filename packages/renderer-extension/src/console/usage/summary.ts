import { h } from "../dom.js";
import type { ConsoleMessages } from "../messages.js";
import {
  allUnpriced,
  cacheHitRate,
  cost,
  count as formatCount,
  fill,
  inputWithoutCache,
  money,
  tokensWithCache,
  unmetered,
  type Totals,
} from "./format.js";

export interface SummaryTilesOptions {
  /** Number of calendar days covered by the view (for daily average when >= 2). */
  dayCount?: number;
}

const exactIntegerFormats = new Map<string, Intl.NumberFormat>();

function exactInteger(value: number, locale: string): string {
  let formatter = exactIntegerFormats.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    exactIntegerFormats.set(locale, formatter);
  }
  return formatter.format(value);
}

/** Crisp compact count for single-line KPI tiles without noisy trailing decimals. */
function compactMetric(value: number, locale: string): string {
  if (!/^zh(?:-|$)/iu.test(locale)) return formatCount(value, locale);
  const abs = Math.abs(value);
  if (abs < 10_000) return exactInteger(value, locale);
  const hundredMillions = abs >= 100_000_000 || Math.round(abs / 10_000) >= 10_000;
  const scaled = value / (hundredMillions ? 100_000_000 : 10_000);
  const absScaled = Math.abs(scaled);
  const decimals = absScaled >= 100 ? 0 : absScaled >= 10 ? 1 : 2;
  return `${Number(scaled.toFixed(decimals))} ${hundredMillions ? "亿" : "万"}`;
}

function compactTokenMetric(totals: Totals, value: number, locale: string): string {
  return unmetered(totals) ? "—" : compactMetric(value, locale);
}

/**
 * AffectUI Clean 3-column hairline KPI strip embedded in the top half of the Hero Card:
 * 1. Cost — clean bold figure + requests & daily average on one quiet line
 * 2. Total Tokens — compact readable figure (exact count in hover title) + input/output/cache inline meta
 * 3. Cache Hit Rate — clean bold percentage + cache read & write inline meta
 */
export function summaryTiles(
  document: Document,
  totals: Totals,
  messages: ConsoleMessages["usageStatistics"],
  locale: string,
  options: SummaryTilesOptions = {},
): HTMLElement {
  const costText = cost(totals);
  const costMetaParts: Array<Node | string> = [
    h(
      document,
      "span",
      { className: "console-usage-tile__meta-item" },
      fill(messages.requestsCount, { count: formatCount(totals.requests, locale) }),
    ),
  ];
  if (options.dayCount && options.dayCount >= 2 && costText !== "—") {
    costMetaParts.push(
      h(document, "span", { className: "console-usage-tile__sep", "aria-hidden": "true" }, "·"),
      h(
        document,
        "span",
        { className: "console-usage-tile__meta-item" },
        fill(messages.dailyAvg, { value: money(totals.costUsd / options.dayCount) }),
      ),
    );
  } else if (allUnpriced(totals)) {
    costMetaParts.push(
      h(document, "span", { className: "console-usage-tile__sep", "aria-hidden": "true" }, "·"),
      h(document, "span", { className: "console-badge is-warn" }, messages.unpricedBadge),
    );
  } else if (totals.unpricedRequests > 0) {
    costMetaParts.push(
      h(document, "span", { className: "console-usage-tile__sep", "aria-hidden": "true" }, "·"),
      h(
        document,
        "span",
        { className: "console-usage-tile__meta-item console-usage-tile__warn" },
        fill(messages.unpriced, { count: formatCount(totals.unpricedRequests, locale) }),
      ),
    );
  }

  const costTile = h(
    document,
    "div",
    { className: "console-usage-tile", "data-tile": "cost" },
    h(document, "span", { className: "console-usage-tile__label" }, messages.cost),
    h(document, "strong", {}, costText),
    h(document, "div", { className: "console-usage-tile__meta" }, ...costMetaParts),
  );

  // Total Tokens: compact primary display so 10B+ counts never overflow; exact integer on hover.
  const total = tokensWithCache(totals);
  const isUnmetered = unmetered(totals);
  const compactTotal = isUnmetered ? "—" : compactMetric(total, locale);
  const exactTotalTitle = isUnmetered ? undefined : exactInteger(total, locale);

  const unknownInput = totals.inputTokens - totals.cacheKnownInputTokens;
  const cacheUnknown = totals.cacheKnownInputTokens === 0 && unknownInput > 0;
  const uncachedInput = inputWithoutCache(totals);
  const cacheTotal = totals.cachedInputTokens + totals.cacheWriteInputTokens;

  const tokenParts = [
    {
      key: "input",
      label: messages.input,
      value: compactTokenMetric(totals, uncachedInput, locale),
    },
    {
      key: "output",
      label: messages.output,
      value: compactTokenMetric(totals, totals.outputTokens, locale),
    },
    {
      key: "cache",
      label: messages.cache,
      value: cacheUnknown ? "—" : compactTokenMetric(totals, cacheTotal, locale),
    },
  ];
  const tokenMetaNodes: Node[] = [];
  tokenParts.forEach((part, index) => {
    if (index > 0) {
      tokenMetaNodes.push(
        h(document, "span", { className: "console-usage-tile__sep", "aria-hidden": "true" }, "·"),
      );
    }
    tokenMetaNodes.push(
      h(
        document,
        "span",
        {
          className: "console-usage-tile__part",
          "data-token-part": part.key,
        },
        `${part.label} ${part.value}`,
      ),
    );
  });

  const tokenTile = h(
    document,
    "div",
    { className: "console-usage-tile", "data-tile": "tokens" },
    h(document, "span", { className: "console-usage-tile__label" }, messages.tokenUsage),
    h(document, "strong", { title: exactTotalTitle }, compactTotal),
    h(document, "div", { className: "console-usage-tile__meta" }, ...tokenMetaNodes),
  );

  // Cache Hit Rate: restrained typography matching the other two columns.
  const hitRateText = cacheHitRate(totals);
  const cacheReadValue =
    isUnmetered || cacheUnknown
      ? "—"
      : compactTokenMetric(totals, totals.cachedInputTokens, locale);
  const cacheMetaNodes: Node[] = [
    h(
      document,
      "span",
      { className: "console-usage-tile__meta-item" },
      `${messages.cacheRead} ${cacheReadValue}`,
    ),
  ];
  if (!isUnmetered && totals.cacheWriteInputTokens > 0) {
    cacheMetaNodes.push(
      h(document, "span", { className: "console-usage-tile__sep", "aria-hidden": "true" }, "·"),
      h(
        document,
        "span",
        { className: "console-usage-tile__meta-item" },
        `${messages.writeShort} ${compactTokenMetric(totals, totals.cacheWriteInputTokens, locale)}`,
      ),
    );
  } else if (!isUnmetered && totals.cacheHitInputTokens > 0) {
    const missed = Math.max(0, totals.cacheHitInputTokens - totals.cacheHitCachedInputTokens);
    cacheMetaNodes.push(
      h(document, "span", { className: "console-usage-tile__sep", "aria-hidden": "true" }, "·"),
      h(
        document,
        "span",
        { className: "console-usage-tile__meta-item" },
        `${messages.input} ${compactTokenMetric(totals, missed, locale)}`,
      ),
    );
  }

  const cacheTile = h(
    document,
    "div",
    { className: "console-usage-tile", "data-tile": "cache" },
    h(document, "span", { className: "console-usage-tile__label" }, messages.cacheHitRate),
    h(document, "strong", {}, hitRateText),
    h(document, "div", { className: "console-usage-tile__meta" }, ...cacheMetaNodes),
  );

  return h(document, "div", { className: "console-usage-tiles" }, costTile, tokenTile, cacheTile);
}
