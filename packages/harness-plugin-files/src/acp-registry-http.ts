import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { acpRegistryHttpsUrlSchema } from "@codexhost/shared-contracts";

import {
  downloadDirectDispatcher,
  downloadProxyDispatcherFor,
  downloadProxyUrlFor,
  loadDownloadUndici,
  processEnvLookup,
  resolveDownloadProxySlots,
  type ProxyEnvLookup,
} from "./download-proxy.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class AcpRegistryDownloadError extends Error {}

export class AcpRegistryHttpError extends AcpRegistryDownloadError {
  constructor(readonly status: number) {
    super(`ACP Registry download returned HTTP ${status}`);
  }
}

export interface AcpRegistryDownloadOptions {
  readonly maxBytes: number;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly allowNotModified?: boolean | undefined;
  readonly proxyEnv?: ProxyEnvLookup | undefined;
}

export type AcpRegistryDownloadResult =
  | {
      readonly notModified: true;
      readonly finalUrl: string;
      readonly etag?: string | undefined;
    }
  | {
      readonly notModified: false;
      readonly finalUrl: string;
      readonly etag?: string | undefined;
      readonly bytes: Buffer;
    };

type DownloadResponse = Pick<Response, "ok" | "status" | "headers" | "body" | "arrayBuffer">;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function extractMappedIpv4FromIpv6(normalized: string): string | undefined {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(normalized);
  if (dotted?.[1]) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(normalized);
  if (hex?.[1] && hex[2]) {
    const high = Number.parseInt(hex[1], 16);
    const low = Number.parseInt(hex[2], 16);
    return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
  }
  return undefined;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().split("%", 1)[0] ?? ip.toLowerCase();
  if (normalized === "::" || normalized === "::1" || /^0(?::0){0,7}$/u.test(normalized)) {
    return true;
  }
  const mappedV4 = extractMappedIpv4FromIpv6(normalized);
  if (mappedV4 !== undefined) return isPrivateOrReservedIpv4(mappedV4);
  if (/^::ffff:/u.test(normalized)) return true;
  const firstGroup = normalized.split(":", 1)[0] ?? "";
  if (firstGroup) {
    const value = Number.parseInt(firstGroup, 16);
    if (!Number.isNaN(value)) {
      if ((value & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
      if ((value & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((value & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
      if ((value & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
  }
  return false;
}

export function isBlockedAcpRegistryIp(address: string): boolean {
  const clean = address.replace(/^\[|\]$/gu, "").trim();
  const family = isIP(clean);
  if (family === 4) return isPrivateOrReservedIpv4(clean);
  if (family === 6) return isPrivateOrReservedIpv6(clean);
  return true;
}

export function isBlockedAcpRegistryHost(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "")
    .trim()
    .toLowerCase();
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (isIP(host) !== 0) {
    return isBlockedAcpRegistryIp(host);
  }
  // Reject numeric/hex/octal single-integer IPv4 forms (e.g. 2130706433, 0x7f000001).
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/iu.test(host)) {
    return true;
  }
  return false;
}

function assertSafeHttpsUrl(rawUrl: string, context: string): URL {
  const parsed = acpRegistryHttpsUrlSchema.safeParse(rawUrl);
  if (!parsed.success) {
    throw new AcpRegistryDownloadError(`${context}: expected a credential-free HTTPS URL`);
  }
  const url = new URL(parsed.data);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new AcpRegistryDownloadError(`${context}: expected a credential-free HTTPS URL`);
  }
  if (isBlockedAcpRegistryHost(url.hostname)) {
    throw new AcpRegistryDownloadError(
      `${context}: refusing loopback, link-local, or private network host "${url.hostname}"`,
    );
  }
  return url;
}

async function assertResolvedHostIsPublic(url: URL, context: string): Promise<void> {
  const cleanHost = url.hostname.replace(/^\[|\]$/gu, "");
  if (isIP(cleanHost) !== 0) {
    if (isBlockedAcpRegistryIp(cleanHost)) {
      throw new AcpRegistryDownloadError(
        `${context}: refusing loopback, link-local, or private network address "${cleanHost}"`,
      );
    }
    return;
  }
  let records: { address: string; family: number }[];
  try {
    records = await lookup(cleanHost, { all: true, verbatim: true });
  } catch {
    return;
  }
  for (const record of records) {
    if (isBlockedAcpRegistryIp(record.address)) {
      throw new AcpRegistryDownloadError(
        `${context}: hostname "${cleanHost}" resolved to blocked private/loopback address`,
      );
    }
  }
}

export async function downloadAcpRegistryBytes(
  url: string,
  {
    maxBytes,
    fetchImpl,
    signal: callerSignal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    headers,
    allowNotModified = false,
    proxyEnv = processEnvLookup,
  }: AcpRegistryDownloadOptions,
): Promise<AcpRegistryDownloadResult> {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new AcpRegistryDownloadError("Download maxBytes must be a positive integer");
  }
  let target = assertSafeHttpsUrl(url, "Unsafe download URL");
  const totalTimeout = AbortSignal.timeout(timeoutMs);
  const signal = callerSignal ? AbortSignal.any([totalTimeout, callerSignal]) : totalTimeout;
  const proxySlots = fetchImpl === undefined ? resolveDownloadProxySlots(proxyEnv) : undefined;

  try {
    let response: DownloadResponse;
    for (let redirects = 0; ; redirects += 1) {
      if (callerSignal?.aborted) {
        throw new AcpRegistryDownloadError("Download aborted", { cause: callerSignal.reason });
      }
      if (totalTimeout.aborted) {
        throw new AcpRegistryDownloadError("Download timed out", { cause: totalTimeout.reason });
      }
      target = assertSafeHttpsUrl(target.href, "Unsafe download URL");
      if (fetchImpl !== undefined) {
        response = await fetchImpl(target.href, {
          signal,
          redirect: "manual",
          ...(headers ? { headers } : {}),
        });
      } else {
        const proxyUrl = downloadProxyUrlFor(target, proxySlots!);
        if (proxyUrl === undefined) {
          await assertResolvedHostIsPublic(target, "Unsafe download URL");
        }
        const dispatcher = await downloadProxyDispatcherFor(proxySlots!, target);
        if (dispatcher !== undefined || proxySlots!.envProxyActive) {
          const { fetch: undiciFetch } = await loadDownloadUndici();
          response = (await undiciFetch(target.href, {
            signal,
            redirect: "manual",
            dispatcher: dispatcher ?? (await downloadDirectDispatcher()),
            ...(headers ? { headers } : {}),
          })) as unknown as DownloadResponse;
        } else {
          response = await fetch(target.href, {
            signal,
            redirect: "manual",
            ...(headers ? { headers } : {}),
          });
        }
      }
      const location = response.headers.get("location");
      if (!location || !REDIRECT_STATUSES.has(response.status)) break;
      await response.body?.cancel().catch(() => undefined);
      if (redirects >= MAX_REDIRECTS) {
        throw new AcpRegistryDownloadError("Too many download redirects");
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, target);
      } catch {
        throw new AcpRegistryDownloadError("Invalid download redirect URL");
      }
      target = assertSafeHttpsUrl(nextUrl.href, "Unsafe download redirect URL");
    }

    const etag = response.headers.get("etag") ?? undefined;
    if (allowNotModified && response.status === 304) {
      await response.body?.cancel().catch(() => undefined);
      return { notModified: true, finalUrl: target.href, ...(etag ? { etag } : {}) };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new AcpRegistryHttpError(response.status);
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new AcpRegistryDownloadError("Download exceeds the size limit");
      }
    }

    const body = response.body;
    if (body) {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let totalSize = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          totalSize += value.byteLength;
          if (totalSize > maxBytes) {
            throw new AcpRegistryDownloadError("Download exceeds the size limit");
          }
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return {
        notModified: false,
        finalUrl: target.href,
        ...(etag ? { etag } : {}),
        bytes: Buffer.concat(chunks, totalSize),
      };
    }

    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) {
      throw new AcpRegistryDownloadError("Download exceeds the size limit");
    }
    return {
      notModified: false,
      finalUrl: target.href,
      ...(etag ? { etag } : {}),
      bytes: Buffer.from(arrayBuffer),
    };
  } catch (error) {
    if (callerSignal?.aborted) {
      throw new AcpRegistryDownloadError("Download aborted", { cause: callerSignal.reason });
    }
    if (totalTimeout.aborted) {
      throw new AcpRegistryDownloadError("Download timed out", { cause: totalTimeout.reason });
    }
    if (error instanceof AcpRegistryDownloadError) throw error;
    throw new AcpRegistryDownloadError("Download failed", { cause: error });
  }
}
