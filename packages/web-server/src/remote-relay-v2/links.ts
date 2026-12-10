import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { ClientOptions } from "ws";
import { webRelayPinSchema, webRelayUrlSchema } from "@codexhost/shared-contracts";

export const OFFICIAL_RELAY_V2_URL = "https://ws.chost.dev";
export const OFFICIAL_RELAY_V2_WEB_ENTRY_URL = "https://app.chost.dev";

const HOST_ID_PATTERN = /^[a-z2-7]{26}$/;

export function normalizeRelayV2BaseUrl(raw: string): string {
  const validated = webRelayUrlSchema.parse(raw);
  const url = new URL(validated);
  url.hash = "";
  url.search = "";
  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname}`;
}

export function buildRelayV2WsUrl(baseUrl: string, suffixPath: string): string {
  const normalized = normalizeRelayV2BaseUrl(baseUrl);
  const url = new URL(normalized);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  const basePath = url.pathname.replace(/\/+$/u, "");
  const suffix = suffixPath.startsWith("/") ? suffixPath : `/${suffixPath}`;
  url.pathname = `${basePath}${suffix}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

export interface ParsedRelayV2SetupLink {
  relayUrl: string;
  accessKey?: string | undefined;
  pin?: string | undefined;
}

/**
 * Parse a self-hosted Relay v2 setup URL or `codexhost-relay-v2 link` output:
 * `https://relay.example.com[:port][/prefix]#accessKey=chrv2_...[&pin=<spki-sha256>]`
 */
export function parseRelayV2SetupLink(raw: string): ParsedRelayV2SetupLink {
  const trimmed = raw.trim();
  const validated = webRelayUrlSchema.parse(trimmed);
  const parsed = new URL(validated);
  const hashParams = new URLSearchParams(parsed.hash.startsWith("#") ? parsed.hash.slice(1) : "");
  const rawAccessKey = hashParams.get("accessKey")?.trim();
  const rawPin = hashParams.get("pin")?.trim();
  const pin = rawPin ? webRelayPinSchema.parse(rawPin) : undefined;
  const relayUrl = normalizeRelayV2BaseUrl(validated);
  return {
    relayUrl,
    ...(rawAccessKey ? { accessKey: rawAccessKey } : {}),
    ...(pin ? { pin } : {}),
  };
}

export function formatRelayV2AccessUrl(options: {
  webEntryUrl: string;
  relayUrl: string;
  hostId: string;
  key?: string | undefined;
  pin?: string | undefined;
}): string {
  const entry = new URL(normalizeRelayV2BaseUrl(options.webEntryUrl));
  const basePath = entry.pathname.replace(/\/+$/u, "");
  const params = new URLSearchParams();
  params.set("v", "2");
  params.set("relay", normalizeRelayV2BaseUrl(options.relayUrl));
  params.set("host", options.hostId);
  if (options.key) params.set("key", options.key);
  if (options.pin) params.set("pin", options.pin);
  return `${entry.origin}${basePath}/#${params.toString()}`;
}

export interface ParsedRelayV2PeerLink {
  relayUrl: string;
  hostId: string;
  key?: string | undefined;
  pin?: string | undefined;
  webEntryOrigin: string;
}

/**
 * Detect and parse a Relay v2 pairing/access URL:
 * `https://<entry>/#v=2&relay=<url>&host=<hostId>&key=<secret>[&pin=<spki-sha256>]`
 * Returns `undefined` when the input is not a Relay v2 link.
 */
export function parseRelayV2PeerLink(raw: string): ParsedRelayV2PeerLink | undefined {
  const parsed = URL.parse(raw.trim());
  if (!parsed || !parsed.hash || parsed.hash.length <= 1) return undefined;
  const hashParams = new URLSearchParams(parsed.hash.slice(1));
  if (hashParams.get("v") !== "2") return undefined;

  const rawRelay = hashParams.get("relay")?.trim();
  const hostId = hashParams.get("host")?.trim();
  const rawPin = hashParams.get("pin")?.trim();
  const key = hashParams.get("key") ?? hashParams.get("token") ?? undefined;
  if (!rawRelay || !hostId || !HOST_ID_PATTERN.test(hostId)) {
    throw new Error("Invalid Relay v2 peer link");
  }
  const relayUrl = normalizeRelayV2BaseUrl(rawRelay);
  const pin = rawPin ? webRelayPinSchema.parse(rawPin) : undefined;
  return {
    relayUrl,
    hostId,
    ...(key !== undefined ? { key } : {}),
    ...(pin !== undefined ? { pin } : {}),
    webEntryOrigin: parsed.origin,
  };
}

export function computeSpkiPin(cert: X509Certificate | Buffer): string {
  const x509 = cert instanceof X509Certificate ? cert : new X509Certificate(cert);
  const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spkiDer).digest("base64url");
}

