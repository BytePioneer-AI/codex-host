/**
 * Unified Durable Objects Account Signaling client module for Relay v2 Web Shell.
 *
 * Encapsulates isolated `signalToken` minting, unified `Retry-After` / `signal_disabled`
 * cooldown gating (even with cached tokens), authoritative `signalManaged` device merging,
 * weak-network device catalog caching, and 1-RTT DO WebSocket E2EE pairing.
 */

import { bytesToBase64Url } from "./crypto.js";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  generateEphemeralPairKeyPair,
  mergeRelayOnlineHostsWithDirectory,
  resolveAccountApiBaseUrl,
} from "./account-pair.js";

export const ACCOUNT_DEVICES_CACHE_STORAGE_KEY = "codexhost.account.devicesCache.v1";
export const SIGNAL_SUBPROTOCOL = "codexhost-signal-v1";
export const SIGNAL_TOKEN_SUBPROTOCOL_PREFIX = "codexhost-sig.";
export const SIGNAL_DEFAULT_PAIR_TIMEOUT_MS = 15_000;
export const SIGNAL_FINALIZE_ACK_TIMEOUT_MS = 800;
export const SIGNAL_TOKEN_REFRESH_MARGIN_MS = 60_000;
export const SIGNAL_MIN_RETRY_AFTER_MS = 1_000;
export const SIGNAL_MAX_RETRY_AFTER_MS = 30 * 60 * 1000;
export const SIGNAL_DEFAULT_DISABLED_RETRY_MS = 15 * 60 * 1000;
export const SIGNAL_WS_CLOSE_DISABLED = 4410;
export const SIGNAL_WS_CLOSE_REVOKED = 4401;
export const SIGNAL_WS_CLOSE_ACCOUNT_DISABLED = 4403;

function createSignalError(message, code, status = 0) {
  const err = new Error(message);
  err.code = code;
  if (status) err.status = status;
  return err;
}

function createSignalAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  err.code = "ABORTED";
  return err;
}

export function parseSignalRetryAfterMs(headers, data, nowMs = Date.now()) {
  const clamp = (ms) =>
    Math.min(SIGNAL_MAX_RETRY_AFTER_MS, Math.max(SIGNAL_MIN_RETRY_AFTER_MS, Math.round(ms)));

  const headerValue =
    typeof headers?.get === "function"
      ? headers.get("retry-after")
      : typeof headers?.["retry-after"] === "string"
        ? headers["retry-after"]
        : null;

  if (typeof headerValue === "string" && headerValue.trim()) {
    const trimmed = headerValue.trim();
    if (/^\d+$/.test(trimmed)) {
      const sec = Number.parseInt(trimmed, 10);
      if (Number.isFinite(sec) && sec > 0) return clamp(sec * 1000);
    } else {
      const parsedMs = Date.parse(trimmed);
      if (Number.isFinite(parsedMs) && parsedMs > nowMs) {
        return clamp(parsedMs - nowMs);
      }
    }
  }

  const bodySec = Number(data?.retryAfterSec);
  if (Number.isFinite(bodySec) && bodySec > 0) {
    return clamp(bodySec * 1000);
  }
  return null;
}

export function resolveSignalWsUrl(signalUrl, accountBaseUrl) {
  const normalizedBase = resolveAccountApiBaseUrl(accountBaseUrl);
  let baseParsed;
  try {
    baseParsed = new URL(normalizedBase);
  } catch {
    return null;
  }
  const allowInsecureWs = baseParsed.protocol === "http:";

  const candidate =
    typeof signalUrl === "string" && signalUrl.trim()
      ? signalUrl.trim()
      : `${normalizedBase.replace(/^http/i, "ws")}/v1/signal/ws`;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") {
    parsed.protocol = "wss:";
  } else if (parsed.protocol === "http:" && allowInsecureWs) {
    parsed.protocol = "ws:";
  }

  if (parsed.protocol === "wss:") {
    return parsed.toString();
  }
  if (parsed.protocol === "ws:" && allowInsecureWs) {
    return parsed.toString();
  }
  return null;
}

export function loadCachedAccountDevices(storage, userId) {
  if (!storage || typeof userId !== "string" || !userId.trim()) return [];
  try {
    const raw = storage.getItem?.(ACCOUNT_DEVICES_CACHE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.userId !== userId.trim() ||
      !Array.isArray(parsed.devices)
    ) {
      return [];
    }
    return parsed.devices.filter(
      (d) => d && typeof d === "object" && typeof d.deviceId === "string",
    );
  } catch {
    return [];
  }
}

