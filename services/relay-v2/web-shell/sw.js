/**
 * Relay v2 Fixed-Origin Service Worker.
 *
 * Bridges same-origin browser requests to each tab's E2EE Mux session over an
 * isolated per-clientId MessageChannel:
 *  - `/api/*`, `/plugins/events`, `/plugins/shell-events`,
 *    `/__codexhost_app_index__`, and `/__codexhost_asset_integrity__`: always
 *    routed over the requesting client's E2EE HTTP Mux tunnel.
 *  - Content-hashed `/assets/*`, `/preview/*`, SRI-pinned `/codexhost-settings.js`,
 *    and rev-pinned `/plugins/*`: cached across version bumps and multi-host
 *    switches in a bounded Content-Addressed Storage (CAS) cache
 *    (`codexhost-v2-cas-v1`, <= 200 entries with LRU eviction).
 *  - Direct static / CDN acceleration: for `/assets/*`, `/preview/*`, and
 *    `/codexhost-settings.js` where `cdnBaseUrl` is configured AND an
 *    E2EE-authenticated `sha256-...` SRI digest exists, fetches directly over
 *    HTTPS, verifies `crypto.subtle.digest("SHA-256", bytes)` strictly, and
 *    transparently falls back to the E2EE tunnel on any mismatch, 404, or error.
 *  - Large (> 32 KiB) and event-stream responses stream incrementally through
 *    `ReadableStream` (with streaming `DecompressionStream("gzip")` when gzipped).
 *  - Web Push (`push` & `notificationclick`) notifications display and focus/open
 *    the matching window cleanly.
 */

const CAS_CACHE_NAME = "codexhost-v2-cas-v1";
const HOST_MEDIA_CACHE_NAME = "codexhost-v2-media-v1";
const LEGACY_CACHE_PREFIX = "codexhost-v2-assets-";
const MAX_CAS_ENTRIES = 200;
const MAX_HOST_MEDIA_ENTRIES = 200;
const DEFAULT_MEDIA_MAX_AGE_SECONDS = 300;
const DEFAULT_MEDIA_SWR_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_REBIND_TIMEOUT_MS = 5000;
const DEFAULT_PENDING_HEAD_TIMEOUT_MS = 30_000;
const RETRYABLE_READONLY_POST_PATHS = new Set([
  "/api/session/list",
  "/api/session/page",
  "/api/session/projections",
  "/api/session/modelCatalog",
  "/api/commands/list",
  "/api/skills/list",
  "/api/codexhost/skills/list",
  "/api/codexhost/groups/list",
  "/api/codexhost/roles/list",
  "/api/codexhost/schedules/list",
  "/api/codexhost/relatedThreads/list",
  "/api/codexhost/uiExtensions/list",
  "/api/settings/describe",
  "/api/codexhost/preferences/get",
  "/api/codexhost/display-settings/get",
]);
const SHELL_PATHS = new Set([
  "/",
  "/index.html",
  "/sw.js",
  "/boot.js",
  "/crypto.js",
  "/mux.js",
  "/native-transport.js",
  "/push-routing.js",
  "/qr.js",
  "/styles.css",
  "/cove-otter-day.webp",
  "/cove-otter-night.webp",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
  "/apple-touch-icon-180x180.png",
  "/apple-touch-icon-180x180-precomposed.png",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/favicon.svg",
  "/favicon-dark.svg",
  "/favicon.ico",
]);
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

// Per-clientId tunnel registry: Map<clientId, ClientTunnelEntry>
const clientTunnels = new Map();
// Pending SW_NEED_BIND waiters keyed by clientId: Map<clientId, Array<{ resolve, timer }>>
const clientTunnelWaiters = new Map();
// Clients that already have an in-flight SW_NEED_BIND request awaiting BIND_TUNNEL.
const pendingRebindClients = new Set();
const casAccessOrder = new Map();
const hostMediaAccessOrder = new Map();

function createTunnelReboundError() {
  const err = new Error("Tunnel rebound");
  err.code = "TUNNEL_REBOUND";
  return err;
}

function getRebindTimeoutMs() {
  return typeof self.__CODEXHOST_SW_REBIND_TIMEOUT_MS__ === "number" &&
    self.__CODEXHOST_SW_REBIND_TIMEOUT_MS__ > 0
    ? self.__CODEXHOST_SW_REBIND_TIMEOUT_MS__
    : DEFAULT_REBIND_TIMEOUT_MS;
}

function getPendingHeadTimeoutMs() {
  return typeof self.__CODEXHOST_SW_HEAD_TIMEOUT_MS__ === "number" &&
    self.__CODEXHOST_SW_HEAD_TIMEOUT_MS__ > 0
    ? self.__CODEXHOST_SW_HEAD_TIMEOUT_MS__
    : DEFAULT_PENDING_HEAD_TIMEOUT_MS;
}

function resolveTunnelWaiters(clientId, entry) {
  pendingRebindClients.delete(clientId);
  const waiters = clientTunnelWaiters.get(clientId);
  if (!waiters || waiters.length === 0) return;
  clientTunnelWaiters.delete(clientId);
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.resolve(entry);
  }
}

