import { z } from "zod";
import { groupAttachmentSchema } from "./group-chat.js";
import { remotePeerHostIdSchema, remotePeerIdSchema, type RemotePeerHostId } from "./ids.js";
import {
  MODEL_PRICE_DEFAULT_METHOD,
  MODEL_PRICE_OVERRIDES_GET_METHOD,
  MODEL_PRICE_OVERRIDES_SET_METHOD,
} from "./model-price-overrides.js";
import {
  RELAY_V2_MIGRATION_PEER_READINESS,
  RELAY_V2_MIGRATION_STEP_PHASES,
  REMOTE_PEER_COLORS,
  REMOTE_PEER_ID_PATTERN,
  REMOTE_PEER_SYNC_LINKS_MAX_BATCH,
  REMOTE_PEER_UPGRADE_PHASES,
  REMOTE_PEER_UPLOAD_SCOPE_PATTERN,
} from "./remote-peers-pure.js";
import { USAGE_STATISTICS_METHOD } from "./usage-statistics.js";
import { ANNUAL_REPORT_METHOD } from "./annual-report.js";
import { webRelayKindSchema, webRelayPinSchema, webRelayUrlSchema } from "./web-access-tokens.js";

export {
  DELEGATION_HOST_HARNESSES_METHOD,
  DELEGATION_REMOTE_HOSTS_METHOD,
  RELAY_MIGRATE_TO_V2_METHOD,
  RELAY_MIGRATION_PROGRESS_EVENT,
  RELAY_V2_MIGRATION_PEER_READINESS,
  RELAY_V2_MIGRATION_STEP_PHASES,
  RELAY_V2_READY_EVENT,
  REMOTE_PEER_COLORS,
  REMOTE_PEER_FILE_PROXY_PATH,
  REMOTE_PEER_HOST_ID_PREFIX,
  REMOTE_PEER_ID_PATTERN,
  REMOTE_PEER_SYNC_LINKS_MAX_BATCH,
  REMOTE_PEER_UPGRADE_PHASES,
  REMOTE_PEER_UPLOAD_SCOPE_PATTERN,
  REMOTE_PEERS_CHANGED_EVENT,
  REMOTE_PEERS_METHODS,
  REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT,
  compareParsedSemver,
  defaultRemotePeerColor,
  formatRemotePeerVersion,
  isRemotePeerUpgradeActivePhase,
  isRemotePeerVersionOutdated,
  parseStrictSemver,
  peerIdFromRemoteHostId,
  remotePeerHarnessIconPath,
  remotePeerHarnessPresentationPath,
  remotePeerHostId,
  remotePeerWorkspaceId,
  resolveRemotePeerColor,
  type ParsedStrictSemver,
  type RelayMigrateToV2Params,
  type RelayMigrateToV2Result,
  type RelayV2MigrationPeerInspection,
  type RelayV2MigrationPeerOutcome,
  type RelayV2MigrationPeerReadiness,
  type RelayV2MigrationProgressEvent,
  type RelayV2MigrationStepPhase,
  type RelayV2ReadyEvent,
  type RemotePeerColor,
  type RemotePeerUpgradePhase,
} from "./remote-peers-pure.js";
export { remotePeerHostIdSchema, remotePeerIdSchema, type RemotePeerHostId };

export const remotePeerNodeIdSchema = z.string().regex(REMOTE_PEER_ID_PATTERN);

export const remotePeerTransportKindSchema = z.enum([
  "relay",
  "relay-v2",
  "tailscale",
  "lan",
  "ssh",
  "custom",
]);
export type RemotePeerTransportKind = z.infer<typeof remotePeerTransportKindSchema>;

export const remotePeerRelayV2TrustDomainSchema = z.enum(["official", "self-hosted"]);
export type RemotePeerRelayV2TrustDomain = z.infer<typeof remotePeerRelayV2TrustDomainSchema>;

export const remotePeerRelayV2ConfigSchema = z.object({
  relayUrl: z.string().trim().min(1).max(1024),
  hostId: z.string().regex(/^[a-z2-7]{26}$/),
  pin: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
  trustDomain: remotePeerRelayV2TrustDomainSchema.optional(),
});
export type RemotePeerRelayV2Config = z.infer<typeof remotePeerRelayV2ConfigSchema>;

export const remotePeerSshAuthModeSchema = z.enum(["auto", "key", "password"]);
export type RemotePeerSshAuthMode = z.infer<typeof remotePeerSshAuthModeSchema>;

export const remotePeerSshConfigSchema = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().trim().min(1).max(128).optional(),
  identityFile: z.string().trim().min(1).max(1024).optional(),
  authMode: remotePeerSshAuthModeSchema.default("auto"),
  remoteDataDir: z.string().trim().min(1).max(1024).optional(),
});
export type RemotePeerSshConfig = z.infer<typeof remotePeerSshConfigSchema>;

export const remotePeerSshSummarySchema = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().min(1).max(128).optional(),
  authMode: remotePeerSshAuthModeSchema,
  keyInstalled: z.boolean().optional(),
});
export type RemotePeerSshSummary = z.infer<typeof remotePeerSshSummarySchema>;

export const remotePeerEditableSshSchema = z.object({
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().min(1).max(128).optional(),
  identityFile: z.string().min(1).max(1024).optional(),
  authMode: remotePeerSshAuthModeSchema,
  remoteDataDir: z.string().min(1).max(1024).optional(),
  keyInstalled: z.boolean().optional(),
  managedIdentityFile: z.string().min(1).max(1024).optional(),
  sshIntroduced: z.boolean().optional(),
});
export type RemotePeerEditableSsh = z.infer<typeof remotePeerEditableSshSchema>;

