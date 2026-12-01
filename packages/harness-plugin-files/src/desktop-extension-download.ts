import type { LookupFunction } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  desktopExtensionHttpUrlSchema,
  isGitHubDesktopExtensionZipballUrl,
} from "@codexhost/shared-contracts";
import { Client, ProxyAgent, fetch as fetchWithDispatcher, type Dispatcher } from "undici";

const githubHeaders = {
  accept: "application/vnd.github+json",
  "user-agent": "codexhost-desktop-extensions",
};
const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 400;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export class ExtensionDownloadError extends Error {}

export class ExtensionHttpError extends ExtensionDownloadError {
  constructor(readonly status: number) {
    super(`Download returned HTTP ${status}`);
  }
}

export interface ExtensionDownloadOptions {
  signal?: AbortSignal | undefined;
  allowUrl: (url: URL) => boolean | Promise<boolean>;
  resolveAddresses?: ((url: URL) => Promise<readonly PinnedLookupAddress[]>) | undefined;
  allowContentType?: ((contentType: string | null) => boolean) | undefined;
  timeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
  retries?: number | undefined;
  retryBaseDelayMs?: number | undefined;
}

export interface PinnedLookupAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

function createPinnedLookup(addresses: readonly PinnedLookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const matching = options.family
      ? addresses.filter(({ family }) => family === options.family)
      : addresses;
    const first = matching[0];
    if (!first) {
      callback(
        Object.assign(new Error("No verified address for IP family"), { code: "ENOTFOUND" }),
        "",
        0,
      );
    } else if (options.all) {
      callback(null, [...matching]);
    } else {
      callback(null, first.address, first.family);
    }
  };
}

function matchesNoProxy(target: URL): boolean {
  const entries = process.env.no_proxy ?? process.env.NO_PROXY ?? "";
  const hostname = target.hostname.replace(/^\[(.+)\]$/u, "$1").replace(/\.$/u, "");
  const port = Number(target.port || "443");
  return entries
    .toLowerCase()
    .split(/[,\s]+/u)
    .some((entry) => {
      if (!entry) return false;
      const match = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/u.exec(entry);
      if (match && Number(match[3]) !== port) return false;
      const host = (match?.[1] ?? match?.[2] ?? entry).replace(/^\[(.+)\]$/u, "$1");
      const domain = host.replace(/^\*?\./u, "").replace(/\.$/u, "");
      return (
        host === "*" ||
        (!host.startsWith("*.") && !host.startsWith(".") && hostname === domain) ||
        hostname.endsWith(`.${domain}`)
      );
    });
}

function configuredHttpsProxy(target: URL): URL | undefined {
  if (process.env.NODE_USE_ENV_PROXY?.trim() === "0" || matchesNoProxy(target)) return undefined;
  const raw =
    process.env.https_proxy?.trim() ||
    process.env.HTTPS_PROXY?.trim() ||
    process.env.http_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.all_proxy?.trim() ||
    process.env.ALL_PROXY?.trim();
  if (!raw) return undefined;
  const proxy = URL.parse(raw.includes("://") ? raw : `http://${raw}`);
  if (!proxy || (proxy.protocol !== "http:" && proxy.protocol !== "https:")) {
    throw new ExtensionDownloadError("Invalid HTTP(S) proxy for catalog image download");
  }
  return proxy;
}

function createPinnedHttpsDispatcher(
  target: URL,
  addresses: readonly PinnedLookupAddress[],
  attempt: number,
): Dispatcher {
  if (target.protocol !== "https:" || addresses.length === 0)
    throw new ExtensionDownloadError("Unsafe download URL");
  const connect = { lookup: createPinnedLookup(addresses) };
  const proxy = configuredHttpsProxy(target);
  if (!proxy) return new Client(target.origin, { connect, autoSelectFamily: true });

  // Pin the proxy's CONNECT target as well. The inner HTTPS request keeps the original origin,
  // so its Host header, TLS SNI, and certificate verification still use the catalog hostname.
  const address = addresses[attempt % addresses.length]!;
  const ip = address.family === 6 ? `[${address.address}]` : address.address;
  const authority = `${ip}:${target.port || "443"}`;
  return new ProxyAgent({
    uri: proxy.href,
    clientFactory: (origin, options) =>
      new Client(origin, options).compose(
        (dispatch) => (request, handler) =>
          dispatch(
            { ...request, path: authority, headers: { ...request.headers, host: authority } },
            handler,
          ),
      ),
  });
}

function isRetryableDownloadError(error: unknown): boolean {
  if (error instanceof ExtensionHttpError) return RETRYABLE_HTTP_STATUSES.has(error.status);
  return !(error instanceof ExtensionDownloadError);
}

