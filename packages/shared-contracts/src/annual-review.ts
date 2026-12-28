import { z } from "zod";

/**
 * Machine-wide annual review of one Host: summarizes a full civil year across all local
 * Harnesses exposing usage logs together with CodexHost multi-Agent collaboration metadata.
 */
export const ANNUAL_REVIEW_METHOD = "codexhost/annualReview/get";

export const ANNUAL_REVIEW_ARCHETYPES = [
  "night_owl",
  "early_bird",
  "daytime",
  "all_day",
  "quiet",
] as const;
export type AnnualReviewArchetype = (typeof ANNUAL_REVIEW_ARCHETYPES)[number];

const nonNegInt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const nonNegFinite = z.number().finite().min(0);
const unitRatio = z.number().finite().min(0).max(1);
const yearNumber = z.number().int().min(2000).max(2100);
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const harnessId = z.string().min(1).max(128);
const modelId = z.string().min(1).max(512);
const projectBasename = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => !value.includes("/") && !value.includes("\\") && !value.includes("\u0000"),
    "Project name must be a path basename without directory separators",
  );

/**
 * Request parameters for `codexhost/annualReview/get`.
 *
 * `timezoneOffsetMinutes` follows `Date.prototype.getTimezoneOffset()` semantics
 * (`UTC - local` in minutes, e.g. `-480` for UTC+8 and `300` for UTC-5).
 * When omitted, the Host uses its own local calendar timezone.
 */
export const annualReviewParamsSchema = z.strictObject({
  year: yearNumber.optional(),
  timezoneOffsetMinutes: z.number().int().min(-840).max(840).optional(),
  refresh: z.boolean().optional(),
});

export const annualReviewCoveredHarnessSchema = z.object({
  id: harnessId,
  name: z.string().min(1).max(256),
  hasData: z.boolean(),
});

export const annualReviewFailureSchema = z.object({
  harness: harnessId,
  message: z.string().max(2048),
});

export const annualReviewCoverageSchema = z.object({
  coveredHarnesses: z.array(annualReviewCoveredHarnessSchema).max(256),
  earliestRecordedAtMs: nonNegInt.nullable(),
  latestRecordedAtMs: nonNegInt.nullable(),
  partialDataNotice: z.boolean(),
  failures: z.array(annualReviewFailureSchema).max(256),
});

export const annualReviewStreakRangeSchema = z.object({
  start: localDate,
  end: localDate,
});

export const annualReviewBusiestDaySchema = z.object({
  date: localDate,
  requests: nonNegInt,
  totalTokens: nonNegInt,
  costUsd: nonNegFinite.nullable(),
});

export const annualReviewMonthlySchema = z.object({
  month: z.number().int().min(1).max(12),
  requests: nonNegInt,
  inputTokens: nonNegInt,
  outputTokens: nonNegInt,
  cacheReadTokens: nonNegInt,
  cacheWriteTokens: nonNegInt,
  totalTokens: nonNegInt,
  costUsd: nonNegFinite.nullable(),
  topHarness: harnessId.nullable(),
  topModel: modelId.nullable(),
});

export const annualReviewActivitySchema = z.object({
  firstSeenAtMs: nonNegInt.nullable(),
  yearFirstActiveDate: localDate.nullable(),
  yearLastActiveDate: localDate.nullable(),
  activeDays: z.number().int().min(0).max(366),
  longestStreakDays: z.number().int().min(0).max(366),
  longestStreakRange: annualReviewStreakRangeSchema.nullable(),
  busiestDay: annualReviewBusiestDaySchema.nullable(),
  /** Fixed 12-element array ordered by month 1..12. */
  monthly: z.array(annualReviewMonthlySchema).length(12),
});

export const annualReviewRhythmSchema = z.object({
  /**
   * 7 x 24 request-count matrix indexed as `[weekday][hour]` in the query timezone:
   * - weekday: `0 = Sunday, 1 = Monday, ..., 6 = Saturday` (matches `Date.prototype.getDay()` and `usage-statistics`)
   * - hour: `0..23` (local 24-hour clock)
   */
  hourlyByWeekday: z.array(z.array(nonNegInt).length(24)).length(7),
  /** 24-element request-count totals for local hours `0..23`. */
  hourlyTotals: z.array(nonNegInt).length(24),
  /** 7-element request-count totals indexed `0 = Sunday .. 6 = Saturday`. */
  weekdayTotals: z.array(nonNegInt).length(7),
  peakHour: z.number().int().min(0).max(23).nullable(),
  /** Peak weekday (`0 = Sunday .. 6 = Saturday`), or null when there are no requests. */
  peakWeekday: z.number().int().min(0).max(6).nullable(),
  /** Requests occurring in local hours `0..4` (`00:00–04:59`). */
  lateNightRequests: nonNegInt,
  lateNightShare: unitRatio,
  archetype: z.enum(ANNUAL_REVIEW_ARCHETYPES),
});