export const remotePeerEditableResultSchema = z.object({
  peerId: remotePeerIdSchema,
  extensionNotifications: z.boolean().optional(),
  transportKind: remotePeerTransportKindSchema,
  connectionUrl: z.string().min(1).max(4096).optional(),
  origin: z.string().min(1).max(2048).optional(),
  token: z.string().min(1).max(2048).optional(),
  relayV2: remotePeerRelayV2ConfigSchema.optional(),
  ssh: remotePeerEditableSshSchema.optional(),
});
export type RemotePeerEditableResult = z.infer<typeof remotePeerEditableResultSchema>;

export const remotePeerSshUpdateSchema = z.object({
  host: z.string().trim().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535).nullable().optional(),
  user: z.string().trim().max(128).nullable().optional(),
  identityFile: z.string().trim().max(1024).nullable().optional(),
  authMode: remotePeerSshAuthModeSchema.optional(),
  remoteDataDir: z.string().trim().max(1024).nullable().optional(),
});
export type RemotePeerSshUpdate = z.infer<typeof remotePeerSshUpdateSchema>;

export const remotePeerColorSchema = z.enum(REMOTE_PEER_COLORS);

export const remotePeerStateSchema = z.enum([
  "connected",
  "connecting",
  "auth-error",
  "offline",
  "disabled",
]);
export type RemotePeerState = z.infer<typeof remotePeerStateSchema>;

export const remotePeerShareOriginKindSchema = z.enum([
  "public",
  "relay",
  "tailscale-funnel",
  "tailscale-https",
  "lan",
]);
export type RemotePeerShareOriginKind = z.infer<typeof remotePeerShareOriginKindSchema>;

export const remotePeerShareOriginSchema = z.object({
  origin: z.string().min(1).max(2048),
  kind: remotePeerShareOriginKindSchema,
  relayV2: remotePeerRelayV2ConfigSchema.optional(),
});
export type RemotePeerShareOrigin = z.infer<typeof remotePeerShareOriginSchema>;

export const remotePeerUpgradePhaseSchema = z.enum(REMOTE_PEER_UPGRADE_PHASES);

export const remotePeerUpgradePathSchema = z.enum(["peer-api", "ssh"]);
export type RemotePeerUpgradePath = z.infer<typeof remotePeerUpgradePathSchema>;

export const remotePeerUpgradeNpmProgressSchema = z.object({
  completed: z.number().int().nonnegative(),
  total: z.number().int().positive(),
});

export const remotePeerUpgradeStateSchema = z.object({
  phase: remotePeerUpgradePhaseSchema,
  path: remotePeerUpgradePathSchema,
  targetVersion: z.string().max(128).optional(),
  previousVersion: z.string().max(128).optional(),
  updatedVersion: z.string().max(128).optional(),
  installation: z.string().max(64).optional(),
  downloadedBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().positive().optional(),
  npmDownload: remotePeerUpgradeNpmProgressSchema.optional(),
  error: z.string().max(1000).optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type RemotePeerUpgradeState = z.infer<typeof remotePeerUpgradeStateSchema>;

export const remotePeerSelfUpdateRequestSchema = z.strictObject({
  confirmRunningTasks: z.boolean().optional(),
});
export type RemotePeerSelfUpdateRequest = z.infer<typeof remotePeerSelfUpdateRequestSchema>;

export const remotePeerSelfUpdateResponseSchema = z.object({
  outcome: z.enum(["started", "in-progress", "up-to-date"]),
  currentVersion: z.string().max(128).optional(),
  targetVersion: z.string().max(128).nullable().optional(),
  latestVersion: z.string().max(128).nullable().optional(),
  installation: z.string().max(64).nullable().optional(),
  status: z
    .object({
      version: z.string().max(128),
      installation: z.string().max(64),
      phase: z.enum([
        "prepared",
        "downloading",
        "waiting-for-exit",
        "installing",
        "restarting",
        "succeeded",
        "failed",
      ]),
      updatedAt: z.number().int().nonnegative(),
      downloadedBytes: z.number().int().nonnegative().optional(),
      totalBytes: z.number().int().positive().optional(),
      npmDownload: remotePeerUpgradeNpmProgressSchema.optional(),
      error: z.string().max(500).nullable(),
    })
    .nullable()
    .optional(),
});
export type RemotePeerSelfUpdateResponse = z.infer<typeof remotePeerSelfUpdateResponseSchema>;

export const remotePeerSelfUpdateStatusResponseSchema = z.object({
  status: remotePeerSelfUpdateResponseSchema.shape.status,
  currentVersion: z.string().max(128).optional(),
});
export type RemotePeerSelfUpdateStatusResponse = z.infer<
  typeof remotePeerSelfUpdateStatusResponseSchema
>;

export const remotePeerUpgradeParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  confirmRunningTasks: z.boolean().optional(),
  sessionId: z.string().min(1).max(128).optional(),
});
export type RemotePeerUpgradeParams = z.infer<typeof remotePeerUpgradeParamsSchema>;

