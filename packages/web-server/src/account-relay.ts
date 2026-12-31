import type { Server } from "node:http";
import {
  REMOTE_PEERS_CHANGED_EVENT,
  WEB_RELAY_STATE_CHANGED_EVENT,
} from "@codexhost/shared-contracts/constants";
import type { AccessTokenStore } from "./access-tokens.ts";
import {
  createPeerPairingBridgeOptions,
  createRelayAccountOptions,
  createRelayDirectoryEntryGetters,
  createWebAccountServices,
  registerAccountAndSyncRpc,
  type WebAccountServices,
} from "./account-rpc.ts";
import { registerDeviceQuota, type DeviceQuotaServices } from "./device-quota.ts";
import { createPeerAccountTarget } from "./peer-account-target.ts";
import type { PeerHostManager } from "./peer-host-manager.ts";
import type { ResolvePeerSelfShare } from "./peer-pairing.ts";
import { registerRelayPairRpc, registerRelayRpc } from "./remote-relay/rpc.ts";
import { relayIdentity } from "./remote-relay/identity.ts";
import { RemoteRelay } from "./remote-relay/state.ts";
import type { RequestTrust } from "./request-trust.ts";
import type { DataDir } from "./store.ts";
import type { EventHub, RpcRegistry } from "./transport.ts";

export function initializeAccountRelay(options: {
  rpc: RpcRegistry;
  quota: { readonly chHost: DeviceQuotaServices["chHost"]; readonly peerManager: PeerHostManager };
  displayDirectory: string;
  settings: Parameters<typeof createWebAccountServices>[0]["settings"];
  localHostname: () => string;
  networkAccess: {
    readAccess(): Promise<
      Parameters<typeof createRelayDirectoryEntryGetters>[2] extends () => Promise<infer U>
        ? { networkUrls: U }
        : never
    >;
  };
  resolveSelfShare: ResolvePeerSelfShare;
  data: DataDir;
  accessTokens: AccessTokenStore | undefined;
  server: Server;
  trust: RequestTrust;
  localPort: () => number;
  appVersion: string;
  localPeerNodeId: string;
  events: EventHub;
  relayRef: { current?: RemoteRelay };
  background: boolean;
}) {
  const { rpc, data, accessTokens, server, trust, localPeerNodeId, events, relayRef } = options;
  let cachedRelayHostId: string | undefined;
  const accountServices: WebAccountServices = createWebAccountServices({
    data,
    displayDirectory: options.displayDirectory,
    events,
    settings: options.settings,
    isOfficialRelayActive: () => relayRef.current?.isOfficialV2Active() === true,
    devicePairing: {
      localDeviceId: localPeerNodeId,
      getLocalName: options.localHostname,
      platform: process.platform,
      appVersion: options.appVersion,
      ...createRelayDirectoryEntryGetters(
        () => relayRef.current,
        () => (cachedRelayHostId ??= relayIdentity(data).id),
        async () => (await options.networkAccess.readAccess()).networkUrls,
      ),
      onRelayProfileUpdated: (profile) => relayRef.current?.updateAccountProfile(profile),
      resolveSelfShare: () => options.resolveSelfShare(),
      ...createPeerPairingBridgeOptions(
        options.quota.peerManager,
        events,
        REMOTE_PEERS_CHANGED_EVENT,
      ),
    },
  });
  registerAccountAndSyncRpc(rpc, accountServices);
  const relay = new RemoteRelay(data, accessTokens !== undefined, server, trust, undefined, {
    localPort: options.localPort,
    appVersion: options.appVersion,
    peerId: localPeerNodeId,
    accessTokens,
    ...createRelayAccountOptions(accountServices, () => events.emit(WEB_RELAY_STATE_CHANGED_EVENT)),
  });
  relayRef.current = relay;
  const peerAccountTarget =
    accessTokens && accountServices.devicePairing
      ? createPeerAccountTarget(localPeerNodeId, accountServices.accountClient, relay, () =>
          accountServices.devicePairing?.notifyLocalStateChanged(),
        )
      : undefined;
  accountServices.accountClient.onRelayTokenChange((token) => relay.refreshRelayAuth(token));
  accountServices.accountClient.start();
  registerRelayRpc(rpc, accessTokens, relay);
  if (options.background) registerRelayPairRpc(rpc, accessTokens, relay);
  const peerQuotaTarget = registerDeviceQuota(rpc, options.quota, accountServices, localPeerNodeId);
  return { accountServices, relay, peerAccountTarget, peerQuotaTarget };
}
