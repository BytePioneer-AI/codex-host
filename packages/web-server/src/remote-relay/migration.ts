import { hostname } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import * as c from "@codexhost/shared-contracts";
import type { AccessTokenStore } from "../access-tokens.ts";
import type { PeerHostClient } from "../peer-host-client.ts";
import type { PeerHostManager } from "../peer-host-manager.ts";
import { classifyPeerTransport, isRelayV2PeerRecord, isSshPeerRecord } from "../peer-host-store.ts";
import { sanitizePairingError } from "../peer-pairing.ts";
import { formatRelayV2AccessUrl, parseRelayV2SetupLink } from "../remote-relay-v2/links.ts";
import { OFFICIAL_RELAY_V2_URL } from "./settings.ts";
import { normalizeNodeUrlKey } from "./v2-pinned-channel.ts";
import type { RemoteRelay } from "./state.ts";

const DEFAULT_UPGRADE_POLL_INTERVAL_MS = 1_000;
const DEFAULT_UPGRADE_WAIT_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_LOCAL_V1_GRACE_MS = 1_500;
const DEFAULT_RELAY_V1_GRACE_MS = 3_000;

export interface RelayV2MigrationRunOptions {
  signal?: AbortSignal | undefined;
  fromRelay?: boolean | undefined;
  localName?: string | undefined;
  v2ConnectTimeoutMs?: number | undefined;
  upgradePollIntervalMs?: number | undefined;
  upgradeWaitTimeoutMs?: number | undefined;
}

function isPeerV2Ready(client: PeerHostClient): boolean {
  return (
    client.manifest?.capabilities?.relayV2 === 1 ||
    isRelayV2PeerRecord(client.record) ||
    client.manifest?.shareOrigins?.some((entry) => entry.relayV2 !== undefined) === true
  );
}

function isPeerUsingLegacyRelayV1(client: PeerHostClient): boolean {
  if (isSshPeerRecord(client.record) || isRelayV2PeerRecord(client.record)) return false;
  if (classifyPeerTransport(client.record.origin).transportKind === "relay") return true;
  return (
    client.manifest?.shareOrigins?.some(
      (entry) =>
        entry.kind === "relay" &&
        entry.relayV2 === undefined &&
        entry.origin === client.record.origin,
    ) === true
  );
}

function inspectPeerClient(client: PeerHostClient): c.RelayV2MigrationPeerInspection {
  const summary = client.summary();
  const usesLegacyRelayV1 = isPeerUsingLegacyRelayV1(client);
  if (!client.isHttpReady) {
    return {
      peerId: summary.peerId,
      name: summary.name,
      transportKind: summary.transportKind,
      state: summary.state,
      ...(summary.version !== undefined ? { version: summary.version } : {}),
      readiness: "offline-skipped",
      ...(summary.supportsSelfUpdate !== undefined
        ? { supportsSelfUpdate: summary.supportsSelfUpdate }
        : {}),
      ...(summary.pairedBack !== undefined ? { pairedBack: summary.pairedBack } : {}),
      usesLegacyRelayV1,
      reason:
        summary.lastError ??
        (summary.state === "auth-error"
          ? "Remote peer rejected the access token"
          : "Remote peer is offline"),
    };
  }
  const ready = isPeerV2Ready(client);
  return {
    peerId: summary.peerId,
    name: summary.name,
    transportKind: summary.transportKind,
    state: summary.state,
    ...(summary.version !== undefined ? { version: summary.version } : {}),
    readiness: ready ? "online-v2-ready" : "online-needs-upgrade",
    ...(summary.supportsSelfUpdate !== undefined
      ? { supportsSelfUpdate: summary.supportsSelfUpdate }
      : {}),
    ...(summary.pairedBack !== undefined ? { pairedBack: summary.pairedBack } : {}),
    usesLegacyRelayV1,
    ...(ready ? {} : { reason: "Remote peer needs an update to support Relay v2" }),
  };
}

