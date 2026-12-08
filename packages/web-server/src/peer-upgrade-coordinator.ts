/**
 * Hub-side coordinator for one-click remote peer upgrades across three layered paths:
 *
 * - Path A (`peer-api`): Calls `POST /api/peer/v1/update` on the peer, monitors live progress
 *   via `GET /api/peer/v1/update`, tolerates restart disconnects, and completes once the peer
 *   reconnects with an updated manifest version.
 * - Path B (`ssh`): When an SSH-managed peer returns HTTP 404 (legacy version without
 *   `/api/peer/v1/update`), upgrades `@codexhost/cli` and restarts its background services via
 *   the managed SSH channel, then reconnects the tunnel and refreshes the manifest.
 * - Path C (`unsupported-legacy`): When a non-SSH peer returns HTTP 404, returns a structured
 *   degradation guide with copyable official upgrade commands instead of an opaque error.
 */
import { setTimeout as delay } from "node:timers/promises";
import * as c from "@codexhost/shared-contracts";
import type { PeerHostClient } from "./peer-host-client.ts";
import { isSshPeerRecord } from "./peer-host-store.ts";
import { sanitizePairingError } from "./peer-pairing.ts";
import type { SshUpgradeResult } from "./peer-ssh-tunnel.ts";

export const LEGACY_RECOMMENDED_UPGRADE_COMMAND = "codexhost update";
export const LEGACY_NPM_UPGRADE_COMMAND = "npm install -g @codexhost/cli@latest";

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_POLL_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_TERMINAL_CLEAR_MS = 60_000;
const LEGACY_RUNNING_TASK_CHECK_TIMEOUT_MS = 3_000;
const SSH_VERSION_VERIFY_TIMEOUT_MS = 15_000;

interface TrackedUpgrade {
  state: c.RemotePeerUpgradeState;
  abort: AbortController;
  expectedOrigin: string;
  expectedNodeId?: string | undefined;
  clearTimer?: ReturnType<typeof setTimeout>;
}

export interface PeerUpgradeCoordinatorDeps {
  getClient(peerId: string): PeerHostClient | undefined;
  summarize(client: PeerHostClient): c.RemotePeerSummary;
  changed(hostId?: string): void;
  peerTokens(): string[];
  latestVersion(): string | null;
  upgradeSshRemote(
    client: PeerHostClient,
    options: { version?: string; sessionId?: string; signal: AbortSignal },
  ): Promise<SshUpgradeResult>;
  reconnectSshPeer(
    peerId: string,
    client: PeerHostClient,
    options: { sessionId?: string; signal: AbortSignal },
  ): Promise<PeerHostClient>;
  pollIntervalMs?: number | undefined;
  pollTimeoutMs?: number | undefined;
  terminalClearMs?: number | undefined;
}

function versionReachedTarget(
  currentRaw: string | undefined,
  targetRaw: string | undefined,
  previousRaw: string | undefined,
): boolean {
  const current = c.parseStrictSemver(currentRaw);
  if (!current) return false;
  if (current.major === 0 && current.minor === 0 && current.patch === 0) return false;
  const target = c.parseStrictSemver(targetRaw);
  if (target) {
    return c.compareParsedSemver(current, target) >= 0;
  }
  const previous = c.parseStrictSemver(previousRaw);
  if (previous) {
    return c.compareParsedSemver(current, previous) > 0;
  }
  return false;
}

function cloneState(state: c.RemotePeerUpgradeState): c.RemotePeerUpgradeState {
  return {
    ...state,
    ...(state.npmDownload ? { npmDownload: { ...state.npmDownload } } : {}),
  };
}

export class PeerUpgradeCoordinator {
  private readonly tracked = new Map<string, TrackedUpgrade>();
  private readonly starting = new Set<string>();
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly terminalClearMs: number;
  private closed = false;

  constructor(private readonly deps: PeerUpgradeCoordinatorDeps) {
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.pollTimeoutMs = deps.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.terminalClearMs = deps.terminalClearMs ?? DEFAULT_TERMINAL_CLEAR_MS;
  }

  stateOf(peerId: string): c.RemotePeerUpgradeState | undefined {
    const entry = this.tracked.get(peerId);
    return entry ? cloneState(entry.state) : undefined;
  }

  clearPeer(peerId: string): void {
    const entry = this.tracked.get(peerId);
    if (!entry) return;
    this.tracked.delete(peerId);
    if (entry.clearTimer !== undefined) clearTimeout(entry.clearTimer);
    entry.abort.abort();
  }

