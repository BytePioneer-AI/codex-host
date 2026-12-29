import path from "node:path";

import { usageSessionTitle } from "@codexhost/harness-adapter/usage-statistics";
import type {
  AnnualReportCreditRow,
  AnnualReportDailyRow,
  AnnualReportEpicSession,
  AnnualReportHarnessRow,
  AnnualReportHourlyRow,
  AnnualReportModelRow,
  AnnualReportMonthlyBucket,
  AnnualReportMonthlyRow,
  AnnualReportParams,
  AnnualReportProjectRow,
  AnnualReportResult,
  AnnualReportTotals,
} from "@codexhost/shared-contracts";

import {
  createAnnualReportCalendar,
  readAnnualOrchestrationAndPerformance,
} from "./annual-report-orchestration.js";
import type { ModelPrice } from "./model-prices.js";
import { usageEntryCostUsd, type UsageStatistics } from "./usage-statistics.js";
import {
  collectHarnessOccurredYears,
  forEachDeduplicatedHarnessEntry,
  type UtcRangeBounds,
} from "./usage-statistics-store.js";

const HOUR_MS = 3_600_000;
const TOKENS_PER_PRICE_UNIT = 1_000_000;
const MODELS_PER_SESSION = 16;
const MAX_TOP_MODELS = 12;
const MAX_TOP_PROJECTS = 12;
const MAX_TOP_SESSIONS = 8;
const MAX_MODEL_LABELS = 4096;
const MAX_CREDITS_ROWS = 4096;
const MIN_ORCHESTRATION_SESSIONS_FOR_PROMPT = 3;
const TEXT_COLLATOR = new Intl.Collator();

/**
 * Harnesses whose native storage only records session-level aggregates rather than per-request
 * timestamps. They remain included in totals and daily/hourly views, but are excluded from
 * per-request `latestNightTime` / `latestNightScore` calculations.
 */
const SESSION_AGGREGATED_HARNESSES: ReadonlySet<string> = new Set(["hermes"]);

export interface AnnualReportServiceOptions {
  readonly usageStatistics: UsageStatistics;
  /** Root CodexHost data directory containing `usage-measurements-v1/`. */
  readonly dataDirectory: string;
  /** MappingStore directory; defaults to `path.join(dataDirectory, "mapping-store")`. */
  readonly mappingStoreDirectory?: string | undefined;
  readonly diagnose?: ((message: string) => void) | undefined;
}

function emptyTotals(): AnnualReportTotals {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    cacheWrite1hInputTokens: 0,
    cacheKnownInputTokens: 0,
    cacheHitCachedInputTokens: 0,
    cacheHitInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    costUsd: 0,
    cacheSavedUsd: 0,
    pricedRequests: 0,
    unpricedRequests: 0,
    unmeteredRequests: 0,
    totalSessions: 0,
    totalTurns: 0,
  };
}

function computeUtcYearBounds(year: number): UtcRangeBounds {
  return {
    minMs: Date.UTC(year, 0, 1) - 36 * HOUR_MS,
    maxMs: Date.UTC(year + 1, 0, 1) + 36 * HOUR_MS,
  };
}

function computeLongestStreak(sortedDates: readonly string[]): number {
  let longest = 0;
  let current = 0;
  let prevDayNum: number | null = null;
  for (const date of sortedDates) {
    const [y, m, d] = date.split("-").map(Number);
    const dayNum = Math.floor(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 86_400_000);
    if (prevDayNum !== null && dayNum === prevDayNum + 1) {
      current += 1;
    } else {
      current = 1;
    }
    if (current > longest) longest = current;
    prevDayNum = dayNum;
  }
  return longest;
}

function byNullableName(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return TEXT_COLLATOR.compare(left, right);
}

function topHarnessKey(
  counts: ReadonlyMap<string, { tokens: number; requests: number }>,
): string | undefined {
  let bestHarness: string | undefined;
  let bestTokens = -1;
  let bestRequests = -1;
  for (const [harness, stat] of counts) {
    if (
      stat.tokens > bestTokens ||
      (stat.tokens === bestTokens && stat.requests > bestRequests) ||
      (stat.tokens === bestTokens &&
        stat.requests === bestRequests &&
        bestHarness !== undefined &&
        harness < bestHarness)
    ) {
      bestHarness = harness;
      bestTokens = stat.tokens;
      bestRequests = stat.requests;
    }
  }
  return bestHarness;
}

