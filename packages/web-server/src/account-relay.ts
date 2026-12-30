import type { Server } from "node:http";
import { WEB_RELAY_STATE_CHANGED_EVENT } from "@codexhost/shared-contracts/constants";
import type { AccessTokenStore } from "./access-tokens.ts";
import {
  createRelayAccountOptions,
  registerAccountAndSyncRpc,
  type WebAccountServices,
} from "./account-rpc.ts";
import { registerDeviceQuota, type DeviceQuotaServices } from "./device-quota.ts";
import { createPeerAccountTarget } from "./peer-account-target.ts";
import { registerRelayPairRpc, registerRelayRpc } from "./remote-relay/rpc.ts";
import { RemoteRelay } from "./remote-relay/state.ts";
import type { RequestTrust } from "./request-trust.ts";
import type { DataDir } from "./store.ts";
import type { EventHub, RpcRegistry } from "./transport.ts";

export function initializeAccountRelay(options: {
  rpc: RpcRegistry;
  quota: DeviceQuotaServices;
  accountServices: WebAccountServices;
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
  const { rpc, accountServices, data, accessTokens, server, trust, localPeerNodeId, events } =
    options;
  registerAccountAndSyncRpc(rpc, accountServices);
  const relay = new RemoteRelay(data, accessTokens !== undefined, server, trust, undefined, {
    localPort: options.localPort,
    appVersion: options.appVersion,
    peerId: localPeerNodeId,
    accessTokens,
    ...createRelayAccountOptions(accountServices, () => events.emit(WEB_RELAY_STATE_CHANGED_EVENT)),
  });
  options.relayRef.current = relay;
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
  return { relay, peerAccountTarget, peerQuotaTarget };
}
