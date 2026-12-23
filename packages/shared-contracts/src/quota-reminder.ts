import { groupAccountCreditsWindows } from "./account-credits-presentation.js";
import type { AccountCreditsSnapshot } from "./thread-usage.js";

/** Browser-local storage keys and event shared by Web settings, Quota Orb, and Accounts settings. */
export const QUOTA_REMINDER_THRESHOLD_STORAGE_KEY = "codexhost.quotaReminder.thresholdPercent";
export const QUOTA_REMINDER_DISMISSED_STORAGE_KEY = "codexhost.quotaReminder.dismissedKeys";
export const QUOTA_REMINDER_CHANGE_EVENT = "codexhost:quota-reminder-changed";

export const QUOTA_REMINDER_PRESET_THRESHOLDS = [0, 10, 20, 30] as const;
export type QuotaReminderThreshold = (typeof QUOTA_REMINDER_PRESET_THRESHOLDS)[number];

export const DEFAULT_QUOTA_REMINDER_THRESHOLD: QuotaReminderThreshold = 20;

export interface LowQuotaReminderWindow {
  /** Stable identifier for this window within an account snapshot. */
  readonly windowKey: string;
  /** Human-readable model-group / window label. */
  readonly label: string;
  readonly scopeLabel?: string;
  readonly remainingPercent: number;
  readonly resetsAt?: string;
}

/** Coerce any stored or input threshold to one of the supported preset values. */
export function normalizeQuotaReminderThreshold(raw: unknown): QuotaReminderThreshold {
  const numeric =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim() !== ""
        ? Number(raw.trim())
        : Number.NaN;
  if (numeric === 0) return 0;
  if (numeric === 10) return 10;
  if (numeric === 20) return 20;
  if (numeric === 30) return 30;
  return DEFAULT_QUOTA_REMINDER_THRESHOLD;
}

/**
 * Evaluates ONLY an existing AccountCreditsSnapshot and returns percentage windows whose
 * remaining quota is at or below `thresholdPercent`, ordered from tightest to loosest.
 * Never probes standby slots or fabricates missing data.
 */
export function evaluateLowQuotaWindows(
  credits: AccountCreditsSnapshot | null | undefined,
  thresholdPercent: number,
  locale: string,
  periodLabel: (period: AccountCreditsSnapshot["periodType"]) => string,
  groupedPeriodLabel: (period: AccountCreditsSnapshot["periodType"]) => string = periodLabel,
): LowQuotaReminderWindow[] {
  if (!credits || !Number.isFinite(thresholdPercent) || thresholdPercent <= 0) return [];
  const sections = groupAccountCreditsWindows(credits, locale, periodLabel, groupedPeriodLabel);
  const matches: LowQuotaReminderWindow[] = [];

  for (const section of sections) {
    for (const window of section.windows) {
      if (!Number.isFinite(window.usedPercent)) continue;
      // Skip explicit empty caps (limit === 0) where there is no real quota pool to warn on.
      if (window.limit === 0) continue;
      const remainingPercent = Math.min(100, Math.max(0, 100 - window.usedPercent));
      if (remainingPercent > thresholdPercent) continue;
      const scopeLabel = section.title ?? window.scopeLabel;
      const displayLabel = scopeLabel ? `${scopeLabel} · ${window.label}` : window.label;
      const windowKey = [
        section.id ?? scopeLabel ?? "",
        window.periodType ?? "",
        window.label,
      ].join("::");
      matches.push({
        windowKey,
        label: displayLabel,
        ...(scopeLabel ? { scopeLabel } : {}),
        remainingPercent,
        ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      });
    }
  }

  matches.sort((left, right) => left.remainingPercent - right.remainingPercent);
  return matches;
}

/** Builds a cycle-scoped dismissal key so dismissing only silences this reset window. */
export function buildQuotaReminderDismissKey(input: {
  readonly harnessId: string;
  readonly accountKey: string;
  readonly windowKey: string;
  readonly resetsAt?: string | number | undefined;
}): string {
  const resetToken =
    input.resetsAt === undefined || input.resetsAt === null ? "no-reset" : String(input.resetsAt);
  return `${input.harnessId}|${input.accountKey}|${input.windowKey}|${resetToken}`;
}
