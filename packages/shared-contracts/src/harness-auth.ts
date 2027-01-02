import { z } from "zod";
import { harnessLocalizationsSchema, harnessLocalizedTextSchema } from "./harness-presentation.js";
import { harnessIdSchema } from "./ids.js";
import { accountBalanceSnapshotSchema, accountCreditsSnapshotSchema } from "./thread-usage.js";

export const HARNESS_AUTH_METHOD = "codexhost/harness/auth";
/** JSON-RPC error code when an external native client conflicts with a live credential swap. */
export const HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE = -32089;
/** Interactive auth mutations (Keychain prompts, plugin setup, slot swaps) may take up to 3 minutes. */
export const HARNESS_AUTH_MUTATION_TIMEOUT_MS = 180_000;
/** Sanitized `cachedQuotaSummary` marker when a Codex standby slot's access token returns HTTP 401. */
export const CODEX_STANDBY_AUTH_EXPIRED_SUMMARY = "codex_standby_auth_expired";

const httpUrlSchema = z
  .string()
  .url()
  .max(2048)
  .refine((value) => /^https?:\/\//iu.test(value), "URL must use http or https");

const boundedLocalizedTextSchema = (maximum: number) =>
  harnessLocalizedTextSchema.refine(
    (entries) => Object.values(entries).every((text) => text.length <= maximum),
    `Localized text must be at most ${maximum} characters`,
  );

export const harnessAuthPrimitiveSchema = z.enum([
  "device-code",
  "browser-oauth",
  "qr-image",
  "secret-form",
  "external-app-handoff",
]);
export type HarnessAuthPrimitive = z.infer<typeof harnessAuthPrimitiveSchema>;

export const harnessAuthModeSchema = z.enum(["coexistence", "single-slot", "external-app"]);
export type HarnessAuthMode = z.infer<typeof harnessAuthModeSchema>;

export const harnessAuthFieldOptionSchema = z.object({
  value: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
  description: z.string().min(1).max(512).optional(),
  localizations: harnessLocalizationsSchema.optional(),
});
export type HarnessAuthFieldOption = z.infer<typeof harnessAuthFieldOptionSchema>;

export const harnessAuthFieldSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(256),
  type: z.enum(["secret", "text", "select"]),
  placeholder: z.string().max(256).optional(),
  placeholderLocalizations: boundedLocalizedTextSchema(256).optional(),
  required: z.boolean().optional(),
  helpUrl: httpUrlSchema.optional(),
  options: z.array(harnessAuthFieldOptionSchema).max(64).optional(),
  defaultValue: z.string().max(1024).optional(),
  localizations: harnessLocalizationsSchema.optional(),
});
export type HarnessAuthField = z.infer<typeof harnessAuthFieldSchema>;

export const harnessAuthMethodSchema = z.object({
  id: z.string().min(1).max(128),
  label: z.string().min(1).max(256),
  description: z.string().max(1024).optional(),
  primitive: harnessAuthPrimitiveSchema,
  fields: z.array(harnessAuthFieldSchema).max(16).optional(),
  supportsAddSlot: z.boolean().optional(),
  remoteSupported: z.boolean().optional(),
  localizations: harnessLocalizationsSchema.optional(),
});
export type HarnessAuthMethod = z.infer<typeof harnessAuthMethodSchema>;

/** Sanitized Account/slot metadata; never carries plaintext tokens or API keys. */
export const harnessAuthAccountSchema = z.object({
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(320),
  email: z.string().min(1).max(320).optional(),
  plan: z.string().min(1).max(128).optional(),
  provider: z.string().min(1).max(128).optional(),
  authKind: z.string().min(1).max(128),
  active: z.boolean(),
  removable: z.boolean().optional(),
  switchable: z.boolean().optional(),
  cachedQuotaSummary: z.string().min(1).max(512).optional(),
  cachedCredits: accountCreditsSnapshotSchema.optional(),
  cachedBalance: accountBalanceSnapshotSchema.optional(),
  cachedQuotaUpdatedAt: z.string().min(1).max(128).optional(),
  updatedAt: z.string().min(1).max(128).optional(),
});
export type HarnessAuthAccount = z.infer<typeof harnessAuthAccountSchema>;

