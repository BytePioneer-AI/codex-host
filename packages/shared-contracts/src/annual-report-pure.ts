import type {
  AnnualReportCreditRow,
  AnnualReportDailyRow,
  AnnualReportEpicSession,
  AnnualReportHandoffPair,
  AnnualReportHarnessRow,
  AnnualReportMachineShare,
  AnnualReportModelRow,
  AnnualReportMonthlyRow,
  AnnualReportProjectRow,
  AnnualReportResult,
} from "./annual-report.js";

export type AnnualReportProfileId =
  | "U0_empty"
  | "U1_multi_agent"
  | "U2_single_harness"
  | "U3_credits_unpriced"
  | "U4_deep_reasoning"
  | "U5_automation_peer"
  | "U6_light_newcomer";

export type AnnualReportCurrencyMode = "usd" | "credits" | "tokens" | "requests";

export type AnnualReportArchetypeId =
  | "multi_agent_orchestrator"
  | "group_director"
  | "cross_harness_relay"
  | "unattended_automator"
  | "cache_alchemist"
  | "deep_thinker"
  | "midnight_architect"
  | "early_bird_coder"
  | "credits_actuary"
  | "single_harness_craftsman"
  | "new_voyager";

export interface AnnualReportVisibility {
  readonly showComputePage: boolean;
  readonly showFiveBuckets: boolean;
  readonly showUsd: boolean;
  readonly showCacheSavedUsd: boolean;
  readonly showCacheHitRate: boolean;
  readonly showCredits: boolean;
  readonly showPerformance: boolean;
  readonly showCalendarPage: boolean;
  readonly showClock: boolean;
  readonly showLatestNightTime: boolean;
  readonly showMigrationPage: boolean;
  readonly showMultiHarnessMigration: boolean;
  readonly showModels: boolean;
  readonly showProjects: boolean;
  readonly showEpicSessions: boolean;
  readonly showReasoningSpotlight: boolean;
  readonly showCollaborationPage: boolean;
  readonly showHandoffs: boolean;
  readonly showGroupChats: boolean;
  readonly showDelegations: boolean;
  readonly showSchedules: boolean;
  readonly showTopRole: boolean;
  readonly showUiCards: boolean;
  readonly showMachines: boolean;
}

export interface AnnualReportClassification {
  readonly profile: AnnualReportProfileId;
  readonly currencyMode: AnnualReportCurrencyMode;
  readonly primaryArchetype: AnnualReportArchetypeId;
  readonly secondaryArchetypes: readonly AnnualReportArchetypeId[];
  readonly totalTokens: number;
  readonly cacheHitRatePercent: number | null;
  readonly reasoningRatioPercent: number | null;
  readonly lateNightRatioPercent: number;
  readonly earlyMorningRatioPercent: number;
  readonly weekendRatioPercent: number;
  readonly usdCoverageRatio: number;
  readonly activeHarnessesCount: number;
  readonly visibility: AnnualReportVisibility;
}

export function annualTotalTokens(totals: AnnualReportResult["totals"]): number {
  return totals.inputTokens + totals.outputTokens;
}

export function annualCacheHitRate(totals: AnnualReportResult["totals"]): number | null {
  if (totals.cacheHitInputTokens <= 0) return null;
  return (totals.cacheHitCachedInputTokens / totals.cacheHitInputTokens) * 100;
}

export function annualReasoningRatio(totals: AnnualReportResult["totals"]): number | null {
  if (totals.outputTokens <= 0 || totals.reasoningOutputTokens <= 0) return null;
  return Math.min(100, (totals.reasoningOutputTokens / totals.outputTokens) * 100);
}

/**
 * Deterministic profile, display-currency, archetype, and section-visibility classifier.
 * Never fabricates USD amounts, empty charts, or unsupported badges.
 */
