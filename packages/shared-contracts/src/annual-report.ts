import { z } from "zod";
import { roleAvatarSchema, roleAccentColorSchema, roleSlugSchema } from "./agent-role.js";
import {
  ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD,
  ANNUAL_REPORT_PROMPT_GET_METHOD,
} from "./web-constants.js";

/**
 * Machine-wide calendar-year annual report ("CodexHost Annual Journal") aggregating native
 * usage statistics alongside local CodexHost multi-agent orchestration and timing records.
 */
export const ANNUAL_REPORT_METHOD = "codexhost/usage/annual-report/get";
export { ANNUAL_REPORT_PROMPT_GET_METHOD, ANNUAL_REPORT_PROMPT_ACKNOWLEDGE_METHOD };

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const nonNegNumber = z.number().finite().min(0);
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const harnessId = z.string().min(1).max(128);
const modelId = z.string().min(1).max(512);
const projectPath = z.string().min(1).max(4096);

export const annualReportParamsSchema = z.object({
  year: z.number().int().min(2020).max(2100),
  waitForRefresh: z.literal(true).optional(),
  timeZone: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, "Unsupported annual report timezone")
    .optional(),
});

export type AnnualReportParams = z.infer<typeof annualReportParamsSchema>;

export const annualReportTotalsSchema = z.object({
  requests: count,
  inputTokens: count,
  cachedInputTokens: count,
  cacheWriteInputTokens: count,
  cacheWrite1hInputTokens: count,
  cacheKnownInputTokens: count,
  cacheHitCachedInputTokens: count,
  cacheHitInputTokens: count,
  outputTokens: count,
  reasoningOutputTokens: count,
  costUsd: nonNegNumber,
  /** Estimated USD saved via prompt cache reads: cachedInputTokens * max(0, inputPrice - cacheReadPrice) / 1e6. */
  cacheSavedUsd: nonNegNumber,
  pricedRequests: count,
  unpricedRequests: count,
  unmeteredRequests: count,
  totalSessions: count,
  totalTurns: count,
});
export type AnnualReportTotals = z.infer<typeof annualReportTotalsSchema>;

export const annualReportCreditRowSchema = z.object({
  harness: harnessId,
  model: modelId.nullable(),
  credits: nonNegNumber,
  reportedRequests: count,
  requests: count,
});
export type AnnualReportCreditRow = z.infer<typeof annualReportCreditRowSchema>;

export const annualReportDailyRowSchema = z.object({
  date: localDate,
  requests: count,
  /** Total tokens (including cache) for visual calendar intensity. */
  tokens: count,
  costUsd: nonNegNumber,
});
export type AnnualReportDailyRow = z.infer<typeof annualReportDailyRowSchema>;

export const annualReportMonthlyBucketSchema = z.object({
  harness: harnessId,
  requests: count,
  tokens: count,
  costUsd: nonNegNumber,
});
export type AnnualReportMonthlyBucket = z.infer<typeof annualReportMonthlyBucketSchema>;

export const annualReportMonthlyRowSchema = z.object({
  month: z.number().int().min(1).max(12),
  byHarness: z.array(annualReportMonthlyBucketSchema).max(256),
});
export type AnnualReportMonthlyRow = z.infer<typeof annualReportMonthlyRowSchema>;

export const annualReportHourlyRowSchema = z.object({
  hour: z.number().int().min(0).max(23),
  requests: count,
  tokens: count,
});
export type AnnualReportHourlyRow = z.infer<typeof annualReportHourlyRowSchema>;

export const annualReportClockSchema = z.object({
  weekdayRequests: count,
  weekendRequests: count,
  /** Requests between 23:00 and 04:59 local time. */
  lateNightRequests: count,
  /** Requests between 05:00 and 08:59 local time. */
  earlyMorningRequests: count,
  peakHour: z.number().int().min(0).max(23).nullable(),
  /**
   * Latest night-owl coding timestamp (00:00..04:59 preferred, else latest 23:00..23:59),
   * computed strictly from per-request timestamps (excluding session-aggregated Harnesses such as Hermes).
   */
  latestNightTime: z
    .string()
    .regex(/^\d{2}:\d{2}$/u)
    .nullable(),
  /** Comparable score for merging across machines: 00:00..04:59 maps to 1440..1739, 23:00..23:59 maps to 1380..1439. */
  latestNightScore: z.number().int().min(0).max(2000).nullable(),
});
export type AnnualReportClock = z.infer<typeof annualReportClockSchema>;

