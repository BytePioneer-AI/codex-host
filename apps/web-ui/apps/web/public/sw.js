/* CodexHost service worker: instant App Shell recovery, offline navigation, Web Push and notification clicks. */

const SHELL_CACHE = "codexhost-shell-v1";
const ASSET_CACHE = "codexhost-assets-v1";
const MAX_ASSET_ENTRIES = 96;
const requestTimeout = 10_000;
const assetRequestTimeout = 15_000;
const assetBodyMaxTimeout = 120_000;
let shellCacheGeneration = 0;
let shellCacheQueue = Promise.resolve();
const inFlightRevalidations = new Set();
const inFlightAssetPrecaches = new Map();
const inFlightAssetPrecacheControllers = new Set();
const inFlightAssetWrites = new Map();
const pinnedCandidateAssetCounts = new Map();

function cachesStore() {
  return typeof caches !== "undefined" ? caches : self.caches;
}

function scopeBaseUrl() {
  return new URL(self.registration?.scope || "./", self.location?.href || "https://localhost/");
}

function isLoopbackOrigin(url) {
  const host = (url?.hostname || "").toLowerCase();
  return (
    host === "localhost" ||
    host === "[::1]" ||
    host === "::1" ||
    /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/u.test(host)
  );
}

function enqueueShellCache(task) {
  const next = shellCacheQueue.then(task, task);
  shellCacheQueue = next.catch(() => undefined);
  return next;
}

function pinCandidateAssets(assetUrls) {
  for (const url of assetUrls) {
    pinnedCandidateAssetCounts.set(url, (pinnedCandidateAssetCounts.get(url) ?? 0) + 1);
  }
}

function unpinCandidateAssets(assetUrls) {
  for (const url of assetUrls) {
    const next = (pinnedCandidateAssetCounts.get(url) ?? 0) - 1;
    if (next <= 0) pinnedCandidateAssetCounts.delete(url);
    else pinnedCandidateAssetCounts.set(url, next);
  }
}

function raceTimeout(promise, timeoutMs, fallbackValue) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
  });
  return Promise.race([Promise.resolve(promise).catch(() => fallbackValue), timeout]).finally(
    () => {
      clearTimeout(timer);
    },
  );
}

function invalidateShellInFlight() {
  shellCacheGeneration += 1;
  for (const controller of inFlightRevalidations) {
    controller.abort();
  }
  inFlightRevalidations.clear();
  for (const controller of inFlightAssetPrecacheControllers) {
    controller.abort();
  }
  inFlightAssetPrecacheControllers.clear();
  inFlightAssetPrecaches.clear();
  inFlightAssetWrites.clear();
}

function clearShellCache() {
  invalidateShellInFlight();
  return enqueueShellCache(async () => {
    const store = cachesStore();
    if (!store) return;
    await Promise.all([
      store.delete(SHELL_CACHE).catch(() => false),
      store.delete(ASSET_CACHE).catch(() => false),
    ]);
  });
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const loopback = isLoopbackOrigin(scopeBaseUrl());
      if (loopback) {
        invalidateShellInFlight();
      }
      const store = cachesStore();
      if (store) {
        if (typeof store.keys === "function") {
          const keys = await store.keys().catch(() => []);
          await Promise.all(
            keys
              .filter(
                (key) =>
                  key.startsWith("codexhost-") &&
                  (loopback || (key !== SHELL_CACHE && key !== ASSET_CACHE)),
              )
              .map((key) => store.delete(key).catch(() => false)),
          );
        } else if (loopback && typeof store.delete === "function") {
          await Promise.all([
            store.delete(SHELL_CACHE).catch(() => false),
            store.delete(ASSET_CACHE).catch(() => false),
          ]);
        }
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "codexhost/clear-shell-cache") {
    event.waitUntil?.(clearShellCache());
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const method = request.method ?? "GET";
  const url = new URL(request.url);
  const scope = scopeBaseUrl();
  // Local loopback accesses hit the on-disk web server directly without SW shell/asset caching.
  if (isLoopbackOrigin(scope)) return;
  if (url.origin !== scope.origin) return;
  const apiPrefix = new URL("api/", scope).pathname;
  // Never intercept API navigations (such as file downloads) with the offline timeout wrapper.
  if (url.pathname.startsWith(apiPrefix)) return;

  if (request.mode === "navigate") {
    event.respondWith(navigate(event));
    return;
  }

  if (method === "GET" && cachesStore() && isImmutableBundle(url, scope)) {
    event.respondWith(serveImmutableAsset(event));
  }
});