export function classifyAnnualReport(report: AnnualReportResult): AnnualReportClassification {
  const {
    totals,
    credits,
    streaks,
    clock,
    byHarness,
    byModel,
    byProject,
    topSessions,
    performance,
    collaboration,
  } = report;
  const totalTokens = annualTotalTokens(totals);
  const hasAnyData =
    totals.requests > 0 || totals.totalSessions > 0 || totalTokens > 0 || credits.length > 0;
  const cacheHitRatePercent = annualCacheHitRate(totals);
  const reasoningRatioPercent = annualReasoningRatio(totals);

  const meteredRequests = Math.max(0, totals.requests - totals.unmeteredRequests);
  const usdCoverageRatio = totals.requests > 0 ? totals.pricedRequests / totals.requests : 0;
  const hasMeaningfulUsd = totals.costUsd > 0 && usdCoverageRatio >= 0.5;
  const hasCredits = credits.some((row) => row.credits > 0 || row.reportedRequests > 0);
  const hasTokens = totalTokens > 0 && meteredRequests > 0;

  let currencyMode: AnnualReportCurrencyMode = "requests";
  if (hasMeaningfulUsd) currencyMode = "usd";
  else if (hasCredits && !hasTokens) currencyMode = "credits";
  else if (hasCredits && !hasMeaningfulUsd) currencyMode = "credits";
  else if (hasTokens) currencyMode = "tokens";

  const totalClockRequests = clock.weekdayRequests + clock.weekendRequests;
  const lateNightRatioPercent =
    totalClockRequests > 0 ? (clock.lateNightRequests / totalClockRequests) * 100 : 0;
  const earlyMorningRatioPercent =
    totalClockRequests > 0 ? (clock.earlyMorningRequests / totalClockRequests) * 100 : 0;
  const weekendRatioPercent =
    totalClockRequests > 0 ? (clock.weekendRequests / totalClockRequests) * 100 : 0;

  const harnessMetric = (row: AnnualReportHarnessRow): number =>
    hasTokens ? row.tokens || row.requests : row.requests || row.sessions;
  const sortedHarnesses = [...byHarness].sort((a, b) => harnessMetric(b) - harnessMetric(a));
  const harnessSum = sortedHarnesses.reduce((acc, r) => acc + harnessMetric(r), 0);
  const topHarnessShare =
    harnessSum > 0 && sortedHarnesses[0] ? harnessMetric(sortedHarnesses[0]) / harnessSum : 0;
  const significantHarnesses = sortedHarnesses.filter(
    (row) => harnessSum > 0 && harnessMetric(row) / harnessSum >= 0.08,
  );
  const activeHarnessesCount = sortedHarnesses.length;

  const hasHandoffs = collaboration.handoffsTotal > 0;
  const hasGroupChats = collaboration.groupRoomsActive > 0 && collaboration.groupAgentMessages > 0;
  const hasDelegations =
    collaboration.delegationsTotal > 0 ||
    collaboration.forksTotal > 0 ||
    collaboration.sideChatsTotal > 0 ||
    collaboration.subagentsTotal > 0;
  const hasSchedules = collaboration.scheduleRunsTotal > 0;
  const hasTopRole = collaboration.topRole !== null;
  const hasUiCards = collaboration.uiCardsTotal > 0;
  const activeMachines = (report.machines ?? []).filter((m) => m.requests > 0 || m.tokens > 0);
  const showMachines = activeMachines.length >= 2;

  const hasAnyCollaboration =
    hasHandoffs ||
    hasGroupChats ||
    hasDelegations ||
    hasSchedules ||
    hasTopRole ||
    hasUiCards ||
    showMachines;

  const isLightNewcomer =
    hasAnyData && streaks.activeDays < 14 && totals.totalSessions < 15 && totals.requests < 200;
  const isDeepReasoning =
    (reasoningRatioPercent !== null && reasoningRatioPercent >= 30) ||
    (performance.maxContextUsagePercent !== null && performance.maxContextUsagePercent >= 85);
  const isAutomationOrPeer = collaboration.scheduleRunsTotal >= 10 || showMachines;
  const isSingleHarness = activeHarnessesCount <= 1 || topHarnessShare >= 0.9;

  let profile: AnnualReportProfileId;
  if (!hasAnyData) {
    profile = "U0_empty";
  } else if (isLightNewcomer) {
    profile = "U6_light_newcomer";
  } else if (!hasMeaningfulUsd && (hasCredits || totals.unpricedRequests > totals.pricedRequests)) {
    profile = "U3_credits_unpriced";
  } else if (isSingleHarness && !hasAnyCollaboration) {
    profile = "U2_single_harness";
  } else if (isDeepReasoning && !hasAnyCollaboration && activeHarnessesCount <= 2) {
    profile = "U4_deep_reasoning";
  } else if (isAutomationOrPeer && significantHarnesses.length < 3) {
    profile = "U5_automation_peer";
  } else {
    profile = "U1_multi_agent";
  }

  // Deterministic archetype ranking (primary + up to 2 secondary badges).
  const matched: AnnualReportArchetypeId[] = [];
  if (profile === "U0_empty" || profile === "U6_light_newcomer") {
    matched.push("new_voyager");
  }
  if (significantHarnesses.length >= 3) {
    matched.push("multi_agent_orchestrator");
  }
  if (collaboration.groupAgentMessages >= 30 && collaboration.groupMaxHops >= 4) {
    matched.push("group_director");
  }
  if (collaboration.handoffsTotal >= 10) {
    matched.push("cross_harness_relay");
  }
  if (collaboration.scheduleSucceededRuns >= 20 || collaboration.scheduleNightRuns >= 10) {
    matched.push("unattended_automator");
  }
  if (cacheHitRatePercent !== null && cacheHitRatePercent >= 85 && totals.requests >= 500) {
    matched.push("cache_alchemist");
  }
  if (reasoningRatioPercent !== null && reasoningRatioPercent >= 35) {
    matched.push("deep_thinker");
  }
  if (lateNightRatioPercent >= 25 && totalClockRequests >= 50) {
    matched.push("midnight_architect");
  }
  if (earlyMorningRatioPercent >= 25 && totalClockRequests >= 50) {
    matched.push("early_bird_coder");
  }
  if (profile === "U3_credits_unpriced" && hasCredits) {
    matched.push("credits_actuary");
  }
  if (isSingleHarness && streaks.activeDays >= 14) {
    matched.push("single_harness_craftsman");
  }
  if (matched.length === 0) {
    matched.push(
      activeHarnessesCount >= 2 ? "multi_agent_orchestrator" : "single_harness_craftsman",
    );
  }

  const [primaryArchetype, ...restArchetypes] = matched as [
    AnnualReportArchetypeId,
    ...AnnualReportArchetypeId[],
  ];

  const showPerformance =
    performance.peakTps !== null ||
    performance.avgTtftMs !== null ||
    performance.maxContextUsagePercent !== null;

  const visibility: AnnualReportVisibility = {
    showComputePage: hasAnyData,
    showFiveBuckets: hasTokens,
    showUsd: hasMeaningfulUsd,
    showCacheSavedUsd: hasMeaningfulUsd && totals.cacheSavedUsd >= 0.5,
    showCacheHitRate: cacheHitRatePercent !== null,
    showCredits: hasCredits,
    showPerformance,
    showCalendarPage: streaks.activeDays >= 3,
    showClock: totalClockRequests >= 10,
    showLatestNightTime: clock.latestNightTime !== null,
    showMigrationPage: streaks.activeDays >= 7 || byModel.length > 0 || byProject.length > 0,
    showMultiHarnessMigration: activeHarnessesCount >= 2,
    showModels: byModel.length > 0,
    showProjects: byProject.length > 0,
    showEpicSessions: topSessions.length > 0,
    showReasoningSpotlight:
      reasoningRatioPercent !== null &&
      reasoningRatioPercent >= 20 &&
      totals.reasoningOutputTokens > 0,
    showCollaborationPage: hasAnyCollaboration,
    showHandoffs: hasHandoffs,
    showGroupChats: hasGroupChats,
    showDelegations: hasDelegations,
    showSchedules: hasSchedules,
    showTopRole: hasTopRole,
    showUiCards: hasUiCards,
    showMachines,
  };

  return {
    profile,
    currencyMode,
    primaryArchetype,
    secondaryArchetypes: restArchetypes.slice(0, 2),
    totalTokens,
    cacheHitRatePercent,
    reasoningRatioPercent,
    lateNightRatioPercent,
    earlyMorningRatioPercent,
    weekendRatioPercent,
    usdCoverageRatio,
    activeHarnessesCount,
    visibility,
  };
}