export function saveCachedAccountDevices(storage, userId, devices, nowMs = Date.now()) {
  if (!storage || typeof userId !== "string" || !userId.trim() || !Array.isArray(devices)) return;
  try {
    const sanitized = devices
      .filter((d) => d && typeof d === "object" && typeof d.deviceId === "string")
      .map((d) => ({
        deviceId: d.deviceId,
        name: typeof d.name === "string" ? d.name : d.deviceId,
        platform: typeof d.platform === "string" ? d.platform : "unknown",
        appVersion: typeof d.appVersion === "string" ? d.appVersion : "",
        relayHostId: typeof d.relayHostId === "string" ? d.relayHostId : null,
        relayUrl: typeof d.relayUrl === "string" ? d.relayUrl : null,
        supportsAccountPair: Boolean(d.supportsAccountPair),
        supportsSignalPair: Boolean(d.supportsSignalPair),
        shareable: d.shareable !== false,
        shareFingerprint: typeof d.shareFingerprint === "string" ? d.shareFingerprint : "",
        reachability: typeof d.reachability === "string" ? d.reachability : "none",
        signalReachability:
          typeof d.signalReachability === "string"
            ? d.signalReachability
            : typeof d.reachability === "string"
              ? d.reachability
              : "none",
        transportKinds: Array.isArray(d.transportKinds) ? d.transportKinds.slice(0, 8) : [],
        online: Boolean(d.online),
        signalManaged: Boolean(d.signalManaged),
        signalOnline: Boolean(d.signalOnline),
        remoteAccessEnabled:
          typeof d.remoteAccessEnabled === "boolean"
            ? d.remoteAccessEnabled
            : d.shareable !== false,
        lastSeenAt: Number(d.lastSeenAt) || 0,
      }));
    storage.setItem?.(
      ACCOUNT_DEVICES_CACHE_STORAGE_KEY,
      JSON.stringify({
        userId: userId.trim(),
        updatedAt: nowMs,
        devices: sanitized,
      }),
    );
  } catch {
    // Ignore storage quota / private-mode errors.
  }
}