export const annualReportPeakDaySchema = z.object({
  date: localDate,
  tokens: count,
  requests: count,
  costUsd: nonNegNumber,
});
export type AnnualReportPeakDay = z.infer<typeof annualReportPeakDaySchema>;

export const annualReportStreaksSchema = z.object({
  activeDays: count,
  longestStreak: count,
  peakDay: annualReportPeakDaySchema.nullable(),
});
export type AnnualReportStreaks = z.infer<typeof annualReportStreaksSchema>;

export const annualReportHarnessRowSchema = z.object({
  harness: harnessId,
  requests: count,
  tokens: count,
  costUsd: nonNegNumber,
  sessions: count,
  /** True when the Harness appeared only in CodexHost mapping-store without offline Token statistics. */
  fromMappingOnly: z.boolean().optional(),
});
export type AnnualReportHarnessRow = z.infer<typeof annualReportHarnessRowSchema>;

export const annualReportModelRowSchema = z.object({
  model: modelId,
  harness: harnessId.optional(),
  requests: count,
  tokens: count,
  reasoningTokens: count,
  costUsd: nonNegNumber,
  unpricedRequests: count,
});
export type AnnualReportModelRow = z.infer<typeof annualReportModelRowSchema>;

export const annualReportProjectRowSchema = z.object({
  project: projectPath,
  requests: count,
  tokens: count,
  costUsd: nonNegNumber,
  topHarness: harnessId.optional(),
});
export type AnnualReportProjectRow = z.infer<typeof annualReportProjectRowSchema>;

export const annualReportEpicSessionSchema = z.object({
  harness: harnessId,
  sessionId: z.string().min(1).max(512),
  title: z.string().min(1).max(200).optional(),
  project: projectPath.nullable(),
  models: z.array(modelId).max(16),
  firstAtMs: count,
  lastAtMs: count,
  durationMs: count,
  requests: count,
  turns: count.optional(),
  tokens: count,
  costUsd: nonNegNumber,
  contextUsagePercent: nonNegNumber.optional(),
});
export type AnnualReportEpicSession = z.infer<typeof annualReportEpicSessionSchema>;

export const annualReportPerformanceSchema = z.object({
  peakTps: nonNegNumber.nullable(),
  avgTps: nonNegNumber.nullable(),
  /** Weighted sums kept so multi-machine merging computes exact weighted average TPS. */
  tpsOutputTokensSum: count,
  tpsDurationMsSum: count,
  avgTtftMs: nonNegNumber.nullable(),
  ttftSumMs: nonNegNumber,
  ttftSamples: count,
  maxContextUsagePercent: nonNegNumber.nullable(),
  maxContextUsedTokens: count.nullable(),
  maxContextWindowTokens: count.nullable(),
  measuredSessions: count,
});
export type AnnualReportPerformance = z.infer<typeof annualReportPerformanceSchema>;

export const annualReportHandoffPairSchema = z.object({
  sourceHarness: harnessId,
  targetHarness: harnessId,
  count: count,
});
export type AnnualReportHandoffPair = z.infer<typeof annualReportHandoffPairSchema>;

export const annualReportTopRoleSchema = z.object({
  slug: roleSlugSchema,
  name: z.string().min(1).max(200),
  avatar: roleAvatarSchema.optional(),
  accentColor: roleAccentColorSchema.optional(),
  count: count,
});
export type AnnualReportTopRole = z.infer<typeof annualReportTopRoleSchema>;

