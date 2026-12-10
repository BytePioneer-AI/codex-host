import { z } from "zod";
import { groupAttachmentSchema } from "./group-chat.js";
import {
  MODEL_PRICE_DEFAULT_METHOD,
  MODEL_PRICE_OVERRIDES_GET_METHOD,
  MODEL_PRICE_OVERRIDES_SET_METHOD,
} from "./model-price-overrides.js";
import { USAGE_STATISTICS_METHOD } from "./usage-statistics.js";

export const REMOTE_PEER_HOST_ID_PREFIX = "remote-peer:";
export const REMOTE_PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;

export const REMOTE_PEERS_METHODS = {
  list: "codexhost/remote-peers/list",
  add: "codexhost/remote-peers/add",
  update: "codexhost/remote-peers/update",
  remove: "codexhost/remote-peers/remove",
  reconnect: "codexhost/remote-peers/reconnect",
  test: "codexhost/remote-peers/test",
  syncMesh: "codexhost/remote-peers/syncMesh",
  syncLinks: "codexhost/remote-peers/syncLinks",
  enableRelay: "codexhost/remote-peers/enableRelay",
  upgrade: "codexhost/remote-peers/upgrade",
  listDirs: "codexhost/remote-peers/listDirs",
  createDir: "codexhost/remote-peers/createDir",
  createWorkspace: "codexhost/remote-peers/createWorkspace",
  renameWorkspace: "codexhost/remote-peers/renameWorkspace",
  deleteWorkspace: "codexhost/remote-peers/deleteWorkspace",
  listSshConfigHosts: "codexhost/remote-peers/ssh/listConfigHosts",
  testSsh: "codexhost/remote-peers/ssh/test",
  addSsh: "codexhost/remote-peers/ssh/add",
  installSsh: "codexhost/remote-peers/ssh/install",
  respondSshAuth: "codexhost/remote-peers/ssh/respondAuth",
  usage: "codexhost/remote-peers/usage",
} as const;

export const REMOTE_PEERS_CHANGED_EVENT = "codexhost/remote-peers/changed";
export const REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT = "codexhost/remote-peers/ssh/authPrompt";

export function remotePeerHostId(peerId: string): string {
  return `${REMOTE_PEER_HOST_ID_PREFIX}${peerId}`;
}

export function peerIdFromRemoteHostId(hostId: string): string | undefined {
  if (!hostId.startsWith(REMOTE_PEER_HOST_ID_PREFIX)) return undefined;
  const peerId = hostId.slice(REMOTE_PEER_HOST_ID_PREFIX.length);
  return REMOTE_PEER_ID_PATTERN.test(peerId) ? peerId : undefined;
}

export const remotePeerIdSchema = z.string().regex(REMOTE_PEER_ID_PATTERN);
export const remotePeerNodeIdSchema = z.string().regex(REMOTE_PEER_ID_PATTERN);
export const remotePeerHostIdSchema = z.string().regex(/^remote-peer:[a-zA-Z0-9_-]{1,64}$/u);

export const remotePeerTransportKindSchema = z.enum([
  "relay",
  "relay-v2",
  "tailscale",
  "lan",
  "ssh",
  "custom",
]);
export type RemotePeerTransportKind = z.infer<typeof remotePeerTransportKindSchema>;