export const harnessAuthActiveLoginSchema = z.object({
  loginId: z.string().min(1).max(256),
  methodId: z.string().min(1).max(128),
  primitive: harnessAuthPrimitiveSchema,
  state: z.enum(["starting", "waiting", "succeeded", "failed"]),
  verificationUri: httpUrlSchema.optional(),
  userCode: z.string().min(1).max(128).optional(),
  qrDataUrl: z
    .string()
    .max(1_048_576)
    .refine(
      (value) => value.startsWith("data:image/png;base64,"),
      "QR payload must be a PNG data URL",
    )
    .optional(),
  canSubmitCallback: z.boolean().optional(),
  canSubmitCode: z.boolean().optional(),
  instructions: z.string().max(2048).optional(),
  instructionsLocalizations: boundedLocalizedTextSchema(2048).optional(),
  expiresAt: z.string().min(1).max(128).optional(),
  error: z.string().min(1).max(1024).optional(),
});
export type HarnessAuthActiveLogin = z.infer<typeof harnessAuthActiveLoginSchema>;

export const harnessAuthInstallProgressSchema = z.object({
  action: z.enum(["install", "update"]),
  stage: z.string().min(1).max(128).optional(),
});
export type HarnessAuthInstallProgress = z.infer<typeof harnessAuthInstallProgressSchema>;

export const harnessAuthStatusSchema = z.object({
  harnessId: harnessIdSchema,
  mode: harnessAuthModeSchema,
  authenticated: z.boolean(),
  activeAccountId: z.string().min(1).max(256).optional(),
  accounts: z.array(harnessAuthAccountSchema).max(64),
  methods: z.array(harnessAuthMethodSchema).max(32),
  activeLogin: harnessAuthActiveLoginSchema.optional(),
  activeInstallation: z.enum(["install", "update"]).optional(),
  installProgress: harnessAuthInstallProgressSchema.optional(),
  externalAppName: z.string().min(1).max(128).optional(),
  interruptedTurnCount: z.number().int().min(0).optional(),
  error: z.string().min(1).max(1024).optional(),
});
export type HarnessAuthStatus = z.infer<typeof harnessAuthStatusSchema>;

/** Sanitized Adapter → Broker → Host details, excluded from the client-facing status. */
export const harnessAuthDiagnosticSchema = z.object({
  target: z.string().max(384).optional(),
  chain: z.array(z.string().max(2600)).max(16),
});
export type HarnessAuthDiagnostic = z.infer<typeof harnessAuthDiagnosticSchema>;
export const harnessAdapterAuthStatusSchema = harnessAuthStatusSchema.extend({
  authDiagnostic: harnessAuthDiagnosticSchema.optional(),
});
export type HarnessAdapterAuthStatus = z.infer<typeof harnessAdapterAuthStatusSchema>;

export const harnessAuthParamsSchema = z.discriminatedUnion("action", [
  z
    .object({
      harnessId: harnessIdSchema,
      action: z.literal("status"),
      refresh: z.boolean().optional(),
      accountId: z.string().min(1).max(256).optional(),
      skipAccountIds: z.array(z.string().min(1).max(256)).max(64).optional(),
    })
    .strict(),
  z
    .object({
      harnessId: harnessIdSchema,
      action: z.literal("loginStart"),
      methodId: z.string().min(1).max(128),
      options: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
      secrets: z.record(z.string().min(1).max(128), z.string().max(16_384)).optional(),
      addAsNewSlot: z.boolean().optional(),
      force: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      harnessId: harnessIdSchema,
      action: z.literal("loginStatus"),
      loginId: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      harnessId: harnessIdSchema,
      action: z.literal("loginSubmit"),
      loginId: z.string().min(1).max(256),
      input: z.string().trim().min(1).max(8192),
    })
    .strict(),
  z
    .object({
      harnessId: harnessIdSchema,
      action: z.literal("loginCancel"),
      loginId: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      harnessId: harnessIdSchema,
      action: z.literal("switchAccount"),
      accountId: z.string().min(1).max(256),
      force: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      harnessId: harnessIdSchema,
      action: z.literal("logout"),
      accountId: z.string().min(1).max(256).optional(),
      force: z.boolean().optional(),
    })
    .strict(),
]);
export type HarnessAuthParams = z.infer<typeof harnessAuthParamsSchema>;