function resolveV2TargetInputs(params: c.RelayMigrateToV2Params): {
  kind?: c.WebRelayKind | undefined;
  relayUrl?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  webEntryUrl?: string | undefined;
} {
  const rawSource = params.link ?? params.relayUrl;
  const parsed = rawSource !== undefined ? parseRelayV2SetupLink(rawSource) : undefined;
  const relayUrl = parsed?.relayUrl;
  const accessKey = params.accessKey !== undefined ? params.accessKey : parsed?.accessKey;
  const pin = params.pin !== undefined ? params.pin : parsed?.pin;
  const kind = params.kind ?? (relayUrl !== undefined ? "self-hosted" : "official");
  return {
    kind,
    ...(relayUrl !== undefined ? { relayUrl } : {}),
    ...(accessKey !== undefined ? { accessKey } : {}),
    ...(pin !== undefined ? { pin } : {}),
    ...(params.webEntryUrl !== undefined ? { webEntryUrl: params.webEntryUrl } : {}),
  };
}

async function waitForPeerUpgrade(
  peerManager: PeerHostManager,
  peerId: string,
  options: {
    pollIntervalMs: number;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
  },
): Promise<{ ok: boolean; updatedVersion?: string | undefined; error?: string | undefined }> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    options.signal?.throwIfAborted();
    const state = peerManager.peerUpgradeState(peerId);
    const client = peerManager.enabledPeerClients().find((entry) => entry.record.peerId === peerId);
    if (!client) {
      return { ok: false, error: "Remote peer is no longer available" };
    }
    if (state?.phase === "failed") {
      return { ok: false, error: state.error ?? "Remote peer upgrade failed" };
    }
    if (state?.phase === "succeeded" || state === undefined) {
      if (client.isHttpReady) {
        await client.probe(options.signal).catch(() => undefined);
        if (isPeerV2Ready(client)) {
          return {
            ok: true,
            updatedVersion:
              state?.updatedVersion ?? c.formatRemotePeerVersion(client.manifest?.version),
          };
        }
        if (state?.phase === "succeeded" || state === undefined) {
          return {
            ok: false,
            error: "Remote peer finished updating but still does not advertise Relay v2 support",
          };
        }
      }
    }
    if (Date.now() >= deadline) {
      return { ok: false, error: "Timed out waiting for remote peer to upgrade and reconnect" };
    }
    await delay(options.pollIntervalMs, undefined, { signal: options.signal });
  }
}

/**
 * Orchestrate a zero-downtime Relay v1 -> v2 migration ("Build New Bridge Before Removing Old Bridge"):
 * 1. Inspect enabled paired peers (`online-v2-ready`, `online-needs-upgrade`, `offline-skipped`).
 * 2. Optionally upgrade `online-needs-upgrade` peers over the live v1 connection and wait for reconnect.
 * 3. Start local Relay v2 in parallel (`beginV2Migration()`) while keeping v1 uninterrupted.
 * 4. Push local v2 link to online v2-ready peers, switch eligible online v1 peers to v2, and verify
 *    each v2 peer tunnel connects cleanly.
 * 5. Emit `RELAY_V2_READY_EVENT` and commit local migration (`commitV2Migration()`) only while local v2
 *    is healthy; otherwise roll back without touching v1 or any peer's saved configuration.
 */
