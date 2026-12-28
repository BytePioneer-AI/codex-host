import type { AnnualReviewResult } from "@codexhost/shared-contracts";

import type { AnnualReviewMessages } from "./annual-review-messages.js";
import { count as formatCompactCount, fill, money, percent } from "./usage/format.js";

/** Fixed CVD-safe categorical colors matching `--usage-series-1..5` for DOM and Canvas parity. */
export const ANNUAL_SERIES_CSS_VARS = [
  "var(--usage-series-1)",
  "var(--usage-series-2)",
  "var(--usage-series-3)",
  "var(--usage-series-4)",
  "var(--usage-series-5)",
] as const;

export const ANNUAL_SERIES_OTHER_VAR = "var(--usage-series-other)";

export const ANNUAL_SERIES_HEX_DARK = [
  "#4c9aff",
  "#eb7344",
  "#26bd87",
  "#e6a71c",
  "#df6897",
  "#7b7c84",
] as const;

export const ANNUAL_SERIES_HEX_LIGHT = [
  "#1e6ed0",
  "#d95b26",
  "#159467",
  "#c68600",
  "#c94d7e",
  "#8c8d94",
] as const;

export interface AnnualReviewPrivacyOptions {
  hideProjectNames: boolean;
  hideCost: boolean;
  hideSessionTitles: boolean;
}

export type AnnualReviewPosterTheme = "dark" | "light";

export interface AnnualReviewPosterAgentRow {
  readonly id: string;
  readonly name: string;
  readonly share: number;
  readonly shareText: string;
  readonly tokensText: string;
  readonly colorIndex: number;
}

export interface AnnualReviewPosterMetric {
  readonly label: string;
  readonly value: string;
  readonly sub?: string;
}

export interface AnnualReviewPosterHighlight {
  readonly label: string;
  readonly value: string;
  readonly detail?: string;
}

/**
 * Fully sanitized view model shared 1:1 by the Chapter 5 DOM preview and the offline 2x Canvas
 * PNG renderer. When privacy flags are enabled, redacted strings are excluded from this model so
 * neither preview DOM nor Canvas output can ever contain them.
 */
export interface AnnualReviewPosterModel {
  readonly year: number;
  readonly eyebrow: string;
  readonly machineTag: string;
  readonly scopeLabel: string | null;
  readonly archetypeTitle: string;
  readonly headline: string;
  readonly dateSpan: string | null;
  readonly metrics: readonly AnnualReviewPosterMetric[];
  readonly cacheSavedBadge: string | null;
  readonly topAgentsTitle: string;
  readonly agents: readonly AnnualReviewPosterAgentRow[];
  readonly monthlyTitle: string;
  readonly monthlyValues: readonly number[];
  readonly monthlyPeakIndex: number;
  readonly highlights: readonly AnnualReviewPosterHighlight[];
  readonly footerNote: string;
}

const integerFormatters = new Map<string, Intl.NumberFormat>();

export function isChineseLocale(locale: string): boolean {
  return /^zh(?:-|$)/iu.test(locale);
}

export function formatExactInt(value: number, locale: string): string {
  let fmt = integerFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    integerFormatters.set(locale, fmt);
  }
  return fmt.format(Math.max(0, Math.round(value)));
}

/** Hero token count (e.g. `1.28 亿` / `45.2M`). */
export function formatAnnualTokens(value: number, locale: string): string {
  return formatCompactCount(Math.max(0, value), locale);
}

/** Formats USD or returns null when unpriced. */
export function formatOptionalCost(value: number | null): string | null {
  if (value === null || !Number.isFinite(value)) return null;
  return money(value);
}

export function formatMonthShort(month: number, locale: string): string {
  const safe = Math.min(12, Math.max(1, Math.trunc(month)));
  if (isChineseLocale(locale)) return `${safe}月`;
  try {
    return new Intl.DateTimeFormat(locale, { month: "short" }).format(new Date(2026, safe - 1, 15));
  } catch {
    return String(safe);
  }
}

export function formatMonthLong(month: number, locale: string): string {
  const safe = Math.min(12, Math.max(1, Math.trunc(month)));
  if (isChineseLocale(locale)) return `${safe} 月`;
  try {
    return new Intl.DateTimeFormat(locale, { month: "long" }).format(new Date(2026, safe - 1, 15));
  } catch {
    return String(safe);
  }
}

export function formatMonthDay(isoDate: string, locale: string): string {
  const parts = isoDate.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return isoDate;
  if (isChineseLocale(locale)) return `${month}月${day}日`;
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    }).format(new Date(year, month - 1, day, 12));
  } catch {
    return isoDate.slice(5);
  }
}

