import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ACCOUNT_DEVICE_RPC,
  ACCOUNT_RPC,
  ROLES_CHANGED_EVENT,
  SYNC_RPC,
  devicePairRequestIdParamsSchema,
  devicePairStartParamsSchema,
  deviceRevokeParamsSchema,
  syncRunNowParamsSchema,
  syncSetConfigParamsSchema,
  type WebAccessState,
  type WebNetworkAccessUrl,
  type WebRelayState,
} from "@codexhost/shared-contracts";
import { AccountClient } from "./account-client.ts";
import {
  ACCOUNT_CONNECT_PAIR_HTTP_PATH,
  createAccountConnectPairHandler,
  loadOrCreateAccountConnectIdentity,
  serveAccountConnectPairHttp,
  type AccountConnectPairHandler,
  type AccountConnectIdentity,
} from "./account-connect-pair.ts";
import {
  AccountDevicePairingService,
  type AccountDevicePairingOptions,
} from "./account-device-pairing.ts";
import { isSshPeerRecord, type PeerRecord } from "./peer-host-store.ts";
import type { Settings } from "./settings.ts";
import type { DataDir } from "./store.ts";
import { CloudSyncEngine } from "./sync-engine.ts";
import type { EventHub, RpcRegistry } from "./transport.ts";

export interface WebAccountServices {
  readonly accountClient: AccountClient;
  readonly connectIdentity?: AccountConnectIdentity | undefined;
  readonly syncEngine: CloudSyncEngine;
  readonly devicePairing?: AccountDevicePairingService | undefined;
  readonly accountConnectPair?: AccountConnectPairHandler | undefined;
}

const DIRECT_ORIGIN_PRIORITY = ["public", "tailscale-funnel", "tailscale-https", "lan"] as const;

export function pickDirectOriginFromNetworkUrls(
  urls: readonly WebNetworkAccessUrl[],
): string | undefined {
  for (const kind of DIRECT_ORIGIN_PRIORITY) {
    for (const entry of urls) {
      if (entry.kind !== kind) continue;
      const parsed = URL.parse(entry.url);
      if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
        return parsed.origin;
      }
    }
  }
  return undefined;
}

export function createRelayDirectoryEntryGetters(
  getRelay: () =>
    { state: WebRelayState; access: NonNullable<WebAccessState["relay"]> } | undefined,
  getRelayHostId: () => string,
  readNetworkUrls: () => Promise<readonly WebNetworkAccessUrl[]>,
): Pick<
  AccountDevicePairingOptions,
  "getRelayHostId" | "getPrimaryRelayUrl" | "getRelayPin" | "getDirectOrigin"
> {
  const activeV2 = () => {
    const relay = getRelay();
    return relay && relay.state.status === "connected" && relay.state.protocol === "v2"
      ? { relay, state: relay.state }
      : undefined;
  };
  return {
    getRelayHostId: () => (activeV2() ? getRelayHostId() : undefined),
    getPrimaryRelayUrl: () => activeV2()?.state.relayUrl,
    getRelayPin: () => {
      const hit = activeV2();
      return hit?.relay.access.kind === "self-hosted" ? hit.relay.access.v2CustomPin : undefined;
    },
    getDirectOrigin: async () => pickDirectOriginFromNetworkUrls(await readNetworkUrls()),
  };
}