function waitForTunnelPort(clientId, timeoutMs = getRebindTimeoutMs()) {
  if (!clientId) return Promise.resolve(null);
  const existing = clientTunnels.get(clientId);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve) => {
    let list = clientTunnelWaiters.get(clientId);
    if (!list) {
      list = [];
      clientTunnelWaiters.set(clientId, list);
    }
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const current = clientTunnelWaiters.get(clientId);
      if (current) {
        const idx = current.indexOf(waiter);
        if (idx >= 0) current.splice(idx, 1);
        if (current.length === 0) {
          clientTunnelWaiters.delete(clientId);
          pendingRebindClients.delete(clientId);
        }
      }
      resolve(clientTunnels.get(clientId) || null);
    }, timeoutMs);
    list.push(waiter);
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

function applyIntegrityMap(targetMap, rawMap, replace = false) {
  if (replace) {
    targetMap.clear();
  }
  if (!rawMap || typeof rawMap !== "object") return;
  for (const [rawPath, rawSri] of Object.entries(rawMap)) {
    if (typeof rawPath !== "string" || !rawPath.startsWith("/")) continue;
    const sri = parseSha256Sri(rawSri);
    if (sri) {
      targetMap.set(rawPath, sri);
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

function failEntryPending(entry, err) {
  for (const [, pending] of entry.pendingRequests) {
    pending.reject(err);
  }
  entry.pendingRequests.clear();
  for (const [, controller] of entry.activeStreams) {
    try {
      controller.error(err);
    } catch {
      // ignore
    }
  }
  entry.activeStreams.clear();
}

function destroyClientTunnel(clientId, err, expectedEntry = null) {
  const entry = clientTunnels.get(clientId);
  if (!entry) return;
  if (expectedEntry && entry !== expectedEntry) return;
  clientTunnels.delete(clientId);
  failEntryPending(entry, err);
  try {
    entry.port.onmessage = null;
    entry.port.close();
  } catch {
    // ignore
  }
}

async function pruneDeadClientTunnels() {
  if (!self.clients || typeof self.clients.get !== "function" || clientTunnels.size === 0) {
    return;
  }
  const checks = [];
  for (const [cid, entry] of clientTunnels.entries()) {
    checks.push(
      Promise.resolve(self.clients.get(cid))
        .then((client) => {
          if (!client) {
            destroyClientTunnel(cid, new Error("Client tab closed"), entry);
          }
        })
        .catch(() => {
          // Best-effort client liveness check.
        }),
    );
  }
  await Promise.all(checks);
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

  if (data.type === "codexhost/clear-shell-cache") {
    casAccessOrder.clear();
    hostMediaAccessOrder.clear();
    const task = Promise.all([
      caches.delete(CAS_CACHE_NAME).catch(() => false),
      caches.delete(HOST_MEDIA_CACHE_NAME).catch(() => false),
    ]);
    if (typeof event.waitUntil === "function") {
      event.waitUntil(task);
    }
    return;
  }

  const clientId = event.source && typeof event.source.id === "string" ? event.source.id : "";
  if (!clientId) return;

  if (data.type === "BIND_TUNNEL" && event.ports && event.ports[0]) {
    pendingRebindClients.delete(clientId);
    if (clientTunnels.has(clientId)) {
      destroyClientTunnel(clientId, createTunnelReboundError());
    }

    const port = event.ports[0];
    const entry = {
      clientId,
      port,
      hostId: typeof data.hostId === "string" ? data.hostId : "",
      appVersion: typeof data.appVersion === "string" ? data.appVersion : "unknown",
      cdnBaseUrl: normalizeCdnBaseUrl(data.cdnBaseUrl),
      assetIntegrity: new Map(),
      pendingRequests: new Map(),
      activeStreams: new Map(),
      inFlightMediaFetches: new Map(),
      inFlightMediaRevalidations: new Set(),
      lastActivityAt: Date.now(),
      nextReqId: 1,
    };
    applyIntegrityMap(entry.assetIntegrity, data.assetIntegrity, true);

    port.onmessage = (portEvent) => {
      if (clientTunnels.get(clientId) !== entry) return;
      const msg = portEvent.data;
      if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
      entry.lastActivityAt = Date.now();

      if (msg.type === "RES_STREAM_HEAD") {
        const pending = entry.pendingRequests.get(msg.id);
        if (!pending) return;
        entry.pendingRequests.delete(msg.id);
        const id = msg.id;
        const stream = new ReadableStream({
          start(controller) {
            entry.activeStreams.set(id, controller);
          },
          cancel() {
            entry.activeStreams.delete(id);
            if (clientTunnels.get(clientId) === entry) {
              try {
                entry.port.postMessage({ type: "HTTP_ABORT", id });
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
        const controller = entry.activeStreams.get(msg.id);
        if (controller && msg.chunk) {
          try {
            controller.enqueue(new Uint8Array(msg.chunk));
          } catch {
            entry.activeStreams.delete(msg.id);
          }
        }
        return;
      }

      if (msg.type === "RES_STREAM_END") {
        const controller = entry.activeStreams.get(msg.id);
        if (controller) {
          entry.activeStreams.delete(msg.id);
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
        return;
      }

      if (msg.type === "RES_STREAM_ERR") {
        const controller = entry.activeStreams.get(msg.id);
        if (controller) {
          entry.activeStreams.delete(msg.id);
          try {
            controller.error(new Error(msg.error || "Tunnel stream failed"));
          } catch {
            // ignore
          }
        }
        return;
      }

      const pending = entry.pendingRequests.get(msg.id);
      if (!pending) return;
      entry.pendingRequests.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg);
      } else {
        pending.reject(new Error(msg.error || "Tunnel request failed"));
      }
    };
    if (typeof port.start === "function") {
      port.start();
    }
    clientTunnels.set(clientId, entry);
    resolveTunnelWaiters(clientId, entry);

    if (typeof event.waitUntil === "function") {
      event.waitUntil(Promise.all([pruneLegacyCaches(), pruneDeadClientTunnels()]));
    } else {
      void pruneDeadClientTunnels();
    }
    if (event.source && typeof event.source.postMessage === "function") {
      event.source.postMessage({
        type: "TUNNEL_BOUND",
        appVersion: entry.appVersion,
        cdnBaseUrl: entry.cdnBaseUrl,
      });
    }
    return;
  }

  if (data.type === "VERIFY_TUNNEL") {
    if (event.source && typeof event.source.postMessage === "function") {
      if (clientTunnels.has(clientId)) {
        event.source.postMessage({ type: "TUNNEL_ALIVE" });
      } else {
        event.source.postMessage({ type: "SW_NEED_BIND" });
      }
    }
    return;
  }

  if (data.type === "SW_NO_TUNNEL") {
    resolveTunnelWaiters(clientId, null);
    return;
  }

  if (data.type === "SET_INTEGRITY") {
    const entry = clientTunnels.get(clientId);
    if (!entry) return;
    applyIntegrityMap(entry.assetIntegrity, data.assetIntegrity, false);
    if (typeof data.cdnBaseUrl === "string" && data.cdnBaseUrl.trim()) {
      entry.cdnBaseUrl = normalizeCdnBaseUrl(data.cdnBaseUrl);
    }
    if (event.source && typeof event.source.postMessage === "function") {
      event.source.postMessage({ type: "INTEGRITY_UPDATED", count: entry.assetIntegrity.size });
    }
    return;
  }

  if (data.type === "SET_CDN_BASE_URL") {
    const entry = clientTunnels.get(clientId);
    if (!entry) return;
    const next = normalizeCdnBaseUrl(data.cdnBaseUrl);
    if (next) {
      entry.cdnBaseUrl = next;
    }
    return;
  }

  if (data.type === "UNBIND_TUNNEL") {
    destroyClientTunnel(clientId, new Error("Tunnel disconnected"));
    resolveTunnelWaiters(clientId, null);
  }
});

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

function touchCacheEntry(accessOrder, keyUrl) {
  accessOrder.delete(keyUrl);
  accessOrder.set(keyUrl, Date.now());
}

async function putBoundedCacheEntry(cache, accessOrder, maxEntries, cacheKey, response) {
  const keyUrl = cacheKey.url;
  await cache.put(cacheKey, response);
  touchCacheEntry(accessOrder, keyUrl);
  const existingKeys = await cache.keys();
  if (existingKeys.length <= maxEntries) return;
  const excess = existingKeys.length - maxEntries;
  // Evict least-recently-used entries (entries never touched in this SW lifetime have rank 0).
  const ranked = existingKeys
    .map((req, index) => ({
      req,
      touched: accessOrder.get(req.url) ?? 0,
      index,
    }))
    .sort((a, b) => a.touched - b.touched || a.index - b.index);
  for (let i = 0; i < excess; i += 1) {
    const victim = ranked[i].req;
    accessOrder.delete(victim.url);
    await cache.delete(victim);
  }
}

function getHostCacheScope(entry) {
  if (entry && typeof entry.hostId === "string" && entry.hostId) {
    return entry.hostId;
  }
  return "";
}

function isBuiltinImmutableAvatarPath(url) {
  return (
    (url.pathname.startsWith("/role-avatars/builtin/") ||
      url.pathname.startsWith("/group-avatars/builtin/")) &&
    Boolean(url.searchParams.get("v"))
  );
}

function isHostScopedImmutableAvatarPath(url) {
  return (
    url.pathname.startsWith("/role-avatars/custom/") ||
    url.pathname.startsWith("/group-avatars/custom/")
  );
}

function isHostMediaCacheablePath(url) {
  return (
    url.pathname.startsWith("/harness-icons/") ||
    url.pathname.startsWith("/role-avatars/catalog/") ||
    url.pathname.startsWith("/role-avatars/peer/")
  );
}

function isCoalescedMediaPath(url) {
  return (
    url.pathname.startsWith("/harness-icons/") ||
    url.pathname.startsWith("/role-avatars/") ||
    url.pathname.startsWith("/group-avatars/")
  );
}

function isCasEligiblePath(url, entry = null) {
  if (url.pathname.startsWith("/assets/")) return true;
  if (url.pathname.startsWith("/preview/")) return true;
  if (
    url.pathname === "/codexhost-settings.js" &&
    Boolean(entry?.assetIntegrity?.has("/codexhost-settings.js"))
  ) {
    return true;
  }
  if (url.pathname.startsWith("/plugins/") && Boolean(url.searchParams.get("rev"))) return true;
  if (isBuiltinImmutableAvatarPath(url)) return true;
  if (isHostScopedImmutableAvatarPath(url) && Boolean(getHostCacheScope(entry))) return true;
  return false;
}

function isDirectEligiblePath(pathname, entry = null) {
  if (pathname.startsWith("/assets/")) return true;
  if (pathname.startsWith("/preview/")) return true;
  if (
    pathname === "/codexhost-settings.js" &&
    Boolean(entry?.assetIntegrity?.has("/codexhost-settings.js"))
  ) {
    return true;
  }
  return false;
}

function isDynamicPath(pathname) {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/plugins/events" ||
    pathname === "/plugins/shell-events"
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

function buildSanitizedHeaders(rawHeaders, extra = {}, options = {}) {
  const stripGzipHeaders = Boolean(options.stripGzipHeaders);
  const headers = new Headers();
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      if (stripGzipHeaders && (lower === "content-encoding" || lower === "content-length")) {
        continue;
      }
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
  if (!clientId || !self.clients || typeof self.clients.get !== "function") {
    return false;
  }
  try {
    const client = await self.clients.get(clientId);
    if (!client) {
      destroyClientTunnel(clientId, new Error("Client tab closed"));
      resolveTunnelWaiters(clientId, null);
      return false;
    }
    client.postMessage({ type: "SW_NEED_BIND" });
    return true;
  } catch {
    return false;
  }
}

async function ensureClientTunnel(clientId) {
  if (!clientId) return null;
  const existing = clientTunnels.get(clientId);
  if (existing) return existing;

  const alreadyRequested = pendingRebindClients.has(clientId);
  const waiterPromise = waitForTunnelPort(clientId);
  if (alreadyRequested) {
    return await waiterPromise;
  }

  pendingRebindClients.add(clientId);
  void pruneDeadClientTunnels();
  const hasClient = await requestTunnelRebind(clientId);
  if (!hasClient) {
    pendingRebindClients.delete(clientId);
    resolveTunnelWaiters(clientId, null);
    return null;
  }
  const bound = await waiterPromise;
  if (!bound) {
    pendingRebindClients.delete(clientId);
  }
  return bound;
}

async function resolveClientTunnelForFetch(clientId) {
  if (clientId) {
    return await ensureClientTunnel(clientId);
  }
  // Safari/WebKit can emit empty event.clientId for dynamically inserted stylesheets
  // or module preloads; route unambiguously only when a single tab owns this worker.
  await pruneDeadClientTunnels();
  if (clientTunnels.size === 1) {
    return clientTunnels.values().next().value || null;
  }
  if (clientTunnels.size > 1) {
    return null;
  }
  if (self.clients && typeof self.clients.matchAll === "function") {
    try {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: false,
      });
      if (
        windows.length === 1 &&
        windows[0] &&
        typeof windows[0].id === "string" &&
        windows[0].id
      ) {
        return await ensureClientTunnel(windows[0].id);
      }
    } catch {
      // Best-effort single-window fallback.
    }
  }
  return null;
}

function isRetryableReadOnlyPost(request, url) {
  return request.method === "POST" && RETRYABLE_READONLY_POST_PATHS.has(url.pathname);
}

function canRetryAfterTunnelRebind(entry, request, retried, url) {
  if (retried || !entry) return null;
  const isReadOnlyMethod =
    request.method === "GET" || request.method === "HEAD" || isRetryableReadOnlyPost(request, url);
  if (!isReadOnlyMethod) return null;
  const replacement = clientTunnels.get(entry.clientId);
  if (!replacement || replacement === entry) return null;
  if (replacement.hostId !== entry.hostId) return null;
  return replacement;
}

async function fetchViaTunnel(
  entry,
  request,
  overridePath = null,
  retried = false,
  prefetchedBodyBuf = undefined,
) {
  const url = new URL(request.url);
  if (!entry || clientTunnels.get(entry.clientId) !== entry) {
    const replacement = canRetryAfterTunnelRebind(entry, request, retried, url);
    if (replacement) {
      return await fetchViaTunnel(replacement, request, overridePath, true, prefetchedBodyBuf);
    }
    return new Response("Remote host tunnel is not connected.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const path = overridePath || `${url.pathname}${url.search}`;
  const reqHeaders = {};
  request.headers.forEach((value, key) => {
    if (!REQUEST_HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      reqHeaders[key] = value;
    }
  });
  const isEventStreamReq =
    getHeaderIgnoreCase(reqHeaders, "accept").toLowerCase().includes("text/event-stream") ||
    url.pathname.endsWith("/events") ||
    url.pathname === "/plugins/shell-events";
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
    bodyBuf = prefetchedBodyBuf !== undefined ? prefetchedBodyBuf : await request.arrayBuffer();
    if (bodyBuf && bodyBuf.byteLength > 0) {
      reqHeaders["content-length"] = String(bodyBuf.byteLength);
    } else {
      bodyBuf = null;
    }
  }
  const retryBodyBuf =
    !retried && isRetryableReadOnlyPost(request, url)
      ? bodyBuf
        ? bodyBuf.slice(0)
        : null
      : undefined;

  const id = entry.nextReqId++;
  const signal = request.signal;
  const headTimeoutMs = getPendingHeadTimeoutMs();
  let reply;
  try {
    reply = await new Promise((resolve, reject) => {
      let headTimer = null;
      const onAbort = () => {
        if (entry.pendingRequests.delete(id)) {
          cleanup();
          if (clientTunnels.get(entry.clientId) === entry) {
            try {
              entry.port.postMessage({ type: "HTTP_ABORT", id });
            } catch {
              // ignore
            }
          }
          reject(new DOMException("Aborted", "AbortError"));
        }
      };
      const cleanup = () => {
        if (headTimer !== null) {
          clearTimeout(headTimer);
          headTimer = null;
        }
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      if (signal) {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      headTimer = setTimeout(() => {
        headTimer = null;
        if (!entry.pendingRequests.delete(id)) return;
        cleanup();
        void Promise.resolve(self.clients?.get?.(entry.clientId))
          .then((client) => {
            if (!client) {
              destroyClientTunnel(entry.clientId, new Error("Client tab closed"), entry);
              reject(new Error("Client tab closed"));
              return;
            }
            if (clientTunnels.get(entry.clientId) === entry) {
              try {
                entry.port.postMessage({ type: "HTTP_ABORT", id });
              } catch (err) {
                destroyClientTunnel(entry.clientId, err, entry);
                void requestTunnelRebind(entry.clientId);
                reject(new Error("Tunnel response head timed out"));
                return;
              }
              const tunnelSilent =
                entry.activeStreams.size === 0 &&
                Date.now() - entry.lastActivityAt >= headTimeoutMs;
              if (tunnelSilent) {
                try {
                  client.postMessage({ type: "SW_PROBE_TUNNEL" });
                } catch {
                  // ignore
                }
              }
            }
            reject(new Error("Tunnel response head timed out"));
          })
          .catch(() => {
            destroyClientTunnel(entry.clientId, new Error("Tunnel response head timed out"), entry);
            reject(new Error("Tunnel response head timed out"));
          });
      }, headTimeoutMs);

      entry.pendingRequests.set(id, {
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
      try {
        if (bodyBuf) {
          entry.port.postMessage(msg, [bodyBuf]);
        } else {
          entry.port.postMessage(msg);
        }
      } catch (err) {
        if (entry.pendingRequests.delete(id)) {
          cleanup();
        }
        destroyClientTunnel(entry.clientId, err, entry);
        void requestTunnelRebind(entry.clientId);
        reject(err);
      }
    });
  } catch (err) {
    if (err?.code === "TUNNEL_REBOUND") {
      const replacement = canRetryAfterTunnelRebind(entry, request, retried, url);
      if (replacement) {
        return await fetchViaTunnel(replacement, request, overridePath, true, retryBodyBuf);
      }
    }
    throw err;
  }

  const status = typeof reply.status === "number" ? reply.status : 502;
  const isNullBody = NULL_BODY_STATUSES.has(status) || request.method === "HEAD";
  const willDecompressGzip =
    !isNullBody &&
    isGzipEncoded(reply.headers) &&
    SUPPORTS_GZIP_DECOMPRESS &&
    (reply.streaming ? Boolean(reply.stream) : Boolean(reply.body && reply.body.byteLength > 0));
  const headers = buildSanitizedHeaders(
    reply.headers,
    { "x-codexhost-asset-source": "tunnel" },
    { stripGzipHeaders: willDecompressGzip },
  );
  if (reply.streaming && reply.stream) {
    let bodyStream = isNullBody ? null : reply.stream;
    if (bodyStream && willDecompressGzip) {
      bodyStream = bodyStream.pipeThrough(new DecompressionStream("gzip"));
    }
    return new Response(bodyStream, { status, headers });
  }
  const body = isNullBody
    ? null
    : (willDecompressGzip ? await maybeDecompressGzip(reply.body, reply.headers) : reply.body) ||
      new ArrayBuffer(0);
  return new Response(body, { status, headers });
}

function buildDirectAssetUrl(entry, pathname) {
  if (!entry?.cdnBaseUrl) return null;
  try {
    const resolvedBase = new URL(entry.cdnBaseUrl, self.location.origin)
      .toString()
      .replace(/\/+$/, "");
    const versionPrefix = entry.appVersion ? `/${encodeURIComponent(entry.appVersion)}` : "";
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

function buildCasCacheKey(parsedTarget, expectedSri, entry = null) {
  if (isHostScopedImmutableAvatarPath(parsedTarget)) {
    const keyUrl = new URL(parsedTarget.toString());
    keyUrl.searchParams.set("__codexhost_host__", getHostCacheScope(entry));
    return new Request(keyUrl.toString(), { method: "GET" });
  }
  if (
    expectedSri &&
    (parsedTarget.pathname === "/codexhost-settings.js" ||
      parsedTarget.pathname.startsWith("/preview/"))
  ) {
    const keyUrl = new URL(parsedTarget.toString());
    keyUrl.searchParams.set("__codexhost_sri__", expectedSri);
    return new Request(keyUrl.toString(), { method: "GET" });
  }
  return new Request(parsedTarget.toString(), { method: "GET" });
}

function buildHostMediaCacheKey(parsedTarget, hostScope) {
  const keyUrl = new URL(parsedTarget.toString());
  keyUrl.searchParams.set("__codexhost_host__", hostScope);
  return new Request(keyUrl.toString(), { method: "GET" });
}

function parseMediaCachePolicy(response) {
  if (response.headers.get("x-codexhost-icon-stale") === "1") {
    return { cacheable: false, maxAgeMs: 0, swrMs: 0 };
  }
  const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
  if (cacheControl.includes("no-store") || cacheControl.includes("no-cache")) {
    return { cacheable: false, maxAgeMs: 0, swrMs: 0 };
  }
  const maxAgeMatch = /(?:^|,)\s*max-age=(\d+)/.exec(cacheControl);
  const swrMatch = /(?:^|,)\s*stale-while-revalidate=(\d+)/.exec(cacheControl);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : DEFAULT_MEDIA_MAX_AGE_SECONDS;
  const swrSec = swrMatch
    ? Number(swrMatch[1])
    : cacheControl.includes("must-revalidate")
      ? 0
      : DEFAULT_MEDIA_SWR_SECONDS;
  if (maxAgeSec <= 0 && swrSec <= 0) {
    return { cacheable: false, maxAgeMs: 0, swrMs: 0 };
  }
  return {
    cacheable: true,
    maxAgeMs: maxAgeSec * 1000,
    swrMs: swrSec * 1000,
  };
}

async function stampMediaCacheResponse(response) {
  const headers = new Headers(response.headers);
  headers.set("x-codexhost-sw-cached-at", String(Date.now()));
  const body = NULL_BODY_STATUSES.has(response.status) ? null : await response.arrayBuffer();
  return new Response(body, { status: response.status, headers });
}

async function fetchCoalescedMediaViaTunnel(entry, parsedTarget, targetPath, signal) {
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  let shared = entry.inFlightMediaFetches.get(targetPath);
  if (!shared) {
    const sharedReq = new Request(parsedTarget.toString(), { method: "GET" });
    shared = (async () => {
      const res = await fetchViaTunnel(entry, sharedReq, targetPath);
      const body = NULL_BODY_STATUSES.has(res.status) ? null : await res.arrayBuffer();
      const headers = Array.from(res.headers.entries());
      return { status: res.status, headers, body };
    })();
    entry.inFlightMediaFetches.set(targetPath, shared);
    void shared.then(
      () => {
        if (entry.inFlightMediaFetches.get(targetPath) === shared) {
          entry.inFlightMediaFetches.delete(targetPath);
        }
      },
      () => {
        if (entry.inFlightMediaFetches.get(targetPath) === shared) {
          entry.inFlightMediaFetches.delete(targetPath);
        }
      },
    );
  }
  const result = await shared;
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  return new Response(result.body, {
    status: result.status,
    headers: new Headers(result.headers),
  });
}

async function revalidateHostMediaInBackground(
  entry,
  cache,
  cacheKey,
  parsedTarget,
  targetPath,
  cachedSnapshot,
) {
  if (entry.inFlightMediaRevalidations.has(targetPath)) return;
  entry.inFlightMediaRevalidations.add(targetPath);
  try {
    const etag = cachedSnapshot.headers.get("etag");
    const headers = etag ? { "if-none-match": etag } : undefined;
    const revalReq = new Request(parsedTarget.toString(), { method: "GET", headers });
    const revalRes = await fetchViaTunnel(entry, revalReq, targetPath);
    if (revalRes.status === 304) {
      const nextHeaders = new Headers(cachedSnapshot.headers);
      const nextCacheControl = revalRes.headers.get("cache-control");
      if (nextCacheControl) nextHeaders.set("cache-control", nextCacheControl);
      const nextEtag = revalRes.headers.get("etag");
      if (nextEtag) nextHeaders.set("etag", nextEtag);
      nextHeaders.set("x-codexhost-sw-cached-at", String(Date.now()));
      const body = await cachedSnapshot.arrayBuffer();
      await putBoundedCacheEntry(
        cache,
        hostMediaAccessOrder,
        MAX_HOST_MEDIA_ENTRIES,
        cacheKey,
        new Response(body, { status: 200, headers: nextHeaders }),
      );
      return;
    }
    if (revalRes.status === 200 && parseMediaCachePolicy(revalRes).cacheable) {
      const stamped = await stampMediaCacheResponse(revalRes);
      await putBoundedCacheEntry(
        cache,
        hostMediaAccessOrder,
        MAX_HOST_MEDIA_ENTRIES,
        cacheKey,
        stamped,
      );
    }
  } catch {
    // Background revalidation is best-effort.
  } finally {
    entry.inFlightMediaRevalidations.delete(targetPath);
  }
}

async function fetchHostMediaAsset(entry, request, parsedTarget, targetPath) {
  const hostScope = getHostCacheScope(entry);
  let cache = null;
  let cacheKey = null;
  if (hostScope) {
    cacheKey = buildHostMediaCacheKey(parsedTarget, hostScope);
    try {
      cache = await caches.open(HOST_MEDIA_CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached) {
        touchCacheEntry(hostMediaAccessOrder, cacheKey.url);
        const policy = parseMediaCachePolicy(cached);
        const cachedAt = Number(cached.headers.get("x-codexhost-sw-cached-at") || 0);
        const ageMs = cachedAt > 0 ? Math.max(0, Date.now() - cachedAt) : Number.POSITIVE_INFINITY;
        if (policy.cacheable && ageMs < policy.maxAgeMs) {
          return cached;
        }
        if (policy.cacheable && policy.swrMs > 0 && ageMs < policy.maxAgeMs + policy.swrMs) {
          if (!entry.inFlightMediaRevalidations.has(targetPath)) {
            const cachedForReval = cached.clone();
            void revalidateHostMediaInBackground(
              entry,
              cache,
              cacheKey,
              parsedTarget,
              targetPath,
              cachedForReval,
            );
          }
          return cached;
        }
      }
    } catch {
      cache = null;
    }
  }

  const tunnelRes = await fetchCoalescedMediaViaTunnel(
    entry,
    parsedTarget,
    targetPath,
    request.signal,
  );
  if (hostScope && tunnelRes.status === 200 && parseMediaCachePolicy(tunnelRes).cacheable) {
    try {
      const targetCache = cache || (await caches.open(HOST_MEDIA_CACHE_NAME));
      const targetKey = cacheKey || buildHostMediaCacheKey(parsedTarget, hostScope);
      const stamped = await stampMediaCacheResponse(tunnelRes.clone());
      putBoundedCacheEntry(
        targetCache,
        hostMediaAccessOrder,
        MAX_HOST_MEDIA_ENTRIES,
        targetKey,
        stamped,
      ).catch(() => {});
    } catch {
      // Cache write is best-effort.
    }
  }
  return tunnelRes;
}

async function fetchStaticAsset(entry, request, targetPath, options = {}) {
  const parsedTarget = new URL(targetPath, self.location.origin);
  const isGet = request.method === "GET";
  const expectedSri = entry.assetIntegrity.get(parsedTarget.pathname) || null;
  const casEligible = isGet && isCasEligiblePath(parsedTarget, entry);
  const allowDirect =
    isGet && options.allowDirect !== false && isDirectEligiblePath(parsedTarget.pathname, entry);
  const cacheKey = buildCasCacheKey(parsedTarget, expectedSri, entry);

  let cache = null;
  if (casEligible) {
    try {
      cache = await caches.open(CAS_CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached) {
        touchCacheEntry(casAccessOrder, cacheKey.url);
        return cached;
      }
    } catch {
      cache = null;
    }
  }

  // 1. Try SRI-verified direct HTTPS fetch when CDN / static mirror is configured
  //    AND an E2EE-authenticated SHA-256 digest exists for this path.
  const directTarget =
    allowDirect && expectedSri ? buildDirectAssetUrl(entry, parsedTarget.pathname) : null;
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
          headers.set("content-length", String(buf.byteLength));
          headers.set("x-codexhost-asset-source", "cdn");
          headers.set("x-codexhost-sri-verified", "sha256");

          const cleanRes = new Response(buf, { status: directRes.status, headers });
          if (cache && directRes.status === 200) {
            putBoundedCacheEntry(
              cache,
              casAccessOrder,
              MAX_CAS_ENTRIES,
              cacheKey,
              cleanRes.clone(),
            ).catch(() => {});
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
  const tunnelRes =
    isGet && isCoalescedMediaPath(parsedTarget)
      ? await fetchCoalescedMediaViaTunnel(entry, parsedTarget, targetPath, request.signal)
      : await fetchViaTunnel(entry, request, targetPath);
  if (isGet && tunnelRes.status === 200) {
    const cacheControl = (tunnelRes.headers.get("cache-control") || "").toLowerCase();
    const shouldCache = casEligible && !cacheControl.includes("no-store");
    if (shouldCache) {
      try {
        const targetCache = cache || (await caches.open(CAS_CACHE_NAME));
        putBoundedCacheEntry(
          targetCache,
          casAccessOrder,
          MAX_CAS_ENTRIES,
          cacheKey,
          tunnelRes.clone(),
        ).catch(() => {});
      } catch {
        // Cache write is best-effort.
      }
    }
  }
  return tunnelRes;
}

function isShellNavigation(request, url) {
  if (request.mode !== "navigate") return false;
  if (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/extensions") {
    return true;
  }
  return (
    !isDynamicPath(url.pathname) &&
    !url.pathname.startsWith("/assets/") &&
    !url.pathname.startsWith("/plugins/") &&
    !url.pathname.startsWith("/preview/") &&
    !url.pathname.startsWith("/role-avatars/") &&
    !url.pathname.startsWith("/group-avatars/") &&
    !url.pathname.startsWith("/harness-icons/") &&
    !url.pathname.startsWith("/__codexhost_") &&
    url.pathname !== "/codexhost-settings.js"
  );
}

async function handleProxiedFetch(request, url, clientId) {
  const isDynamicOrWrite =
    isDynamicPath(url.pathname) || (request.method !== "GET" && request.method !== "HEAD");

  const entry = await resolveClientTunnelForFetch(clientId);
  if (!entry) {
    if (isDynamicOrWrite) {
      return new Response(JSON.stringify({ error: "Tunnel unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    return new Response("Remote host tunnel is not connected.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  // Root-of-trust internal paths used by boot.js always traverse the E2EE tunnel uncached.
  if (url.pathname === "/__codexhost_app_index__") {
    return await fetchViaTunnel(entry, request, `/index.html${url.search}`);
  }
  if (url.pathname === "/__codexhost_asset_integrity__") {
    return await fetchViaTunnel(entry, request, "/__codexhost_asset_integrity__");
  }

  // Dynamic endpoints and non-GET/HEAD requests always traverse the E2EE tunnel uncached.
  if (isDynamicOrWrite) {
    return await fetchViaTunnel(entry, request);
  }

  // Host-scoped bounded cache (fresh hit + stale-while-revalidate + in-flight coalescing)
  // for /harness-icons/*, /role-avatars/catalog/*, and /role-avatars/peer/*.
  const targetPath = `${url.pathname}${url.search}`;
  if (request.method === "GET" && isHostMediaCacheablePath(url)) {
    return await fetchHostMediaAsset(entry, request, url, targetPath);
  }

  // Static assets, /preview/*, /codexhost-settings.js, rev-pinned plugin bundles,
  // and immutable role avatars: CAS -> SRI-verified direct HTTPS -> E2EE tunnel.
  const isPluginBundle = url.pathname.startsWith("/plugins/");
  return await fetchStaticAsset(entry, request, targetPath, {
    allowDirect: !isPluginBundle,
  });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Always let shell bootstrap files, relay /v2/* endpoints, and top-level shell/SPA navigations load from fixed origin.
  if (SHELL_PATHS.has(url.pathname) || url.pathname === "/v2" || url.pathname.startsWith("/v2/")) {
    return;
  }
  if (isShellNavigation(event.request, url)) {
    return;
  }

  const clientId = event.clientId || event.resultingClientId || "";
  const isDynamicOrWrite =
    isDynamicPath(url.pathname) ||
    (event.request.method !== "GET" && event.request.method !== "HEAD");

  event.respondWith(
    handleProxiedFetch(event.request, url, clientId).catch((err) => {
      if (isDynamicOrWrite) {
        return new Response(JSON.stringify({ error: err?.message || "Tunnel unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
      return new Response(err?.message || "Asset unavailable", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }),
  );
});

/* =========================== Web Push Handlers =========================== */

function buildScopedPushUrl(rawUrl, hostId, hostName) {
  const target = new URL(
    typeof rawUrl === "string" && rawUrl.length > 0 ? rawUrl : "./",
    self.registration.scope,
  );
  if (hostId) {
    target.searchParams.set("hostId", hostId);
    if (hostName) {
      target.searchParams.set("hostName", hostName);
    }
  } else {
    target.searchParams.set("pushMissingHost", "1");
  }
  return target;
}

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { title: "CodexHost", body: event.data ? event.data.text() : "" };
  }
  const hostId = typeof message.hostId === "string" ? message.hostId.trim() : "";
  const hostName = typeof message.hostName === "string" ? message.hostName.trim() : "";
  const title =
    typeof message.title === "string" && message.title.length > 0 ? message.title : "CodexHost";
  const rawBody = typeof message.body === "string" ? message.body : "";
  const body =
    hostName && title !== hostName && !rawBody.includes(hostName)
      ? rawBody
        ? `${hostName} · ${rawBody}`
        : hostName
      : rawBody;
  const scopedUrl = buildScopedPushUrl(message.url, hostId, hostName);
  const notificationData = {
    url: `${scopedUrl.pathname}${scopedUrl.search}${scopedUrl.hash}`,
    sessionId: message.sessionId,
    roomId: message.roomId,
    ...(hostId ? { hostId } : {}),
    ...(hostName ? { hostName } : {}),
  };
  event.waitUntil(
    (async () => {
      // Web Push requires a visible notification even while the app is in the foreground.
      await self.registration.showNotification(title, {
        body,
        tag: message.tag || undefined,
        renotify: Boolean(message.tag),
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        data: notificationData,
        requireInteraction: message.kind === "approval" || message.kind === "question",
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const hostId = typeof data.hostId === "string" ? data.hostId.trim() : "";
  const hostName = typeof data.hostName === "string" ? data.hostName.trim() : "";
  const targetUrl = buildScopedPushUrl(data.url, hostId, hostName);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const matchingScope = windows.filter((client) =>
        client.url.startsWith(self.registration.scope),
      );
      if (hostId) {
        const sameHostWindow = matchingScope.find(
          (client) => clientTunnels.get(client.id)?.hostId === hostId,
        );
        const targetWindow =
          sameHostWindow ||
          matchingScope.find((client) => !clientTunnels.has(client.id)) ||
          matchingScope[0];
        if (targetWindow) {
          await targetWindow.focus();
          targetWindow.postMessage({
            type: "codexhost/open-session",
            hostId,
            ...(hostName ? { hostName } : {}),
            sessionId: data.sessionId,
            ...(typeof data.roomId === "string" && data.roomId.length > 0
              ? { roomId: data.roomId }
              : {}),
            url: `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`,
          });
          return;
        }
        await self.clients.openWindow(targetUrl.href);
        return;
      }

      // Legacy notification without hostId: never blindly route into another computer's session.
      const shellWindow =
        matchingScope.find((client) => !clientTunnels.has(client.id)) || matchingScope[0];
      if (shellWindow) {
        await shellWindow.focus();
        shellWindow.postMessage({
          type: "codexhost/open-session",
          hostId: "",
          hostBindingMissing: true,
          sessionId: data.sessionId,
          ...(typeof data.roomId === "string" && data.roomId.length > 0
            ? { roomId: data.roomId }
            : {}),
          url: `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`,
        });
        return;
      }
      await self.clients.openWindow(targetUrl.href);
    })(),
  );
});
