import { parseHostUsage, type HostUsage } from "@codexhost/harness-adapter";
import type { AccountCreditBalance, AccountCreditsSnapshot } from "@codexhost/shared-contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function finitePercent(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : undefined;
}

function optionalResetUnix(value: unknown): number | undefined {
  const numeric = nonNegativeSafeInteger(value);
  if (numeric !== undefined) return numeric;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms >= 0) {
      return Math.floor(ms / 1_000);
    }
  }
  return undefined;
}

function parseResetUnixFromWindow(
  value: Record<string, unknown>,
  nowMs: number,
): number | undefined {
  const direct =
    optionalResetUnix(value.resetsAt) ??
    optionalResetUnix(value.resets_at) ??
    optionalResetUnix(value.reset_at) ??
    optionalResetUnix(value.resetAt);
  if (direct !== undefined) return direct;
  const afterSeconds = finiteNumber(value.reset_after_seconds ?? value.resetAfterSeconds);
  if (afterSeconds !== undefined && afterSeconds >= 0) {
    return Math.floor(nowMs / 1_000) + Math.round(afterSeconds);
  }
  return undefined;
}

function parseWindowDurationMins(value: Record<string, unknown>): number | undefined {
  const directMins = positiveSafeInteger(value.windowDurationMins ?? value.window_duration_mins);
  if (directMins !== undefined) return directMins;
  const windowSeconds = finiteNumber(value.limit_window_seconds ?? value.limitWindowSeconds);
  if (windowSeconds !== undefined && windowSeconds > 0) {
    const mins = Math.round(windowSeconds / 60);
    return Number.isSafeInteger(mins) && mins > 0 ? mins : undefined;
  }
  return undefined;
}

function classifyWindowPeriod(windowDurationMins: number): {
  readonly periodType: AccountCreditsSnapshot["periodType"];
  readonly label?: string;
  readonly localizations?: AccountCreditsSnapshot["localizations"];
} {
  if (windowDurationMins === 300) return { periodType: "five_hour" };
  if (windowDurationMins === 1_440) return { periodType: "daily" };
  if (windowDurationMins === 10_080) return { periodType: "seven_day" };
  // 28–31 days (e.g. Free plan 30-day window = 43,200 mins / 2,592,000s).
  if (windowDurationMins >= 40_320 && windowDurationMins <= 44_640) {
    return { periodType: "monthly" };
  }
  if (windowDurationMins >= 1_440 && windowDurationMins % 1_440 === 0) {
    const days = windowDurationMins / 1_440;
    return {
      periodType: "unknown",
      label: days === 1 ? "1-day limit" : `${days}-day limit`,
      localizations: { "zh-CN": { label: `${days} 天额度` } },
    };
  }
  if (windowDurationMins >= 60 && windowDurationMins % 60 === 0) {
    const hours = windowDurationMins / 60;
    return {
      periodType: "unknown",
      label: hours === 1 ? "1-hour limit" : `${hours}-hour limit`,
      localizations: { "zh-CN": { label: `${hours} 小时额度` } },
    };
  }
  return {
    periodType: "unknown",
    label: "Allowance",
    localizations: { "zh-CN": { label: "使用限额" } },
  };
}

export interface CodexRateLimitWindow {
  readonly usedPercent: number;
  readonly periodType: AccountCreditsSnapshot["periodType"];
  readonly windowDurationMins?: number;
  readonly resetsAtUnix?: number;
  readonly label?: string;
  readonly localizations?: AccountCreditsSnapshot["localizations"];
  readonly used?: number;
  readonly limit?: number;
  readonly unit?: string;
}

export interface CodexRateLimitSnapshot {
  readonly primary: CodexRateLimitWindow | null;
  readonly secondary: CodexRateLimitWindow | null;
  readonly creditBalance: AccountCreditBalance | null;
  readonly planType?: string;
}

function parseRateLimitWindow(value: unknown, nowMs: number): CodexRateLimitWindow | null {
  if (!isRecord(value)) return null;
  const usedPercent = finitePercent(value.usedPercent ?? value.used_percent);
  const windowDurationMins = parseWindowDurationMins(value);
  if (usedPercent === undefined || windowDurationMins === undefined) {
    return null;
  }
  const resetsAtUnix = parseResetUnixFromWindow(value, nowMs);
  const classified = classifyWindowPeriod(windowDurationMins);
  return {
    usedPercent,
    periodType: classified.periodType,
    windowDurationMins,
    ...(resetsAtUnix !== undefined ? { resetsAtUnix } : {}),
    ...(classified.label ? { label: classified.label } : {}),
    ...(classified.localizations ? { localizations: classified.localizations } : {}),
  };
}

