/* CodexHost service worker: instant App Shell recovery, offline navigation, Web Push and notification clicks. */

const SHELL_CACHE = "codexhost-shell-v1";
const ASSET_CACHE = "codexhost-assets-v1";
const MAX_ASSET_ENTRIES = 96;
const requestTimeout = 10_000;
let shellCacheGeneration = 0;
let shellCacheQueue = Promise.resolve();
const inFlightRevalidations = new Set();

function cachesStore() {
  return typeof caches !== "undefined" ? caches : self.caches;
}

function scopeBaseUrl() {
  return new URL(self.registration?.scope || "./", self.location?.href || "https://localhost/");
}

function enqueueShellCache(task) {
  const next = shellCacheQueue.then(task, task);
  shellCacheQueue = next.catch(() => undefined);
  return next;
}

function clearShellCache() {
  shellCacheGeneration += 1;
  for (const controller of inFlightRevalidations) {
    controller.abort();
  }
  inFlightRevalidations.clear();
  return enqueueShellCache(async () => {
    const store = cachesStore();
    if (!store) return;
    await store.delete(SHELL_CACHE).catch(() => false);
  });
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const store = cachesStore();
      if (store && typeof store.keys === "function") {
        const keys = await store.keys().catch(() => []);
        await Promise.all(
          keys
            .filter(
              (key) => key.startsWith("codexhost-") && key !== SHELL_CACHE && key !== ASSET_CACHE,
            )
            .map((key) => store.delete(key).catch(() => false)),
        );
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

function isCacheableShellNavigation(request, url, scope) {
  if ((request.method ?? "GET") !== "GET") return false;
  if (url.searchParams.has("token") || url.searchParams.has("extensions")) return false;
  const indexPathname = new URL("index.html", scope).pathname;
  return url.pathname === scope.pathname || url.pathname === indexPathname;
}

function isHtmlShellResponse(response) {
  if (!response || response.status !== 200 || response.redirected) return false;
  if (typeof response.clone !== "function") return false;
  const contentType = response.headers?.get?.("content-type") ?? "";
  return contentType.includes("text/html");
}

function putShellCache(shellKey, response, expectedGeneration) {
  const store = cachesStore();
  if (!store || !isHtmlShellResponse(response)) return Promise.resolve();
  if (expectedGeneration !== shellCacheGeneration) return Promise.resolve();
  const copy = response.clone();
  return enqueueShellCache(async () => {
    if (expectedGeneration !== shellCacheGeneration) return;
    try {
      const cache = await store.open(SHELL_CACHE);
      if (expectedGeneration !== shellCacheGeneration) return;
      await cache.put(shellKey, copy);
    } catch {
      // Quota or private-browsing storage restrictions must never break navigation.
    }
  });
}

async function fetchWithTimeout(request, init, controller = new AbortController()) {
  const timer = setTimeout(() => controller.abort(), requestTimeout);
  try {
    return init === undefined
      ? await fetch(request, { signal: controller.signal })
      : await fetch(request, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function revalidateShell(request, shellKey) {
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
    await putShellCache(shellKey, response, generation);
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
    const cached = await store
      .open(SHELL_CACHE)
      .then((cache) => cache.match(shellKey))
      .catch(() => undefined);
    if (cached) {
      event.waitUntil?.(revalidateShell(request, shellKey));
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
        const cached = await store
          .open(SHELL_CACHE)
          .then((cache) => cache.match(shellKey))
          .catch(() => undefined);
        if (cached) return cached;
      }
      return offlineResponse();
    }
    if (shellEligible && isHtmlShellResponse(response)) {
      event.waitUntil?.(putShellCache(shellKey, response, generation));
    }
    return response;
  } catch {
    if (shellEligible) {
      const cached = await store
        .open(SHELL_CACHE)
        .then((cache) => cache.match(shellKey))
        .catch(() => undefined);
      if (cached) return cached;
    }
    return offlineResponse();
  }
}

async function serveImmutableAsset(event) {
  const store = cachesStore();
  const { request } = event;
  const cached = await store
    .open(ASSET_CACHE)
    .then((cache) => cache.match(request))
    .catch(() => undefined);
  if (cached) return cached;

  const response = await fetch(request);
  if (
    response &&
    response.status === 200 &&
    !response.redirected &&
    typeof response.clone === "function"
  ) {
    const copy = response.clone();
    event.waitUntil?.(
      (async () => {
        try {
          const cache = await store.open(ASSET_CACHE);
          await cache.put(request, copy);
          if (typeof cache.keys === "function") {
            const keys = await cache.keys();
            if (keys.length > MAX_ASSET_ENTRIES) {
              await Promise.all(
                keys
                  .slice(0, keys.length - MAX_ASSET_ENTRIES)
                  .map((oldKey) => cache.delete(oldKey)),
              );
            }
          }
        } catch {
          // Best-effort immutable bundle cache.
        }
      })(),
    );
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
      if (type === "codexhost/open-room" && typeof roomId === "string" && roomId.length > 0) {
        location.href = "./?room=" + encodeURIComponent(roomId);
      } else if (type === "codexhost/open-session") {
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
  event.waitUntil(
    (async () => {
      // Web Push requires a visible notification even while the app is in the foreground.
      await self.registration.showNotification(message.title || "CodexHost", {
        body: message.body || "",
        tag: message.tag || undefined,
        renotify: Boolean(message.tag),
        icon: "icon-192.png",
        badge: "icon-192.png",
        data: { url: message.url || "./", sessionId: message.sessionId, roomId: message.roomId },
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
          if (typeof roomId === "string" && roomId.length > 0) {
            client.postMessage({
              type: "codexhost/open-room",
              roomId,
            });
          } else {
            client.postMessage({
              type: "codexhost/open-session",
              sessionId: event.notification.data?.sessionId,
            });
          }
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