export function formatLocalDate(isoDate: string, locale: string): string {
  const parts = isoDate.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return isoDate;
  if (isChineseLocale(locale)) return `${year}年${month}月${day}日`;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(new Date(year, month - 1, day, 12));
  } catch {
    return isoDate;
  }
}

export function formatTimestampDate(ms: number, locale: string): string {
  try {
    const date = new Date(ms);
    if (isChineseLocale(locale)) {
      return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
    }
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(date);
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function formatHourRange(hour: number): string {
  const safe = ((Math.trunc(hour) % 24) + 24) % 24;
  const next = (safe + 1) % 24;
  return `${String(safe).padStart(2, "0")}:00–${String(next).padStart(2, "0")}:00`;
}

export function formatHourClock(hour: number): string {
  const safe = ((Math.trunc(hour) % 24) + 24) % 24;
  return `${String(safe).padStart(2, "0")}:00`;
}

/** Weekday label for `0 = Sunday .. 6 = Saturday` (matches `hourlyByWeekday` contract). */
export function formatWeekdayShort(weekday: number, locale: string): string {
  const safe = ((Math.trunc(weekday) % 7) + 7) % 7;
  try {
    // 2026-10-04 is Sunday.
    return new Intl.DateTimeFormat(locale, { weekday: "short" }).format(
      new Date(2026, 9, 4 + safe, 12),
    );
  } catch {
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][safe] ?? "";
  }
}

export function formatWeekdayLong(weekday: number, locale: string): string {
  const safe = ((Math.trunc(weekday) % 7) + 7) % 7;
  try {
    return new Intl.DateTimeFormat(locale, { weekday: "long" }).format(
      new Date(2026, 9, 4 + safe, 12),
    );
  } catch {
    return formatWeekdayShort(safe, locale);
  }
}

export function formatDurationMs(durationMs: number | null, locale: string): string | null {
  if (durationMs === null || !(durationMs > 0)) return null;
  const totalMinutes = Math.max(1, Math.round(durationMs / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (isChineseLocale(locale)) {
    if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
    return `${minutes} 分钟`;
  }
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function buildCoveredNameLookup(
  data: AnnualReviewResult,
  extraNames?: ReadonlyMap<string, string>,
): (id: string) => string {
  const map = new Map<string, string>();
  if (extraNames) {
    for (const [id, name] of extraNames) {
      if (name) map.set(id, name);
    }
  }
  for (const item of data.coverage.coveredHarnesses) {
    if (item.name && (!map.has(item.id) || map.get(item.id) === item.id)) {
      map.set(item.id, item.name);
    }
  }
  return (id: string) => map.get(id) ?? id;
}

export function hasAnnualReviewData(data: AnnualReviewResult): boolean {
  return (
    data.usage.requests > 0 ||
    data.usage.totalTokens > 0 ||
    data.activity.activeDays > 0 ||
    data.collaboration.externalThreads > 0
  );
}

export function hasMultiAgentCollaboration(data: AnnualReviewResult): boolean {
  const c = data.collaboration;
  return (
    c.delegatedSubsessions > 0 ||
    c.topDelegationPairs.length > 0 ||
    c.groupRooms > 0 ||
    c.topRoles.length > 0 ||
    (c.subagentTokenShare !== null && c.subagentTokenShare > 0)
  );
}

export function seriesCssVar(index: number): string {
  return ANNUAL_SERIES_CSS_VARS[index] ?? ANNUAL_SERIES_OTHER_VAR;
}

export function buildAnnualReviewPosterModel(input: {
  readonly data: AnnualReviewResult;
  readonly messages: AnnualReviewMessages;
  readonly locale: string;
  readonly privacy: AnnualReviewPrivacyOptions;
  readonly scopeLabel: string | null;
  readonly harnessName: (id: string) => string;
}): AnnualReviewPosterModel {
  const { data, messages, locale, privacy, scopeLabel, harnessName } = input;
  const poster = messages.poster;
  const archetype = messages.rhythm.archetypes[data.rhythm.archetype];

  const dateSpan =
    data.activity.yearFirstActiveDate && data.activity.yearLastActiveDate
      ? `${data.activity.yearFirstActiveDate} — ${data.activity.yearLastActiveDate}`
      : null;

  const costText = !privacy.hideCost ? formatOptionalCost(data.usage.costUsd) : null;
  const cacheHitText = data.usage.cacheHitRate !== null ? percent(data.usage.cacheHitRate) : "—";
  const cacheSavedText =
    !privacy.hideCost &&
    data.usage.estimatedCacheSavingsUsd !== null &&
    data.usage.estimatedCacheSavingsUsd > 0
      ? formatOptionalCost(data.usage.estimatedCacheSavingsUsd)
      : null;

  const metrics: AnnualReviewPosterMetric[] = [
    {
      label: poster.posterTokens,
      value: formatAnnualTokens(data.usage.totalTokens, locale),
      sub: fill(messages.compute.requestsCount, {
        count: formatExactInt(data.usage.requests, locale),
      }),
    },
    {
      label: poster.posterActiveDays,
      value: fill(poster.posterDaysUnit, {
        days: formatExactInt(data.activity.activeDays, locale),
      }),
      ...(data.rhythm.peakHour !== null
        ? { sub: `${messages.rhythm.peakHour} ${formatHourClock(data.rhythm.peakHour)}` }
        : {}),
    },
    costText !== null
      ? {
          label: poster.posterCost,
          value: costText,
          ...(data.usage.cacheHitRate !== null
            ? { sub: `${poster.posterCacheHit} ${cacheHitText}` }
            : {}),
        }
      : {
          label: poster.posterCacheHit,
          value: cacheHitText,
          ...(data.usage.cacheReadTokens > 0
            ? {
                sub: fill(messages.compute.cacheReadVolume, {
                  tokens: formatAnnualTokens(data.usage.cacheReadTokens, locale),
                }),
              }
            : {}),
        },
    {
      label: poster.posterStreak,
      value: fill(poster.posterDaysUnit, {
        days: formatExactInt(data.activity.longestStreakDays, locale),
      }),
      ...(data.activity.longestStreakRange
        ? {
            sub: `${data.activity.longestStreakRange.start.slice(5)} – ${data.activity.longestStreakRange.end.slice(5)}`,
          }
        : {}),
    },
  ];

  const topAgents = data.usage.byHarness.slice(0, 4).map((item, index) => ({
    id: item.harness,
    name: harnessName(item.harness),
    share: item.shareOfTokens,
    shareText: percent(item.shareOfTokens),
    tokensText: formatAnnualTokens(item.totalTokens, locale),
    colorIndex: Math.min(index, ANNUAL_SERIES_HEX_DARK.length - 1),
  }));

  const monthlyValues = data.activity.monthly.map((m) => m.totalTokens);
  let monthlyPeakIndex = -1;
  let peakVal = 0;
  monthlyValues.forEach((val, idx) => {
    if (val > peakVal) {
      peakVal = val;
      monthlyPeakIndex = idx;
    }
  });

  const highlights: AnnualReviewPosterHighlight[] = [];
  const topProject = data.collaboration.topProjects[0];
  if (topProject && !privacy.hideProjectNames) {
    highlights.push({
      label: poster.posterTopProject,
      value: topProject.name,
      detail: `${formatAnnualTokens(topProject.totalTokens, locale)} · ${fill(
        poster.posterDaysUnit,
        {
          days: formatExactInt(topProject.activeDays, locale),
        },
      )}`,
    });
  }

  const marathon = data.collaboration.longestSession;
  if (marathon && marathon.turns > 0) {
    const dur = formatDurationMs(marathon.durationMs, locale);
    const turnsText = fill(poster.posterTurnsUnit, {
      turns: formatExactInt(marathon.turns, locale),
    });
    if (!privacy.hideSessionTitles && marathon.title) {
      highlights.push({
        label: poster.posterMarathon,
        value: marathon.title,
        detail: [harnessName(marathon.harness), turnsText].join(" · "),
      });
    } else {
      highlights.push({
        label: poster.posterMarathon,
        value: [harnessName(marathon.harness), turnsText].join(" · "),
        ...(dur ? { detail: dur } : {}),
      });
    }
  }

  if (data.collaboration.delegatedSubsessions > 0) {
    const pair = data.collaboration.topDelegationPairs[0];
    highlights.push({
      label: poster.posterDelegations,
      value: formatExactInt(data.collaboration.delegatedSubsessions, locale),
      ...(pair
        ? { detail: `${harnessName(pair.fromHarness)} -> ${harnessName(pair.toHarness)}` }
        : {}),
    });
  }

  return {
    year: data.year,
    eyebrow: poster.posterEyebrow,
    machineTag: poster.posterMachineTag,
    scopeLabel,
    archetypeTitle: archetype.title,
    headline: fill(messages.cover.headline, { year: data.year }),
    dateSpan,
    metrics,
    cacheSavedBadge: cacheSavedText
      ? fill(poster.posterCacheSavedBadge, { amount: cacheSavedText })
      : null,
    topAgentsTitle: poster.posterTopAgents,
    agents: topAgents,
    monthlyTitle: poster.posterMonthly,
    monthlyValues,
    monthlyPeakIndex,
    highlights: highlights.slice(0, 3),
    footerNote: poster.posterFooterNote,
  };
}

export function annualReviewPosterFileName(year: number): string {
  const safeYear = Math.min(2100, Math.max(2000, Math.trunc(year)));
  return `codexhost-annual-review-${safeYear}.png`;
}
