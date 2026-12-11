/**
 * Relay v2 Fixed-Origin Service Worker.
 *
 * Bridges same-origin browser requests to the active page's E2EE Mux session
 * over a MessageChannel:
 *  - `/api/*`, `/plugins/events`, `/__codexhost_app_index__`, and
 *    `/__codexhost_asset_integrity__`: always routed over the E2EE HTTP Mux tunnel.
 *  - Content-hashed `/assets/*` and rev-pinned `/plugins/*`: cached across version
 *    bumps and multi-host switches in a bounded Content-Addressed Storage (CAS)
 *    cache (`codexhost-v2-cas-v1`, <= 200 entries with LRU eviction).
 *  - Direct static / CDN acceleration: for hashed `/assets/*` where `cdnBaseUrl`
 *    (or same-origin static mirror) is configured AND an E2EE-authenticated
 *    `sha256-...` SRI digest exists, fetches directly over HTTPS, verifies
 *    `crypto.subtle.digest("SHA-256", bytes)` strictly, and transparently falls
 *    back to the E2EE tunnel on any mismatch, 404, or network error.
 *  - Large (> 32 KiB) and event-stream responses stream incrementally through
 *    `ReadableStream` (with streaming `DecompressionStream("gzip")` when gzipped).
 */

const CAS_CACHE_NAME = "codexhost-v2-cas-v1";
const LEGACY_CACHE_PREFIX = "codexhost-v2-assets-";
const MAX_CAS_ENTRIES = 200;
const SHELL_PATHS = new Set(["/sw.js", "/boot.js", "/crypto.js", "/mux.js", "/styles.css"]);
const SUPPORTS_GZIP_DECOMPRESS = typeof DecompressionStream === "function";
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
]);
const REQUEST_HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

let tunnelPort = null;
let appVersion = "";
let cdnBaseUrl = "";
let nextReqId = 1;
const assetIntegrity = new Map();
const casAccessOrder = new Map();
const pendingRequests = new Map();
const activeStreams = new Map();
const tunnelWaiters = [];

function resolveTunnelWaiters() {
  const waiters = tunnelWaiters.splice(0);
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.resolve(tunnelPort);
  }
}

function waitForTunnelPort(timeoutMs = 2000) {
  if (tunnelPort) return Promise.resolve(tunnelPort);
  return new Promise((resolve) => {
    const entry = { resolve, timer: null };
    entry.timer = setTimeout(() => {
      const idx = tunnelWaiters.indexOf(entry);
      if (idx >= 0) tunnelWaiters.splice(idx, 1);
      resolve(tunnelPort);
    }, timeoutMs);
    tunnelWaiters.push(entry);
  });
}

function normalizeCdnBaseUrl(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\/+$/, "");
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function constantTimeEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function parseSha256Sri(integrity) {
  if (typeof integrity !== "string") return null;
  for (const token of integrity.trim().split(/\s+/)) {
    if (!token.startsWith("sha256-")) continue;
    const raw = token.slice(7);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) continue;
    try {
      const decoded = base64ToBytes(raw);
      if (decoded.byteLength === 32) {
        return `sha256-${bytesToBase64(decoded)}`;
      }
    } catch {
      // Ignore malformed base64.
    }
  }
  return null;
}

function applyIntegrityMap(rawMap, replace = false) {
  if (replace) {
    assetIntegrity.clear();
  }
  if (!rawMap || typeof rawMap !== "object") return;
  for (const [rawPath, rawSri] of Object.entries(rawMap)) {
    if (typeof rawPath !== "string" || !rawPath.startsWith("/")) continue;
    const sri = parseSha256Sri(rawSri);
    if (sri) {
      assetIntegrity.set(rawPath, sri);
    }
  }
}

