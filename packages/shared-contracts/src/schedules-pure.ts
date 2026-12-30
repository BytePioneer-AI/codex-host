export const SCHEDULE_FORMAT_VERSION = 1 as const;
export const SCHEDULE_MIN_INTERVAL_MINUTES = 5;
export const SCHEDULE_MIN_INTERVAL_MS = SCHEDULE_MIN_INTERVAL_MINUTES * 60_000;
export const SCHEDULE_MISFIRE_GRACE_MS = 60_000;
export const SCHEDULE_MAX_ACTIVE = 100;
export const SCHEDULE_MAX_PROMPT_BYTES = 64 * 1024;
export const SCHEDULE_MAX_NAME_LENGTH = 120;
export const SCHEDULE_MAX_CONSECUTIVE_FAILURES = 5;
export const SCHEDULE_MAX_TERMINAL_RUNS = 100;
export const SCHEDULE_NO_REPLY_MARKER = "[[NO_REPLY]]";

export const SCHEDULES_LIST_METHOD = "codexhost/schedules/list";
export const SCHEDULES_GET_METHOD = "codexhost/schedules/get";
export const SCHEDULES_CREATE_METHOD = "codexhost/schedules/create";
export const SCHEDULES_UPDATE_METHOD = "codexhost/schedules/update";
export const SCHEDULES_DELETE_METHOD = "codexhost/schedules/delete";
export const SCHEDULES_PAUSE_METHOD = "codexhost/schedules/pause";
export const SCHEDULES_RESUME_METHOD = "codexhost/schedules/resume";
export const SCHEDULES_RUN_NOW_METHOD = "codexhost/schedules/run-now";
export const SCHEDULES_RUNS_LIST_METHOD = "codexhost/schedules/runs/list";
export const SCHEDULES_RESET_BINDING_METHOD = "codexhost/schedules/reset-binding";
export const SCHEDULES_CHANGED_EVENT = "codexhost/schedules/changed";

export const SCHEDULES_RPC_METHODS = [
  SCHEDULES_LIST_METHOD,
  SCHEDULES_GET_METHOD,
  SCHEDULES_CREATE_METHOD,
  SCHEDULES_UPDATE_METHOD,
  SCHEDULES_DELETE_METHOD,
  SCHEDULES_PAUSE_METHOD,
  SCHEDULES_RESUME_METHOD,
  SCHEDULES_RUN_NOW_METHOD,
  SCHEDULES_RUNS_LIST_METHOD,
  SCHEDULES_RESET_BINDING_METHOD,
] as const;

export type SchedulesRpcMethod = (typeof SCHEDULES_RPC_METHODS)[number];

export type ScheduleTrigger =
  | {
      readonly kind: "once";
      readonly runAt: number;
      readonly timezone: string;
    }
  | {
      readonly kind: "every";
      readonly intervalMinutes: number;
      readonly anchorAt?: number | undefined;
      readonly timezone: string;
    }
  | {
      readonly kind: "daily";
      readonly hour: number;
      readonly minute: number;
      readonly timezone: string;
    }
  | {
      readonly kind: "weekly";
      readonly weekdays: readonly number[];
      readonly hour: number;
      readonly minute: number;
      readonly timezone: string;
    }
  | {
      readonly kind: "cron";
      readonly expression: string;
      readonly timezone: string;
    };

export type ScheduleTarget =
  | {
      readonly kind: "thread";
      readonly threadId: string;
      readonly threadTitleSnapshot?: string | undefined;
      readonly harnessIdSnapshot?: string | undefined;
    }
  | {
      readonly kind: "new_thread";
      readonly sessionMode: "reuse" | "per_run";
      readonly boundThreadId?: string | undefined;
      readonly harnessId?: string | undefined;
      readonly roleSlug?: string | undefined;
      readonly model?: string | undefined;
      readonly thinkingOptionId?: string | undefined;
      readonly permissionModeId?: string | undefined;
      readonly cwd: string;
      readonly worktree?: string | undefined;
      readonly titlePrefix?: string | undefined;
      readonly showInSidebar?: boolean | undefined;
    }
  | {
      readonly kind: "group";
      readonly roomId: string;
      readonly roomNameSnapshot?: string | undefined;
      readonly mentionMode: "room_default" | "members" | "all";
      readonly targetMemberIds?: readonly string[] | undefined;
    };