export function clearCachedAccountDevices(storage) {
  try {
    storage?.removeItem?.(ACCOUNT_DEVICES_CACHE_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function normalizeSignalReachability(raw) {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (lower === "global" || lower === "tailscale" || lower === "lan" || lower === "none") {
    return lower;
  }
  return "none";
}

function mapSignalDeviceToCatalogEntry(dev) {
  const signalReachability = normalizeSignalReachability(dev.reachability);
  const legacyReachability = signalReachability === "tailscale" ? "global" : signalReachability;
  const signalManaged = Boolean(dev.signalManaged);
  const signalOnline = Boolean(dev.signalOnline);
  const remoteAccessEnabled =
    typeof dev.remoteAccessEnabled === "boolean"
      ? dev.remoteAccessEnabled
      : dev.shareable !== false;
  const transportKinds = Array.isArray(dev.transportKinds)
    ? dev.transportKinds.filter((k) => typeof k === "string" && k.trim()).map((k) => k.trim())
    : [];

  return {
    deviceId: dev.deviceId,
    name: (typeof dev.name === "string" && dev.name.trim()) || dev.deviceId,
    platform: (typeof dev.platform === "string" && dev.platform.trim()) || "unknown",
    appVersion: typeof dev.appVersion === "string" ? dev.appVersion : "",
    relayHostId:
      typeof dev.relayHostId === "string" && dev.relayHostId.trim() ? dev.relayHostId.trim() : null,
    relayUrl: typeof dev.relayUrl === "string" && dev.relayUrl.trim() ? dev.relayUrl.trim() : null,
    supportsAccountPair: Boolean(dev.supportsAccountPair),
    supportsSignalPair: Boolean(dev.supportsSignalPair && signalOnline),
    shareable: remoteAccessEnabled,
    shareFingerprint: typeof dev.shareFingerprint === "string" ? dev.shareFingerprint : "",
    reachability: legacyReachability,
    signalReachability,
    transportKinds,
    online: signalManaged ? signalOnline : Boolean(dev.online || signalOnline),
    signalManaged,
    signalOnline,
    remoteAccessEnabled,
    connEpoch: Number(dev.connEpoch) || 0,
    lastSeenAt: Number(dev.lastSeenAt) || 0,
  };
}

/**
 * Merge unified DO signaling devices with legacy directory and official Relay v2 hosts.
 *
 * Authoritative rule:
 * - Devices with `signalManaged === true` obey `signalOnline` authoritatively so disconnects
 *   immediately flip them offline instead of waiting for stale D1/Relay timeouts.
 * - Legacy non-signal devices (`signalManaged === false`) keep full Relay v2 / D1 compatibility.
 */
export function mergeSignalDevicesWithDirectory(
  signalDevices,
  relayHosts,
  defaultRelayUrl,
  selfDeviceId = "",
) {
  const filteredSignal = Array.isArray(signalDevices)
    ? signalDevices
        .filter((dev) => {
          if (!dev || typeof dev !== "object" || typeof dev.deviceId !== "string") return false;
          if (selfDeviceId && dev.deviceId === selfDeviceId) return false;
          if (dev.clientRole === "client") return false;
          return true;
        })
        .map(mapSignalDeviceToCatalogEntry)
    : [];

  if (!Array.isArray(relayHosts) || relayHosts.length === 0) {
    return filteredSignal;
  }

  const authoritativeOfflineIds = new Set();
  const authoritativeOfflineRelayHostIds = new Set();
  for (const dev of filteredSignal) {
    if (dev.signalManaged && !dev.signalOnline) {
      authoritativeOfflineIds.add(dev.deviceId);
      if (dev.relayHostId) {
        authoritativeOfflineRelayHostIds.add(dev.relayHostId.toLowerCase());
      }
    }
  }

  const eligibleRelayHosts = relayHosts.filter((host) => {
    if (!host || typeof host !== "object") return false;
    const hostDeviceId = typeof host.deviceId === "string" ? host.deviceId.trim() : "";
    const hostId = typeof host.hostId === "string" ? host.hostId.trim().toLowerCase() : "";
    if (hostDeviceId && authoritativeOfflineIds.has(hostDeviceId)) return false;
    if (hostId && authoritativeOfflineRelayHostIds.has(hostId)) return false;
    return true;
  });

  const merged = mergeRelayOnlineHostsWithDirectory(
    filteredSignal,
    eligibleRelayHosts,
    defaultRelayUrl,
  );
  return selfDeviceId ? merged.filter((d) => d.deviceId !== selfDeviceId) : merged;
}

function generateSignalPairRequestId() {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj?.getRandomValues) {
    throw new Error("Web Crypto API is unavailable");
  }
  const bytes = cryptoObj.getRandomValues(new Uint8Array(12));
  return `spair_${bytesToBase64Url(bytes)}`;
}

/**
 * Execute 1-RTT E2EE pairing over a short-lived DO signaling WebSocket.
 *
 * Browser WebSockets authenticate strictly via `Sec-WebSocket-Protocol`
 * (`["codexhost-signal-v1", "codexhost-sig.<signalToken>"]`) — never query strings.
 */
export async function pairViaSignalWebSocket({
  wsUrl,
  signalToken,
  fromDeviceId,
  fromName,
  fromPlatform,
  targetDeviceId,
  webSocketFactory,
  timeoutMs = SIGNAL_DEFAULT_PAIR_TIMEOUT_MS,
  finalizeAckTimeoutMs = SIGNAL_FINALIZE_ACK_TIMEOUT_MS,
  signal,
  onPhase,
  onSignalDisabled,
}) {
  if (!wsUrl || !signalToken || !fromDeviceId || !targetDeviceId) {
    return null;
  }
  if (signal?.aborted) {
    throw createSignalAbortError();
  }

  const createSocket =
    webSocketFactory ||
    ((url, protocols) => {
      if (typeof globalThis.WebSocket !== "function") {
        throw new Error("WebSocket is unavailable");
      }
      return new globalThis.WebSocket(url, protocols);
    });

  const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
  const requestId = generateSignalPairRequestId();
  onPhase?.("requesting");

  const protocols = [SIGNAL_SUBPROTOCOL, `${SIGNAL_TOKEN_SUBPROTOCOL_PREFIX}${signalToken}`];
  let ws;
  try {
    ws = createSocket(wsUrl, protocols);
  } catch {
    return null;
  }

  return await new Promise((resolve, reject) => {
    let settled = false;
    let requestSent = false;
    let awaitingFinalize = false;
    let finalizedResult = null;
    let mainTimer = null;
    let finalizeTimer = null;

    const cleanup = () => {
      if (mainTimer) {
        clearTimeout(mainTimer);
        mainTimer = null;
      }
      if (finalizeTimer) {
        clearTimeout(finalizeTimer);
        finalizeTimer = null;
      }
      signal?.removeEventListener?.("abort", onAbort);
      try {
        ws.removeEventListener?.("open", onOpen);
        ws.removeEventListener?.("message", onMessage);
        ws.removeEventListener?.("close", onClose);
        ws.removeEventListener?.("error", onError);
      } catch {
        // ignore
      }
    };

    const safeClose = (code = 1000, reason = "done") => {
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close(code, reason);
        }
      } catch {
        // ignore
      }
    };

    const safeSend = (payload) => {
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify(payload));
          return true;
        }
      } catch {
        // ignore
      }
      return false;
    };

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      safeClose(1000, "done");
      resolve(value);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      safeClose(1000, "aborted");
      reject(err);
    };

    const onAbort = () => {
      if (requestSent && !awaitingFinalize) {
        safeSend({ type: "pair_cancel", requestId, reason: "cancelled" });
      }
      finishReject(createSignalAbortError());
    };

    const onOpen = () => {
      if (settled || requestSent) return;
      requestSent = true;
      const sent = safeSend({
        type: "pair_request",
        requestId,
        toDeviceId: targetDeviceId,
        fromPublicKey: publicKeyBase64Url,
        fromName: fromName || "CodexHost Web",
        fromPlatform: fromPlatform || "web",
      });
      if (!sent) {
        finishResolve(null);
      }
    };

    const onMessage = async (event) => {
      if (settled) return;
      const raw = typeof event === "string" ? event : event?.data;
      if (typeof raw !== "string") return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "pair_finalized" && msg.requestId === requestId && awaitingFinalize) {
        finishResolve(finalizedResult);
        return;
      }

      if (msg.requestId && msg.requestId !== requestId) return;

      if (msg.type === "pair_request_ack") {
        onPhase?.("verifying");
        return;
      }

      if (msg.type === "pair_error" || msg.type === "pair_aborted") {
        if (msg.code === "signal_disabled" || msg.reason === "signal_disabled") {
          onSignalDisabled?.();
        }
        if (awaitingFinalize && finalizedResult) {
          finishResolve(finalizedResult);
          return;
        }
        finishResolve(null);
        return;
      }

      if (msg.type === "pair_response") {
        if (msg.ok === false) {
          if (msg.code === "rejected" || msg.code === "suppressed") {
            finishReject(createSignalError(msg.error || "Pairing rejected", "PAIR_REJECTED", 403));
            return;
          }
          finishResolve(null);
          return;
        }

        if (
          typeof msg.toPublicKey !== "string" ||
          !msg.toPublicKey ||
          typeof msg.bToACiphertext !== "string" ||
          !msg.bToACiphertext
        ) {
          finishResolve(null);
          return;
        }

        const reportedToDeviceId = typeof msg.toDeviceId === "string" ? msg.toDeviceId.trim() : "";
        if (reportedToDeviceId && reportedToDeviceId !== targetDeviceId) {
          finishReject(
            createSignalError(
              "Pairing response deviceId does not match target device",
              "DEVICE_ID_MISMATCH",
              409,
            ),
          );
          return;
        }

        try {
          onPhase?.("decrypting");
          const { sasCode, keyBtoA } = await derivePairSessionKeys({
            ownPrivateKey: privateKey,
            peerPublicKeyBase64Url: msg.toPublicKey,
            requestId,
            fromDeviceId,
            toDeviceId: targetDeviceId,
          });
          const payload = await decryptPeerShareEnvelope(keyBtoA, msg.bToACiphertext, {
            requestId,
            fromDeviceId,
            toDeviceId: targetDeviceId,
            direction: "b2a",
          });

          finalizedResult = { requestId, sasCode, payload };
          awaitingFinalize = true;
          onPhase?.("finalizing");
          const finalizeSent = safeSend({
            type: "pair_finalize",
            requestId,
            initiatorShareUnavailable: true,
          });
          if (!finalizeSent) {
            finishResolve(finalizedResult);
            return;
          }
          finalizeTimer = setTimeout(() => {
            finishResolve(finalizedResult);
          }, finalizeAckTimeoutMs);
          if (typeof finalizeTimer?.unref === "function") finalizeTimer.unref();
        } catch (err) {
          finishReject(err);
        }
      }
    };

    const onClose = (event) => {
      if (settled) return;
      const code = Number(event?.code) || 0;
      if (code === SIGNAL_WS_CLOSE_DISABLED) {
        onSignalDisabled?.();
      }
      if (awaitingFinalize && finalizedResult) {
        finishResolve(finalizedResult);
        return;
      }
      finishResolve(null);
    };

    const onError = () => {
      if (settled) return;
      if (awaitingFinalize && finalizedResult) {
        finishResolve(finalizedResult);
        return;
      }
      finishResolve(null);
    };

    signal?.addEventListener?.("abort", onAbort, { once: true });
    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onError);

    mainTimer = setTimeout(() => {
      if (awaitingFinalize && finalizedResult) {
        finishResolve(finalizedResult);
        return;
      }
      if (requestSent) {
        safeSend({ type: "pair_cancel", requestId, reason: "timeout" });
      }
      finishResolve(null);
    }, timeoutMs);
    if (typeof mainTimer?.unref === "function") mainTimer.unref();

    if (ws.readyState === 1) {
      onOpen();
    }
  });
}

