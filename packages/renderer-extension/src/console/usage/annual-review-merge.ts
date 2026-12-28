import type {
  AnnualReviewArchetype,
  AnnualReviewBusiestDay,
  AnnualReviewCoveredHarness,
  AnnualReviewFailure,
  AnnualReviewHarnessUsage,
  AnnualReviewLongestSession,
  AnnualReviewModelUsage,
  AnnualReviewMonthly,
  AnnualReviewResult,
} from "@codexhost/shared-contracts";

const TOP_MODELS_LIMIT = 12;
const TOP_DELEGATION_PAIRS_LIMIT = 5;
const TOP_ROLES_LIMIT = 5;
const TOP_PROJECTS_LIMIT = 6;
const MAX_FAILURES = 256;
const TEXT_COLLATOR = new Intl.Collator();

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInYear(year: number): number {
  return isLeapYear(year) ? 366 : 365;
}

function daysBetweenInclusive(startDate: string, endDate: string): number {
  const [sy, sm, sd] = startDate.split("-").map(Number);
  const [ey, em, ed] = endDate.split("-").map(Number);
  const startUtc = Date.UTC(sy ?? 1970, (sm ?? 1) - 1, sd ?? 1);
  const endUtc = Date.UTC(ey ?? 1970, (em ?? 1) - 1, ed ?? 1);
  if (!Number.isFinite(startUtc) || !Number.isFinite(endUtc) || endUtc < startUtc) return 1;
  return Math.floor((endUtc - startUtc) / 86_400_000) + 1;
}

function clampRatio(numerator: number, denominator: number): number {
  if (denominator <= 0 || numerator <= 0) return 0;
  return Math.min(1, numerator / denominator);
}

function classifyArchetype(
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

function minNullableNumber(values: readonly (number | null)[]): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (result === null || value < result) result = value;
  }
  return result;
}

function maxNullableNumber(values: readonly (number | null)[]): number | null {
  let result: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (result === null || value > result) result = value;
  }
  return result;
}

function minNullableDate(values: readonly (string | null)[]): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (result === null || value < result) result = value;
  }
  return result;
}

function maxNullableDate(values: readonly (string | null)[]): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (result === null || value > result) result = value;
  }
  return result;
}

function sumNullableCost(values: readonly (number | null)[]): number | null {
  let total = 0;
  let hasAny = false;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    hasAny = true;
  }
  return hasAny ? total : null;
}

function pickWeightedTopKey(
  weights: ReadonlyMap<string, { tokens: number; requests: number }>,
): string | null {
  let bestKey: string | null = null;
  let bestTokens = -1;
  let bestRequests = -1;
  for (const [key, value] of weights) {
    if (
      bestKey === null ||
      value.tokens > bestTokens ||
      (value.tokens === bestTokens &&
        (value.requests > bestRequests ||
          (value.requests === bestRequests && TEXT_COLLATOR.compare(key, bestKey) < 0)))
    ) {
      bestKey = key;
      bestTokens = value.tokens;
      bestRequests = value.requests;
    }
  }
  return bestKey;
}

/** Creates a schema-valid empty annual review report (used when merging zero hosts). */
export function createEmptyAnnualReviewResult(
  year = new Date().getFullYear(),
  generatedAtMs = Date.now(),
): AnnualReviewResult {
  const safeYear = Math.min(2100, Math.max(2000, Math.trunc(year)));
  return {
    year: safeYear,
    availableYears: [],
    generatedAtMs: Math.max(0, Math.trunc(generatedAtMs)),
    coverage: {
      coveredHarnesses: [],
      earliestRecordedAtMs: null,
      latestRecordedAtMs: null,
      partialDataNotice: false,
      failures: [],
    },
    activity: {
      firstSeenAtMs: null,
      yearFirstActiveDate: null,
      yearLastActiveDate: null,
      activeDays: 0,
      longestStreakDays: 0,
      longestStreakRange: null,
      busiestDay: null,
      monthly: Array.from({ length: 12 }, (_, index) => ({
        month: index + 1,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        costUsd: null,
        topHarness: null,
        topModel: null,
      })),
    },
    rhythm: {
      hourlyByWeekday: Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0)),
      hourlyTotals: Array.from({ length: 24 }, () => 0),
      weekdayTotals: Array.from({ length: 7 }, () => 0),
      peakHour: null,
      peakWeekday: null,
      lateNightRequests: 0,
      lateNightShare: 0,
      archetype: "quiet",
    },
    usage: {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: null,
      cacheHitRate: null,
      estimatedCacheSavingsUsd: null,
      byHarness: [],
      byModel: [],
    },
    collaboration: {
      externalThreads: 0,
      totalTurns: 0,
      delegatedSubsessions: 0,
      topDelegationPairs: [],
      subagentTokenShare: null,
      groupRooms: 0,
      groupTurns: 0,
      topRoles: [],
      topProjects: [],
      longestSession: null,
      installedExtensionsCount: 0,
      customRolesCount: 0,
    },
  };
}