function normalizeSpendControlUnit(raw: unknown): string | undefined {
  const trimmed = nonEmptyString(raw);
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "credit" || lower === "credits") return "credits";
  if (/^[a-z]{3}$/u.test(lower)) return trimmed.toUpperCase();
  return trimmed.slice(0, 32);
}

function parseSpendControlWindow(
  container: Record<string, unknown>,
  nowMs: number,
): CodexRateLimitWindow | null {
  const spendControl = isRecord(container.spend_control)
    ? container.spend_control
    : isRecord(container.spendControl)
      ? container.spendControl
      : null;
  const candidate =
    (spendControl && isRecord(spendControl.individual_limit)
      ? spendControl.individual_limit
      : null) ??
    (spendControl && isRecord(spendControl.individualLimit)
      ? spendControl.individualLimit
      : null) ??
    (isRecord(container.individualLimit) ? container.individualLimit : null) ??
    (isRecord(container.individual_limit) ? container.individual_limit : null);
  if (!candidate) return null;

  const limit = finiteNumber(candidate.limit ?? candidate.limit_amount ?? candidate.limitAmount);
  const used = finiteNumber(candidate.used ?? candidate.used_amount ?? candidate.usedAmount);
  let usedPercent: number | undefined;
  if (used !== undefined && used >= 0 && limit !== undefined && limit > 0) {
    usedPercent = Math.min(100, Math.max(0, (used / limit) * 100));
  } else {
    usedPercent = finitePercent(candidate.usedPercent ?? candidate.used_percent);
  }
  if (usedPercent === undefined) return null;

  const windowDurationMins = parseWindowDurationMins(candidate);
  const periodType: AccountCreditsSnapshot["periodType"] =
    windowDurationMins !== undefined
      ? classifyWindowPeriod(windowDurationMins).periodType
      : "unknown";
  const resetsAtUnix =
    parseResetUnixFromWindow(candidate, nowMs) ??
    optionalResetUnix(candidate.period_end ?? candidate.periodEnd);
  const unit = normalizeSpendControlUnit(candidate.unit);

  return {
    usedPercent,
    periodType,
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
    ...(resetsAtUnix !== undefined ? { resetsAtUnix } : {}),
    label: "Spending limit",
    localizations: { "zh-CN": { label: "消费限额" } },
    ...(used !== undefined && used >= 0 ? { used } : {}),
    ...(limit !== undefined && limit >= 0 ? { limit } : {}),
    ...(unit ? { unit } : {}),
  };
}

function parseCreditBalance(rawCredits: unknown): AccountCreditBalance | null {
  if (!isRecord(rawCredits)) return null;
  const unlimited = rawCredits.unlimited === true;
  if (unlimited) {
    return { unlimited: true };
  }
  const hasCredits = (rawCredits.hasCredits ?? rawCredits.has_credits) === true;
  if (!hasCredits) return null;

  const rawBalance = rawCredits.balance;
  if (
    rawBalance === null ||
    rawBalance === undefined ||
    (typeof rawBalance === "string" && rawBalance.trim() === "")
  ) {
    // Workspace shared pool: credits are enabled without a fixed individual numeric balance.
    return { balance: null };
  }
  const parsed = finiteNumber(rawBalance);
  if (parsed === undefined || parsed <= 0) {
    return null;
  }
  return { balance: parsed };
}

function isNonGenericCodexBucket(value: Record<string, unknown>): boolean {
  const limitId = value.limitId ?? value.limit_id ?? value.metered_limit_name;
  return limitId !== undefined && limitId !== null && limitId !== "" && limitId !== "codex";
}

