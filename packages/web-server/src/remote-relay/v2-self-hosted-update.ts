/**
 * Self-hosted Relay v2 version metadata, event-driven R2 latest-version check,
 * and on-demand 1-click remote update helper.
 */
import type { WebRelaySelfUpdateResult, WebRelayState } from "@codexhost/shared-contracts";
import { RpcError } from "../transport.ts";
import { RelayV2LatestVersionCache } from "../remote-relay-v2/latest-version.ts";
import { triggerRelayV2RemoteSelfUpdate } from "../remote-relay-v2/links.ts";
import { relayKind, relayProtocol, relayV2DialUrl, type RelaySettings } from "./settings.ts";

export interface SelfHostedRelayV2SavedState extends RelaySettings {
  relayEnabled: boolean;
}

export interface SelfHostedRelayV2UpdaterOptions {
  readSaved: () => SelfHostedRelayV2SavedState;
  isAuthenticated: () => boolean;
  fetchLatestVersion?: (() => Promise<string | undefined>) | undefined;
  latestVersionNow?: (() => number) | undefined;
  latestVersionTtlMs?: number | undefined;
  triggerSelfHostedUpdate?: typeof triggerRelayV2RemoteSelfUpdate | undefined;
  onStateChanged?: (() => void) | undefined;
}

export function isSelfHostedV2Enabled(
  saved: SelfHostedRelayV2SavedState,
  authenticated: boolean,
): boolean {
  return (
    authenticated &&
    saved.relayEnabled &&
    relayKind(saved) === "self-hosted" &&
    relayProtocol(saved) === "v2"
  );
}

export class SelfHostedRelayV2Updater {
  private serverVersion: string | undefined;
  private remoteSelfUpdateSupported: boolean | undefined;
  private readonly latestCache: RelayV2LatestVersionCache;
  private readonly triggerUpdateImpl: typeof triggerRelayV2RemoteSelfUpdate;
  private readonly readSaved: () => SelfHostedRelayV2SavedState;
  private readonly isAuthenticated: () => boolean;
  private readonly onStateChanged?: (() => void) | undefined;

  constructor(options: SelfHostedRelayV2UpdaterOptions) {
    this.readSaved = options.readSaved;
    this.isAuthenticated = options.isAuthenticated;
    this.onStateChanged = options.onStateChanged;
    this.latestCache = new RelayV2LatestVersionCache({
      fetcher: options.fetchLatestVersion,
      now: options.latestVersionNow,
      ttlMs: options.latestVersionTtlMs,
    });
    this.triggerUpdateImpl = options.triggerSelfHostedUpdate ?? triggerRelayV2RemoteSelfUpdate;
  }

  clearLiveInfo(): void {
    this.serverVersion = undefined;
    this.remoteSelfUpdateSupported = undefined;
  }

  onConnecting(): void {
    const hadLiveInfo =
      this.serverVersion !== undefined || this.remoteSelfUpdateSupported !== undefined;
    this.clearLiveInfo();
    if (hadLiveInfo) this.onStateChanged?.();
  }

  onMigrationConnecting(
    pending: {
      serverVersion?: string | undefined;
      remoteSelfUpdateSupported?: boolean | undefined;
    },
    isPending: boolean,
    isPromoted: boolean,
  ): void {
    if (isPending) {
      pending.serverVersion = undefined;
      pending.remoteSelfUpdateSupported = undefined;
    } else if (isPromoted) {
      this.onConnecting();
    }
  }

  recordServerInfo(info: {
    version?: string | undefined;
    remoteSelfUpdateSupported?: boolean | undefined;
  }): void {
    let changed = false;
    if (typeof info.version === "string") {
      const trimmed = info.version.trim();
      if (trimmed.length > 0 && this.serverVersion !== trimmed) {
        this.serverVersion = trimmed;
        changed = true;
      }
    }
    if (
      typeof info.remoteSelfUpdateSupported === "boolean" &&
      this.remoteSelfUpdateSupported !== info.remoteSelfUpdateSupported
    ) {
      this.remoteSelfUpdateSupported = info.remoteSelfUpdateSupported;
      changed = true;
    }
    if (changed) this.onStateChanged?.();
  }

  promoteFromPending(pending: {
    kind: "official" | "self-hosted";
    serverVersion?: string | undefined;
    remoteSelfUpdateSupported?: boolean | undefined;
  }): void {
    if (pending.kind !== "self-hosted") {
      this.clearLiveInfo();
      return;
    }
    this.serverVersion = pending.serverVersion;
    this.remoteSelfUpdateSupported = pending.remoteSelfUpdateSupported;
    void this.ensureLatestVersion();
  }