export interface HostAnnualReportEntry {
  readonly hostId: string;
  readonly label: string;
  readonly result: AnnualReportResult;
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

/**
 * Merges annual reports across multiple Peer Hub machines while preserving per-machine share.
 * Native credits stay scoped per (harness, model) and are never converted to USD.
 */
export function mergeAnnualReports(entries: readonly HostAnnualReportEntry[]): AnnualReportResult {
  if (entries.length === 0) {
    throw new Error("Cannot merge an empty list of annual reports");
  }
  if (entries.length === 1) {
    const only = entries[0]!;
    return {
      ...only.result,
      machines: [
        {
          hostId: only.hostId,
          label: only.label,
          requests: only.result.totals.requests,
          tokens: annualTotalTokens(only.result.totals),
          costUsd: only.result.totals.costUsd,
        },
      ],
    };
  }

  const base = entries[0]!.result;
  const years = new Set<number>();
  const failures: AnnualReportResult["failures"] = [];
  const modelLabelsMap = new Map<string, { harness: string; model: string; label: string }>();

  const totals: AnnualReportResult["totals"] = {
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

  const reading = { complete: true, sources: 0, read: 0 };
  const creditsMap = new Map<string, AnnualReportCreditRow>();
  const dailyMap = new Map<string, AnnualReportDailyRow>();
  const monthlyMap = new Map<
    number,
    Map<string, { harness: string; requests: number; tokens: number; costUsd: number }>
  >();
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, requests: 0, tokens: 0 }));
  const harnessMap = new Map<string, AnnualReportHarnessRow>();
  const modelMap = new Map<string, AnnualReportModelRow>();
  const projectMap = new Map<string, AnnualReportProjectRow>();
  const sessions: AnnualReportEpicSession[] = [];
  const handoffPairs = new Map<string, AnnualReportHandoffPair>();
  const machines: AnnualReportMachineShare[] = [];

  let weekdayRequests = 0;
  let weekendRequests = 0;
  let lateNightRequests = 0;
  let earlyMorningRequests = 0;
  let latestNightTime: string | null = null;
  let latestNightScore: number | null = null;

  let peakTps: number | null = null;
  let tpsOutputTokensSum = 0;
  let tpsDurationMsSum = 0;
  let ttftSumMs = 0;
  let ttftSamples = 0;
  let maxContextUsagePercent: number | null = null;
  let maxContextUsedTokens: number | null = null;
  let maxContextWindowTokens: number | null = null;
  let measuredSessions = 0;

  let handoffsTotal = 0;
  let delegationsTotal = 0;
  let maxDelegationTreeSize = 0;
  let forksTotal = 0;
  let sideChatsTotal = 0;
  let subagentsTotal = 0;
  let groupRoomsActive = 0;
  let groupAgentMessages = 0;
  let groupMaxHops = 0;
  let groupTopSpeaker: AnnualReportResult["collaboration"]["groupTopSpeaker"] = null;
  let scheduleRunsTotal = 0;
  let scheduleSucceededRuns = 0;
  let scheduleNightRuns = 0;
  let topRole: AnnualReportResult["collaboration"]["topRole"] = null;
  let uiCardsTotal = 0;
  let uiCardsSubmitted = 0;

  for (const { hostId, label, result } of entries) {
    for (const y of result.availableYears) years.add(y);
    reading.complete = reading.complete && result.reading.complete;
    reading.sources += result.reading.sources;
    reading.read += result.reading.read;
    failures.push(...result.failures);

    for (const ml of result.modelLabels ?? []) {
      const k = `${ml.harness}\0${ml.model}`;
      if (!modelLabelsMap.has(k)) modelLabelsMap.set(k, ml);
    }

    const t = result.totals;
    totals.requests += t.requests;
    totals.inputTokens += t.inputTokens;
    totals.cachedInputTokens += t.cachedInputTokens;
    totals.cacheWriteInputTokens += t.cacheWriteInputTokens;
    totals.cacheWrite1hInputTokens += t.cacheWrite1hInputTokens;
    totals.cacheKnownInputTokens += t.cacheKnownInputTokens;
    totals.cacheHitCachedInputTokens += t.cacheHitCachedInputTokens;
    totals.cacheHitInputTokens += t.cacheHitInputTokens;
    totals.outputTokens += t.outputTokens;
    totals.reasoningOutputTokens += t.reasoningOutputTokens;
    totals.costUsd += t.costUsd;
    totals.cacheSavedUsd += t.cacheSavedUsd;
    totals.pricedRequests += t.pricedRequests;
    totals.unpricedRequests += t.unpricedRequests;
    totals.unmeteredRequests += t.unmeteredRequests;
    totals.totalSessions += t.totalSessions;
    totals.totalTurns += t.totalTurns;

    machines.push({
      hostId,
      label,
      requests: t.requests,
      tokens: annualTotalTokens(t),
      costUsd: t.costUsd,
    });

    for (const row of result.credits) {
      const key = `${row.harness}\0${row.model ?? ""}`;
      const existing = creditsMap.get(key);
      if (existing) {
        existing.credits += row.credits;
        existing.reportedRequests += row.reportedRequests;
        existing.requests += row.requests;
      } else {
        creditsMap.set(key, { ...row });
      }
    }

    for (const d of result.daily) {
      const existing = dailyMap.get(d.date);
      if (existing) {
        existing.requests += d.requests;
        existing.tokens += d.tokens;
        existing.costUsd += d.costUsd;
      } else {
        dailyMap.set(d.date, { ...d });
      }
    }

    for (const m of result.monthly) {
      let bucket = monthlyMap.get(m.month);
      if (!bucket) {
        bucket = new Map();
        monthlyMap.set(m.month, bucket);
      }
      for (const h of m.byHarness) {
        const prev = bucket.get(h.harness);
        if (prev) {
          prev.requests += h.requests;
          prev.tokens += h.tokens;
          prev.costUsd += h.costUsd;
        } else {
          bucket.set(h.harness, { ...h });
        }
      }
    }

    for (const hr of result.hourly) {
      const target = hourly[hr.hour];
      if (target) {
        target.requests += hr.requests;
        target.tokens += hr.tokens;
      }
    }

    weekdayRequests += result.clock.weekdayRequests;
    weekendRequests += result.clock.weekendRequests;
    lateNightRequests += result.clock.lateNightRequests;
    earlyMorningRequests += result.clock.earlyMorningRequests;
    if (
      result.clock.latestNightScore !== null &&
      result.clock.latestNightTime !== null &&
      (latestNightScore === null || result.clock.latestNightScore > latestNightScore)
    ) {
      latestNightScore = result.clock.latestNightScore;
      latestNightTime = result.clock.latestNightTime;
    }

    for (const h of result.byHarness) {
      const prev = harnessMap.get(h.harness);
      if (prev) {
        prev.requests += h.requests;
        prev.tokens += h.tokens;
        prev.costUsd += h.costUsd;
        prev.sessions += h.sessions;
        if (!h.fromMappingOnly) prev.fromMappingOnly = false;
      } else {
        harnessMap.set(h.harness, { ...h });
      }
    }

    for (const m of result.byModel) {
      const prev = modelMap.get(m.model);
      if (prev) {
        prev.requests += m.requests;
        prev.tokens += m.tokens;
        prev.reasoningTokens += m.reasoningTokens;
        prev.costUsd += m.costUsd;
        prev.unpricedRequests += m.unpricedRequests;
      } else {
        modelMap.set(m.model, { ...m });
      }
    }

    for (const p of result.byProject) {
      const prev = projectMap.get(p.project);
      if (prev) {
        prev.requests += p.requests;
        prev.tokens += p.tokens;
        prev.costUsd += p.costUsd;
      } else {
        projectMap.set(p.project, { ...p });
      }
    }

    sessions.push(...result.topSessions);

    const perf = result.performance;
    if (perf.peakTps !== null && (peakTps === null || perf.peakTps > peakTps)) {
      peakTps = perf.peakTps;
    }
    tpsOutputTokensSum += perf.tpsOutputTokensSum;
    tpsDurationMsSum += perf.tpsDurationMsSum;
    ttftSumMs += perf.ttftSumMs;
    ttftSamples += perf.ttftSamples;
    if (
      perf.maxContextUsagePercent !== null &&
      (maxContextUsagePercent === null || perf.maxContextUsagePercent > maxContextUsagePercent)
    ) {
      maxContextUsagePercent = perf.maxContextUsagePercent;
      maxContextUsedTokens = perf.maxContextUsedTokens;
      maxContextWindowTokens = perf.maxContextWindowTokens;
    }
    measuredSessions += perf.measuredSessions;

    const c = result.collaboration;
    handoffsTotal += c.handoffsTotal;
    for (const pair of c.topHandoffPairs) {
      const pk = `${pair.sourceHarness}\0${pair.targetHarness}`;
      const prev = handoffPairs.get(pk);
      if (prev) prev.count += pair.count;
      else handoffPairs.set(pk, { ...pair });
    }
    delegationsTotal += c.delegationsTotal;
    if (c.maxDelegationTreeSize > maxDelegationTreeSize) {
      maxDelegationTreeSize = c.maxDelegationTreeSize;
    }
    forksTotal += c.forksTotal;
    sideChatsTotal += c.sideChatsTotal;
    subagentsTotal += c.subagentsTotal;
    groupRoomsActive += c.groupRoomsActive;
    groupAgentMessages += c.groupAgentMessages;
    if (c.groupMaxHops > groupMaxHops) groupMaxHops = c.groupMaxHops;
    if (
      c.groupTopSpeaker &&
      (!groupTopSpeaker || c.groupTopSpeaker.messages > groupTopSpeaker.messages)
    ) {
      groupTopSpeaker = c.groupTopSpeaker;
    }
    scheduleRunsTotal += c.scheduleRunsTotal;
    scheduleSucceededRuns += c.scheduleSucceededRuns;
    scheduleNightRuns += c.scheduleNightRuns;
    if (c.topRole && (!topRole || c.topRole.count > topRole.count)) {
      topRole = c.topRole;
    }
    uiCardsTotal += c.uiCardsTotal;
    uiCardsSubmitted += c.uiCardsSubmitted;
  }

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

  let peakHour: number | null = null;
  let peakHourReq = 0;
  for (const hr of hourly) {
    if (hr.requests > peakHourReq) {
      peakHourReq = hr.requests;
      peakHour = hr.hour;
    }
  }

  const monthly: AnnualReportMonthlyRow[] = Array.from({ length: 12 }, (_, idx) => {
    const month = idx + 1;
    const map = monthlyMap.get(month);
    return {
      month,
      byHarness: map
        ? [...map.values()].sort((a, b) => b.tokens - a.tokens || b.requests - a.requests)
        : [],
    };
  });

  const byHarness = [...harnessMap.values()].sort(
    (a, b) => b.tokens - a.tokens || b.requests - a.requests || b.sessions - a.sessions,
  );
  const allModels = [...modelMap.values()].sort(
    (a, b) => b.tokens - a.tokens || b.requests - a.requests,
  );
  const allProjects = [...projectMap.values()].sort(
    (a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || b.requests - a.requests,
  );
  const topSessions = sessions
    .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || b.durationMs - a.durationMs)
    .slice(0, 8);

  return {
    year: base.year,
    from: base.from,
    to: base.to,
    timeZone: base.timeZone,
    availableYears: [...years].sort((a, b) => b - a),
    reading,
    failures: failures.slice(0, 256),
    ...(modelLabelsMap.size > 0 ? { modelLabels: [...modelLabelsMap.values()] } : {}),
    totals,
    credits: [...creditsMap.values()],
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
    byHarness,
    byModel: allModels.slice(0, 12),
    totalModels: allModels.length,
    byProject: allProjects.slice(0, 12),
    totalProjects: allProjects.length,
    topSessions,
    performance: {
      peakTps,
      avgTps: tpsDurationMsSum > 0 ? (tpsOutputTokensSum * 1000) / tpsDurationMsSum : null,
      tpsOutputTokensSum,
      tpsDurationMsSum,
      avgTtftMs: ttftSamples > 0 ? ttftSumMs / ttftSamples : null,
      ttftSumMs,
      ttftSamples,
      maxContextUsagePercent,
      maxContextUsedTokens,
      maxContextWindowTokens,
      measuredSessions,
    },
    collaboration: {
      handoffsTotal,
      topHandoffPairs: [...handoffPairs.values()].sort((a, b) => b.count - a.count).slice(0, 6),
      delegationsTotal,
      maxDelegationTreeSize,
      forksTotal,
      sideChatsTotal,
      subagentsTotal,
      groupRoomsActive,
      groupAgentMessages,
      groupMaxHops,
      groupTopSpeaker,
      scheduleRunsTotal,
      scheduleSucceededRuns,
      scheduleNightRuns,
      topRole,
      uiCardsTotal,
      uiCardsSubmitted,
    },
    machines: machines.sort((a, b) => b.tokens - a.tokens || b.requests - a.requests),
  };
}
