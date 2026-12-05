import {
  groupAccountCreditsWindows,
  type AccountBalanceSnapshot,
  type AccountCreditsSnapshot,
  type CodexAccountSummary,
  type CodexAccountUsageResult,
  type HarnessAccountInspectResult,
  type HarnessInstallationState,
  type HarnessPluginDescriptor,
} from "@codexhost/shared-contracts";
import { MAX_ORB_TOP_RATIO, MIN_ORB_TOP_RATIO } from "./ops-preferences-store.ts";

export type QuotaTone = "normal" | "warn" | "critical";

export interface OpsQuotaWindow {
  readonly label: string;
  readonly scopeLabel?: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly tone: QuotaTone;
  readonly resetsAt?: string | number;
  readonly emptyCap?: boolean;
}

export interface OpsAccountQuota {
  readonly id: string;
  readonly harnessId: string;
  readonly harnessName: string;
  readonly shortName: string;
  readonly accountLabel?: string;
  readonly plan?: string;
  /** Tightest non-empty percentage window for compact display, if percentage quotas exist. */
  readonly tightest?: OpsQuotaWindow;
  /** All windows in display order for the detail popover. */
  readonly windows: readonly OpsQuotaWindow[];
  /** Prepaid balance fallback when no percentage windows are reported. */
  readonly balance?: AccountBalanceSnapshot;
}

export interface OpsCliUpdate {
  readonly harnessId: string;
  readonly harnessName: string;
  readonly currentVersion: string;
  readonly latestVersion: string;
  readonly canUpdate: boolean;
  readonly versionKind: "cli" | "application";
}

export interface OpsStripSnapshot {
  readonly accounts: readonly OpsAccountQuota[];
  readonly cliUpdates: readonly OpsCliUpdate[];
  readonly fetchedAt: number;
}

export interface OpsQuotaPeriodLabels {
  readonly fiveHour: string;
  readonly fiveHourShort: string;
  readonly sevenDay: string;
  readonly sevenDayShort: string;
  readonly weekly: string;
  readonly weeklyShort: string;
  readonly monthly: string;
  readonly monthlyShort: string;
  readonly fallback: string;
}

export interface CodexAccountQuotaInput {
  readonly account: CodexAccountSummary;
  readonly usage: CodexAccountUsageResult;
}

export interface HarnessCliCheckInput {
  readonly plugin: Pick<HarnessPluginDescriptor, "id" | "name">;
  readonly state: HarnessInstallationState;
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
  // Keep compact labels legible in a ~216px sidebar without losing identity.
  if (harnessId === "claude-code" || trimmed.toLowerCase() === "claude code") return "Claude";
  if (harnessId === "gemini-cli" || trimmed.toLowerCase() === "gemini cli") return "Gemini";
  if (harnessId === "github-copilot" || trimmed.toLowerCase() === "github copilot")
    return "Copilot";
  if (trimmed.length <= 10) return trimmed;
  const firstWord = trimmed.split(/\s+/u)[0] ?? trimmed;
  return firstWord.length <= 10 ? firstWord : `${firstWord.slice(0, 9)}…`;
}

