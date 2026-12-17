import type { Server } from "node:http";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AccessTokenStore } from "../access-tokens.ts";
import type { RequestTrust } from "../request-trust.ts";
import { RelayTls } from "./tls.ts";
import type {
  WebAccessState,
  WebRelayKind,
  WebRelayProtocol,
  WebRelayState,
  WebRelayV2Node,
} from "@codexhost/shared-contracts";
import { readServiceOptions } from "../background-service.ts";
import type { DataDir } from "../store.ts";
import { relayIdentity } from "./identity.ts";
import { connectRelay } from "./client.ts";
import { Certificates } from "./certificates.ts";
import {
  OFFICIAL_RELAY_HOST,
  OFFICIAL_RELAY_V2_URL,
  relayHost,
  relayKind,
  relayProtocol,
  relayV2Url,
  relayV2WebEntryUrl,
} from "./settings.ts";
import { connectRelayV2, type RelayV2ClientHandle } from "../remote-relay-v2/client.ts";
import { formatRelayV2AccessUrl } from "../remote-relay-v2/links.ts";
import {
  DEFAULT_OFFICIAL_NODE,
  fetchRelayV2Nodes,
  filterRelayV2CandidateNodes,
  probeRelayV2Node,
  rankRelayV2Nodes,
  toWebRelayV2Nodes,
  type RelayV2DirectoryNode,
  type RelayV2NodeFetcher,
  type RelayV2NodeProber,
} from "../remote-relay-v2/nodes.ts";
import { RpcError } from "../transport.ts";

export interface RemoteRelayV2Options {
  localPort?: (() => number | undefined) | undefined;
  appVersion?: string | undefined;
  peerId?: string | undefined;
  accessTokens?: AccessTokenStore | undefined;
  getPskCandidates?: (() => readonly string[]) | undefined;
  connectV2?: typeof connectRelayV2 | undefined;
  fetchNodes?: RelayV2NodeFetcher | undefined;
  probeNode?: RelayV2NodeProber | undefined;
  failoverCooldownMs?: number | undefined;
  failoverFailureThreshold?: number | undefined;
}

export interface RelaySetConfiguration {
  kind?: WebRelayKind | undefined;
  host?: string | undefined;
  protocol?: WebRelayProtocol | undefined;
  relayUrl?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  webEntryUrl?: string | undefined;
  nodeId?: string | undefined;
  allowCommunity?: boolean | undefined;
}

export interface RelayV2MigrationTarget {
  kind?: WebRelayKind | undefined;
  relayUrl?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  webEntryUrl?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface RelayV2MigrationReady {
  alreadyV2: boolean;
  kind: WebRelayKind;
  relayUrl: string;
  webEntryUrl: string;
  hostId: string;
  /** Keyless Relay v2 entry link (`#v=2&relay=...&host=...[&pin=...]`). */
  url: string;
  pin?: string | undefined;
}

interface PendingRelayV2Migration {
  alreadyV2: boolean;
  kind: WebRelayKind;
  relayUrl: string;
  webEntryUrl: string;
  hostId?: string | undefined;
  url?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  accessKeyProvided: boolean;
  pinProvided: boolean;
  webEntryUrlProvided: boolean;
  handle?: RelayV2ClientHandle | undefined;
  supportsCompactLink?: boolean | undefined;
  state: WebRelayState;
}

const DEFAULT_V2_MIGRATION_TIMEOUT_MS = 20_000;
const V2_REVOCATION_DRAIN_MS = 250;
const V2_REVOCATION_FALLBACK_MS = 5_000;
const DEFAULT_V2_FAILOVER_COOLDOWN_MS = 15_000;
const DEFAULT_V2_FAILOVER_FAILURE_THRESHOLD = 2;
const V2_CATALOG_TTL_MS = 60_000;

/** Owns the saved switch and the lifetime of this Web process's relay connection. */
export class RemoteRelay {
  state: WebRelayState = { status: "off" };
  private disconnect: (() => void) | undefined;
  private v2Handle: RelayV2ClientHandle | undefined;
  private v2SupportsCompactLink = false;
  private v2Session = 0;
  private v2Catalog: readonly RelayV2DirectoryNode[] = [];
  private v2CatalogFetchedAt = 0;
  private v2CatalogInFlight: Promise<readonly RelayV2DirectoryNode[]> | undefined;
  private readonly v2NodeRttMs = new Map<string, number>();
  private v2StickyRelayUrl: string | undefined;
  private pendingV2Migration: PendingRelayV2Migration | undefined;
  private drainingV1: { disconnect: () => void; timer: NodeJS.Timeout } | undefined;
  private readonly v2RevocationTimers = new Set<NodeJS.Timeout>();
  private v1Session = 0;
  private readonly server: Server;
  private readonly tls: RelayTls;
  private readonly certificates: Certificates;
  private hostname: string | undefined;
  private quotaUntil: string | undefined;
  private quotaTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly data: DataDir,
    private readonly authenticated: boolean,
    server: Server,
    trust: RequestTrust,
    private readonly connect = connectRelay,
    private readonly v2Options?: RemoteRelayV2Options,
  ) {
    this.server = server;
    // Legacy files belong to the legacy assignment, which migrated to its own endpoint; after
    // a control address change they have no owner and must not reach another endpoint.
    const saved = readServiceOptions(data);
    const host = relayHost(saved);
    const owner = host && saved.relayRegistrations[host]?.hostname ? host : undefined;
    const directory = owner && data.path("remote-relay", "endpoints", encodeURIComponent(owner));
    for (const file of ["certificate.pem", "certificate-state.json"]) {
      const legacy = data.path("remote-relay", file);
      if (!existsSync(legacy)) continue;
      if (directory) {
        mkdirSync(directory, { recursive: true });
        renameSync(legacy, join(directory, file));
      } else rmSync(legacy, { force: true });
    }
    this.tls = new RelayTls(server, trust);
    this.certificates = new Certificates(data, this.tls, () => this.updateCertificateState());
    this.v2Options?.accessTokens?.onRevoked((_id, context) => {
      const revoke = (): void => {
        this.v2Handle?.revokeInvalidSessions();
        this.pendingV2Migration?.handle?.revokeInvalidSessions();
      };
      if (!context?.afterResponse) {
        revoke();
        return;
      }
      let revoked = false;
      let drainTimer: NodeJS.Timeout | undefined;
      let fallbackTimer: NodeJS.Timeout | undefined;
      const runOnce = (): void => {
        if (revoked) return;
        revoked = true;
        if (drainTimer !== undefined) {
          clearTimeout(drainTimer);
          this.v2RevocationTimers.delete(drainTimer);
          drainTimer = undefined;
        }
        if (fallbackTimer !== undefined) {
          clearTimeout(fallbackTimer);
          this.v2RevocationTimers.delete(fallbackTimer);
          fallbackTimer = undefined;
        }
        revoke();
      };
      fallbackTimer = setTimeout(runOnce, V2_REVOCATION_FALLBACK_MS);
      fallbackTimer.unref();
      this.v2RevocationTimers.add(fallbackTimer);
      context.afterResponse(() => {
        if (revoked || drainTimer !== undefined) return;
        drainTimer = setTimeout(runOnce, V2_REVOCATION_DRAIN_MS);
        drainTimer.unref();
        this.v2RevocationTimers.add(drainTimer);
      });
    });
  }