function verifyPeerSpkiPin(actualPin: string, expectedPin: string): boolean {
  const actualBuf = Buffer.from(actualPin, "utf8");
  const expectedBuf = Buffer.from(expectedPin, "utf8");
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Build `ws` client options for Relay v2 WebSocket connections, enforcing SPKI SHA-256 certificate
 * pinning before any HTTP upgrade bytes are transmitted when `pin` is specified for `wss://`.
 */
export function createRelayV2WsOptions(
  wsUrl: string,
  options: { pin?: string | undefined; maxPayload?: number | undefined } = {},
): ClientOptions {
  const parsed = new URL(wsUrl);
  const baseOptions: ClientOptions = {
    perMessageDeflate: false,
    ...(options.maxPayload !== undefined ? { maxPayload: options.maxPayload } : {}),
  };
  if (!options.pin || parsed.protocol !== "wss:") {
    return baseOptions;
  }

  const expectedPin = webRelayPinSchema.parse(options.pin);
  const bareHost =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  const port = Number(parsed.port || "443");

  return {
    ...baseOptions,
    rejectUnauthorized: false,
    createConnection: () => {
      const socket = tlsConnect({
        host: bareHost,
        port,
        servername: isIP(bareHost) === 0 ? bareHost : undefined,
        rejectUnauthorized: false,
        ALPNProtocols: ["http/1.1"],
      });
      socket.once("secureConnect", () => {
        try {
          const peerCert = socket.getPeerCertificate(true);
          if (!peerCert?.raw || peerCert.raw.length === 0) {
            socket.destroy(new Error("Relay v2 peer presented no TLS certificate"));
            return;
          }
          const actualPin = computeSpkiPin(peerCert.raw);
          if (!verifyPeerSpkiPin(actualPin, expectedPin)) {
            socket.destroy(new Error("Relay v2 TLS certificate SPKI pin mismatch"));
          }
        } catch (error) {
          socket.destroy(error instanceof Error ? error : new Error(String(error)));
        }
      });
      return socket;
    },
  };
}

export interface RelayV2ServerInfo {
  protocol?: number | undefined;
  version?: string | undefined;
  features: string[];
  cdnBaseUrl?: string | undefined;
}

export function buildRelayV2InfoUrl(baseUrl: string): string {
  const normalized = normalizeRelayV2BaseUrl(baseUrl);
  const url = new URL(normalized);
  if (url.protocol === "wss:") url.protocol = "https:";
  else if (url.protocol === "ws:") url.protocol = "http:";
  const basePath = url.pathname.replace(/\/+$/u, "");
  url.pathname = `${basePath}/v2/info`;
  url.search = "";
  url.hash = "";
  return url.href;
}

/**
 * Best-effort HTTP(S) query to `<relayUrl>/v2/info`, enforcing SPKI pin verification when `pin`
 * is provided for self-signed TLS servers. Returns `undefined` on any network/parse error.
 */
export function fetchRelayV2Info(
  relayUrl: string,
  options: { pin?: string | undefined; timeoutMs?: number | undefined } = {},
): Promise<RelayV2ServerInfo | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(buildRelayV2InfoUrl(relayUrl));
  } catch {
    return Promise.resolve(undefined);
  }
  const timeoutMs = options.timeoutMs ?? 4_000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: RelayV2ServerInfo | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let expectedPin: string | undefined;
    if (options.pin && parsed.protocol === "https:") {
      try {
        expectedPin = webRelayPinSchema.parse(options.pin);
      } catch {
        finish(undefined);
        return;
      }
    }

    const req =
      parsed.protocol === "https:"
        ? httpsRequest(parsed, {
            method: "GET",
            headers: { accept: "application/json" },
            ...(expectedPin
              ? {
                  rejectUnauthorized: false,
                  createConnection: () => {
                    const bareHost =
                      parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
                        ? parsed.hostname.slice(1, -1)
                        : parsed.hostname;
                    const port = Number(parsed.port || "443");
                    const socket = tlsConnect({
                      host: bareHost,
                      port,
                      servername: isIP(bareHost) === 0 ? bareHost : undefined,
                      rejectUnauthorized: false,
                      ALPNProtocols: ["http/1.1"],
                    });
                    socket.once("secureConnect", () => {
                      try {
                        const peerCert = socket.getPeerCertificate(true);
                        if (!peerCert?.raw || peerCert.raw.length === 0) {
                          socket.destroy(new Error("Relay v2 peer presented no TLS certificate"));
                          return;
                        }
                        if (!verifyPeerSpkiPin(computeSpkiPin(peerCert.raw), expectedPin)) {
                          socket.destroy(new Error("Relay v2 TLS certificate SPKI pin mismatch"));
                        }
                      } catch (error) {
                        socket.destroy(error instanceof Error ? error : new Error(String(error)));
                      }
                    });
                    return socket;
                  },
                }
              : {}),
          })
        : httpRequest(parsed, {
            method: "GET",
            headers: { accept: "application/json" },
          });

    const timer = setTimeout(() => {
      req.destroy();
      finish(undefined);
    }, timeoutMs);
    timer.unref();

    req.on("error", () => finish(undefined));
    req.on("response", (res) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        finish(undefined);
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 64 * 1024) {
          res.destroy();
          finish(undefined);
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const parsedJson = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          const features = Array.isArray(parsedJson.features)
            ? parsedJson.features.filter((f): f is string => typeof f === "string")
            : [];
          finish({
            protocol: typeof parsedJson.protocol === "number" ? parsedJson.protocol : undefined,
            version: typeof parsedJson.version === "string" ? parsedJson.version : undefined,
            features,
            cdnBaseUrl:
              typeof parsedJson.cdnBaseUrl === "string" ? parsedJson.cdnBaseUrl : undefined,
          });
        } catch {
          finish(undefined);
        }
      });
      res.on("error", () => finish(undefined));
    });
    req.end();
  });
}