/** Browser-safe view of a configured remote peer; access tokens are never exposed. */
export const remotePeerSummarySchema = z.object({
  peerId: remotePeerIdSchema,
  hostId: remotePeerHostIdSchema,
  nodeId: remotePeerNodeIdSchema.optional(),
  name: z.string().min(1).max(120),
  color: remotePeerColorSchema.optional(),
  origin: z.string().min(1).max(2048),
  transportKind: remotePeerTransportKindSchema,
  shareOrigins: z.array(remotePeerShareOriginSchema).max(16).optional(),
  ssh: remotePeerSshSummarySchema.optional(),
  relayV2: remotePeerRelayV2ConfigSchema.optional(),
  encrypted: z.boolean(),
  enabled: z.boolean(),
  extensionNotifications: z.boolean().optional(),
  state: remotePeerStateSchema,
  supportsPeerPairing: z.boolean().optional(),
  supportsSshPeerPairing: z.boolean().optional(),
  supportsSelfUpdate: z.boolean().optional(),
  supportsProjectlessWorkspaces: z.boolean().optional(),
  supportsRelayV2: z.boolean().optional(),
  /** Omitted when either side's node mapping is unknown. */
  pairedBack: z.boolean().optional(),
  /** Other configured remote peerIds on this Hub present in this peer's `manifest.peerNodes`. */
  linkedPeerIds: z.array(remotePeerIdSchema).max(128).optional(),
  latencyMs: z.number().int().nonnegative().optional(),
  version: z.string().max(128).optional(),
  platform: z.string().max(64).optional(),
  hostname: z.string().max(255).optional(),
  homeDir: z.string().max(4096).optional(),
  lastError: z.string().max(1000).optional(),
  projectCount: z.number().int().nonnegative(),
  upgrade: remotePeerUpgradeStateSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RemotePeerSummary = z.infer<typeof remotePeerSummarySchema>;

export const remotePeerUpgradeResultSchema = z.object({
  status: z.enum([
    "started",
    "in-progress",
    "up-to-date",
    "confirm-running-tasks",
    "unsupported-legacy",
    "unsupported",
    "failed",
  ]),
  path: remotePeerUpgradePathSchema.optional(),
  peer: remotePeerSummarySchema,
  currentVersion: z.string().max(128).optional(),
  targetVersion: z.string().max(128).optional(),
  runningTaskCount: z.number().int().nonnegative().optional(),
  recommendedCommand: z.string().max(512).optional(),
  fallbackCommand: z.string().max(512).optional(),
  error: z.string().max(1000).optional(),
});
export type RemotePeerUpgradeResult = z.infer<typeof remotePeerUpgradeResultSchema>;

export const remotePeerListResultSchema = z.object({
  localNodeId: remotePeerNodeIdSchema.optional(),
  localHostname: z.string().max(255).optional(),
  localDefaultHostname: z.string().max(255).optional(),
  localCustomName: z.string().max(120).nullable().optional(),
  localPlatform: z.string().max(64).optional(),
  localVersion: z.string().max(128).optional(),
  latestVersion: z.string().max(128).nullable().optional(),
  localClient: z.boolean().optional(),
  peers: z.array(remotePeerSummarySchema),
});
export type RemotePeerListResult = z.infer<typeof remotePeerListResultSchema>;

export const remotePeerSetLocalNameParamsSchema = z.object({
  name: z.string().trim().max(120).nullable(),
});
export type RemotePeerSetLocalNameParams = z.infer<typeof remotePeerSetLocalNameParamsSchema>;

export const remotePeerSetLocalNameResultSchema = z.object({
  localHostname: z.string().max(255),
  localDefaultHostname: z.string().max(255),
  localCustomName: z.string().max(120).nullable(),
});
export type RemotePeerSetLocalNameResult = z.infer<typeof remotePeerSetLocalNameResultSchema>;

export const remotePeerSwitchTargetParamsSchema = z.object({
  peerId: remotePeerIdSchema,
});
export type RemotePeerSwitchTargetParams = z.infer<typeof remotePeerSwitchTargetParamsSchema>;

export const remotePeerSwitchTargetUnavailableReasonSchema = z.enum([
  "offline",
  "disabled",
  "auth-error",
  "requires-remote-access",
  "tunnel-unavailable",
  "unsupported",
]);
export type RemotePeerSwitchTargetUnavailableReason = z.infer<
  typeof remotePeerSwitchTargetUnavailableReasonSchema
>;

export const remotePeerSwitchTargetResultSchema = z.object({
  ok: z.boolean(),
  url: z.string().min(1).max(4096).optional(),
  origin: z.string().min(1).max(2048).optional(),
  transportKind: remotePeerTransportKindSchema.optional(),
  viaLocalTunnel: z.boolean().optional(),
  reason: remotePeerSwitchTargetUnavailableReasonSchema.optional(),
  error: z.string().max(1000).optional(),
});
export type RemotePeerSwitchTargetResult = z.infer<typeof remotePeerSwitchTargetResultSchema>;

export const remotePeerAddParamsSchema = z
  .object({
    connectionUrl: z.string().min(1).max(4096).optional(),
    origin: z.string().min(1).max(2048).optional(),
    token: z.string().min(1).max(2048).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    color: remotePeerColorSchema.optional(),
    pairBack: z.boolean().optional(),
    meshPeerIds: z.array(remotePeerIdSchema).max(64).optional(),
    selfOrigin: z.string().min(1).max(2048).optional(),
  })
  .refine(
    (input) => Boolean(input.connectionUrl) || (Boolean(input.origin) && Boolean(input.token)),
    "Provide either connectionUrl or both origin and token",
  );
export type RemotePeerAddParams = z.infer<typeof remotePeerAddParamsSchema>;

export const remotePeerIntroducedSshTargetSchema = z.strictObject({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().trim().min(1).max(128).optional(),
  remoteDataDir: z.string().trim().min(1).max(1024).optional(),
});
export type RemotePeerIntroducedSshTarget = z.infer<typeof remotePeerIntroducedSshTargetSchema>;

export const remotePeerSshPrepareParamsSchema = z.strictObject({
  ssh: remotePeerIntroducedSshTargetSchema,
  expectedNodeId: remotePeerNodeIdSchema.optional(),
});
export type RemotePeerSshPrepareParams = z.infer<typeof remotePeerSshPrepareParamsSchema>;

export const remotePeerSshPrepareResultSchema = z.object({
  status: z.enum(["prepared", "existing"]),
  keyId: z.string().min(1).max(128).optional(),
  publicKey: z.string().min(1).max(2048).optional(),
  peerId: remotePeerIdSchema.optional(),
  hostId: remotePeerHostIdSchema.optional(),
  nodeId: remotePeerNodeIdSchema.optional(),
});
export type RemotePeerSshPrepareResult = z.infer<typeof remotePeerSshPrepareResultSchema>;

const remotePeerAddressIntroductionSchema = z.strictObject({
  origin: z.string().min(1).max(2048),
  token: z.string().min(1).max(2048),
  relayV2: remotePeerRelayV2ConfigSchema.optional(),
  replaceTransport: z.literal("relay-v2").optional(),
  name: z.string().trim().min(1).max(120).optional(),
  color: remotePeerColorSchema.optional(),
  expectedNodeId: remotePeerNodeIdSchema.optional(),
});
export const remotePeerIntroduceParamsSchema = z.union([
  remotePeerAddressIntroductionSchema,
  z.strictObject({
    transportKind: z.literal("ssh"),
    ssh: remotePeerIntroducedSshTargetSchema,
    keyId: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(120).optional(),
    color: remotePeerColorSchema.optional(),
    expectedNodeId: remotePeerNodeIdSchema.optional(),
  }),
]);
export type RemotePeerIntroduceParams = z.infer<typeof remotePeerIntroduceParamsSchema>;

export const remotePeerIntroduceResultSchema = z.object({
  status: z.enum(["added", "updated", "existing"]),
  peerId: remotePeerIdSchema,
  hostId: remotePeerHostIdSchema,
  nodeId: remotePeerNodeIdSchema.optional(),
});
export type RemotePeerIntroduceResult = z.infer<typeof remotePeerIntroduceResultSchema>;

export const remotePeerPairingStatusSchema = z.enum([
  "added",
  "updated",
  "existing",
  "failed",
  "skipped",
]);
export type RemotePeerPairingStatus = z.infer<typeof remotePeerPairingStatusSchema>;

export const remotePeerPairingStepSchema = z.object({
  targetPeerId: remotePeerIdSchema,
  targetName: z.string().min(1).max(120),
  introducedHost: z.union([z.literal("local"), remotePeerIdSchema]),
  introducedName: z.string().min(1).max(120),
  status: remotePeerPairingStatusSchema,
  error: z.string().max(1000).optional(),
});
export type RemotePeerPairingStep = z.infer<typeof remotePeerPairingStepSchema>;

export const remotePeerPairingReportSchema = z.object({
  results: z.array(remotePeerPairingStepSchema),
});
export type RemotePeerPairingReport = z.infer<typeof remotePeerPairingReportSchema>;

export const remotePeerBroadcastModeSchema = z.enum(["address", "ssh", "outbound-only"]);
export type RemotePeerBroadcastMode = z.infer<typeof remotePeerBroadcastModeSchema>;

export const remotePeerSyncLinkModeSchema = z.enum(["address", "ssh"]);
export type RemotePeerSyncLinkMode = z.infer<typeof remotePeerSyncLinkModeSchema>;

export const remotePeerSyncLinkSchema = z
  .object({
    targetPeerId: remotePeerIdSchema,
    introducedHost: z.union([z.literal("local"), remotePeerIdSchema]),
    mode: remotePeerSyncLinkModeSchema.optional(),
    origin: z.string().min(1).max(2048).optional(),
  })
  .refine((link) => link.targetPeerId !== link.introducedHost, {
    message: "targetPeerId and introducedHost must differ",
  })
  .refine((link) => !(link.introducedHost === "local" && link.mode === "ssh"), {
    message: "Local host cannot be introduced via SSH mode",
  });
export type RemotePeerSyncLink = z.infer<typeof remotePeerSyncLinkSchema>;

export const remotePeerSyncLinksParamsSchema = z.object({
  links: z.array(remotePeerSyncLinkSchema).max(REMOTE_PEER_SYNC_LINKS_MAX_BATCH),
});
export type RemotePeerSyncLinksParams = z.infer<typeof remotePeerSyncLinksParamsSchema>;

export const remotePeerSyncMeshParamsSchema = z.object({
  peerIds: z.array(remotePeerIdSchema).max(64).optional(),
  includeSelf: z.boolean().optional(),
  includeMesh: z.boolean().optional(),
  selfOrigin: z.string().min(1).max(2048).optional(),
  peerOrigins: z.record(remotePeerIdSchema, z.string().min(1).max(2048)).optional(),
  peerModes: z.record(remotePeerIdSchema, remotePeerBroadcastModeSchema).optional(),
});
export type RemotePeerSyncMeshParams = z.infer<typeof remotePeerSyncMeshParamsSchema>;

export const remotePeerEnableRelayParamsSchema = z.object({ peerId: remotePeerIdSchema });
export type RemotePeerEnableRelayParams = z.infer<typeof remotePeerEnableRelayParamsSchema>;
export const remotePeerEnableRelayResultSchema = z.object({
  ok: z.boolean(),
  peer: remotePeerSummarySchema,
  relayOrigin: z.string().max(2048).optional(),
  error: z.string().max(1000).optional(),
});
export type RemotePeerEnableRelayResult = z.infer<typeof remotePeerEnableRelayResultSchema>;

export const remotePeerBindAccountParamsSchema = z.discriminatedUnion("action", [
  z.strictObject({
    peerId: remotePeerIdSchema,
    action: z.literal("start"),
    requestId: z.uuid().optional(),
  }),
  z.strictObject({
    peerId: remotePeerIdSchema,
    action: z.enum(["status", "cancel"]),
    requestId: z.uuid(),
  }),
]);
export type RemotePeerBindAccountParams = z.infer<typeof remotePeerBindAccountParamsSchema>;

export const remotePeerBindAccountErrorSchema = z.object({
  state: z.literal("error"),
  code: z.enum([
    "signed-out",
    "unavailable",
    "unsupported",
    "account-conflict",
    "relay-conflict",
    "busy",
    "expired",
    "relay-failed",
    "relay-unconfirmed",
    "failed",
  ]),
});
export const remotePeerBindAccountResultSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("pending"),
    requestId: z.uuid(),
    userCode: z.string().min(1).max(64),
    verificationUriComplete: z.string().min(1).max(2048),
    expiresAt: z.number().int().positive(),
  }),
  z.object({ state: z.literal("connected") }),
  z.object({ state: z.literal("cancelled") }),
  remotePeerBindAccountErrorSchema,
]);
export type RemotePeerBindAccountResult = z.infer<typeof remotePeerBindAccountResultSchema>;