  /** True while a v1 connection remains active alongside a staged Relay v2 bridge. */
  get dualActive(): boolean {
    return this.pendingV2Migration !== undefined && !this.pendingV2Migration.alreadyV2;
  }

  /** Live state of the staged Relay v2 bridge during migration, if any. */
  get pendingV2State(): WebRelayState | undefined {
    return this.pendingV2Migration?.state;
  }

  get access(): NonNullable<WebAccessState["relay"]> {
    const saved = readServiceOptions(this.data);
    const officialHostname = saved.relayRegistrations[OFFICIAL_RELAY_HOST]?.hostname;
    const customHostname = saved.relayHost
      ? saved.relayRegistrations[saved.relayHost]?.hostname
      : undefined;
    const hasV2 =
      saved.relayProtocol !== undefined ||
      saved.relayV2Url !== undefined ||
      saved.relayV2Pin !== undefined ||
      saved.relayV2AccessKey !== undefined ||
      saved.relayV2WebEntryUrl !== undefined ||
      saved.relayV2NodeId !== undefined ||
      saved.relayV2AllowCommunity !== undefined;
    const v2Nodes: WebRelayV2Node[] | undefined =
      this.v2Catalog.length > 0 ? toWebRelayV2Nodes(this.v2Catalog, this.v2NodeRttMs) : undefined;
    return {
      state: this.state,
      enabled: saved.relayEnabled && this.authenticated,
      kind: relayKind(saved),
      ...(hasV2 ? { protocol: relayProtocol(saved) } : {}),
      officialHost: OFFICIAL_RELAY_HOST,
      ...(saved.relayHost ? { customHost: saved.relayHost } : {}),
      ...(officialHostname ? { officialHostname } : {}),
      ...(customHostname ? { customHostname } : {}),
      ...(hasV2
        ? {
            v2OfficialUrl: OFFICIAL_RELAY_V2_URL,
            v2OfficialWebEntryUrl: relayV2WebEntryUrl(saved),
            ...(saved.relayV2Url ? { v2CustomUrl: saved.relayV2Url } : {}),
            ...(saved.relayV2Pin ? { v2CustomPin: saved.relayV2Pin } : {}),
            ...(saved.relayV2AccessKey ? { v2AccessKeyConfigured: true } : {}),
            ...(saved.relayV2NodeId ? { v2NodeId: saved.relayV2NodeId } : {}),
            ...(saved.relayV2AllowCommunity ? { v2AllowCommunity: true } : {}),
            ...(v2Nodes ? { v2Nodes } : {}),
          }
        : {}),
      ...(this.quotaUntil ? { quotaUntil: this.quotaUntil } : {}),
    };
  }

  private resolveLocalPort = (): number | undefined => {
    const explicit = this.v2Options?.localPort?.();
    if (explicit !== undefined && explicit > 0) return explicit;
    const address = this.server.address();
    return typeof address === "object" && address !== null ? address.port : undefined;
  };