export async function raceWithSignal<T>(pending: T | Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () =>
    reject(new ExtensionDownloadError("Download aborted", { cause: signal.reason }));
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([aborted, pending]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function downloadExtensionBytes(
  url: string,
  limit: number,
  headers: Record<string, string> | undefined,
  {
    signal: callerSignal,
    allowUrl,
    resolveAddresses,
    allowContentType,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    idleTimeoutMs,
    retries = 0,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  }: ExtensionDownloadOptions,
) {
  const parsed = desktopExtensionHttpUrlSchema.safeParse(url);
  if (!parsed.success) throw new ExtensionDownloadError("Expected a credential-free HTTP(S) URL");
  const initialTarget = new URL(parsed.data);
  const requestHeaders =
    headers ?? (isGitHubDesktopExtensionZipballUrl(initialTarget) ? githubHeaders : undefined);
  const effectiveIdleMs = Math.min(idleTimeoutMs ?? timeoutMs, timeoutMs);
  const totalTimeout = AbortSignal.timeout(timeoutMs);
  const overallSignal = callerSignal ? AbortSignal.any([totalTimeout, callerSignal]) : totalTimeout;

  for (let attempt = 0; ; attempt++) {
    if (callerSignal?.aborted)
      throw new ExtensionDownloadError("Download aborted", { cause: callerSignal.reason });
    if (totalTimeout.aborted)
      throw new ExtensionDownloadError("Download timed out", { cause: totalTimeout.reason });

    const attemptController = new AbortController();
    const signal = AbortSignal.any([overallSignal, attemptController.signal]);
    let idleTimedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdle = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        attemptController.abort(new Error("Download timed out"));
      }, effectiveIdleMs);
    };
    const clearIdle = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    let dispatcher: Dispatcher | undefined;
    try {
      let target = new URL(initialTarget.href);
      let response: Response | Awaited<ReturnType<typeof fetchWithDispatcher>>;
      for (let redirects = 0; ; redirects++) {
        signal.throwIfAborted();
        if (target.username || target.password || !(await raceWithSignal(allowUrl(target), signal)))
          throw new ExtensionDownloadError("Unsafe download URL");
        signal.throwIfAborted();
        if (resolveAddresses) {
          const addresses = await raceWithSignal(resolveAddresses(target), signal);
          signal.throwIfAborted();
          dispatcher = createPinnedHttpsDispatcher(target, addresses, attempt);
        }
        resetIdle();
        const init = {
          signal,
          redirect: "manual" as const,
          ...(requestHeaders ? { headers: requestHeaders } : {}),
        };
        response = dispatcher
          ? await fetchWithDispatcher(target, { ...init, dispatcher })
          : await fetch(target.href, init);
        const location = response.headers.get("location");
        if (!location || ![301, 302, 303, 307, 308].includes(response.status)) break;
        await response.body?.cancel().catch(() => undefined);
        if (dispatcher) {
          void dispatcher.destroy().catch(() => undefined);
          dispatcher = undefined;
        }
        if (redirects >= 4) throw new ExtensionDownloadError("Too many download redirects");
        try {
          target = new URL(location, target);
        } catch {
          throw new ExtensionDownloadError("Invalid download redirect URL");
        }
      }
      const body = response.body;
      if (!response.ok || !body || Number(response.headers.get("content-length")) > limit) {
        await body?.cancel().catch(() => undefined);
        if (!response.ok) throw new ExtensionHttpError(response.status);
        throw new ExtensionDownloadError("Download is empty or exceeds the size limit");
      }
      if (allowContentType && !allowContentType(response.headers.get("content-type"))) {
        await body.cancel().catch(() => undefined);
        throw new ExtensionDownloadError("Unsupported download content type");
      }
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          resetIdle();
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) throw new ExtensionDownloadError("Download exceeds the size limit");
          chunks.push(value);
        }
      } finally {
        clearIdle();
        await reader.cancel().catch(() => undefined);
      }
      return Buffer.concat(chunks, size);
    } catch (error) {
      clearIdle();
      if (callerSignal?.aborted)
        throw new ExtensionDownloadError("Download aborted", { cause: callerSignal.reason });
      if (totalTimeout.aborted)
        throw new ExtensionDownloadError("Download timed out", { cause: totalTimeout.reason });
      if (attempt < retries && isRetryableDownloadError(error)) {
        const waitMs = retryBaseDelayMs * 2 ** attempt;
        try {
          if (waitMs > 0) await delay(waitMs, undefined, { signal: overallSignal });
        } catch (delayError) {
          if (callerSignal?.aborted)
            throw new ExtensionDownloadError("Download aborted", { cause: callerSignal.reason });
          throw new ExtensionDownloadError("Download timed out", { cause: delayError });
        }
        continue;
      }
      if (error instanceof ExtensionDownloadError) throw error;
      throw new ExtensionDownloadError(idleTimedOut ? "Download timed out" : "Download failed", {
        cause: error,
      });
    } finally {
      void dispatcher?.destroy().catch(() => undefined);
    }
  }
}
