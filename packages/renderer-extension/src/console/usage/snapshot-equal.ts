import type {
  UsageStatisticsResult,
  UsageStatisticsSession,
  UsageStatisticsSubagent,
  UsageStatisticsTotals,
} from "@codexhost/shared-contracts";

function sameTotals(left: UsageStatisticsTotals, right: UsageStatisticsTotals): boolean {
  return (
    left.requests === right.requests &&
    left.inputTokens === right.inputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.cacheWriteInputTokens === right.cacheWriteInputTokens &&
    left.cacheKnownInputTokens === right.cacheKnownInputTokens &&
    left.cacheHitCachedInputTokens === right.cacheHitCachedInputTokens &&
    left.cacheHitInputTokens === right.cacheHitInputTokens &&
    left.outputTokens === right.outputTokens &&
    left.reasoningOutputTokens === right.reasoningOutputTokens &&
    left.costUsd === right.costUsd &&
    left.unpricedRequests === right.unpricedRequests &&
    left.unmeteredRequests === right.unmeteredRequests
  );
}

function sameArray<T>(
  left: readonly T[] | undefined,
  right: readonly T[] | undefined,
  equal: (a: T, b: T) => boolean,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (!equal(left[index]!, right[index]!)) return false;
  }
  return true;
}

function sameSubagent(left: UsageStatisticsSubagent, right: UsageStatisticsSubagent): boolean {
  return (
    left.harness === right.harness &&
    left.sessionId === right.sessionId &&
    left.parentSessionId === right.parentSessionId &&
    left.depth === right.depth &&
    left.project === right.project &&
    left.title === right.title &&
    left.firstAtMs === right.firstAtMs &&
    left.lastAtMs === right.lastAtMs &&
    left.incomplete === right.incomplete &&
    sameTotals(left, right) &&
    sameArray(left.models, right.models, (a, b) => a === b)
  );
}

function sameSession(left: UsageStatisticsSession, right: UsageStatisticsSession): boolean {
  return (
    left.harness === right.harness &&
    left.sessionId === right.sessionId &&
    left.project === right.project &&
    left.title === right.title &&
    left.firstAtMs === right.firstAtMs &&
    left.lastAtMs === right.lastAtMs &&
    left.subagentCount === right.subagentCount &&
    left.subagentIncomplete === right.subagentIncomplete &&
    left.missingSubagentCount === right.missingSubagentCount &&
    (left.selfTotals === right.selfTotals ||
      (left.selfTotals !== undefined &&
        right.selfTotals !== undefined &&
        sameTotals(left.selfTotals, right.selfTotals))) &&
    sameArray(left.subagents, right.subagents, sameSubagent) &&
    sameTotals(left, right) &&
    sameArray(left.models, right.models, (a, b) => a === b)
  );
}

export function sameUsageReading(
  left: UsageStatisticsResult["reading"],
  right: UsageStatisticsResult["reading"],
): boolean {
  return (
    left.complete === right.complete && left.sources === right.sources && left.read === right.read
  );
}

export function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return sameArray(left, right, (a, b) => a === b);
}

export function sameHostFailures(
  left: readonly { hostId: string; message: string }[],
  right: readonly { hostId: string; message: string }[],
): boolean {
  return sameArray(left, right, (a, b) => a.hostId === b.hostId && a.message === b.message);
}

/**
 * Compares all rendered figures, facets, options and Harness failures between two results,
 * ignoring `reading` progress so polling updates that only advance progress can refresh notices
 * without rebuilding charts or tables.
 */
export function sameUsageData(left: UsageStatisticsResult, right: UsageStatisticsResult): boolean {
  if (left === right) return true;
  return (
    left.range === right.range &&
    left.from === right.from &&
    left.to === right.to &&
    left.filters.harness === right.filters.harness &&
    left.filters.model === right.filters.model &&
    left.filters.unknownModel === right.filters.unknownModel &&
    left.filters.project === right.filters.project &&
    left.filters.unknownProject === right.filters.unknownProject &&
    left.filters.date === right.filters.date &&
    left.filters.includeSubagents === right.filters.includeSubagents &&
    sameTotals(left.totals, right.totals) &&
    sameArray(
      left.failures,
      right.failures,
      (a, b) => a.harness === b.harness && a.message === b.message,
    ) &&
    sameArray(left.options.harnesses, right.options.harnesses, (a, b) => a === b) &&
    sameArray(left.options.models, right.options.models, (a, b) => a === b) &&
    sameArray(left.options.projects, right.options.projects, (a, b) => a === b) &&
    sameArray(
      left.modelLabels,
      right.modelLabels,
      (a, b) => a.harness === b.harness && a.model === b.model && a.label === b.label,
    ) &&
    sameArray(
      left.credits,
      right.credits,
      (a, b) =>
        a.harness === b.harness &&
        a.model === b.model &&
        a.credits === b.credits &&
        a.reportedRequests === b.reportedRequests &&
        a.requests === b.requests,
    ) &&
    sameArray(
      left.daily,
      right.daily,
      (a, b) => a.date === b.date && a.harness === b.harness && sameTotals(a, b),
    ) &&
    sameArray(
      left.hourly,
      right.hourly,
      (a, b) => a.weekday === b.weekday && a.hour === b.hour && sameTotals(a, b),
    ) &&
    sameArray(
      left.byHarness,
      right.byHarness,
      (a, b) => a.harness === b.harness && sameTotals(a, b),
    ) &&
    sameArray(
      left.byModel,
      right.byModel,
      (a, b) =>
        a.model === b.model &&
        a.harnessPricedRequests === b.harnessPricedRequests &&
        sameTotals(a, b),
    ) &&
    sameArray(
      left.byProject,
      right.byProject,
      (a, b) => a.project === b.project && sameTotals(a, b),
    ) &&
    sameArray(left.sessions, right.sessions, sameSession) &&
    sameArray(left.recentSessions, right.recentSessions, sameSession)
  );
}
