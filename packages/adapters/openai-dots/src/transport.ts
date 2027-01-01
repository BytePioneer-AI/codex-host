// SPDX-License-Identifier: LGPL-3.0-only
// Zero-dependency HTTP/WS proxy tunnel and unified ChatGPT request helpers for OpenAI Dots.

import http from "node:http";
import https from "node:https";
import os from "node:os";
import type { Duplex } from "node:stream";
import tls from "node:tls";

import { OpenAiDotsError, sanitizeDotsDiagnostic } from "./errors.js";

export const DEFAULT_CHATGPT_ORIGIN = "https://chatgpt.com";
export const DOTS_ORIGINATOR = "codex_cli_rs";

const MAX_RETRY_AFTER_MS = 15 * 60_000;
const MIN_RETRY_AFTER_MS = 1_000;

export type DotsFetch = typeof fetch;

function formatOsPlatform(): string {
  if (process.platform === "darwin") return `Mac OS ${os.release()}`;
  if (process.platform === "win32") return `Windows ${os.release()}`;
  return `Linux ${os.release()}`;
}

export function buildDotsUserAgent(): string {
  return `${DOTS_ORIGINATOR}/0.0.0 (${formatOsPlatform()}; ${process.arch}) codexhost`;
}

export function buildDotsHeaders(input: {
  readonly accessToken: string;
  readonly accountId: string;
  readonly origin?: string | undefined;
  readonly contentType?: string | undefined;
}): Record<string, string> {
  return {
    Authorization: `Bearer ${input.accessToken}`,
    "ChatGPT-Account-Id": input.accountId,
    originator: DOTS_ORIGINATOR,
    "User-Agent": buildDotsUserAgent(),
    Origin: input.origin ?? DEFAULT_CHATGPT_ORIGIN,
    Accept: "application/json",
    ...(input.contentType ? { "Content-Type": input.contentType } : {}),
  };
}