interface ModelAccumulator {
  model: string;
  requests: number;
  tokens: number;
  reasoningTokens: number;
  costUsd: number;
  unpricedRequests: number;
  harnessCounts: Map<string, { tokens: number; requests: number }>;
}

interface ProjectAccumulator {
  project: string;
  requests: number;
  tokens: number;
  costUsd: number;
  harnessCounts: Map<string, { tokens: number; requests: number }>;
}

interface SessionAccumulator {
  harness: string;
  sessionId: string;
  project: string | null;
  title?: string | undefined;
  titleAtMs?: number | undefined;
  models: Map<string, number>;
  firstAtMs: number;
  lastAtMs: number;
  requests: number;
  tokens: number;
  costUsd: number;
}

interface HarnessAccumulator {
  harness: string;
  requests: number;
  tokens: number;
  costUsd: number;
  sessionIds: Set<string>;
}

/**
 * Full calendar-year aggregator ("CodexHost Annual Journal") built on top of UsageStatistics'
 * SQLite cache and read-only local orchestration/measurement stores.
 */
export class AnnualReportService {
  readonly #usageStatistics: UsageStatistics;
  readonly #dataDirectory: string;
  readonly #mappingStoreDirectory: string;
  readonly #diagnose: ((message: string) => void) | undefined;

  constructor(options: AnnualReportServiceOptions) {
    this.#usageStatistics = options.usageStatistics;
    this.#dataDirectory = path.resolve(options.dataDirectory);
    this.#mappingStoreDirectory = options.mappingStoreDirectory
      ? path.resolve(options.mappingStoreDirectory)
      : path.join(this.#dataDirectory, "mapping-store");
    this.#diagnose = options.diagnose;
  }

  async get(params: AnnualReportParams): Promise<AnnualReportResult> {
    const { year } = params;
    const snapshot = await this.#usageStatistics.prepareSnapshot({
      waitForRefresh: params.waitForRefresh,
    });
    const calendar = createAnnualReportCalendar(params.timeZone);
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    const utcBounds = computeUtcYearBounds(year);

    const [orchestration, threadTitles] = await Promise.all([
      readAnnualOrchestrationAndPerformance({
        dataDirectory: this.#dataDirectory,
        mappingStoreDirectory: this.#mappingStoreDirectory,
        year,
        calendar,
        diagnose: this.#diagnose,
      }),
      snapshot.readThreadTitles(),
    ]);