async function verifySha256Sri(arrayBuffer, expectedSri) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return false;
  const normalized = parseSha256Sri(expectedSri);
  if (!normalized) return false;
  const expectedBytes = base64ToBytes(normalized.slice(7));
  const actualDigest = new Uint8Array(await subtle.digest("SHA-256", arrayBuffer));
  return constantTimeEqual(actualDigest, expectedBytes);
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.all([self.clients.claim(), pruneLegacyCaches()]));
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;

  if (data.type === "BIND_TUNNEL" && event.ports && event.ports[0]) {
    if (tunnelPort) {
      failPending(new Error("Tunnel rebound"));
      try {
        tunnelPort.close();
      } catch {
        // ignore
      }
    }
    tunnelPort = event.ports[0];
    appVersion = typeof data.appVersion === "string" ? data.appVersion : "unknown";
    cdnBaseUrl = normalizeCdnBaseUrl(data.cdnBaseUrl);
    applyIntegrityMap(data.assetIntegrity, true);

    tunnelPort.onmessage = (portEvent) => {
      const msg = portEvent.data;
      if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;

      if (msg.type === "RES_STREAM_HEAD") {
        const pending = pendingRequests.get(msg.id);
        if (!pending) return;
        pendingRequests.delete(msg.id);
        const id = msg.id;
        const stream = new ReadableStream({
          start(controller) {
            activeStreams.set(id, controller);
          },
          cancel() {
            activeStreams.delete(id);
            if (tunnelPort) {
              try {
                tunnelPort.postMessage({ type: "HTTP_ABORT", id });
              } catch {
                // ignore
              }
            }
          },
        });
        pending.resolve({
          streaming: true,
          status: msg.status,
          headers: msg.headers,
          stream,
        });
        return;
      }

      if (msg.type === "RES_STREAM_CHUNK") {
        const controller = activeStreams.get(msg.id);
        if (controller && msg.chunk) {
          try {
            controller.enqueue(new Uint8Array(msg.chunk));
          } catch {
            activeStreams.delete(msg.id);
          }
        }
        return;
      }

      if (msg.type === "RES_STREAM_END") {
        const controller = activeStreams.get(msg.id);
        if (controller) {
          activeStreams.delete(msg.id);
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
        return;
      }

      if (msg.type === "RES_STREAM_ERR") {
        const controller = activeStreams.get(msg.id);
        if (controller) {
          activeStreams.delete(msg.id);
          try {
            controller.error(new Error(msg.error || "Tunnel stream failed"));
          } catch {
            // ignore
          }
        }
        return;
      }

      const pending = pendingRequests.get(msg.id);
      if (!pending) return;
      pendingRequests.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg);
      } else {
        pending.reject(new Error(msg.error || "Tunnel request failed"));
      }
    };
    tunnelPort.start();
    resolveTunnelWaiters();

    event.waitUntil(pruneLegacyCaches());
    if (event.source && typeof event.source.postMessage === "function") {
      event.source.postMessage({ type: "TUNNEL_BOUND", appVersion, cdnBaseUrl });
    }
    return;
  }

  if (data.type === "SET_INTEGRITY") {
    applyIntegrityMap(data.assetIntegrity, false);
    if (typeof data.cdnBaseUrl === "string" && data.cdnBaseUrl.trim()) {
      cdnBaseUrl = normalizeCdnBaseUrl(data.cdnBaseUrl);
    }
    if (event.source && typeof event.source.postMessage === "function") {
      event.source.postMessage({ type: "INTEGRITY_UPDATED", count: assetIntegrity.size });
    }
    return;
  }

  if (data.type === "SET_CDN_BASE_URL") {
    const next = normalizeCdnBaseUrl(data.cdnBaseUrl);
    if (next) {
      cdnBaseUrl = next;
    }
    return;
  }

  if (data.type === "UNBIND_TUNNEL") {
    failPending(new Error("Tunnel disconnected"));
    if (tunnelPort) {
      try {
        tunnelPort.close();
      } catch {
        // ignore
      }
      tunnelPort = null;
    }
    appVersion = "";
    cdnBaseUrl = "";
    assetIntegrity.clear();
  }
});

function failPending(err) {
  for (const [, entry] of pendingRequests) {
    entry.reject(err);
  }
  pendingRequests.clear();
  for (const [, controller] of activeStreams) {
    try {
      controller.error(err);
    } catch {
      // ignore
    }
  }
  activeStreams.clear();
}

