import {
  annualTotalTokens,
  type AnnualReportArchetypeId,
  type AnnualReportClassification,
  type AnnualReportCreditRow,
  type AnnualReportDailyRow,
  type AnnualReportResult,
} from "@codexhost/shared-contracts";

import type { ConsoleMessages } from "../messages.js";
import { fill } from "../usage/format.js";

export type AnnualReportMessages = ConsoleMessages["usageStatistics"]["annualReport"];
export type AnnualReportTheme = "day" | "night";

export interface AnnualReportPrivacy {
  readonly hideCost: boolean;
  readonly maskNames: boolean;
}

export type AnnualReportPageId =
  | "empty"
  | "ticket"
  | "partners"
  | "compute"
  | "light-partner"
  | "calendar"
  | "migration"
  | "reasoning"
  | "group-chat"
  | "collaboration"
  | "poster";

export interface AnnualReportFormatContext {
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: AnnualReportMessages;
  readonly harnessName: (id: string) => string;
  readonly modelName: (model: string, harness?: string) => string;
  readonly projectName: (path: string) => string;
}

/** Fixed vintage scrapbook palette shared by DOM charts and Canvas 2D export. */
export const SCRAPBOOK_HARNESS_COLORS = [
  "#2f67a3",
  "#df7438",
  "#389b8b",
  "#8c6bb8",
  "#d2a03c",
] as const;

export const SCRAPBOOK_BUCKET_COLORS = {
  cacheRead: "#3b76b8",
  cacheWrite: "#3da191",
  input: "#e47d3d",
  output: "#926ec4",
  reasoning: "#dfb03a",
} as const;

const intFormatters = new Map<string, Intl.NumberFormat>();
const creditFormatters = new Map<string, Intl.NumberFormat>();

export function isChineseLocale(locale: string): boolean {
  return /^zh(?:-|$)/iu.test(locale);
}

export function formatAnnualInteger(value: number, locale: string): string {
  let formatter = intFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    intFormatters.set(locale, formatter);
  }
  return formatter.format(Math.round(value));
}

/** Compact scrapbook token count: `14.8 亿` / `6,420 万` in Chinese, `1.48B` / `64.2M` in English. */
export function formatAnnualTokens(value: number, locale: string): string {
  const abs = Math.abs(value);
  if (isChineseLocale(locale)) {
    if (abs < 10_000) return formatAnnualInteger(value, locale);
    if (abs >= 100_000_000) {
      const scaled = value / 100_000_000;
      return `${Number(scaled.toFixed(abs >= 1_000_000_000 ? 1 : 2))} 亿`;
    }
    const wan = value / 10_000;
    if (abs >= 1_000_000) return `${formatAnnualInteger(Math.round(wan), locale)} 万`;
    return `${Number(wan.toFixed(1))} 万`;
  }
  if (abs < 1_000) return formatAnnualInteger(value, locale);
  if (abs < 1_000_000) return `${Number((value / 1_000).toFixed(1))}K`;
  if (abs < 1_000_000_000)
    return `${Number((value / 1_000_000).toFixed(abs >= 100_000_000 ? 1 : 2))}M`;
  return `${Number((value / 1_000_000_000).toFixed(2))}B`;
}

/** Formatted USD amount; callers must gate with `canDisplayUsd` before showing in UI or PNG. */
export function formatAnnualUsd(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 100) {
    return `$${new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(value))}`;
  }
  if (abs >= 10) {
    return `$${Number(value.toFixed(1))}`;
  }
  return `$${Number(value.toFixed(2))}`;
}

export function formatAnnualPercent(percentValue: number, decimals = 1): string {
  if (!(percentValue > 0)) return "0%";
  if (percentValue < 0.1) return "<0.1%";
  if (decimals === 0 || percentValue >= 99.95) return `${Math.round(percentValue)}%`;
  return `${Number(percentValue.toFixed(decimals))}%`;
}

