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
import { RpcError } from "../transport.ts";

export interface RemoteRelayV2Options {
  localPort?: (() => number | undefined) | undefined;
  appVersion?: string | undefined;
  peerId?: string | undefined;
  accessTokens?: AccessTokenStore | undefined;
  getPskCandidates?: (() => readonly string[]) | undefined;
  connectV2?: typeof connectRelayV2 | undefined;
}

export interface RelaySetConfiguration {
  kind?: WebRelayKind | undefined;
  host?: string | undefined;
  protocol?: WebRelayProtocol | undefined;
  relayUrl?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
  webEntryUrl?: string | undefined;
}

/** Owns the saved switch and the lifetime of this Web process's relay connection. */
export class RemoteRelay {
  state: WebRelayState = { status: "off" };
  private disconnect: (() => void) | undefined;
  private v2Handle: RelayV2ClientHandle | undefined;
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
    this.v2Options?.accessTokens?.onRevoked(() => {
      this.v2Handle?.revokeInvalidSessions();
    });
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
      saved.relayV2WebEntryUrl !== undefined;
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
    this.disconnect = this.connect({
      host,
      identity: relayIdentity(this.data),
      name: registration?.name ?? "",
      invite: official ? (registration?.invite ?? "") : "",
      connecting: (reason) => {
        this.certificates.stop();
        this.hostname = undefined;
        this.state = { status: "connecting", ...(reason ? { reason } : {}) };
      },
      registered: (registration) => {
        const { hostname } = registration;
        this.hostname = hostname;
        const saved = readServiceOptions(this.data);
        if (saved.relayRegistrations[host]?.hostname !== hostname) {
          saved.relayRegistrations[host] = { ...saved.relayRegistrations[host], hostname };
          this.data.writeJson("service.json", saved, { mode: 0o600 });
        }
        this.certificates.start(hostname, host, registration);
      },
      certificateAuthority: (authority) => this.certificates.certificateAuthority(authority),
      stopped: (reason) => {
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
      tcp: (stream, request) => this.tls.accept(stream, request, this.hostname as string),
    });
  }

  private startV2(saved: ReturnType<typeof readServiceOptions>): void {
    const url = relayV2Url(saved);
    if (!url) return;
    const selfHosted = relayKind(saved) === "self-hosted";
    const pin = selfHosted ? saved.relayV2Pin : undefined;
    const accessKey = selfHosted ? saved.relayV2AccessKey : undefined;
    const webEntryUrl = relayV2WebEntryUrl(saved);
    const connectV2 = this.v2Options?.connectV2 ?? connectRelayV2;
    const handle = connectV2({
      relayUrl: url,
      identity: relayIdentity(this.data),
      accessKey,
      pin,
      appVersion: this.v2Options?.appVersion ?? "0.0.0",
      peerId: this.v2Options?.peerId,
      localPort: this.resolveLocalPort,
      getPskCandidates: this.resolvePskCandidates,
      connecting: (reason) => {
        this.state = { status: "connecting", protocol: "v2", ...(reason ? { reason } : {}) };
      },
      registered: ({ hostId }) => {
        this.state = {
          status: "connected",
          protocol: "v2",
          url: formatRelayV2AccessUrl({ webEntryUrl, relayUrl: url, hostId, pin }),
          hostId,
          relayUrl: url,
        };
      },
      stopped: (reason) => {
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
      handle.close();
      if (this.v2Handle === handle) this.v2Handle = undefined;
    };
  }

  close(): void {
    clearTimeout(this.quotaTimer);
    this.quotaUntil = undefined;
    this.certificates.stop();
    this.disconnect?.();
    this.disconnect = undefined;
    this.v2Handle?.close();
    this.v2Handle = undefined;
    this.hostname = undefined;
    this.state = { status: "off" };
  }

  private updateCertificateState(): void {
    if (this.hostname === undefined) return;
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
      });
    }
    return this.state.url;
  }

  setEnabled(
    enabled: boolean,
    registration?: { name?: string; invite?: string },
    configuration: RelaySetConfiguration = {},
  ): void {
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
    this.close();
    if (enabled) {
      if (nextProtocol === "v1") this.certificates.enable();
      this.start();
    }
  }
}
