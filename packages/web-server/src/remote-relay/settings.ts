import type { WebRelayProtocol } from "@codexhost/shared-contracts";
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
  if (settings.relayV2WebEntryUrl) return settings.relayV2WebEntryUrl;
  if (relayKind(settings) === "self-hosted" && settings.relayV2Url) {
    return settings.relayV2Url
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:")
      .replace(/\/+$/, "");
  }
  return OFFICIAL_RELAY_V2_WEB_ENTRY_URL;
}
