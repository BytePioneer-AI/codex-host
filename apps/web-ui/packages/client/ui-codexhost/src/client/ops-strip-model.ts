import {
  formatAccountBalance,
  groupAccountCreditsWindows,
} from "@codexhost/shared-contracts/constants";
import type {
  AccountBalanceSnapshot,
  AccountCreditBalance,
  AccountCreditsSnapshot,
  CodexAccountSummary,
  CodexAccountUsageResult,
  HarnessAccountInspectResult,
} from "@codexhost/shared-contracts";
import type { QuotaOrbEdge, QuotaOrbPosition } from "./ops-preferences-store.ts";

export type QuotaTone = "normal" | "warn" | "critical";

export interface OpsQuotaWindow {
  readonly label: string;
  readonly compactLabel?: string;
  readonly scopeLabel?: string;
  /** Native period of the quota window; drives the orb ring pairing. */
  readonly period?: AccountCreditsSnapshot["periodType"];
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly tone: QuotaTone;
  readonly resetsAt?: string | number;
  readonly emptyCap?: boolean;
  /** True when this window belongs to the Harness's primary quota scope (e.g. Gemini on Antigravity). */
  readonly primaryScope?: boolean;
}

export interface OpsAccountQuota {
  readonly id: string;
  /**
   * Stable cross-reload identity without dedupe suffixes or indexes: Codex accounts key on the
   * account id, Harness accounts on their reported identity, so preferences can reference one.
   */
  readonly accountKey: string;
  /** True for a temporary placeholder synthesized from a live session event without stable identity. */
  readonly isLivePlaceholder?: boolean;
  /** Original local identity, retained with its readings when a refresh fails. */
  readonly codexAccount?: CodexAccountSummary;
  /** Non-Codex local identity metadata for host-side cross-device matching (in-memory only). */
  readonly harnessIdentity?: {
    readonly email: string;
    readonly label?: string;
    readonly plan?: string;
    readonly balanceLabel?: string;
  };
  readonly deviceSources?: string;
  readonly remote?: boolean;
  readonly unstableKey?: boolean;
  readonly harnessId: string;
  readonly harnessName: string;
  readonly shortName: string;
  readonly accountLabel?: string;
  readonly plan?: string;
  /** Tightest non-empty percentage window for compact display, if percentage quotas exist. */
  readonly tightest?: OpsQuotaWindow;
  /** All windows in display order for the detail popover. */
  readonly windows: readonly OpsQuotaWindow[];
  /** Coexisting credit/point balance (e.g. Codex Credits) shown alongside or without windows. */
  readonly creditBalance?: AccountCreditBalance;
  /** Prepaid balance fallback when no percentage windows are reported. */
  readonly balance?: AccountBalanceSnapshot;
}

import {
  codexInstallationToCliCheckInput,
  summarizeCliUpdates,
  type HarnessCliCheckInput,
  type OpsCliUpdate,
} from "./cli-update-summary.ts";

export {
  codexInstallationToCliCheckInput,
  summarizeCliUpdates,
  type HarnessCliCheckInput,
  type OpsCliUpdate,
};

import {
  buildQuotaProbeFilter,
  codexAccountKey,
  computeMaxVisibleOrbs,
  harnessAccountIdentity,
  harnessAccountKey,
  harnessReportedAccountKeys,
  railHeightPx,
  shouldBlockLiveQuotaMerge,
  shouldSkipHarnessProbe,
  type QuotaProbeFilter,
} from "./quota-orb-visibility.ts";

export {
  buildQuotaProbeFilter,
  codexAccountKey,
  computeMaxVisibleOrbs,
  harnessAccountKey,
  railHeightPx,
  shouldBlockLiveQuotaMerge,
  shouldSkipHarnessProbe,
  type QuotaProbeFilter,
};

export interface OpsStripSnapshot {
  readonly accounts: readonly OpsAccountQuota[];
  readonly cliUpdates: readonly OpsCliUpdate[];
  readonly fetchedAt: number;
}

export interface OpsQuotaPeriodLabels {
  readonly fiveHour: string;
  readonly fiveHourShort: string;
  readonly fiveHourCompact?: string;
  readonly sevenDay: string;
  readonly sevenDayShort: string;
  readonly sevenDayCompact?: string;
  readonly daily: string;
  readonly dailyShort: string;
  readonly weekly: string;
  readonly weeklyShort: string;
  readonly weeklyCompact?: string;
  readonly monthly: string;
  readonly monthlyShort: string;
  readonly monthlyCompact?: string;
  readonly fallback: string;
}

export interface CodexAccountQuotaInput {
  readonly account: CodexAccountSummary;
  readonly usage: CodexAccountUsageResult;
}

export function remainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return 0;
  return Math.min(100, Math.max(0, 100 - usedPercent));
}

/** Matches CodexHost quota urgency: normal (<80% used), warn (>=80% used), critical (>=95% used). */
export function quotaTone(usedPercent: number): QuotaTone {
  if (usedPercent >= 95) return "critical";
  if (usedPercent >= 80) return "warn";
  return "normal";
}

export function formatCompactPercent(value: number): string {
  const clamped = Math.min(100, Math.max(0, value));
  if (clamped > 0 && clamped < 1) return "<1%";
  return `${Math.round(clamped)}%`;
}