export const remotePeerRelayV2ConfigSchema = z.object({
  relayUrl: z.string().trim().min(1).max(1024),
  hostId: z.string().regex(/^[a-z2-7]{26}$/),
  pin: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .optional(),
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

export const REMOTE_PEER_COLORS = [
  "blue",
  "purple",
  "cyan",
  "green",
  "amber",
  "rose",
  "slate",
] as const;
export const remotePeerColorSchema = z.enum(REMOTE_PEER_COLORS);
export type RemotePeerColor = z.infer<typeof remotePeerColorSchema>;

const REMOTE_PEER_COLOR_SET: ReadonlySet<string> = new Set(REMOTE_PEER_COLORS);

/** Deterministic fallback color derived from hostId so every surface agrees when unconfigured. */
export function defaultRemotePeerColor(hostId: string): RemotePeerColor {
  let hash = 2166136261;
  for (let i = 0; i < hostId.length; i += 1) {
    hash ^= hostId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return REMOTE_PEER_COLORS[(hash >>> 0) % REMOTE_PEER_COLORS.length] ?? REMOTE_PEER_COLORS[0];
}

export function resolveRemotePeerColor(hostId: string, color?: string | null): RemotePeerColor {
  if (typeof color === "string" && REMOTE_PEER_COLOR_SET.has(color)) {
    return color as RemotePeerColor;
  }
  return defaultRemotePeerColor(hostId);
}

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
});
export type RemotePeerShareOrigin = z.infer<typeof remotePeerShareOriginSchema>;

export const remotePeerUpgradePhaseSchema = z.enum([
  "starting",
  "prepared",
  "downloading",
  "waiting-for-exit",
  "installing",
  "restarting",
  "reconnecting",
  "succeeded",
  "failed",
]);
export type RemotePeerUpgradePhase = z.infer<typeof remotePeerUpgradePhaseSchema>;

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
  state: remotePeerStateSchema,
  supportsPeerPairing: z.boolean().optional(),
  supportsSshPeerPairing: z.boolean().optional(),
  supportsSelfUpdate: z.boolean().optional(),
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
  localPlatform: z.string().max(64).optional(),
  localVersion: z.string().max(128).optional(),
  latestVersion: z.string().max(128).nullable().optional(),
  peers: z.array(remotePeerSummarySchema),
});
export type RemotePeerListResult = z.infer<typeof remotePeerListResultSchema>;

const STRICT_SEMVER_PATTERN =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const DEV_PRERELEASE_IDENTIFIER = /^(?:dev|local|dirty|snapshot)$/iu;

export interface ParsedStrictSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly normalized: string;
}

/** Parse a strict SemVer 2.0.0 string (optional single leading `v`), rejecting malformed or overflow inputs. */
export function parseStrictSemver(raw: string | null | undefined): ParsedStrictSemver | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  const match = STRICT_SEMVER_PATTERN.exec(trimmed);
  if (!match) return undefined;
  const majorStr = match[1]!;
  const minorStr = match[2]!;
  const patchStr = match[3]!;
  // Reject leading zeroes on numeric core identifiers (e.g. "01.2.3").
  if (
    (majorStr.length > 1 && majorStr.startsWith("0")) ||
    (minorStr.length > 1 && minorStr.startsWith("0")) ||
    (patchStr.length > 1 && patchStr.startsWith("0"))
  ) {
    return undefined;
  }
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const patch = Number(patchStr);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return undefined;
  }
  const preRaw = match[4];
  const prerelease = preRaw === undefined ? [] : preRaw.split(".");
  for (const part of prerelease) {
    if (/^\d+$/u.test(part) && part.length > 1 && part.startsWith("0")) return undefined;
  }
  const normalized =
    preRaw === undefined ? `${major}.${minor}.${patch}` : `${major}.${minor}.${patch}-${preRaw}`;
  return { major, minor, patch, prerelease, normalized };
}

