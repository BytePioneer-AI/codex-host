import type {
  WebAccessState,
  WebRelayProtocol,
  WebRelayState,
  WebRelayV2Node,
} from "@codexhost/shared-contracts";
import {
  OFFICIAL_RELAY_V2_URL,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
} from "../remote-relay-v2/links.ts";

export const OFFICIAL_RELAY_HOST = "relay.chost.dev";
export { OFFICIAL_RELAY_V2_URL, OFFICIAL_RELAY_V2_WEB_ENTRY_URL };

export interface RelaySettings {
  relayHost?: string | undefined;
  relayKind?: "official" | "self-hosted" | undefined;
  relayProtocol?: WebRelayProtocol | undefined;
  relayV2Url?: string | undefined;
  relayV2DialUrl?: string | undefined;
  relayV2AccessKey?: string | undefined;
  relayV2Pin?: string | undefined;
  relayV2WebEntryUrl?: string | undefined;
}

/** Infer legacy files from the control address without changing their saved assignment. */
export function relayKind(settings: RelaySettings): "official" | "self-hosted" {
  return (
    settings.relayKind ??
    (settings.relayHost && settings.relayHost !== OFFICIAL_RELAY_HOST ? "self-hosted" : "official")
  );
}

export function relayHost(settings: RelaySettings): string | undefined {
  return relayKind(settings) === "official" ? OFFICIAL_RELAY_HOST : settings.relayHost;
}

export function relayProtocol(settings: Pick<RelaySettings, "relayProtocol">): WebRelayProtocol {
  return settings.relayProtocol ?? "v1";
}

export function relayV2Url(settings: RelaySettings): string | undefined {
  return relayKind(settings) === "official" ? OFFICIAL_RELAY_V2_URL : settings.relayV2Url;
}

/** Optional Host-only transport URL for co-located self-hosted Relay v2 deployments. */
export function relayV2DialUrl(settings: RelaySettings): string | undefined {
  if (relayKind(settings) !== "self-hosted") return undefined;
  return settings.relayV2DialUrl ?? settings.relayV2Url;
}

export function relayV2WebEntryUrl(settings: RelaySettings): string {
  // Pin official Relay v2 strictly to the official HTTPS entry URL so saved self-hosted
  // overrides can never hijack official links or node directory requests.
  if (relayKind(settings) === "official") {
    return OFFICIAL_RELAY_V2_WEB_ENTRY_URL;
  }
  if (settings.relayV2WebEntryUrl) return settings.relayV2WebEntryUrl;
  if (settings.relayV2Url) {
    return settings.relayV2Url
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:")
      .replace(/\/+$/, "");
  }
  return OFFICIAL_RELAY_V2_WEB_ENTRY_URL;
}

/** Projects saved relay configuration and live runtime state into the `WebAccessState["relay"]` DTO. */
export function projectRelayAccess(params: {
  saved: RelaySettings & {
    relayEnabled: boolean;
    relayRegistrations: Record<string, { hostname?: string | undefined }>;
  };
  authenticated: boolean;
  state: WebRelayState;
  v2Nodes?: WebRelayV2Node[] | undefined;
  v2CustomServerVersion?: string | undefined;
  appVersion?: string | undefined;
  quotaUntil?: string | undefined;
}): NonNullable<WebAccessState["relay"]> {
  const { saved, authenticated, state, v2Nodes, v2CustomServerVersion, appVersion, quotaUntil } =
    params;
  const officialHostname = saved.relayRegistrations[OFFICIAL_RELAY_HOST]?.hostname;
  const customHostname = saved.relayHost
    ? saved.relayRegistrations[saved.relayHost]?.hostname
    : undefined;
  const hasV2 =
    saved.relayProtocol !== undefined ||
    saved.relayV2Url !== undefined ||
    saved.relayV2Pin !== undefined ||
    saved.relayV2AccessKey !== undefined ||
    saved.relayV2WebEntryUrl !== undefined;
  return {
    state,
    enabled: saved.relayEnabled && authenticated,
    kind: relayKind(saved),
    ...(hasV2 ? { protocol: relayProtocol(saved) } : {}),
    officialHost: OFFICIAL_RELAY_HOST,
    ...(saved.relayHost ? { customHost: saved.relayHost } : {}),
    ...(officialHostname ? { officialHostname } : {}),
    ...(customHostname ? { customHostname } : {}),
    ...(hasV2
      ? {
          v2OfficialUrl: OFFICIAL_RELAY_V2_URL,
          v2OfficialWebEntryUrl: OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
          ...(saved.relayV2Url ? { v2CustomUrl: saved.relayV2Url } : {}),
          ...(saved.relayV2Pin ? { v2CustomPin: saved.relayV2Pin } : {}),
          ...(v2CustomServerVersion ? { v2CustomServerVersion } : {}),
          ...(saved.relayV2AccessKey ? { v2AccessKeyConfigured: true } : {}),
          ...(v2Nodes ? { v2Nodes } : {}),
          ...(appVersion ? { appVersion } : {}),
        }
      : {}),
    ...(quotaUntil ? { quotaUntil } : {}),
  };
}