export function formatCompactBalance(balance: AccountBalanceSnapshot, locale: string): string {
  if (balance.currency === "credits") return formatAccountBalance(balance, locale);
  try {
    return new Intl.NumberFormat(locale === "zh-CN" ? "zh-CN" : "en-US", {
      style: "currency",
      currency: balance.currency,
      currencyDisplay: "narrowSymbol",
      minimumFractionDigits: balance.amount >= 100 ? 0 : 2,
      maximumFractionDigits: balance.amount >= 100 ? 0 : 2,
    }).format(balance.amount);
  } catch {
    return `${balance.amount.toFixed(balance.amount >= 100 ? 0 : 2)} ${balance.currency}`;
  }
}

export function shortHarnessName(harnessId: string, harnessName: string): string {
  const trimmed = harnessName.trim();
  if (!trimmed) return harnessId;
  // Keep compact labels legible without awkwardly clipping common single-word Harness names.
  if (harnessId === "claude-code" || trimmed.toLowerCase() === "claude code") return "Claude";
  if (harnessId === "gemini-cli" || trimmed.toLowerCase() === "gemini cli") return "Gemini";
  if (harnessId === "github-copilot" || trimmed.toLowerCase() === "github copilot")
    return "Copilot";
  if (trimmed.length <= 14) return trimmed;
  const firstWord = trimmed.split(/\s+/u)[0] ?? trimmed;
  return firstWord.length <= 14 ? firstWord : `${firstWord.slice(0, 13)}…`;
}

export function codexPlanLabel(planType: string | undefined): string | undefined {
  if (!planType || planType === "unknown") return undefined;
  switch (planType) {
    case "free":
      return "Free";
    case "go":
      return "Go";
    case "plus":
      return "Plus";
    case "pro":
      return "Pro 20x";
    case "prolite":
      return "Pro 5x";
    case "team":
      return "Team";
    case "self_serve_business_prolite":
      return "Business Pro Lite";
    case "self_serve_business_usage_based":
    case "business":
      return "Business";
    case "edu":
      return "Edu";
    case "edu_plus":
      return "Edu Plus";
    case "edu_pro":
      return "Edu Pro";
    default:
      return "Enterprise";
  }
}

function isChineseLocale(locale: string): boolean {
  return locale === "zh-CN" || locale.startsWith("zh-");
}

function compactCustomPeriodLabel(label: string, fallback?: string): string {
  const trimmed = label.trim();
  if (!trimmed || (fallback !== undefined && trimmed === fallback)) return trimmed;
  if (trimmed.endsWith("额度")) {
    const stripped = trimmed.slice(0, -2).trim();
    if (stripped) return stripped;
  }
  const withoutLimit = trimmed
    .replace(/\s+limit$/iu, "")
    .replace(/\s+window$/iu, "")
    .trim();
  if (/^5[\s-]*hour$/iu.test(withoutLimit)) return "5h";
  if (/^7[\s-]*day$/iu.test(withoutLimit)) return "7d";
  return withoutLimit || trimmed;
}

function resolveCompactPeriodLabel(
  label: string,
  locale: string,
  labels: OpsQuotaPeriodLabels,
): string {
  const zh = isChineseLocale(locale);
  if (label === labels.fiveHour || label === labels.fiveHourShort) {
    return labels.fiveHourCompact ?? (zh ? "5 小时" : "5h");
  }
  if (label === labels.sevenDay || label === labels.sevenDayShort) {
    return labels.sevenDayCompact ?? (zh ? "7 天" : "7d");
  }
  if (label === labels.weekly || label === labels.weeklyShort) {
    return labels.weeklyCompact ?? (zh ? "周" : "Weekly");
  }
  if (label === labels.monthly || label === labels.monthlyShort) {
    return labels.monthlyCompact ?? (zh ? "月" : "Monthly");
  }
  return compactCustomPeriodLabel(label, labels.fallback);
}

function extractCreditsWindows(
  credits: AccountCreditsSnapshot,
  locale: string,
  labels: OpsQuotaPeriodLabels,
): OpsQuotaWindow[] {
  const periodLabel = (period: AccountCreditsSnapshot["periodType"]): string => {
    if (period === "five_hour") return labels.fiveHour;
    if (period === "seven_day") return labels.sevenDay;
    if (period === "daily") return labels.daily;
    if (period === "weekly") return labels.weekly;
    if (period === "monthly") return labels.monthly;
    return labels.fallback;
  };
  const groupedPeriodLabel = (period: AccountCreditsSnapshot["periodType"]): string => {
    if (period === "five_hour") return labels.fiveHourShort;
    if (period === "seven_day") return labels.sevenDayShort;
    if (period === "daily") return labels.dailyShort;
    if (period === "weekly") return labels.weeklyShort;
    if (period === "monthly") return labels.monthlyShort;
    return labels.fallback;
  };
  const sections = groupAccountCreditsWindows(credits, locale, periodLabel, groupedPeriodLabel);
  const primarySectionIndex = Math.max(
    0,
    sections.findIndex((section) => section.windows.some((item) => item.isPrimary)),
  );
  const windows: OpsQuotaWindow[] = [];
  for (const [sectionIndex, section] of sections.entries()) {
    const inPrimaryScope = sectionIndex === primarySectionIndex;
    for (const item of section.windows) {
      const emptyCap = item.limit === 0;
      const scopeLabel = item.scopeLabel ?? section.title;
      const compactLabel = resolveCompactPeriodLabel(item.label, locale, labels);
      windows.push({
        label: item.label,
        ...(compactLabel !== item.label ? { compactLabel } : {}),
        ...(scopeLabel ? { scopeLabel } : {}),
        ...(item.periodType === undefined ? {} : { period: item.periodType }),
        usedPercent: emptyCap ? 100 : item.usedPercent,
        remainingPercent: emptyCap ? 0 : remainingPercent(item.usedPercent),
        tone: emptyCap ? "normal" : quotaTone(item.usedPercent),
        ...(item.resetsAt === undefined ? {} : { resetsAt: item.resetsAt }),
        ...(emptyCap ? { emptyCap: true } : {}),
        ...(inPrimaryScope ? { primaryScope: true } : {}),
      });
    }
  }
  return windows;
}