  private resolvePskCandidates = (): readonly string[] => {
    if (this.v2Options?.getPskCandidates) return this.v2Options.getPskCandidates();
    const secret = this.v2Options?.accessTokens?.current().secret;
    return secret ? [secret] : [];
  };

  start(): void {
    if (!this.authenticated) return;
    const saved = readServiceOptions(this.data);
    if (relayProtocol(saved) === "v2") {
      this.startV2(saved);
      return;
    }
    const host = relayHost(saved);
    if (!host) return;
    const official = relayKind(saved) === "official";
    const registration = saved.relayRegistrations[host];
    const session = ++this.v1Session;
    this.disconnect = this.connect({
      host,
      identity: relayIdentity(this.data),
      name: registration?.name ?? "",
      invite: official ? (registration?.invite ?? "") : "",
      connecting: (reason) => {
        if (session !== this.v1Session) return;
        this.certificates.stop();
        this.hostname = undefined;
        this.state = { status: "connecting", ...(reason ? { reason } : {}) };
      },
      registered: (registration) => {
        if (session !== this.v1Session) return;
        const { hostname } = registration;
        this.hostname = hostname;
        const saved = readServiceOptions(this.data);
        if (saved.relayRegistrations[host]?.hostname !== hostname) {
          saved.relayRegistrations[host] = { ...saved.relayRegistrations[host], hostname };
          this.data.writeJson("service.json", saved, { mode: 0o600 });
        }
        this.certificates.start(hostname, host, registration);
      },
      certificateAuthority: (authority) => {
        if (session !== this.v1Session) return;
        this.certificates.certificateAuthority(authority);
      },
      stopped: (reason) => {
        if (session !== this.v1Session) return;
        this.certificates.stop();
        this.hostname = undefined;
        if (
          reason === "invite" ||
          reason === "name-taken" ||
          reason === "banned" ||
          reason === "unauthorized"
        ) {
          this.setEnabled(false);
          if (reason === "invite" || reason === "name-taken") {
            const saved = readServiceOptions(this.data);
            const registration = saved.relayRegistrations[host];
            if (registration) delete registration.hostname;
            this.data.writeJson("service.json", saved, { mode: 0o600 });
          }
          this.state = { status: "off", reason };
        } else {
          this.state = { status: "stopped", reason };
        }
      },
      notice: (until) => {
        if (session !== this.v1Session) return;
        clearTimeout(this.quotaTimer);
        this.quotaUntil = until;
        this.quotaTimer = setTimeout(
          () => {
            this.quotaUntil = undefined;
          },
          Date.parse(until) - Date.now(),
        );
        this.quotaTimer.unref();
      },
      tcp: (stream, request) => {
        if (this.hostname === undefined) return;
        this.tls.accept(stream, request, this.hostname);
      },
    });
  }

  /** Best-effort refresh of the official Relay v2 node directory (`/v2/nodes.json`). */
  async refreshV2Nodes(force = false): Promise<readonly RelayV2DirectoryNode[]> {
    const saved = readServiceOptions(this.data);
    const webEntryUrl = relayV2WebEntryUrl({ ...saved, relayKind: "official" });
    const now = Date.now();
    if (!force && this.v2Catalog.length > 0 && now - this.v2CatalogFetchedAt < V2_CATALOG_TTL_MS) {
      return this.v2Catalog;
    }
    if (this.v2CatalogInFlight) return this.v2CatalogInFlight;
    const fetcher =
      this.v2Options?.fetchNodes ??
      (this.v2Options?.connectV2 !== undefined ? undefined : fetchRelayV2Nodes);
    if (!fetcher) return this.v2Catalog;
    const req = fetcher(webEntryUrl)
      .then((nodes) => {
        if (nodes.length > 0) {
          this.v2Catalog = nodes;
          this.v2CatalogFetchedAt = Date.now();
        }
        return this.v2Catalog;
      })
      .catch(() => this.v2Catalog)
      .finally(() => {
        if (this.v2CatalogInFlight === req) {
          this.v2CatalogInFlight = undefined;
        }
      });
    this.v2CatalogInFlight = req;
    return req;
  }

  private startV2(saved: ReturnType<typeof readServiceOptions>): void {
    const selfHosted = relayKind(saved) === "self-hosted";
    const webEntryUrl = relayV2WebEntryUrl(saved);
    const session = ++this.v2Session;

    if (selfHosted) {
      const url = relayV2Url(saved);
      if (!url) return;
      this.attachV2NodeConnection({
        session,
        relayUrl: url,
        webEntryUrl,
        accessKey: saved.relayV2AccessKey,
        pin: saved.relayV2Pin,
      });
      return;
    }

    // Official Relay v2: when a test mocks connectV2 without supplying fetchNodes, connect
    // synchronously to the built-in official endpoint to keep deterministic unit tests offline.
    if (this.v2Options?.connectV2 !== undefined && this.v2Options.fetchNodes === undefined) {
      this.attachV2NodeConnection({
        session,
        relayUrl: OFFICIAL_RELAY_V2_URL,
        webEntryUrl,
        node: DEFAULT_OFFICIAL_NODE,
      });
      return;
    }

    this.state = { status: "connecting", protocol: "v2" };
    void this.startOfficialV2(saved, webEntryUrl, session);
  }