export const remotePeerUpdateParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  extensionNotifications: z.boolean().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  color: remotePeerColorSchema.nullable().optional(),
  connectionUrl: z.string().min(1).max(4096).optional(),
  origin: z.string().min(1).max(2048).optional(),
  token: z.string().min(1).max(2048).optional(),
  enabled: z.boolean().optional(),
  ssh: remotePeerSshUpdateSchema.optional(),
  password: z.string().max(1024).optional(),
  installAuthorizedKey: z.boolean().optional(),
  sessionId: z.string().min(1).max(128).optional(),
});
export type RemotePeerUpdateParams = z.infer<typeof remotePeerUpdateParamsSchema>;

export const remotePeerIdParamsSchema = z.object({
  peerId: remotePeerIdSchema,
});
export type RemotePeerIdParams = z.infer<typeof remotePeerIdParamsSchema>;

export const remotePeerRemoveResultSchema = z.object({
  removed: z.boolean(),
});
export type RemotePeerRemoveResult = z.infer<typeof remotePeerRemoveResultSchema>;

export const remotePeerTestParamsSchema = z
  .object({
    peerId: remotePeerIdSchema.optional(),
    connectionUrl: z.string().min(1).max(4096).optional(),
    origin: z.string().min(1).max(2048).optional(),
    token: z.string().min(1).max(2048).optional(),
  })
  .refine(
    (input) =>
      Boolean(input.peerId) ||
      Boolean(input.connectionUrl) ||
      (Boolean(input.origin) && Boolean(input.token)),
    "Provide peerId, connectionUrl, or both origin and token",
  );