async function pruneLegacyCaches() {
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((name) => name.startsWith(LEGACY_CACHE_PREFIX))
        .map((name) => caches.delete(name)),
    );
  } catch {
    // Legacy cache cleanup is best-effort.
  }
}

function touchCasEntry(keyUrl) {
  casAccessOrder.delete(keyUrl);
  casAccessOrder.set(keyUrl, Date.now());
}

async function putCasEntry(cache, cacheKey, response) {
  const keyUrl = cacheKey.url;
  await cache.put(cacheKey, response);
  touchCasEntry(keyUrl);
  const existingKeys = await cache.keys();
  if (existingKeys.length <= MAX_CAS_ENTRIES) return;
  const excess = existingKeys.length - MAX_CAS_ENTRIES;
  // Evict least-recently-used entries (entries never touched in this SW lifetime have rank 0).
  const ranked = existingKeys
    .map((req, index) => ({
      req,
      touched: casAccessOrder.get(req.url) ?? 0,
      index,
    }))
    .sort((a, b) => a.touched - b.touched || a.index - b.index);
  for (let i = 0; i < excess; i += 1) {
    const victim = ranked[i].req;
    casAccessOrder.delete(victim.url);
    await cache.delete(victim);
  }
}

function isCasEligiblePath(url) {
  if (url.pathname.startsWith("/assets/")) return true;
  if (url.pathname.startsWith("/plugins/") && Boolean(url.searchParams.get("rev"))) return true;
  return false;
}

function isDynamicPath(pathname) {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/plugins/events" ||
    pathname === "/__codexhost_shell_events__"
  );
}

function getHeaderIgnoreCase(rawHeaders, name) {
  if (!rawHeaders || typeof rawHeaders !== "object") return "";
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) return String(value[0] ?? "");
      return value == null ? "" : String(value);
    }
  }
  return "";
}

function isGzipEncoded(rawHeaders) {
  return getHeaderIgnoreCase(rawHeaders, "content-encoding").trim().toLowerCase() === "gzip";
}

async function maybeDecompressGzip(bodyBuf, rawHeaders) {
  if (!SUPPORTS_GZIP_DECOMPRESS || !bodyBuf || bodyBuf.byteLength === 0) {
    return bodyBuf;
  }
  if (!isGzipEncoded(rawHeaders)) {
    return bodyBuf;
  }
  const stream = new Blob([bodyBuf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).arrayBuffer();
}

function buildSanitizedHeaders(rawHeaders, extra = {}) {
  const headers = new Headers();
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          headers.append(key, String(item));
        }
      } else if (value !== undefined && value !== null) {
        headers.set(key, String(value));
      }
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    headers.set(key, value);
  }
  return headers;
}

async function requestTunnelRebind(clientId) {
  try {
    if (clientId) {
      const client = await self.clients.get(clientId);
      if (client) {
        client.postMessage({ type: "SW_NEED_BIND" });
        return;
      }
    }
    const allClients = await self.clients.matchAll({ type: "window" });
    for (const client of allClients) {
      client.postMessage({ type: "SW_NEED_BIND" });
    }
  } catch {
    // Best-effort rebind hint after idle SW restart.
  }
}

