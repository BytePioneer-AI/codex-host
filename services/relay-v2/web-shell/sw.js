/**
 * Relay v2 Fixed-Origin Service Worker.
 *
 * Bridges same-origin browser requests to the active page's E2EE Mux session
 * over a MessageChannel:
 *  - `/api/*` and `/plugins/*`: always routed over the E2EE HTTP Mux tunnel.
 *  - Versioned static assets: if `cdnBaseUrl` is configured, tries
 *    `<cdnBaseUrl>/<appVersion><path>` first and caches in `CacheStorage`
 *    under `codexhost-v2-assets-<appVersion>`; on 404/error or unset CDN,
 *    transparently falls back to the E2EE HTTP Mux tunnel and caches locally.
 *  - Shell assets (`/`, `/boot.js`, `/crypto.js`, `/mux.js`, `/styles.css`, `/sw.js`)
 *    always stay served from the fixed origin so reloads never white-screen.
 */

const CACHE_PREFIX = "codexhost-v2-assets-";
const SHELL_PATHS = new Set(["/sw.js", "/boot.js", "/crypto.js", "/mux.js", "/styles.css"]);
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
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

let tunnelPort = null;
let appVersion = "";
let cdnBaseUrl = "";
let nextReqId = 1;
const pendingRequests = new Map();

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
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
    cdnBaseUrl =
      typeof data.cdnBaseUrl === "string" ? data.cdnBaseUrl.trim().replace(/\/+$/, "") : "";

    tunnelPort.onmessage = (portEvent) => {
      const msg = portEvent.data;
      if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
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

    event.waitUntil(pruneOldCaches(appVersion));
    if (event.source && typeof event.source.postMessage === "function") {
      event.source.postMessage({ type: "TUNNEL_BOUND", appVersion, cdnBaseUrl });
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
  }
});

function failPending(err) {
  for (const [, entry] of pendingRequests) {
    entry.reject(err);
  }
  pendingRequests.clear();
}

async function pruneOldCaches(activeVersion) {
  if (!activeVersion) return;
  const keepName = `${CACHE_PREFIX}${activeVersion}`;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((name) => name.startsWith(CACHE_PREFIX) && name !== keepName)
        .map((name) => caches.delete(name)),
    );
  } catch {
    // Cache cleanup is best-effort.
  }
}

function isDynamicPath(pathname) {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/plugins" ||
    pathname.startsWith("/plugins/")
  );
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

async function fetchViaTunnel(request, overridePath = null) {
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
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      reqHeaders[key] = value;
    }
  });

  let bodyBuf = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    bodyBuf = await request.arrayBuffer();
  }

  const id = nextReqId++;
  const reply = await new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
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
  const body = NULL_BODY_STATUSES.has(status) ? null : reply.body || new ArrayBuffer(0);
  return new Response(body, { status, headers });
}

async function fetchVersionedStatic(request, targetPathname) {
  const cacheName = `${CACHE_PREFIX}${appVersion || "unknown"}`;
  const cacheKey = new Request(new URL(targetPathname, self.location.origin).toString(), {
    method: "GET",
  });

  let cache = null;
  try {
    cache = await caches.open(cacheName);
    const cached = await cache.match(cacheKey);
    if (cached) {
      return cached;
    }
  } catch {
    cache = null;
  }

  // 1. Try versioned CDN first when configured.
  if (cdnBaseUrl && appVersion) {
    const cdnPath = targetPathname === "/" ? "/index.html" : targetPathname;
    const cdnUrl = `${cdnBaseUrl}/${encodeURIComponent(appVersion)}${cdnPath}`;
    try {
      const cdnRes = await fetch(cdnUrl, {
        mode: "cors",
        credentials: "omit",
        cache: "force-cache",
      });
      if (cdnRes.ok) {
        const buf = await cdnRes.arrayBuffer();
        const headers = new Headers();
        const contentType = cdnRes.headers.get("content-type");
        if (contentType) headers.set("content-type", contentType);
        const cacheControl = cdnRes.headers.get("cache-control");
        if (cacheControl) headers.set("cache-control", cacheControl);
        headers.set("x-codexhost-asset-source", "cdn");

        const cleanRes = new Response(buf, { status: cdnRes.status, headers });
        if (cache && cdnRes.status === 200) {
          cache.put(cacheKey, cleanRes.clone()).catch(() => {});
        }
        return cleanRes;
      }
      // 404 or non-ok falls through transparently to E2EE tunnel.
    } catch {
      // Network or CORS failure falls through transparently to E2EE tunnel.
    }
  }

  // 2. Fallback to E2EE HTTP Mux tunnel from the user's computer.
  const tunnelRes = await fetchViaTunnel(request, targetPathname);
  if (cache && tunnelRes.status === 200) {
    cache.put(cacheKey, tunnelRes.clone()).catch(() => {});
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

  // Before a tunnel is bound, fall back to normal origin fetches.
  if (!tunnelPort) {
    return;
  }

  // Special internal path used by boot.js to fetch the target version's app index HTML.
  if (url.pathname === "/__codexhost_app_index__") {
    event.respondWith(fetchVersionedStatic(event.request, "/index.html"));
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

  // Non-GET requests always go over the E2EE tunnel.
  if (event.request.method !== "GET" && event.request.method !== "HEAD") {
    event.respondWith(fetchViaTunnel(event.request));
    return;
  }

  // Static versioned assets: CDN first -> E2EE tunnel fallback -> CacheStorage.
  event.respondWith(
    fetchVersionedStatic(event.request, url.pathname).catch(
      (err) =>
        new Response(err.message || "Asset unavailable", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    ),
  );
});