export type ScheduleStatus = "active" | "paused" | "completed" | "auto_paused";
export type ScheduleBusyPolicy = "queue" | "skip";
export type ScheduleMisfirePolicy = "skip";
export type ScheduleRunTriggerKind = "scheduled" | "manual";

export type ScheduleRunStatus =
  | "queued"
  | "running"
  | "completed"
  | "completed_silent"
  | "failed"
  | "skipped_missed"
  | "skipped_busy"
  | "skipped_target_gone"
  | "interrupted";

export interface ScheduleDeliveryRef {
  readonly threadId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly roomId?: string | undefined;
  readonly messageSeq?: number | undefined;
  readonly messageId?: string | undefined;
  readonly mailboxCoalesced?: boolean | undefined;
}

export interface ScheduleRecord {
  readonly formatVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly status: ScheduleStatus;
  readonly autoPauseReason?: string | undefined;
  readonly trigger: ScheduleTrigger;
  readonly target: ScheduleTarget;
  readonly busyPolicy: ScheduleBusyPolicy;
  readonly misfirePolicy: ScheduleMisfirePolicy;
  readonly silentNoReply: boolean;
  readonly maxRuns?: number | undefined;
  readonly completedRuns: number;
  readonly consecutiveFailures: number;
  readonly runNumber: number;
  readonly checkedThrough: number;
  readonly nextRunAt: number | null;
  readonly lastRunAt?: number | undefined;
  readonly lastRunStatus?: ScheduleRunStatus | undefined;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Runtime host owner set by Web Peer Hub for remote Peer schedules (omitted for local). */
  readonly hostId?: string | undefined;
}

export interface ScheduleRunRecord {
  readonly runId: string;
  readonly runNumber: number;
  readonly scheduleId: string;
  readonly triggerKind: ScheduleRunTriggerKind;
  readonly scheduledFor: number;
  readonly startedAt: number;
  readonly finishedAt?: number | undefined;
  readonly status: ScheduleRunStatus;
  readonly occurrenceCount?: number | undefined;
  readonly deliveryRef?: ScheduleDeliveryRef | undefined;
  readonly summary?: string | undefined;
  readonly error?: string | undefined;
}

export interface GroupMessageScheduleMeta {
  readonly id: string;
  readonly name: string;
  readonly runId: string;
  readonly runNumber: number;
}

export interface ThreadScheduleRef {
  readonly scheduleId: string;
  readonly runId: string;
  readonly runNumber: number;
}

export interface ScheduleDeliveryMessageInput {
  readonly id: string;
  readonly runNumber: number;
  readonly name: string;
  readonly prompt: string;
}

export interface ParsedScheduleDeliveryMessage {
  readonly id: string;
  readonly runNumber: number;
  readonly name: string;
  readonly prompt: string;
}

export type ScheduleTriggerValidationResult =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

let cachedUtf8Encoder: TextEncoder | null | undefined;