function isImmutableBundle(url, scope) {
  const assetsPrefix = new URL("assets/", scope).pathname;
  const pluginsPrefix = new URL("plugins/", scope).pathname;
  return (
    url.pathname.startsWith(assetsPrefix) ||
    (url.pathname.startsWith(pluginsPrefix) && url.searchParams.has("rev"))
  );
}

function isScriptOrStyleAsset(url, scope) {
  if (url.origin !== scope.origin) return false;
  const assetsPrefix = new URL("assets/", scope).pathname;
  return url.pathname.startsWith(assetsPrefix) && /\.(?:[cm]?js|css)$/iu.test(url.pathname);
}

function isCacheableShellNavigation(request, url, scope) {
  if ((request.method ?? "GET") !== "GET") return false;
  if (url.searchParams.has("token") || url.searchParams.has("extensions")) return false;
  const indexPathname = new URL("index.html", scope).pathname;
  return url.pathname === scope.pathname || url.pathname === indexPathname;
}

function isHtmlContentType(response) {
  const contentType = response?.headers?.get?.("content-type") ?? "";
  return contentType.toLowerCase().includes("text/html");
}

function isHtmlShellResponse(response) {
  if (!response || response.status !== 200 || response.redirected) return false;
  if (typeof response.clone !== "function") return false;
  return isHtmlContentType(response);
}