  private async startOfficialV2(
    saved: ReturnType<typeof readServiceOptions>,
    webEntryUrl: string,
    session: number,
  ): Promise<void> {
    const catalog = await this.refreshV2Nodes(false);
    if (session !== this.v2Session) return;

    const candidates = filterRelayV2CandidateNodes(catalog, {
      allowCommunity: saved.relayV2AllowCommunity === true,
    });
    const pinnedId =
      saved.relayV2NodeId && saved.relayV2NodeId !== "auto" ? saved.relayV2NodeId : undefined;
    const pinnedNode = pinnedId ? candidates.find((node) => node.id === pinnedId) : undefined;

    if (pinnedNode) {
      this.attachV2NodeConnection({
        session,
        relayUrl: pinnedNode.url,
        webEntryUrl,
        node: pinnedNode,
      });
      return;
    }

    if (candidates.length <= 1) {
      const only = candidates[0] ?? DEFAULT_OFFICIAL_NODE;
      this.attachV2NodeConnection({
        session,
        relayUrl: only.url,
        webEntryUrl,
        node: only,
      });
      return;
    }

    const probeFn = this.v2Options?.probeNode ?? probeRelayV2Node;
    const ranked = await rankRelayV2Nodes(candidates, probeFn, {
      currentNodeUrl: this.v2StickyRelayUrl,
    });
    if (session !== this.v2Session) return;

    for (const item of ranked) {
      if (item.probe?.rttMs !== undefined) {
        this.v2NodeRttMs.set(item.url, item.probe.rttMs);
      }
    }

    let currentIndex = 0;
    let lastFailoverAt = 0;
    const cooldownMs = this.v2Options?.failoverCooldownMs ?? DEFAULT_V2_FAILOVER_COOLDOWN_MS;
    const failureThreshold =
      this.v2Options?.failoverFailureThreshold ?? DEFAULT_V2_FAILOVER_FAILURE_THRESHOLD;

    const connectRankedIndex = (index: number): void => {
      if (session !== this.v2Session) return;
      const target = ranked[index] ?? DEFAULT_OFFICIAL_NODE;
      const rotateToNext = (): void => {
        if (session !== this.v2Session || ranked.length <= 1) return;
        const now = Date.now();
        if (lastFailoverAt > 0 && now - lastFailoverAt < cooldownMs) return;
        lastFailoverAt = now;
        currentIndex = (currentIndex + 1) % ranked.length;
        this.disconnect?.();
        this.disconnect = undefined;
        connectRankedIndex(currentIndex);
      };

      this.attachV2NodeConnection({
        session,
        relayUrl: target.url,
        webEntryUrl,
        node: target,
        onQuotaWarning: () => {
          rotateToNext();
        },
        onAttemptFailed: ({ consecutiveFailures, reason }) => {
          if (reason === "draining" || consecutiveFailures >= failureThreshold) {
            rotateToNext();
          }
        },
      });
    };

    connectRankedIndex(currentIndex);
  }

  private attachV2NodeConnection(params: {
    session: number;
    relayUrl: string;
    webEntryUrl: string;
    node?: RelayV2DirectoryNode | undefined;
    accessKey?: string | undefined;
    pin?: string | undefined;
    onQuotaWarning?: (() => void) | undefined;
    onAttemptFailed?:
      | ((info: { consecutiveFailures: number; reason: "draining" | "unreachable" }) => void)
      | undefined;
  }): void {
    const {
      session,
      relayUrl,
      webEntryUrl,
      node,
      accessKey,
      pin,
      onQuotaWarning,
      onAttemptFailed,
    } = params;
    const connectV2 = this.v2Options?.connectV2 ?? connectRelayV2;
    this.v2SupportsCompactLink = false;
    let detached = false;
    const isCurrent = (): boolean => !detached && session === this.v2Session;
    const handle = connectV2({
      relayUrl,
      identity: relayIdentity(this.data),
      accessKey,
      pin,
      appVersion: this.v2Options?.appVersion ?? "0.0.0",
      region: node?.region,
      peerId: this.v2Options?.peerId,
      localPort: this.resolveLocalPort,
      getPskCandidates: this.resolvePskCandidates,
      featuresUpdated: (features) => {
        if (isCurrent()) {
          this.v2SupportsCompactLink = features.includes("compact-link");
        }
      },
      quotaWarning: () => {
        if (isCurrent()) {
          onQuotaWarning?.();
        }
      },
      attemptFailed: (info) => {
        if (isCurrent()) {
          onAttemptFailed?.(info);
        }
      },
      connecting: (reason) => {
        if (!isCurrent()) return;
        this.state = { status: "connecting", protocol: "v2", ...(reason ? { reason } : {}) };
      },
      registered: ({ hostId }) => {
        if (!isCurrent()) return;
        this.v2StickyRelayUrl = relayUrl;
        this.state = {
          status: "connected",
          protocol: "v2",
          url: formatRelayV2AccessUrl({ webEntryUrl, relayUrl, hostId, pin }),
          hostId,
          relayUrl,
          ...(node && node.id !== "default" ? { nodeId: node.id } : {}),
          ...(node?.label ? { nodeLabel: node.label } : {}),
        };
      },
      stopped: (reason) => {
        if (!isCurrent()) return;
        if (reason === "unauthorized") {
          this.setEnabled(false);
          this.state = { status: "off", protocol: "v2", reason: "unauthorized" };
        } else {
          this.state = { status: "stopped", protocol: "v2", reason };
        }
      },
    });
    this.v2Handle = handle;
    this.disconnect = () => {
      detached = true;
      handle.close();
      if (this.v2Handle === handle) this.v2Handle = undefined;
    };
  }

