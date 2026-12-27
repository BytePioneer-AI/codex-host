/**
 * Pure configuration predicates, state-change checks, probe accounting, and
 * channel fan-out helpers for official Relay v2 state management.
 */
import type { WebRelayState } from "@codexhost/shared-contracts";
import type { readServiceOptions } from "../background-service.ts";
import type { RelayV2AccountProfile } from "../relay-account-pairing.ts";
import type {
  RelayV2ClientHandle,
  RelayV2ConnectingDetail,
  RelayV2ConnectingReason,
} from "../remote-relay-v2/client.ts";
import {
  isRelayV2ProbeUnusableReason,
  type RelayV2DirectoryNode,
  type RelayV2NodeProbeResult,
  type RelayV2RankedNode,
} from "../remote-relay-v2/nodes.ts";
import { OFFICIAL_RELAY_HOST, relayKind, relayProtocol } from "./settings.ts";
import { normalizeNodeUrlKey, type PendingRelayV2Migration } from "./v2-pinned-channel.ts";

type SavedServiceOptions = ReturnType<typeof readServiceOptions>;

/** True when saved settings explicitly select official Relay v2. */
export function isOfficialV2SavedConfig(saved: SavedServiceOptions): boolean {
  return relayKind(saved) === "official" && relayProtocol(saved) === "v2";
}

/**
 * True when this Host is configured for official Relay v2 (or unconfigured new setup).
 * Self-hosted relays and legacy v1 configurations must never query the official directory.
 */
export function isOfficialV2DirectoryAllowedForConfig(saved: SavedServiceOptions): boolean {
  if (relayKind(saved) !== "official") return false;
  if (saved.relayProtocol === "v1") return false;
  if (saved.relayProtocol === "v2") return true;
  return saved.relayRegistrations[OFFICIAL_RELAY_HOST]?.hostname === undefined;
}

