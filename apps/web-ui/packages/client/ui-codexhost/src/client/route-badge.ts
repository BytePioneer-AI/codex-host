import type { TagTone } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { WebAccessRouteKind, WebAccessState } from "@codexhost/shared-contracts";

type Translate = PropsLocale<"codexhostImport">["t"];

export interface RouteBadge {
  readonly label: Parameters<Translate>[0];
  readonly tone: TagTone;
  readonly inUse: boolean;
}

/**
 * Resolves the truthful card badge for a connection route:
 * - "In use" only when the server observes at least one live authenticated remote connection
 *   over that route right now.
 * - Otherwise reflects the route's actual runtime or configuration state without mislabeling
 *   failed relays, unmanaged public URLs, or passive listeners as actively in use.
 */
export function resolveRouteBadge(
  kind: WebAccessRouteKind,
  data: WebAccessState,
  activeRoutes: readonly WebAccessRouteKind[] = [],
): RouteBadge | null {
  const liveInUse =
    kind === "tailscale-https"
      ? activeRoutes.includes("tailscale-https") || activeRoutes.includes("tailscale")
      : activeRoutes.includes(kind);
  if (liveInUse) {
    return { label: "connectDevices.relay.inUse", tone: "success", inUse: true };
  }

  if (kind === "relay" || kind === "self-hosted-relay") {
    const relay = data.relay;
    const relayMethod: WebAccessRouteKind =
      relay?.kind === "self-hosted" ? "self-hosted-relay" : "relay";
    if (relay?.enabled !== true || kind !== relayMethod) return null;
    const { state } = relay;
    const isV2 = (state.protocol ?? relay.protocol ?? "v1") === "v2";
    const failure = "certificate" in state ? state.certificate?.failure : undefined;
    const paused = !isV2 && failure?.paused === true;
    if (state.status === "stopped") {
      return { label: "connectDevices.routeStatus.stopped", tone: "danger", inUse: false };
    }
    if (relay.quotaUntil !== undefined || paused) {
      return { label: "connectDevices.routeStatus.unavailable", tone: "warning", inUse: false };
    }
    if (state.status === "connected") {
      return { label: "connectDevices.routeStatus.ready", tone: "success", inUse: false };
    }
    if (state.status === "connecting") {
      return state.errorCode !== undefined || state.reason !== undefined
        ? { label: "connectDevices.routeStatus.unavailable", tone: "warning", inUse: false }
        : { label: "connectDevices.routeStatus.connecting", tone: "neutral", inUse: false };
    }
    if (state.status === "missing-certificate") {
      return failure !== undefined
        ? { label: "connectDevices.routeStatus.unavailable", tone: "warning", inUse: false }
        : { label: "connectDevices.routeStatus.connecting", tone: "neutral", inUse: false };
    }
    return null;
  }

  if (kind === "lan") {
    return data.networkUrls.some((entry) => entry.kind === "lan")
      ? { label: "connectDevices.routeStatus.enabled", tone: "neutral", inUse: false }
      : null;
  }
  if (kind === "tailscale-https") {
    return data.tailscale.status === "serving" && !data.tailscale.funnel
      ? { label: "connectDevices.routeStatus.enabled", tone: "neutral", inUse: false }
      : null;
  }
  if (kind === "tailscale-funnel") {
    return data.tailscale.status === "serving" && data.tailscale.funnel
      ? { label: "connectDevices.routeStatus.enabled", tone: "neutral", inUse: false }
      : null;
  }
  if (kind === "public") {
    return data.networkUrls.some((entry) => entry.kind === "public")
      ? { label: "connectDevices.routeStatus.configured", tone: "neutral", inUse: false }
      : null;
  }
  return null;
}