function extractCodexFallbackWindows(
  usage: CodexAccountUsageResult["usage"],
  locale: string,
  labels: OpsQuotaPeriodLabels,
): OpsQuotaWindow[] {
  if (!usage) return [];
  const windows: OpsQuotaWindow[] = [];
  if (usage.planFiveHourUsedPercent !== undefined) {
    const compactLabel = resolveCompactPeriodLabel(labels.fiveHour, locale, labels);
    windows.push({
      label: labels.fiveHour,
      ...(compactLabel !== labels.fiveHour ? { compactLabel } : {}),
      period: "five_hour",
      usedPercent: usage.planFiveHourUsedPercent,
      remainingPercent: remainingPercent(usage.planFiveHourUsedPercent),
      tone: quotaTone(usage.planFiveHourUsedPercent),
      ...(usage.planFiveHourResetsAtUnix === undefined
        ? {}
        : { resetsAt: usage.planFiveHourResetsAtUnix }),
    });
  }
  if (usage.planSevenDayUsedPercent !== undefined) {
    const compactLabel = resolveCompactPeriodLabel(labels.sevenDay, locale, labels);
    windows.push({
      label: labels.sevenDay,
      ...(compactLabel !== labels.sevenDay ? { compactLabel } : {}),
      period: "seven_day",
      usedPercent: usage.planSevenDayUsedPercent,
      remainingPercent: remainingPercent(usage.planSevenDayUsedPercent),
      tone: quotaTone(usage.planSevenDayUsedPercent),
      ...(usage.planSevenDayResetsAtUnix === undefined
        ? {}
        : { resetsAt: usage.planSevenDayResetsAtUnix }),
    });
  }
  return windows;
}

function pickTightestWindow(windows: readonly OpsQuotaWindow[]): OpsQuotaWindow | undefined {
  const nonEmpty = windows.filter((window) => !window.emptyCap);
  if (nonEmpty.length === 0) return undefined;
  const primaryCandidates = nonEmpty.filter((window) => window.primaryScope === true);
  const candidates = primaryCandidates.length > 0 ? primaryCandidates : nonEmpty;
  let tightest = candidates[0];
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (
      candidate !== undefined &&
      tightest !== undefined &&
      candidate.usedPercent > tightest.usedPercent
    ) {
      tightest = candidate;
    }
  }
  return tightest;
}

/**
 * Ring pairing by period, not detail order: the outer ring is the shortest
 * period (the 5-hour window when present) and the inner ring prefers a
 * distinct 7-day window, falling back to the longest known period. Windows
 * scoped to a specific model are not filtered out — every adapter projects
 * account-level windows ahead of model-scoped ones, so "first seven_day
 * window" lands on the account-level entry. Same-band candidates pair only
 * when exactly two remain: single-period accounts (e.g. Cursor Auto/API)
 * keep detail order, while three or more pools stay on the single tightest
 * ring.
 */
export function selectOrbWindowPair(account: OpsAccountQuota) {
  const windows = account.windows.filter((window) => !window.emptyCap);
  const candidates = windows.some((window) => window.primaryScope === true)
    ? windows.filter((window) => window.primaryScope === true)
    : windows;
  if (candidates.length < 2) return undefined;
  // Shortest to longest known period; a literal "unknown" period (what real
  // adapters emit) and a missing period both rank last so they never take the
  // outer ring.
  const unknownRank = 4;
  const rankOf = (window: OpsQuotaWindow): number => {
    if (window.period === "five_hour") return 0;
    if (window.period === "daily") return 1;
    if (window.period === "seven_day" || window.period === "weekly") return 2;
    if (window.period === "monthly") return 3;
    return unknownRank;
  };
  const firstOfBand = new Map<number, OpsQuotaWindow>();
  for (const window of candidates) {
    const rank = rankOf(window);
    if (!firstOfBand.has(rank)) firstOfBand.set(rank, window);
  }
  const ranks = [...firstOfBand.keys()].sort((left, right) => left - right);
  if (ranks.length === 1) {
    // One shared period band: exactly two windows pair in detail order, three
    // or more keep the single tightest ring.
    return candidates.length === 2 ? { outer: candidates[0]!, inner: candidates[1]! } : undefined;
  }
  const outer = firstOfBand.get(ranks[0]!)!;
  // The two rings never repeat one window: when the outer ring already
  // occupies the 7-day band, the inner ring falls to the longest known band,
  // and an unknown-period window only fills in when no known band remains
  // beyond the outer one.
  const knownRanks = ranks.filter((rank) => rank !== unknownRank);
  const inner =
    (rankOf(outer) === 2
      ? undefined
      : candidates.find((window) => window.period === "seven_day")) ??
    firstOfBand.get(knownRanks.length > 1 ? knownRanks[knownRanks.length - 1]! : unknownRank)!;
  return inner === outer ? undefined : { outer, inner };
}