export async function runRelayV2Migration(
  relay: RemoteRelay,
  tokens: AccessTokenStore,
  peerManager: PeerHostManager | undefined,
  params: c.RelayMigrateToV2Params,
  options: RelayV2MigrationRunOptions = {},
): Promise<c.RelayMigrateToV2Result> {
  const signal = options.signal;
  const secrets = new Set<string>([
    tokens.current().secret,
    ...(peerManager ? peerManager.peerTokens() : []),
  ]);
  const sanitize = (message: string): string => sanitizePairingError(message, secrets);
  const emitProgress = (event: c.RelayV2MigrationProgressEvent): void => {
    peerManager?.eventHub.emit(c.RELAY_MIGRATION_PROGRESS_EVENT, event);
  };

  // Step 1: Inspect all enabled paired peers.
  emitProgress({ phase: "inspecting" });
  const enabledClients = peerManager ? peerManager.enabledPeerClients() : [];
  const inspectedPeers = enabledClients.map(inspectPeerClient);
  const skippedOfflinePeers: c.RelayV2MigrationPeerOutcome[] = [];
  const v2ReadyIds = new Set<string>();
  const needsUpgradeClients: PeerHostClient[] = [];

  for (const inspection of inspectedPeers) {
    if (inspection.readiness === "offline-skipped") {
      skippedOfflinePeers.push({
        peerId: inspection.peerId,
        name: inspection.name,
        ...(inspection.reason ? { reason: sanitize(inspection.reason) } : {}),
      });
    } else if (inspection.readiness === "online-v2-ready") {
      v2ReadyIds.add(inspection.peerId);
    } else {
      const client = enabledClients.find((entry) => entry.record.peerId === inspection.peerId);
      if (client) needsUpgradeClients.push(client);
    }
  }

  if (params.dryRun === true) {
    return c.relayMigrateToV2ResultSchema.parse({
      status: "inspected",
      inspectedPeers,
      upgradedPeers: [],
      migratedPeers: [],
      skippedOfflinePeers,
      failedPeers: [],
    });
  }

  const upgradedPeers: c.RelayV2MigrationPeerOutcome[] = [];
  const migratedPeers: c.RelayV2MigrationPeerOutcome[] = [];
  const failedPeers: c.RelayV2MigrationPeerOutcome[] = [];

  // Step 2: Upgrade outdated online peers over the live v1 connection when requested.
  if (needsUpgradeClients.length > 0) {
    if (params.upgradePeers === true && peerManager !== undefined) {
      emitProgress({
        phase: "upgrading-peers",
        completedPeers: 0,
        totalPeers: needsUpgradeClients.length,
      });
      const pollIntervalMs = options.upgradePollIntervalMs ?? DEFAULT_UPGRADE_POLL_INTERVAL_MS;
      const waitTimeoutMs = options.upgradeWaitTimeoutMs ?? DEFAULT_UPGRADE_WAIT_TIMEOUT_MS;
      let completedUpgrades = 0;

      for (const client of needsUpgradeClients) {
        signal?.throwIfAborted();
        const { peerId, name } = client.record;
        const previousVersion = c.formatRemotePeerVersion(client.manifest?.version);
        try {
          const upgradeReply = await peerManager.upgradePeer(
            {
              peerId,
              ...(params.confirmRunningTasks !== undefined
                ? { confirmRunningTasks: params.confirmRunningTasks }
                : {}),
            },
            signal,
          );
          if (upgradeReply.status === "started" || upgradeReply.status === "in-progress") {
            const waited = await waitForPeerUpgrade(peerManager, peerId, {
              pollIntervalMs,
              timeoutMs: waitTimeoutMs,
              signal,
            });
            if (waited.ok) {
              upgradedPeers.push({
                peerId,
                name,
                ...(previousVersion ? { previousVersion } : {}),
                ...(waited.updatedVersion ? { updatedVersion: waited.updatedVersion } : {}),
              });
              v2ReadyIds.add(peerId);
            } else {
              failedPeers.push({
                peerId,
                name,
                ...(previousVersion ? { previousVersion } : {}),
                error: sanitize(waited.error ?? "Remote peer upgrade failed"),
              });
            }
          } else if (upgradeReply.status === "up-to-date") {
            await client.probe(signal).catch(() => undefined);
            if (isPeerV2Ready(client)) {
              upgradedPeers.push({
                peerId,
                name,
                ...(previousVersion ? { previousVersion } : {}),
                ...(upgradeReply.currentVersion
                  ? { updatedVersion: upgradeReply.currentVersion }
                  : {}),
              });
              v2ReadyIds.add(peerId);
            } else {
              failedPeers.push({
                peerId,
                name,
                ...(previousVersion ? { previousVersion } : {}),
                error: "Remote peer reports up-to-date without Relay v2 support",
              });
            }
          } else if (upgradeReply.status === "confirm-running-tasks") {
            failedPeers.push({
              peerId,
              name,
              ...(previousVersion ? { previousVersion } : {}),
              reason: "running-tasks",
              error: `Remote peer has ${String(upgradeReply.runningTaskCount ?? 1)} running task(s); confirm task interruption or upgrade it manually`,
            });
          } else {
            const commandHint = upgradeReply.recommendedCommand
              ? ` (${upgradeReply.recommendedCommand})`
              : "";
            failedPeers.push({
              peerId,
              name,
              ...(previousVersion ? { previousVersion } : {}),
              reason: upgradeReply.status,
              error: sanitize(
                upgradeReply.error ?? `Remote peer requires manual upgrade${commandHint}`,
              ),
            });
          }
        } catch (error) {
          failedPeers.push({
            peerId,
            name,
            ...(previousVersion ? { previousVersion } : {}),
            error: sanitize(
              error instanceof Error ? error.message : "Failed to upgrade remote peer",
            ),
          });
        } finally {
          completedUpgrades += 1;
          emitProgress({
            phase: "upgrading-peers",
            completedPeers: completedUpgrades,
            totalPeers: needsUpgradeClients.length,
          });
        }
      }
    } else {
      for (const client of needsUpgradeClients) {
        failedPeers.push({
          peerId: client.record.peerId,
          name: client.record.name,
          reason: "needs-upgrade",
          error: "Remote peer needs an update to support Relay v2",
        });
      }
    }
  }

  // Step 3: Start local Relay v2 while keeping local Relay v1 uninterrupted (dual-active overlap).
  emitProgress({ phase: "establishing-v2", completedPeers: 0, totalPeers: v2ReadyIds.size });
  const target = resolveV2TargetInputs(params);
  let staged: Awaited<ReturnType<RemoteRelay["beginV2Migration"]>>;
  try {
    staged = await relay.beginV2Migration({
      ...target,
      ...(options.v2ConnectTimeoutMs !== undefined
        ? { timeoutMs: options.v2ConnectTimeoutMs }
        : {}),
      signal,
    });
  } catch (error) {
    const message = sanitize(
      error instanceof Error ? error.message : "Could not establish Relay v2 connection",
    );
    emitProgress({ phase: "failed", detail: message });
    return c.relayMigrateToV2ResultSchema.parse({
      status: "rolled-back",
      inspectedPeers,
      upgradedPeers,
      migratedPeers: [],
      skippedOfflinePeers,
      failedPeers,
      error: message,
    });
  }

  const localSecret = tokens.current().secret;
  secrets.add(localSecret);
  const localV2ShareUrl = staged.url;
  const localV2Url = formatRelayV2AccessUrl({
    webEntryUrl: staged.webEntryUrl,
    relayUrl: staged.relayUrl,
    hostId: staged.hostId,
    key: localSecret,
    pin: staged.pin,
  });
  const localRelayV2Config: c.RemotePeerRelayV2Config = {
    relayUrl: staged.relayUrl,
    hostId: staged.hostId,
    ...(staged.pin !== undefined ? { pin: staged.pin } : {}),
  };
  const localNodeId = peerManager?.selfNodeId();
  const localName =
    (options.localName ?? hostname()).trim().slice(0, 120) || staged.hostId.slice(0, 12);

  try {
    // Step 4: Push local v2 link to online v2-ready peers & switch eligible online v1 peers to v2.
    const readyPeerIds = [...v2ReadyIds];
    let completedPeers = 0;

    for (const peerId of readyPeerIds) {
      signal?.throwIfAborted();
      const client = peerManager
        ?.enabledPeerClients()
        .find((entry) => entry.record.peerId === peerId);
      if (!client || !client.isHttpReady) {
        const original = inspectedPeers.find((entry) => entry.peerId === peerId);
        skippedOfflinePeers.push({
          peerId,
          name: original?.name ?? peerId,
          reason: "Remote peer went offline before migration sync",
        });
        completedPeers += 1;
        emitProgress({
          phase: "establishing-v2",
          completedPeers,
          totalPeers: readyPeerIds.length,
        });
        continue;
      }

      const name = client.record.name;
      const summary = client.summary();
      let peerToLocalMigrated = false;
      let localToPeerMigrated = false;
      let peerRelayV2Url: string | undefined;
      const errors: string[] = [];

      // 4a. Push local v2 link so the remote peer updates its saved record for this host while v1+v2 are both live.
      if (client.manifest?.capabilities?.peerPairing === 1 && summary.pairedBack !== false) {
        try {
          await client.introduce(
            {
              origin: localV2ShareUrl,
              token: localSecret,
              relayV2: localRelayV2Config,
              replaceTransport: "relay-v2",
              name: localName,
              ...(localNodeId !== undefined ? { expectedNodeId: localNodeId } : {}),
            },
            signal,
          );
          peerToLocalMigrated = true;
        } catch (error) {
          errors.push(
            sanitize(
              error instanceof Error
                ? error.message
                : "Could not push Relay v2 link to remote peer",
            ),
          );
        }
      }

      // 4b. Optionally switch eligible online v1 peers to v2 & verify a fresh v2 tunnel back to them.
      if (
        params.switchRemotePeers !== false &&
        peerManager !== undefined &&
        isPeerUsingLegacyRelayV1(client)
      ) {
        try {
          const advertisedV2 = client.manifest?.shareOrigins?.find(
            (entry) => entry.kind === "relay" && entry.relayV2 !== undefined,
          );
          let targetPeerV2 = advertisedV2?.relayV2;
          peerRelayV2Url = advertisedV2?.origin;

          if (targetPeerV2 === undefined) {
            const remoteReply = await client.migrateRemoteRelayToV2(
              {
                upgradePeers: false,
                switchRemotePeers: false,
                v1GraceMs: 5_000,
              },
              signal,
            );
            if (
              remoteReply.status === "rolled-back" ||
              !remoteReply.localRelayUrl ||
              !remoteReply.localHostId
            ) {
              throw new Error(remoteReply.error ?? "Remote peer could not switch its Relay to v2");
            }
            targetPeerV2 = {
              relayUrl: remoteReply.localRelayUrl,
              hostId: remoteReply.localHostId,
              ...(remoteReply.localPin !== undefined ? { pin: remoteReply.localPin } : {}),
            };
            peerRelayV2Url = remoteReply.localV2ShareUrl;
          }

          await peerManager.switchPeerRecordToRelayV2(peerId, targetPeerV2, signal);
          localToPeerMigrated = true;
        } catch (error) {
          errors.push(
            sanitize(
              error instanceof Error
                ? error.message
                : "Could not switch remote peer connection to Relay v2",
            ),
          );
        }
      }

      if (errors.length > 0) {
        failedPeers.push({
          peerId,
          name,
          ...(peerToLocalMigrated ? { peerToLocalMigrated: true } : {}),
          ...(localToPeerMigrated ? { localToPeerMigrated: true } : {}),
          ...(peerRelayV2Url !== undefined ? { relayV2Url: peerRelayV2Url } : {}),
          error: errors.join("; "),
        });
      } else {
        migratedPeers.push({
          peerId,
          name,
          ...(peerToLocalMigrated ? { peerToLocalMigrated: true } : {}),
          ...(localToPeerMigrated ? { localToPeerMigrated: true } : {}),
          ...(peerRelayV2Url !== undefined ? { relayV2Url: peerRelayV2Url } : {}),
          ...(!peerToLocalMigrated && !localToPeerMigrated ? { reason: "already-compatible" } : {}),
        });
      }

      completedPeers += 1;
      emitProgress({
        phase: "establishing-v2",
        completedPeers,
        totalPeers: readyPeerIds.length,
      });
    }

    // Step 5: Verify local v2 is still healthy before committing and tearing down v1.
    emitProgress({ phase: "verifying-and-committing" });
    const v2Healthy = staged.alreadyV2
      ? relay.state.status === "connected" && relay.state.protocol === "v2"
      : relay.pendingV2State?.status === "connected";
    if (!v2Healthy) {
      relay.abortV2Migration();
      const message = "Local Relay v2 connection dropped before commit; kept Relay v1 active";
      emitProgress({ phase: "failed", detail: message });
      return c.relayMigrateToV2ResultSchema.parse({
        status: "rolled-back",
        inspectedPeers,
        upgradedPeers,
        migratedPeers,
        skippedOfflinePeers,
        failedPeers,
        error: message,
      });
    }

    // Broadcast non-secret v2 readiness coordinates while v1 is still open so remote browsers can jump without QR.
    const readyEvent: c.RelayV2ReadyEvent = {
      entryUrl: staged.webEntryUrl,
      relayUrl: staged.relayUrl,
      hostId: staged.hostId,
      ...(staged.pin !== undefined ? { pin: staged.pin } : {}),
    };
    peerManager?.eventHub.emit(c.RELAY_V2_READY_EVENT, readyEvent);

    const graceMs =
      params.v1GraceMs ??
      (options.fromRelay ? DEFAULT_RELAY_V1_GRACE_MS : DEFAULT_LOCAL_V1_GRACE_MS);
    relay.commitV2Migration({ graceMs: staged.alreadyV2 ? 0 : graceMs });

    const status: c.RelayMigrateToV2Result["status"] =
      failedPeers.length > 0 || skippedOfflinePeers.length > 0 ? "partial" : "migrated";
    emitProgress({ phase: "completed" });
    return c.relayMigrateToV2ResultSchema.parse({
      status,
      localV2Url,
      localV2ShareUrl,
      localRelayUrl: staged.relayUrl,
      localHostId: staged.hostId,
      ...(staged.pin !== undefined ? { localPin: staged.pin } : {}),
      inspectedPeers,
      upgradedPeers,
      migratedPeers,
      skippedOfflinePeers,
      failedPeers,
    });
  } catch (error) {
    relay.abortV2Migration();
    const message = sanitize(
      error instanceof Error ? error.message : "Relay v2 migration failed; kept Relay v1 active",
    );
    emitProgress({ phase: "failed", detail: message });
    return c.relayMigrateToV2ResultSchema.parse({
      status: "rolled-back",
      inspectedPeers,
      upgradedPeers,
      migratedPeers,
      skippedOfflinePeers,
      failedPeers,
      error: message,
    });
  }
}

export function formatStagedRelayV2PairingUrl(
  pending: {
    readonly alreadyV2: boolean;
    readonly kind: c.WebRelayKind;
    readonly relayUrl: string;
    readonly webEntryUrl: string;
    readonly hostId: string;
    readonly pin?: string | undefined;
    readonly supportsCompactLink?: boolean | undefined;
  },
  secret: string,
  officialCatalogUrls: readonly string[],
): string {
  const preserveStagedRelayUrl =
    !pending.alreadyV2 &&
    pending.kind === "official" &&
    normalizeNodeUrlKey(pending.relayUrl) !== normalizeNodeUrlKey(OFFICIAL_RELAY_V2_URL);
  return formatRelayV2AccessUrl({
    webEntryUrl: pending.webEntryUrl,
    relayUrl: pending.relayUrl,
    hostId: pending.hostId,
    key: secret,
    pin: pending.pin,
    ...(pending.kind === "official" && !preserveStagedRelayUrl
      ? { officialNodeUrls: officialCatalogUrls }
      : {}),
    ...(preserveStagedRelayUrl
      ? { compact: false }
      : pending.supportsCompactLink
        ? { compact: true }
        : {}),
  });
}