  private clearDrainingV1(): void {
    if (!this.drainingV1) return;
    const draining = this.drainingV1;
    this.drainingV1 = undefined;
    clearTimeout(draining.timer);
    draining.disconnect();
  }

  /**
   * Start a Relay v2 bridge in parallel while keeping any active Relay v1 connection uninterrupted.
   * Resolves only once the v2 bridge reaches `connected` and produces its `#v=2&...` access link.
   * Automatically rolls back (closes v2, keeps v1 live) on connection failure, stop, timeout, or abort.
   */
  async beginV2Migration(options: RelayV2MigrationTarget = {}): Promise<RelayV2MigrationReady> {
    if (!this.authenticated) {
      throw new RpcError("auth/disabled", "Remote access tokens are disabled", {});
    }
    if (this.pendingV2Migration !== undefined) {
      throw new RpcError(
        "relay/migration-in-progress",
        "A Relay v2 migration is already in progress",
        {},
      );
    }

    const saved = readServiceOptions(this.data);
    const kind: WebRelayKind =
      options.kind ?? (options.relayUrl !== undefined ? "self-hosted" : "official");
    const targetRelayUrl =
      kind === "official" ? OFFICIAL_RELAY_V2_URL : (options.relayUrl ?? saved.relayV2Url);
    if (!targetRelayUrl) {
      throw new RpcError("relay/not-configured", "Enter a self-hosted Relay v2 URL first", {});
    }
    const targetPin =
      kind === "self-hosted"
        ? options.pin !== undefined
          ? options.pin === ""
            ? undefined
            : options.pin
          : saved.relayV2Pin
        : undefined;
    const targetAccessKey =
      kind === "self-hosted"
        ? options.accessKey !== undefined
          ? options.accessKey === ""
            ? undefined
            : options.accessKey
          : saved.relayV2AccessKey
        : undefined;
    const targetWebEntryUrl =
      options.webEntryUrl ??
      relayV2WebEntryUrl({
        ...saved,
        relayKind: kind,
        ...(kind === "self-hosted" ? { relayV2Url: targetRelayUrl } : {}),
      });

    // Idempotent path when already connected on the exact target Relay v2 endpoint.
    if (
      this.state.status === "connected" &&
      this.state.protocol === "v2" &&
      relayKind(saved) === kind &&
      (this.state.relayUrl ?? relayV2Url(saved)) === targetRelayUrl &&
      (kind === "official" ||
        (saved.relayV2Pin === targetPin &&
          (options.accessKey === undefined || saved.relayV2AccessKey === targetAccessKey)))
    ) {
      const hostId = this.state.hostId ?? relayIdentity(this.data).id;
      const url = this.state.url;
      this.pendingV2Migration = {
        alreadyV2: true,
        kind,
        relayUrl: targetRelayUrl,
        webEntryUrl: targetWebEntryUrl,
        hostId,
        url,
        accessKey: targetAccessKey,
        pin: targetPin,
        accessKeyProvided: options.accessKey !== undefined,
        pinProvided: options.pin !== undefined,
        webEntryUrlProvided: options.webEntryUrl !== undefined,
        handle: this.v2Handle,
        state: this.state,
      };
      return {
        alreadyV2: true,
        kind,
        relayUrl: targetRelayUrl,
        webEntryUrl: targetWebEntryUrl,
        hostId,
        url,
        ...(targetPin !== undefined ? { pin: targetPin } : {}),
      };
    }

    const pending: PendingRelayV2Migration = {
      alreadyV2: false,
      kind,
      relayUrl: targetRelayUrl,
      webEntryUrl: targetWebEntryUrl,
      accessKey: targetAccessKey,
      pin: targetPin,
      accessKeyProvided: options.accessKey !== undefined,
      pinProvided: options.pin !== undefined,
      webEntryUrlProvided: options.webEntryUrl !== undefined,
      state: { status: "connecting", protocol: "v2" },
    };
    this.pendingV2Migration = pending;

    const connectV2 = this.v2Options?.connectV2 ?? connectRelayV2;
    const timeoutMs = options.timeoutMs ?? DEFAULT_V2_MIGRATION_TIMEOUT_MS;
    const ready = Promise.withResolvers<RelayV2MigrationReady>();
    let settled = false;
    const settleResolve = (value: RelayV2MigrationReady): void => {
      if (settled) return;
      settled = true;
      ready.resolve(value);
    };
    const settleReject = (error: unknown): void => {
      if (settled) return;
      settled = true;
      ready.reject(error);
    };

    const handle = connectV2({
      relayUrl: targetRelayUrl,
      identity: relayIdentity(this.data),
      accessKey: targetAccessKey,
      pin: targetPin,
      appVersion: this.v2Options?.appVersion ?? "0.0.0",
      peerId: this.v2Options?.peerId,
      localPort: this.resolveLocalPort,
      getPskCandidates: this.resolvePskCandidates,
      featuresUpdated: (features) => {
        const supports = features.includes("compact-link");
        if (this.pendingV2Migration === pending) {
          pending.supportsCompactLink = supports;
        } else if (this.v2Handle === handle) {
          this.v2SupportsCompactLink = supports;
        }
      },
      connecting: (reason) => {
        const nextState: WebRelayState = {
          status: "connecting",
          protocol: "v2",
          ...(reason ? { reason } : {}),
        };
        if (this.pendingV2Migration === pending) {
          pending.state = nextState;
        } else if (this.v2Handle === handle) {
          this.state = nextState;
        }
      },
      registered: ({ hostId }) => {
        const url = formatRelayV2AccessUrl({
          webEntryUrl: targetWebEntryUrl,
          relayUrl: targetRelayUrl,
          hostId,
          pin: targetPin,
        });
        const nextState: WebRelayState = {
          status: "connected",
          protocol: "v2",
          url,
          hostId,
          relayUrl: targetRelayUrl,
        };
        if (this.pendingV2Migration === pending) {
          pending.hostId = hostId;
          pending.url = url;
          pending.state = nextState;
          settleResolve({
            alreadyV2: false,
            kind,
            relayUrl: targetRelayUrl,
            webEntryUrl: targetWebEntryUrl,
            hostId,
            url,
            ...(targetPin !== undefined ? { pin: targetPin } : {}),
          });
        } else if (this.v2Handle === handle) {
          this.state = nextState;
        }
      },
      stopped: (reason) => {
        if (this.pendingV2Migration === pending) {
          pending.state =
            reason === "unauthorized"
              ? { status: "off", protocol: "v2", reason: "unauthorized" }
              : { status: "stopped", protocol: "v2", reason };
          settleReject(
            new RpcError(
              "relay/v2-connect-failed",
              `Relay v2 stopped before connecting (${reason})`,
              { reason },
            ),
          );
          return;
        }
        if (this.v2Handle === handle) {
          if (reason === "unauthorized") {
            this.setEnabled(false);
            this.state = { status: "off", protocol: "v2", reason: "unauthorized" };
          } else {
            this.state = { status: "stopped", protocol: "v2", reason };
          }
        }
      },
    });
    pending.handle = handle;

    const timer = setTimeout(() => {
      settleReject(
        new RpcError(
          "relay/v2-timeout",
          `Relay v2 did not connect within ${String(Math.round(timeoutMs / 1000))} seconds; kept existing Relay active`,
          {},
        ),
      );
    }, timeoutMs);
    timer.unref();

    const onAbort = (): void => {
      settleReject(new RpcError("relay/v2-aborted", "Relay v2 migration was canceled", {}));
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      return await ready.promise;
    } catch (error) {
      if (this.pendingV2Migration === pending) {
        this.abortV2Migration();
      } else {
        handle.close();
      }
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Promote the healthy staged Relay v2 bridge to primary, persist `service.json`, and tear down
   * Relay v1 (optionally after a brief `graceMs` window so active v1 clients receive the final reply).
   */
  commitV2Migration(options: { graceMs?: number | undefined } = {}): WebRelayState {
    const pending = this.pendingV2Migration;
    if (!pending) {
      throw new RpcError("relay/migration-not-active", "No Relay v2 migration is in progress", {});
    }
    if (pending.state.status !== "connected") {
      throw new RpcError(
        "relay/migration-not-ready",
        "Relay v2 bridge is not connected; aborting commit to preserve Relay v1",
        { status: pending.state.status },
      );
    }
    this.pendingV2Migration = undefined;
    if (pending.alreadyV2) {
      return this.state;
    }

    const handle = pending.handle;
    if (!handle) {
      throw new RpcError("relay/migration-not-ready", "Relay v2 handle is missing", {});
    }

    const saved = readServiceOptions(this.data);
    const next: ReturnType<typeof readServiceOptions> = {
      ...saved,
      relayEnabled: true,
      relayKind: pending.kind,
      relayProtocol: "v2",
      ...(pending.kind === "self-hosted" ? { relayV2Url: pending.relayUrl } : {}),
      ...(pending.webEntryUrlProvided ? { relayV2WebEntryUrl: pending.webEntryUrl } : {}),
    };
    if (pending.kind === "self-hosted") {
      if (pending.accessKeyProvided) {
        if (pending.accessKey === undefined) delete next.relayV2AccessKey;
        else next.relayV2AccessKey = pending.accessKey;
      }
      if (pending.pinProvided) {
        if (pending.pin === undefined) delete next.relayV2Pin;
        else next.relayV2Pin = pending.pin;
      }
    }
    this.data.writeJson("service.json", next, { mode: 0o600 });

    // Detach v1 callbacks immediately so late v1 teardown events can never overwrite v2 state.
    this.v1Session += 1;
    clearTimeout(this.quotaTimer);
    this.quotaUntil = undefined;
    const previousDisconnect = this.disconnect;
    const previousV2Handle = this.v2Handle;
    const graceMs = Math.max(0, options.graceMs ?? 0);

    // Promote the already-connected v2 handle immediately.
    this.v2Handle = handle;
    this.v2SupportsCompactLink = Boolean(pending.supportsCompactLink);
    this.disconnect = () => {
      handle.close();
      if (this.v2Handle === handle) {
        this.v2Handle = undefined;
        this.v2SupportsCompactLink = false;
      }
    };
    this.state = pending.state;

    if (previousV2Handle && previousV2Handle !== handle) {
      previousV2Handle.close();
    }

    if (previousDisconnect) {
      this.clearDrainingV1();
      if (graceMs > 0) {
        const teardownV1 = (): void => {
          this.certificates.stop();
          this.hostname = undefined;
          previousDisconnect();
        };
        const timer = setTimeout(() => {
          if (this.drainingV1?.timer === timer) {
            this.drainingV1 = undefined;
          }
          teardownV1();
        }, graceMs);
        timer.unref();
        this.drainingV1 = { disconnect: teardownV1, timer };
      } else {
        this.certificates.stop();
        this.hostname = undefined;
        previousDisconnect();
      }
    } else {
      this.certificates.stop();
      this.hostname = undefined;
    }

    return this.state;
  }

  /** Roll back a staged Relay v2 migration by stopping v2 while leaving v1 completely uninterrupted. */
  abortV2Migration(): void {
    const pending = this.pendingV2Migration;
    if (!pending) return;
    this.pendingV2Migration = undefined;
    if (!pending.alreadyV2) {
      pending.handle?.close();
    }
  }

  /** Authenticated Relay v2 pairing URL for either the staged migration bridge or active v2 relay. */
  migrationPairingUrl(secret: string): string | undefined {
    const pending = this.pendingV2Migration;
    if (pending && pending.state.status === "connected" && pending.hostId) {
      return formatRelayV2AccessUrl({
        webEntryUrl: pending.webEntryUrl,
        relayUrl: pending.relayUrl,
        hostId: pending.hostId,
        key: secret,
        pin: pending.pin,
        ...(pending.supportsCompactLink ? { compact: true } : {}),
      });
    }
    if (this.state.status === "connected" && this.state.protocol === "v2") {
      return this.pairingUrl(secret);
    }
    return undefined;
  }

  close(): void {
    this.v1Session += 1;
    this.v2Session += 1;
    clearTimeout(this.quotaTimer);
    this.quotaUntil = undefined;
    for (const timer of this.v2RevocationTimers) clearTimeout(timer);
    this.v2RevocationTimers.clear();
    this.clearDrainingV1();
    this.abortV2Migration();
    this.certificates.stop();
    this.disconnect?.();
    this.disconnect = undefined;
    this.v2Handle?.close();
    this.v2Handle = undefined;
    this.hostname = undefined;
    this.state = { status: "off" };
  }

  private updateCertificateState(): void {
    if (this.hostname === undefined || this.v2Handle !== undefined) return;
    this.state = {
      status: this.tls.available ? "connected" : "missing-certificate",
      url: `https://${this.hostname}/`,
      certificate: this.certificates.state,
    };
  }

  /** Pairing can fill an unset control address and can reuse any existing selection. */
  ensureForPairing(controlHost: string | undefined): string {
    const saved = readServiceOptions(this.data);
    const current = relayHost(saved);
    if (controlHost !== undefined && controlHost !== current?.toLowerCase()) {
      if (
        saved.relayEnabled ||
        saved.relayHost ||
        saved.relayKind === "official" ||
        (current !== undefined && saved.relayRegistrations[current] !== undefined)
      )
        throw new RpcError(
          "relay/configured",
          "A different relay is configured. Omit --relay to use it, or change it in Connect Devices.",
          {},
        );
      this.setEnabled(true, undefined, { kind: "self-hosted", host: controlHost, protocol: "v1" });
      return controlHost;
    }
    if (current === undefined)
      throw new RpcError(
        "relay/not-configured",
        "Provide a self-hosted relay hostname with --relay.",
        {},
      );
    if (!saved.relayEnabled || this.state.status === "stopped") this.setEnabled(true);
    return current;
  }

  /** Pairing helper for Relay v2: reuses active v2 or enables a newly supplied v2 relay target. */
  ensureForPairingV2(options: {
    relayUrl?: string | undefined;
    accessKey?: string | undefined;
    pin?: string | undefined;
  }): string {
    const saved = readServiceOptions(this.data);
    const currentProtocol = relayProtocol(saved);
    const currentUrl = relayV2Url(saved);
    if (options.relayUrl !== undefined) {
      if (
        saved.relayEnabled &&
        (currentProtocol !== "v2" ||
          relayKind(saved) !== "self-hosted" ||
          currentUrl !== options.relayUrl)
      ) {
        throw new RpcError(
          "relay/configured",
          "A different relay is configured. Turn it off before switching Relay v2 address.",
          {},
        );
      }
      if (!saved.relayEnabled || this.state.status === "stopped") {
        this.setEnabled(true, undefined, {
          protocol: "v2",
          kind: "self-hosted",
          relayUrl: options.relayUrl,
          ...(options.accessKey !== undefined ? { accessKey: options.accessKey } : {}),
          ...(options.pin !== undefined ? { pin: options.pin } : {}),
        });
      }
      return options.relayUrl;
    }
    if (currentProtocol !== "v2") {
      if (saved.relayEnabled) {
        throw new RpcError(
          "relay/configured",
          "Relay v1 is currently active. Turn it off before switching to Relay v2.",
          {},
        );
      }
      this.setEnabled(true, undefined, { protocol: "v2", kind: "official" });
      return OFFICIAL_RELAY_V2_URL;
    }
    if (currentUrl === undefined) {
      throw new RpcError("relay/not-configured", "Enter a self-hosted Relay v2 URL first.", {});
    }
    if (!saved.relayEnabled || this.state.status === "stopped") {
      this.setEnabled(true);
    }
    return currentUrl;
  }

  pairingUrl(secret: string): string | undefined {
    if (this.state.status !== "connected") return undefined;
    if (this.state.protocol === "v2") {
      const saved = readServiceOptions(this.data);
      const relayUrl = this.state.relayUrl ?? relayV2Url(saved);
      const hostId = this.state.hostId ?? relayIdentity(this.data).id;
      if (!relayUrl) return this.state.url;
      const pin = relayKind(saved) === "self-hosted" ? saved.relayV2Pin : undefined;
      return formatRelayV2AccessUrl({
        webEntryUrl: relayV2WebEntryUrl(saved),
        relayUrl,
        hostId,
        key: secret,
        pin,
        ...(this.v2SupportsCompactLink ? { compact: true } : {}),
      });
    }
    return this.state.url;
  }

  setEnabled(
    enabled: boolean,
    registration?: { name?: string; invite?: string },
    configuration: RelaySetConfiguration = {},
  ): void {
    if (this.pendingV2Migration !== undefined) {
      throw new RpcError(
        "relay/migration-in-progress",
        "A Relay v2 migration is currently in progress",
        {},
      );
    }
    const saved = readServiceOptions(this.data);
    const nextProtocol = configuration.protocol ?? relayProtocol(saved);
    const nextKind = configuration.kind ?? relayKind(saved);
    const next: ReturnType<typeof readServiceOptions> = {
      ...saved,
      relayEnabled: enabled,
      relayKind: nextKind,
      ...(configuration.host === undefined ? {} : { relayHost: configuration.host }),
      ...(configuration.protocol === undefined && saved.relayProtocol === undefined
        ? {}
        : { relayProtocol: nextProtocol }),
      ...(configuration.relayUrl === undefined ? {} : { relayV2Url: configuration.relayUrl }),
      ...(configuration.webEntryUrl === undefined
        ? {}
        : { relayV2WebEntryUrl: configuration.webEntryUrl }),
    };
    if (configuration.accessKey !== undefined) {
      if (configuration.accessKey === "") delete next.relayV2AccessKey;
      else next.relayV2AccessKey = configuration.accessKey;
    }
    if (configuration.pin !== undefined) {
      if (configuration.pin === "") delete next.relayV2Pin;
      else next.relayV2Pin = configuration.pin;
    }
    if (configuration.nodeId !== undefined) {
      if (configuration.nodeId === "" || configuration.nodeId === "auto") delete next.relayV2NodeId;
      else next.relayV2NodeId = configuration.nodeId;
    }
    if (configuration.allowCommunity !== undefined) {
      if (!configuration.allowCommunity) delete next.relayV2AllowCommunity;
      else next.relayV2AllowCommunity = true;
    }

    const configChanged =
      relayKind(saved) !== relayKind(next) ||
      saved.relayHost !== next.relayHost ||
      relayProtocol(saved) !== relayProtocol(next) ||
      saved.relayV2Url !== next.relayV2Url ||
      saved.relayV2Pin !== next.relayV2Pin ||
      saved.relayV2AccessKey !== next.relayV2AccessKey ||
      saved.relayV2WebEntryUrl !== next.relayV2WebEntryUrl;
    if (saved.relayEnabled && configChanged)
      throw new RpcError(
        "relay/enabled",
        "Turn off the active relay before switching or changing its address",
        {},
      );
    if (enabled && nextProtocol === "v2") {
      if (!relayV2Url(next))
        throw new RpcError("relay/not-configured", "Enter a self-hosted Relay v2 URL first", {});
    } else if (enabled && !relayHost(next)) {
      throw new RpcError("relay/not-configured", "Enter a self-hosted relay hostname first", {});
    }
    if (enabled && nextProtocol === "v1" && registration !== undefined) {
      const host = relayHost(next) as string;
      next.relayRegistrations[host] = {
        ...next.relayRegistrations[host],
        name: registration.name ?? "",
        ...(next.relayKind === "official" ? { invite: registration.invite ?? "" } : {}),
      };
    }
    this.data.writeJson("service.json", next, { mode: 0o600 });
    if (!enabled || nextProtocol !== "v2" || nextKind !== "official") {
      this.v2StickyRelayUrl = undefined;
    }
    this.close();
    if (enabled) {
      if (nextProtocol === "v1") this.certificates.enable();
      this.start();
    }
  }
}
