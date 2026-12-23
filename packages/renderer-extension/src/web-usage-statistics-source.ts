import {
  REMOTE_PEERS_METHODS,
  REMOTE_PEER_USAGE_FORWARDED_METHODS,
  peerIdFromRemoteHostId,
} from "@codexhost/shared-contracts";

import type {
  RendererUsageStatisticsHost,
  RendererUsageStatisticsHostsProvider,
} from "./console/usage/usage-hosts.js";
import type { RendererUsageStatisticsRequest } from "./console/pages/usage-statistics.js";

/** Calls one Web server RPC (`api/<method>`), as the Web UI's own client does. */
export type WebServerCall = (
  method: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

export const webServerCall: WebServerCall = async (method, args, signal) => {
  const response = await fetch(`api/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
      method,
      payload: { args },
    }),
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result?: { ok: true; value: unknown } | { ok: false; error: { message: string } };
  };
  if (!envelope.result) throw new Error(`Invalid response to ${method}`);
  if (!envelope.result.ok) throw new Error(envelope.result.error.message);
  return envelope.result.value;
};

const FORWARDED: ReadonlySet<string> = new Set(REMOTE_PEER_USAGE_FORWARDED_METHODS);

/**
 * Usage statistics transport for the Web settings page: the local Host through its client
 * channel, and each paired computer (Peer) through the Web server, which forwards only the usage
 * page's own methods to that computer's Host. Each Host still aggregates only its own machine.
 */
export function createWebUsageStatisticsSource(options: {
  local: RendererUsageStatisticsRequest;
  call: WebServerCall;
}): { request: RendererUsageStatisticsRequest; hosts: RendererUsageStatisticsHostsProvider } {
  return {
    async request(method, params, hostId, signal) {
      const peerId = peerIdFromRemoteHostId(hostId);
      if (peerId === undefined) return options.local(method, params, hostId, signal);
      if (!FORWARDED.has(method)) throw new Error(`${method} is not available for ${hostId}`);
      return options.call(
        REMOTE_PEERS_METHODS.usage,
        {
          peerId,
          method,
          params: params ?? {},
        },
        signal,
      );
    },
    async hosts(signal) {
      const value = await options.call(REMOTE_PEERS_METHODS.list, {}, signal);
      const peers =
        value !== null && typeof value === "object" && "peers" in value
          ? (value as { peers?: unknown }).peers
          : undefined;
      if (!Array.isArray(peers)) return [];
      const hosts: RendererUsageStatisticsHost[] = [];
      for (const peer of peers as unknown[]) {
        if (peer === null || typeof peer !== "object") continue;
        const { hostId, name, enabled } = peer as Record<string, unknown>;
        // A disabled pairing is not a machine the user expects in the sum.
        if (typeof hostId !== "string" || enabled === false) continue;
        if (peerIdFromRemoteHostId(hostId) === undefined) continue;
        hosts.push(
          typeof name === "string" && name.length > 0 ? { hostId, label: name } : { hostId },
        );
      }
      return hosts;
    },
  };
}