export function formatAnnualDuration(ms: number, locale: string): string {
  const totalMinutes = Math.max(1, Math.round(ms / 60_000));
  if (totalMinutes < 60) {
    return isChineseLocale(locale) ? `${totalMinutes} 分钟` : `${totalMinutes}m`;
  }
  const hours = ms / 3_600_000;
  const rounded = Number(hours.toFixed(1));
  return isChineseLocale(locale) ? `${rounded} 小时` : `${rounded}h`;
}

export function formatAnnualTtft(ms: number, locale: string): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  const seconds = Number((ms / 1_000).toFixed(1));
  return isChineseLocale(locale) ? `${seconds} 秒` : `${seconds}s`;
}

export function formatAnnualDate(isoDate: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(isoDate);
  if (!match) return isoDate;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (isChineseLocale(locale)) {
    return `${month} 月 ${day} 日`;
  }
  const date = new Date(Date.UTC(Number(match[1]), month - 1, day, 12));
  try {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(date);
  } catch {
    return isoDate;
  }
}

export function formatAnnualNightClock(hhmm: string, locale: string): string {
  if (!isChineseLocale(locale)) return hhmm;
  const hour = Number(hhmm.slice(0, 2));
  if (hour >= 0 && hour < 5) return `凌晨 ${hhmm}`;
  if (hour >= 23) return `深夜 ${hhmm}`;
  return hhmm;
}

export function formatAnnualCredits(amount: number, locale: string): string {
  let formatter = creditFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
    creditFormatters.set(locale, formatter);
  }
  return formatter.format(amount);
}

/** True only when the report has meaningful USD pricing AND the user did not hide costs. */
export function canDisplayUsd(
  classification: AnnualReportClassification,
  privacy: AnnualReportPrivacy,
): boolean {
  return classification.visibility.showUsd && !privacy.hideCost;
}

export function canDisplayCacheSavedUsd(
  classification: AnnualReportClassification,
  privacy: AnnualReportPrivacy,
): boolean {
  return classification.visibility.showCacheSavedUsd && !privacy.hideCost;
}

/** Picks the footer copy that matches the active privacy toggles. */
export function resolvePrivacyFooter(
  privacy: AnnualReportPrivacy,
  messages: AnnualReportMessages,
): string {
  if (privacy.hideCost && privacy.maskNames) return messages.privacyFooter;
  if (privacy.hideCost) return messages.privacyFooterCostOnly;
  return messages.privacyFooterNamesOnly;
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

function maskTokenMiddle(segment: string): string {
  const chars = Array.from(segment.trim());
  const len = chars.length;
  if (len === 0) return "";
  if (len === 1) return "*";
  if (len === 2) return `${chars[0]}*`;
  if (len === 3) return `${chars[0]}*${chars[2]}`;
  if (len === 4) return `${chars[0]}**${chars[3]}`;
  if (len <= 6) return `${chars[0]}***${chars[len - 1]}`;
  return `${chars.slice(0, 2).join("")}***${chars.slice(-2).join("")}`;
}

/**
 * Masks the middle characters of a project, machine, or session name with `*`
 * so privacy-protected shares look unmistakably redacted rather than placeholder text.
 */
export function maskMiddleName(raw: string): string {
  const normalized = raw.replace(/\s+/gu, " ").trim();
  if (!normalized) return "";
  if (normalized.includes("/") && !normalized.includes(" ")) {
    const parts = normalized.split("/").filter((part) => part.length > 0);
    if (parts.length >= 2) {
      return parts.map((part) => maskTokenMiddle(part)).join("/");
    }
  }
  return maskTokenMiddle(normalized);
}

export function displayProjectLabel(
  rawProject: string,
  index: number,
  privacy: AnnualReportPrivacy,
  ctx: AnnualReportFormatContext,
): string {
  const resolved = ctx.projectName(rawProject);
  if (privacy.maskNames) {
    const masked = maskMiddleName(resolved);
    if (masked) return masked;
    const letter = LETTERS[index] ?? `#${index + 1}`;
    return `${ctx.messages.maskedProjectPrefix} ${letter}`;
  }
  return resolved;
}

function charDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  // CJK, Kana, Hangul, full-width punctuation, and emoji occupy ~2 monospace columns.
  if (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      code >= 0x1f300)
  ) {
    return 2;
  }
  return 1;
}

