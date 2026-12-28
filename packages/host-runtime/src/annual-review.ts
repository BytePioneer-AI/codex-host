import type { HarnessUsageSubagentEdge } from "@codexhost/harness-adapter";
import type { StoredDelegationRecordV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import type { JsonRpcRequest } from "@codexhost/protocol-core";
import {
  annualReviewParamsSchema,
  annualReviewResultSchema,
  jsonValueSchema,
  type AnnualReviewArchetype,
  type AnnualReviewCollaboration,
  type AnnualReviewCoveredHarness,
  type AnnualReviewHarnessUsage,
  type AnnualReviewLongestSession,
  type AnnualReviewModelUsage,
  type AnnualReviewMonthly,
  type AnnualReviewParams,
  type AnnualReviewResult,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

import { errorMessage, rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { ModelPrice, ModelPriceLookup } from "./model-prices.js";
import { DEFAULT_ROLE_SLUGS } from "./role-store.js";
import { usageEntryCacheSavingsUsd, usageEntryCostUsd } from "./usage-entry-pricing.js";
import { shiftUsageDate } from "./usage-statistics-calendar.js";
import {
  forEachDeduplicatedHarnessEntry,
  readHarnessEntryTimeBounds,
  type HarnessUsageCache,
} from "./usage-statistics-store.js";
import type { UsageStatistics } from "./usage-statistics.js";
import { collectUnifiedSubagentEdges, sessionCompositeKey } from "./usage-subagent-rollup.js";

const DAY_MS = 86_400_000;
const PARTIAL_YEAR_GRACE_MS = 7 * DAY_MS;
const TOP_MODELS_LIMIT = 12;
const TOP_DELEGATION_PAIRS_LIMIT = 5;
const TOP_ROLES_LIMIT = 5;
const TOP_PROJECTS_LIMIT = 6;
const MAX_TITLE_LENGTH = 256;
const TEXT_COLLATOR = new Intl.Collator();

export interface AnnualReviewUsageSnapshot {
  readonly nowMs: number;
  readonly prices: ModelPriceLookup;
  readonly sources: readonly string[];
  readonly caches: ReadonlyMap<
    string,
    { readonly filePath: string; readonly cache: HarnessUsageCache }
  >;
  readonly failures: ReadonlyMap<string, string>;
  readonly modelLabels: ReadonlyMap<string, Readonly<Record<string, string>>>;
  readonly subagentEdges: ReadonlyMap<string, readonly HarnessUsageSubagentEdge[]>;
  readonly onUnlistedModel: () => void;
}

export interface AnnualReviewBuildInput {
  readonly params?: AnnualReviewParams;
  readonly usage: AnnualReviewUsageSnapshot;
  readonly pluginDescriptors?: readonly { readonly id: string; readonly name: string }[];
  readonly threadSummaries?: readonly StoredThreadSummaryV1[];
  readonly delegations?: readonly StoredDelegationRecordV1[];
  readonly groupRooms?: readonly GroupRoom[];
  readonly readGroupMessages?: (
    roomId: string,
  ) => Promise<{ readonly messages: readonly GroupMessage[] }>;
  readonly installedExtensionsCount?: number;
  readonly customRolesCount?: number;
}

export interface AnnualReviewHostDependencies {
  readonly usageStatistics: UsageStatistics | undefined;
  readonly pluginDescriptors: () => readonly { readonly id: string; readonly name: string }[];
  readonly repository?:
    | {
        listSummaries(): Promise<readonly StoredThreadSummaryV1[]>;
        listDelegations(): Promise<readonly StoredDelegationRecordV1[]>;
        listGroupRooms(): Promise<readonly GroupRoom[]>;
        readGroupMessages(roomId: string): Promise<{ readonly messages: readonly GroupMessage[] }>;
      }
    | undefined;
  readonly hostExtensions?:
    | {
        list(): Promise<{ readonly extensions: readonly { readonly state: string }[] }>;
      }
    | undefined;
  readonly roles?:
    | {
        list(): Promise<readonly { readonly slug: string }[]>;
      }
    | undefined;
  waitForPlugins(): Promise<void>;
  attachUsageStatistics(): void;
  diagnose(error: unknown): void;
  writeJson(value: ReturnType<typeof rpcEnvelope> | ReturnType<typeof rpcError>): Promise<void>;
}

interface LocalDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
  readonly hour: number;
  readonly date: string;
}

interface YearCalendar {
  parts(ms: number): LocalDateParts;
  yearOf(ms: number): number;
  yearBoundsMs(year: number): { readonly startMs: number; readonly endMs: number };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function createYearCalendar(timezoneOffsetMinutes?: number): YearCalendar {
  if (timezoneOffsetMinutes !== undefined) {
    const offsetMs = timezoneOffsetMinutes * 60_000;
    return {
      parts(ms) {
        const d = new Date(ms - offsetMs);
        const year = d.getUTCFullYear();
        const month = d.getUTCMonth() + 1;
        const day = d.getUTCDate();
        return {
          year,
          month,
          day,
          weekday: d.getUTCDay(),
          hour: d.getUTCHours(),
          date: `${year}-${pad2(month)}-${pad2(day)}`,
        };
      },
      yearOf(ms) {
        return new Date(ms - offsetMs).getUTCFullYear();
      },
      yearBoundsMs(year) {
        return {
          startMs: Date.UTC(year, 0, 1) + offsetMs,
          endMs: Date.UTC(year + 1, 0, 1) + offsetMs,
        };
      },
    };
  }
  return {
    parts(ms) {
      const d = new Date(ms);
      const year = d.getFullYear();
      const month = d.getMonth() + 1;
      const day = d.getDate();
      return {
        year,
        month,
        day,
        weekday: d.getDay(),
        hour: d.getHours(),
        date: `${year}-${pad2(month)}-${pad2(day)}`,
      };
    },
    yearOf(ms) {
      return new Date(ms).getFullYear();
    },
    yearBoundsMs(year) {
      return {
        startMs: new Date(year, 0, 1, 0, 0, 0, 0).getTime(),
        endMs: new Date(year + 1, 0, 1, 0, 0, 0, 0).getTime(),
      };
    },
  };
}

/**
 * Extracts only the final directory name from a POSIX or Windows path so absolute local
 * directories are never exposed in annual review payloads.
 */
export function extractProjectBasename(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim().replace(/[\\/]+$/u, "");
  if (!trimmed || trimmed.includes("\u0000")) return null;
  const segments = trimmed.split(/[\\/]+/u).filter((part) => part.length > 0);
  const last = segments.at(-1);
  if (!last || last === "." || last === ".." || /^[A-Za-z]:$/u.test(last)) return null;
  const safe = last.slice(0, 256).trim();
  if (!safe || safe.includes("/") || safe.includes("\\")) return null;
  return safe;
}

export function classifyRhythmArchetype(
  hourlyTotals: readonly number[],
  totalRequests: number,
  peakHour: number | null,
): AnnualReviewArchetype {
  if (totalRequests <= 0 || peakHour === null) return "quiet";
  let lateNight = 0;
  for (let h = 0; h < 5; h += 1) lateNight += hourlyTotals[h] ?? 0;
  const night = lateNight + (hourlyTotals[22] ?? 0) + (hourlyTotals[23] ?? 0);
  let earlyBird = 0;
  for (let h = 5; h <= 8; h += 1) earlyBird += hourlyTotals[h] ?? 0;
  let daytime = 0;
  for (let h = 9; h <= 17; h += 1) daytime += hourlyTotals[h] ?? 0;

  const lateNightShare = lateNight / totalRequests;
  const nightShare = night / totalRequests;
  const earlyBirdShare = earlyBird / totalRequests;
  const daytimeShare = daytime / totalRequests;

  if (lateNightShare >= 0.2 || (nightShare >= 0.35 && (peakHour >= 22 || peakHour < 5))) {
    return "night_owl";
  }
  if (earlyBirdShare >= 0.3 || (peakHour >= 5 && peakHour <= 7 && earlyBirdShare >= 0.25)) {
    return "early_bird";
  }
  if (daytimeShare >= 0.55) {
    return "daytime";
  }
  return "all_day";
}

function clampRatio(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  return Math.min(1, numerator / denominator);
}

function parseIsoMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function defaultHarnessDisplayName(id: string): string {
  if (id === "codex-usage") return "Codex";
  return id;
}

interface TokenRequestCounter {
  tokens: number;
  requests: number;
}

function bumpCounter(
  map: Map<string, TokenRequestCounter>,
  key: string,
  tokens: number,
  requests: number,
): void {
  const existing = map.get(key);
  if (existing) {
    existing.tokens += tokens;
    existing.requests += requests;
  } else {
    map.set(key, { tokens, requests });
  }
}

function pickTopCounterKey(map: ReadonlyMap<string, TokenRequestCounter>): string | null {
  let bestKey: string | null = null;
  let best: TokenRequestCounter | null = null;
  for (const [key, counter] of map) {
    if (
      best === null ||
      counter.tokens > best.tokens ||
      (counter.tokens === best.tokens &&
        (counter.requests > best.requests ||
          (counter.requests === best.requests && TEXT_COLLATOR.compare(key, bestKey!) < 0)))
    ) {
      bestKey = key;
      best = counter;
    }
  }
  return bestKey;
}

function computeLongestStreak(sortedDates: readonly string[]): {
  readonly days: number;
  readonly range: { readonly start: string; readonly end: string } | null;
} {
  if (sortedDates.length === 0) return { days: 0, range: null };
  let bestLen = 1;
  let bestStart = sortedDates[0]!;
  let bestEnd = sortedDates[0]!;
  let currentLen = 1;
  let currentStart = sortedDates[0]!;

  for (let i = 1; i < sortedDates.length; i += 1) {
    const prev = sortedDates[i - 1]!;
    const curr = sortedDates[i]!;
    if (curr === shiftUsageDate(prev, 1)) {
      currentLen += 1;
    } else {
      currentLen = 1;
      currentStart = curr;
    }
    if (currentLen > bestLen) {
      bestLen = currentLen;
      bestStart = currentStart;
      bestEnd = curr;
    }
  }
  return { days: bestLen, range: { start: bestStart, end: bestEnd } };
}

function isValidYear(year: number): boolean {
  return Number.isInteger(year) && year >= 2000 && year <= 2100;
}

export async function buildAnnualReview(
  input: AnnualReviewBuildInput,
): Promise<AnnualReviewResult> {
  const params = input.params ?? {};
  const { usage } = input;
  const calendar = createYearCalendar(params.timezoneOffsetMinutes);
  const year = params.year ?? calendar.yearOf(usage.nowMs);
  const { startMs: yearStartMs, endMs: yearEndMs } = calendar.yearBoundsMs(year);

  const availableYearsSet = new Set<number>();
  let earliestRecordedAtMs: number | null = null;
  let latestRecordedAtMs: number | null = null;
  let scanIncomplete = false;

  for (const { filePath, cache } of usage.caches.values()) {
    const bounds = readHarnessEntryTimeBounds(
      filePath,
      cache,
      (ms) => calendar.yearOf(ms),
      (y) => calendar.yearBoundsMs(y),
    );
    if (!bounds.complete) scanIncomplete = true;
    if (bounds.minMs !== null) {
      earliestRecordedAtMs =
        earliestRecordedAtMs === null ? bounds.minMs : Math.min(earliestRecordedAtMs, bounds.minMs);
    }
    if (bounds.maxMs !== null) {
      latestRecordedAtMs =
        latestRecordedAtMs === null ? bounds.maxMs : Math.max(latestRecordedAtMs, bounds.maxMs);
    }
    for (const discoveredYear of bounds.years) {
      if (isValidYear(discoveredYear)) availableYearsSet.add(discoveredYear);
    }
  }

  let firstSeenAtMs: number | null = earliestRecordedAtMs;
  const noteSeenTimestamp = (ms: number | null): void => {
    if (ms === null) return;
    if (firstSeenAtMs === null || ms < firstSeenAtMs) firstSeenAtMs = ms;
    const discoveredYear = calendar.yearOf(ms);
    if (isValidYear(discoveredYear)) availableYearsSet.add(discoveredYear);
  };

  for (const thread of input.threadSummaries ?? []) {
    noteSeenTimestamp(parseIsoMs(thread.createdAt));
    noteSeenTimestamp(parseIsoMs(thread.updatedAt));
  }
  for (const delegation of input.delegations ?? []) {
    if (delegation.detached) continue;
    noteSeenTimestamp(parseIsoMs(delegation.createdAt));
    noteSeenTimestamp(parseIsoMs(delegation.updatedAt));
  }
  for (const room of input.groupRooms ?? []) {
    noteSeenTimestamp(parseIsoMs(room.createdAt));
    noteSeenTimestamp(parseIsoMs(room.updatedAt));
  }

  const unifiedEdges = collectUnifiedSubagentEdges({
    pluginEdgesByHarness: usage.subagentEdges,
    ...(input.threadSummaries ? { hostRecords: input.threadSummaries } : {}),
    ...(input.delegations ? { hostDelegations: input.delegations } : {}),
  });
  const subagentChildSessionKeys = new Set<string>(
    unifiedEdges.map((edge) => sessionCompositeKey(edge.childHarness, edge.childSessionId)),
  );

  const resolvedPrices = new Map<
    string,
    { userPrice: ModelPrice | null; listPrice: ModelPrice | null; listLookedUp: boolean }
  >();
  let unlistedModel = false;
  const priceInfoOf = (model: string) => {
    let info = resolvedPrices.get(model);
    if (info === undefined) {
      info = { userPrice: usage.prices.userPrice(model), listPrice: null, listLookedUp: false };
      resolvedPrices.set(model, info);
    }
    return info;
  };

  let totalRequests = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let hasAnyPricedCost = false;
  let cacheHitCachedInputTokens = 0;
  let cacheHitInputTokens = 0;
  let totalCacheSavingsUsd = 0;
  let hasPricedCacheSavings = false;
  let subagentTokens = 0;

  const dailyStats = new Map<
    string,
    { requests: number; totalTokens: number; costUsd: number; hasPricedCost: boolean }
  >();
  const monthlyStats = Array.from({ length: 12 }, (_, index) => ({
    month: index + 1,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    hasPricedCost: false,
    harnesses: new Map<string, TokenRequestCounter>(),
    models: new Map<string, TokenRequestCounter>(),
  }));

  const hourlyByWeekday: number[][] = Array.from({ length: 7 }, () =>
    Array.from({ length: 24 }, () => 0),
  );
  const hourlyTotals: number[] = Array.from({ length: 24 }, () => 0);
  const weekdayTotals: number[] = Array.from({ length: 7 }, () => 0);
  let lateNightRequests = 0;

  interface HarnessAcc {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    costUsd: number;
    hasPricedCost: boolean;
    activeDates: Set<string>;
    models: Map<string, TokenRequestCounter>;
    firstActiveMonth: number | null;
  }
  const harnessAccs = new Map<string, HarnessAcc>();

  interface ModelAcc {
    requests: number;
    totalTokens: number;
    costUsd: number;
    hasPricedCost: boolean;
    harnesses: Map<string, TokenRequestCounter>;
  }
  const modelAccs = new Map<string, ModelAcc>();

  interface ProjectAcc {
    activeDates: Set<string>;
    sessions: Set<string>;
    totalTokens: number;
    costUsd: number;
    hasPricedCost: boolean;
  }
  const projectAccs = new Map<string, ProjectAcc>();
  const getProjectAcc = (name: string): ProjectAcc => {
    let acc = projectAccs.get(name);
    if (!acc) {
      acc = {
        activeDates: new Set(),
        sessions: new Set(),
        totalTokens: 0,
        costUsd: 0,
        hasPricedCost: false,
      };
      projectAccs.set(name, acc);
    }
    return acc;
  };

  const utcBounds = { minMs: yearStartMs, maxMs: yearEndMs - 1 };

  for (const [harness, { filePath, cache }] of usage.caches) {
    let harnessAcc = harnessAccs.get(harness);
    const status = forEachDeduplicatedHarnessEntry(filePath, cache, utcBounds, (entry) => {
      if (entry.occurredAtMs < yearStartMs || entry.occurredAtMs >= yearEndMs) return;
      const parts = calendar.parts(entry.occurredAtMs);
      if (parts.year !== year) return;

      let cost: number | null = null;
      let cacheSavings: number | null = null;
      if (!entry.tokensUnknown) {
        const info = entry.model !== undefined ? priceInfoOf(entry.model) : null;
        if (info !== null) {
          if (info.userPrice !== null) {
            cost = usageEntryCostUsd(info.userPrice, entry);
            cacheSavings = usageEntryCacheSavingsUsd(info.userPrice, entry);
          } else {
            if (!info.listLookedUp) {
              info.listPrice = usage.prices.find(entry.model!);
              info.listLookedUp = true;
            }
            if (entry.costUsd !== undefined) {
              cost = entry.costUsd;
            } else {
              if (info.listPrice === null) unlistedModel = true;
              cost = usageEntryCostUsd(info.listPrice, entry);
            }
            cacheSavings = usageEntryCacheSavingsUsd(info.listPrice, entry);
          }
        } else if (entry.costUsd !== undefined) {
          cost = entry.costUsd;
        }
      }

      const inputTokens = entry.tokensUnknown ? 0 : entry.inputTokens;
      const outputTokens = entry.tokensUnknown ? 0 : entry.outputTokens;
      const cacheReadTokens = entry.tokensUnknown ? 0 : (entry.cachedInputTokens ?? 0);
      const cacheWriteTokens = entry.tokensUnknown ? 0 : (entry.cacheWriteInputTokens ?? 0);
      const entryTotalTokens = inputTokens + outputTokens;

      totalRequests += 1;
      totalInputTokens += inputTokens;
      totalOutputTokens += outputTokens;
      totalCacheReadTokens += cacheReadTokens;
      totalCacheWriteTokens += cacheWriteTokens;
      totalTokens += entryTotalTokens;
      if (!entry.tokensUnknown && entry.cachedInputTokens !== undefined) {
        cacheHitCachedInputTokens += entry.cachedInputTokens;
        cacheHitInputTokens += entry.inputTokens;
      }
      if (cost !== null) {
        totalCostUsd += cost;
        hasAnyPricedCost = true;
      }
      if (cacheSavings !== null) {
        totalCacheSavingsUsd += cacheSavings;
        if (cacheReadTokens > 0 || cacheSavings > 0) {
          hasPricedCacheSavings = true;
        }
      }

      let dayStat = dailyStats.get(parts.date);
      if (!dayStat) {
        dayStat = { requests: 0, totalTokens: 0, costUsd: 0, hasPricedCost: false };
        dailyStats.set(parts.date, dayStat);
      }
      dayStat.requests += 1;
      dayStat.totalTokens += entryTotalTokens;
      if (cost !== null) {
        dayStat.costUsd += cost;
        dayStat.hasPricedCost = true;
      }

      const monthStat = monthlyStats[parts.month - 1]!;
      monthStat.requests += 1;
      monthStat.inputTokens += inputTokens;
      monthStat.outputTokens += outputTokens;
      monthStat.cacheReadTokens += cacheReadTokens;
      monthStat.cacheWriteTokens += cacheWriteTokens;
      monthStat.totalTokens += entryTotalTokens;
      if (cost !== null) {
        monthStat.costUsd += cost;
        monthStat.hasPricedCost = true;
      }
      bumpCounter(monthStat.harnesses, harness, entryTotalTokens, 1);
      if (entry.model !== undefined) {
        bumpCounter(monthStat.models, entry.model, entryTotalTokens, 1);
      }

      hourlyByWeekday[parts.weekday]![parts.hour]! += 1;
      hourlyTotals[parts.hour]! += 1;
      weekdayTotals[parts.weekday]! += 1;
      if (parts.hour < 5) lateNightRequests += 1;

      if (!harnessAcc) {
        harnessAcc = {
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          hasPricedCost: false,
          activeDates: new Set(),
          models: new Map(),
          firstActiveMonth: null,
        };
        harnessAccs.set(harness, harnessAcc);
      }
      harnessAcc.requests += 1;
      harnessAcc.inputTokens += inputTokens;
      harnessAcc.outputTokens += outputTokens;
      harnessAcc.cacheReadTokens += cacheReadTokens;
      harnessAcc.cacheWriteTokens += cacheWriteTokens;
      harnessAcc.totalTokens += entryTotalTokens;
      if (cost !== null) {
        harnessAcc.costUsd += cost;
        harnessAcc.hasPricedCost = true;
      }
      harnessAcc.activeDates.add(parts.date);
      if (harnessAcc.firstActiveMonth === null || parts.month < harnessAcc.firstActiveMonth) {
        harnessAcc.firstActiveMonth = parts.month;
      }
      if (entry.model !== undefined) {
        bumpCounter(harnessAcc.models, entry.model, entryTotalTokens, 1);
        let modelAcc = modelAccs.get(entry.model);
        if (!modelAcc) {
          modelAcc = {
            requests: 0,
            totalTokens: 0,
            costUsd: 0,
            hasPricedCost: false,
            harnesses: new Map(),
          };
          modelAccs.set(entry.model, modelAcc);
        }
        modelAcc.requests += 1;
        modelAcc.totalTokens += entryTotalTokens;
        if (cost !== null) {
          modelAcc.costUsd += cost;
          modelAcc.hasPricedCost = true;
        }
        bumpCounter(modelAcc.harnesses, harness, entryTotalTokens, 1);
      }

      if (
        entry.sessionId !== undefined &&
        subagentChildSessionKeys.has(sessionCompositeKey(harness, entry.sessionId))
      ) {
        subagentTokens += entryTotalTokens;
      }

      const projectName = extractProjectBasename(entry.cwd);
      if (projectName !== null) {
        const projectAcc = getProjectAcc(projectName);
        projectAcc.activeDates.add(parts.date);
        if (entry.sessionId !== undefined) {
          projectAcc.sessions.add(`session:${harness}\u0000${entry.sessionId}`);
        }
        projectAcc.totalTokens += entryTotalTokens;
        if (cost !== null) {
          projectAcc.costUsd += cost;
          projectAcc.hasPricedCost = true;
        }
      }
    });
    if (status !== "complete") scanIncomplete = true;
  }

  if (unlistedModel) usage.onUnlistedModel();

  const sortedActiveDates = [...dailyStats.keys()].sort();
  const streak = computeLongestStreak(sortedActiveDates);
  let busiestDay: AnnualReviewResult["activity"]["busiestDay"] = null;
  for (const [date, stat] of dailyStats) {
    if (
      busiestDay === null ||
      stat.totalTokens > busiestDay.totalTokens ||
      (stat.totalTokens === busiestDay.totalTokens &&
        (stat.requests > busiestDay.requests ||
          (stat.requests === busiestDay.requests && date < busiestDay.date)))
    ) {
      busiestDay = {
        date,
        requests: stat.requests,
        totalTokens: stat.totalTokens,
        costUsd: stat.hasPricedCost ? stat.costUsd : null,
      };
    }
  }

  const monthly: AnnualReviewMonthly[] = monthlyStats.map((m) => ({
    month: m.month,
    requests: m.requests,
    inputTokens: m.inputTokens,
    outputTokens: m.outputTokens,
    cacheReadTokens: m.cacheReadTokens,
    cacheWriteTokens: m.cacheWriteTokens,
    totalTokens: m.totalTokens,
    costUsd: m.hasPricedCost ? m.costUsd : null,
    topHarness: pickTopCounterKey(m.harnesses),
    topModel: pickTopCounterKey(m.models),
  }));

  let peakHour: number | null = null;
  let peakHourCount = 0;
  for (let h = 0; h < 24; h += 1) {
    const count = hourlyTotals[h]!;
    if (count > peakHourCount) {
      peakHourCount = count;
      peakHour = h;
    }
  }
  let peakWeekday: number | null = null;
  let peakWeekdayCount = 0;
  for (let w = 0; w < 7; w += 1) {
    const count = weekdayTotals[w]!;
    if (count > peakWeekdayCount) {
      peakWeekdayCount = count;
      peakWeekday = w;
    }
  }

  const byHarness: AnnualReviewHarnessUsage[] = [...harnessAccs]
    .map(([harness, acc]) => ({
      harness,
      requests: acc.requests,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      totalTokens: acc.totalTokens,
      costUsd: acc.hasPricedCost ? acc.costUsd : null,
      activeDays: acc.activeDates.size,
      topModel: pickTopCounterKey(acc.models),
      firstActiveMonth: acc.firstActiveMonth,
      shareOfTokens: clampRatio(acc.totalTokens, totalTokens),
      shareOfRequests: clampRatio(acc.requests, totalRequests),
    }))
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens ||
        right.requests - left.requests ||
        TEXT_COLLATOR.compare(left.harness, right.harness),
    );

  const byModel: AnnualReviewModelUsage[] = [...modelAccs]
    .map(([model, acc]) => {
      const primaryHarness = pickTopCounterKey(acc.harnesses);
      const labelFromPrimary =
        primaryHarness !== null ? usage.modelLabels.get(primaryHarness)?.[model] : undefined;
      let label = labelFromPrimary;
      if (!label) {
        for (const harnessLabels of usage.modelLabels.values()) {
          if (Object.hasOwn(harnessLabels, model)) {
            label = harnessLabels[model];
            break;
          }
        }
      }
      return {
        model,
        label: label ?? model,
        harness: primaryHarness,
        requests: acc.requests,
        totalTokens: acc.totalTokens,
        costUsd: acc.hasPricedCost ? acc.costUsd : null,
        shareOfTokens: clampRatio(acc.totalTokens, totalTokens),
      };
    })
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens ||
        right.requests - left.requests ||
        TEXT_COLLATOR.compare(left.model, right.model),
    )
    .slice(0, TOP_MODELS_LIMIT);

  // Collaboration aggregation scoped to [yearStartMs, yearEndMs)
  const inYear = (ms: number | null): ms is number =>
    ms !== null && ms >= yearStartMs && ms < yearEndMs;

  let externalThreads = 0;
  let totalTurns = 0;
  let longestSession: AnnualReviewLongestSession | null = null;
  const roleCounts = new Map<
    string,
    { slug: string; name: string; avatar: string | null; count: number }
  >();
  const countedRoleThreadIds = new Set<string>();

  for (const thread of input.threadSummaries ?? []) {
    const createdMs = parseIsoMs(thread.createdAt);
    const updatedMs = parseIsoMs(thread.updatedAt);
    const turnEntries = thread.turnTimes ? Object.values(thread.turnTimes) : [];
    const yearTurnEntries = turnEntries.filter(
      (timing) => inYear(timing.startedAtMs) || inYear(timing.completedAtMs),
    );
    const activeInYear = inYear(createdMs) || inYear(updatedMs) || yearTurnEntries.length > 0;
    if (!activeInYear) continue;

    externalThreads += 1;
    const turns =
      turnEntries.length > 0
        ? yearTurnEntries.length > 0
          ? yearTurnEntries.length
          : turnEntries.length
        : (thread.usageSnapshot?.turnCount ?? 0);
    totalTurns += turns;

    let durationMs: number | null = null;
    if (yearTurnEntries.length > 0) {
      let minStart = Infinity;
      let maxEnd = 0;
      for (const timing of yearTurnEntries) {
        if (timing.startedAtMs < minStart) minStart = timing.startedAtMs;
        if (timing.completedAtMs > maxEnd) maxEnd = timing.completedAtMs;
      }
      if (minStart <= maxEnd && Number.isFinite(minStart)) {
        durationMs = maxEnd - minStart;
      }
    } else if (createdMs !== null && updatedMs !== null && updatedMs >= createdMs) {
      durationMs = updatedMs - createdMs;
    }

    const sessionAnchorMs =
      yearTurnEntries.length > 0
        ? Math.min(...yearTurnEntries.map((timing) => timing.startedAtMs))
        : inYear(createdMs)
          ? createdMs
          : inYear(updatedMs)
            ? updatedMs
            : null;
    const sessionDate = sessionAnchorMs !== null ? calendar.parts(sessionAnchorMs).date : null;

    if (turns > 0 || (durationMs !== null && durationMs > 0)) {
      const trimmedTitle = thread.title.trim();
      const candidate: AnnualReviewLongestSession = {
        title: trimmedTitle.length > 0 ? trimmedTitle.slice(0, MAX_TITLE_LENGTH) : null,
        harness: thread.harnessId,
        turns,
        durationMs,
        date: sessionDate,
      };
      if (
        longestSession === null ||
        candidate.turns > longestSession.turns ||
        (candidate.turns === longestSession.turns &&
          (candidate.durationMs ?? -1) > (longestSession.durationMs ?? -1))
      ) {
        longestSession = candidate;
      }
    }

    if (thread.roleSnapshot) {
      countedRoleThreadIds.add(thread.hostThreadId);
      const existingRole = roleCounts.get(thread.roleSnapshot.slug);
      if (existingRole) {
        existingRole.count += 1;
      } else {
        roleCounts.set(thread.roleSnapshot.slug, {
          slug: thread.roleSnapshot.slug,
          name: thread.roleSnapshot.name,
          avatar: thread.roleSnapshot.avatar ?? null,
          count: 1,
        });
      }
    }

    const projectName = extractProjectBasename(thread.cwd);
    if (projectName !== null) {
      const projectAcc = getProjectAcc(projectName);
      if (sessionDate !== null) projectAcc.activeDates.add(sessionDate);
      const sessionKey = thread.nativeSessionRef
        ? `session:${thread.nativeSessionRef.harnessId}\u0000${thread.nativeSessionRef.nativeSessionId}`
        : `thread:${thread.hostThreadId}`;
      projectAcc.sessions.add(sessionKey);
    }
  }

  const delegationPairs = new Map<
    string,
    { fromHarness: string; toHarness: string; count: number }
  >();
  let delegatedSubsessions = 0;
  for (const delegation of input.delegations ?? []) {
    if (delegation.detached) continue;
    const createdMs = parseIsoMs(delegation.createdAt);
    const updatedMs = parseIsoMs(delegation.updatedAt);
    if (!inYear(createdMs) && !inYear(updatedMs)) continue;
    delegatedSubsessions += 1;
    const key = `${delegation.sourceHarnessId}\u0000${delegation.targetHarnessId}`;
    const pair = delegationPairs.get(key);
    if (pair) {
      pair.count += 1;
    } else {
      delegationPairs.set(key, {
        fromHarness: delegation.sourceHarnessId,
        toHarness: delegation.targetHarnessId,
        count: 1,
      });
    }
  }

  let groupRooms = 0;
  let groupTurns = 0;
  for (const room of input.groupRooms ?? []) {
    const roomCreatedMs = parseIsoMs(room.createdAt);
    const roomUpdatedMs = parseIsoMs(room.updatedAt);
    if (roomCreatedMs !== null && roomCreatedMs >= yearEndMs) continue;
    if (roomUpdatedMs !== null && roomUpdatedMs < yearStartMs) continue;

    let roomYearTurns = 0;
    if (input.readGroupMessages) {
      const loaded = await input.readGroupMessages(room.roomId).catch(() => ({ messages: [] }));
      for (const message of loaded.messages) {
        if (message.senderType === "system") continue;
        if (inYear(parseIsoMs(message.createdAt))) {
          roomYearTurns += 1;
        }
      }
    }
    if (roomYearTurns > 0 || inYear(roomCreatedMs)) {
      groupRooms += 1;
      groupTurns += roomYearTurns;
      for (const member of room.members) {
        if (!member.roleSnapshot || countedRoleThreadIds.has(member.threadId)) continue;
        countedRoleThreadIds.add(member.threadId);
        const existingRole = roleCounts.get(member.roleSnapshot.slug);
        if (existingRole) {
          existingRole.count += 1;
        } else {
          roleCounts.set(member.roleSnapshot.slug, {
            slug: member.roleSnapshot.slug,
            name: member.roleSnapshot.name,
            avatar: member.roleSnapshot.avatar ?? null,
            count: 1,
          });
        }
      }
    }
  }

  const descriptorNames = new Map<string, string>();
  for (const descriptor of input.pluginDescriptors ?? []) {
    descriptorNames.set(descriptor.id, descriptor.name);
  }
  const allHarnessIds = new Set<string>([
    ...usage.sources,
    ...usage.caches.keys(),
    ...usage.failures.keys(),
    ...byHarness.map((item) => item.harness),
  ]);
  const coveredHarnesses: AnnualReviewCoveredHarness[] = [...allHarnessIds]
    .map((id) => ({
      id,
      name: descriptorNames.get(id) ?? defaultHarnessDisplayName(id),
      hasData: (harnessAccs.get(id)?.requests ?? 0) > 0,
    }))
    .sort(
      (left, right) =>
        Number(right.hasData) - Number(left.hasData) || TEXT_COLLATOR.compare(left.id, right.id),
    );

  const failures = [...usage.failures].map(([harness, message]) => ({
    harness,
    message: message.slice(0, 2048),
  }));
  const partialDataNotice =
    failures.length > 0 ||
    scanIncomplete ||
    (earliestRecordedAtMs !== null && earliestRecordedAtMs > yearStartMs + PARTIAL_YEAR_GRACE_MS);

  const collaboration: AnnualReviewCollaboration = {
    externalThreads,
    totalTurns,
    delegatedSubsessions,
    topDelegationPairs: [...delegationPairs.values()]
      .sort(
        (left, right) =>
          right.count - left.count ||
          TEXT_COLLATOR.compare(left.fromHarness, right.fromHarness) ||
          TEXT_COLLATOR.compare(left.toHarness, right.toHarness),
      )
      .slice(0, TOP_DELEGATION_PAIRS_LIMIT),
    subagentTokenShare:
      totalTokens > 0 && (subagentTokens > 0 || unifiedEdges.length > 0)
        ? clampRatio(subagentTokens, totalTokens)
        : null,
    groupRooms,
    groupTurns,
    topRoles: [...roleCounts.values()]
      .sort(
        (left, right) => right.count - left.count || TEXT_COLLATOR.compare(left.slug, right.slug),
      )
      .slice(0, TOP_ROLES_LIMIT),
    topProjects: [...projectAccs]
      .map(([name, acc]) => ({
        name,
        activeDays: acc.activeDates.size,
        sessions: acc.sessions.size,
        totalTokens: acc.totalTokens,
        costUsd: acc.hasPricedCost ? acc.costUsd : null,
      }))
      .sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.sessions - left.sessions ||
          right.activeDays - left.activeDays ||
          TEXT_COLLATOR.compare(left.name, right.name),
      )
      .slice(0, TOP_PROJECTS_LIMIT),
    longestSession,
    installedExtensionsCount: Math.max(0, Math.trunc(input.installedExtensionsCount ?? 0)),
    customRolesCount: Math.max(0, Math.trunc(input.customRolesCount ?? 0)),
  };

  const estimatedCacheSavingsUsd = hasPricedCacheSavings
    ? totalCacheSavingsUsd
    : totalCacheReadTokens === 0 && hasAnyPricedCost
      ? 0
      : null;

  return annualReviewResultSchema.parse({
    year,
    availableYears: [...availableYearsSet].sort((a, b) => b - a),
    generatedAtMs: usage.nowMs,
    coverage: {
      coveredHarnesses,
      earliestRecordedAtMs,
      latestRecordedAtMs,
      partialDataNotice,
      failures,
    },
    activity: {
      firstSeenAtMs,
      yearFirstActiveDate: sortedActiveDates[0] ?? null,
      yearLastActiveDate: sortedActiveDates.at(-1) ?? null,
      activeDays: sortedActiveDates.length,
      longestStreakDays: streak.days,
      longestStreakRange: streak.range,
      busiestDay,
      monthly,
    },
    rhythm: {
      hourlyByWeekday,
      hourlyTotals,
      weekdayTotals,
      peakHour,
      peakWeekday,
      lateNightRequests,
      lateNightShare: clampRatio(lateNightRequests, totalRequests),
      archetype: classifyRhythmArchetype(hourlyTotals, totalRequests, peakHour),
    },
    usage: {
      requests: totalRequests,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      cacheWriteTokens: totalCacheWriteTokens,
      totalTokens,
      costUsd: hasAnyPricedCost ? totalCostUsd : null,
      cacheHitRate:
        cacheHitInputTokens > 0 ? clampRatio(cacheHitCachedInputTokens, cacheHitInputTokens) : null,
      estimatedCacheSavingsUsd,
      byHarness,
      byModel,
    },
    collaboration,
  });
}