function codexPlanLabel(planType: CodexAccountSummary["planType"]): string | undefined {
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

function extractCreditsWindows(
  credits: AccountCreditsSnapshot,
  locale: string,
  labels: OpsQuotaPeriodLabels,
): OpsQuotaWindow[] {
  const periodLabel = (period: AccountCreditsSnapshot["periodType"]): string => {
    if (period === "five_hour") return labels.fiveHour;
    if (period === "seven_day") return labels.sevenDay;
    if (period === "weekly") return labels.weekly;
    if (period === "monthly") return labels.monthly;
    return labels.fallback;
  };
  const groupedPeriodLabel = (period: AccountCreditsSnapshot["periodType"]): string => {
    if (period === "five_hour") return labels.fiveHourShort;
    if (period === "seven_day") return labels.sevenDayShort;
    if (period === "weekly") return labels.weeklyShort;
    if (period === "monthly") return labels.monthlyShort;
    return labels.fallback;
  };
  const sections = groupAccountCreditsWindows(credits, locale, periodLabel, groupedPeriodLabel);
  const windows: OpsQuotaWindow[] = [];
  for (const section of sections) {
    for (const item of section.windows) {
      const emptyCap = item.limit === 0;
      const scopeLabel = item.scopeLabel ?? section.title;
      windows.push({
        label: item.label,
        ...(scopeLabel ? { scopeLabel } : {}),
        usedPercent: emptyCap ? 100 : item.usedPercent,
        remainingPercent: emptyCap ? 0 : remainingPercent(item.usedPercent),
        tone: emptyCap ? "normal" : quotaTone(item.usedPercent),
        ...(item.resetsAt === undefined ? {} : { resetsAt: item.resetsAt }),
        ...(emptyCap ? { emptyCap: true } : {}),
      });
    }
  }
  return windows;
}

function extractCodexFallbackWindows(
  usage: CodexAccountUsageResult["usage"],
  labels: OpsQuotaPeriodLabels,
): OpsQuotaWindow[] {
  if (!usage) return [];
  const windows: OpsQuotaWindow[] = [];
  if (usage.planFiveHourUsedPercent !== undefined) {
    windows.push({
      label: labels.fiveHour,
      usedPercent: usage.planFiveHourUsedPercent,
      remainingPercent: remainingPercent(usage.planFiveHourUsedPercent),
      tone: quotaTone(usage.planFiveHourUsedPercent),
      ...(usage.planFiveHourResetsAtUnix === undefined
        ? {}
        : { resetsAt: usage.planFiveHourResetsAtUnix }),
    });
  }
  if (usage.planSevenDayUsedPercent !== undefined) {
    windows.push({
      label: labels.sevenDay,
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
  const candidates = windows.filter((window) => !window.emptyCap);
  if (candidates.length === 0) return undefined;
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
      : extractCodexFallbackWindows(usage.usage, input.labels);
    const tightest = pickTightestWindow(windows);
    if (!tightest) continue;
    const plan = codexPlanLabel(account.planType);
    const accountLabel = account.email ?? account.label;
    results.push({
      id: uniqueId(`codex:${account.accountId}`),
      harnessId: "codex",
      harnessName: "Codex",
      shortName: "Codex",
      ...(accountLabel ? { accountLabel } : {}),
      ...(plan ? { plan } : {}),
      tightest,
      windows,
    });
  }

  for (const inspection of input.harnessInspections) {
    const reported = inspection.accounts ?? (inspection.account ? [inspection.account] : []);
    reported.forEach((account, index) => {
      const windows = account.credits
        ? extractCreditsWindows(account.credits, input.locale, input.labels)
        : [];
      const tightest = pickTightestWindow(windows);
      if (!tightest && !account.balance) return;
      const accountLabel = account.email ?? account.label ?? account.balance?.label;
      const baseId = accountLabel
        ? `${inspection.harnessId}:${String(index)}:${accountLabel}`
        : `${inspection.harnessId}:${String(index)}`;
      results.push({
        id: uniqueId(baseId),
        harnessId: inspection.harnessId,
        harnessName: inspection.harnessName,
        shortName: shortHarnessName(inspection.harnessId, inspection.harnessName),
        ...(accountLabel && accountLabel !== inspection.harnessName ? { accountLabel } : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(tightest ? { tightest } : {}),
        // Omit empty-cap-only placeholder windows when falling back to a prepaid balance.
        windows: tightest ? windows : [],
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
}

/**
 * Reconciles a quota fetch against previously loaded accounts so transient RPC failures
 * never wipe existing quotas or advance the refresh timestamp.
 */
export function reconcileFetchedAccountQuotas(
  previous: readonly OpsAccountQuota[],
  outcome: AccountQuotaFetchOutcome,
): { readonly accounts: readonly OpsAccountQuota[]; readonly shouldAdvanceTimestamp: boolean } {
  if (!outcome.codexOk && !outcome.harnessOk) {
    return { accounts: previous, shouldAdvanceTimestamp: false };
  }
  if (outcome.codexOk && outcome.harnessOk) {
    return { accounts: outcome.accounts, shouldAdvanceTimestamp: true };
  }
  const codexPart = outcome.codexOk
    ? outcome.accounts.filter((account) => account.harnessId === "codex")
    : previous.filter((account) => account.harnessId === "codex");
  const harnessPart = outcome.harnessOk
    ? outcome.accounts.filter((account) => account.harnessId !== "codex")
    : previous.filter((account) => account.harnessId !== "codex");
  return {
    accounts: sortAccountQuotas([...codexPart, ...harnessPart]),
    shouldAdvanceTimestamp: false,
  };
}

export function summarizeCliUpdates(checks: readonly HarnessCliCheckInput[]): OpsCliUpdate[] {
  return checks
    .filter(
      ({ state }) =>
        state.updateAvailable &&
        state.canUpdate &&
        state.versionKind !== "application" &&
        state.latestVersion.trim().length > 0 &&
        state.latestVersion.toLowerCase() !== "unknown",
    )
    .map(({ plugin, state }) => ({
      harnessId: plugin.id,
      harnessName: plugin.name,
      currentVersion: state.currentVersion,
      latestVersion: state.latestVersion,
      canUpdate: state.canUpdate,
      versionKind: state.versionKind ?? "cli",
    }))
    .sort((left, right) => left.harnessName.localeCompare(right.harnessName));
}

export const QUOTA_POPOVER_MAX_HEIGHT = 440;

/**
 * Computes the floating orb's vertical anchor position using the exact intersection of pixel
 * safety margins and the persisted ratio bounds so drag release never snaps or jumps.
 */
export function computeClampedOrbTopPx(
  ratio: number,
  viewportHeight: number,
  mobile: boolean,
  hasCustomPosition: boolean,
): number {
  const safeHeight = Math.max(1, viewportHeight);
  const effectiveRatio = mobile && !hasCustomPosition ? 0.24 : ratio;
  const minPx = mobile ? 76 : 84;
  const maxPx = Math.max(minPx, safeHeight - (mobile ? 210 : 140));
  const minRatioPx = Math.ceil(safeHeight * MIN_ORB_TOP_RATIO);
  const maxRatioPx = Math.floor(safeHeight * MAX_ORB_TOP_RATIO);
  const minTop = Math.max(minPx, minRatioPx);
  const maxTop = Math.max(minTop, Math.min(maxPx, maxRatioPx));
  return Math.round(Math.min(maxTop, Math.max(minTop, safeHeight * effectiveRatio)));
}

/**
 * Computes the quota popover's `top`, `right`, and `maxHeight` clamped to the actual available
 * viewport height so the footer (including the hide button) is never clipped off-screen.
 */
export function computeQuotaPopoverLayout(
  orbTopPx: number,
  viewportHeight: number,
  mobile: boolean,
): { readonly top: number; readonly right: number; readonly maxHeight: number } {
  const safeHeight = Math.max(200, viewportHeight);
  const topMargin = mobile ? 68 : 16;
  const bottomMargin = 16;
  const preferredTop = mobile ? orbTopPx + 46 : orbTopPx - 24;
  const viewportBudget = Math.max(160, safeHeight - topMargin - bottomMargin);
  const targetHeight = Math.min(QUOTA_POPOVER_MAX_HEIGHT, viewportBudget);
  const maxTop = Math.max(topMargin, safeHeight - bottomMargin - targetHeight);
  const top = Math.round(Math.min(maxTop, Math.max(topMargin, preferredTop)));
  const maxHeight = Math.max(
    160,
    Math.min(QUOTA_POPOVER_MAX_HEIGHT, safeHeight - bottomMargin - top),
  );
  return { top, right: mobile ? 12 : 62, maxHeight };
}

export function selectOrbQuotas(
  accounts: readonly OpsAccountQuota[],
  maxOrbs = 3,
): {
  readonly visible: readonly OpsAccountQuota[];
  readonly overflowCount: number;
} {
  const percentageAccounts = accounts.filter((account) => account.tightest !== undefined);
  const source = percentageAccounts.length > 0 ? percentageAccounts : accounts;
  const visible = source.slice(0, maxOrbs);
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