/** Truncates display text to a compact visual width budget with trailing `...`. */
export function truncateDisplayText(raw: string, maxUnits: number): string {
  const normalized = raw.replace(/\s+/gu, " ").trim();
  if (!normalized || maxUnits <= 0) return "";
  const chars = Array.from(normalized);
  let total = 0;
  for (const ch of chars) total += charDisplayWidth(ch);
  if (total <= maxUnits) return normalized;

  const ellipsis = "...";
  const budget = Math.max(2, maxUnits - ellipsis.length);
  let used = 0;
  let cut = 0;
  for (const ch of chars) {
    const w = charDisplayWidth(ch);
    if (used + w > budget) break;
    used += w;
    cut += 1;
  }
  return `${chars.slice(0, Math.max(1, cut)).join("").trimEnd()}${ellipsis}`;
}

export function displaySessionTitle(
  rawTitle: string | undefined,
  index: number,
  privacy: AnnualReportPrivacy,
  ctx: AnnualReportFormatContext,
  maxUnits = 34,
): string {
  const trimmed = rawTitle?.replace(/\s+/gu, " ").trim();
  if (!trimmed) {
    return `${ctx.messages.maskedSessionPrefix} #${index + 1}`;
  }
  if (privacy.maskNames) {
    return maskMiddleName(trimmed) || `${ctx.messages.maskedSessionPrefix} #${index + 1}`;
  }
  return truncateDisplayText(trimmed, maxUnits);
}

export function displayMachineLabel(
  rawLabel: string,
  index: number,
  privacy: AnnualReportPrivacy,
  ctx: AnnualReportFormatContext,
): string {
  if (privacy.maskNames) {
    return maskMiddleName(rawLabel) || `${ctx.messages.maskedMachinePrefix} #${index + 1}`;
  }
  return rawLabel;
}

export interface FiveBucketEntry {
  readonly key: "cacheRead" | "cacheWrite" | "input" | "output" | "reasoning";
  readonly label: string;
  readonly tokens: number;
  readonly share: number;
  readonly color: string;
}

/** Splits annual totals into the 5 mutually exclusive Token buckets whose sum equals totalTokens. */
export function buildAnnualFiveBuckets(
  totals: AnnualReportResult["totals"],
  messages: AnnualReportMessages,
): readonly FiveBucketEntry[] {
  const cacheRead = Math.max(0, totals.cachedInputTokens);
  const cacheWrite = Math.max(0, totals.cacheWriteInputTokens);
  const uncachedInput = Math.max(0, totals.inputTokens - cacheRead - cacheWrite);
  const reasoning = Math.max(0, Math.min(totals.outputTokens, totals.reasoningOutputTokens));
  const regularOutput = Math.max(0, totals.outputTokens - reasoning);
  const sum = cacheRead + cacheWrite + uncachedInput + regularOutput + reasoning;
  if (sum <= 0) return [];

  const raw: {
    key: FiveBucketEntry["key"];
    label: string;
    tokens: number;
    color: string;
  }[] = [
    {
      key: "cacheRead",
      label: messages.bucketCacheRead,
      tokens: cacheRead,
      color: SCRAPBOOK_BUCKET_COLORS.cacheRead,
    },
    {
      key: "cacheWrite",
      label: messages.bucketCacheWrite,
      tokens: cacheWrite,
      color: SCRAPBOOK_BUCKET_COLORS.cacheWrite,
    },
    {
      key: "input",
      label: messages.bucketInput,
      tokens: uncachedInput,
      color: SCRAPBOOK_BUCKET_COLORS.input,
    },
    {
      key: "output",
      label: messages.bucketOutput,
      tokens: regularOutput,
      color: SCRAPBOOK_BUCKET_COLORS.output,
    },
    {
      key: "reasoning",
      label: messages.bucketReasoning,
      tokens: reasoning,
      color: SCRAPBOOK_BUCKET_COLORS.reasoning,
    },
  ];

  return raw
    .filter((entry) => entry.tokens > 0)
    .map((entry) => ({
      ...entry,
      share: entry.tokens / sum,
    }));
}