  close(): void {
    this.closed = true;
    for (const peerId of [...this.tracked.keys()]) {
      this.clearPeer(peerId);
    }
  }

  private sanitizeError(message: string, client?: PeerHostClient): string {
    const secrets = new Set(this.deps.peerTokens());
    if (client?.record.token) secrets.add(client.record.token);
    return sanitizePairingError(message, secrets);
  }

  private setTrackedState(
    peerId: string,
    entry: TrackedUpgrade,
    next: c.RemotePeerUpgradeState,
    hostId?: string,
  ): void {
    if (this.closed || this.tracked.get(peerId) !== entry) return;
    const prevSerialized = JSON.stringify(entry.state);
    entry.state = next;
    if (next.phase === "succeeded" && this.terminalClearMs > 0) {
      if (entry.clearTimer !== undefined) clearTimeout(entry.clearTimer);
      entry.clearTimer = setTimeout(() => {
        if (this.tracked.get(peerId) === entry) {
          this.tracked.delete(peerId);
          this.deps.changed(hostId);
        }
      }, this.terminalClearMs);
      entry.clearTimer.unref?.();
    }
    if (prevSerialized !== JSON.stringify(next)) {
      this.deps.changed(hostId);
    }
  }

  private async checkLegacyRunningTaskCount(
    client: PeerHostClient,
    signal?: AbortSignal,
  ): Promise<number> {
    if (!client.isHttpReady) return 0;
    const timeout = AbortSignal.timeout(LEGACY_RUNNING_TASK_CHECK_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (combined.aborted) return 0;
    try {
      const result = await client.post<unknown>(
        "rpc",
        { method: "codexhost/update/check", params: {} },
        { timeoutMs: LEGACY_RUNNING_TASK_CHECK_TIMEOUT_MS },
      );
      if (result && typeof result === "object" && "runningTaskCount" in result) {
        const raw = (result as { runningTaskCount?: unknown }).runningTaskCount;
        if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
      }
    } catch {
      // Very old peers or restricted hosts may not expose runningTaskCount; proceed safely.
    }
    return 0;
  }

  async upgrade(
    params: c.RemotePeerUpgradeParams,
    signal?: AbortSignal,
  ): Promise<c.RemotePeerUpgradeResult> {
    const { peerId, confirmRunningTasks, sessionId } = params;
    const client = this.deps.getClient(peerId);
    if (!client) {
      throw new Error("Unknown remote peer");
    }
    if (!client.record.enabled || !client.isHttpReady) {
      return c.remotePeerUpgradeResultSchema.parse({
        status: "failed",
        peer: this.deps.summarize(client),
        error: "Remote peer is not connected",
      });
    }

    const existing = this.tracked.get(peerId);
    if (
      this.starting.has(peerId) ||
      (existing && c.isRemotePeerUpgradeActivePhase(existing.state.phase))
    ) {
      return c.remotePeerUpgradeResultSchema.parse({
        status: "in-progress",
        ...(existing ? { path: existing.state.path } : {}),
        peer: this.deps.summarize(client),
        ...(existing?.state.previousVersion
          ? { currentVersion: existing.state.previousVersion }
          : {}),
        ...(existing?.state.targetVersion ? { targetVersion: existing.state.targetVersion } : {}),
      });
    }

    const previousVersion = c.formatRemotePeerVersion(client.manifest?.version);
    const knownLatest = this.deps.latestVersion() ?? undefined;
    const expectedOrigin = client.record.origin;
    const expectedNodeId = client.manifest?.nodeId ?? client.record.nodeId;

    this.starting.add(peerId);
    try {
      const startPeerApiTracking = (
        initialState: c.RemotePeerUpgradeState,
        targetVersion: string | undefined,
      ): boolean => {
        if (this.closed || this.deps.getClient(peerId) !== client) return false;
        this.clearPeer(peerId);
        const entry: TrackedUpgrade = {
          state: initialState,
          abort: new AbortController(),
          expectedOrigin,
          expectedNodeId,
        };
        this.tracked.set(peerId, entry);
        this.deps.changed(client.hostId);
        void this.monitorPeerApiUpgrade(peerId, entry, targetVersion, previousVersion);
        return true;
      };

      // Path A: Attempt peer native self-update endpoint (`POST /api/peer/v1/update`).
      const native = await client.triggerSelfUpdate(
        confirmRunningTasks === undefined ? {} : { confirmRunningTasks },
        signal,
      );

      if (native.kind === "ok") {
        const { data } = native;
        if (data.outcome === "up-to-date") {
          await client.probe(signal).catch(() => undefined);
          this.clearPeer(peerId);
          this.deps.changed(client.hostId);
          return c.remotePeerUpgradeResultSchema.parse({
            status: "up-to-date",
            path: "peer-api",
            peer: this.deps.summarize(client),
            ...(data.currentVersion || previousVersion
              ? { currentVersion: data.currentVersion ?? previousVersion }
              : {}),
            ...(data.latestVersion || knownLatest
              ? { targetVersion: data.latestVersion ?? knownLatest }
              : {}),
          });
        }

        const targetVersion = data.targetVersion ?? data.status?.version ?? knownLatest;
        const initialState: c.RemotePeerUpgradeState = {
          phase: data.status?.phase ?? "starting",
          path: "peer-api",
          ...(targetVersion ? { targetVersion } : {}),
          ...(previousVersion ? { previousVersion } : {}),
          ...((data.installation ?? data.status?.installation)
            ? { installation: data.installation ?? data.status?.installation ?? undefined }
            : {}),
          ...(data.status?.downloadedBytes !== undefined
            ? { downloadedBytes: data.status.downloadedBytes }
            : {}),
          ...(data.status?.totalBytes !== undefined ? { totalBytes: data.status.totalBytes } : {}),
          ...(data.status?.npmDownload !== undefined
            ? { npmDownload: data.status.npmDownload }
            : {}),
          updatedAt: Math.floor(Date.now() / 1000),
        };
        startPeerApiTracking(initialState, targetVersion);

        return c.remotePeerUpgradeResultSchema.parse({
          status: data.outcome === "in-progress" ? "in-progress" : "started",
          path: "peer-api",
          peer: this.deps.summarize(client),
          ...((data.currentVersion ?? previousVersion)
            ? { currentVersion: data.currentVersion ?? previousVersion }
            : {}),
          ...(targetVersion ? { targetVersion } : {}),
        });
      }

      if (native.kind === "confirm-running-tasks") {
        return c.remotePeerUpgradeResultSchema.parse({
          status: "confirm-running-tasks",
          path: "peer-api",
          peer: this.deps.summarize(client),
          runningTaskCount: native.runningTaskCount,
          ...((native.currentVersion ?? previousVersion)
            ? { currentVersion: native.currentVersion ?? previousVersion }
            : {}),
          ...((native.targetVersion ?? knownLatest)
            ? { targetVersion: native.targetVersion ?? knownLatest }
            : {}),
        });
      }

      if (native.kind === "busy") {
        const initialState: c.RemotePeerUpgradeState = {
          phase: "starting",
          path: "peer-api",
          ...(knownLatest ? { targetVersion: knownLatest } : {}),
          ...(previousVersion ? { previousVersion } : {}),
          updatedAt: Math.floor(Date.now() / 1000),
        };
        startPeerApiTracking(initialState, knownLatest);
        return c.remotePeerUpgradeResultSchema.parse({
          status: "in-progress",
          path: "peer-api",
          peer: this.deps.summarize(client),
          ...(previousVersion ? { currentVersion: previousVersion } : {}),
          ...(knownLatest ? { targetVersion: knownLatest } : {}),
        });
      }

      if (native.kind === "unsupported") {
        return c.remotePeerUpgradeResultSchema.parse({
          status: "unsupported",
          path: "peer-api",
          peer: this.deps.summarize(client),
          ...(previousVersion ? { currentVersion: previousVersion } : {}),
          ...(knownLatest ? { targetVersion: knownLatest } : {}),
          recommendedCommand: LEGACY_RECOMMENDED_UPGRADE_COMMAND,
          fallbackCommand: LEGACY_NPM_UPGRADE_COMMAND,
          error: this.sanitizeError(native.message, client),
        });
      }

      if (native.kind === "failed") {
        // If POST timed out or dropped after the peer already accepted the update, attach tracking.
        const liveStatus = client.isHttpReady
          ? await client
              .readSelfUpdateStatus(signal)
              .then((reply) => reply?.status ?? null)
              .catch(() => null)
          : null;
        if (liveStatus && c.isRemotePeerUpgradeActivePhase(liveStatus.phase)) {
          const targetVersion = liveStatus.version || knownLatest;
          const recoveredState: c.RemotePeerUpgradeState = {
            phase: liveStatus.phase,
            path: "peer-api",
            ...(targetVersion ? { targetVersion } : {}),
            ...(previousVersion ? { previousVersion } : {}),
            installation: liveStatus.installation,
            ...(liveStatus.downloadedBytes !== undefined
              ? { downloadedBytes: liveStatus.downloadedBytes }
              : {}),
            ...(liveStatus.totalBytes !== undefined ? { totalBytes: liveStatus.totalBytes } : {}),
            ...(liveStatus.npmDownload !== undefined
              ? { npmDownload: liveStatus.npmDownload }
              : {}),
            updatedAt: Math.floor(Date.now() / 1000),
          };
          startPeerApiTracking(recoveredState, targetVersion);
          return c.remotePeerUpgradeResultSchema.parse({
            status: "in-progress",
            path: "peer-api",
            peer: this.deps.summarize(client),
            ...(previousVersion ? { currentVersion: previousVersion } : {}),
            ...(targetVersion ? { targetVersion } : {}),
          });
        }
        return c.remotePeerUpgradeResultSchema.parse({
          status: "failed",
          path: "peer-api",
          peer: this.deps.summarize(client),
          ...(previousVersion ? { currentVersion: previousVersion } : {}),
          ...(knownLatest ? { targetVersion: knownLatest } : {}),
          error: this.sanitizeError(native.message, client),
        });
      }

      // HTTP 404 -> legacy peer without `/api/peer/v1/update`.
      // Path B: SSH-managed remote peer fallback (upgrade + restart over SSH channel).
      if (isSshPeerRecord(client.record) && client.record.ssh) {
        if (confirmRunningTasks !== true) {
          const runningTaskCount = await this.checkLegacyRunningTaskCount(client, signal);
          if (runningTaskCount > 0) {
            return c.remotePeerUpgradeResultSchema.parse({
              status: "confirm-running-tasks",
              path: "ssh",
              peer: this.deps.summarize(client),
              runningTaskCount,
              ...(previousVersion ? { currentVersion: previousVersion } : {}),
              ...(knownLatest ? { targetVersion: knownLatest } : {}),
            });
          }
        }

        if (this.closed || this.deps.getClient(peerId) !== client) {
          return c.remotePeerUpgradeResultSchema.parse({
            status: "failed",
            path: "ssh",
            peer: this.deps.summarize(client),
            error: "Remote peer changed before upgrade started",
          });
        }

        const initialState: c.RemotePeerUpgradeState = {
          phase: "installing",
          path: "ssh",
          ...(knownLatest ? { targetVersion: knownLatest } : {}),
          ...(previousVersion ? { previousVersion } : {}),
          installation: "npm",
          updatedAt: Math.floor(Date.now() / 1000),
        };
        this.clearPeer(peerId);
        const entry: TrackedUpgrade = {
          state: initialState,
          abort: new AbortController(),
          expectedOrigin,
          expectedNodeId,
        };
        this.tracked.set(peerId, entry);
        this.deps.changed(client.hostId);
        void this.runSshLegacyUpgrade(
          peerId,
          client,
          entry,
          knownLatest,
          previousVersion,
          sessionId,
        );

        return c.remotePeerUpgradeResultSchema.parse({
          status: "started",
          path: "ssh",
          peer: this.deps.summarize(client),
          ...(previousVersion ? { currentVersion: previousVersion } : {}),
          ...(knownLatest ? { targetVersion: knownLatest } : {}),
        });
      }

      // Path C: Relay / Direct legacy peer graceful degradation.
      return c.remotePeerUpgradeResultSchema.parse({
        status: "unsupported-legacy",
        peer: this.deps.summarize(client),
        ...(previousVersion ? { currentVersion: previousVersion } : {}),
        ...(knownLatest ? { targetVersion: knownLatest } : {}),
        recommendedCommand: LEGACY_RECOMMENDED_UPGRADE_COMMAND,
        fallbackCommand: LEGACY_NPM_UPGRADE_COMMAND,
      });
    } finally {
      this.starting.delete(peerId);
    }
  }

  private async monitorPeerApiUpgrade(
    peerId: string,
    entry: TrackedUpgrade,
    initialTargetVersion: string | undefined,
    previousVersion: string | undefined,
  ): Promise<void> {
    let targetVersion = initialTargetVersion;
    const deadline = Date.now() + this.pollTimeoutMs;
    const signal = entry.abort.signal;
    let sawDisconnect = false;

    while (!signal.aborted && !this.closed && this.tracked.get(peerId) === entry) {
      const client = this.deps.getClient(peerId);
      if (
        !client ||
        !client.record.enabled ||
        client.record.origin !== entry.expectedOrigin ||
        (entry.expectedNodeId !== undefined &&
          client.manifest?.nodeId !== undefined &&
          client.manifest.nodeId !== entry.expectedNodeId)
      ) {
        this.clearPeer(peerId);
        return;
      }

      if (
        client.state === "connected" &&
        versionReachedTarget(client.manifest?.version, targetVersion, previousVersion)
      ) {
        const updatedVersion = c.formatRemotePeerVersion(client.manifest?.version) ?? targetVersion;
        this.setTrackedState(
          peerId,
          entry,
          {
            ...entry.state,
            phase: "succeeded",
            ...(updatedVersion ? { updatedVersion } : {}),
            updatedAt: Math.floor(Date.now() / 1000),
          },
          client.hostId,
        );
        return;
      }

      if (Date.now() >= deadline) {
        this.setTrackedState(
          peerId,
          entry,
          {
            ...entry.state,
            phase: "failed",
            error: "Timed out waiting for remote peer to finish updating",
            updatedAt: Math.floor(Date.now() / 1000),
          },
          client.hostId,
        );
        return;
      }

      if (client.isHttpReady) {
        try {
          const reply = await client.readSelfUpdateStatus(signal);
          if (signal.aborted || this.tracked.get(peerId) !== entry) return;
          const status = reply?.status;
          if (status) {
            targetVersion ??= status.version;
            if (status.phase === "failed") {
              this.setTrackedState(
                peerId,
                entry,
                {
                  ...entry.state,
                  phase: "failed",
                  targetVersion: status.version,
                  installation: status.installation,
                  error: this.sanitizeError(status.error ?? "Remote update failed", client),
                  updatedAt: Math.floor(Date.now() / 1000),
                },
                client.hostId,
              );
              return;
            }
            if (status.phase === "succeeded") {
              await client.probe(signal).catch(() => undefined);
              if (signal.aborted || this.tracked.get(peerId) !== entry) return;
              const refreshedVersion = c.formatRemotePeerVersion(client.manifest?.version);
              if (versionReachedTarget(refreshedVersion, targetVersion, previousVersion)) {
                this.setTrackedState(
                  peerId,
                  entry,
                  {
                    ...entry.state,
                    phase: "succeeded",
                    targetVersion: status.version,
                    installation: status.installation,
                    ...(refreshedVersion ? { updatedVersion: refreshedVersion } : {}),
                    updatedAt: Math.floor(Date.now() / 1000),
                  },
                  client.hostId,
                );
                return;
              }
              this.setTrackedState(
                peerId,
                entry,
                {
                  ...entry.state,
                  phase: "reconnecting",
                  targetVersion: status.version,
                  installation: status.installation,
                  updatedAt: Math.floor(Date.now() / 1000),
                },
                client.hostId,
              );
            } else {
              const nextState: c.RemotePeerUpgradeState = {
                phase: status.phase,
                path: "peer-api",
                targetVersion: status.version,
                ...(previousVersion ? { previousVersion } : {}),
                installation: status.installation,
                ...(status.downloadedBytes !== undefined
                  ? { downloadedBytes: status.downloadedBytes }
                  : {}),
                ...(status.totalBytes !== undefined ? { totalBytes: status.totalBytes } : {}),
                ...(status.npmDownload !== undefined ? { npmDownload: status.npmDownload } : {}),
                updatedAt: Math.floor(Date.now() / 1000),
              };
              this.setTrackedState(peerId, entry, nextState, client.hostId);
            }
          } else if (sawDisconnect) {
            // Peer came back after restart without status file; force a manifest probe to pick up the new version.
            await client.probe(signal).catch(() => undefined);
          }
        } catch {
          if (signal.aborted || this.tracked.get(peerId) !== entry) return;
          sawDisconnect = true;
          this.setTrackedState(
            peerId,
            entry,
            {
              ...entry.state,
              phase:
                entry.state.phase === "restarting" || entry.state.phase === "reconnecting"
                  ? "reconnecting"
                  : "restarting",
              updatedAt: Math.floor(Date.now() / 1000),
            },
            client.hostId,
          );
        }
      } else {
        sawDisconnect = true;
        this.setTrackedState(
          peerId,
          entry,
          {
            ...entry.state,
            phase: client.state === "connecting" ? "reconnecting" : "restarting",
            updatedAt: Math.floor(Date.now() / 1000),
          },
          client.hostId,
        );
      }

      try {
        await delay(this.pollIntervalMs, undefined, { signal });
      } catch {
        return;
      }
    }
  }

  private async runSshLegacyUpgrade(
    peerId: string,
    initialClient: PeerHostClient,
    entry: TrackedUpgrade,
    knownLatest: string | undefined,
    previousVersion: string | undefined,
    sessionId: string | undefined,
  ): Promise<void> {
    const signal = entry.abort.signal;
    try {
      // Always install `@codexhost/cli@latest` on the SSH fallback path rather than pinning a
      // potentially stale or offline-fallback cached version.
      const outcome = await this.deps.upgradeSshRemote(initialClient, {
        ...(sessionId ? { sessionId } : {}),
        signal,
      });
      if (signal.aborted || this.closed || this.tracked.get(peerId) !== entry) return;

      if (!outcome.ok) {
        this.setTrackedState(
          peerId,
          entry,
          {
            ...entry.state,
            phase: "failed",
            error: this.sanitizeError(outcome.message, initialClient),
            updatedAt: Math.floor(Date.now() / 1000),
          },
          initialClient.hostId,
        );
        return;
      }

      const upgradedTarget = c.formatRemotePeerVersion(outcome.version) ?? knownLatest;
      this.setTrackedState(
        peerId,
        entry,
        {
          ...entry.state,
          phase: "reconnecting",
          ...(upgradedTarget ? { targetVersion: upgradedTarget } : {}),
          updatedAt: Math.floor(Date.now() / 1000),
        },
        initialClient.hostId,
      );

      const reconnected = await this.deps.reconnectSshPeer(peerId, initialClient, {
        ...(sessionId ? { sessionId } : {}),
        signal,
      });
      if (signal.aborted || this.closed || this.tracked.get(peerId) !== entry) return;

      let liveVersion = c.formatRemotePeerVersion(reconnected.manifest?.version);
      const verifyDeadline =
        Date.now() + Math.min(SSH_VERSION_VERIFY_TIMEOUT_MS, this.pollTimeoutMs);
      while (
        !versionReachedTarget(liveVersion, upgradedTarget, previousVersion) &&
        Date.now() < verifyDeadline &&
        !signal.aborted &&
        !this.closed &&
        this.tracked.get(peerId) === entry &&
        this.deps.getClient(peerId) === reconnected
      ) {
        try {
          await delay(this.pollIntervalMs, undefined, { signal });
        } catch {
          return;
        }
        if (signal.aborted || this.closed || this.tracked.get(peerId) !== entry) return;
        await reconnected.probe(signal).catch(() => undefined);
        liveVersion = c.formatRemotePeerVersion(reconnected.manifest?.version);
      }
      if (signal.aborted || this.closed || this.tracked.get(peerId) !== entry) return;

      if (!versionReachedTarget(liveVersion, upgradedTarget, previousVersion)) {
        const expectedLabel = upgradedTarget ? `v${upgradedTarget}` : "the new version";
        const detail = liveVersion
          ? `Remote peer reconnected on v${liveVersion} instead of ${expectedLabel}; restart codexhost on that host to finish upgrading`
          : `Could not verify the upgraded version (${expectedLabel}) after reconnecting`;
        this.setTrackedState(
          peerId,
          entry,
          {
            ...entry.state,
            phase: "failed",
            ...(upgradedTarget ? { targetVersion: upgradedTarget } : {}),
            ...(previousVersion ? { previousVersion } : {}),
            error: detail,
            updatedAt: Math.floor(Date.now() / 1000),
          },
          reconnected.hostId,
        );
        return;
      }

      this.setTrackedState(
        peerId,
        entry,
        {
          ...entry.state,
          phase: "succeeded",
          ...(upgradedTarget ? { targetVersion: upgradedTarget } : {}),
          ...(liveVersion ? { updatedVersion: liveVersion } : {}),
          ...(previousVersion ? { previousVersion } : {}),
          updatedAt: Math.floor(Date.now() / 1000),
        },
        reconnected.hostId,
      );
    } catch (error) {
      if (signal.aborted || this.closed || this.tracked.get(peerId) !== entry) return;
      const message =
        error instanceof Error && error.message ? error.message : "SSH remote upgrade failed";
      this.setTrackedState(
        peerId,
        entry,
        {
          ...entry.state,
          phase: "failed",
          error: this.sanitizeError(message, initialClient),
          updatedAt: Math.floor(Date.now() / 1000),
        },
        initialClient.hostId,
      );
    }
  }
}