function parseSnapshotCandidate(
  value: unknown,
  options: { genericOnly?: boolean; nowMs: number },
): CodexRateLimitSnapshot | null {
  if (!isRecord(value)) return null;
  if (options.genericOnly && isNonGenericCodexBucket(value)) {
    // Rolling notifications can carry a model-specific snapshot (for
    // example, GPT-5.3-Codex-Spark). It must not replace the account-wide
    // `codex` bucket in the Usage popover.
    return null;
  }

  const rateLimit = isRecord(value.rate_limit)
    ? value.rate_limit
    : isRecord(value.rateLimit)
      ? value.rateLimit
      : null;

  let primary = parseRateLimitWindow(
    value.primary ?? rateLimit?.primary_window ?? rateLimit?.primaryWindow,
    options.nowMs,
  );
  const secondary = parseRateLimitWindow(
    value.secondary ?? rateLimit?.secondary_window ?? rateLimit?.secondaryWindow,
    options.nowMs,
  );
  if (!primary && !secondary) {
    primary = parseSpendControlWindow(value, options.nowMs);
  }
  const creditBalance = parseCreditBalance(value.credits);
  const planType = nonEmptyString(value.planType ?? value.plan_type)?.toLowerCase();

  if (!primary && !secondary && !creditBalance) return null;
  return {
    primary,
    secondary,
    creditBalance,
    ...(planType ? { planType } : {}),
  };
}

function snapshotCandidates(value: unknown, nowMs: number): CodexRateLimitSnapshot[] {
  if (!isRecord(value)) return [];
  const result = isRecord(value.result) ? value.result : value;
  if (!isRecord(result)) return [];
  const candidates: CodexRateLimitSnapshot[] = [];

  // Official app-server shape: `{ result: { rateLimits } }` or `{ rateLimits }`.
  const fromRateLimits = parseSnapshotCandidate(result.rateLimits, {
    genericOnly: true,
    nowMs,
  });
  if (fromRateLimits) candidates.push(fromRateLimits);

  // Notification shape: `{ params: { rateLimits } }`.
  const notificationParams = isRecord(value.params) ? value.params : undefined;
  const fromNotification = parseSnapshotCandidate(notificationParams?.rateLimits, {
    genericOnly: true,
    nowMs,
  });
  if (fromNotification) candidates.push(fromNotification);

  // Direct wham/usage or direct snapshot payload (`{ rate_limit, credits, spend_control }`).
  if (candidates.length === 0) {
    const direct = parseSnapshotCandidate(result, { genericOnly: true, nowMs });
    if (direct) candidates.push(direct);
  }

  return candidates;
}

function snapshotScore(candidate: CodexRateLimitSnapshot): number {
  let score = 0;
  for (const window of [candidate.primary, candidate.secondary]) {
    if (!window) continue;
    score += window.windowDurationMins === 300 || window.windowDurationMins === 10_080 ? 4 : 2;
  }
  if (candidate.creditBalance) score += 1;
  return score;
}

/**
 * Parses a full structured Codex rate-limit snapshot (including monthly/daily/spend-control
 * windows and coexisting Credits balance) from either `codex app-server` camelCase replies
 * or `chatgpt.com/backend-api/wham/usage` snake_case payloads.
 */
export function observeCodexRateLimitSnapshot(
  value: unknown,
  options?: { readonly nowMs?: number },
): CodexRateLimitSnapshot | null {
  const nowMs = options?.nowMs ?? Date.now();
  const candidate = snapshotCandidates(value, nowMs).sort(
    (left, right) => snapshotScore(right) - snapshotScore(left),
  )[0];
  return candidate ?? null;
}

function applyFiveHourOrSevenDayWindow(
  target: Partial<HostUsage>,
  window: CodexRateLimitWindow | null,
): void {
  if (!window) return;
  const prefix =
    window.windowDurationMins === 300
      ? "planFiveHour"
      : window.windowDurationMins === 10_080
        ? "planSevenDay"
        : null;
  if (!prefix) return;
  target[`${prefix}UsedPercent` as "planFiveHourUsedPercent" | "planSevenDayUsedPercent"] =
    window.usedPercent;
  if (window.resetsAtUnix !== undefined) {
    target[`${prefix}ResetsAtUnix` as "planFiveHourResetsAtUnix" | "planSevenDayResetsAtUnix"] =
      window.resetsAtUnix;
  }
}

export function observeCodexRateLimits(value: unknown): Partial<HostUsage> | null {
  const snapshot = observeCodexRateLimitSnapshot(value);
  if (!snapshot) return null;
  const usage: Partial<HostUsage> = {};
  applyFiveHourOrSevenDayWindow(usage, snapshot.primary);
  applyFiveHourOrSevenDayWindow(usage, snapshot.secondary);
  try {
    return Object.keys(usage).length > 0 ? parseHostUsage(usage) : null;
  } catch {
    return null;
  }
}

export interface CodexRateLimitResetCredits {
  availableCount: number;
  nextExpiresAtUnix?: number;
  expiresAtUnix?: number[];
}