export const annualReviewHarnessUsageSchema = z.object({
  harness: harnessId,
  requests: nonNegInt,
  inputTokens: nonNegInt,
  outputTokens: nonNegInt,
  cacheReadTokens: nonNegInt,
  cacheWriteTokens: nonNegInt,
  totalTokens: nonNegInt,
  costUsd: nonNegFinite.nullable(),
  activeDays: z.number().int().min(0).max(366),
  topModel: modelId.nullable(),
  firstActiveMonth: z.number().int().min(1).max(12).nullable(),
  shareOfTokens: unitRatio,
  shareOfRequests: unitRatio,
});

export const annualReviewModelUsageSchema = z.object({
  model: modelId,
  label: modelId,
  harness: harnessId.nullable(),
  requests: nonNegInt,
  totalTokens: nonNegInt,
  costUsd: nonNegFinite.nullable(),
  shareOfTokens: unitRatio,
});

export const annualReviewUsageSchema = z.object({
  requests: nonNegInt,
  inputTokens: nonNegInt,
  outputTokens: nonNegInt,
  cacheReadTokens: nonNegInt,
  cacheWriteTokens: nonNegInt,
  totalTokens: nonNegInt,
  /** API-equivalent USD summed over priced requests, or null when no request could be priced. */
  costUsd: nonNegFinite.nullable(),
  cacheHitRate: unitRatio.nullable(),
  /** Estimated USD saved by prompt cache reads relative to full input pricing; null if unpriced. */
  estimatedCacheSavingsUsd: nonNegFinite.nullable(),
  byHarness: z.array(annualReviewHarnessUsageSchema).max(256),
  byModel: z.array(annualReviewModelUsageSchema).max(12),
});

export const annualReviewDelegationPairSchema = z.object({
  fromHarness: harnessId,
  toHarness: harnessId,
  count: nonNegInt,
});

export const annualReviewTopRoleSchema = z.object({
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(256),
  avatar: z.string().min(1).max(256).nullable(),
  count: nonNegInt,
});

export const annualReviewTopProjectSchema = z.object({
  /** Directory basename only; never contains an absolute path or directory separators. */
  name: projectBasename,
  activeDays: z.number().int().min(0).max(366),
  sessions: nonNegInt,
  totalTokens: nonNegInt,
  costUsd: nonNegFinite.nullable(),
});

export const annualReviewLongestSessionSchema = z.object({
  title: z.string().min(1).max(256).nullable(),
  harness: harnessId,
  turns: nonNegInt,
  durationMs: nonNegInt.nullable(),
  date: localDate.nullable(),
});

export const annualReviewCollaborationSchema = z.object({
  externalThreads: nonNegInt,
  totalTurns: nonNegInt,
  delegatedSubsessions: nonNegInt,
  topDelegationPairs: z.array(annualReviewDelegationPairSchema).max(5),
  subagentTokenShare: unitRatio.nullable(),
  groupRooms: nonNegInt,
  groupTurns: nonNegInt,
  topRoles: z.array(annualReviewTopRoleSchema).max(5),
  topProjects: z.array(annualReviewTopProjectSchema).max(6),
  longestSession: annualReviewLongestSessionSchema.nullable(),
  installedExtensionsCount: nonNegInt,
  customRolesCount: nonNegInt,
});

export const annualReviewResultSchema = z.object({
  year: yearNumber,
  availableYears: z.array(yearNumber).max(128),
  generatedAtMs: nonNegInt,
  coverage: annualReviewCoverageSchema,
  activity: annualReviewActivitySchema,
  rhythm: annualReviewRhythmSchema,
  usage: annualReviewUsageSchema,
  collaboration: annualReviewCollaborationSchema,
});

export type AnnualReviewParams = z.infer<typeof annualReviewParamsSchema>;
export type AnnualReviewCoveredHarness = z.infer<typeof annualReviewCoveredHarnessSchema>;
export type AnnualReviewFailure = z.infer<typeof annualReviewFailureSchema>;
export type AnnualReviewCoverage = z.infer<typeof annualReviewCoverageSchema>;
export type AnnualReviewStreakRange = z.infer<typeof annualReviewStreakRangeSchema>;
export type AnnualReviewBusiestDay = z.infer<typeof annualReviewBusiestDaySchema>;
export type AnnualReviewMonthly = z.infer<typeof annualReviewMonthlySchema>;
export type AnnualReviewActivity = z.infer<typeof annualReviewActivitySchema>;
export type AnnualReviewRhythm = z.infer<typeof annualReviewRhythmSchema>;
export type AnnualReviewHarnessUsage = z.infer<typeof annualReviewHarnessUsageSchema>;
export type AnnualReviewModelUsage = z.infer<typeof annualReviewModelUsageSchema>;
export type AnnualReviewUsage = z.infer<typeof annualReviewUsageSchema>;
export type AnnualReviewDelegationPair = z.infer<typeof annualReviewDelegationPairSchema>;
export type AnnualReviewTopRole = z.infer<typeof annualReviewTopRoleSchema>;
export type AnnualReviewTopProject = z.infer<typeof annualReviewTopProjectSchema>;
export type AnnualReviewLongestSession = z.infer<typeof annualReviewLongestSessionSchema>;
export type AnnualReviewCollaboration = z.infer<typeof annualReviewCollaborationSchema>;
export type AnnualReviewResult = z.infer<typeof annualReviewResultSchema>;
