import { z } from "zod";

import { harnessLocalizedTextSchema, harnessLocalizationsSchema } from "./harness-presentation.js";
import { hostThreadIdSchema } from "./ids.js";

const nonNegativeSafeIntegerSchema = z.number().int().safe().nonnegative();
const finiteNonNegativeNumberSchema = z.number().finite().nonnegative();
const cacheHitRatePercentSchema = z.number().finite().min(0).max(100);

const usageOutputTimingSchema = z
  .object({
    version: z.union([z.literal(3), z.literal(4)]).optional(),
    requestId: z.string().min(1),
    turnId: z.string().min(1).max(1024),
    outputTokens: nonNegativeSafeIntegerSchema,
    startedAtMs: nonNegativeSafeIntegerSchema,
    completedAtMs: nonNegativeSafeIntegerSchema,
  })
  .strict()
  .refine((value) => value.completedAtMs > value.startedAtMs);
export type UsageOutputTiming = z.infer<typeof usageOutputTimingSchema>;

export const MAX_USAGE_OUTPUT_TIMINGS = 256;

/** Request IDs are session-scoped; concurrent observers must not count one request twice. */
export function mergeUsageOutputTimings(
  left: readonly UsageOutputTiming[] = [],
  right: readonly UsageOutputTiming[] = [],
  maxEntries: number = MAX_USAGE_OUTPUT_TIMINGS,
): UsageOutputTiming[] {
  const requests = new Map<string, UsageOutputTiming>();
  for (const value of [...left, ...right]) {
    const previous = requests.get(value.requestId);
    if (!previous || value.completedAtMs < previous.completedAtMs)
      requests.set(value.requestId, value);
  }
  const limit = Math.max(0, Math.floor(maxEntries));
  let retained = [...requests.values()];
  if (retained.length > limit) {
    retained = retained
      .sort((a, b) =>
        b.completedAtMs !== a.completedAtMs
          ? b.completedAtMs - a.completedAtMs
          : a.requestId < b.requestId
            ? 1
            : a.requestId > b.requestId
              ? -1
              : 0,
      )
      .slice(0, limit);
  }
  return retained.sort((a, b) =>
    a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0,
  );
}

/** Reliable display measurements and completed output intervals, never execution/billing state. */
const usageMeasurementSchema = z
  .object({
    version: z.union([z.literal(2), z.literal(3), z.literal(4)]).optional(),
    value: finiteNonNegativeNumberSchema,
    turnId: z.string().min(1).max(1024),
    at: nonNegativeSafeIntegerSchema,
  })
  .strict();
export const usageMeasurementsSchema = z
  .object({
    // Older intervals can omit hidden thinking time; do not restore them into averages.
    outputTimings: z
      .array(usageOutputTimingSchema)
      .transform((values) => mergeUsageOutputTimings(values.filter((value) => value.version === 4)))
      .optional(),
    // Retain independent TTFT facts when dropping incompatible speed measurements.
    outputTokensPerSecond: usageMeasurementSchema
      .refine((value) => value.version === 4)
      .optional()
      .catch(undefined),
    timeToFirstOutputMs: usageMeasurementSchema
      .extend({ value: nonNegativeSafeIntegerSchema })
      .optional(),
  })
  .strict();
export type UsageMeasurementsSnapshot = z.infer<typeof usageMeasurementsSchema>;

