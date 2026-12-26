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
} from "@codexhost/shared-contracts";
import { AccountClient } from "./account-client.ts";
import {
  AccountDevicePairingService,
  type AccountDevicePairingOptions,
} from "./account-device-pairing.ts";
import type { Settings } from "./settings.ts";
import type { DataDir } from "./store.ts";
import { CloudSyncEngine } from "./sync-engine.ts";
import type { EventHub, RpcRegistry } from "./transport.ts";

export interface WebAccountServices {
  readonly accountClient: AccountClient;
  readonly syncEngine: CloudSyncEngine;
  readonly devicePairing?: AccountDevicePairingService | undefined;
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
      record: { peerId: string; nodeId?: string | undefined; enabled: boolean };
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
        online: c.record.enabled ? c.isHttpReady : false,
        enabled: c.record.enabled,
      })),
    removePairedPeerByNodeId: (nodeId) => {
      for (const c of peerManager.allPeerClients()) {
        if ((c.manifest?.nodeId ?? c.record.nodeId) === nodeId) peerManager.remove(c.record.peerId);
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

export function createWebAccountServices(options: {
  data: DataDir;
  displayDirectory: string;
  events: EventHub;
  settings: Settings;
  isRelayTokenNeeded?: (() => boolean) | undefined;
  relayRef?:
    | {
        readonly current?:
          | {
              readonly state: { readonly status: string; readonly protocol?: string | undefined };
              readonly access: { readonly kind: string };
            }
          | undefined;
      }
    | undefined;
  devicePairing?: Omit<AccountDevicePairingOptions, "accountClient" | "events"> | undefined;
}): WebAccountServices {
  const syncEngineRef: { current?: CloudSyncEngine } = {};
  const isRelayTokenNeeded =
    options.isRelayTokenNeeded ??
    (options.relayRef
      ? () => {
          const relay = options.relayRef?.current;
          return Boolean(
            relay &&
            relay.state.status !== "off" &&
            relay.state.status !== "stopped" &&
            relay.state.protocol !== "v1" &&
            relay.access.kind === "official",
          );
        }
      : undefined);
  const accountClient = new AccountClient({
    data: options.data,
    events: options.events,
    ...(isRelayTokenNeeded ? { isRelayTokenNeeded } : {}),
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
  const devicePairing = options.devicePairing
    ? new AccountDevicePairingService({
        data: options.data,
        ...options.devicePairing,
        accountClient,
        events: options.events,
      })
    : undefined;
  return { accountClient, syncEngine, ...(devicePairing ? { devicePairing } : {}) };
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