export function createPeerPairingBridgeOptions(
  peerManager: {
    introducePeer(
      rawInput: unknown,
      signal?: AbortSignal,
      credential?: string,
      options?: { allowSameAccountUpdate?: boolean },
    ): Promise<unknown>;
    allPeerClients(): readonly {
      record: Pick<
        PeerRecord,
        "peerId" | "nodeId" | "enabled" | "transportKind" | "ssh" | "origin"
      >;
      manifest?: { nodeId?: string | undefined } | undefined;
      isHttpReady: boolean;
    }[];
    remove(peerId: string): boolean;
    syncObservedDeviceNames(devices: readonly { deviceId: string; name: string }[]): unknown;
    hostIdForNodeId(nodeId: string): string | undefined;
    client(hostId: string): { record: { enabled: boolean }; probe(): Promise<unknown> } | undefined;
    onChange?: ((hostId?: string) => void) | undefined;
  },
  events: EventHub,
  changedEvent: string,
): Pick<
  AccountDevicePairingOptions,
  | "introducePeer"
  | "listPairedPeers"
  | "removePairedPeerByNodeId"
  | "onDevicesObserved"
  | "onAfterBidirectionalFinalize"
> {
  return {
    introducePeer: (input, options) =>
      peerManager.introducePeer(input, undefined, undefined, options),
    listPairedPeers: () =>
      peerManager.allPeerClients().map((c) => ({
        peerId: c.record.peerId,
        nodeId: c.manifest?.nodeId ?? c.record.nodeId,
        isSsh: isSshPeerRecord(c.record),
        online: c.record.enabled ? c.isHttpReady : false,
        enabled: c.record.enabled,
      })),
    removePairedPeerByNodeId: (nodeId) => {
      for (const c of peerManager.allPeerClients()) {
        if ((c.manifest?.nodeId ?? c.record.nodeId) !== nodeId || isSshPeerRecord(c.record))
          continue;
        peerManager.remove(c.record.peerId);
      }
    },
    onDevicesObserved: (devices) => {
      peerManager.syncObservedDeviceNames(devices);
    },
    onAfterBidirectionalFinalize: (targetDeviceId) => {
      const timer = setTimeout(() => {
        const hostId = peerManager.hostIdForNodeId(targetDeviceId);
        const client = hostId ? peerManager.client(hostId) : undefined;
        if (!client || !client.record.enabled) return;
        void client.probe().then(
          () => {
            events.emit(changedEvent);
            peerManager.onChange?.(hostId);
          },
          () => undefined,
        );
      }, 2_000);
      timer.unref();
    },
  };
}

export async function tryServeAccountConnectPair(
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
  services: WebAccountServices,
): Promise<boolean> {
  if (pathname !== ACCOUNT_CONNECT_PAIR_HTTP_PATH || !services.accountConnectPair) return false;
  await serveAccountConnectPairHttp(request, response, services.accountConnectPair);
  return true;
}

export function createRelayAccountOptions(
  services: WebAccountServices,
  onStateChanged: () => void,
) {
  return {
    getRelayToken: () => services.accountClient.currentRelayToken(),
    ensureRelayToken: () => services.accountClient.ensureValidRelayToken(),
    accountPresence: services.devicePairing?.relayPresenceHooks(),
    handleAccountPairHello: services.accountConnectPair,
    onStateChanged: () => {
      onStateChanged();
      services.accountClient.notifyOfficialRelayActivityChanged();
      services.devicePairing?.notifyLocalStateChanged();
    },
  };
}

