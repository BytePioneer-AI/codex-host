/**
 * Push notification host-binding, URL routing, and best-effort Web Push unsubscription
 * helpers for Relay v2 Web Shell.
 */

const PUSH_NOTICE_SESSION_KEY = "codexhost.relayV2.pushNotice.v1";
export const PUSH_REBIND_STORAGE_KEY = "codexhost.relayV2.pushRebindPending.v1";
const DEFAULT_PUSH_UNSUBSCRIBE_TIMEOUT_MS = 2500;
const DEFAULT_PUSH_REBIND_TIMEOUT_MS = 4000;

function trimString(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Parse push-notification navigation query parameters from `location.search`.
 * Returns `null` when the URL does not carry push host-routing intent.
 */
export function parsePushNavigationSearch(search) {
  if (typeof search !== "string" || search.length === 0) return null;
  const params = new URLSearchParams(search);
  const hostId = trimString(params.get("hostId"));
  const hostName = trimString(params.get("hostName"));
  const sessionId = trimString(params.get("session"));
  const roomId = trimString(params.get("room"));
  const hostBindingMissing = params.get("pushMissingHost") === "1";
  if (!hostId && !hostBindingMissing) return null;
  return {
    hostId,
    hostName,
    sessionId,
    roomId,
    hostBindingMissing,
  };
}

/**
 * Strip push routing query parameters from `location.search`, optionally preserving
 * `session` / `room` so the mounted Web UI can navigate into the target conversation.
 */
export function buildCleanSearchAfterPush(search, { keepTarget = false } = {}) {
  const params = new URLSearchParams(typeof search === "string" ? search : "");
  params.delete("hostId");
  params.delete("hostName");
  params.delete("pushMissingHost");
  if (!keepTarget) {
    params.delete("session");
    params.delete("room");
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : "";
}

/** Build a root-relative path carrying hostId and target session/room parameters. */
export function buildNotificationTargetPath({
  hostId = "",
  hostName = "",
  sessionId = "",
  roomId = "",
} = {}) {
  const params = new URLSearchParams();
  const cleanHostId = trimString(hostId);
  const cleanHostName = trimString(hostName);
  const cleanSessionId = trimString(sessionId);
  const cleanRoomId = trimString(roomId);
  if (cleanHostId) params.set("hostId", cleanHostId);
  if (cleanHostName) params.set("hostName", cleanHostName);
  if (cleanRoomId) params.set("room", cleanRoomId);
  else if (cleanSessionId) params.set("session", cleanSessionId);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

/**
 * Resolve a saved host strictly by `hostId` (fail-closed).
 * Never falls back to an unrelated saved host when `hostId` is missing or unknown.
 */
export function resolveSavedHostByPushTarget(
  savedHosts,
  { hostId = "", hostBindingMissing = false } = {},
) {
  const cleanHostId = trimString(hostId);
  if (hostBindingMissing || !cleanHostId) {
    return { status: "missing-host-binding", host: null, hostId: "" };
  }
  const list = Array.isArray(savedHosts) ? savedHosts : [];
  const matched = list.find((entry) => trimString(entry?.hostId) === cleanHostId) || null;
  if (matched) {
    return { status: "matched", host: matched, hostId: cleanHostId };
  }
  return { status: "unmatched", host: null, hostId: cleanHostId };
}

/** Mask or shorten a hostId for user-facing unmatched-computer notices. */
export function formatShortPushHostId(hostId) {
  const clean = trimString(hostId);
  if (!clean) return "";
  if (clean.length <= 10) return clean;
  return `${clean.slice(0, 8)}…`;
}

export function saveFlashPushNotice(notice) {
  try {
    if (!notice) {
      sessionStorage.removeItem(PUSH_NOTICE_SESSION_KEY);
      return;
    }
    sessionStorage.setItem(PUSH_NOTICE_SESSION_KEY, JSON.stringify(notice));
  } catch {
    // ignore storage errors
  }
}

export function consumeFlashPushNotice() {
  try {
    const raw = sessionStorage.getItem(PUSH_NOTICE_SESSION_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(PUSH_NOTICE_SESSION_KEY);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.kind !== "unmatched" && parsed.kind !== "missing-host-binding") return null;
    return {
      kind: parsed.kind,
      hostId: trimString(parsed.hostId),
      hostName: trimString(parsed.hostName),
    };
  } catch {
    return null;
  }
}

/** Read the current browser PushSubscription if available (bounded timeout). */
export async function getCurrentBrowserPushSubscription(timeoutMs = 500) {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    const sw = navigator.serviceWorker;
    let reg = typeof sw.getRegistration === "function" ? await sw.getRegistration() : null;
    if (!reg && sw.ready) {
      reg = await Promise.race([
        sw.ready,
        new Promise((resolve) => setTimeout(() => resolve(null), Math.max(50, timeoutMs))),
      ]);
    }
    const sub = await reg?.pushManager?.getSubscription?.();
    return sub && typeof sub.endpoint === "string" && sub.endpoint.trim() ? sub : null;
  } catch {
    return null;
  }
}

/** Read the current browser PushSubscription endpoint if available (bounded timeout). */
export async function getCurrentBrowserPushEndpoint(timeoutMs = 500) {
  const sub = await getCurrentBrowserPushSubscription(timeoutMs);
  return trimString(sub?.endpoint);
}

/** Read saved hostIds awaiting silent Web Push rebinding after a subscription rotation. */
export function loadPendingPushRebindHostIds() {
  try {
    const raw = localStorage.getItem(PUSH_REBIND_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.hostIds)
        ? parsed.hostIds
        : [];
    const out = [];
    const seen = new Set();
    for (const item of list) {
      const id = trimString(item);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function savePendingPushRebindHostIds(hostIds) {
  try {
    const clean = [];
    const seen = new Set();
    for (const item of Array.isArray(hostIds) ? hostIds : []) {
      const id = trimString(item);
      if (id && !seen.has(id)) {
        seen.add(id);
        clean.push(id);
      }
    }
    if (clean.length === 0) {
      localStorage.removeItem(PUSH_REBIND_STORAGE_KEY);
      return;
    }
    localStorage.setItem(
      PUSH_REBIND_STORAGE_KEY,
      JSON.stringify({ hostIds: clean, rotatedAt: Date.now() }),
    );
  } catch {
    // ignore storage errors
  }
}

export function markHostsPendingPushRebind(hostIds) {
  const existing = loadPendingPushRebindHostIds();
  savePendingPushRebindHostIds([...existing, ...(Array.isArray(hostIds) ? hostIds : [])]);
}

export function clearHostPendingPushRebind(hostId) {
  const cleanId = trimString(hostId);
  if (!cleanId) return;
  const existing = loadPendingPushRebindHostIds();
  if (!existing.includes(cleanId)) return;
  savePendingPushRebindHostIds(existing.filter((id) => id !== cleanId));
}

export function hasPendingPushRebind(hostId) {
  const cleanId = trimString(hostId);
  if (!cleanId) return false;
  return loadPendingPushRebindHostIds().includes(cleanId);
}

function urlBase64ToBytes(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/gu, "+").replace(/_/gu, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function vapidKeysMatch(existingKey, expectedKey) {
  if (existingKey === null || existingKey === undefined) return false;
  const actual =
    existingKey instanceof ArrayBuffer
      ? new Uint8Array(existingKey)
      : ArrayBuffer.isView(existingKey)
        ? new Uint8Array(existingKey.buffer, existingKey.byteOffset, existingKey.byteLength)
        : null;
  if (!actual || actual.byteLength !== expectedKey.byteLength) return false;
  for (let i = 0; i < actual.byteLength; i += 1) {
    if (actual[i] !== expectedKey[i]) return false;
  }
  return true;
}

/**
 * Invalidate the browser's current PushSubscription when any removed host could not be
 * unsubscribed online or when no saved hosts remain. When remaining hosts exist and
 * notification permission is granted, record them for silent rebind on next ready connection.
 */
export async function rotatePushSubscriptionIfNeeded({
  removedProfiles = [],
  remainingProfiles = [],
  unsubscribeResults = [],
  subscription = null,
  permission = typeof Notification !== "undefined" ? Notification.permission : "default",
} = {}) {
  for (const removed of Array.isArray(removedProfiles) ? removedProfiles : []) {
    clearHostPendingPushRebind(removed?.hostId);
  }

  const remainingHostIds = [];
  const seenRemaining = new Set();
  for (const host of Array.isArray(remainingProfiles) ? remainingProfiles : []) {
    const id = trimString(host?.hostId);
    if (id && !seenRemaining.has(id)) {
      seenRemaining.add(id);
      remainingHostIds.push(id);
    }
  }

  const anyFailed = Array.isArray(unsubscribeResults) && unsubscribeResults.some((ok) => !ok);
  const noRemaining = remainingHostIds.length === 0;
  if (!subscription || (!anyFailed && !noRemaining)) {
    return { rotated: false, unsubscribedBrowser: false, pendingHostIds: [] };
  }

  let unsubscribedBrowser = false;
  try {
    if (typeof subscription.unsubscribe === "function") {
      unsubscribedBrowser = Boolean(await subscription.unsubscribe());
    }
  } catch {
    unsubscribedBrowser = false;
  }

  if (remainingHostIds.length > 0 && permission === "granted") {
    markHostsPendingPushRebind(remainingHostIds);
    return { rotated: true, unsubscribedBrowser, pendingHostIds: remainingHostIds };
  }
  if (noRemaining) {
    savePendingPushRebindHostIds([]);
  }
  return { rotated: true, unsubscribedBrowser, pendingHostIds: [] };
}

/**
 * Silently re-subscribe and register Web Push for a remaining computer marked pending
 * after an offline-host subscription rotation. Reuses the standard `pushConfig` +
 * `pushSubscribe` RPC contract over the active ready `RelayV2MuxSession`.
 */
export async function rebindHostWebPushIfPending(
  profile,
  session,
  {
    getRegistration = null,
    permission = typeof Notification !== "undefined" ? Notification.permission : "default",
    userAgent = typeof navigator !== "undefined" ? navigator.userAgent || "" : "",
    otherHostIds = [],
    timeoutMs = DEFAULT_PUSH_REBIND_TIMEOUT_MS,
  } = {},
) {
  const hostId = trimString(profile?.hostId);
  if (!hostId || !hasPendingPushRebind(hostId)) {
    return { attempted: false, rebound: false };
  }
  if (permission !== "granted") {
    clearHostPendingPushRebind(hostId);
    return { attempted: false, rebound: false };
  }
  if (!session || session.state !== "ready") {
    return { attempted: false, rebound: false };
  }

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  const runRpc = async (method, args) => {
    const res = await session.fetchOverMux({
      method: "POST",
      path: `/api/${method}`,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "client-request",
        rpcId: `push-rebind-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        method,
        payload: { args },
      }),
      signal: controller?.signal || null,
    });
    if (!res || typeof res.status !== "number" || res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${String(res?.status ?? 0)}`);
    }
    const text =
      res.body instanceof Uint8Array
        ? new TextDecoder().decode(res.body)
        : typeof res.body === "string"
          ? res.body
          : "";
    const parsed = text ? JSON.parse(text) : {};
    if (!parsed?.result?.ok) {
      throw new Error(parsed?.result?.error?.message || "Push RPC failed");
    }
    return parsed.result.value;
  };

  try {
    const task = (async () => {
      const reg =
        typeof getRegistration === "function"
          ? await getRegistration()
          : typeof navigator !== "undefined" && "serviceWorker" in navigator
            ? (await navigator.serviceWorker.getRegistration?.()) ||
              (await navigator.serviceWorker.ready)
            : null;
      if (!reg?.pushManager) return { attempted: true, rebound: false };

      const config = await runRpc("codexhost/pushConfig", {});
      const publicKey = trimString(config?.publicKey);
      if (!publicKey) return { attempted: true, rebound: false };
      const expectedKey = urlBase64ToBytes(publicKey);

      let subscription = await reg.pushManager.getSubscription();
      let previousEndpoint = "";
      if (
        subscription &&
        !vapidKeysMatch(subscription.options?.applicationServerKey, expectedKey)
      ) {
        previousEndpoint = trimString(subscription.endpoint);
        await subscription.unsubscribe().catch(() => false);
        const affectedOtherHostIds = (Array.isArray(otherHostIds) ? otherHostIds : [])
          .map((id) => trimString(id))
          .filter((id) => id && id !== hostId);
        if (affectedOtherHostIds.length > 0) {
          markHostsPendingPushRebind(affectedOtherHostIds);
        }
        subscription = null;
      }
      if (!subscription) {
        subscription = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey,
        });
      }
      const subJson =
        typeof subscription.toJSON === "function" ? subscription.toJSON() : subscription;
      await runRpc("codexhost/pushSubscribe", {
        subscription: subJson,
        ...(previousEndpoint ? { previousEndpoint } : {}),
        ...(userAgent ? { userAgent } : {}),
      });
      clearHostPendingPushRebind(hostId);
      return { attempted: true, rebound: true, endpoint: trimString(subscription.endpoint) };
    })();

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(
        () => {
          try {
            controller?.abort();
          } catch {
            // ignore
          }
          reject(new Error("push rebind timed out"));
        },
        Math.max(200, timeoutMs),
      );
    });

    return await Promise.race([task, timeoutPromise]);
  } catch {
    return { attempted: true, rebound: false };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Best-effort `codexhost/pushUnsubscribe` call against one target computer over either
 * an active ready session or a short-lived temporary RelayV2MuxSession.
 * Always settles within `timeoutMs` and never throws.
 */
export async function unsubscribeHostWebPush(
  profile,
  {
    endpoint = "",
    activeSession = null,
    createSession = null,
    timeoutMs = DEFAULT_PUSH_UNSUBSCRIBE_TIMEOUT_MS,
  } = {},
) {
  const cleanEndpoint = trimString(endpoint);
  if (!cleanEndpoint || !profile || !trimString(profile.hostId)) return false;

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  let tempSession = null;
  try {
    const body = JSON.stringify({
      type: "client-request",
      rpcId: `push-unsub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      method: "codexhost/pushUnsubscribe",
      payload: { args: { endpoint: cleanEndpoint } },
    });
    const session =
      activeSession && activeSession.state === "ready"
        ? activeSession
        : typeof createSession === "function" &&
            trimString(profile.relayUrl) &&
            trimString(profile.key)
          ? (tempSession = createSession(profile))
          : null;
    if (!session) return false;

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(
        () => {
          try {
            controller?.abort();
          } catch {
            // ignore
          }
          reject(new Error("push unsubscribe timed out"));
        },
        Math.max(100, timeoutMs),
      );
    });

    if (tempSession && typeof tempSession.start === "function") {
      tempSession.start();
    }

    const task = (async () => {
      const res = await session.fetchOverMux({
        method: "POST",
        path: "/api/codexhost/pushUnsubscribe",
        headers: { "content-type": "application/json" },
        body,
        signal: controller?.signal || null,
      });
      if (!res || typeof res.status !== "number" || res.status < 200 || res.status >= 300) {
        return false;
      }
      const text =
        res.body instanceof Uint8Array
          ? new TextDecoder().decode(res.body)
          : typeof res.body === "string"
            ? res.body
            : "";
      const parsed = text ? JSON.parse(text) : {};
      return Boolean(parsed?.result?.ok);
    })();

    return await Promise.race([task, timeoutPromise]);
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (tempSession && typeof tempSession.close === "function") {
      try {
        tempSession.close();
      } catch {
        // ignore
      }
    }
  }
}