export function scheduleUtf8ByteLength(text: string): number {
  if (cachedUtf8Encoder === undefined) {
    cachedUtf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  }
  if (cachedUtf8Encoder !== null) {
    return cachedUtf8Encoder.encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function escapeHeaderName(name: string): string {
  return name
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replace(/[\r\n]+/gu, " ");
}

function unescapeHeaderName(raw: string): string {
  return raw.replace(/\\(["\\])/gu, "$1");
}

/**
 * Format the text envelope delivered to a direct Thread by a scheduled run:
 * `[codexhost schedule id=<id> run=#<n> name="<name>"]\n<prompt>`
 */
export function formatScheduleDeliveryMessage(input: ScheduleDeliveryMessageInput): string {
  const escapedName = escapeHeaderName(input.name);
  return `[codexhost schedule id=${input.id} run=#${input.runNumber} name="${escapedName}"]\n${input.prompt}`;
}

const SCHEDULE_DELIVERY_HEADER_PATTERN =
  /^\[codexhost schedule id=([^\s\]]+) run=#(\d+) name="((?:[^"\\]|\\.)*)"\](?:\r?\n([\s\S]*))?$/u;

/** Parse a scheduled direct-Thread delivery envelope back into structured metadata and prompt. */
export function parseScheduleDeliveryMessage(text: string): ParsedScheduleDeliveryMessage | null {
  const match = SCHEDULE_DELIVERY_HEADER_PATTERN.exec(text);
  if (!match) return null;
  const id = match[1];
  const runNumberRaw = match[2];
  const rawName = match[3];
  if (!id || !runNumberRaw || rawName === undefined) return null;
  const runNumber = Number(runNumberRaw);
  if (!Number.isSafeInteger(runNumber) || runNumber < 1) return null;
  return {
    id,
    runNumber,
    name: unescapeHeaderName(rawName),
    prompt: match[4] ?? "",
  };
}

/** True when an Agent reply consists solely of the `[[NO_REPLY]]` silence marker. */
export function isScheduleNoReply(text: string): boolean {
  let candidate = text.trim();
  if (!candidate) return false;
  const fenced = /^(`{3,}|~{3,})[^\n]*\r?\n([\s\S]*?)\r?\n\1$/u.exec(candidate);
  if (fenced) {
    candidate = (fenced[2] ?? "").trim();
  }
  for (let pass = 0; pass < 3; pass += 1) {
    const prev = candidate;
    if (candidate.startsWith("**") && candidate.endsWith("**") && candidate.length > 4) {
      candidate = candidate.slice(2, -2).trim();
    } else if (candidate.startsWith("__") && candidate.endsWith("__") && candidate.length > 4) {
      candidate = candidate.slice(2, -2).trim();
    } else if (
      candidate.length > 2 &&
      ((candidate.startsWith("`") && candidate.endsWith("`")) ||
        (candidate.startsWith('"') && candidate.endsWith('"')) ||
        (candidate.startsWith("'") && candidate.endsWith("'")) ||
        (candidate.startsWith("*") && candidate.endsWith("*")) ||
        (candidate.startsWith("_") && candidate.endsWith("_")))
    ) {
      candidate = candidate.slice(1, -1).trim();
    }
    if (candidate === prev) break;
  }
  candidate = candidate.replace(/[.。!！]+$/u, "").trim();
  return candidate === SCHEDULE_NO_REPLY_MARKER;
}

const MAX_FORMATTER_CACHE = 64;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (formatter) return formatter;
  formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (formatterCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = formatterCache.keys().next().value;
    if (oldest !== undefined) formatterCache.delete(oldest);
  }
  formatterCache.set(timezone, formatter);
  return formatter;
}

/** Validate that `timezone` is a recognized IANA time zone identifier. */
export function isValidIanaTimezone(timezone: string): boolean {
  if (typeof timezone !== "string") return false;
  const trimmed = timezone.trim();
  if (!trimmed || trimmed !== timezone) return false;
  if (/^[+-]\d{2}:?\d{2}$/u.test(trimmed)) return false;
  try {
    getZonedFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function getZonedParts(epochMs: number, timezone: string): ZonedParts {
  const formatter = getZonedFormatter(timezone);
  const parts = formatter.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      default:
        break;
    }
  }
  if (hour === 24) hour = 0;
  return { year, month, day, hour, minute, second };
}

function wallAsUtcMs(epochMs: number, timezone: string): number {
  const p = getZonedParts(epochMs, timezone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
}

function timezoneOffsetMs(epochMs: number, timezone: string): number {
  const floored = Math.floor(epochMs / 1000) * 1000;
  return wallAsUtcMs(floored, timezone) - floored;
}

const SIX_HOURS_MS = 6 * 60 * 60_000;

/**
 * Resolve a local wall-clock time `(year, month, day, hour, minute)` in `timezone` to UTC epoch ms
 * using Temporal `"compatible"` disambiguation:
 * - Normal time: exact matching UTC instant.
 * - DST fall-back overlap (ambiguous time): returns the earliest (first) matching instant so a
 *   scheduled wall-clock slot fires once, not twice.
 * - DST spring-forward gap (nonexistent time): advances by the gap length (`W - offBefore`),
 *   preserving relative spacing and avoiding missed daily/weekly/cron slots.
 */
function resolveZonedWallTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): number {
  const targetWall = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const approxOffset = timezoneOffsetMs(targetWall, timezone);
  const approx = targetWall - approxOffset;
  const offBefore = timezoneOffsetMs(approx - SIX_HOURS_MS, timezone);
  const offAfter = timezoneOffsetMs(approx + SIX_HOURS_MS, timezone);
  const offMid = timezoneOffsetMs(approx, timezone);

  const offsets = [offBefore];
  if (!offsets.includes(offMid)) offsets.push(offMid);
  if (!offsets.includes(offAfter)) offsets.push(offAfter);

  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = targetWall - offset;
    if (wallAsUtcMs(candidate, timezone) === targetWall) {
      matches.push(candidate);
    }
  }
  if (matches.length > 0) {
    return Math.min(...matches);
  }
  // DST spring-forward gap: advance by the pre-transition offset (Temporal "compatible").
  return targetWall - offBefore;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOfDate(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

const CRON_MACROS: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const WEEKDAY_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export interface ParsedCronExpression {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

function parseCronToken(
  token: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): number | null {
  const upper = token.toUpperCase();
  if (names && Object.hasOwn(names, upper)) {
    return names[upper]!;
  }
  if (!/^\d+$/u.test(token)) return null;
  const value = Number(token);
  if (!Number.isSafeInteger(value)) return null;
  if (mapSevenToZero && value === 7) return 7;
  if (value < min || value > max) return null;
  return value;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): { readonly values: readonly number[]; readonly wildcard: boolean } | null {
  if (!field) return null;
  // Vixie cron uses a leading star (including a step such as */2) to combine the two day fields.
  const wildcard = field.startsWith("*");
  const result = new Set<number>();
  const parts = field.split(",");
  for (const part of parts) {
    if (!part) return null;
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) return null;
    const base = stepSplit[0]!;
    let step = 1;
    if (stepSplit.length === 2) {
      const stepRaw = stepSplit[1]!;
      if (!/^\d+$/u.test(stepRaw)) return null;
      step = Number(stepRaw);
      if (!Number.isSafeInteger(step) || step < 1) return null;
    }

    let rangeStart: number;
    let rangeEnd: number;
    if (base === "*") {
      rangeStart = min;
      rangeEnd = max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) return null;
      const start = parseCronToken(bounds[0]!, min, max, names, mapSevenToZero);
      const end = parseCronToken(bounds[1]!, min, max, names, mapSevenToZero);
      if (start === null || end === null || start > end) return null;
      rangeStart = start;
      rangeEnd = end;
    } else {
      const single = parseCronToken(base, min, max, names, mapSevenToZero);
      if (single === null) return null;
      if (stepSplit.length === 2) {
        rangeStart = single;
        rangeEnd = max;
      } else {
        rangeStart = single;
        rangeEnd = single;
      }
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      result.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  if (result.size === 0) return null;
  return {
    values: [...result].sort((a, b) => a - b),
    wildcard,
  };
}

/** Parse a standard 5-field Cron expression or supported `@macro`. */
export function parseCronExpression(expression: string): ParsedCronExpression | null {
  if (typeof expression !== "string") return null;
  const trimmed = expression.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const expanded = Object.hasOwn(CRON_MACROS, lower) ? CRON_MACROS[lower]! : trimmed;
  const fields = expanded.split(/\s+/u);
  if (fields.length !== 5) return null;

  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const daysOfMonth = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12, MONTH_NAMES);
  const daysOfWeek = parseCronField(fields[4]!, 0, 6, WEEKDAY_NAMES, true);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;

  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    dayOfMonthWildcard: daysOfMonth.wildcard,
    dayOfWeekWildcard: daysOfWeek.wildcard,
  };
}

function nextAtOrAfter(sorted: readonly number[], value: number): number | undefined {
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i]! >= value) return sorted[i]!;
  }
  return undefined;
}

function dayMatchesCron(
  parsed: ParsedCronExpression,
  year: number,
  month: number,
  day: number,
): boolean {
  const domMatch = parsed.daysOfMonth.includes(day);
  const requireBoth = parsed.dayOfMonthWildcard || parsed.dayOfWeekWildcard;
  if (requireBoth && !domMatch) return false;
  if (!requireBoth && domMatch) return true;
  return parsed.daysOfWeek.includes(weekdayOfDate(year, month, day));
}

// A stepped day and a weekday may align more than eight years apart.
// The Gregorian calendar repeats after 400 years, including leap days and weekdays.
const CRON_SEARCH_HORIZON_YEARS = 400;

function computeNextCronRunAt(
  parsed: ParsedCronExpression,
  timezone: string,
  afterMs: number,
): number | null {
  // Rewind local search start by 2 hours so DST spring-forward gaps (where an earlier
  // wall-clock slot maps forward past `afterMs`) are not skipped.
  const start = getZonedParts(afterMs - 2 * 60 * 60_000, timezone);
  let year = start.year;
  let month = start.month;
  let day = start.day;
  let hour = start.hour;
  let minute = start.minute;
  const maxYear = start.year + CRON_SEARCH_HORIZON_YEARS;

  while (year <= maxYear) {
    const nextMonth = nextAtOrAfter(parsed.months, month);
    if (nextMonth === undefined) {
      year += 1;
      month = parsed.months[0]!;
      day = 1;
      hour = parsed.hours[0]!;
      minute = parsed.minutes[0]!;
      continue;
    }
    if (nextMonth !== month) {
      month = nextMonth;
      day = 1;
      hour = parsed.hours[0]!;
      minute = parsed.minutes[0]!;
    }

    const maxDay = daysInMonth(year, month);
    let matchedDay: number | undefined;
    for (let d = day; d <= maxDay; d += 1) {
      if (dayMatchesCron(parsed, year, month, d)) {
        matchedDay = d;
        break;
      }
    }
    if (matchedDay === undefined) {
      month += 1;
      if (month > 12) {
        year += 1;
        month = 1;
      }
      day = 1;
      hour = parsed.hours[0]!;
      minute = parsed.minutes[0]!;
      continue;
    }
    if (matchedDay !== day) {
      day = matchedDay;
      hour = parsed.hours[0]!;
      minute = parsed.minutes[0]!;
    }

    const nextHour = nextAtOrAfter(parsed.hours, hour);
    if (nextHour === undefined) {
      day += 1;
      if (day > maxDay) {
        month += 1;
        if (month > 12) {
          year += 1;
          month = 1;
        }
        day = 1;
      }
      hour = parsed.hours[0]!;
      minute = parsed.minutes[0]!;
      continue;
    }
    if (nextHour !== hour) {
      hour = nextHour;
      minute = parsed.minutes[0]!;
    }

    const nextMinute = nextAtOrAfter(parsed.minutes, minute);
    if (nextMinute === undefined) {
      hour += 1;
      if (hour > 23) {
        day += 1;
        if (day > maxDay) {
          month += 1;
          if (month > 12) {
            year += 1;
            month = 1;
          }
          day = 1;
        }
        hour = parsed.hours[0]!;
      }
      minute = parsed.minutes[0]!;
      continue;
    }

    const candidateMs = resolveZonedWallTime(year, month, day, hour, nextMinute, timezone);
    if (candidateMs > afterMs) {
      return candidateMs;
    }

    // Advance past this minute (handles exact matches and DST fall-back overlap slots already fired).
    minute = nextMinute + 1;
    if (minute > 59) {
      minute = 0;
      hour += 1;
      if (hour > 23) {
        hour = 0;
        day += 1;
        if (day > maxDay) {
          day = 1;
          month += 1;
          if (month > 12) {
            month = 1;
            year += 1;
          }
        }
      }
    }
  }
  return null;
}

const FIVE_YEARS_MS = 5 * 366 * 24 * 60 * 60_000;
const CRON_MIN_INTERVAL_SAMPLE_COUNT = 200;

/**
 * Parse an ISO-8601 timestamp string. When the input carries an explicit offset (`Z` or `±HH:MM`),
 * it is parsed as an absolute instant; otherwise it is interpreted as local wall-clock time in
 * `timezone` using `resolveZonedWallTime`.
 */
export function parseZonedIsoTimestamp(raw: string, timezone: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(trimmed)) {
    // Date.parse normalizes invalid dates such as February 30 instead of rejecting them.
    const date = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s]|Z)/iu.exec(trimmed);
    if (date) {
      const year = Number(date[1]);
      const month = Number(date[2]);
      const day = Number(date[3]);
      if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
    }
    // Use ISO parsing for the accepted whitespace separator too: legacy parsing can turn
    // a literal year such as 0049 into 2049.
    const parsed = Date.parse(trimmed.replace(/^(\d{4}-\d{2}-\d{2})[T\s]/iu, "$1T"));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  if (!isValidIanaTimezone(timezone)) return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/u.exec(
      trimmed,
    );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const ms = match[7] !== undefined ? Number(match[7].padEnd(3, "0")) : 0;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const resolved =
    resolveZonedWallTime(year, month, day, hour, minute, timezone) + second * 1000 + ms;
  return Number.isFinite(resolved) && resolved > 0 ? resolved : null;
}

/** Format an epoch timestamp as `YYYY-MM-DDTHH:mm` in the given IANA timezone. */
export function formatZonedDatetimeLocal(epochMs: number, timezone: string): string {
  const tz = isValidIanaTimezone(timezone) ? timezone : "UTC";
  const parts = getZonedParts(epochMs, tz);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${String(parts.year).padStart(4, "0")}-${pad(parts.month)}-${pad(parts.day)}T${pad(parts.hour)}:${pad(parts.minute)}`;
}

/** True when two `new_thread` schedule targets share the same session creation configuration. */
export function sameNewThreadCreationConfig(
  a: Extract<ScheduleTarget, { kind: "new_thread" }>,
  b: Extract<ScheduleTarget, { kind: "new_thread" }>,
): boolean {
  return (
    a.sessionMode === b.sessionMode &&
    (a.harnessId ?? "") === (b.harnessId ?? "") &&
    (a.roleSlug ?? "") === (b.roleSlug ?? "") &&
    (a.model ?? "") === (b.model ?? "") &&
    (a.thinkingOptionId ?? "") === (b.thinkingOptionId ?? "") &&
    (a.permissionModeId ?? "") === (b.permissionModeId ?? "") &&
    a.cwd === b.cwd &&
    (a.worktree ?? "") === (b.worktree ?? "")
  );
}

/**
 * Validate a `ScheduleTrigger`: IANA timezone, structural bounds, 5-field Cron syntax + macros,
 * and minimum 5-minute interval enforcement (`every` >= 5m; `cron` checks the first 200
 * consecutive pairs within 5 years of the first occurrence).
 */
export function validateScheduleTrigger(
  trigger: ScheduleTrigger,
  nowMs = Date.now(),
): ScheduleTriggerValidationResult {
  if (!isValidIanaTimezone(trigger.timezone)) {
    return { ok: false, message: `Invalid IANA timezone: ${String(trigger.timezone)}` };
  }
  switch (trigger.kind) {
    case "once": {
      if (!Number.isFinite(trigger.runAt) || trigger.runAt <= 0) {
        return { ok: false, message: "One-time trigger runAt must be a positive epoch timestamp" };
      }
      return { ok: true };
    }
    case "every": {
      if (
        !Number.isSafeInteger(trigger.intervalMinutes) ||
        trigger.intervalMinutes < SCHEDULE_MIN_INTERVAL_MINUTES
      ) {
        return {
          ok: false,
          message: `Interval trigger must be an integer >= ${SCHEDULE_MIN_INTERVAL_MINUTES} minutes`,
        };
      }
      if (trigger.anchorAt !== undefined && !Number.isFinite(trigger.anchorAt)) {
        return { ok: false, message: "Interval trigger anchorAt must be a finite timestamp" };
      }
      return { ok: true };
    }
    case "daily": {
      if (
        !Number.isSafeInteger(trigger.hour) ||
        trigger.hour < 0 ||
        trigger.hour > 23 ||
        !Number.isSafeInteger(trigger.minute) ||
        trigger.minute < 0 ||
        trigger.minute > 59
      ) {
        return { ok: false, message: "Daily trigger hour (0-23) and minute (0-59) are invalid" };
      }
      return { ok: true };
    }
    case "weekly": {
      if (
        !Number.isSafeInteger(trigger.hour) ||
        trigger.hour < 0 ||
        trigger.hour > 23 ||
        !Number.isSafeInteger(trigger.minute) ||
        trigger.minute < 0 ||
        trigger.minute > 59
      ) {
        return { ok: false, message: "Weekly trigger hour (0-23) and minute (0-59) are invalid" };
      }
      if (!Array.isArray(trigger.weekdays) || trigger.weekdays.length === 0) {
        return { ok: false, message: "Weekly trigger requires at least one weekday (0-6)" };
      }
      const seen = new Set<number>();
      for (const day of trigger.weekdays) {
        if (!Number.isSafeInteger(day) || day < 0 || day > 6) {
          return { ok: false, message: "Weekly trigger weekdays must be integers between 0 and 6" };
        }
        if (seen.has(day)) {
          return { ok: false, message: "Weekly trigger weekdays must not contain duplicates" };
        }
        seen.add(day);
      }
      return { ok: true };
    }
    case "cron": {
      const parsed = parseCronExpression(trigger.expression);
      if (!parsed) {
        return { ok: false, message: `Invalid 5-field cron expression: ${trigger.expression}` };
      }
      const first = computeNextCronRunAt(parsed, trigger.timezone, nowMs);
      if (first === null) {
        return {
          ok: false,
          message: `Cron expression produces no future occurrences within ${CRON_SEARCH_HORIZON_YEARS} years`,
        };
      }
      const horizonMs = first + FIVE_YEARS_MS;
      let prev = first;
      for (let i = 0; i < CRON_MIN_INTERVAL_SAMPLE_COUNT; i += 1) {
        const next = computeNextCronRunAt(parsed, trigger.timezone, prev);
        if (next === null || next > horizonMs) break;
        if (next - prev < SCHEDULE_MIN_INTERVAL_MS) {
          return {
            ok: false,
            message: `Cron trigger interval must be at least ${SCHEDULE_MIN_INTERVAL_MINUTES} minutes`,
          };
        }
        prev = next;
      }
      return { ok: true };
    }
  }
}

/**
 * Compute the next trigger timestamp strictly greater than `afterMs` (epoch ms), jumping directly
 * across arbitrary offline gaps without minute-by-minute stepping. Returns `null` when no future
 * occurrence exists (e.g. a past `once` trigger).
 */
export function computeNextScheduleRunAt(trigger: ScheduleTrigger, afterMs: number): number | null {
  if (!Number.isFinite(afterMs)) return null;
  if (!isValidIanaTimezone(trigger.timezone)) return null;

  switch (trigger.kind) {
    case "once": {
      if (!Number.isFinite(trigger.runAt) || trigger.runAt <= 0) return null;
      return trigger.runAt > afterMs ? trigger.runAt : null;
    }
    case "every": {
      if (
        !Number.isSafeInteger(trigger.intervalMinutes) ||
        trigger.intervalMinutes < SCHEDULE_MIN_INTERVAL_MINUTES
      ) {
        return null;
      }
      const intervalMs = trigger.intervalMinutes * 60_000;
      if (trigger.anchorAt === undefined) {
        return afterMs + intervalMs;
      }
      if (!Number.isFinite(trigger.anchorAt)) return null;
      if (afterMs < trigger.anchorAt) return trigger.anchorAt;
      const steps = Math.floor((afterMs - trigger.anchorAt) / intervalMs) + 1;
      return trigger.anchorAt + steps * intervalMs;
    }
    case "daily": {
      if (
        !Number.isSafeInteger(trigger.hour) ||
        trigger.hour < 0 ||
        trigger.hour > 23 ||
        !Number.isSafeInteger(trigger.minute) ||
        trigger.minute < 0 ||
        trigger.minute > 59
      ) {
        return null;
      }
      const start = getZonedParts(afterMs, trigger.timezone);
      for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
        const d = new Date(Date.UTC(start.year, start.month - 1, start.day + dayOffset));
        const candidate = resolveZonedWallTime(
          d.getUTCFullYear(),
          d.getUTCMonth() + 1,
          d.getUTCDate(),
          trigger.hour,
          trigger.minute,
          trigger.timezone,
        );
        if (candidate > afterMs) return candidate;
      }
      return null;
    }
    case "weekly": {
      if (
        !Number.isSafeInteger(trigger.hour) ||
        trigger.hour < 0 ||
        trigger.hour > 23 ||
        !Number.isSafeInteger(trigger.minute) ||
        trigger.minute < 0 ||
        trigger.minute > 59 ||
        !Array.isArray(trigger.weekdays) ||
        trigger.weekdays.length === 0
      ) {
        return null;
      }
      const allowedDays = new Set<number>();
      for (const wd of trigger.weekdays) {
        if (!Number.isSafeInteger(wd) || wd < 0 || wd > 6) return null;
        allowedDays.add(wd);
      }
      const start = getZonedParts(afterMs, trigger.timezone);
      for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
        const d = new Date(Date.UTC(start.year, start.month - 1, start.day + dayOffset));
        if (!allowedDays.has(d.getUTCDay())) continue;
        const candidate = resolveZonedWallTime(
          d.getUTCFullYear(),
          d.getUTCMonth() + 1,
          d.getUTCDate(),
          trigger.hour,
          trigger.minute,
          trigger.timezone,
        );
        if (candidate > afterMs) return candidate;
      }
      return null;
    }
    case "cron": {
      const parsed = parseCronExpression(trigger.expression);
      if (!parsed) return null;
      return computeNextCronRunAt(parsed, trigger.timezone, afterMs);
    }
  }
}

/** Return up to `count` upcoming trigger timestamps (epoch ms) strictly after `fromMs`. */
export function previewScheduleRuns(trigger: ScheduleTrigger, fromMs: number, count = 3): number[] {
  const safeCount = Math.max(0, Math.floor(count));
  const results: number[] = [];
  let cursor = fromMs;
  for (let i = 0; i < safeCount; i += 1) {
    const next = computeNextScheduleRunAt(trigger, cursor);
    if (next === null) break;
    results.push(next);
    cursor = next;
  }
  return results;
}
