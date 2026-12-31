import {
  NETWORK_PROXY_GET_METHOD,
  NETWORK_PROXY_SET_METHOD,
  networkProxySettingsSchema,
  type NetworkProxySetParams,
  type NetworkProxySettings,
} from "@codexhost/shared-contracts";

export interface NetworkProxyClient {
  getNetworkProxy(): Promise<NetworkProxySettings>;
  setNetworkProxy(input: NetworkProxySetParams): Promise<NetworkProxySettings>;
}

export function networkProxyClient(manager: {
  sendRequest(method: string, params: unknown): Promise<unknown>;
}): NetworkProxyClient {
  return {
    async getNetworkProxy() {
      return networkProxySettingsSchema.parse(
        await manager.sendRequest(NETWORK_PROXY_GET_METHOD, {}),
      );
    },
    async setNetworkProxy(input) {
      return networkProxySettingsSchema.parse(
        await manager.sendRequest(NETWORK_PROXY_SET_METHOD, input),
      );
    },
  };
}