export interface GroupedHarnessCredit {
  readonly harness: string;
  readonly label: string;
  readonly credits: number;
  readonly requests: number;
  readonly share: number;
  readonly formatted: string;
}

/** Groups native credits strictly per Harness (never summed across platforms or converted to USD). */
export function groupAnnualCreditsByHarness(
  rows: readonly AnnualReportCreditRow[],
  ctx: AnnualReportFormatContext,
): readonly GroupedHarnessCredit[] {
  const map = new Map<string, { credits: number; requests: number }>();
  for (const row of rows) {
    if (row.credits <= 0 && row.reportedRequests <= 0) continue;
    const prev = map.get(row.harness);
    if (prev) {
      prev.credits += row.credits;
      prev.requests += row.reportedRequests || row.requests;
    } else {
      map.set(row.harness, {
        credits: row.credits,
        requests: row.reportedRequests || row.requests,
      });
    }
  }
  const sorted = [...map.entries()].sort(
    (a, b) => b[1].credits - a[1].credits || b[1].requests - a[1].requests,
  );
  const maxCredits = sorted[0]?.[1].credits ?? 0;
  return sorted.map(([harness, data]) => ({
    harness,
    label: ctx.harnessName(harness),
    credits: data.credits,
    requests: data.requests,
    share: maxCredits > 0 ? data.credits / maxCredits : 0,
    formatted: fill(ctx.messages.creditsUnit, {
      value: formatAnnualCredits(data.credits, ctx.locale),
    }),
  }));
}

export interface ArchetypeDisplay {
  readonly id: AnnualReportArchetypeId;
  readonly title: string;
  readonly subtitle: string;
  readonly reason: string;
}

export function resolveArchetypeDisplay(
  id: AnnualReportArchetypeId,
  report: AnnualReportResult,
  classification: AnnualReportClassification,
  ctx: AnnualReportFormatContext,
): ArchetypeDisplay {
  const copy = ctx.messages.archetypes[id];
  const values: Record<string, string | number> = {
    harnesses: classification.activeHarnessesCount,
    messages: formatAnnualInteger(report.collaboration.groupAgentMessages, ctx.locale),
    hops: report.collaboration.groupMaxHops,
    handoffs: formatAnnualInteger(report.collaboration.handoffsTotal, ctx.locale),
    runs: formatAnnualInteger(
      report.collaboration.scheduleSucceededRuns || report.collaboration.scheduleRunsTotal,
      ctx.locale,
    ),
    night: formatAnnualInteger(report.collaboration.scheduleNightRuns, ctx.locale),
    rate:
      classification.cacheHitRatePercent !== null
        ? formatAnnualPercent(classification.cacheHitRatePercent, 1)
        : "—",
    requests: formatAnnualInteger(report.totals.requests, ctx.locale),
    ratio:
      id === "deep_thinker" && classification.reasoningRatioPercent !== null
        ? formatAnnualPercent(classification.reasoningRatioPercent, 0)
        : id === "early_bird_coder"
          ? formatAnnualPercent(classification.earlyMorningRatioPercent, 0)
          : formatAnnualPercent(classification.lateNightRatioPercent, 0),
    days: formatAnnualInteger(report.streaks.activeDays, ctx.locale),
    nextYear: report.year + 1,
  };
  return {
    id,
    title: copy.title,
    subtitle: fill(copy.subtitle, values),
    reason: fill(copy.reason, values),
  };
}