function unescapeHtmlAttr(value) {
  return value.replace(/&(?:amp|#38|#x26);/giu, "&");
}

function extractHtmlAttr(attrs, name) {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`,
    "iu",
  );
  const match = pattern.exec(attrs);
  if (!match) return undefined;
  const raw = match[1] ?? match[2] ?? match[3];
  return raw ? unescapeHtmlAttr(raw.trim()) : undefined;
}

function extractShellAssetUrls(html, scope) {
  if (typeof html !== "string" || html.length === 0) return [];
  const stripped = html.replace(/<!--[\s\S]*?-->/gu, "");
  const urls = [];
  const seen = new Set();
  const tagPattern = /<script\b([^>]*)>[\s\S]*?<\/script>|<link\b([^>]*)>/giu;
  let match;
  while ((match = tagPattern.exec(stripped)) !== null) {
    let rawUrl;
    if (match[1] !== undefined) {
      rawUrl = extractHtmlAttr(match[1], "src");
    } else if (match[2] !== undefined) {
      const rel = extractHtmlAttr(match[2], "rel");
      const relTokens = rel ? rel.toLowerCase().split(/\s+/u) : [];
      const preloadAs = extractHtmlAttr(match[2], "as")?.toLowerCase();
      if (
        relTokens.includes("stylesheet") ||
        relTokens.includes("modulepreload") ||
        (relTokens.includes("preload") &&
          (!preloadAs || preloadAs === "script" || preloadAs === "style"))
      ) {
        rawUrl = extractHtmlAttr(match[2], "href");
      }
    }
    if (!rawUrl) continue;
    let resolved;
    try {
      resolved = new URL(rawUrl, scope);
    } catch {
      continue;
    }
    if (resolved.origin !== scope.origin || !isImmutableBundle(resolved, scope)) continue;
    if (seen.has(resolved.href)) continue;
    seen.add(resolved.href);
    urls.push(resolved.href);
  }
  return urls;
}

async function readHtmlText(response) {
  if (!response || typeof response.text !== "function") return "";
  try {
    return await response.text();
  } catch {
    return "";
  }
}

async function getActiveShellAssetUrls(store, scope) {
  try {
    const shellCache = await store.open(SHELL_CACHE);
    const cached = await shellCache.match(scope.href);
    if (!cached) return new Set();
    const html = await readHtmlText(cached.clone());
    return new Set(extractShellAssetUrls(html, scope));
  } catch {
    return new Set();
  }
}

async function areAssetsCached(store, assetUrls) {
  if (assetUrls.length === 0) return true;
  try {
    const assetCache = await store.open(ASSET_CACHE);
    const hits = await Promise.all(
      assetUrls.map((assetUrl) =>
        assetCache.match(assetUrl, { ignoreVary: true }).catch(() => undefined),
      ),
    );
    return hits.every((hit) => Boolean(hit) && !isHtmlContentType(hit));
  } catch {
    return false;
  }
}

async function getUsableCachedShell(store, shellKey, scope) {
  const cached = await store
    .open(SHELL_CACHE)
    .then((cache) => cache.match(shellKey))
    .catch(() => undefined);
  if (!cached) return undefined;
  const requiredUrls = extractShellAssetUrls(await readHtmlText(cached.clone()), scope);
  if (requiredUrls.length === 0) return cached;
  return (await areAssetsCached(store, requiredUrls)) ? cached : undefined;
}

function pruneAssetCache(store, keepUrl) {
  return enqueueShellCache(async () => {
    try {
      const cache = await store.open(ASSET_CACHE);
      if (typeof cache.keys !== "function") return;
      const keys = await cache.keys();
      if (keys.length <= MAX_ASSET_ENTRIES) return;
      const activeUrls = await getActiveShellAssetUrls(store, scopeBaseUrl());
      const overflow = keys.length - MAX_ASSET_ENTRIES;
      const evictable = keys.filter((key) => {
        const keyUrl = typeof key === "string" ? key : key.url;
        return (
          keyUrl !== keepUrl && !activeUrls.has(keyUrl) && !pinnedCandidateAssetCounts.has(keyUrl)
        );
      });
      await Promise.all(evictable.slice(0, overflow).map((oldKey) => cache.delete(oldKey)));
    } catch {
      // Best-effort immutable bundle cache pruning.
    }
  });
}

async function writeAssetToCache(store, assetUrl, responseCopy) {
  try {
    const cache = await store.open(ASSET_CACHE);
    await cache.put(assetUrl, responseCopy);
    await pruneAssetCache(store, assetUrl);
    return true;
  } catch {
    // Best-effort immutable bundle cache.
    return false;
  }
}

function clearShellCacheIfAssetRequired(store, assetUrl, scope) {
  return enqueueShellCache(async () => {
    let evict = false;
    try {
      evict = isScriptOrStyleAsset(new URL(assetUrl, scope), scope);
    } catch {
      evict = false;
    }
    if (!evict) {
      const activeUrls = await getActiveShellAssetUrls(store, scope);
      if (!activeUrls.has(assetUrl)) return;
    }
    if (await areAssetsCached(store, [assetUrl])) return;
    invalidateShellInFlight();
    await store.delete(SHELL_CACHE).catch(() => false);
  });
}

async function bufferResponseWithIdleTimeout(response, controller) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    return response;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  let maxTimer;
  let timedOut = false;
  const maxDeadline = new Promise((resolve) => {
    maxTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      void reader.cancel().catch(() => undefined);
      resolve("timeout");
    }, assetBodyMaxTimeout);
  });
  try {
    while (!timedOut) {
      let idleTimer;
      const idleDeadline = new Promise((resolve) => {
        idleTimer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          void reader.cancel().catch(() => undefined);
          resolve("timeout");
        }, assetRequestTimeout);
      });
      let step;
      try {
        step = await Promise.race([reader.read(), idleDeadline, maxDeadline]);
      } finally {
        clearTimeout(idleTimer);
      }
      if (step === "timeout" || timedOut) return undefined;
      if (step.done) break;
      if (step.value) {
        chunks.push(step.value);
        totalBytes += step.value.byteLength;
      }
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const headers =
      typeof Headers === "function" ? new Headers(response.headers) : response.headers;
    if (typeof headers?.delete === "function") {
      // response.body yields decoded bytes; strip wire encoding/length headers before rebuilding.
      headers.delete("content-encoding");
      headers.delete("content-length");
    }
    return new Response(merged, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch {
    return undefined;
  } finally {
    clearTimeout(maxTimer);
  }
}

async function precacheSingleAsset(store, assetUrl) {
  const cached = await store
    .open(ASSET_CACHE)
    .then((cache) => cache.match(assetUrl, { ignoreVary: true }))
    .catch(() => undefined);
  if (cached && !isHtmlContentType(cached)) return "ok";
  if (cached) {
    await store
      .open(ASSET_CACHE)
      .then((cache) => cache.delete(assetUrl, { ignoreVary: true }))
      .catch(() => undefined);
  }

  const existingWrite = inFlightAssetWrites.get(assetUrl);
  if (existingWrite) {
    const writeResult = await raceTimeout(existingWrite, assetBodyMaxTimeout, "timeout");
    if (writeResult === "unauthorized") return "unauthorized";
    if (writeResult === "ok") {
      const afterWrite = await store
        .open(ASSET_CACHE)
        .then((cache) => cache.match(assetUrl, { ignoreVary: true }))
        .catch(() => undefined);
      if (afterWrite && !isHtmlContentType(afterWrite)) return "ok";
    }
  }

  const existingPrecache = inFlightAssetPrecaches.get(assetUrl);
  if (existingPrecache) {
    const sharedResult = await raceTimeout(existingPrecache, assetBodyMaxTimeout, "timeout");
    if (sharedResult === "ok" || sharedResult === "unauthorized") return sharedResult;
  }

  const controller = new AbortController();
  inFlightAssetPrecacheControllers.add(controller);
  const task = (async () => {
    try {
      const response = await fetchWithTimeout(
        assetUrl,
        { credentials: "same-origin" },
        controller,
        assetRequestTimeout,
      );
      if (!response) return "failed";
      if (response.status === 401) return "unauthorized";
      if (response.status !== 200 || response.redirected || isHtmlContentType(response)) {
        return "failed";
      }
      const buffered = await bufferResponseWithIdleTimeout(response, controller);
      if (!buffered) return "failed";
      const written = await writeAssetToCache(store, assetUrl, buffered);
      return written ? "ok" : "failed";
    } catch {
      return "failed";
    } finally {
      inFlightAssetPrecacheControllers.delete(controller);
      if (inFlightAssetPrecaches.get(assetUrl) === task) {
        inFlightAssetPrecaches.delete(assetUrl);
      }
    }
  })();
  inFlightAssetPrecaches.set(assetUrl, task);
  return task;
}

async function precacheShellAssets(store, assetUrls, expectedGeneration) {
  if (assetUrls.length === 0) return "ok";
  const results = await Promise.all(
    assetUrls.map((assetUrl) => precacheSingleAsset(store, assetUrl)),
  );
  if (expectedGeneration !== shellCacheGeneration) return "aborted";
  if (results.includes("unauthorized")) return "unauthorized";
  return results.every((result) => result === "ok") ? "ok" : "failed";
}

function putShellCache(shellKey, response, expectedGeneration, scope = scopeBaseUrl()) {
  const store = cachesStore();
  if (!store || !isHtmlShellResponse(response)) return Promise.resolve("skipped");
  if (expectedGeneration !== shellCacheGeneration) return Promise.resolve("aborted");
  const copy = response.clone();
  const inspectCopy = response.clone();
  return (async () => {
    const assetUrls = extractShellAssetUrls(await readHtmlText(inspectCopy), scope);
    if (expectedGeneration !== shellCacheGeneration) return "aborted";
    pinCandidateAssets(assetUrls);
    try {
      if (assetUrls.length > 0) {
        const precacheStatus = await precacheShellAssets(store, assetUrls, expectedGeneration);
        if (precacheStatus !== "ok") return precacheStatus;
      }
      return await enqueueShellCache(async () => {
        if (expectedGeneration !== shellCacheGeneration) return "aborted";
        if (assetUrls.length > 0 && !(await areAssetsCached(store, assetUrls))) {
          return "failed";
        }
        try {
          const cache = await store.open(SHELL_CACHE);
          if (expectedGeneration !== shellCacheGeneration) return "aborted";
          await cache.put(shellKey, copy);
          return "ok";
        } catch {
          // Quota or private-browsing storage restrictions must never break navigation.
          return "failed";
        }
      });
    } finally {
      unpinCandidateAssets(assetUrls);
    }
  })();
}

async function fetchWithTimeout(
  request,
  init,
  controller = new AbortController(),
  timeoutMs = requestTimeout,
) {
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return init === undefined
      ? await fetch(request, { signal: controller.signal })
      : await fetch(request, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function revalidateShell(request, shellKey, scope = scopeBaseUrl()) {
  const generation = shellCacheGeneration;
  const controller = new AbortController();
  inFlightRevalidations.add(controller);
  try {
    const response = await fetchWithTimeout(request, { cache: "no-cache" }, controller);
    if (generation !== shellCacheGeneration) return;
    if (response.status === 401) {
      await clearShellCache();
      return;
    }
    const status = await putShellCache(shellKey, response, generation, scope);
    if (status === "unauthorized" && generation === shellCacheGeneration) {
      await clearShellCache();
    }
  } catch {
    // Keep the cached shell while cellular/VPN wakes up; WebSocket recovery handles live state.
  } finally {
    inFlightRevalidations.delete(controller);
  }
}

async function navigate(event) {
  const { request } = event;
  const url = new URL(request.url);
  const scope = scopeBaseUrl();
  const store = cachesStore();
  const shellEligible = Boolean(store) && isCacheableShellNavigation(request, url, scope);
  const shellKey = scope.href;
  const explicitReload = request.cache === "reload" || request.cache === "no-cache";

  if (shellEligible && !explicitReload) {
    const cached = await getUsableCachedShell(store, shellKey, scope);
    if (cached) {
      event.waitUntil?.(revalidateShell(request, shellKey, scope));
      return cached;
    }
  }

  const generation = shellCacheGeneration;
  try {
    const response = await fetchWithTimeout(request);
    if (response.status === 401) {
      event.waitUntil?.(clearShellCache());
      return response;
    }
    if ([502, 503, 504].includes(response.status)) {
      if (shellEligible) {
        const cached = await getUsableCachedShell(store, shellKey, scope);
        if (cached) return cached;
      }
      return offlineResponse();
    }
    if (shellEligible && isHtmlShellResponse(response)) {
      event.waitUntil?.(putShellCache(shellKey, response, generation, scope));
    }
    return response;
  } catch {
    if (shellEligible) {
      const cached = await getUsableCachedShell(store, shellKey, scope);
      if (cached) return cached;
    }
    return offlineResponse();
  }
}

async function serveImmutableAsset(event) {
  const store = cachesStore();
  const { request } = event;
  const assetUrl = request.url;
  const scope = scopeBaseUrl();
  const cached = await store
    .open(ASSET_CACHE)
    .then((cache) => cache.match(request, { ignoreVary: true }))
    .catch(() => undefined);
  if (cached && !isHtmlContentType(cached)) return cached;
  if (cached) {
    await store
      .open(ASSET_CACHE)
      .then((cache) => cache.delete(request, { ignoreVary: true }))
      .catch(() => undefined);
  }

  let resolveWrite;
  let writeSettled = false;
  const writeGate = new Promise((resolve) => {
    resolveWrite = resolve;
  });
  inFlightAssetWrites.set(assetUrl, writeGate);
  const finishWriteGate = (status) => {
    if (writeSettled) return;
    writeSettled = true;
    if (inFlightAssetWrites.get(assetUrl) === writeGate) {
      inFlightAssetWrites.delete(assetUrl);
    }
    resolveWrite(status);
  };

  let response;
  try {
    response = await fetchWithTimeout(
      request,
      undefined,
      new AbortController(),
      assetRequestTimeout,
    );
  } catch (error) {
    finishWriteGate("failed");
    if (typeof Response === "function") {
      return new Response("", { status: 503, headers: { "cache-control": "no-store" } });
    }
    throw error;
  }

  if (response && response.status === 401) {
    finishWriteGate("unauthorized");
    event.waitUntil?.(clearShellCache());
    return response;
  }

  if (response && (response.status === 404 || isHtmlContentType(response))) {
    finishWriteGate("failed");
    event.waitUntil?.(clearShellCacheIfAssetRequired(store, assetUrl, scope));
    return response;
  }

  if (
    response &&
    response.status === 200 &&
    !response.redirected &&
    typeof response.clone === "function"
  ) {
    const copy = response.clone();
    const writeTask = raceTimeout(
      writeAssetToCache(store, assetUrl, copy).then((written) => (written ? "ok" : "failed")),
      assetBodyMaxTimeout,
      "timeout",
    ).then((status) => {
      finishWriteGate(status);
      return status === "ok";
    });
    event.waitUntil?.(writeTask);
  } else {
    finishWriteGate("failed");
  }
  return response;
}

function offlineResponse() {
  const zh = navigator.language.startsWith("zh");
  const title = zh ? "正在连接…" : "Connecting…";
  const connecting = zh
    ? "正在自动重连，连接恢复后将继续打开。"
    : "Reconnecting automatically. Your page will open when ready.";
  const network = zh
    ? "等待网络恢复，将自动重连。"
    : "Waiting for your network. We'll reconnect automatically.";
  const help = zh
    ? "连接耗时较长，请检查网络并确认电脑上的 Web 正在运行。"
    : "This is taking longer than expected. Check your network and that Web is running on your computer.";
  return new Response(
    `<!doctype html>
<html lang="${zh ? "zh" : "en"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; color: #202124; background: #f7f7f8; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
    main { width: 100%; max-width: 440px; text-align: center; }
    h1 { font-size: 1.25rem; }
    .spinner { width: 28px; height: 28px; margin: auto; border: 3px solid #8884; border-top-color: currentColor; border-radius: 50%; animation: spin 1s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }
    p { line-height: 1.6; }
    #address { overflow-wrap: anywhere; font-size: 0.875rem; color: #5f6368; }
    button { font: inherit; padding: 12px 24px; border: 1px solid #767676; border-radius: 8px; color: inherit; background: transparent; cursor: pointer; }
    @media (prefers-color-scheme: dark) {
      :root { color: #f1f3f4; background: #202124; }
      #address { color: #bdc1c6; }
    }
  </style>
</head>
<body>
  <main>
    <div class="spinner" aria-hidden="true"></div>
    <h1>${title}</h1>
    <p id="description" role="status"></p>
    <div id="help" hidden>
      <p>${help}</p>
      <p id="address"></p>
    </div>
    <button type="button" id="retry">${zh ? "重试" : "Retry"}</button>
  </main>
  <script>
    let pending = false;
    let navigating = false;
    let retryTimer;
    let retryDelay = 1000;
    function updateDescription() {
      document.getElementById("description").textContent = navigator.onLine
        ? ${JSON.stringify(connecting)}
        : ${JSON.stringify(network)};
    }
    async function probe() {
      if (pending || navigating) return;
      clearTimeout(retryTimer);
      pending = true;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ${requestTimeout});
      try {
        const response = await fetch(location.href, { cache: "no-store", signal: controller.signal });
        void response.body?.cancel().catch(() => {});
        if (![502, 503, 504].includes(response.status)) {
          navigating = true;
          location.reload();
        }
      } catch {
        // Keep the loading state while the connection recovers.
      } finally {
        clearTimeout(timer);
        pending = false;
        if (!navigating) {
          retryTimer = setTimeout(probe, retryDelay);
          retryDelay = Math.min(retryDelay * 2, 10000);
        }
      }
    }
    function retry() {
      retryDelay = 1000;
      probe();
    }
    document.getElementById("address").textContent = location.href;
    document.getElementById("retry").addEventListener("click", retry);
    updateDescription();
    setTimeout(() => { document.getElementById("help").hidden = false; }, 30000);
    probe();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") retry();
    });
    window.addEventListener("online", () => {
      updateDescription();
      retry();
    });
    window.addEventListener("offline", updateDescription);
    navigator.serviceWorker.addEventListener("message", (event) => {
      const { type, sessionId, roomId } = event.data;
      if (type === "codexhost/open-session") {
        if (typeof roomId === "string" && roomId.length > 0) {
          location.href = "./?room=" + encodeURIComponent(roomId);
        } else if (typeof sessionId === "string") {
          location.href = "./?session=" + encodeURIComponent(sessionId);
        }
      }
    });
  </script>
</body>
</html>`,
    {
      status: 503,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

async function pushRequest(method, args) {
  const response = await fetch(new URL(`api/${method}`, self.registration.scope).href, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: crypto.randomUUID(),
      method,
      payload: { args },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = await response.json();
  if (!envelope.result.ok) throw new Error(envelope.result.error.message);
  return envelope.result.value;
}

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      let applicationServerKey = event.oldSubscription?.options?.applicationServerKey;
      if (!applicationServerKey) {
        const { publicKey } = await pushRequest("codexhost/pushConfig", {});
        const padding = "=".repeat((4 - (publicKey.length % 4)) % 4);
        const raw = atob((publicKey + padding).replace(/-/gu, "+").replace(/_/gu, "/"));
        applicationServerKey = Uint8Array.from(raw, (character) => character.charCodeAt(0));
      }
      const subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      await pushRequest("codexhost/pushSubscribe", {
        subscription: subscription.toJSON(),
        previousEndpoint: event.oldSubscription?.endpoint,
        userAgent: navigator.userAgent,
      });
    })(),
  );
});

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { title: "CodexHost", body: event.data ? event.data.text() : "" };
  }
  const hostId = typeof message.hostId === "string" ? message.hostId.trim() : "";
  const hostName = typeof message.hostName === "string" ? message.hostName.trim() : "";
  event.waitUntil(
    (async () => {
      // Web Push requires a visible notification even while the app is in the foreground.
      await self.registration.showNotification(message.title || "CodexHost", {
        body: message.body || "",
        tag: message.tag || undefined,
        renotify: Boolean(message.tag),
        icon: "icon-192.png",
        badge: "icon-192.png",
        data: {
          url: message.url || "./",
          sessionId: message.sessionId,
          roomId: message.roomId,
          ...(hostId ? { hostId } : {}),
          ...(hostName ? { hostName } : {}),
        },
        requireInteraction: message.kind === "approval" || message.kind === "question",
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "./", self.registration.scope).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (client.url.startsWith(self.registration.scope)) {
          await client.focus();
          const roomId = event.notification.data?.roomId;
          const hostId = event.notification.data?.hostId;
          const hostName = event.notification.data?.hostName;
          client.postMessage({
            type: "codexhost/open-session",
            sessionId: event.notification.data?.sessionId,
            ...(typeof roomId === "string" && roomId.length > 0 ? { roomId } : {}),
            ...(typeof hostId === "string" && hostId.length > 0 ? { hostId } : {}),
            ...(typeof hostName === "string" && hostName.length > 0 ? { hostName } : {}),
          });
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