/** Persisted read-only usage summary for cold inspection and reconnect continuity. */
export const persistedThreadUsageValuesSchema = z
  .object({
    inputTokens: nonNegativeSafeIntegerSchema.optional(),
    cachedInputTokens: nonNegativeSafeIntegerSchema.optional(),
    cacheWriteInputTokens: nonNegativeSafeIntegerSchema.optional(),
    outputTokens: nonNegativeSafeIntegerSchema.optional(),
    reasoningOutputTokens: nonNegativeSafeIntegerSchema.optional(),
    totalTokens: nonNegativeSafeIntegerSchema.optional(),
    totalCostUsd: finiteNonNegativeNumberSchema.optional(),
    totalCredits: finiteNonNegativeNumberSchema.optional(),
    contextUsagePercent: finiteNonNegativeNumberSchema.optional(),
    cacheHitRatePercent: cacheHitRatePercentSchema.optional(),
    contextWindowTokens: nonNegativeSafeIntegerSchema.optional(),
    contextUsedTokens: nonNegativeSafeIntegerSchema.optional(),
    sessionCacheHitRatePercent: cacheHitRatePercentSchema.optional(),
    costSource: z.enum(["publicPrice", "native"]).optional(),
    unpricedModels: z.array(z.string().min(1)).min(1).optional(),
  })
  .superRefine((usage, context) => {
    if (Object.keys(usage).length === 0) {
      context.addIssue({
        code: "custom",
        message: "Persisted Thread Usage must contain a reliable field",
      });
    }
    const hasContextUsed = usage.contextUsedTokens !== undefined;
    const hasContextWindow = usage.contextWindowTokens !== undefined;
    if (hasContextUsed !== hasContextWindow) {
      context.addIssue({
        code: "custom",
        message: "Persisted Thread Usage context fields must be provided together",
        path: [hasContextUsed ? "contextWindowTokens" : "contextUsedTokens"],
      });
    }
    if (usage.contextWindowTokens === 0) {
      context.addIssue({
        code: "custom",
        message: "Persisted Thread Usage contextWindowTokens must be greater than zero",
        path: ["contextWindowTokens"],
      });
    }
    if (usage.costSource !== undefined && usage.totalCostUsd === undefined) {
      context.addIssue({
        code: "custom",
        message: "Persisted Thread Usage costSource must be provided with totalCostUsd",
        path: ["costSource"],
      });
    }
    if (usage.unpricedModels !== undefined && usage.costSource !== "publicPrice") {
      context.addIssue({
        code: "custom",
        message: "Persisted Thread Usage unpricedModels must be provided with a publicPrice cost",
        path: ["unpricedModels"],
      });
    }
  });
export type PersistedThreadUsageValues = z.infer<typeof persistedThreadUsageValuesSchema>;

const indicatorTextSchema = (maximum: number) =>
  harnessLocalizedTextSchema.refine((entries) =>
    Object.values(entries).every((text) => text.length <= maximum),
  );

export const composerIndicatorsSchema = z
  .array(
    z
      .object({
        kind: z.literal("countdown"),
        id: z.string().min(1).max(64),
        expiresAtUnix: nonNegativeSafeIntegerSchema,
        label: indicatorTextSchema(256).optional(),
        tooltip: indicatorTextSchema(1_024).optional(),
      })
      .strict(),
  )
  .max(2)
  .refine((entries) => new Set(entries.map(({ id }) => id)).size === entries.length, {
    message: "Composer indicator IDs must be unique",
  });

export const threadUsageSnapshotSchema = z
  .object({
    composerIndicators: composerIndicatorsSchema.optional(),
    inputTokens: nonNegativeSafeIntegerSchema.optional(),
    cachedInputTokens: nonNegativeSafeIntegerSchema.optional(),
    cacheWriteInputTokens: nonNegativeSafeIntegerSchema.optional(),
    outputTokens: nonNegativeSafeIntegerSchema.optional(),
    outputTokensPerSecond: finiteNonNegativeNumberSchema.optional(),
    sessionOutputTokensPerSecond: finiteNonNegativeNumberSchema.optional(),
    apiOutputTokensPerSecond: finiteNonNegativeNumberSchema.optional(),
    reasoningOutputTokens: nonNegativeSafeIntegerSchema.optional(),
    totalTokens: nonNegativeSafeIntegerSchema.optional(),
    totalCostUsd: finiteNonNegativeNumberSchema.optional(),
    totalCredits: finiteNonNegativeNumberSchema.optional(),
    contextUsagePercent: finiteNonNegativeNumberSchema.optional(),
    cacheHitRatePercent: cacheHitRatePercentSchema.optional(),
    contextWindowTokens: nonNegativeSafeIntegerSchema.optional(),
    contextUsedTokens: nonNegativeSafeIntegerSchema.optional(),
    planFiveHourUsedPercent: cacheHitRatePercentSchema.optional(),
    planFiveHourResetsAtUnix: nonNegativeSafeIntegerSchema.optional(),
    planSevenDayUsedPercent: cacheHitRatePercentSchema.optional(),
    planSevenDayResetsAtUnix: nonNegativeSafeIntegerSchema.optional(),
    sessionCacheHitRatePercent: cacheHitRatePercentSchema.optional(),
    timeToFirstOutputMs: nonNegativeSafeIntegerSchema.optional(),
    latestRequestTimeToFirstOutputMs: nonNegativeSafeIntegerSchema.optional(),
    costSource: z.enum(["publicPrice", "native"]).optional(),
    unpricedModels: z.array(z.string().min(1)).min(1).optional(),
  })
  .strict()
  .superRefine((usage, context) => {
    if (Object.keys(usage).length === 0) {
      context.addIssue({ code: "custom", message: "Thread Usage must contain a reliable field" });
    }
    const hasContextUsed = usage.contextUsedTokens !== undefined;
    const hasContextWindow = usage.contextWindowTokens !== undefined;
    if (hasContextUsed !== hasContextWindow) {
      context.addIssue({
        code: "custom",
        message: "Thread Usage context fields must be provided together",
        path: [hasContextUsed ? "contextWindowTokens" : "contextUsedTokens"],
      });
    }
    if (usage.contextWindowTokens === 0) {
      context.addIssue({
        code: "custom",
        message: "Thread Usage contextWindowTokens must be greater than zero",
        path: ["contextWindowTokens"],
      });
    }
    if (usage.costSource !== undefined && usage.totalCostUsd === undefined) {
      context.addIssue({
        code: "custom",
        message: "Thread Usage costSource must be provided with totalCostUsd",
        path: ["costSource"],
      });
    }
    if (usage.unpricedModels !== undefined && usage.costSource !== "publicPrice") {
      context.addIssue({
        code: "custom",
        message: "Thread Usage unpricedModels must be provided with a publicPrice cost",
        path: ["unpricedModels"],
      });
    }
    if (
      usage.planFiveHourResetsAtUnix !== undefined &&
      usage.planFiveHourUsedPercent === undefined
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Thread Usage planFiveHourResetsAtUnix must be provided with planFiveHourUsedPercent",
        path: ["planFiveHourResetsAtUnix"],
      });
    }
    if (
      usage.planSevenDayResetsAtUnix !== undefined &&
      usage.planSevenDayUsedPercent === undefined
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Thread Usage planSevenDayResetsAtUnix must be provided with planSevenDayUsedPercent",
        path: ["planSevenDayResetsAtUnix"],
      });
    }
  });