export function resolveJournalTitle(
  report: AnnualReportResult,
  classification: AnnualReportClassification,
  messages: AnnualReportMessages,
): string {
  const template =
    classification.profile === "U3_credits_unpriced"
      ? messages.creditsTitle
      : classification.profile === "U6_light_newcomer"
        ? messages.lightTitle
        : messages.title;
  return fill(template, { year: report.year });
}

/** Dynamically composes the ordered scrapbook story pages for any of the 7 profiles (U0–U6). */
export function buildAnnualPagePlan(
  report: AnnualReportResult,
  classification: AnnualReportClassification,
): readonly AnnualReportPageId[] {
  const { profile, visibility } = classification;
  if (profile === "U0_empty") return ["empty"];
  if (profile === "U6_light_newcomer") return ["ticket", "light-partner", "poster"];

  const pages: AnnualReportPageId[] = ["ticket"];
  if (report.byHarness.length > 0) pages.push("partners");
  if (visibility.showComputePage) pages.push("compute");
  if (visibility.showCalendarPage) pages.push("calendar");
  if (visibility.showMigrationPage) pages.push("migration");
  if (
    visibility.showReasoningSpotlight ||
    (profile === "U4_deep_reasoning" &&
      visibility.showEpicSessions &&
      report.topSessions.length > 0)
  ) {
    pages.push("reasoning");
  }
  if (visibility.showGroupChats) pages.push("group-chat");
  if (
    visibility.showCollaborationPage &&
    (visibility.showHandoffs ||
      visibility.showDelegations ||
      visibility.showSchedules ||
      visibility.showTopRole ||
      visibility.showUiCards ||
      visibility.showMachines)
  ) {
    pages.push("collaboration");
  }
  pages.push("poster");
  return pages;
}

export interface HeatmapCell {
  readonly date: string;
  readonly week: number;
  readonly dayOfWeek: number;
  readonly level: 0 | 1 | 2 | 3 | 4;
  readonly row: AnnualReportDailyRow | null;
}

export interface HeatmapGrid {
  readonly weeks: number;
  readonly cells: readonly HeatmapCell[];
  readonly monthStarts: readonly { month: number; week: number }[];
}