/** Compare two parsed SemVer values per SemVer 2.0.0 precedence rules (-1, 0, or 1). */
export function compareParsedSemver(
  left: ParsedStrictSemver,
  right: ParsedStrictSemver,
): -1 | 0 | 1 {
  if (left.major !== right.major) return left.major < right.major ? -1 : 1;
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1;
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const maxLen = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = left.prerelease[i];
    const b = right.prerelease[i];
    if (a === b) continue;
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNum = /^\d+$/u.test(a);
    const bNum = /^\d+$/u.test(b);
    if (aNum && bNum) {
      if (a.length !== b.length) return a.length < b.length ? -1 : 1;
      if (a !== b) return a < b ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

/** Format a valid non-placeholder peer version for display (omits `0.0.0` or non-semver strings). */
export function formatRemotePeerVersion(raw: string | null | undefined): string | undefined {
  const parsed = parseStrictSemver(raw);
  if (!parsed) return undefined;
  if (parsed.major === 0 && parsed.minor === 0 && parsed.patch === 0) return undefined;
  return parsed.normalized;
}

/**
 * Determine whether a remote peer's reported version is strictly behind the latest stable release.
 *
 * Returns `false` for missing/non-semver versions, placeholder `0.0.0`, local `-dev`/`-local`
 * prereleases, prereleases ahead of the latest stable release, or non-stable `latestVersion`.
 */
export function isRemotePeerVersionOutdated(
  peerVersion: string | null | undefined,
  latestVersion: string | null | undefined,
): boolean {
  const peer = parseStrictSemver(peerVersion);
  const latest = parseStrictSemver(latestVersion);
  if (!peer || !latest) return false;
  // Latest formal release must be a non-zero stable version (no prerelease tag).
  if (latest.prerelease.length > 0) return false;
  if (latest.major === 0 && latest.minor === 0 && latest.patch === 0) return false;
  // Placeholder 0.0.0 or explicit dev/local builds are not prompted to auto-update.
  if (peer.major === 0 && peer.minor === 0 && peer.patch === 0) return false;
  if (peer.prerelease.some((id) => DEV_PRERELEASE_IDENTIFIER.test(id))) return false;
  return compareParsedSemver(peer, latest) < 0;
}

export function isRemotePeerUpgradeActivePhase(phase: RemotePeerUpgradePhase | undefined): boolean {
  return (
    phase === "starting" ||
    phase === "prepared" ||
    phase === "downloading" ||
    phase === "waiting-for-exit" ||
    phase === "installing" ||
    phase === "restarting" ||
    phase === "reconnecting"
  );
}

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

export const REMOTE_PEER_SYNC_LINKS_MAX_BATCH = 256;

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

export const remotePeerUpdateParamsSchema = z.object({
  peerId: remotePeerIdSchema,
  name: z.string().trim().min(1).max(120).optional(),
  color: remotePeerColorSchema.nullable().optional(),
  connectionUrl: z.string().min(1).max(4096).optional(),
  origin: z.string().min(1).max(2048).optional(),
  token: z.string().min(1).max(2048).optional(),
  enabled: z.boolean().optional(),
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
  /** Peer supports officeToPdf/render over /api/peer/v1/workspace-files/rpc. */
  officePreview: z.literal(1).optional(),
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
  /** Peer supports per-room `memoryMaxBytes` in `codexhost/groups/create` and `codexhost/groups/update`. */
  groupSharedMemoryMaxBytes: z.literal(1).optional(),
  /** GET/POST /api/peer/v1/update are available for authenticated remote self-update. */
  selfUpdate: z.literal(1).optional(),
  /** WS /api/peer/v1/port-forward is available for controlled loopback TCP forwarding. */
  portForward: z.literal(1).optional(),
});
export type RemotePeerCapabilities = z.infer<typeof remotePeerCapabilitiesSchema>;

export const remotePeerManifestSchema = z.object({
  version: z.string().max(128),
  platform: z.string().max(64),
  hostname: z.string().max(255),
  homeDir: z.string().max(4096).optional(),
  epoch: z.string().min(1).max(256),
  nodeId: remotePeerNodeIdSchema.optional(),
  peerNodes: z
    .record(remotePeerHostIdSchema, remotePeerNodeIdSchema)
    .refine((v) => Object.keys(v).length <= 128)
    .optional(),
  projects: z.array(remotePeerManifestProjectSchema),
  shareOrigins: z.array(remotePeerShareOriginSchema).max(16).optional(),
  capabilities: remotePeerCapabilitiesSchema.optional(),
});
export type RemotePeerManifest = z.infer<typeof remotePeerManifestSchema>;

export const REMOTE_PEER_UPLOAD_SCOPE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export const REMOTE_PEER_FILE_PROXY_PATH = "/api/remote-peer/file";

export function remotePeerHarnessIconPath(peerId: string, harnessId: string): string {
  return `/harness-icons/peer/${encodeURIComponent(peerId)}/${encodeURIComponent(harnessId)}`;
}

function encodeUtf8Base64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/** Deterministic workspace ID matching `packages/web-server/src/remote-workspaces.ts`. */
export function remotePeerWorkspaceId(hostId: string, projectId: string | null): string {
  return `remote-workspace:${encodeUtf8Base64Url(JSON.stringify([hostId, projectId]))}`;
}

export function remotePeerHarnessPresentationPath(peerId: string): string {
  return `/harness-icons/peer/${encodeURIComponent(peerId)}/presentation.json`;
}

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
    value: z.object({ accepted: z.literal(true) }),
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

export const DELEGATION_REMOTE_HOSTS_METHOD = "codexhost/delegation/remoteHosts";
export const DELEGATION_HOST_HARNESSES_METHOD = "codexhost/delegation/hostHarnesses";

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