function parseAvailableCount(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "bigint" && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  return undefined;
}

function rateLimitResetCreditsSummary(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const result = isRecord(value.result) ? value.result : value;
  if (isRecord(result)) {
    if (isRecord(result.rateLimitResetCredits)) return result.rateLimitResetCredits;
    if (isRecord(result.rate_limit_reset_credits)) return result.rate_limit_reset_credits;
  }
  const params = isRecord(value.params) ? value.params : undefined;
  if (params) {
    if (isRecord(params.rateLimitResetCredits)) return params.rateLimitResetCredits;
    if (isRecord(params.rate_limit_reset_credits)) return params.rate_limit_reset_credits;
  }
  return null;
}

/**
 * Extracts sorted unix-second expiry timestamps for available reset credit cards from
 * `credits` arrays returned by either `account/rateLimits/read` or `GET /wham/rate-limit-reset-credits`.
 */
export function parseCodexResetCreditExpiries(value: unknown): number[] {
  let list: unknown[] | null = null;
  if (Array.isArray(value)) {
    list = value;
  } else if (isRecord(value)) {
    if (Array.isArray(value.credits)) list = value.credits;
    else if (Array.isArray(value.items)) list = value.items;
    else if (Array.isArray(value.rate_limit_reset_credits)) list = value.rate_limit_reset_credits;
    else if (
      isRecord(value.rate_limit_reset_credits) &&
      Array.isArray(value.rate_limit_reset_credits.credits)
    ) {
      list = value.rate_limit_reset_credits.credits;
    } else if (
      isRecord(value.rateLimitResetCredits) &&
      Array.isArray(value.rateLimitResetCredits.credits)
    ) {
      list = value.rateLimitResetCredits.credits;
    }
  }
  if (!list) return [];
  const expiresAtUnix: number[] = [];
  for (const credit of list) {
    if (!isRecord(credit)) continue;
    if (credit.status !== undefined && credit.status !== "available") continue;
    const expiresAt = optionalResetUnix(credit.expiresAt ?? credit.expires_at);
    if (expiresAt === undefined) continue;
    expiresAtUnix.push(expiresAt);
  }
  expiresAtUnix.sort((left, right) => left - right);
  return expiresAtUnix;
}

export function observeCodexRateLimitResetCredits(
  value: unknown,
): CodexRateLimitResetCredits | null {
  const summary = rateLimitResetCreditsSummary(value);
  if (!summary) return null;
  const availableCount = parseAvailableCount(summary.availableCount ?? summary.available_count);
  if (availableCount === undefined || availableCount === 0) return null;
  const expiresAtUnix = parseCodexResetCreditExpiries(summary.credits);
  const nextExpiresAtUnix = expiresAtUnix[0];
  return {
    availableCount,
    ...(nextExpiresAtUnix !== undefined ? { nextExpiresAtUnix } : {}),
    ...(expiresAtUnix.length > 0 ? { expiresAtUnix } : {}),
  };
}

function isoFromUnix(unixSeconds: number): string {
  return new Date(unixSeconds * 1_000).toISOString();
}

function projectResetCredits(
  resetCredits: CodexRateLimitResetCredits | null | undefined,
): AccountCreditsSnapshot["resetCredits"] | undefined {
  if (!resetCredits || resetCredits.availableCount <= 0) return undefined;
  return {
    availableCount: resetCredits.availableCount,
    ...(resetCredits.nextExpiresAtUnix !== undefined
      ? { nextExpiresAt: isoFromUnix(resetCredits.nextExpiresAtUnix) }
      : {}),
    ...(resetCredits.expiresAtUnix && resetCredits.expiresAtUnix.length > 0
      ? { expiresAt: resetCredits.expiresAtUnix.map(isoFromUnix) }
      : {}),
  };
}

function secondaryProductName(window: CodexRateLimitWindow): string {
  if (window.label) return window.label;
  if (window.periodType === "five_hour") return "5-hour window";
  if (window.periodType === "daily") return "Daily window";
  if (window.periodType === "seven_day") return "7-day window";
  if (window.periodType === "weekly") return "Weekly window";
  if (window.periodType === "monthly") return "Monthly window";
  return "Allowance";
}

/**
 * Projects a structured Codex rate-limit snapshot (any supported period, spend control,
 * reset credits, and coexisting Credits balance) into the shared `AccountCreditsSnapshot`.
 */