export function createWebAccountServices(options: {
  data: DataDir;
  displayDirectory: string;
  events: EventHub;
  settings: Settings;
  isOfficialRelayActive?: (() => boolean) | undefined;
  devicePairing?: Omit<AccountDevicePairingOptions, "accountClient" | "events"> | undefined;
}): WebAccountServices {
  const syncEngineRef: { current?: CloudSyncEngine } = {};
  const accountClient = new AccountClient({
    data: options.data,
    events: options.events,
    isOfficialRelayActive: options.isOfficialRelayActive,
    onAccountDeleted: () => {
      syncEngineRef.current?.resetLocalSyncState();
    },
  });
  const syncEngine = new CloudSyncEngine({
    data: options.data,
    codexhostHome: options.displayDirectory,
    accountClient,
    events: options.events,
    onRolesChanged: () => {
      options.events.emit(ROLES_CHANGED_EVENT);
    },
    onPreferencesApplied: (updatedNamespaces, displayOrderChanged) => {
      if (updatedNamespaces.length > 0) {
        options.settings.reloadFromDisk(updatedNamespaces);
      }
      if (displayOrderChanged) {
        options.events.emit("codexhost/display-settings-changed");
      }
    },
  });
  syncEngineRef.current = syncEngine;
  const connectIdentity = options.devicePairing
    ? loadOrCreateAccountConnectIdentity(options.data)
    : undefined;
  const devicePairing = options.devicePairing
    ? new AccountDevicePairingService({
        data: options.data,
        ...options.devicePairing,
        getHostPublicKey:
          options.devicePairing.getHostPublicKey ?? (() => connectIdentity?.publicKeyBase64Url),
        accountClient,
        events: options.events,
      })
    : undefined;
  const accountConnectPair =
    options.devicePairing && connectIdentity && devicePairing
      ? createAccountConnectPairHandler({
          accountServiceUrl: accountClient.serviceUrl,
          localDeviceId: options.devicePairing.localDeviceId,
          identity: connectIdentity,
          getLocalAccountUserId: () => accountClient.status().user?.id,
          isAutoPairEnabled: () => devicePairing.isAutoPairEnabled(),
          resolveSelfShare: options.devicePairing.resolveSelfShare,
        })
      : undefined;
  return {
    accountClient,
    syncEngine,
    ...(devicePairing ? { devicePairing } : {}),
    connectIdentity,
    ...(accountConnectPair ? { accountConnectPair } : {}),
  };
}

export function registerAccountAndSyncRpc(rpc: RpcRegistry, services: WebAccountServices): void {
  const { accountClient, syncEngine, devicePairing } = services;
  rpc.register(ACCOUNT_RPC.status, () => accountClient.status());
  rpc.register(ACCOUNT_RPC.loginStart, () => accountClient.loginStart());
  rpc.register(ACCOUNT_RPC.loginCancel, () => accountClient.loginCancel());
  rpc.register(ACCOUNT_RPC.logout, () => accountClient.logout());
  rpc.register(ACCOUNT_RPC.delete, () => accountClient.deleteAccount());
  rpc.register(SYNC_RPC.status, () => syncEngine.status());
  rpc.register(SYNC_RPC.setConfig, (args) =>
    syncEngine.setConfig(syncSetConfigParamsSchema.parse(args ?? {})),
  );
  rpc.register(SYNC_RPC.runNow, (args, context) =>
    syncEngine.runNow(context.signal, syncRunNowParamsSchema.parse(args ?? {})),
  );
  if (devicePairing) {
    rpc.register(ACCOUNT_DEVICE_RPC.list, () => devicePairing.listDevices());
    rpc.register(ACCOUNT_DEVICE_RPC.pairStatus, () => devicePairing.pairStatus());
    rpc.register(ACCOUNT_DEVICE_RPC.pairStart, (args) =>
      devicePairing.pairStart(devicePairStartParamsSchema.parse(args ?? {}).targetDeviceId),
    );
    rpc.register(ACCOUNT_DEVICE_RPC.pairCancel, (args) =>
      devicePairing.pairCancel(devicePairRequestIdParamsSchema.parse(args ?? {}).requestId),
    );
    rpc.register(ACCOUNT_DEVICE_RPC.pairApprove, (args) =>
      devicePairing.pairApprove(devicePairRequestIdParamsSchema.parse(args ?? {}).requestId),
    );
    rpc.register(ACCOUNT_DEVICE_RPC.pairReject, (args) =>
      devicePairing.pairReject(devicePairRequestIdParamsSchema.parse(args ?? {}).requestId),
    );
    rpc.register(ACCOUNT_DEVICE_RPC.revoke, (args) =>
      devicePairing.revokeDevice(deviceRevokeParamsSchema.parse(args ?? {}).deviceId),
    );
  }
}