export type RemotePeerTestParams = z.infer<typeof remotePeerTestParamsSchema>;

export const remotePeerTestProjectSchema = z.object({
  id: z.string().min(1).max(1024),
  name: z.string().min(1).max(512),
  path: z.string().min(1).max(8192),
});
export type RemotePeerTestProject = z.infer<typeof remotePeerTestProjectSchema>;

export const remotePeerTestResultSchema = z.object({
  ok: z.boolean(),
  nodeId: remotePeerNodeIdSchema.optional(),
  supportsPeerPairing: z.boolean().optional(),
  pairedBack: z.boolean().optional(),
  latencyMs: z.number().int().nonnegative().optional(),
  origin: z.string().max(2048).optional(),
  transportKind: remotePeerTransportKindSchema.optional(),
  encrypted: z.boolean().optional(),
  version: z.string().max(128).optional(),
  platform: z.string().max(64).optional(),
  hostname: z.string().max(255).optional(),
  homeDir: z.string().max(4096).optional(),
  projectCount: z.number().int().nonnegative().optional(),
  projects: z.array(remotePeerTestProjectSchema).optional(),
  error: z.string().max(1000).optional(),
});
export type RemotePeerTestResult = z.infer<typeof remotePeerTestResultSchema>;

export const remotePeerManifestProjectSchema = z.object({
  id: z.string().min(1).max(1024),
  name: z.string().min(1).max(512),
  path: z.string().min(1).max(8192),
  threadIds: z.array(z.string().min(1).max(1024)),
});
export type RemotePeerManifestProject = z.infer<typeof remotePeerManifestProjectSchema>;