function normalizeLabelKey(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function isHarnessNameScope(
  scopeLabel: string | undefined,
  account: Pick<OpsAccountQuota, "harnessName" | "shortName">,
): boolean {
  const scope = normalizeLabelKey(scopeLabel);
  if (!scope) return false;
  return (
    scope === normalizeLabelKey(account.harnessName) ||
    scope === normalizeLabelKey(account.shortName)
  );
}

/**
 * Formats concise outer/inner labels for the expanded dual-ring orb readout, stripping
 * redundant period suffixes, shared model-group prefixes, and Harness-name prefixes.
 */
export function formatOrbPairLabels(
  account: Pick<OpsAccountQuota, "harnessName" | "shortName">,
  pair: { readonly outer: OpsQuotaWindow; readonly inner: OpsQuotaWindow },
): { readonly outer: string; readonly inner: string } {
  const outerBase = pair.outer.compactLabel ?? compactCustomPeriodLabel(pair.outer.label);
  const innerBase = pair.inner.compactLabel ?? compactCustomPeriodLabel(pair.inner.label);
  const outerScope = pair.outer.scopeLabel?.trim() || undefined;
  const innerScope = pair.inner.scopeLabel?.trim() || undefined;

  const sameLabel =
    normalizeLabelKey(pair.outer.label) === normalizeLabelKey(pair.inner.label) ||
    normalizeLabelKey(outerBase) === normalizeLabelKey(innerBase);
  const sameScope =
    outerScope !== undefined &&
    innerScope !== undefined &&
    normalizeLabelKey(outerScope) === normalizeLabelKey(innerScope);

  if (sameLabel && outerScope && innerScope && !sameScope) {
    return { outer: outerScope, inner: innerScope };
  }

  const formatSide = (base: string, scope: string | undefined): string => {
    if (!scope || sameScope || isHarnessNameScope(scope, account)) {
      return base;
    }
    return `${scope} · ${base}`;
  };

  return {
    outer: formatSide(outerBase, outerScope),
    inner: formatSide(innerBase, innerScope),
  };
}

export function summarizeAccountQuotas(input: {
  readonly codexAccounts: readonly CodexAccountQuotaInput[];
  readonly harnessInspections: readonly HarnessAccountInspectResult[];
  readonly locale: string;
  readonly labels: OpsQuotaPeriodLabels;
}): OpsAccountQuota[] {
  const results: OpsAccountQuota[] = [];

  const usedIds = new Set<string>();
  const uniqueId = (baseId: string): string => {
    let candidate = baseId;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${baseId}#${String(suffix)}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  };

  for (const { account, usage } of input.codexAccounts) {
    const windows = usage.accountCredits
      ? extractCreditsWindows(usage.accountCredits, input.locale, input.labels)
      : extractCodexFallbackWindows(usage.usage, input.locale, input.labels);
    const tightest = pickTightestWindow(windows);
    const creditBalance = usage.accountCredits?.creditBalance;
    if (!tightest && !creditBalance) continue;
    const plan = codexPlanLabel(account.planType);
    const accountLabel = account.email ?? account.label;
    results.push({
      id: uniqueId(`codex:${account.accountId}`),
      accountKey: codexAccountKey(account.accountId),
      codexAccount: account,
      harnessId: "codex",
      harnessName: "Codex",
      shortName: "Codex",
      ...(accountLabel ? { accountLabel } : {}),
      ...(plan ? { plan } : {}),
      ...(tightest ? { tightest } : {}),
      windows: tightest ? windows : [],
      ...(creditBalance ? { creditBalance } : {}),
    });
  }

  for (const inspection of input.harnessInspections) {
    const reported = inspection.accounts ?? (inspection.account ? [inspection.account] : []);
    // One deduped key set per Harness report keeps a single switch from ever governing
    // two accounts (e.g. one mailbox on two Providers of the same Harness).
    const accountKeys = harnessReportedAccountKeys(
      inspection.harnessId,
      reported.map((account) => harnessAccountIdentity(account)),
    );
    reported.forEach((account, index) => {
      const windows = account.credits
        ? extractCreditsWindows(account.credits, input.locale, input.labels)
        : [];
      const tightest = pickTightestWindow(windows);
      const creditBalance = account.credits?.creditBalance;
      if (!tightest && !account.balance && !creditBalance) return;
      const accountLabel = account.email ?? account.label ?? account.balance?.label;
      const baseId = accountLabel
        ? `${inspection.harnessId}:${String(index)}:${accountLabel}`
        : `${inspection.harnessId}:${String(index)}`;
      results.push({
        id: uniqueId(baseId),
        accountKey:
          accountKeys[index] ??
          harnessAccountKey(inspection.harnessId, harnessAccountIdentity(account)),
        harnessId: inspection.harnessId,
        harnessName: inspection.harnessName,
        shortName: shortHarnessName(inspection.harnessId, inspection.harnessName),
        ...(accountLabel && accountLabel !== inspection.harnessName ? { accountLabel } : {}),
        ...(account.email
          ? {
              harnessIdentity: {
                email: account.email,
                ...(account.label ? { label: account.label } : {}),
                ...(account.plan ? { plan: account.plan } : {}),
                ...(account.balance?.label ? { balanceLabel: account.balance.label } : {}),
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(tightest ? { tightest } : {}),
        // Omit empty-cap-only placeholder windows when falling back to a balance.
        windows: tightest ? windows : [],
        ...(creditBalance ? { creditBalance } : {}),
        ...(account.balance ? { balance: account.balance } : {}),
      });
    });
  }

  return sortAccountQuotas(results);
}

/** Sorts tightest percentage quotas first, then Codex before other Harnesses, then balance-only. */
export function sortAccountQuotas(accounts: readonly OpsAccountQuota[]): OpsAccountQuota[] {
  return [...accounts].sort((left, right) => {
    const leftHasPct = left.tightest !== undefined;
    const rightHasPct = right.tightest !== undefined;
    if (leftHasPct !== rightHasPct) return leftHasPct ? -1 : 1;
    if (left.tightest && right.tightest) {
      const diff = right.tightest.usedPercent - left.tightest.usedPercent;
      if (Math.abs(diff) > 0.01) return diff;
    }
    if (left.harnessId === "codex" && right.harnessId !== "codex") return -1;
    if (right.harnessId === "codex" && left.harnessId !== "codex") return 1;
    return (
      left.harnessName.localeCompare(right.harnessName) ||
      (left.accountLabel ?? "").localeCompare(right.accountLabel ?? "") ||
      left.id.localeCompare(right.id)
    );
  });
}

export interface AccountQuotaFetchOutcome {
  readonly codexOk: boolean;
  readonly harnessOk: boolean;
  readonly accounts: readonly OpsAccountQuota[];
  /** Account keys this fetch deliberately skipped (hidden from the orb); their data is kept. */
  readonly skippedAccountKeys?: ReadonlySet<string>;
  /** Harness ids this fetch deliberately skipped because every known account is hidden. */
  readonly skippedHarnessIds?: ReadonlySet<string>;
}

/**
 * Reconciles a quota fetch against previously loaded accounts so transient RPC failures
 * never wipe existing quotas or advance the refresh timestamp. Accounts skipped as hidden
 * keep their previous data so re-enabling them renders instantly without a blank flash.
 */
export function reconcileFetchedAccountQuotas(
  previous: readonly OpsAccountQuota[],
  outcome: AccountQuotaFetchOutcome,
): { readonly accounts: readonly OpsAccountQuota[]; readonly shouldAdvanceTimestamp: boolean } {
  if (!outcome.codexOk && !outcome.harnessOk) {
    return { accounts: previous, shouldAdvanceTimestamp: false };
  }
  const skippedKeys = outcome.skippedAccountKeys;
  const skippedHarnessIds = outcome.skippedHarnessIds;
  const probed =
    skippedKeys === undefined && skippedHarnessIds === undefined
      ? outcome.accounts
      : mergeSkipped(previous, outcome.accounts, skippedKeys, skippedHarnessIds);
  if (outcome.codexOk && outcome.harnessOk) {
    return { accounts: probed, shouldAdvanceTimestamp: true };
  }
  const codexPart = outcome.codexOk
    ? probed.filter((account) => account.harnessId === "codex")
    : previous.filter((account) => account.harnessId === "codex");
  const harnessPart = outcome.harnessOk
    ? probed.filter((account) => account.harnessId !== "codex")
    : previous.filter((account) => account.harnessId !== "codex");
  return {
    accounts: sortAccountQuotas([...codexPart, ...harnessPart]),
    shouldAdvanceTimestamp: false,
  };
}

function mergeSkipped(
  previous: readonly OpsAccountQuota[],
  probed: readonly OpsAccountQuota[],
  skippedKeys: ReadonlySet<string> | undefined,
  skippedHarnessIds: ReadonlySet<string> | undefined,
): readonly OpsAccountQuota[] {
  const probedKeys = new Set(probed.map((account) => account.accountKey));
  const merged = [...probed];
  for (const account of previous) {
    const skipped =
      (skippedKeys !== undefined && skippedKeys.has(account.accountKey)) ||
      (skippedHarnessIds !== undefined && skippedHarnessIds.has(account.harnessId));
    if (skipped && !probedKeys.has(account.accountKey)) {
      merged.push(account);
      probedKeys.add(account.accountKey);
    }
  }
  return sortAccountQuotas(merged);
}

/**
 * Merges a live session quota update into the orb's current account list without issuing a
 * network request. Skips multi-account Harnesses so distinct billing sources are never conflated.
 */
export function mergeLiveQuotaCredits(
  previous: readonly OpsAccountQuota[],
  update: {
    readonly harnessId: string;
    readonly harnessName?: string;
    readonly accountCredits?: AccountCreditsSnapshot;
    readonly accountBalance?: AccountBalanceSnapshot;
    readonly fallbackUsage?: {
      readonly planFiveHourUsedPercent?: number;
      readonly planFiveHourResetsAtUnix?: number;
      readonly planSevenDayUsedPercent?: number;
      readonly planSevenDayResetsAtUnix?: number;
    };
  },
  locale: string,
  labels: OpsQuotaPeriodLabels,
): readonly OpsAccountQuota[] {
  const windows = update.accountCredits
    ? extractCreditsWindows(update.accountCredits, locale, labels)
    : update.fallbackUsage
      ? extractCodexFallbackWindows(update.fallbackUsage, locale, labels)
      : [];
  const tightest = pickTightestWindow(windows);
  const creditBalance = update.accountCredits?.creditBalance;
  const balance = update.accountBalance;
  if (!tightest && !creditBalance && !balance) return previous;

  const matchingIndexes: number[] = [];
  previous.forEach((account, index) => {
    if (account.harnessId === update.harnessId) matchingIndexes.push(index);
  });
  if (matchingIndexes.length > 1) return previous;

  if (matchingIndexes.length === 1) {
    const matchIndex = matchingIndexes[0];
    const current = matchIndex === undefined ? undefined : previous[matchIndex];
    if (current === undefined) return previous;
    const {
      tightest: _prevTightest,
      creditBalance: _prevCreditBalance,
      balance: _prevBalance,
      ...rest
    } = current;
    const next = [...previous];
    next[matchIndex] = {
      ...rest,
      ...(tightest ? { tightest } : {}),
      windows: tightest ? windows : [],
      ...(creditBalance ? { creditBalance } : {}),
      ...(balance ? { balance } : {}),
    };
    return sortAccountQuotas(next);
  }

  const harnessName =
    update.harnessName?.trim() || (update.harnessId === "codex" ? "Codex" : update.harnessId);
  const created: OpsAccountQuota = {
    id: `${update.harnessId}:live`,
    // Placeholder until a real fetch replaces it; never persisted as a hidden key.
    accountKey:
      update.harnessId === "codex"
        ? codexAccountKey(update.harnessId)
        : harnessAccountKey(update.harnessId, ""),
    isLivePlaceholder: true,
    harnessId: update.harnessId,
    harnessName,
    shortName:
      update.harnessId === "codex" ? "Codex" : shortHarnessName(update.harnessId, harnessName),
    ...(tightest ? { tightest } : {}),
    windows: tightest ? windows : [],
    ...(creditBalance ? { creditBalance } : {}),
    ...(balance ? { balance } : {}),
  };
  return sortAccountQuotas([...previous, created]);
}

export const QUOTA_POPOVER_MAX_HEIGHT = 440;
export const QUOTA_POPOVER_WIDTH = 296;
export const ORB_SIZE_PX = 34;
export const ORB_EDGE_SNAP_PX = 28;
const ORB_FLOAT_MARGIN_PX = 12;
const ORB_CORNER_MARGIN_PX = 46;
const ORB_VIEWPORT_MIN_EDGE_PX = 10;

export interface ResolvedOrbAnchor {
  /** Orb center X in viewport pixels. */
  readonly cx: number;
  /** Orb center Y in viewport pixels. */
  readonly cy: number;
  /** Docked viewport edge, or null when floating freely inside the viewport. */
  readonly edge: QuotaOrbEdge | null;
  /** Horizontal growth direction when expanding into the readout tray. */
  readonly alignX: "start" | "end";
  /** Vertical growth direction when expanding into the readout tray. */
  readonly alignY: "start" | "end";
}

function clampPx(value: number, min: number, max: number): number {
  if (max <= min) return Math.round(min);
  return Math.round(Math.min(max, Math.max(min, value)));
}

/** Clamps a dragged orb center so it always remains reachable within the viewport. */
export function clampDraggedOrbCenter(
  cx: number,
  cy: number,
  viewportWidth: number,
  viewportHeight: number,
  minTopPx = 0,
): { readonly cx: number; readonly cy: number } {
  const half = ORB_SIZE_PX / 2;
  const maxY = Math.max(half, viewportHeight - half);
  const minY = Math.min(Math.max(half, minTopPx + half), maxY);
  return {
    cx: clampPx(cx, half, Math.max(half, viewportWidth - half)),
    cy: clampPx(cy, minY, maxY),
  };
}

/**
 * Clamps a vertical orb rail's `top` pixel so it clears top chrome and safe areas without
 * overflowing the bottom of short viewports.
 */
export function clampOrbRailTopPx(
  anchorCy: number,
  railHeight: number,
  viewportHeight: number,
  minTopPx = ORB_VIEWPORT_MIN_EDGE_PX,
): number {
  const maxRailTop = Math.max(
    ORB_VIEWPORT_MIN_EDGE_PX,
    viewportHeight - railHeight - ORB_VIEWPORT_MIN_EDGE_PX,
  );
  const effectiveMinTop = Math.min(
    Math.max(ORB_VIEWPORT_MIN_EDGE_PX, Math.round(minTopPx)),
    maxRailTop,
  );
  return Math.min(Math.max(effectiveMinTop, Math.round(anchorCy - railHeight / 2)), maxRailTop);
}

/**
 * Detects whether the orb center is close enough to any viewport edge to dock and half-tuck.
 * When within range of two edges near a corner, snaps to the closer edge (preferring left/right on ties).
 */
export function detectOrbSnapEdge(
  cx: number,
  cy: number,
  viewportWidth: number,
  viewportHeight: number,
  minTopPx = 0,
): QuotaOrbEdge | null {
  const half = ORB_SIZE_PX / 2;
  const effectiveTop = Math.max(0, Math.min(minTopPx, Math.max(0, viewportHeight - ORB_SIZE_PX)));
  const distLeft = Math.max(0, cx - half);
  const distRight = Math.max(0, viewportWidth - cx - half);
  const distTop = Math.max(0, cy - (effectiveTop + half));
  const distBottom = Math.max(0, viewportHeight - cy - half);

  const candidates: readonly { readonly edge: QuotaOrbEdge; readonly dist: number }[] = [
    { edge: "right", dist: distRight },
    { edge: "left", dist: distLeft },
    { edge: "top", dist: distTop },
    { edge: "bottom", dist: distBottom },
  ];

  let nearest = candidates[0];
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (candidate !== undefined && nearest !== undefined && candidate.dist < nearest.dist) {
      nearest = candidate;
    }
  }
  if (!nearest || nearest.dist > ORB_EDGE_SNAP_PX) return null;
  return nearest.edge;
}

/**
 * Resolves a persisted orb position into clamped viewport coordinates and smart expansion alignment.
 * Guarantees an edge-docked orb stays away from extreme corners and mobile top chrome, and a
 * floating orb stays inside margins.
 */
export function resolveOrbAnchor(
  position: QuotaOrbPosition,
  viewportWidth: number,
  viewportHeight: number,
  mobile: boolean,
  hasCustomPosition: boolean,
  topInsetPx = 0,
): ResolvedOrbAnchor {
  const safeWidth = Math.max(ORB_SIZE_PX + 24, viewportWidth);
  const safeHeight = Math.max(ORB_SIZE_PX + 24, viewportHeight);
  const half = ORB_SIZE_PX / 2;
  const effectiveTopInset = Math.max(
    0,
    Math.min(topInsetPx, Math.max(0, safeHeight - ORB_SIZE_PX - 12)),
  );
  const effectiveEdge = hasCustomPosition ? position.edge : "right";
  const effectiveYRatio = mobile && !hasCustomPosition ? 0.32 : position.yRatio;
  const effectiveXRatio = hasCustomPosition ? position.xRatio : 1;

  if (effectiveEdge === "right" || effectiveEdge === "left") {
    const cornerY = Math.min(ORB_CORNER_MARGIN_PX, safeHeight / 3);
    const maxCy = Math.max(half, safeHeight - cornerY);
    const minCy = Math.min(Math.max(cornerY, effectiveTopInset + half), maxCy);
    const cy = clampPx(safeHeight * effectiveYRatio, minCy, maxCy);
    const cx = effectiveEdge === "right" ? safeWidth - half : half;
    return {
      cx,
      cy,
      edge: effectiveEdge,
      alignX: effectiveEdge === "right" ? "end" : "start",
      alignY: cy > safeHeight * 0.65 ? "end" : "start",
    };
  }

  if (effectiveEdge === "top" || effectiveEdge === "bottom") {
    const cornerX = Math.min(ORB_CORNER_MARGIN_PX, safeWidth / 3);
    const cx = clampPx(safeWidth * effectiveXRatio, cornerX, safeWidth - cornerX);
    const cy = effectiveEdge === "top" ? effectiveTopInset + half : safeHeight - half;
    return {
      cx,
      cy,
      edge: effectiveEdge,
      alignX: cx > safeWidth / 2 ? "end" : "start",
      alignY: effectiveEdge === "bottom" ? "end" : "start",
    };
  }

  // Free-floating in viewport interior.
  const minX = ORB_FLOAT_MARGIN_PX + half;
  const maxX = safeWidth - ORB_FLOAT_MARGIN_PX - half;
  const maxY = safeHeight - ORB_FLOAT_MARGIN_PX - half;
  const minY = Math.min(Math.max(ORB_FLOAT_MARGIN_PX + half, effectiveTopInset + half), maxY);
  const cx = clampPx(safeWidth * effectiveXRatio, minX, maxX);
  const cy = clampPx(safeHeight * effectiveYRatio, minY, maxY);
  return {
    cx,
    cy,
    edge: null,
    alignX: cx > safeWidth / 2 ? "end" : "start",
    alignY: cy > safeHeight * 0.65 ? "end" : "start",
  };
}

/** Converts a dropped pointer center into the normalized persisted position (with 4-edge snap). */
export function buildDroppedOrbPosition(
  cx: number,
  cy: number,
  viewportWidth: number,
  viewportHeight: number,
  topInsetPx = 0,
  mobile = false,
): QuotaOrbPosition {
  const safeWidth = Math.max(ORB_SIZE_PX + 24, viewportWidth);
  const safeHeight = Math.max(ORB_SIZE_PX + 24, viewportHeight);
  const clamped = clampDraggedOrbCenter(cx, cy, safeWidth, safeHeight, topInsetPx);
  const edge = detectOrbSnapEdge(clamped.cx, clamped.cy, safeWidth, safeHeight, topInsetPx);
  const resolved = resolveOrbAnchor(
    {
      xRatio: clamped.cx / safeWidth,
      yRatio: clamped.cy / safeHeight,
      edge,
    },
    safeWidth,
    safeHeight,
    mobile,
    true,
    topInsetPx,
  );
  return {
    xRatio: resolved.cx / safeWidth,
    yRatio: resolved.cy / safeHeight,
    edge: resolved.edge,
  };
}

/**
 * Computes the quota popover's `left`, `top`, and `maxHeight` relative to any orb anchor (4 edges
 * or free-floating interior), strictly clamped inside the viewport so the footer is never clipped.
 */
export function computeQuotaPopoverLayout(
  anchor: Pick<ResolvedOrbAnchor, "cx" | "cy" | "edge">,
  viewportWidth: number,
  viewportHeight: number,
  mobile: boolean,
  topInsetPx = 0,
): { readonly left: number; readonly top: number; readonly maxHeight: number } {
  const safeWidth = Math.max(240, viewportWidth);
  const safeHeight = Math.max(200, viewportHeight);
  const marginX = mobile ? 12 : 16;
  const bottomMargin = 16;
  const topMargin = mobile
    ? Math.min(Math.max(68, Math.round(topInsetPx)), Math.max(16, safeHeight - bottomMargin - 160))
    : 16;
  const popoverWidth = Math.min(QUOTA_POPOVER_WIDTH, safeWidth - marginX * 2);
  const viewportBudget = Math.max(160, safeHeight - topMargin - bottomMargin);
  const targetHeight = Math.min(QUOTA_POPOVER_MAX_HEIGHT, viewportBudget);
  const clampLeft = (value: number): number =>
    clampPx(value, marginX, Math.max(marginX, safeWidth - marginX - popoverWidth));
  const clampTop = (value: number): number =>
    clampPx(value, topMargin, Math.max(topMargin, safeHeight - bottomMargin - targetHeight));

  if (mobile) {
    const left = clampLeft((safeWidth - popoverWidth) / 2);
    const openAbove = anchor.edge === "bottom" || anchor.cy > safeHeight * 0.55;
    const preferredTop = openAbove ? anchor.cy - 28 - targetHeight : anchor.cy + 28;
    const top = clampTop(preferredTop);
    const maxHeight = Math.max(
      160,
      Math.min(QUOTA_POPOVER_MAX_HEIGHT, safeHeight - bottomMargin - top),
    );
    return { left, top, maxHeight };
  }

  const railClearance = 46;
  let left: number;
  let preferredTop: number;

  if (anchor.edge === "right") {
    left = clampLeft(safeWidth - 12 - railClearance - popoverWidth);
    preferredTop = anchor.cy - 42;
  } else if (anchor.edge === "left") {
    left = clampLeft(12 + railClearance);
    preferredTop = anchor.cy - 42;
  } else if (anchor.edge === "top") {
    left = clampLeft(anchor.cx - popoverWidth / 2);
    preferredTop = 54;
  } else if (anchor.edge === "bottom") {
    left = clampLeft(anchor.cx - popoverWidth / 2);
    preferredTop = safeHeight - 54 - targetHeight;
  } else {
    // Free-floating orb: place popover on the roomier horizontal side beside the compact rail.
    const openLeft = anchor.cx > safeWidth / 2;
    left = openLeft
      ? clampLeft(anchor.cx - ORB_SIZE_PX / 2 - 14 - popoverWidth)
      : clampLeft(anchor.cx + ORB_SIZE_PX / 2 + 14);
    preferredTop = anchor.cy - 42;
  }

  const top = clampTop(preferredTop);
  const maxHeight = Math.max(
    160,
    Math.min(QUOTA_POPOVER_MAX_HEIGHT, safeHeight - bottomMargin - top),
  );
  return { left, top, maxHeight };
}

export function selectOrbQuotas(
  accounts: readonly OpsAccountQuota[],
  maxOrbs = 3,
): {
  readonly visible: readonly OpsAccountQuota[];
  readonly overflowCount: number;
} {
  // `accounts` is already sorted with percentage quotas ahead of balance-only accounts,
  // so slicing preserves percentage priority while letting balance accounts (e.g. DeepSeek CNY)
  // appear directly whenever slots remain. When exactly `maxOrbs + 1` accounts exist, show them
  // all directly rather than spending a full row on a `+1` badge.
  const limit = maxOrbs > 0 && accounts.length === maxOrbs + 1 ? maxOrbs + 1 : maxOrbs;
  const visible = accounts.slice(0, limit);
  const overflowCount = Math.max(0, accounts.length - visible.length);
  return { visible, overflowCount };
}

export function worstQuotaTone(accounts: readonly OpsAccountQuota[]): QuotaTone {
  let worst: QuotaTone = "normal";
  for (const account of accounts) {
    const tone = account.tightest?.tone;
    if (tone === "critical") return "critical";
    if (tone === "warn") worst = "warn";
  }
  return worst;
}