export function isProxyBypassed(hostname: string, noProxyRaw: string | undefined): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (!noProxyRaw?.trim()) return false;
  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const entryHost = entry.replace(/:\d+$/u, "").replace(/^\./u, "");
    if (!entryHost) continue;
    if (host === entryHost || host.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

class HttpConnectTunnelAgent extends https.Agent {
  readonly #proxy: URL;

  constructor(proxy: URL) {
    super();
    this.#proxy = proxy;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const targetHost = String(options.host ?? options.hostname ?? "");
    const targetPort = Number(options.port) || 443;
    const authority = `${targetHost}:${targetPort}`;
    const headers: Record<string, string> = { Host: authority };
    if (this.#proxy.username || this.#proxy.password) {
      const credentials = `${decodeURIComponent(this.#proxy.username)}:${decodeURIComponent(this.#proxy.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(credentials).toString("base64")}`;
    }
    const requester = this.#proxy.protocol === "https:" ? https.request : http.request;
    const defaultProxyPort = this.#proxy.protocol === "https:" ? 443 : 80;
    const req = requester({
      host: this.#proxy.hostname,
      port: Number(this.#proxy.port) || defaultProxyPort,
      method: "CONNECT",
      path: authority,
      headers,
    });
    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        callback?.(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode ?? 0}`), socket);
        return;
      }
      const servername =
        typeof options.servername === "string" && options.servername
          ? options.servername
          : targetHost;
      const tlsSocket = tls.connect({ socket, servername });
      callback?.(null, tlsSocket);
    });
    req.once("error", (error) => {
      callback?.(error, undefined as unknown as Duplex);
    });
    req.end();
    return undefined;
  }
}

export function resolveProxyUrl(
  targetUrl: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): URL | undefined {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (isProxyBypassed(parsedTarget.hostname, env.NO_PROXY ?? env.no_proxy)) return undefined;
  const isSecure = parsedTarget.protocol === "wss:" || parsedTarget.protocol === "https:";
  const proxyRaw = (
    isSecure
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? "")
      : (env.HTTP_PROXY ?? env.http_proxy ?? "")
  ).trim();
  if (!proxyRaw) return undefined;
  try {
    const parsedProxy = new URL(proxyRaw);
    if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") return undefined;
    return parsedProxy;
  } catch {
    return undefined;
  }
}

/**
 * Returns a zero-dependency HTTP CONNECT tunnel agent for `wss:` / `https:` targets when
 * `HTTPS_PROXY` / `HTTP_PROXY` is configured and not bypassed by `NO_PROXY` or loopback.
 */
export function createWebSocketProxyAgent(
  targetUrl: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): https.Agent | undefined {
  let parsedTarget: URL;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (parsedTarget.protocol !== "wss:" && parsedTarget.protocol !== "https:") return undefined;
  const proxy = resolveProxyUrl(targetUrl, env);
  return proxy ? new HttpConnectTunnelAgent(proxy) : undefined;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.ceil(seconds * 1_000)));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  const delta = timestamp - nowMs;
  if (delta <= 0) return MIN_RETRY_AFTER_MS;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.ceil(delta)));
}

export function isCloudflareChallengeResponse(
  status: number,
  contentType: string | null | undefined,
  bodyText: string,
): boolean {
  const ct = (contentType ?? "").toLowerCase();
  const sample = bodyText.slice(0, 4_096).toLowerCase();
  const looksHtml =
    ct.includes("text/html") ||
    sample.trimStart().startsWith("<!doctype html") ||
    sample.trimStart().startsWith("<html");
  if (!looksHtml) return false;
  if (
    sample.includes("cloudflare") ||
    sample.includes("cf-browser-verification") ||
    sample.includes("__cf_chl_") ||
    sample.includes("just a moment") ||
    sample.includes("challenge-platform")
  ) {
    return true;
  }
  return status === 403 || status === 503 || status === 200;
}

export interface DotsHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export interface DotsHttpRequestInput {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchImpl?: DotsFetch | undefined;
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly secrets?: readonly (string | undefined)[] | undefined;
}

function normalizeResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function normalizeNodeHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
    else if (Array.isArray(value)) out[key.toLowerCase()] = value.join(", ");
  }
  return out;
}

function requestViaHttpsTunnel(
  input: DotsHttpRequestInput,
  agent: https.Agent,
  timeoutMs: number,
): Promise<DotsHttpResponse> {
  return new Promise<DotsHttpResponse>((resolve, reject) => {
    const parsed = new URL(input.url);
    let settled = false;
    const finish = (err?: Error, res?: DotsHttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve(res!);
    };

    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: input.method,
        headers: input.headers,
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.once("end", () => {
          finish(undefined, {
            status: res.statusCode ?? 0,
            headers: normalizeNodeHeaders(res.headers),
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.once("error", (error) => {
          finish(
            new OpenAiDotsError(
              sanitizeDotsDiagnostic(`HTTP response failed: ${error.message}`, input.secrets),
              "network",
              { cause: error },
            ),
          );
        });
      },
    );

    const onAbort = () => {
      req.destroy();
      finish(new OpenAiDotsError("HTTP request aborted", "closed", { retryable: false }));
    };

    const timer = setTimeout(() => {
      req.destroy();
      finish(new OpenAiDotsError(`HTTP request timed out after ${timeoutMs}ms`, "timeout"));
    }, timeoutMs);
    timer.unref?.();

    if (input.signal?.aborted) {
      onAbort();
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });

    req.once("error", (error) => {
      finish(
        new OpenAiDotsError(
          sanitizeDotsDiagnostic(`HTTP request failed: ${error.message}`, input.secrets),
          "network",
          { cause: error },
        ),
      );
    });

    if (input.body !== undefined) {
      req.write(input.body);
    }
    req.end();
  });
}

/**
 * Executes a bounded HTTP request compatible with both custom `fetchImpl` (tests) and
 * environment proxies (`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`) without extra dependencies.
 */
export async function dotsHttpRequest(input: DotsHttpRequestInput): Promise<DotsHttpResponse> {
  const timeoutMs = input.timeoutMs ?? 15_000;
  const env = input.environment ?? process.env;

  if (!input.fetchImpl) {
    const tunnelAgent = createWebSocketProxyAgent(input.url, env);
    if (tunnelAgent) {
      return requestViaHttpsTunnel(input, tunnelAgent, timeoutMs);
    }
  }

  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Timed out", "TimeoutError"));
  }, timeoutMs);
  timer.unref?.();

  const onParentAbort = () => {
    controller.abort(input.signal?.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (input.signal?.aborted) {
    clearTimeout(timer);
    throw new OpenAiDotsError("HTTP request aborted", "closed", { retryable: false });
  }
  input.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const response = await fetchImpl(input.url, {
      method: input.method,
      headers: input.headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
      redirect: "manual",
      signal: controller.signal,
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: normalizeResponseHeaders(response.headers),
      text,
    };
  } catch (error) {
    if (input.signal?.aborted) {
      throw new OpenAiDotsError("HTTP request aborted", "closed", {
        retryable: false,
        cause: error,
      });
    }
    const isTimeout =
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.name === "AbortError" ||
        /timed?\s*out/iu.test(error.message));
    const msg = error instanceof Error ? error.message : String(error);
    throw new OpenAiDotsError(
      sanitizeDotsDiagnostic(
        isTimeout ? `HTTP request timed out after ${timeoutMs}ms` : `HTTP request failed: ${msg}`,
        input.secrets,
      ),
      isTimeout ? "timeout" : "network",
      { cause: error },
    );
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}