export const remotePeerCapabilitiesSchema = z.object({
  /** /api/peer/v1/uploads, /api/peer/v1/prompt, and /api/peer/v1/file are all available. */
  attachments: z.literal(1).optional(),
  /** /api/peer/v1/group-attachments/upload|image|download are available for remote Group Chat. */
  groupAttachments: z.literal(1).optional(),
  /** /api/peer/v1/workspace-files/rpc and /api/peer/v1/workspace-files/download are available. */
  workspaceFiles: z.literal(1).optional(),
  /** /api/peer/v1/git/rpc is available for bounded read-only remote Git inspection. */
  gitReadonly: z.literal(1).optional(),
  /** Peer supports officeToPdf/render over /api/peer/v1/workspace-files/rpc. */
  officePreview: z.literal(1).optional(),
  /** /api/peer/v1/terminals/rpc and /api/peer/v1/terminals/mux are available. */
  terminals: z.literal(1).optional(),
  /** /api/peer/v1/delegation is available for fixed-whitelist cross-host delegation. */
  delegation: z.literal(1).optional(),
  /** POST /api/peer/v1/peers is available. */
  peerPairing: z.literal(1).optional(),
  sshPeerPairing: z.literal(1).optional(),
  /** Host supports includeOperations on extensions/list and expectedVersion on extensions/update. */
  extensionUpdateTracking: z.literal(1).optional(),
  /** Peer supports per-member `showInSidebar` in `codexhost/groups/member/update`. */
  groupMemberSidebarVisibility: z.literal(1).optional(),
  /** Peer supports `codexhost/groups/memory/read` and `codexhost/groups/memory/update`. */
  groupSharedMemory: z.literal(1).optional(),
  /** Peer supports optional leader mode (`leaderMemberId` in `codexhost/groups/update`). */
  groupLeaderMode: z.literal(1).optional(),
  /** Peer supports opt-in lightweight mode (`lightweightMode` in `codexhost/groups/create` and `codexhost/groups/update`). */
  groupLightweightMode: z.literal(1).optional(),
  /** Peer supports per-room `memoryMaxBytes` in `codexhost/groups/create` and `codexhost/groups/update`. */
  groupSharedMemoryMaxBytes: z.literal(1).optional(),
  /** Peer supports per-room `avatar` in `codexhost/groups/create` and `codexhost/groups/update`. */
  groupRoomAvatar: z.literal(1).optional(),
  /** Peer supports `codexhost/schedules/*` RPCs and `schedules-changed` realtime events. */
  schedules: z.literal(1).optional(),
  /** GET/POST /api/peer/v1/update are available for authenticated remote self-update. */
  selfUpdate: z.literal(1).optional(),
  /** The Peer Host's `thread/start` accepts `projectlessWorkspace`, so a remote draft can start
   * without a registered project; the Peer allocates the directory without registering it. */
  projectlessWorkspaces: z.literal(1).optional(),
  /** WS /api/peer/v1/port-forward is available for controlled loopback TCP forwarding. */
  portForward: z.literal(1).optional(),
  /** POST /api/peer/v1/computer is available and the owner allowed paired computers to control this desktop. */
  computerUse: z.literal(1).optional(),
  /** WS /api/peer/v1/sidebar-browser is available for remote sidebar browser streaming. */
  sidebarBrowser: z.literal(1).optional(),
  /** Host supports Relay v2 tunneling, Relay v2 shareOrigins, and one-click Relay v2 migration. */
  relayV2: z.literal(1).optional(),
  sshAccountBinding: z.literal(1).optional(),
});
export type RemotePeerCapabilities = z.infer<typeof remotePeerCapabilitiesSchema>;

export const remotePeerManifestSchema = z.object({
  version: z.string().max(128),
  platform: z.string().max(64),
  hostname: z.string().max(255),
  /** Underlying OS hostname when `hostname` reflects a custom local computer name. */
  defaultHostname: z.string().max(255).optional(),
  homeDir: z.string().max(4096).optional(),
  epoch: z.string().min(1).max(256),
  nodeId: remotePeerNodeIdSchema.optional(),
  computerPublicKey: z.string().max(128).optional(),
  peerNodes: z
    .record(remotePeerHostIdSchema, remotePeerNodeIdSchema)
    .refine((v) => Object.keys(v).length <= 128)
    .optional(),
  projects: z.array(remotePeerManifestProjectSchema),
  shareOrigins: z.array(remotePeerShareOriginSchema).max(16).optional(),
  capabilities: remotePeerCapabilitiesSchema.optional(),
});
export type RemotePeerManifest = z.infer<typeof remotePeerManifestSchema>;

export const remotePeerPromptParamsSchema = z.strictObject({
  threadId: z.string().min(1).max(1024),
  scope: z.string().regex(REMOTE_PEER_UPLOAD_SCOPE_PATTERN).optional(),
  requestId: z.string().min(1).max(256).optional(),
  mode: z.enum(["queue", "steer"]).optional(),
  expectedTurnId: z.string().min(1).max(1024).nullable().optional(),
  content: z
    .array(
      z.discriminatedUnion("type", [
        z.strictObject({ type: z.literal("text"), text: z.string() }),
        z.strictObject({ type: z.literal("file"), receiptId: z.string().min(1).max(128) }),
      ]),
    )
    .min(1)
    .max(64),
});
export type RemotePeerPromptParams = z.infer<typeof remotePeerPromptParamsSchema>;

const remotePeerErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export const remotePeerUploadResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    value: z.object({
      receiptId: z.string().min(1),
      file: z.object({
        attachmentId: z.string(),
        name: z.string(),
        bytes: z.number().int().nonnegative(),
      }),
    }),
  }),
  remotePeerErrorEnvelopeSchema,
]);
export type RemotePeerUploadResult = z.infer<typeof remotePeerUploadResultSchema>;

export const remotePeerGroupUploadResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    value: groupAttachmentSchema,
  }),
  remotePeerErrorEnvelopeSchema,
]);
export type RemotePeerGroupUploadResult = z.infer<typeof remotePeerGroupUploadResultSchema>;

export const remotePeerPromptResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    value: z.object({
      accepted: z.literal(true),
      turnId: z.string().min(1).optional(),
    }),
  }),
  remotePeerErrorEnvelopeSchema,
]);
export type RemotePeerPromptResult = z.infer<typeof remotePeerPromptResultSchema>;

export const remotePeerDirectoryEntrySchema = z.object({
  name: z.string().min(1).max(512),
  path: z.string().min(1).max(8192),
  kind: z.literal("directory"),
});
export type RemotePeerDirectoryEntry = z.infer<typeof remotePeerDirectoryEntrySchema>;

/**
 * Host methods the usage statistics page may forward to a Peer's own Host: its machine-wide
 * statistics, its Harness names and its price table. Nothing else passes through.
 */
