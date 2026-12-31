import { z } from "zod";
import { harnessIdSchema } from "./ids.js";
import { HARNESS_ACCOUNTS_CHANGED_METHOD } from "./web-constants.js";
import { accountBalanceSnapshotSchema, accountCreditsSnapshotSchema } from "./thread-usage.js";

export { accountBalanceSnapshotSchema, type AccountBalanceSnapshot } from "./thread-usage.js";

// Adapter-owned public identifier. Never a credential or a URL to fetch.
const billingSourceIdSchema = z.string().min(1).max(256);

const harnessAccountSnapshotObject = z
  .object({
    email: z.string().trim().min(1).max(320).optional(),
    label: z.string().trim().min(1).max(256).optional(),
    plan: z.string().trim().min(1).max(128).optional(),
    credits: accountCreditsSnapshotSchema.optional(),
    balance: accountBalanceSnapshotSchema.optional(),
  })
  .strict();

function requireReportedQuota<Shape extends z.ZodRawShape>(schema: z.ZodObject<Shape>) {
  return schema.refine(
    (value) => {
      const reported = value as { credits?: unknown; balance?: unknown };
      return reported.credits !== undefined || reported.balance !== undefined;
    },
    { message: "Account must report either credits or a balance" },
  );
}

/** Read-only telemetry for the Harness's current native authentication, never a login record. */
export const harnessAccountSnapshotSchema = requireReportedQuota(
  harnessAccountSnapshotObject.extend({
    /** Set when a forced read fell back to a previously successful snapshot. */
    freshness: z.literal("cached").optional(),
    /** Advertises that this particular Billing Source supports isolated refresh. */
    billingSourceId: billingSourceIdSchema.optional(),
  }),
);
export type HarnessAccountSnapshot = z.infer<typeof harnessAccountSnapshotSchema>;

const harnessAccountIdentityShape = {
  harnessId: harnessIdSchema,
  harnessName: z.string().trim().min(1).max(128),
};

export const harnessAccountSourceSchema = z.object(harnessAccountIdentityShape).strict();
export type HarnessAccountSource = z.infer<typeof harnessAccountSourceSchema>;

export const harnessAccountSourceListParamsSchema = z.object({}).strict();
export const harnessAccountSourceListResultSchema = z
  .object({ sources: z.array(harnessAccountSourceSchema).max(128) })
  .strict();
export type HarnessAccountSourceListResult = z.infer<typeof harnessAccountSourceListResultSchema>;

export const harnessAccountInspectParamsSchema = z
  .object({
    harnessId: harnessIdSchema,
    refresh: z.boolean().optional(),
    /** Older clients strictly validate the original snapshot keys. */
    includeSnapshotMetadata: z.boolean().optional(),
    billingSourceId: billingSourceIdSchema.optional(),
    /** Notification-driven reads set this false so a cache re-read cannot rotate credentials. */
    allowCredentialRefresh: z.boolean().optional(),
  })
  .strict();
export type HarnessAccountInspectParams = z.infer<typeof harnessAccountInspectParamsSchema>;

export const harnessAccountInspectResultSchema = z
  .object({
    ...harnessAccountIdentityShape,
    account: harnessAccountSnapshotSchema.nullable(),
    /** Every Billing Source from one Harness; `account` remains the first for older clients. */
    accounts: z.array(harnessAccountSnapshotSchema).max(8).optional(),
  })
  .strict();
export type HarnessAccountInspectResult = z.infer<typeof harnessAccountInspectResultSchema>;

export const harnessAccountListParamsSchema = z
  .object({ refresh: z.boolean().optional(), allowCredentialRefresh: z.boolean().optional() })
  .strict();
export type HarnessAccountListParams = z.infer<typeof harnessAccountListParamsSchema>;
export const harnessAccountListResultSchema = z
  .object({
    accounts: z
      .array(requireReportedQuota(harnessAccountSnapshotObject.extend(harnessAccountIdentityShape)))
      .max(128),
  })
  .strict();
export type HarnessAccountListResult = z.infer<typeof harnessAccountListResultSchema>;

/** Display-only device telemetry. Never send the native login record or raw account ID. */
export const deviceQuotaRowSchema = requireReportedQuota(
  harnessAccountSnapshotObject.omit({ email: true, label: true }).extend({
    ...harnessAccountIdentityShape,
    balance: accountBalanceSnapshotSchema.pick({ amount: true, currency: true }).strip().optional(),
    preferenceKey: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    subscriptionKey: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    cachedAt: z.string().datetime().optional(),
  }),
);
export type DeviceQuotaRow = z.infer<typeof deviceQuotaRowSchema>;

export const deviceQuotaSnapshotSchema = z
  .object({
    rows: z.array(deviceQuotaRowSchema).max(129),
    partial: z.boolean(),
  })
  .strict();

export const deviceQuotaResultSchema = z.array(
  z.object({
    deviceId: z.string().min(1),
    name: z.string().min(1),
    state: z.enum(["ready", "partial", "offline", "unavailable"]),
    rows: deviceQuotaSnapshotSchema.shape.rows,
    localCodexMatch: deviceQuotaRowSchema.shape.subscriptionKey,
    localHarnessMatches: z
      .record(z.string().regex(/^[a-f0-9]{64}$/u), z.string().min(1))
      .optional(),
  }),
);
export type DeviceQuotaResult = z.infer<typeof deviceQuotaResultSchema>;

export { HARNESS_ACCOUNTS_CHANGED_METHOD };
export const harnessAccountsChangedSchema = z.object({ harnessId: harnessIdSchema.optional() });
export type HarnessAccountsChanged = z.infer<typeof harnessAccountsChangedSchema>;