export type ThreadUsageSnapshot = z.infer<typeof threadUsageSnapshotSchema>;

const usagePercentSchema = z.number().finite().min(0).max(100);

export const accountCreditsPeriodSchema = z.enum([
  "daily",
  "weekly",
  "monthly",
  "five_hour",
  "seven_day",
  "unknown",
]);
const accountCreditsScopeSchema = z
  .object({
    id: z.string().min(1).max(256),
    label: z.string().min(1).max(256),
    localizations: harnessLocalizationsSchema.optional(),
  })
  .strict();

export const accountCreditsProductUsageSchema = z
  .object({
    product: z.string().min(1),
    /** Native period and scope, never inferred from the display name. */
    periodType: accountCreditsPeriodSchema.optional(),
    scope: accountCreditsScopeSchema.optional(),
    localizations: harnessLocalizationsSchema.optional(),
    used: z.number().finite().nonnegative().optional(),
    // Zero is a real empty cap, not an absent field.
    limit: z.number().finite().nonnegative().optional(),
    unit: z.string().min(1).max(32).optional(),
    usagePercent: usagePercentSchema,
    resetsAt: z.string().min(1).optional(),
  })
  .strict();

export const accountResetCreditsSchema = z
  .object({
    availableCount: z.number().int().safe().positive(),
    nextExpiresAt: z.string().min(1).optional(),
    expiresAt: z.array(z.string().min(1)).min(1).max(32).optional(),
  })
  .strict();

/** Coexisting point/credit balance (e.g. Codex Credits) that can appear alongside percentage windows. */
export const accountCreditBalanceObjectSchema = z
  .object({
    /** Positive numeric balance; `null` indicates a shared workspace credit pool without a fixed number. */
    balance: z.number().finite().positive().nullable().optional(),
    unlimited: z.boolean().optional(),
  })
  .strict();

export const accountCreditBalanceSchema = accountCreditBalanceObjectSchema.refine(
  (value) =>
    value.unlimited === true ||
    value.balance === null ||
    (typeof value.balance === "number" && value.balance > 0),
  {
    message:
      "Account credit balance must specify unlimited, shared pool (null), or a positive balance",
  },
);

