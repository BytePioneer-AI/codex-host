import { z } from "zod";
import {
  accountBalanceSnapshotSchema,
  harnessAccountInspectResultSchema,
  harnessAccountSnapshotSchema,
  type HarnessAccountInspectResult,
} from "./harness-accounts.js";
import { harnessLocalizationsSchema } from "./harness-presentation.js";
import { harnessIdSchema } from "./ids.js";
import { loadedSessionReasonSchema } from "./loaded-sessions.js";
import {
  accountCreditBalanceObjectSchema,
  accountCreditsProductUsageSchema,
  accountCreditsSnapshotObjectSchema,
  accountResetCreditsSchema,
} from "./thread-usage.js";

/**
 * Explicit idle-session recycle for external Harnesses. Every schema is a plain
 * `z.object` so an older client keeps parsing results from a newer Host.
 */
export const SESSIONS_RECYCLE_METHOD = "codexhost/sessions/recycle";

/** Omit `harnessId` to target every external Harness; `refreshAccount` also refreshes the account cache. */
export const sessionsRecycleParamsSchema = z.object({
  harnessId: harnessIdSchema.optional(),
  refreshAccount: z.boolean().optional(),
});
export type SessionsRecycleParams = z.infer<typeof sessionsRecycleParamsSchema>;

/**
 * `recycled` means the Harness scan ran, whatever the counts say; `skipped` is only the official
 * `codex` target, reported with reason `unsupported` because its backend is never recycled here;
 * `failed` means the scan threw and carries the error as `reason`.
 */
export const sessionRecycleStatusSchema = z.enum(["recycled", "skipped", "failed"]);
export type SessionRecycleStatus = z.infer<typeof sessionRecycleStatusSchema>;

export const sessionRecycleThreadEntrySchema = z.object({
  threadId: z.string().min(1),
  harnessId: harnessIdSchema,
});
export type SessionRecycleThreadEntry = z.infer<typeof sessionRecycleThreadEntrySchema>;

export const sessionRecycleSkippedThreadSchema = z.object({
  threadId: z.string().min(1),
  harnessId: harnessIdSchema,
  reason: loadedSessionReasonSchema,
});
export type SessionRecycleSkippedThread = z.infer<typeof sessionRecycleSkippedThreadSchema>;

export const sessionRecycleHarnessOutcomeSchema = z.object({
  harnessId: z.string().min(1),
  status: sessionRecycleStatusSchema,
  reason: z.string().min(1).optional(),
  releasedCount: z.number().int().nonnegative().optional(),
  skippedCount: z.number().int().nonnegative().optional(),
  prewarmsDiscardedCount: z.number().int().nonnegative().optional(),
  prewarmsSkippedCount: z.number().int().nonnegative().optional(),
});
export type SessionRecycleHarnessOutcome = z.infer<typeof sessionRecycleHarnessOutcomeSchema>;

/*
 * The Account route schemas are strict, which is right for Adapter output at that boundary. A
 * recycle result is a Host answer that embeds them, so every object is the same schema with
 * unknown keys stripped instead of rejected: a newer Host may add an Account field without
 * failing an older client's whole recycle result. Field types and checks are unchanged.
 */
const localizationsSchema = z
  .record(harnessLocalizationsSchema.def.keyType, harnessLocalizationsSchema.def.valueType.strip())
  .refine((entries) => Object.keys(entries).length <= 16, "Too many locales");
const localizations = localizationsSchema.optional();
const creditsScope = accountCreditsSnapshotObjectSchema.shape.scope
  .unwrap()
  .strip()
  .extend({ localizations });
const accountCreditBalance = accountCreditBalanceObjectSchema
  .strip()
  .refine(
    (value) =>
      value.unlimited === true ||
      value.balance === null ||
      (typeof value.balance === "number" && value.balance > 0),
    {
      message:
        "Account credit balance must specify unlimited, shared pool (null), or a positive balance",
    },
  );
const accountCredits = accountCreditsSnapshotObjectSchema
  .strip()
  .extend({
    scope: creditsScope.optional(),
    localizations,
    productUsage: z
      .array(
        accountCreditsProductUsageSchema
          .strip()
          .extend({ scope: creditsScope.optional(), localizations }),
      )
      .min(1)
      .optional(),
    resetCredits: accountResetCreditsSchema.strip().optional(),
    creditBalance: accountCreditBalance.optional(),
  })
  .refine((value) => value.usedPercent !== undefined || value.creditBalance !== undefined, {
    message: "Account credits snapshot must include either usedPercent or creditBalance",
  });
const recycleAccountSnapshot = harnessAccountSnapshotSchema.strip().safeExtend({
  credits: accountCredits.optional(),
  balance: accountBalanceSnapshotSchema.strip().optional(),
});
const sessionRecycleAccountResultSchema: z.ZodType<HarnessAccountInspectResult> = z.object({
  ...harnessAccountInspectResultSchema.shape,
  account: recycleAccountSnapshot.nullable(),
  accounts: z.array(recycleAccountSnapshot).max(8).optional(),
});

export const sessionsRecycleResultSchema = z.object({
  released: z.array(sessionRecycleThreadEntrySchema),
  skipped: z.array(sessionRecycleSkippedThreadSchema),
  prewarmsDiscarded: z.array(sessionRecycleThreadEntrySchema),
  prewarmsSkipped: z.array(sessionRecycleThreadEntrySchema),
  harnesses: z.array(sessionRecycleHarnessOutcomeSchema),
  /** Present only when the request asked for `refreshAccount`. */
  accounts: z.array(sessionRecycleAccountResultSchema).optional(),
});
export type SessionsRecycleResult = z.infer<typeof sessionsRecycleResultSchema>;