/**
 * Merges annual review reports from multiple online Hosts into a single machine-wide view.
 * Sums additive usage, heatmap, and collaboration counters, recomputes all shares, rankings,
 * and rhythm archetype, and preserves schema invariants even when given an empty list.
 */
export function mergeAnnualReviews(reports: readonly AnnualReviewResult[]): AnnualReviewResult {
  const [first] = reports;
  if (first === undefined) return createEmptyAnnualReviewResult();
  if (reports.length === 1) return first;

  const year = first.year;
  const maxYearDays = daysInYear(year);
  const availableYears = [...new Set(reports.flatMap((report) => report.availableYears))].sort(
    (a, b) => b - a,
  );
  const generatedAtMs = reports.reduce(
    (latest, report) => Math.max(latest, report.generatedAtMs),
    0,
  );

  // Coverage
  const coveredMap = new Map<string, AnnualReviewCoveredHarness>();
  for (const report of reports) {
    for (const item of report.coverage.coveredHarnesses) {
      const existing = coveredMap.get(item.id);
      if (!existing) {
        coveredMap.set(item.id, { ...item });
      } else {
        existing.hasData = existing.hasData || item.hasData;
        if (existing.name === existing.id && item.name !== item.id) {
          existing.name = item.name;
        }
      }
    }
  }
  const coveredHarnesses = [...coveredMap.values()].sort(
    (left, right) =>
      Number(right.hasData) - Number(left.hasData) || TEXT_COLLATOR.compare(left.id, right.id),
  );

  const seenFailures = new Set<string>();
  const failures: AnnualReviewFailure[] = [];
  for (const report of reports) {
    for (const failure of report.coverage.failures) {
      const key = `${failure.harness}\u0000${failure.message}`;
      if (seenFailures.has(key)) continue;
      seenFailures.add(key);
      failures.push({ ...failure });
      if (failures.length >= MAX_FAILURES) break;
    }
    if (failures.length >= MAX_FAILURES) break;
  }

  // Activity
  const firstSeenAtMs = minNullableNumber(reports.map((report) => report.activity.firstSeenAtMs));
  const yearFirstActiveDate = minNullableDate(
    reports.map((report) => report.activity.yearFirstActiveDate),
  );
  const yearLastActiveDate = maxNullableDate(
    reports.map((report) => report.activity.yearLastActiveDate),
  );
  const sumActiveDays = reports.reduce((total, report) => total + report.activity.activeDays, 0);
  const maxSingleActiveDays = reports.reduce(
    (max, report) => Math.max(max, report.activity.activeDays),
    0,
  );
  const activeSpanDays =
    yearFirstActiveDate !== null && yearLastActiveDate !== null
      ? daysBetweenInclusive(yearFirstActiveDate, yearLastActiveDate)
      : maxYearDays;
  const mergedActiveDays = Math.max(
    maxSingleActiveDays,
    Math.min(maxYearDays, activeSpanDays, sumActiveDays),
  );

  let longestStreakDays = 0;
  let longestStreakRange: AnnualReviewResult["activity"]["longestStreakRange"] = null;
  for (const report of reports) {
    const candidateDays = report.activity.longestStreakDays;
    const candidateRange = report.activity.longestStreakRange;
    if (
      candidateDays > longestStreakDays ||
      (candidateDays === longestStreakDays &&
        candidateDays > 0 &&
        candidateRange !== null &&
        (longestStreakRange === null || candidateRange.start < longestStreakRange.start))
    ) {
      longestStreakDays = candidateDays;
      longestStreakRange = candidateRange ? { ...candidateRange } : null;
    }
  }

  const busiestByDate = new Map<
    string,
    { date: string; requests: number; totalTokens: number; costUsd: number; hasCost: boolean }
  >();
  for (const report of reports) {
    const day = report.activity.busiestDay;
    if (!day) continue;
    const existing = busiestByDate.get(day.date);
    if (!existing) {
      busiestByDate.set(day.date, {
        date: day.date,
        requests: day.requests,
        totalTokens: day.totalTokens,
        costUsd: day.costUsd ?? 0,
        hasCost: day.costUsd !== null,
      });
    } else {
      existing.requests += day.requests;
      existing.totalTokens += day.totalTokens;
      if (day.costUsd !== null) {
        existing.costUsd += day.costUsd;
        existing.hasCost = true;
      }
    }
  }
  let busiestDay: AnnualReviewBusiestDay | null = null;
  for (const candidate of busiestByDate.values()) {
    if (
      busiestDay === null ||
      candidate.totalTokens > busiestDay.totalTokens ||
      (candidate.totalTokens === busiestDay.totalTokens &&
        (candidate.requests > busiestDay.requests ||
          (candidate.requests === busiestDay.requests && candidate.date < busiestDay.date)))
    ) {
      busiestDay = {
        date: candidate.date,
        requests: candidate.requests,
        totalTokens: candidate.totalTokens,
        costUsd: candidate.hasCost ? candidate.costUsd : null,
      };
    }
  }

  const monthly: AnnualReviewMonthly[] = Array.from({ length: 12 }, (_, index) => {
    const month = index + 1;
    let requests = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let hasCost = false;
    const harnessWeights = new Map<string, { tokens: number; requests: number }>();
    const modelWeights = new Map<string, { tokens: number; requests: number }>();

    for (const report of reports) {
      const item = report.activity.monthly[index];
      if (!item) continue;
      requests += item.requests;
      inputTokens += item.inputTokens;
      outputTokens += item.outputTokens;
      cacheReadTokens += item.cacheReadTokens;
      cacheWriteTokens += item.cacheWriteTokens;
      totalTokens += item.totalTokens;
      if (item.costUsd !== null) {
        costUsd += item.costUsd;
        hasCost = true;
      }
      if (item.topHarness !== null) {
        const current = harnessWeights.get(item.topHarness) ?? { tokens: 0, requests: 0 };
        current.tokens += item.totalTokens;
        current.requests += item.requests;
        harnessWeights.set(item.topHarness, current);
      }
      if (item.topModel !== null) {
        const current = modelWeights.get(item.topModel) ?? { tokens: 0, requests: 0 };
        current.tokens += item.totalTokens;
        current.requests += item.requests;
        modelWeights.set(item.topModel, current);
      }
    }

    return {
      month,
      requests,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd: hasCost ? costUsd : null,
      topHarness: pickWeightedTopKey(harnessWeights),
      topModel: pickWeightedTopKey(modelWeights),
    };
  });

  // Rhythm
  const hourlyByWeekday: number[][] = Array.from({ length: 7 }, () =>
    Array.from({ length: 24 }, () => 0),
  );
  const hourlyTotals: number[] = Array.from({ length: 24 }, () => 0);
  const weekdayTotals: number[] = Array.from({ length: 7 }, () => 0);
  let totalRhythmRequests = 0;
  for (const report of reports) {
    for (let w = 0; w < 7; w += 1) {
      const row = report.rhythm.hourlyByWeekday[w];
      if (!row) continue;
      for (let h = 0; h < 24; h += 1) {
        const count = row[h] ?? 0;
        hourlyByWeekday[w]![h]! += count;
        hourlyTotals[h]! += count;
        weekdayTotals[w]! += count;
        totalRhythmRequests += count;
      }
    }
  }
  let peakHour: number | null = null;
  let peakHourCount = 0;
  for (let h = 0; h < 24; h += 1) {
    if (hourlyTotals[h]! > peakHourCount) {
      peakHourCount = hourlyTotals[h]!;
      peakHour = h;
    }
  }
  let peakWeekday: number | null = null;
  let peakWeekdayCount = 0;
  for (let w = 0; w < 7; w += 1) {
    if (weekdayTotals[w]! > peakWeekdayCount) {
      peakWeekdayCount = weekdayTotals[w]!;
      peakWeekday = w;
    }
  }
  let lateNightRequests = 0;
  for (let h = 0; h < 5; h += 1) lateNightRequests += hourlyTotals[h]!;

  // Usage totals
  const totalRequests = reports.reduce((total, report) => total + report.usage.requests, 0);
  const totalInputTokens = reports.reduce((total, report) => total + report.usage.inputTokens, 0);
  const totalOutputTokens = reports.reduce((total, report) => total + report.usage.outputTokens, 0);
  const totalCacheReadTokens = reports.reduce(
    (total, report) => total + report.usage.cacheReadTokens,
    0,
  );
  const totalCacheWriteTokens = reports.reduce(
    (total, report) => total + report.usage.cacheWriteTokens,
    0,
  );
  const totalTokens = reports.reduce((total, report) => total + report.usage.totalTokens, 0);
  const totalCostUsd = sumNullableCost(reports.map((report) => report.usage.costUsd));
  const estimatedCacheSavingsUsd = sumNullableCost(
    reports.map((report) => report.usage.estimatedCacheSavingsUsd),
  );

  let weightedCacheRead = 0;
  let weightedCacheKnownInput = 0;
  let hasCacheHitRate = false;
  for (const report of reports) {
    const rate = report.usage.cacheHitRate;
    if (rate === null || report.usage.inputTokens <= 0) continue;
    hasCacheHitRate = true;
    const knownInput =
      rate > 0
        ? Math.min(report.usage.inputTokens, report.usage.cacheReadTokens / rate)
        : report.usage.inputTokens;
    weightedCacheRead += report.usage.cacheReadTokens;
    weightedCacheKnownInput += knownInput;
  }
  const cacheHitRate =
    hasCacheHitRate && weightedCacheKnownInput > 0
      ? clampRatio(weightedCacheRead, weightedCacheKnownInput)
      : null;

  // byHarness
  interface HarnessMergeAcc {
    harness: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    costUsd: number;
    hasCost: boolean;
    activeDaysSum: number;
    maxActiveDays: number;
    firstActiveMonth: number | null;
    modelWeights: Map<string, { tokens: number; requests: number }>;
  }
  const harnessMap = new Map<string, HarnessMergeAcc>();
  for (const report of reports) {
    for (const item of report.usage.byHarness) {
      let acc = harnessMap.get(item.harness);
      if (!acc) {
        acc = {
          harness: item.harness,
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          hasCost: false,
          activeDaysSum: 0,
          maxActiveDays: 0,
          firstActiveMonth: null,
          modelWeights: new Map(),
        };
        harnessMap.set(item.harness, acc);
      }
      acc.requests += item.requests;
      acc.inputTokens += item.inputTokens;
      acc.outputTokens += item.outputTokens;
      acc.cacheReadTokens += item.cacheReadTokens;
      acc.cacheWriteTokens += item.cacheWriteTokens;
      acc.totalTokens += item.totalTokens;
      if (item.costUsd !== null) {
        acc.costUsd += item.costUsd;
        acc.hasCost = true;
      }
      acc.activeDaysSum += item.activeDays;
      acc.maxActiveDays = Math.max(acc.maxActiveDays, item.activeDays);
      if (
        item.firstActiveMonth !== null &&
        (acc.firstActiveMonth === null || item.firstActiveMonth < acc.firstActiveMonth)
      ) {
        acc.firstActiveMonth = item.firstActiveMonth;
      }
      if (item.topModel !== null) {
        const w = acc.modelWeights.get(item.topModel) ?? { tokens: 0, requests: 0 };
        w.tokens += item.totalTokens;
        w.requests += item.requests;
        acc.modelWeights.set(item.topModel, w);
      }
    }
  }
  const byHarness: AnnualReviewHarnessUsage[] = [...harnessMap.values()]
    .map((acc) => ({
      harness: acc.harness,
      requests: acc.requests,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      totalTokens: acc.totalTokens,
      costUsd: acc.hasCost ? acc.costUsd : null,
      activeDays: Math.max(
        acc.maxActiveDays,
        Math.min(mergedActiveDays > 0 ? mergedActiveDays : maxYearDays, acc.activeDaysSum),
      ),
      topModel: pickWeightedTopKey(acc.modelWeights),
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

  // byModel
  interface ModelMergeAcc {
    model: string;
    label: string;
    requests: number;
    totalTokens: number;
    costUsd: number;
    hasCost: boolean;
    harnessWeights: Map<string, { tokens: number; requests: number }>;
  }
  const modelMap = new Map<string, ModelMergeAcc>();
  for (const report of reports) {
    for (const item of report.usage.byModel) {
      let acc = modelMap.get(item.model);
      if (!acc) {
        acc = {
          model: item.model,
          label: item.label,
          requests: 0,
          totalTokens: 0,
          costUsd: 0,
          hasCost: false,
          harnessWeights: new Map(),
        };
        modelMap.set(item.model, acc);
      } else if (acc.label === acc.model && item.label !== item.model) {
        acc.label = item.label;
      }
      acc.requests += item.requests;
      acc.totalTokens += item.totalTokens;
      if (item.costUsd !== null) {
        acc.costUsd += item.costUsd;
        acc.hasCost = true;
      }
      if (item.harness !== null) {
        const w = acc.harnessWeights.get(item.harness) ?? { tokens: 0, requests: 0 };
        w.tokens += item.totalTokens;
        w.requests += item.requests;
        acc.harnessWeights.set(item.harness, w);
      }
    }
  }
  const byModel: AnnualReviewModelUsage[] = [...modelMap.values()]
    .map((acc) => ({
      model: acc.model,
      label: acc.label,
      harness: pickWeightedTopKey(acc.harnessWeights),
      requests: acc.requests,
      totalTokens: acc.totalTokens,
      costUsd: acc.hasCost ? acc.costUsd : null,
      shareOfTokens: clampRatio(acc.totalTokens, totalTokens),
    }))
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens ||
        right.requests - left.requests ||
        TEXT_COLLATOR.compare(left.model, right.model),
    )
    .slice(0, TOP_MODELS_LIMIT);

  // Collaboration
  const delegationPairMap = new Map<
    string,
    { fromHarness: string; toHarness: string; count: number }
  >();
  const roleMap = new Map<
    string,
    { slug: string; name: string; avatar: string | null; count: number }
  >();
  const projectMap = new Map<
    string,
    {
      name: string;
      activeDaysSum: number;
      maxActiveDays: number;
      sessions: number;
      totalTokens: number;
      costUsd: number;
      hasCost: boolean;
    }
  >();

  let externalThreads = 0;
  let totalTurns = 0;
  let delegatedSubsessions = 0;
  let groupRooms = 0;
  let groupTurns = 0;
  let installedExtensionsCount = 0;
  let customRolesCount = 0;
  let longestSession: AnnualReviewLongestSession | null = null;
  let estimatedSubagentTokens = 0;
  let hasSubagentShare = false;

  for (const report of reports) {
    const collab = report.collaboration;
    externalThreads += collab.externalThreads;
    totalTurns += collab.totalTurns;
    delegatedSubsessions += collab.delegatedSubsessions;
    groupRooms += collab.groupRooms;
    groupTurns += collab.groupTurns;
    installedExtensionsCount += collab.installedExtensionsCount;
    customRolesCount += collab.customRolesCount;

    if (collab.subagentTokenShare !== null && report.usage.totalTokens > 0) {
      hasSubagentShare = true;
      estimatedSubagentTokens += collab.subagentTokenShare * report.usage.totalTokens;
    }

    for (const pair of collab.topDelegationPairs) {
      const key = `${pair.fromHarness}\u0000${pair.toHarness}`;
      const existing = delegationPairMap.get(key);
      if (existing) {
        existing.count += pair.count;
      } else {
        delegationPairMap.set(key, { ...pair });
      }
    }

    for (const role of collab.topRoles) {
      const existing = roleMap.get(role.slug);
      if (existing) {
        existing.count += role.count;
        if (existing.avatar === null && role.avatar !== null) existing.avatar = role.avatar;
      } else {
        roleMap.set(role.slug, { ...role });
      }
    }

    for (const project of collab.topProjects) {
      const existing = projectMap.get(project.name);
      if (existing) {
        existing.activeDaysSum += project.activeDays;
        existing.maxActiveDays = Math.max(existing.maxActiveDays, project.activeDays);
        existing.sessions += project.sessions;
        existing.totalTokens += project.totalTokens;
        if (project.costUsd !== null) {
          existing.costUsd += project.costUsd;
          existing.hasCost = true;
        }
      } else {
        projectMap.set(project.name, {
          name: project.name,
          activeDaysSum: project.activeDays,
          maxActiveDays: project.activeDays,
          sessions: project.sessions,
          totalTokens: project.totalTokens,
          costUsd: project.costUsd ?? 0,
          hasCost: project.costUsd !== null,
        });
      }
    }

    if (collab.longestSession) {
      const candidate = collab.longestSession;
      if (
        longestSession === null ||
        candidate.turns > longestSession.turns ||
        (candidate.turns === longestSession.turns &&
          (candidate.durationMs ?? -1) > (longestSession.durationMs ?? -1))
      ) {
        longestSession = { ...candidate };
      }
    }
  }

  const topDelegationPairs = [...delegationPairMap.values()]
    .sort(
      (left, right) =>
        right.count - left.count ||
        TEXT_COLLATOR.compare(left.fromHarness, right.fromHarness) ||
        TEXT_COLLATOR.compare(left.toHarness, right.toHarness),
    )
    .slice(0, TOP_DELEGATION_PAIRS_LIMIT);

  const topRoles = [...roleMap.values()]
    .sort((left, right) => right.count - left.count || TEXT_COLLATOR.compare(left.slug, right.slug))
    .slice(0, TOP_ROLES_LIMIT);

  const topProjects = [...projectMap.values()]
    .map((project) => ({
      name: project.name,
      activeDays: Math.max(project.maxActiveDays, Math.min(maxYearDays, project.activeDaysSum)),
      sessions: project.sessions,
      totalTokens: project.totalTokens,
      costUsd: project.hasCost ? project.costUsd : null,
    }))
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens ||
        right.sessions - left.sessions ||
        right.activeDays - left.activeDays ||
        TEXT_COLLATOR.compare(left.name, right.name),
    )
    .slice(0, TOP_PROJECTS_LIMIT);

  return {
    year,
    availableYears,
    generatedAtMs,
    coverage: {
      coveredHarnesses,
      earliestRecordedAtMs: minNullableNumber(
        reports.map((report) => report.coverage.earliestRecordedAtMs),
      ),
      latestRecordedAtMs: maxNullableNumber(
        reports.map((report) => report.coverage.latestRecordedAtMs),
      ),
      partialDataNotice: reports.some((report) => report.coverage.partialDataNotice),
      failures,
    },
    activity: {
      firstSeenAtMs,
      yearFirstActiveDate,
      yearLastActiveDate,
      activeDays: mergedActiveDays,
      longestStreakDays,
      longestStreakRange,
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
      lateNightShare: clampRatio(lateNightRequests, totalRhythmRequests),
      archetype: classifyArchetype(hourlyTotals, totalRhythmRequests, peakHour),
    },
    usage: {
      requests: totalRequests,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens: totalCacheReadTokens,
      cacheWriteTokens: totalCacheWriteTokens,
      totalTokens,
      costUsd: totalCostUsd,
      cacheHitRate,
      estimatedCacheSavingsUsd,
      byHarness,
      byModel,
    },
    collaboration: {
      externalThreads,
      totalTurns,
      delegatedSubsessions,
      topDelegationPairs,
      subagentTokenShare:
        hasSubagentShare && totalTokens > 0
          ? clampRatio(estimatedSubagentTokens, totalTokens)
          : null,
      groupRooms,
      groupTurns,
      topRoles,
      topProjects,
      longestSession,
      installedExtensionsCount,
      customRolesCount,
    },
  };
}