export async function collectAnnualReview(
  host: Omit<AnnualReviewHostDependencies, "writeJson">,
  params: AnnualReviewParams,
): Promise<AnnualReviewResult> {
  const statistics = host.usageStatistics;
  if (!statistics) {
    throw new Error(
      "Annual review is unavailable because usage statistics are disabled on this Host",
    );
  }
  await host.waitForPlugins();
  host.attachUsageStatistics();
  const [usage, threadSummaries, delegations, groupRooms, extensionsList, rolesList] =
    await Promise.all([
      statistics.annualReviewSnapshot(params.refresh === true),
      host.repository?.listSummaries().catch(() => []) ?? Promise.resolve([]),
      host.repository?.listDelegations().catch(() => []) ?? Promise.resolve([]),
      host.repository?.listGroupRooms().catch(() => []) ?? Promise.resolve([]),
      host.hostExtensions?.list().catch(() => ({ extensions: [] })) ??
        Promise.resolve({ extensions: [] }),
      host.roles?.list().catch(() => []) ?? Promise.resolve([]),
    ]);

  const installedExtensionsCount = extensionsList.extensions.filter(
    (entry) => entry.state === "valid",
  ).length;
  const customRolesCount = rolesList.filter((role) => !DEFAULT_ROLE_SLUGS.has(role.slug)).length;

  return buildAnnualReview({
    params,
    usage,
    pluginDescriptors: host.pluginDescriptors(),
    threadSummaries,
    delegations,
    groupRooms,
    ...(host.repository
      ? { readGroupMessages: (roomId: string) => host.repository!.readGroupMessages(roomId) }
      : {}),
    installedExtensionsCount,
    customRolesCount,
  });
}

export async function handleAnnualReviewRequest(
  host: AnnualReviewHostDependencies,
  request: JsonRpcRequest,
): Promise<void> {
  const parsed = annualReviewParamsSchema.safeParse(request.params ?? {});
  if (!parsed.success) {
    await host.writeJson(rpcError(request, -32602, "Invalid annual review request"));
    return;
  }
  if (!host.usageStatistics) {
    await host.writeJson(rpcError(request, -32000, "Annual review is unavailable on this Host"));
    return;
  }
  try {
    const result = await collectAnnualReview(host, parsed.data);
    await host.writeJson(rpcEnvelope(request, { result: jsonValueSchema.parse(result) }));
  } catch (error) {
    host.diagnose(error);
    await host.writeJson(rpcError(request, -32000, errorMessage(error)));
  }
}
