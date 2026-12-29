export const REMOTE_PEER_HOST_ID_PREFIX = "remote-peer:";
export const REMOTE_PEER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;

export const REMOTE_PEERS_METHODS = {
  list: "codexhost/remote-peers/list",
  getEditable: "codexhost/remote-peers/getEditable",
  setLocalName: "codexhost/remote-peers/setLocalName",
  switchTarget: "codexhost/remote-peers/switchTarget",
  add: "codexhost/remote-peers/add",
  update: "codexhost/remote-peers/update",
  remove: "codexhost/remote-peers/remove",
  reconnect: "codexhost/remote-peers/reconnect",
  test: "codexhost/remote-peers/test",
  syncMesh: "codexhost/remote-peers/syncMesh",
  syncLinks: "codexhost/remote-peers/syncLinks",
  enableRelay: "codexhost/remote-peers/enableRelay",
  bindAccount: "codexhost/remote-peers/bindAccount",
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

export const REMOTE_PEER_COLORS = [
  "blue",
  "purple",
  "cyan",
  "green",
  "amber",
  "rose",
  "slate",
] as const;
export type RemotePeerColor = (typeof REMOTE_PEER_COLORS)[number];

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

export const REMOTE_PEER_UPGRADE_PHASES = [
  "starting",
  "prepared",
  "downloading",
  "waiting-for-exit",
  "installing",
  "restarting",
  "reconnecting",
  "succeeded",
  "failed",
] as const;
export type RemotePeerUpgradePhase = (typeof REMOTE_PEER_UPGRADE_PHASES)[number];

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

export const REMOTE_PEER_SYNC_LINKS_MAX_BATCH = 256;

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

export const DELEGATION_REMOTE_HOSTS_METHOD = "codexhost/delegation/remoteHosts";
export const DELEGATION_HOST_HARNESSES_METHOD = "codexhost/delegation/hostHarnesses";

export const RELAY_MIGRATE_TO_V2_METHOD = "codexhost/relay/migrateToV2";
export const RELAY_MIGRATION_PROGRESS_EVENT = "codexhost/relay/migrationProgress";
export const RELAY_V2_READY_EVENT = "codexhost/relay/v2Ready";

export const RELAY_V2_MIGRATION_PEER_READINESS = [
  "online-v2-ready",
  "online-needs-upgrade",
  "offline-skipped",
] as const;
export type RelayV2MigrationPeerReadiness = (typeof RELAY_V2_MIGRATION_PEER_READINESS)[number];

export const RELAY_V2_MIGRATION_STEP_PHASES = [
  "inspecting",
  "upgrading-peers",
  "establishing-v2",
  "verifying-and-committing",
  "completed",
  "failed",
] as const;
export type RelayV2MigrationStepPhase = (typeof RELAY_V2_MIGRATION_STEP_PHASES)[number];

export interface RelayV2MigrationPeerInspection {
  peerId: string;
  name: string;
  transportKind: "relay" | "relay-v2" | "tailscale" | "lan" | "ssh" | "custom";
  state: "connected" | "connecting" | "auth-error" | "offline" | "disabled";
  version?: string | undefined;
  readiness: RelayV2MigrationPeerReadiness;
  supportsSelfUpdate?: boolean | undefined;
  pairedBack?: boolean | undefined;
  usesLegacyRelayV1?: boolean | undefined;
  reason?: string | undefined;
}

export interface RelayV2MigrationPeerOutcome {
  peerId: string;
  name: string;
  previousVersion?: string | undefined;
  updatedVersion?: string | undefined;
  localToPeerMigrated?: boolean | undefined;
  peerToLocalMigrated?: boolean | undefined;
  relayV2Url?: string | undefined;
  reason?: string | undefined;
  error?: string | undefined;
}

export interface RelayMigrateToV2Params {
  dryRun?: boolean | undefined;
  upgradePeers?: boolean | undefined;
  switchRemotePeers?: boolean | undefined;
  confirmRunningTasks?: boolean | undefined;
  kind?: "official" | "self-hosted" | undefined;
  relayUrl?: string | undefined;
  link?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  webEntryUrl?: string | undefined;
  v1GraceMs?: number | undefined;
}

export interface RelayMigrateToV2Result {
  status: "inspected" | "migrated" | "partial" | "rolled-back";
  localV2Url?: string | undefined;
  localV2ShareUrl?: string | undefined;
  localRelayUrl?: string | undefined;
  localHostId?: string | undefined;
  localPin?: string | undefined;
  inspectedPeers: RelayV2MigrationPeerInspection[];
  upgradedPeers: RelayV2MigrationPeerOutcome[];
  migratedPeers: RelayV2MigrationPeerOutcome[];
  skippedOfflinePeers: RelayV2MigrationPeerOutcome[];
  failedPeers: RelayV2MigrationPeerOutcome[];
  error?: string | undefined;
}

export interface RelayV2MigrationProgressEvent {
  phase: RelayV2MigrationStepPhase;
  detail?: string | undefined;
  completedPeers?: number | undefined;
  totalPeers?: number | undefined;
}

export interface RelayV2ReadyEvent {
  entryUrl: string;
  relayUrl: string;
  hostId: string;
  pin?: string | undefined;
}