async function fetchViaTunnel(request, overridePath = null, clientId = "") {
  if (!tunnelPort) {
    void requestTunnelRebind(clientId);
    await waitForTunnelPort(2000);
  }
  if (!tunnelPort) {
    return new Response("Remote host tunnel is not connected.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const url = new URL(request.url);
  const path = overridePath || `${url.pathname}${url.search}`;
  const reqHeaders = {};
  request.headers.forEach((value, key) => {
    if (!REQUEST_HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      reqHeaders[key] = value;
    }
  });
  const isEventStreamReq =
    getHeaderIgnoreCase(reqHeaders, "accept").toLowerCase().includes("text/event-stream") ||
    url.pathname.endsWith("/events");
  if (
    SUPPORTS_GZIP_DECOMPRESS &&
    !isEventStreamReq &&
    !getHeaderIgnoreCase(reqHeaders, "accept-encoding") &&
    !getHeaderIgnoreCase(reqHeaders, "range")
  ) {
    reqHeaders["accept-encoding"] = "gzip";
  }

  let bodyBuf = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    bodyBuf = await request.arrayBuffer();
    if (bodyBuf.byteLength > 0) {
      reqHeaders["content-length"] = String(bodyBuf.byteLength);
    } else {
      bodyBuf = null;
    }
  }

  const id = nextReqId++;
  const signal = request.signal;
  const reply = await new Promise((resolve, reject) => {
    const onAbort = () => {
      if (pendingRequests.delete(id)) {
        if (tunnelPort) {
          try {
            tunnelPort.postMessage({ type: "HTTP_ABORT", id });
          } catch {
            // ignore
          }
        }
        reject(new DOMException("Aborted", "AbortError"));
      }
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    pendingRequests.set(id, {
      resolve(val) {
        cleanup();
        resolve(val);
      },
      reject(err) {
        cleanup();
        reject(err);
      },
    });
    const msg = {
      type: "HTTP_REQ",
      id,
      method: request.method,
      path,
      headers: reqHeaders,
      body: bodyBuf,
    };
    if (bodyBuf) {
      tunnelPort.postMessage(msg, [bodyBuf]);
    } else {
      tunnelPort.postMessage(msg);
    }
  });

  const status = typeof reply.status === "number" ? reply.status : 502;
  const headers = buildSanitizedHeaders(reply.headers, {
    "x-codexhost-asset-source": "tunnel",
  });
  if (reply.streaming && reply.stream) {
    let bodyStream = NULL_BODY_STATUSES.has(status) ? null : reply.stream;
    if (bodyStream && isGzipEncoded(reply.headers) && SUPPORTS_GZIP_DECOMPRESS) {
      bodyStream = bodyStream.pipeThrough(new DecompressionStream("gzip"));
    }
    return new Response(bodyStream, { status, headers });
  }
  const body = NULL_BODY_STATUSES.has(status)
    ? null
    : (await maybeDecompressGzip(reply.body, reply.headers)) || new ArrayBuffer(0);
  return new Response(body, { status, headers });
}

function buildDirectAssetUrl(pathname) {
  if (!cdnBaseUrl) return null;
  try {
    const resolvedBase = new URL(cdnBaseUrl, self.location.origin).toString().replace(/\/+$/, "");
    const versionPrefix = appVersion ? `/${encodeURIComponent(appVersion)}` : "";
    const directUrl = `${resolvedBase}${versionPrefix}${pathname}`;
    const parsed = new URL(directUrl, self.location.origin);
    return {
      url: parsed.toString(),
      sameOrigin: parsed.origin === self.location.origin,
    };
  } catch {
    return null;
  }
}

async function fetchStaticAsset(request, targetPath, options = {}) {
  const parsedTarget = new URL(targetPath, self.location.origin);
  const isGet = request.method === "GET";
  const casEligible = isGet && isCasEligiblePath(parsedTarget);
  const allowDirect =
    isGet && options.allowDirect !== false && parsedTarget.pathname.startsWith("/assets/");
  const cacheKey = new Request(parsedTarget.toString(), { method: "GET" });

  let cache = null;
  if (casEligible) {
    try {
      cache = await caches.open(CAS_CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached) {
        touchCasEntry(cacheKey.url);
        return cached;
      }
    } catch {
      cache = null;
    }
  }

  // 1. Try SRI-verified direct HTTPS fetch when CDN / static mirror is configured
  //    AND an E2EE-authenticated SHA-256 digest exists for this path.
  const expectedSri = allowDirect ? assetIntegrity.get(parsedTarget.pathname) : null;
  const directTarget = expectedSri ? buildDirectAssetUrl(parsedTarget.pathname) : null;
  if (directTarget && expectedSri) {
    try {
      const directRes = await fetch(directTarget.url, {
        mode: directTarget.sameOrigin ? "same-origin" : "cors",
        credentials: "omit",
        cache: "force-cache",
      });
      if (directRes.ok) {
        const buf = await directRes.arrayBuffer();
        const verified = await verifySha256Sri(buf, expectedSri);
        if (verified) {
          const headers = new Headers();
          const contentType = directRes.headers.get("content-type");
          if (contentType) headers.set("content-type", contentType);
          const cacheControl = directRes.headers.get("cache-control");
          if (cacheControl) headers.set("cache-control", cacheControl);
          headers.set("x-codexhost-asset-source", "cdn");
          headers.set("x-codexhost-sri-verified", "sha256");

          const cleanRes = new Response(buf, { status: directRes.status, headers });
          if (cache && directRes.status === 200) {
            putCasEntry(cache, cacheKey, cleanRes.clone()).catch(() => {});
          }
          return cleanRes;
        }
        console.warn(
          "[relay-v2 sw] SHA-256 SRI mismatch on direct asset fetch; falling back to E2EE tunnel:",
          parsedTarget.pathname,
        );
      }
      // Non-OK (e.g. 404) or SRI mismatch falls through transparently to E2EE tunnel.
    } catch {
      // Network or CORS error falls through transparently to E2EE tunnel.
    }
  }

  // 2. Fallback to E2EE HTTP Mux tunnel from the user's computer.
  const tunnelRes = await fetchViaTunnel(request, targetPath);
  if (isGet && tunnelRes.status === 200) {
    const cacheControl = (tunnelRes.headers.get("cache-control") || "").toLowerCase();
    const shouldCache =
      !cacheControl.includes("no-store") && (casEligible || cacheControl.includes("immutable"));
    if (shouldCache) {
      try {
        const targetCache = cache || (await caches.open(CAS_CACHE_NAME));
        putCasEntry(targetCache, cacheKey, tunnelRes.clone()).catch(() => {});
      } catch {
        // Cache write is best-effort.
      }
    }
  }
  return tunnelRes;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Always let shell bootstrap files and top-level navigations load from fixed origin.
  if (SHELL_PATHS.has(url.pathname)) {
    return;
  }
  if (
    event.request.mode === "navigate" &&
    (url.pathname === "/" || url.pathname === "/index.html")
  ) {
    return;
  }

  // Before a tunnel is bound, allow dynamic /api/* calls to briefly await SW handoff
  // after a controllerchange; other paths fall back to normal origin fetches.
  if (!tunnelPort) {
    if (isDynamicPath(url.pathname)) {
      event.respondWith(
        fetchViaTunnel(event.request, null, event.clientId).catch(
          (err) =>
            new Response(JSON.stringify({ error: err.message || "Tunnel unavailable" }), {
              status: 503,
              headers: { "content-type": "application/json; charset=utf-8" },
            }),
        ),
      );
    }
    return;
  }

  // Root-of-trust internal paths used by boot.js always traverse the E2EE tunnel uncached.
  if (url.pathname === "/__codexhost_app_index__") {
    event.respondWith(fetchViaTunnel(event.request, "/index.html"));
    return;
  }
  if (url.pathname === "/__codexhost_asset_integrity__") {
    event.respondWith(fetchViaTunnel(event.request, "/__codexhost_asset_integrity__"));
    return;
  }

  // Dynamic endpoints always traverse the E2EE tunnel without caching.
  if (isDynamicPath(url.pathname)) {
    event.respondWith(
      fetchViaTunnel(event.request).catch(
        (err) =>
          new Response(JSON.stringify({ error: err.message || "Tunnel unavailable" }), {
            status: 503,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
      ),
    );
    return;
  }

  // Non-GET/HEAD requests always go over the E2EE tunnel.
  if (event.request.method !== "GET" && event.request.method !== "HEAD") {
    event.respondWith(
      fetchViaTunnel(event.request, null, event.clientId).catch(
        (err) =>
          new Response(JSON.stringify({ error: err.message || "Tunnel unavailable" }), {
            status: 503,
            headers: { "content-type": "application/json; charset=utf-8" },
          }),
      ),
    );
    return;
  }

  // Static assets & rev-pinned plugin bundles: CAS -> SRI-verified direct HTTPS -> E2EE tunnel.
  const targetPath = `${url.pathname}${url.search}`;
  const isPluginBundle = url.pathname.startsWith("/plugins/");
  event.respondWith(
    fetchStaticAsset(event.request, targetPath, {
      allowDirect: !isPluginBundle,
    }).catch(
      (err) =>
        new Response(err.message || "Asset unavailable", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    ),
  );
});