export const REMOTE_PEER_USAGE_FORWARDED_METHODS = [
  USAGE_STATISTICS_METHOD,
  ANNUAL_REPORT_METHOD,
  "codexhost/harness/plugins/list",
  MODEL_PRICE_OVERRIDES_GET_METHOD,
  MODEL_PRICE_OVERRIDES_SET_METHOD,
  MODEL_PRICE_DEFAULT_METHOD,
] as const;

/** One usage page request for a Peer's Host; the Peer validates `params` itself. */
export const remotePeerUsageParamsSchema = z.strictObject({
  peerId: remotePeerIdSchema,
  method: z.enum(REMOTE_PEER_USAGE_FORWARDED_METHODS),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type RemotePeerUsageParams = z.infer<typeof remotePeerUsageParamsSchema>;

export const remotePeerListDirsParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  path: z.string().min(1).max(8192).optional(),
});
export type RemotePeerListDirsParams = z.infer<typeof remotePeerListDirsParamsSchema>;

export const remotePeerListDirsResultSchema = z.object({
  path: z.string().min(1).max(8192),
  parentPath: z.string().min(1).max(8192).nullable(),
  homeDir: z.string().min(1).max(8192).optional(),
  entries: z.array(remotePeerDirectoryEntrySchema),
  /** Drive roots such as `C:\`; only Windows Peers that support drive switching send it. */
  drives: z.array(z.string().min(1).max(8)).max(26).optional(),
});
export type RemotePeerListDirsResult = z.infer<typeof remotePeerListDirsResultSchema>;

export const remotePeerCreateDirParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  parentPath: z.string().min(1).max(8192),
  name: z
    .string()
    .min(1)
    .max(255)
    .refine((value) => value.trim().length > 0, "Directory name cannot be blank"),
});
export type RemotePeerCreateDirParams = z.infer<typeof remotePeerCreateDirParamsSchema>;

export const remotePeerCreateDirResultSchema = z.object({
  path: z.string().min(1).max(8192),
  name: z.string().min(1).max(255),
});
export type RemotePeerCreateDirResult = z.infer<typeof remotePeerCreateDirResultSchema>;

export const remotePeerCreateWorkspaceParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  path: z.string().min(1).max(8192),
  title: z.string().trim().min(1).max(255).optional(),
});
export type RemotePeerCreateWorkspaceParams = z.infer<typeof remotePeerCreateWorkspaceParamsSchema>;

export const remotePeerRenameWorkspaceParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  workspaceId: z.string().min(1).max(1024),
  title: z.string().trim().min(1).max(255),
});
export type RemotePeerRenameWorkspaceParams = z.infer<typeof remotePeerRenameWorkspaceParamsSchema>;

export const remotePeerDeleteWorkspaceParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  workspaceId: z.string().min(1).max(1024),
});
export type RemotePeerDeleteWorkspaceParams = z.infer<typeof remotePeerDeleteWorkspaceParamsSchema>;

export const remotePeerWorkspaceMutationResultSchema = z.object({
  workspaceId: z.string().min(1).max(1024).optional(),
  manifest: remotePeerManifestSchema,
});
export type RemotePeerWorkspaceMutationResult = z.infer<
  typeof remotePeerWorkspaceMutationResultSchema
>;

export const delegationRemoteHostsParamsSchema = z.object({
  sessionHostId: z.string().min(1).max(128).optional(),
});
export type DelegationRemoteHostsParams = z.infer<typeof delegationRemoteHostsParamsSchema>;

export const delegationRemoteHostOptionSchema = z.object({
  hostId: z.union([z.literal("local"), remotePeerHostIdSchema]),
  name: z.string().min(1).max(120),
  isLocal: z.boolean().optional(),
  color: remotePeerColorSchema.optional(),
  hostname: z.string().max(255).optional(),
  /** Older servers only listed delegation-capable hosts. */
  delegation: z.boolean().optional(),
  /** The owner allowed paired computers to drive this desktop (peer computer use). */
  computerUse: z.boolean().optional(),
});
export type DelegationRemoteHostOption = z.infer<typeof delegationRemoteHostOptionSchema>;

export const delegationRemoteHostsResultSchema = z.object({
  hosts: z.array(delegationRemoteHostOptionSchema),
});
export type DelegationRemoteHostsResult = z.infer<typeof delegationRemoteHostsResultSchema>;

export const delegationHostHarnessesParamsSchema = z.object({
  hostId: z.union([z.literal("local"), remotePeerHostIdSchema]),
});
export type DelegationHostHarnessesParams = z.infer<typeof delegationHostHarnessesParamsSchema>;

export const delegationHostHarnessOptionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/u),
  name: z.string().min(1).max(120),
});
export type DelegationHostHarnessOption = z.infer<typeof delegationHostHarnessOptionSchema>;

export const delegationHostHarnessesResultSchema = z.object({
  harnesses: z.array(delegationHostHarnessOptionSchema),
});
export type DelegationHostHarnessesResult = z.infer<typeof delegationHostHarnessesResultSchema>;

export const sshConfigHostEntrySchema = z.object({
  alias: z.string().min(1).max(255),
  hostName: z.string().max(255).optional(),
  user: z.string().max(128).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  identityFile: z.string().max(1024).optional(),
});
export type SshConfigHostEntry = z.infer<typeof sshConfigHostEntrySchema>;

export const remotePeerListSshConfigHostsResultSchema = z.object({
  hosts: z.array(sshConfigHostEntrySchema),
});
export type RemotePeerListSshConfigHostsResult = z.infer<
  typeof remotePeerListSshConfigHostsResultSchema
>;

