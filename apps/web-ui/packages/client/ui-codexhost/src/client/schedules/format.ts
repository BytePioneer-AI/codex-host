/** Human-readable formatting helpers for schedule triggers, timestamps, and time zones. */
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import {
  formatZonedDatetimeLocal,
  parseZonedIsoTimestamp,
  type ScheduleRecord,
  type ScheduleTrigger,
} from "@codexhost/shared-contracts/schedules";
import type { SchedulesLocaleKey } from "./locales.ts";

const COMMON_TIMEZONES = [
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Singapore",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Sao_Paulo",
  "Australia/Sydney",
  "Pacific/Auckland",
  "UTC",
] as const;

export function detectLocalTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim().length > 0) return tz;
  } catch {
    // Fallback to UTC when Intl timezone lookup is unavailable.
  }
  return "UTC";
}

export function buildTimezoneOptions(extraTimezone?: string): readonly string[] {
  const local = detectLocalTimezone();
  const seen = new Set<string>();
  const result: string[] = [];
  const push = (tz: string | undefined): void => {
    if (!tz) return;
    const trimmed = tz.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    result.push(trimmed);
  };
  push(local);
  push(extraTimezone);
  for (const tz of COMMON_TIMEZONES) push(tz);
  try {
    const supported = (
      Intl as unknown as { supportedValuesOf?: (key: string) => readonly string[] }
    ).supportedValuesOf?.("timeZone");
    if (Array.isArray(supported)) {
      for (const tz of supported) push(tz);
    }
  } catch {
    // Older JS engines without Intl.supportedValuesOf fall back to the curated list.
  }
  return result;
}

export function padTwo(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, "0");
}

export function formatTimeHm(hour: number, minute: number): string {
  return `${padTwo(hour)}:${padTwo(minute)}`;
}

export function formatScheduleTimestamp(
  epochMs: number,
  options?: {
    readonly timezone?: string | undefined;
    readonly locale?: string | undefined;
    readonly includeYear?: boolean | undefined;
  },
): string {
  try {
    const now = new Date();
    const target = new Date(epochMs);
    const sameYear = now.getFullYear() === target.getFullYear();
    return new Intl.DateTimeFormat(options?.locale || undefined, {
      ...(options?.timezone ? { timeZone: options.timezone } : {}),
      ...(options?.includeYear || !sameYear ? { year: "numeric" } : {}),
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(target);
  } catch {
    return new Date(epochMs).toLocaleString();
  }
}

export function formatScheduleDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${String(totalSec)}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  if (minutes < 60)
    return seconds > 0 ? `${String(minutes)}m ${String(seconds)}s` : `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin > 0 ? `${String(hours)}h ${String(remMin)}m` : `${String(hours)}h`;
}

export function formatTriggerSummary(
  trigger: ScheduleTrigger,
  t: TranslateNS<"codexhostSchedules">,
  locale?: string,
): string {
  switch (trigger.kind) {
    case "once":
      return t("trigger.summary.once", {
        time: formatScheduleTimestamp(trigger.runAt, { timezone: trigger.timezone, locale }),
      });
    case "every": {
      const mins = trigger.intervalMinutes;
      if (mins >= 60 && mins % 60 === 0) {
        return t("trigger.summary.everyHours", { hours: String(mins / 60) });
      }
      if (mins > 60) {
        return t("trigger.summary.everyHoursMinutes", {
          hours: String(Math.floor(mins / 60)),
          minutes: String(mins % 60),
        });
      }
      return t("trigger.summary.everyMinutes", { minutes: String(mins) });
    }
    case "daily":
      return t("trigger.summary.daily", { time: formatTimeHm(trigger.hour, trigger.minute) });
    case "weekly": {
      const ordered = [...trigger.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
      const prefix = t("weekday.prefix");
      const dayLabels = ordered.map(
        (day) => `${prefix}${t(`weekday.${String(day)}` as SchedulesLocaleKey)}`,
      );
      return t("trigger.summary.weekly", {
        days: dayLabels.join(" / "),
        time: formatTimeHm(trigger.hour, trigger.minute),
      });
    }
    case "cron":
      return t("trigger.summary.cron", { expression: trigger.expression });
  }
}

export function toDatetimeLocalValue(epochMs: number, timezone?: string): string {
  if (timezone && timezone.trim()) {
    return formatZonedDatetimeLocal(epochMs, timezone.trim());
  }
  const date = new Date(epochMs);
  const year = date.getFullYear();
  const month = padTwo(date.getMonth() + 1);
  const day = padTwo(date.getDate());
  const hour = padTwo(date.getHours());
  const minute = padTwo(date.getMinutes());
  return `${String(year)}-${month}-${day}T${hour}:${minute}`;
}

export function parseDatetimeLocalValue(raw: string, timezone?: string): number | null {
  if (!raw || !raw.trim()) return null;
  if (timezone && timezone.trim()) {
    return parseZonedIsoTimestamp(raw, timezone.trim());
  }
  const parsed = new Date(raw).getTime();
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function canResetScheduleBinding(schedule: ScheduleRecord): boolean {
  return (
    schedule.target.kind === "new_thread" &&
    schedule.target.sessionMode === "reuse" &&
    Boolean(schedule.target.boundThreadId)
  );
}