  infoCallbacks(active: () => boolean): {
    serverInfoUpdated: (info: {
      version?: string | undefined;
      remoteSelfUpdateSupported?: boolean | undefined;
    }) => void;
    serverVersionUpdated: (version: string) => void;
  } {
    return {
      serverInfoUpdated: (info) => {
        if (!active()) return;
        this.recordServerInfo(info);
        void this.ensureLatestVersion();
      },
      serverVersionUpdated: (version) => {
        if (!active()) return;
        this.recordServerInfo({ version });
        void this.ensureLatestVersion();
      },
    };
  }

  migrationInfoCallbacks(
    kind: "official" | "self-hosted",
    pending: {
      serverVersion?: string | undefined;
      remoteSelfUpdateSupported?: boolean | undefined;
    },
    isPending: () => boolean,
    isPromoted: () => boolean,
  ): {
    serverInfoUpdated: (info: {
      version?: string | undefined;
      remoteSelfUpdateSupported?: boolean | undefined;
    }) => void;
    serverVersionUpdated: (version: string) => void;
  } {
    const apply = (info: {
      version?: string | undefined;
      remoteSelfUpdateSupported?: boolean | undefined;
    }): void => {
      if (kind !== "self-hosted") return;
      if (isPending()) {
        const trimmed = info.version?.trim();
        if (trimmed) pending.serverVersion = trimmed;
        if (typeof info.remoteSelfUpdateSupported === "boolean") {
          pending.remoteSelfUpdateSupported = info.remoteSelfUpdateSupported;
        }
      } else if (isPromoted()) {
        this.recordServerInfo(info);
        void this.ensureLatestVersion();
      }
    };
    return {
      serverInfoUpdated: apply,
      serverVersionUpdated: (version) => apply({ version }),
    };
  }

  projection(
    saved: SelfHostedRelayV2SavedState,
    state: WebRelayState,
  ): {
    v2CustomServerVersion?: string | undefined;
    v2CustomRemoteSelfUpdateSupported?: boolean | undefined;
    v2LatestVersion?: string | undefined;
  } {
    const authenticated = this.isAuthenticated();
    const isSelfHosted = relayKind(saved) === "self-hosted";
    const connectedSelfHostedV2 =
      isSelfHosted && state.status === "connected" && state.protocol === "v2";
    const enabledSelfHostedV2 = isSelfHostedV2Enabled(saved, authenticated);
    return {
      ...(connectedSelfHostedV2 && this.serverVersion
        ? { v2CustomServerVersion: this.serverVersion }
        : {}),
      ...(connectedSelfHostedV2 && this.remoteSelfUpdateSupported !== undefined
        ? { v2CustomRemoteSelfUpdateSupported: this.remoteSelfUpdateSupported }
        : {}),
      ...(enabledSelfHostedV2 && this.latestCache.current
        ? { v2LatestVersion: this.latestCache.current }
        : {}),
    };
  }

  async ensureLatestVersion(): Promise<string | undefined> {
    if (!isSelfHostedV2Enabled(this.readSaved(), this.isAuthenticated())) return undefined;
    return this.latestCache.ensure();
  }

  async triggerUpdate(): Promise<WebRelaySelfUpdateResult> {
    const saved = this.readSaved();
    if (!isSelfHostedV2Enabled(saved, this.isAuthenticated())) {
      throw new RpcError(
        "relay/self-update-unavailable",
        "Self-hosted Relay v2 is not enabled",
        {},
      );
    }
    const baseUrl = saved.relayV2Url?.trim();
    const accessKey = saved.relayV2AccessKey?.trim();
    if (!baseUrl || !accessKey) {
      throw new RpcError(
        "relay/self-update-unavailable",
        "Self-hosted Relay v2 URL and access key are required for remote updates",
        {},
      );
    }
    const dialUrl = relayV2DialUrl(saved)?.trim() || baseUrl;
    const isPlainHttp = /^https?:/iu.test(dialUrl) && dialUrl.toLowerCase().startsWith("http://");
    const effectivePin = isPlainHttp ? undefined : saved.relayV2Pin?.trim() || undefined;
    return this.triggerUpdateImpl(dialUrl, {
      accessKey,
      ...(effectivePin ? { pin: effectivePin } : {}),
    });
  }
}