/**
 * Coordinates isolated signalToken caching, unified Retry-After backoff, device discovery,
 * and 1-RTT DO WebSocket pairing for `AccountPairClient`.
 */
export class AccountSignalCoordinator {
  constructor({
    enabled = false,
    signalBaseUrl = "",
    webSocketFactory = null,
    now = () => Date.now(),
    getBaseUrl,
    getSession,
    getSessionEpoch,
    getDeviceId,
    getClientMeta,
    requestJson,
    fetchAuthorizedJson,
  }) {
    this.enabled = Boolean(enabled);
    this._signalBaseUrl = signalBaseUrl || "";
    this._webSocketFactory = webSocketFactory || null;
    this._now = now;
    this._getBaseUrl = getBaseUrl;
    this._getSession = getSession;
    this._getSessionEpoch = getSessionEpoch;
    this._getDeviceId = getDeviceId;
    this._getClientMeta = getClientMeta;
    this._requestJson = requestJson;
    this._fetchAuthorizedJson = fetchAuthorizedJson;

    this._tokenCache = null;
    this._tokenPromise = null;
    this._tokenEpoch = -1;
    this._backoffUntilMs = 0;
    this._failureCount = 0;
  }

  reset() {
    this._tokenCache = null;
    this._tokenPromise = null;
    this._tokenEpoch = -1;
    this._backoffUntilMs = 0;
    this._failureCount = 0;
  }

