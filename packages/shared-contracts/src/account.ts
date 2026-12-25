import { z } from "zod";

export const DEFAULT_ACCOUNT_SERVICE_URL = "https://account.chost.dev";

export const ACCOUNT_RPC = {
  status: "codexhost/account/status",
  loginStart: "codexhost/account/loginStart",
  loginCancel: "codexhost/account/loginCancel",
  logout: "codexhost/account/logout",
  delete: "codexhost/account/delete",
} as const;

export const SYNC_RPC = {
  status: "codexhost/sync/status",
  setConfig: "codexhost/sync/setConfig",
  runNow: "codexhost/sync/runNow",
} as const;

export const ACCOUNT_CHANGED_EVENT = "codexhost/account/changed";
export const SYNC_CHANGED_EVENT = "codexhost/sync/changed";

export const accountStateSchema = z.enum(["signed-out", "signing-in", "signed-in"]);
export type AccountState = z.infer<typeof accountStateSchema>;

export const accountUserProfileSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  avatarUrl: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  tier: z.string().min(1).default("free"),
  providers: z.array(z.string().min(1)).optional(),
});
export type AccountUserProfile = z.infer<typeof accountUserProfileSchema>;

export const pendingDeviceLoginSchema = z.object({
  userCode: z.string().min(1),
  verificationUri: z.string().min(1),
  verificationUriComplete: z.string().min(1),
  expiresAt: z.iso.datetime(),
});
export type PendingDeviceLogin = z.infer<typeof pendingDeviceLoginSchema>;

export const accountStatusSnapshotSchema = z.object({
  configured: z.boolean(),
  serviceUrl: z.string().min(1),
  state: accountStateSchema,
  user: accountUserProfileSchema.optional(),
  pendingDeviceCode: pendingDeviceLoginSchema.optional(),
  lastError: z.string().optional(),
});
export type AccountStatusSnapshot = z.infer<typeof accountStatusSnapshotSchema>;

export const syncBackendKindSchema = z.enum(["official"]);
export type SyncBackendKind = z.infer<typeof syncBackendKindSchema>;

export const syncDomainsSchema = z.object({
  roles: z.boolean(),
  preferences: z.boolean(),
  skills: z.boolean(),
});
export type SyncDomains = z.infer<typeof syncDomainsSchema>;

export const syncConfigSchema = z.object({
  enabled: z.boolean(),
  backend: syncBackendKindSchema,
  domains: syncDomainsSchema,
});
export type SyncConfig = z.infer<typeof syncConfigSchema>;

export const DEFAULT_SYNC_DOMAINS: SyncDomains = {
  roles: true,
  preferences: true,
  skills: false,
};

export const DEFAULT_SYNC_CONFIG: SyncConfig = {
  enabled: false,
  backend: "official",
  domains: { ...DEFAULT_SYNC_DOMAINS },
};

export const syncUsageSchema = z.object({
  usedBytes: z.number().int().nonnegative(),
  quotaBytes: z.number().int().nonnegative(),
});
export type SyncUsage = z.infer<typeof syncUsageSchema>;

export const browserPreferencesMapSchema = z.record(
  z.string().min(1),
  z.record(z.string(), z.unknown()),
);
export type BrowserPreferencesMap = z.infer<typeof browserPreferencesMapSchema>;

export const syncStatusSnapshotSchema = z.object({
  enabled: z.boolean(),
  backend: syncBackendKindSchema,
  domains: syncDomainsSchema,
  syncing: z.boolean(),
  lastSyncedAt: z.iso.datetime().nullable().optional(),
  lastError: z.string().nullable().optional(),
  usage: syncUsageSchema.optional(),
  appliedBrowserPreferences: browserPreferencesMapSchema.optional(),
});
export type SyncStatusSnapshot = z.infer<typeof syncStatusSnapshotSchema>;

export const syncSetConfigParamsSchema = z.object({
  enabled: z.boolean().optional(),
  backend: syncBackendKindSchema.optional(),
  domains: syncDomainsSchema.partial().optional(),
});
export type SyncSetConfigParams = z.infer<typeof syncSetConfigParamsSchema>;

export const syncRunNowParamsSchema = z.object({
  browserPreferences: browserPreferencesMapSchema.optional(),
});
export type SyncRunNowParams = z.infer<typeof syncRunNowParamsSchema>;