export const accountCreditsSnapshotObjectSchema = z
  .object({
    used: z.number().finite().nonnegative().optional(),
    // Zero is a real empty cap, not an absent field.
    limit: z.number().finite().nonnegative().optional(),
    unit: z.string().min(1).max(32).optional(),
    /** Native label when the primary limit is scoped to a model or product group. */
    label: z.string().min(1).optional(),
    scope: accountCreditsScopeSchema.optional(),
    localizations: harnessLocalizationsSchema.optional(),
    usedPercent: usagePercentSchema.optional(),
    resetsAt: z.string().min(1).optional(),
    periodType: accountCreditsPeriodSchema,
    productUsage: z.array(accountCreditsProductUsageSchema).min(1).optional(),
    resetCredits: accountResetCreditsSchema.optional(),
    creditBalance: accountCreditBalanceSchema.optional(),
  })
  .strict();

export const accountCreditsSnapshotSchema = accountCreditsSnapshotObjectSchema.refine(
  (value) => value.usedPercent !== undefined || value.creditBalance !== undefined,
  {
    message: "Account credits snapshot must include either usedPercent or creditBalance",
  },
);

export type AccountResetCredits = z.infer<typeof accountResetCreditsSchema>;
export type AccountCreditBalance = z.infer<typeof accountCreditBalanceSchema>;
export type AccountCreditsSnapshot = z.infer<typeof accountCreditsSnapshotSchema>;

/** Remaining prepaid funds or credit allowance, distinct from a percentage-based quota window. */
export const accountBalanceSnapshotSchema = z
  .object({
    amount: z.number().finite().nonnegative(),
    /** ISO 4217 code as reported by the Provider (for example `CNY`), or `"credits"` for a native credit count. */
    currency: z.string().trim().min(1).max(8),
    /** Native label when the Harness exposes several Billing Sources. */
    label: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type AccountBalanceSnapshot = z.infer<typeof accountBalanceSnapshotSchema>;

export const threadUsageInspectionParamsSchema = z
  .object({
    threadId: hostThreadIdSchema,
    refresh: z.literal("exact").optional(),
    includeSubagents: z.literal(true).optional(),
  })
  .strict();

export type ThreadUsageInspectionParams = z.infer<typeof threadUsageInspectionParamsSchema>;

const rollupContributionFields = {
  inputTokens: nonNegativeSafeIntegerSchema.optional(),
  cachedInputTokens: nonNegativeSafeIntegerSchema.optional(),
  cacheWriteInputTokens: nonNegativeSafeIntegerSchema.optional(),
  outputTokens: nonNegativeSafeIntegerSchema.optional(),
  totalTokens: nonNegativeSafeIntegerSchema.optional(),
  totalCostUsd: finiteNonNegativeNumberSchema.optional(),
  costSource: z.enum(["publicPrice", "native"]).optional(),
  unpricedModels: z.array(z.string().min(1)).min(1).optional(),
  incomplete: z.boolean().optional(),
} as const;

export const threadSubagentUsageEntrySchema = z
  .object({
    threadId: z.string().min(1).max(512),
    parentThreadId: z.string().min(1).max(512),
    depth: z.number().int().min(1).max(64),
    title: z.string().min(1).max(200).optional(),
    ...rollupContributionFields,
  })
  .strict();

export type ThreadSubagentUsageEntry = z.infer<typeof threadSubagentUsageEntrySchema>;

export const threadUsageSubagentRollupSchema = z
  .object({
    subagentCount: z.number().int().min(1).max(10_000),
    ...rollupContributionFields,
    incomplete: z.boolean(),
    incompleteSubagentCount: z.number().int().min(0).max(10_000).optional(),
    self: z.object(rollupContributionFields).strict(),
    subagents: z.array(threadSubagentUsageEntrySchema).max(200),
  })
  .strict();

export type ThreadUsageSubagentRollup = z.infer<typeof threadUsageSubagentRollupSchema>;

export const threadUsageInspectionSchema = z
  .object({
    threadId: hostThreadIdSchema,
    usage: threadUsageSnapshotSchema.nullable(),
    accountCredits: accountCreditsSnapshotSchema.optional(),
    /** Prepaid funds for the Thread's Billing Source; shown only when no percentage quota exists. */
    accountBalance: accountBalanceSnapshotSchema.optional(),
    /** Whether this source can provide cached account quota (credits or a prepaid balance)
     * independently of usage. */
    accountCreditsSupported: z.boolean().optional(),
    /** Optional recursive token and cost rollup across confirmed descendant subagents. */
    subagentRollup: threadUsageSubagentRollupSchema.optional(),
  })
  .strict();

export type ThreadUsageInspection = z.infer<typeof threadUsageInspectionSchema>;