    const availableYears = new Set<number>([year, ...orchestration.availableYears]);
    const totals = emptyTotals();
    const creditsByHarness = new Map<string, Map<string | null, AnnualReportCreditRow>>();
    const dailyMap = new Map<string, AnnualReportDailyRow>();
    const monthlyMaps = Array.from(
      { length: 12 },
      () => new Map<string, AnnualReportMonthlyBucket>(),
    );
    const hourly: AnnualReportHourlyRow[] = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      requests: 0,
      tokens: 0,
    }));
    const harnessMap = new Map<string, HarnessAccumulator>();
    const modelMap = new Map<string, ModelAccumulator>();
    const projectMap = new Map<string, ProjectAccumulator>();
    const sessionsByHarness = new Map<string, Map<string, SessionAccumulator>>();
    const modelLabels: Array<{ harness: string; model: string; label: string }> = [];
    const seenModelLabels = new Set<string>();

    let weekdayRequests = 0;
    let weekendRequests = 0;
    let lateNightRequests = 0;
    let earlyMorningRequests = 0;
    let latestNightTime: string | null = null;
    let latestNightScore: number | null = null;

    const resolvedPrices = new Map<
      string,
      { userPrice: ModelPrice | null; listPrice: ModelPrice | null; listLookedUp: boolean }
    >();
    let unlistedModel = false;
    const priceInfoOf = (model: string) => {
      let info = resolvedPrices.get(model);
      if (info === undefined) {
        info = {
          userPrice: snapshot.lookup.userPrice(model),
          listPrice: null,
          listLookedUp: false,
        };
        resolvedPrices.set(model, info);
      }
      return info;
    };

    let cacheCorruptedDuringRead = false;
    let scanIncomplete = false;
    const yearOfMs = (ms: number) => calendar.at(ms).year;
    const startOfLocalYearMs = (y: number) => calendar.startOfYearMs(y);

    for (const [harness, entrySource] of snapshot.caches) {
      const yearScan = collectHarnessOccurredYears(
        entrySource.filePath,
        entrySource.cache,
        yearOfMs,
        startOfLocalYearMs,
      );
      for (const y of yearScan.years) availableYears.add(y);
      if (yearScan.status !== "complete") {
        if (yearScan.status === "corrupt") cacheCorruptedDuringRead = true;
        scanIncomplete = true;
      }

      const isSessionAggregated = SESSION_AGGREGATED_HARNESSES.has(harness);
      const rawLabels = entrySource.modelLabels;
      let harnessAcc: HarnessAccumulator | null = null;
      let harnessCredits: Map<string | null, AnnualReportCreditRow> | null = null;
      let harnessSessions: Map<string, SessionAccumulator> | null = null;
      let lastSessionId: string | undefined;
      let lastSession: SessionAccumulator | null = null;

      const scanStatus = forEachDeduplicatedHarnessEntry(
        entrySource.filePath,
        entrySource.cache,
        utcBounds,
        (entry) => {
          const slot = calendar.at(entry.occurredAtMs);
          if (slot.year !== year) return;

          const model = entry.model ?? null;
          const project = entry.cwd ?? null;
          if (model !== null && modelLabels.length < MAX_MODEL_LABELS) {
            const labelKey = `${harness}\u0000${model}`;
            if (!seenModelLabels.has(labelKey)) {
              seenModelLabels.add(labelKey);
              const label =
                rawLabels && Object.hasOwn(rawLabels, model) ? rawLabels[model]! : model;
              modelLabels.push({ harness, model, label });
            }
          }

          let cost: number | null = null;
          let resolvedPrice: ModelPrice | null = null;
          let usedNativeCostOnly = false;
          const entryTokens = entry.tokensUnknown ? 0 : entry.inputTokens + entry.outputTokens;
          const entryReasoning = entry.tokensUnknown ? 0 : (entry.reasoningOutputTokens ?? 0);

          totals.requests += 1;
          if (entry.tokensUnknown) {
            totals.unmeteredRequests += 1;
          } else {
            totals.inputTokens += entry.inputTokens;
            totals.outputTokens += entry.outputTokens;
            totals.reasoningOutputTokens += entryReasoning;
            if (entry.cachedInputTokens !== undefined) {
              totals.cacheHitCachedInputTokens += entry.cachedInputTokens;
              totals.cacheHitInputTokens += entry.inputTokens;
              totals.cachedInputTokens += entry.cachedInputTokens;
              const cacheWrite = entry.cacheWriteInputTokens ?? 0;
              totals.cacheWriteInputTokens += cacheWrite;
              totals.cacheWrite1hInputTokens +=
                cacheWrite > 0 ? (entry.cacheWrite1hInputTokens ?? 0) : 0;
              totals.cacheKnownInputTokens += entry.inputTokens;
            }

            const info = model !== null ? priceInfoOf(model) : null;
            const userPrice = info ? info.userPrice : null;
            if (userPrice !== null) {
              resolvedPrice = userPrice;
              cost = usageEntryCostUsd(userPrice, entry);
            } else if (entry.costUsd !== undefined) {
              usedNativeCostOnly = true;
              cost = entry.costUsd;
            } else if (info !== null) {
              if (!info.listLookedUp) {
                info.listPrice = snapshot.lookup.find(model!);
                info.listLookedUp = true;
              }
              if (info.listPrice === null) unlistedModel = true;
              resolvedPrice = info.listPrice;
              cost = usageEntryCostUsd(info.listPrice, entry);
            } else {
              cost = null;
            }

            if (cost === null) {
              totals.unpricedRequests += 1;
            } else {
              totals.pricedRequests += 1;
              totals.costUsd += cost;
              if (
                !usedNativeCostOnly &&
                resolvedPrice !== null &&
                resolvedPrice.cacheRead !== undefined &&
                entry.cachedInputTokens !== undefined &&
                entry.cachedInputTokens > 0
              ) {
                const delta = Math.max(0, resolvedPrice.input - resolvedPrice.cacheRead);
                if (delta > 0) {
                  totals.cacheSavedUsd += (entry.cachedInputTokens * delta) / TOKENS_PER_PRICE_UNIT;
                }
              }
            }
          }

          const addCost = cost ?? 0;

          // Credits (strictly scoped per harness & model; never converted to USD).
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

          // Daily
          let dailyRow = dailyMap.get(slot.date);
          if (!dailyRow) {
            dailyRow = { date: slot.date, requests: 0, tokens: 0, costUsd: 0 };
            dailyMap.set(slot.date, dailyRow);
          }
          dailyRow.requests += 1;
          dailyRow.tokens += entryTokens;
          dailyRow.costUsd += addCost;

          // Monthly (1..12) x Harness
          const monthMap = monthlyMaps[slot.month - 1]!;
          let monthBucket = monthMap.get(harness);
          if (!monthBucket) {
            monthBucket = { harness, requests: 0, tokens: 0, costUsd: 0 };
            monthMap.set(harness, monthBucket);
          }
          monthBucket.requests += 1;
          monthBucket.tokens += entryTokens;
          monthBucket.costUsd += addCost;

          // Hourly (0..23)
          const hourRow = hourly[slot.hour]!;
          hourRow.requests += 1;
          hourRow.tokens += entryTokens;

          // Clock
          if (slot.weekday === 0 || slot.weekday === 6) weekendRequests += 1;
          else weekdayRequests += 1;
          if (slot.hour === 23 || slot.hour < 5) {
            lateNightRequests += 1;
            if (!isSessionAggregated) {
              const score =
                slot.hour < 5 ? 1440 + slot.hour * 60 + slot.minute : slot.hour * 60 + slot.minute;
              if (latestNightScore === null || score > latestNightScore) {
                latestNightScore = score;
                latestNightTime = `${String(slot.hour).padStart(2, "0")}:${String(slot.minute).padStart(2, "0")}`;
              }
            }
          } else if (slot.hour >= 5 && slot.hour <= 8) {
            earlyMorningRequests += 1;
          }

          // By Harness
          if (harnessAcc === null) {
            harnessAcc = {
              harness,
              requests: 0,
              tokens: 0,
              costUsd: 0,
              sessionIds: new Set(),
            };
            harnessMap.set(harness, harnessAcc);
          }
          harnessAcc.requests += 1;
          harnessAcc.tokens += entryTokens;
          harnessAcc.costUsd += addCost;
          if (entry.sessionId !== undefined) harnessAcc.sessionIds.add(entry.sessionId);

          // By Model
          if (model !== null) {
            let mAcc = modelMap.get(model);
            if (!mAcc) {
              mAcc = {
                model,
                requests: 0,
                tokens: 0,
                reasoningTokens: 0,
                costUsd: 0,
                unpricedRequests: 0,
                harnessCounts: new Map(),
              };
              modelMap.set(model, mAcc);
            }
            mAcc.requests += 1;
            mAcc.tokens += entryTokens;
            mAcc.reasoningTokens += entryReasoning;
            mAcc.costUsd += addCost;
            if (!entry.tokensUnknown && cost === null) mAcc.unpricedRequests += 1;
            const mh = mAcc.harnessCounts.get(harness);
            if (mh) {
              mh.tokens += entryTokens;
              mh.requests += 1;
            } else {
              mAcc.harnessCounts.set(harness, { tokens: entryTokens, requests: 1 });
            }
          }

          // By Project
          if (project !== null) {
            let pAcc = projectMap.get(project);
            if (!pAcc) {
              pAcc = {
                project,
                requests: 0,
                tokens: 0,
                costUsd: 0,
                harnessCounts: new Map(),
              };
              projectMap.set(project, pAcc);
            }
            pAcc.requests += 1;
            pAcc.tokens += entryTokens;
            pAcc.costUsd += addCost;
            const ph = pAcc.harnessCounts.get(harness);
            if (ph) {
              ph.tokens += entryTokens;
              ph.requests += 1;
            } else {
              pAcc.harnessCounts.set(harness, { tokens: entryTokens, requests: 1 });
            }
          }

          // Sessions
          const sessionId = entry.sessionId;
          if (sessionId !== undefined) {
            let session: SessionAccumulator | undefined;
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
                  requests: 0,
                  tokens: 0,
                  costUsd: 0,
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
            if (model !== null) {
              session.models.set(model, (session.models.get(model) ?? 0) + 1);
            }
            if (entry.occurredAtMs < session.firstAtMs) session.firstAtMs = entry.occurredAtMs;
            if (entry.occurredAtMs > session.lastAtMs) session.lastAtMs = entry.occurredAtMs;
            session.requests += 1;
            session.tokens += entryTokens;
            session.costUsd += addCost;
          }
        },
      );

      if (scanStatus !== "complete") {
        if (scanStatus === "corrupt") cacheCorruptedDuringRead = true;
        scanIncomplete = true;
      }
    }

    if (unlistedModel) snapshot.reportUnlistedModel();
    if (cacheCorruptedDuringRead) snapshot.reportCorruptCache();

    // Merge attached Host thread titles (for in-memory MappingStore fixtures or live updates).
    const liveTitles = new Map<string, { title: string; updatedAt: string }>();
    for (const record of threadTitles) {
      const ref = record.nativeSessionRef;
      const title = usageSessionTitle(record.title);
      if (record.state !== "ready" || !ref || ref.harnessId !== record.harnessId || !title)
        continue;
      const key = `${record.harnessId}\u0000${ref.nativeSessionId}`;
      const prev = liveTitles.get(key);
      if (!prev || record.updatedAt > prev.updatedAt) {
        liveTitles.set(key, { title, updatedAt: record.updatedAt });
      }
    }

    // By Harness: merge mapping-store-only Harnesses active in this year.
    const byHarnessRows: AnnualReportHarnessRow[] = [...harnessMap.values()].map((acc) => ({
      harness: acc.harness,
      requests: acc.requests,
      tokens: acc.tokens,
      costUsd: acc.costUsd,
      sessions: acc.sessionIds.size,
    }));
    for (const [harness, sessions] of orchestration.mappingHarnessSessions) {
      if (harnessMap.has(harness) || sessions <= 0) continue;
      byHarnessRows.push({
        harness,
        requests: 0,
        tokens: 0,
        costUsd: 0,
        sessions,
        fromMappingOnly: true,
      });
    }
    byHarnessRows.sort(
      (a, b) => b.tokens - a.tokens || b.requests - a.requests || b.sessions - a.sessions,
    );

    totals.totalSessions = byHarnessRows.reduce((sum, row) => sum + row.sessions, 0);
    totals.totalTurns = orchestration.totalTurns;

    // Credits
    const credits: AnnualReportCreditRow[] = [];
    for (const harnessCredits of creditsByHarness.values()) {
      for (const row of harnessCredits.values()) {
        if (row.reportedRequests > 0) credits.push(row);
      }
    }
    credits.sort(
      (left, right) =>
        TEXT_COLLATOR.compare(left.harness, right.harness) ||
        byNullableName(left.model, right.model),
    );

    // Daily & Streaks
    const daily = [...dailyMap.values()].sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : 0,
    );
    const peakDay =
      daily.length > 0
        ? daily.reduce((best, cur) =>
            cur.tokens > best.tokens || (cur.tokens === best.tokens && cur.requests > best.requests)
              ? cur
              : best,
          )
        : null;

    // Monthly
    const monthly: AnnualReportMonthlyRow[] = monthlyMaps.map((map, idx) => ({
      month: idx + 1,
      byHarness: [...map.values()].sort((a, b) => b.tokens - a.tokens || b.requests - a.requests),
    }));

    // Peak hour
    let peakHour: number | null = null;
    let peakHourReq = 0;
    for (const hr of hourly) {
      if (hr.requests > peakHourReq) {
        peakHourReq = hr.requests;
        peakHour = hr.hour;
      }
    }

    // By Model (Top 12 + totalModels)
    const allModels: AnnualReportModelRow[] = [...modelMap.values()]
      .map((acc) => {
        const primaryHarness = topHarnessKey(acc.harnessCounts);
        return {
          model: acc.model,
          ...(primaryHarness ? { harness: primaryHarness } : {}),
          requests: acc.requests,
          tokens: acc.tokens,
          reasoningTokens: acc.reasoningTokens,
          costUsd: acc.costUsd,
          unpricedRequests: acc.unpricedRequests,
        };
      })
      .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);

    // By Project (Top 12 + totalProjects)
    const allProjects: AnnualReportProjectRow[] = [...projectMap.values()]
      .map((acc) => {
        const primaryHarness = topHarnessKey(acc.harnessCounts);
        return {
          project: acc.project,
          requests: acc.requests,
          tokens: acc.tokens,
          costUsd: acc.costUsd,
          ...(primaryHarness ? { topHarness: primaryHarness } : {}),
        };
      })
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || b.requests - a.requests);

    // Top Sessions (Top 8 epic sessions)
    const allSessions: AnnualReportEpicSession[] = [];
    for (const harnessSessions of sessionsByHarness.values()) {
      for (const session of harnessSessions.values()) {
        const key = `${session.harness}\u0000${session.sessionId}`;
        const mapped = orchestration.sessionMetadata.get(key);
        const title =
          liveTitles.get(key)?.title ??
          mapped?.title ??
          (session.title ? usageSessionTitle(session.title) : undefined);
        allSessions.push({
          harness: session.harness,
          sessionId: session.sessionId,
          ...(title ? { title } : {}),
          project: session.project,
          models: [...session.models]
            .sort((a, b) => b[1] - a[1])
            .slice(0, MODELS_PER_SESSION)
            .map(([name]) => name),
          firstAtMs: session.firstAtMs,
          lastAtMs: session.lastAtMs,
          durationMs: Math.max(0, session.lastAtMs - session.firstAtMs),
          requests: session.requests,
          ...(mapped?.turns !== undefined ? { turns: mapped.turns } : {}),
          tokens: session.tokens,
          costUsd: session.costUsd,
          ...(mapped?.contextUsagePercent !== undefined
            ? { contextUsagePercent: mapped.contextUsagePercent }
            : {}),
        });
      }
    }
    const topSessions = allSessions
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || b.durationMs - a.durationMs)
      .slice(0, MAX_TOP_SESSIONS);

    return {
      year,
      from,
      to,
      timeZone: calendar.timeZone,
      availableYears: [...availableYears].sort((a, b) => b - a).slice(0, 32),
      reading: {
        complete: !scanIncomplete && snapshot.reading.refreshed && !snapshot.reading.refreshing,
        sources: snapshot.reading.sources,
        read: snapshot.reading.read,
      },
      failures: snapshot.failures.slice(0, 256),
      ...(modelLabels.length > 0 ? { modelLabels } : {}),
      totals,
      credits: credits.slice(0, MAX_CREDITS_ROWS),
      daily,
      monthly,
      hourly,
      clock: {
        weekdayRequests,
        weekendRequests,
        lateNightRequests,
        earlyMorningRequests,
        peakHour,
        latestNightTime,
        latestNightScore,
      },
      streaks: {
        activeDays: daily.length,
        longestStreak: computeLongestStreak(daily.map((d) => d.date)),
        peakDay,
      },
      byHarness: byHarnessRows.slice(0, 256),
      byModel: allModels.slice(0, MAX_TOP_MODELS),
      totalModels: allModels.length,
      byProject: allProjects.slice(0, MAX_TOP_PROJECTS),
      totalProjects: allProjects.length,
      topSessions,
      performance: orchestration.performance,
      collaboration: orchestration.collaboration,
    };
  }

  /** Fast check used by the first-entry invitation prompt to avoid popping for empty years. */
  async hasDataForYear(
    year: number,
    timeZone?: string,
  ): Promise<{ hasData: boolean; pending: boolean }> {
    const calendar = createAnnualReportCalendar(timeZone);
    const snapshot = await this.#usageStatistics.prepareSnapshot({ waitForRefresh: true });
    const yearOfMs = (ms: number) => calendar.at(ms).year;
    const startOfLocalYearMs = (y: number) => calendar.startOfYearMs(y);

    let scanIncomplete = false;
    for (const [, entrySource] of snapshot.caches) {
      const yearScan = collectHarnessOccurredYears(
        entrySource.filePath,
        entrySource.cache,
        yearOfMs,
        startOfLocalYearMs,
      );
      if (yearScan.years.has(year)) {
        return { hasData: true, pending: false };
      }
      if (yearScan.status !== "complete") scanIncomplete = true;
    }

    const pending = scanIncomplete || !snapshot.reading.refreshed || snapshot.reading.refreshing;
    if (pending) {
      return { hasData: false, pending: true };
    }

    const orchestration = await readAnnualOrchestrationAndPerformance({
      dataDirectory: this.#dataDirectory,
      mappingStoreDirectory: this.#mappingStoreDirectory,
      year,
      calendar,
      diagnose: this.#diagnose,
    });
    let mappingSessions = 0;
    for (const count of orchestration.mappingHarnessSessions.values()) {
      mappingSessions += count;
    }
    const hasOrchestration =
      mappingSessions >= MIN_ORCHESTRATION_SESSIONS_FOR_PROMPT ||
      orchestration.collaboration.handoffsTotal > 0 ||
      orchestration.collaboration.delegationsTotal > 0 ||
      orchestration.collaboration.groupRoomsActive > 0 ||
      orchestration.collaboration.scheduleRunsTotal > 0;
    return { hasData: hasOrchestration, pending: false };
  }
}