  isInCooldown(nowMs = this._now()) {
    return nowMs < this._backoffUntilMs;
  }

  getBackoffUntilMs() {
    return this._backoffUntilMs;
  }

  recordBackoff({ headers = null, data = null, disabled = false } = {}) {
    const nowMs = this._now();
    let delayMs = parseSignalRetryAfterMs(headers, data, nowMs);
    if (delayMs === null) {
      if (disabled) {
        delayMs = SIGNAL_DEFAULT_DISABLED_RETRY_MS;
      } else {
        const exp = Math.min(5, this._failureCount);
        delayMs = Math.min(SIGNAL_DEFAULT_DISABLED_RETRY_MS, 30_000 * 2 ** exp);
      }
    }
    this._failureCount += 1;
    this._backoffUntilMs = Math.max(this._backoffUntilMs, nowMs + delayMs);
    if (disabled) {
      this._tokenCache = null;
    }
  }

  async ensureSignalToken({ forceRefresh = false, signal } = {}) {
    if (!this.enabled) return null;
    if (!this._getSession()) return null;

    const nowMs = this._now();
    if (this.isInCooldown(nowMs)) return null;

    const epoch = this._getSessionEpoch();
    if (
      !forceRefresh &&
      this._tokenCache &&
      this._tokenCache.epoch === epoch &&
      this._tokenCache.expiresAt - SIGNAL_TOKEN_REFRESH_MARGIN_MS > nowMs
    ) {
      return this._tokenCache;
    }

    if (this._tokenPromise && this._tokenEpoch === epoch) {
      return this._tokenPromise;
    }

    const promise = (async () => {
      try {
        const res = await this._fetchAuthorizedJson("/v1/signal/token", {
          method: "POST",
          body: {
            deviceId: this._getDeviceId(),
            clientRole: "client",
          },
          signal,
        });
        if (this._getSessionEpoch() !== epoch) return null;

        if (res.status === 503 || res.status === 429 || res.data?.error === "signal_disabled") {
          this.recordBackoff({
            headers: res.headers,
            data: res.data,
            disabled: res.status === 503 || res.data?.error === "signal_disabled",
          });
          return null;
        }

        if (!res.ok || typeof res.data?.signalToken !== "string" || !res.data.signalToken.trim()) {
          if (res.status >= 500) {
            this.recordBackoff({ headers: res.headers, data: res.data });
          }
          return null;
        }

        const entry = {
          epoch,
          signalToken: res.data.signalToken.trim(),
          expiresAt: Number(res.data.expiresAt) || this._now() + 3600_000,
          signalUrl:
            typeof res.data.signalUrl === "string" && res.data.signalUrl.trim()
              ? res.data.signalUrl.trim()
              : this._signalBaseUrl,
        };
        this._failureCount = 0;
        this._tokenCache = entry;
        return entry;
      } catch (err) {
        if (
          err?.name === "AbortError" ||
          err?.code === "ABORTED" ||
          err?.code === "SESSION_EXPIRED" ||
          err?.code === "ACCOUNT_DISABLED" ||
          err?.code === "NOT_SIGNED_IN"
        ) {
          throw err;
        }
        this.recordBackoff();
        return null;
      }
    })().finally(() => {
      if (this._tokenPromise === promise) {
        this._tokenPromise = null;
        this._tokenEpoch = -1;
      }
    });

    this._tokenPromise = promise;
    this._tokenEpoch = epoch;
    return promise;
  }