export const annualReportCollaborationSchema = z.object({
  handoffsTotal: count,
  topHandoffPairs: z.array(annualReportHandoffPairSchema).max(10),
  delegationsTotal: count,
  maxDelegationTreeSize: count,
  forksTotal: count,
  sideChatsTotal: count,
  subagentsTotal: count,
  groupRoomsActive: count,
  groupAgentMessages: count,
  groupMaxHops: count,
  groupTopSpeaker: z
    .object({
      name: z.string().min(1).max(200),
      harness: harnessId.optional(),
      messages: count,
    })
    .nullable(),
  scheduleRunsTotal: count,
  scheduleSucceededRuns: count,
  scheduleNightRuns: count,
  topRole: annualReportTopRoleSchema.nullable(),
  uiCardsTotal: count,
  uiCardsSubmitted: count,
});
export type AnnualReportCollaboration = z.infer<typeof annualReportCollaborationSchema>;

export const annualReportMachineShareSchema = z.object({
  hostId: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  requests: count,
  tokens: count,
  costUsd: nonNegNumber,
});
export type AnnualReportMachineShare = z.infer<typeof annualReportMachineShareSchema>;

export const annualReportResultSchema = z.object({
  year: z.number().int().min(2020).max(2100),
  from: localDate,
  to: localDate,
  timeZone: z.string().min(1).max(128),
  availableYears: z.array(z.number().int().min(2020).max(2100)).max(32),
  reading: z.object({ complete: z.boolean(), sources: count, read: count }),
  failures: z.array(z.object({ harness: harnessId, message: z.string().max(2048) })).max(256),
  modelLabels: z
    .array(z.object({ harness: harnessId, model: modelId, label: modelId }))
    .max(4096)
    .optional(),
  totals: annualReportTotalsSchema,
  credits: z.array(annualReportCreditRowSchema).max(4096),
  daily: z.array(annualReportDailyRowSchema).max(400),
  monthly: z.array(annualReportMonthlyRowSchema).max(12),
  hourly: z.array(annualReportHourlyRowSchema).max(24),
  clock: annualReportClockSchema,
  streaks: annualReportStreaksSchema,
  byHarness: z.array(annualReportHarnessRowSchema).max(256),
  byModel: z.array(annualReportModelRowSchema).max(64),
  totalModels: count,
  byProject: z.array(annualReportProjectRowSchema).max(64),
  totalProjects: count,
  topSessions: z.array(annualReportEpicSessionSchema).max(12),
  performance: annualReportPerformanceSchema,
  collaboration: annualReportCollaborationSchema,
  /** Populated client-side when merging multiple Peer Hub machines. */
  machines: z.array(annualReportMachineShareSchema).max(64).optional(),
});

export type AnnualReportResult = z.infer<typeof annualReportResultSchema>;

const annualReportYearSchema = z.number().int().min(2020).max(2100);
const annualReportTimeZoneSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, "Unsupported annual report timezone");

export const annualReportPromptGetParamsSchema = z.strictObject({
  year: annualReportYearSchema.optional(),
  timeZone: annualReportTimeZoneSchema.optional(),
});
export type AnnualReportPromptGetParams = z.infer<typeof annualReportPromptGetParamsSchema>;

export const annualReportPromptGetResultSchema = z.object({
  year: annualReportYearSchema,
  shouldPrompt: z.boolean(),
  acknowledged: z.boolean(),
  hasData: z.boolean(),
  pending: z.boolean().optional(),
});
export type AnnualReportPromptGetResult = z.infer<typeof annualReportPromptGetResultSchema>;

export const annualReportPromptAcknowledgeParamsSchema = z.strictObject({
  year: annualReportYearSchema,
});
export type AnnualReportPromptAcknowledgeParams = z.infer<
  typeof annualReportPromptAcknowledgeParamsSchema
>;

export const annualReportPromptAcknowledgeResultSchema = z.object({
  acknowledged: z.boolean(),
});
export type AnnualReportPromptAcknowledgeResult = z.infer<
  typeof annualReportPromptAcknowledgeResultSchema
>;
