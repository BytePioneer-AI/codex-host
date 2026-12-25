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

export const ACCOUNT_DEVICE_RPC = {
  list: "codexhost/account/devices/list",
  pairStatus: "codexhost/account/devices/pair-status",
  pairStart: "codexhost/account/devices/pair-start",
  pairCancel: "codexhost/account/devices/pair-cancel",
  pairApprove: "codexhost/account/devices/pair-approve",
  pairReject: "codexhost/account/devices/pair-reject",
  revoke: "codexhost/account/devices/revoke",
} as const;

export const DEVICE_PAIR_LAN_UNREACHABLE_ERROR = "LAN_ONLY_UNREACHABLE" as const;

export const ACCOUNT_CHANGED_EVENT = "codexhost/account/changed";
export const SYNC_CHANGED_EVENT = "codexhost/sync/changed";
export const ACCOUNT_DEVICE_PAIR_CHANGED_EVENT = "codexhost/account/device-pair-changed" as const;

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

export const deviceReachabilitySchema = z.enum(["global", "lan", "none"]);
export type DeviceReachability = z.infer<typeof deviceReachabilitySchema>;

export const accountDeviceViewSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string().min(1),
  platform: z.string().min(1),
  appVersion: z.string().nullable().optional(),
  online: z.boolean(),
  shareable: z.boolean(),
  reachability: deviceReachabilitySchema.optional(),
  shareFingerprint: z.string().min(8).max(64).nullable().optional(),
  lastSeenAt: z.number().int().nonnegative(),
  paired: z.boolean(),
  pairedPeerId: z.string().min(1).optional(),
  isSelf: z.boolean(),
});
export type AccountDeviceView = z.infer<typeof accountDeviceViewSchema>;

export const accountDevicesListResultSchema = z.object({
  supported: z.literal(true),
  selfDeviceId: z.string().min(1),
  devices: z.array(accountDeviceViewSchema),
});
export type AccountDevicesListResult = z.infer<typeof accountDevicesListResultSchema>;

export const outgoingDevicePairStatusSchema = z.enum([
  "pending",
  "verifying",
  "approved",
  "completed",
  "rejected",
  "expired",
  "failed",
]);
export type OutgoingDevicePairStatus = z.infer<typeof outgoingDevicePairStatusSchema>;

export const outgoingDevicePairViewSchema = z.object({
  requestId: z.string().min(1),
  targetDeviceId: z.string().min(1),
  targetName: z.string().min(1),
  targetPlatform: z.string().min(1),
  status: outgoingDevicePairStatusSchema,
  sasCode: z.string().nullable(),
  bidirectional: z.boolean().optional(),
  error: z.string().nullable().optional(),
  expiresAt: z.number().int().nonnegative(),
});
export type OutgoingDevicePairView = z.infer<typeof outgoingDevicePairViewSchema>;

export const incomingDevicePairStatusSchema = z.enum([
  "verifying",
  "approved",
  "completed",
  "rejected",
  "expired",
  "failed",
]);
export type IncomingDevicePairStatus = z.infer<typeof incomingDevicePairStatusSchema>;

export const incomingDevicePairViewSchema = z.object({
  requestId: z.string().min(1),
  fromDeviceId: z.string().min(1),
  fromName: z.string().min(1),
  fromPlatform: z.string().min(1),
  status: incomingDevicePairStatusSchema,
  sasCode: z.string().min(1),
  bidirectional: z.boolean().optional(),
  error: z.string().nullable().optional(),
  expiresAt: z.number().int().nonnegative(),
});
export type IncomingDevicePairView = z.infer<typeof incomingDevicePairViewSchema>;

export const devicePairStatusResultSchema = z.object({
  outgoing: outgoingDevicePairViewSchema.nullable(),
  incoming: z.array(incomingDevicePairViewSchema),
});
export type DevicePairStatusResult = z.infer<typeof devicePairStatusResultSchema>;

export const devicePairStartParamsSchema = z.object({
  targetDeviceId: z.string().min(1).max(128),
});
export type DevicePairStartParams = z.infer<typeof devicePairStartParamsSchema>;

export const devicePairRequestIdParamsSchema = z.object({
  requestId: z.string().min(1).max(128),
});
export type DevicePairRequestIdParams = z.infer<typeof devicePairRequestIdParamsSchema>;

export const devicePairApproveResultSchema = z.object({
  ok: z.literal(true),
  status: z.enum(["approved", "completed"]),
  bidirectional: z.boolean(),
});
export type DevicePairApproveResult = z.infer<typeof devicePairApproveResultSchema>;

export const deviceRevokeParamsSchema = z.object({
  deviceId: z.string().min(1).max(128),
});
export type DeviceRevokeParams = z.infer<typeof deviceRevokeParamsSchema>;

export const deviceRevokeResultSchema = z.object({
  ok: z.literal(true),
  revokedSession: z.boolean(),
});
export type DeviceRevokeResult = z.infer<typeof deviceRevokeResultSchema>;