/** Builds a deterministic 52–53 × 7 calendar year matrix shared by DOM & Canvas 2D export. */
export function buildHeatmapGrid(
  year: number,
  daily: readonly AnnualReportDailyRow[],
): HeatmapGrid {
  const byDate = new Map<string, AnnualReportDailyRow>();
  const intensities: number[] = [];
  for (const row of daily) {
    byDate.set(row.date, row);
    const val = row.tokens > 0 ? row.tokens : row.requests;
    if (val > 0) intensities.push(val);
  }
  intensities.sort((a, b) => a - b);
  const q1 = intensities[Math.floor(intensities.length * 0.25)] ?? 0;
  const q2 = intensities[Math.floor(intensities.length * 0.5)] ?? 0;
  const q3 = intensities[Math.floor(intensities.length * 0.78)] ?? 0;

  const jan1 = new Date(Date.UTC(year, 0, 1, 12));
  const dec31 = new Date(Date.UTC(year, 11, 31, 12));
  const startOffset = (jan1.getUTCDay() + 6) % 7; // Monday = 0

  const cells: HeatmapCell[] = [];
  const monthStarts: { month: number; week: number }[] = [];
  const seenMonths = new Set<number>();

  let dayIndex = 0;
  const cursor = new Date(jan1.getTime());
  while (cursor <= dec31) {
    const m = cursor.getUTCMonth();
    const d = cursor.getUTCDate();
    const iso = `${year}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const slot = startOffset + dayIndex;
    const week = Math.floor(slot / 7);
    const dayOfWeek = slot % 7;

    if (!seenMonths.has(m)) {
      seenMonths.add(m);
      monthStarts.push({ month: m, week });
    }

    const row = byDate.get(iso) ?? null;
    const metric = row ? (row.tokens > 0 ? row.tokens : row.requests) : 0;
    let level: 0 | 1 | 2 | 3 | 4 = 0;
    if (metric > 0) {
      if (metric >= q3 && q3 > 0) level = 4;
      else if (metric >= q2 && q2 > 0) level = 3;
      else if (metric >= q1 && q1 > 0) level = 2;
      else level = 1;
    }

    cells.push({ date: iso, week, dayOfWeek, level, row });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    dayIndex += 1;
  }

  const weeks = cells.length > 0 ? (cells.at(-1)?.week ?? 0) + 1 : 53;
  return { weeks, cells, monthStarts };
}

export interface MonthlySeriesItem {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly share: number;
  readonly total: number;
}

export interface MonthlyChartColumn {
  readonly month: number;
  readonly total: number;
  readonly segments: readonly { key: string; color: string; value: number }[];
}

export interface MonthlyChartModel {
  readonly series: readonly MonthlySeriesItem[];
  readonly columns: readonly MonthlyChartColumn[];
  readonly maxTotal: number;
}

/** Builds 12-month stacked Harness series (top 4 + Others) shared by DOM & Canvas 2D export. */
export function buildMonthlyChartModel(
  report: AnnualReportResult,
  harnessName: (id: string) => string,
  otherLabel: string,
): MonthlyChartModel {
  const useTokens = annualTotalTokens(report.totals) > 0;
  const harnessTotals = new Map<string, number>();
  for (const row of report.monthly) {
    for (const bucket of row.byHarness) {
      const value = useTokens ? bucket.tokens || bucket.requests : bucket.requests;
      if (value > 0) {
        harnessTotals.set(bucket.harness, (harnessTotals.get(bucket.harness) ?? 0) + value);
      }
    }
  }
  const ranked = [...harnessTotals.entries()].sort((a, b) => b[1] - a[1]);
  const grandTotal = ranked.reduce((acc, [, v]) => acc + v, 0);
  const topIds = ranked.slice(0, 4).map(([id]) => id);
  const topSet = new Set(topIds);
  const hasOthers = ranked.length > 4;

  const series: MonthlySeriesItem[] = topIds.map((id, idx) => {
    const total = harnessTotals.get(id) ?? 0;
    return {
      key: id,
      label: harnessName(id),
      color: SCRAPBOOK_HARNESS_COLORS[idx % SCRAPBOOK_HARNESS_COLORS.length]!,
      share: grandTotal > 0 ? total / grandTotal : 0,
      total,
    };
  });
  if (hasOthers) {
    const othersTotal = ranked.slice(4).reduce((acc, [, v]) => acc + v, 0);
    series.push({
      key: "__others__",
      label: otherLabel,
      color: SCRAPBOOK_HARNESS_COLORS[4],
      share: grandTotal > 0 ? othersTotal / grandTotal : 0,
      total: othersTotal,
    });
  }

  const colorOf = new Map(series.map((s) => [s.key, s.color] as const));
  const byMonth = new Map(report.monthly.map((m) => [m.month, m.byHarness] as const));

  let maxTotal = 0;
  const columns: MonthlyChartColumn[] = Array.from({ length: 12 }, (_, idx) => {
    const month = idx + 1;
    const buckets = byMonth.get(month) ?? [];
    const grouped = new Map<string, number>();
    for (const b of buckets) {
      const v = useTokens ? b.tokens || b.requests : b.requests;
      if (v <= 0) continue;
      const k = topSet.has(b.harness) ? b.harness : "__others__";
      grouped.set(k, (grouped.get(k) ?? 0) + v);
    }
    const segments: { key: string; color: string; value: number }[] = [];
    let total = 0;
    for (const item of series) {
      const val = grouped.get(item.key) ?? 0;
      if (val > 0) {
        segments.push({ key: item.key, color: colorOf.get(item.key)!, value: val });
        total += val;
      }
    }
    if (total > maxTotal) maxTotal = total;
    return { month, total, segments };
  });

  return { series, columns, maxTotal };
}

export interface PartnerCardItem {
  readonly harness: string;
  readonly label: string;
  readonly share: number;
  readonly variant: 0 | 1 | 2 | 3;
  readonly color: string;
}

export interface MonthlyDominantChevron {
  readonly month: number;
  readonly color: string | null;
  readonly harnessLabel: string | null;
}

/** Builds up to 4 ranked AI partner cards with fixed vintage robot variants and colors. */
export function buildPartnerCardsModel(
  report: AnnualReportResult,
  harnessName: (id: string) => string,
): readonly PartnerCardItem[] {
  const useTokens = annualTotalTokens(report.totals) > 0;
  const metric = (row: AnnualReportResult["byHarness"][number]): number =>
    useTokens ? row.tokens || row.requests || row.sessions : row.requests || row.sessions;
  const sorted = [...report.byHarness]
    .filter((row) => metric(row) > 0)
    .sort((a, b) => metric(b) - metric(a));
  const total = sorted.reduce((acc, row) => acc + metric(row), 0);
  return sorted.slice(0, 4).map((row, idx) => ({
    harness: row.harness,
    label: harnessName(row.harness),
    share: total > 0 ? (metric(row) / total) * 100 : 0,
    variant: (idx % 4) as 0 | 1 | 2 | 3,
    color: SCRAPBOOK_HARNESS_COLORS[idx % SCRAPBOOK_HARNESS_COLORS.length]!,
  }));
}

/** Computes each month's dominant Harness color for the 12-month chevron ribbon. */
export function buildMonthlyDominantChevrons(
  report: AnnualReportResult,
  partners: readonly PartnerCardItem[],
  harnessName: (id: string) => string,
): readonly MonthlyDominantChevron[] {
  const useTokens = annualTotalTokens(report.totals) > 0;
  const colorByHarness = new Map(partners.map((p) => [p.harness, p.color] as const));
  const byMonth = new Map(report.monthly.map((m) => [m.month, m.byHarness] as const));

  return Array.from({ length: 12 }, (_, idx) => {
    const month = idx + 1;
    const buckets = byMonth.get(month) ?? [];
    let bestHarness: string | null = null;
    let bestVal = 0;
    for (const b of buckets) {
      const v = useTokens ? b.tokens || b.requests : b.requests;
      if (v > bestVal) {
        bestVal = v;
        bestHarness = b.harness;
      }
    }
    if (!bestHarness) {
      return { month, color: null, harnessLabel: null };
    }
    const color = colorByHarness.get(bestHarness) ?? SCRAPBOOK_HARNESS_COLORS[0];
    return { month, color, harnessLabel: harnessName(bestHarness) };
  });
}

/** Formats hero metric for a ticket: Tokens when metered, else Requests (e.g. pure Qoder U3). */
export function formatHeroVolume(
  report: AnnualReportResult,
  classification: AnnualReportClassification,
  ctx: AnnualReportFormatContext,
): { primary: string; secondary: string | null } {
  if (classification.currencyMode === "credits" && !classification.visibility.showFiveBuckets) {
    return {
      primary: fill(ctx.messages.requestsUnit, {
        count: formatAnnualInteger(report.totals.requests, ctx.locale),
      }),
      secondary:
        report.totals.totalSessions > 0
          ? fill(ctx.messages.sessionsUnit, {
              count: formatAnnualInteger(report.totals.totalSessions, ctx.locale),
            })
          : null,
    };
  }
  if (classification.totalTokens > 0) {
    return {
      primary: fill(ctx.messages.tokensUnit, {
        value: formatAnnualTokens(classification.totalTokens, ctx.locale),
      }),
      secondary: fill(ctx.messages.requestsUnit, {
        count: formatAnnualInteger(report.totals.requests, ctx.locale),
      }),
    };
  }
  return {
    primary: fill(ctx.messages.requestsUnit, {
      count: formatAnnualInteger(report.totals.requests, ctx.locale),
    }),
    secondary:
      report.totals.totalSessions > 0
        ? fill(ctx.messages.sessionsUnit, {
            count: formatAnnualInteger(report.totals.totalSessions, ctx.locale),
          })
        : null,
  };
}
