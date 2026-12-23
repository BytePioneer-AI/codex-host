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