/** Build a Relay v2 `connecting` state preserving optional reason and diagnostic details. */
export function buildV2ConnectingState(
  reason?: RelayV2ConnectingReason,
  detail?: RelayV2ConnectingDetail,
): WebRelayState {
  return {
    status: "connecting",
    protocol: "v2",
    ...(reason ? { reason } : {}),
    ...(detail?.errorCode ? { errorCode: detail.errorCode } : {}),
    ...(detail?.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
  };
}

/** Classify whether all eligible probed nodes are unusable and return fallback WS candidates. */
export function classifyOfficialV2Fallbacks(params: {
  probed: readonly RelayV2RankedNode[];
  ranked: readonly RelayV2RankedNode[];
  excludedUrls?: ReadonlySet<string> | undefined;
}): {
  readonly fallbackCandidates: readonly RelayV2DirectoryNode[];
  readonly allQuotaDraining: boolean;
} {
  const eligibleProbed = params.probed.filter(
    (item) => !params.excludedUrls?.has(normalizeNodeUrlKey(item.url)),
  );
  const allQuotaDraining =
    params.ranked.length === 0 &&
    eligibleProbed.length > 0 &&
    eligibleProbed.every(
      (item) => item.probe?.reachable === true && isRelayV2ProbeUnusableReason(item.probe.reason),
    );
  const fallbackCandidates =
    params.ranked.length === 0 && !allQuotaDraining
      ? eligibleProbed.filter((item) => !item.probe?.reachable)
      : [];
  return { fallbackCandidates, allQuotaDraining };
}

/** True when an official v2 transition changes visible status, relay URL, or reason. */
export function shouldEmitOfficialV2StateChange(prev: WebRelayState, next: WebRelayState): boolean {
  const prevUrl = prev.status === "connected" && prev.protocol === "v2" ? prev.relayUrl : undefined;
  const nextUrl = next.status === "connected" && next.protocol === "v2" ? next.relayUrl : undefined;
  const prevReason = "reason" in prev ? prev.reason : undefined;
  const nextReason = "reason" in next ? next.reason : undefined;
  return prev.status !== next.status || prevUrl !== nextUrl || prevReason !== nextReason;
}

/** Record fresh probe results in the catalog cache and update auxiliary pool exclusions. */
export function recordOfficialV2ProbeResults(params: {
  probed: readonly RelayV2RankedNode[];
  probes: Map<string, RelayV2NodeProbeResult>;
  markNodeExcluded: (url: string) => void;
  clearNodeExclusion: (url: string) => void;
  excludedUrls?: ReadonlySet<string> | undefined;
}): void {
  for (const item of params.probed) {
    if (!item.probe) continue;
    params.probes.set(item.url, item.probe);
    if (!item.probe.reachable) continue;
    if (isRelayV2ProbeUnusableReason(item.probe.reason)) {
      params.markNodeExcluded(item.url);
    } else if (!params.excludedUrls?.has(normalizeNodeUrlKey(item.url))) {
      params.clearNodeExclusion(item.url);
    }
  }
}

export interface OfficialV2ChannelFanoutTargets {
  readonly isOfficialV2Saved: boolean;
  readonly primaryHandle: RelayV2ClientHandle | undefined;
  readonly pinnedChannel: {
    refreshAuth: (token: string) => void;
    updateProfile: (profile: RelayV2AccountProfile) => void;
  };
  readonly auxiliaryPool: {
    refreshAuth: (token: string) => void;
    updateProfile: (profile: RelayV2AccountProfile) => void;
  };
  readonly pendingMigration: PendingRelayV2Migration | undefined;
}

/** Push a refreshed Relay auth token to all active official v2 control channels. */
export function syncOfficialV2ChannelAuth(
  targets: OfficialV2ChannelFanoutTargets,
  token: string,
): void {
  if (targets.isOfficialV2Saved) {
    targets.primaryHandle?.refreshAuth?.(token);
    targets.pinnedChannel.refreshAuth(token);
    targets.auxiliaryPool.refreshAuth(token);
  }
  if (targets.pendingMigration?.kind === "official") {
    targets.pendingMigration.handle?.refreshAuth?.(token);
  }
}

/** Push an updated account device profile to all active official v2 control channels. */
export function syncOfficialV2ChannelProfile(
  targets: OfficialV2ChannelFanoutTargets,
  profile: RelayV2AccountProfile,
): void {
  if (targets.isOfficialV2Saved) {
    targets.primaryHandle?.updateProfile?.(profile);
    targets.pinnedChannel.updateProfile(profile);
    targets.auxiliaryPool.updateProfile(profile);
  }
  if (targets.pendingMigration?.kind === "official") {
    targets.pendingMigration.handle?.updateProfile?.(profile);
  }
}

/** Merge a committed Relay v2 migration target into persisted service options. */
export function buildCommittedV2ServiceOptions(
  saved: SavedServiceOptions,
  pending: PendingRelayV2Migration,
): SavedServiceOptions {
  const next: SavedServiceOptions = {
    ...saved,
    relayEnabled: true,
    relayKind: pending.kind,
    relayProtocol: "v2",
    ...(pending.kind === "self-hosted" ? { relayV2Url: pending.relayUrl } : {}),
    ...(pending.kind === "self-hosted" && pending.webEntryUrlProvided
      ? { relayV2WebEntryUrl: pending.webEntryUrl }
      : {}),
  };
  if (pending.kind === "self-hosted") {
    if (saved.relayV2Url !== pending.relayUrl) {
      delete next.relayV2DialUrl;
    }
    if (pending.accessKeyProvided) {
      if (pending.accessKey === undefined) delete next.relayV2AccessKey;
      else next.relayV2AccessKey = pending.accessKey;
    }
    if (pending.pinProvided) {
      if (pending.pin === undefined) delete next.relayV2Pin;
      else next.relayV2Pin = pending.pin;
    }
  }
  return next;
}