export function projectCodexRateLimitSnapshotToCredits(
  snapshot: CodexRateLimitSnapshot | null | undefined,
  resetCredits?: CodexRateLimitResetCredits | null,
): AccountCreditsSnapshot | null {
  if (!snapshot) return null;
  const projectedResetCredits = projectResetCredits(resetCredits);
  const creditBalance = snapshot.creditBalance ?? undefined;

  const rawWindows = [snapshot.primary, snapshot.secondary].filter(
    (window): window is CodexRateLimitWindow => window !== null,
  );
  if (rawWindows.length === 0) {
    if (!creditBalance) return null;
    return {
      periodType: "unknown",
      creditBalance,
      ...(projectedResetCredits ? { resetCredits: projectedResetCredits } : {}),
    };
  }

  // Keep 5-hour window primary when paired with a 7-day window.
  const ordered =
    rawWindows.length === 2 &&
    rawWindows[0]!.periodType === "seven_day" &&
    rawWindows[1]!.periodType === "five_hour"
      ? [rawWindows[1]!, rawWindows[0]!]
      : rawWindows;

  const [primary, secondary] = ordered;
  if (!primary) return null;

  const projectedSecondary = secondary
    ? {
        product: secondaryProductName(secondary),
        periodType: secondary.periodType,
        usagePercent: secondary.usedPercent,
        ...(secondary.resetsAtUnix !== undefined
          ? { resetsAt: isoFromUnix(secondary.resetsAtUnix) }
          : {}),
        ...(secondary.localizations ? { localizations: secondary.localizations } : {}),
        ...(secondary.used !== undefined ? { used: secondary.used } : {}),
        ...(secondary.limit !== undefined ? { limit: secondary.limit } : {}),
        ...(secondary.unit ? { unit: secondary.unit } : {}),
      }
    : undefined;

  return {
    usedPercent: primary.usedPercent,
    periodType: primary.periodType,
    ...(primary.label ? { label: primary.label } : {}),
    ...(primary.localizations ? { localizations: primary.localizations } : {}),
    ...(primary.used !== undefined ? { used: primary.used } : {}),
    ...(primary.limit !== undefined ? { limit: primary.limit } : {}),
    ...(primary.unit ? { unit: primary.unit } : {}),
    ...(primary.resetsAtUnix !== undefined ? { resetsAt: isoFromUnix(primary.resetsAtUnix) } : {}),
    ...(projectedSecondary ? { productUsage: [projectedSecondary] } : {}),
    ...(projectedResetCredits ? { resetCredits: projectedResetCredits } : {}),
    ...(creditBalance ? { creditBalance } : {}),
  };
}

/**
 * Projects the account-wide Codex rate-limit fields into the shared Credits
 * snapshot consumed by the renderer's pill/popover. Model-specific buckets
 * have already been excluded by observeCodexRateLimits.
 */
export function projectCodexRateLimitsToCredits(
  usage: Partial<HostUsage> | null | undefined,
  resetCredits?: CodexRateLimitResetCredits | null,
): AccountCreditsSnapshot | null {
  if (!usage) return null;
  const hasFiveHour = usage.planFiveHourUsedPercent !== undefined;
  const hasSevenDay = usage.planSevenDayUsedPercent !== undefined;
  if (!hasFiveHour && !hasSevenDay) return null;

  const usedPercent = hasFiveHour ? usage.planFiveHourUsedPercent : usage.planSevenDayUsedPercent;
  if (usedPercent === undefined) return null;
  const resetsAtUnix = hasFiveHour
    ? usage.planFiveHourResetsAtUnix
    : usage.planSevenDayResetsAtUnix;
  const secondary =
    hasFiveHour && hasSevenDay && usage.planSevenDayUsedPercent !== undefined
      ? {
          product: "7-day window",
          periodType: "seven_day" as const,
          usagePercent: usage.planSevenDayUsedPercent,
          ...(usage.planSevenDayResetsAtUnix !== undefined
            ? { resetsAt: isoFromUnix(usage.planSevenDayResetsAtUnix) }
            : {}),
        }
      : undefined;
  const projectedResetCredits = projectResetCredits(resetCredits);

  return {
    usedPercent,
    periodType: hasFiveHour ? "five_hour" : "seven_day",
    ...(resetsAtUnix !== undefined ? { resetsAt: isoFromUnix(resetsAtUnix) } : {}),
    ...(secondary ? { productUsage: [secondary] } : {}),
    ...(projectedResetCredits ? { resetCredits: projectedResetCredits } : {}),
  };
}