  async fetchSignalDevices({ signal } = {}) {
    if (!this.enabled || this.isInCooldown(this._now())) return null;

    let tokenEntry = await this.ensureSignalToken({ signal });
    if (!tokenEntry) return null;

    const queryOnce = (token) =>
      this._requestJson("/v1/signal/devices", {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        signal,
      });

    let res;
    try {
      res = await queryOnce(tokenEntry.signalToken);
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "ABORTED") throw err;
      this.recordBackoff();
      return null;
    }

    if (res.status === 401) {
      this._tokenCache = null;
      tokenEntry = await this.ensureSignalToken({ forceRefresh: true, signal });
      if (!tokenEntry) return null;
      try {
        res = await queryOnce(tokenEntry.signalToken);
      } catch (err) {
        if (err?.name === "AbortError" || err?.code === "ABORTED") throw err;
        this.recordBackoff();
        return null;
      }
    }

    if (res.status === 503 || res.status === 429 || res.data?.error === "signal_disabled") {
      this.recordBackoff({
        headers: res.headers,
        data: res.data,
        disabled: res.status === 503 || res.data?.error === "signal_disabled",
      });
      return null;
    }

    if (!res.ok || !Array.isArray(res.data?.devices)) {
      if (res.status >= 500) {
        this.recordBackoff({ headers: res.headers, data: res.data });
      }
      return null;
    }

    this._failureCount = 0;
    return {
      serverTime: Number(res.data.serverTime) || this._now(),
      devices: res.data.devices,
    };
  }

  async tryPairViaSignalWS(device, { signal, timeoutMs, onPhase } = {}) {
    if (!this.enabled || !device?.supportsSignalPair || this.isInCooldown(this._now())) {
      return null;
    }

    const tokenEntry = await this.ensureSignalToken({ signal });
    if (!tokenEntry) return null;

    const wsUrl = resolveSignalWsUrl(tokenEntry.signalUrl, this._getBaseUrl());
    if (!wsUrl) return null;

    const meta = this._getClientMeta();
    return pairViaSignalWebSocket({
      wsUrl,
      signalToken: tokenEntry.signalToken,
      fromDeviceId: this._getDeviceId(),
      fromName: meta.clientName,
      fromPlatform: meta.platform,
      targetDeviceId: device.deviceId,
      webSocketFactory: this._webSocketFactory,
      timeoutMs: timeoutMs || undefined,
      signal,
      onPhase,
      onSignalDisabled: () => this.recordBackoff({ disabled: true }),
    });
  }
}
