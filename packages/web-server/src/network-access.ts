/** Tracks active remote access routes and probes current listener network access URLs. */
import type { IncomingMessage } from "node:http";
import type {
  WebAccessRouteKind,
  WebAccessState,
  WebNetworkAccessUrl,
  WebTailscaleState,
} from "@codexhost/shared-contracts";
import {
  ActiveAccessRoutes,
  classifyRemoteAccessRoute,
  type CloseableConnection,
} from "./active-access-routes.ts";
import { networkAccessUrls } from "./network-urls.ts";
import type { RemoteRelay } from "./remote-relay/state.ts";
import type { RequestTrust } from "./request-trust.ts";
import { tailscaleStatus as defaultTailscaleStatus } from "./tailscale-serve.ts";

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
  tailscaleStatus?: typeof defaultTailscaleStatus;
}

export function createNetworkAccessMonitor(options: NetworkAccessMonitorOptions) {
  const { trust, publicUrls, background } = options;
  const readTailscaleStatus = options.tailscaleStatus ?? defaultTailscaleStatus;
  const activeAccessRoutes = new ActiveAccessRoutes();
  let tailscaleEndpoint: WebTailscaleState | undefined;
  let tailscaleChecked = false;

  const onTailscaleState = (state: WebTailscaleState): void => {
    tailscaleChecked = true;
    trust.trustLoopback = state.status === "serving";
    tailscaleEndpoint = state.status === "serving" ? state : undefined;
  };

  const directUrls = (host = options.host()) =>
    networkAccessUrls(host, options.port(), undefined, trust.tailscaleAddresses);

  const readRouteAccess = async (
    preferred?: WebAccessRouteKind | null,
  ): Promise<Pick<WebAccessState, "networkUrls" | "relay">> => {
    const relay = options.relay();
    if (preferred === "public" || (!preferred && publicUrls.length > 0)) {
      return { relay: relay.access, networkUrls: [...publicUrls] };
    }
    if (
      preferred === "relay" ||
      preferred === "self-hosted-relay" ||
      (!preferred && relay.state.status === "connected")
    ) {
      return {
        relay: relay.access,
        networkUrls:
          relay.state.status === "connected" ? [{ kind: "relay", url: relay.state.url }] : [],
      };
    }
    const host = options.host();
    if (tailscaleEndpoint?.status === "serving") {
      return {
        relay: relay.access,
        networkUrls: [
          {
            kind: tailscaleEndpoint.funnel ? "tailscale-funnel" : "tailscale-https",
            url: tailscaleEndpoint.url,
          },
          ...directUrls(host),
        ],
      };
    }
    const direct = directUrls(host);
    if (tailscaleChecked && direct.length > 0) {
      return { relay: relay.access, networkUrls: direct };
    }
    const { state: tailscale, addresses } = await readTailscaleStatus(options.port(), undefined, {
      forceRefresh: false,
    });
    onTailscaleState(tailscale);
    trust.tailscaleAddresses = new Set(addresses);
    const serve: WebNetworkAccessUrl[] =
      tailscale.status === "serving"
        ? [
            {
              kind: tailscale.funnel ? "tailscale-funnel" : "tailscale-https",
              url: tailscale.url,
            },
          ]
        : [];
    return {
      relay: relay.access,
      networkUrls: [...serve, ...directUrls(options.host())],
    };
  };

  const readSnapshot = async (probeOptions?: { forceRefresh?: boolean }) => {
    const port = options.port();
    const relay = options.relay();
    const { state: tailscale, addresses } = await readTailscaleStatus(
      port,
      undefined,
      probeOptions,
    );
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
    readRouteAccess,
    readSnapshot,
    readAccess,
    trackUpgrade,
  };
}