export const remotePeerSshConnectParamsSchema = z.object({
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().trim().min(1).max(128).optional(),
  identityFile: z.string().trim().min(1).max(1024).optional(),
  authMode: remotePeerSshAuthModeSchema.default("auto"),
  password: z.string().max(1024).optional(),
  installAuthorizedKey: z.boolean().optional(),
  name: z.string().trim().min(1).max(120).optional(),
  color: remotePeerColorSchema.optional(),
  remoteDataDir: z.string().trim().min(1).max(1024).optional(),
  sessionId: z.string().min(1).max(128).optional(),
});
export type RemotePeerSshConnectParams = z.infer<typeof remotePeerSshConnectParamsSchema>;

export const remotePeerSshTestResultSchema = z.object({
  ok: z.boolean(),
  codexhostInstalled: z.boolean(),
  version: z.string().max(128).optional(),
  nodeId: remotePeerNodeIdSchema.optional(),
  platform: z.string().max(64).optional(),
  hostname: z.string().max(255).optional(),
  latencyMs: z.number().int().nonnegative().optional(),
  errorCode: z.string().max(128).optional(),
  error: z.string().max(1000).optional(),
});
export type RemotePeerSshTestResult = z.infer<typeof remotePeerSshTestResultSchema>;

export const remotePeerSshInstallResultSchema = z.object({
  ok: z.boolean(),
  version: z.string().max(128).optional(),
  message: z.string().max(1000).optional(),
});
export type RemotePeerSshInstallResult = z.infer<typeof remotePeerSshInstallResultSchema>;

export const remotePeerSshAuthPromptSchema = z.object({
  promptId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128).optional(),
  peerId: remotePeerIdSchema.optional(),
  host: z.string().min(1).max(255),
  kind: z.enum(["host-key", "password", "passphrase", "otp", "generic"]),
  prompt: z.string().min(1).max(1000),
  echo: z.boolean(),
});
export type RemotePeerSshAuthPrompt = z.infer<typeof remotePeerSshAuthPromptSchema>;

export const remotePeerSshRespondAuthParamsSchema = z.object({
  promptId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(128).optional(),
  response: z.string().max(1024).optional(),
  cancel: z.boolean().optional(),
});
export type RemotePeerSshRespondAuthParams = z.infer<typeof remotePeerSshRespondAuthParamsSchema>;

export const relayV2MigrationPeerReadinessSchema = z.enum(RELAY_V2_MIGRATION_PEER_READINESS);
export const relayV2MigrationStepPhaseSchema = z.enum(RELAY_V2_MIGRATION_STEP_PHASES);

export const relayV2MigrationPeerInspectionSchema = z.object({
  peerId: remotePeerIdSchema,
  name: z.string().min(1).max(120),
  transportKind: remotePeerTransportKindSchema,
  state: remotePeerStateSchema,
  version: z.string().max(128).optional(),
  readiness: relayV2MigrationPeerReadinessSchema,
  supportsSelfUpdate: z.boolean().optional(),
  pairedBack: z.boolean().optional(),
  usesLegacyRelayV1: z.boolean().optional(),
  reason: z.string().max(1000).optional(),
});

export const relayV2MigrationPeerOutcomeSchema = z.object({
  peerId: remotePeerIdSchema,
  name: z.string().min(1).max(120),
  previousVersion: z.string().max(128).optional(),
  updatedVersion: z.string().max(128).optional(),
  localToPeerMigrated: z.boolean().optional(),
  peerToLocalMigrated: z.boolean().optional(),
  relayV2Url: z.string().max(2048).optional(),
  reason: z.string().max(1000).optional(),
  error: z.string().max(1000).optional(),
});

export const relayMigrateToV2ParamsSchema = z
  .object({
    dryRun: z.boolean().optional(),
    upgradePeers: z.boolean().optional(),
    switchRemotePeers: z.boolean().optional(),
    confirmRunningTasks: z.boolean().optional(),
    kind: webRelayKindSchema.optional(),
    relayUrl: webRelayUrlSchema.optional(),
    link: webRelayUrlSchema.optional(),
    accessKey: z.string().max(1024).optional(),
    pin: z.union([webRelayPinSchema, z.literal("")]).optional(),
    webEntryUrl: webRelayUrlSchema.optional(),
    v1GraceMs: z.number().int().min(0).max(30_000).optional(),
  })
  .strict();

export const relayMigrateToV2ResultSchema = z.object({
  status: z.enum(["inspected", "migrated", "partial", "rolled-back"]),
  localV2Url: z.string().max(4096).optional(),
  localV2ShareUrl: z.string().max(2048).optional(),
  localRelayUrl: z.string().max(1024).optional(),
  localHostId: z.string().max(128).optional(),
  localPin: webRelayPinSchema.optional(),
  inspectedPeers: z.array(relayV2MigrationPeerInspectionSchema),
  upgradedPeers: z.array(relayV2MigrationPeerOutcomeSchema),
  migratedPeers: z.array(relayV2MigrationPeerOutcomeSchema),
  skippedOfflinePeers: z.array(relayV2MigrationPeerOutcomeSchema),
  failedPeers: z.array(relayV2MigrationPeerOutcomeSchema),
  error: z.string().max(1000).optional(),
});

export const relayV2MigrationProgressEventSchema = z.object({
  phase: relayV2MigrationStepPhaseSchema,
  detail: z.string().max(1000).optional(),
  completedPeers: z.number().int().nonnegative().optional(),
  totalPeers: z.number().int().nonnegative().optional(),
});

export const relayV2ReadyEventSchema = z.object({
  entryUrl: webRelayUrlSchema,
  relayUrl: webRelayUrlSchema,
  hostId: z.string().regex(/^[a-z2-7]{26}$/),
  pin: webRelayPinSchema.optional(),
});
