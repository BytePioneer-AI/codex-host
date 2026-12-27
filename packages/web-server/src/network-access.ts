/** Tracks active remote access routes and probes current listener network access URLs. */
import type { IncomingMessage } from "node:http";
import type { WebNetworkAccessUrl, WebTailscaleState } from "@codexhost/shared-contracts";
import {
  ActiveAccessRoutes,
  classifyRemoteAccessRoute,
  type CloseableConnection,
} from "./active-access-routes.ts";
import { networkAccessUrls } from "./network-urls.ts";
import type { RemoteRelay } from "./remote-relay/state.ts";
import type { RequestTrust } from "./request-trust.ts";
import { tailscaleStatus } from "./tailscale-serve.ts";

export interface NetworkAccessMonitorOptions {
  trust: RequestTrust;
  relay: () => Pick<
    RemoteRelay,
    | "access"
    | "state"
    | "isOfficialV2DirectoryAllowed"
    | "refreshV2Nodes"
    | "ensureLatestRelayV2Version"
  >;
  publicUrls: readonly WebNetworkAccessUrl[];
  background: boolean;
  host(): string;
  port(): number;
}

export function createNetworkAccessMonitor(options: NetworkAccessMonitorOptions) {
  const { trust, publicUrls, background } = options;
  const activeAccessRoutes = new ActiveAccessRoutes();
  let tailscaleEndpoint: WebTailscaleState | undefined;

  const onTailscaleState = (state: WebTailscaleState): void => {
    trust.trustLoopback = state.status === "serving";
    tailscaleEndpoint = state.status === "serving" ? state : undefined;
  };

  const directUrls = (host = options.host()) =>
    networkAccessUrls(host, options.port(), undefined, trust.tailscaleAddresses);

  const readSnapshot = async (probeOptions?: { forceRefresh?: boolean }) => {
    const port = options.port();
    const relay = options.relay();
    const { state: tailscale, addresses } = await tailscaleStatus(port, undefined, probeOptions);
    const host = options.host();
    onTailscaleState(tailscale);
    trust.tailscaleAddresses = new Set(addresses);
    const serve: WebNetworkAccessUrl[] = [];
    if (tailscale.status === "serving") {
      serve.push({
        kind: tailscale.funnel ? "tailscale-funnel" : "tailscale-https",
        url: tailscale.url,
      });
    }
    if (relay.isOfficialV2DirectoryAllowed()) {
      void relay.refreshV2Nodes(probeOptions?.forceRefresh === true);
    }
    if (relay.access.enabled && relay.access.kind === "self-hosted") {
      await Promise.race([
        relay.ensureLatestRelayV2Version(),
        new Promise<void>((resolve) => setTimeout(resolve, 1_500).unref()),
      ]);
    }
    return {
      host,
      access: {
        tailscale,
        relay: relay.access,
        networkUrls: [
          ...publicUrls,
          ...(relay.state.status === "connected"
            ? [{ kind: "relay" as const, url: relay.state.url }]
            : []),
          ...serve,
          ...directUrls(host),
        ],
        ...(background
          ? {
              directCandidates: networkAccessUrls(
                "0.0.0.0",
                port,
                undefined,
                trust.tailscaleAddresses,
              ),
            }
          : {}),
      },
    };
  };

  const readAccess = async (probeOptions?: { forceRefresh?: boolean }) =>
    (await readSnapshot(probeOptions)).access;

  const trackUpgrade = (request: IncomingMessage, ws: CloseableConnection): void => {
    const route = classifyRemoteAccessRoute(request, trust, options.relay().access.kind, {
      publicUrl: publicUrls[0]?.url,
      tailscale: tailscaleEndpoint,
      directUrls,
    });
    if (route !== null) activeAccessRoutes.track(route, ws);
  };

  return {
    activeRoutes: () => activeAccessRoutes.activeRoutes(),
    onTailscaleState,
    readSnapshot,
    readAccess,
    trackUpgrade,
  };
}
