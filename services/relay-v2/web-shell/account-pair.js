/**
 * CodexHost Account Login & 1-Click E2EE Auto-Pairing for Relay v2 Web Shell.
 *
 * Implements:
 *  1. WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM pairing envelope crypto
 *     (byte-for-byte compatible with packages/web-server/src/device-pair-crypto.ts).
 *  2. OAuth2-style Device Code login, localStorage persistence, automatic 401 refresh, and logout.
 *  3. Account computer discovery (`GET /v1/devices`) and 1-click E2EE credential handshake.
 */

import {
  base64UrlToBytes,
  bytesToBase64Url,
  concatBytes,
  utf8Decode,
  utf8Encode,
} from "./crypto.js";

import {
  AccountSignalCoordinator,
  clearCachedAccountDevices,
  loadCachedAccountDevices,
  mergeSignalDevicesWithDirectory,
  saveCachedAccountDevices,
} from "./account-signal.js";

export const ACCOUNT_STORAGE_KEY = "codexhost.relayV2.account.v1";
export const MOBILE_DEVICE_ID_STORAGE_KEY = "codexhost.relayV2.mobileDeviceId.v1";
export const DEFAULT_ACCOUNT_API_URL = "https://account.chost.dev";
export const DEFAULT_RELAY_V2_URL = "https://ws.chost.dev";

const PAIR_ECDH_RAW_PUBLIC_KEY_BYTES = 65;
const PAIR_AES_GCM_IV_BYTES = 12;
const PAIR_AES_GCM_TAG_BYTES = 16;
const PAIR_RELAY_HOST_ID_RE = /^[a-z2-7]{26}$/;
const PAIR_RELAY_PIN_RE = /^[A-Za-z0-9_-]{43}$/;
const PAIR_DEFAULT_POLL_INTERVAL_MS = 600;
const PAIR_DEFAULT_TIMEOUT_MS = 30_000;
const RELAY_HTTP_TIMEOUT_MS = 8_000;

const OFFICIAL_RELAY_NODE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.n\.chost\.dev$/;

function isTrustedOfficialRelayUrl(parsed) {
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "ws.chost.dev" || OFFICIAL_RELAY_NODE_HOST_RE.test(host);
}

function isAllowedRelayBaseUrl(rawUrl, configuredRelayBaseUrl = "") {
  try {
    const parsed = new URL(rawUrl);
    if (isTrustedOfficialRelayUrl(parsed)) return true;
    if (configuredRelayBaseUrl) {
      const configured = new URL(configuredRelayBaseUrl);
      if (
        parsed.origin === configured.origin &&
        (parsed.protocol === "https:" ||
          (parsed.protocol === "http:" &&
            (parsed.hostname === "localhost" ||
              parsed.hostname === "127.0.0.1" ||
              parsed.hostname === "::1")))
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function getPairCrypto() {
  const c = globalThis.crypto;
  if (!c?.subtle) {
    throw new Error("WebCrypto API is unavailable in this browser context");
  }
  return c;
}

function buildPairEnvelopeAad(ctx) {
  return utf8Encode(`${ctx.requestId}:${ctx.fromDeviceId}:${ctx.toDeviceId}:${ctx.direction}`);
}

export function validatePeerSharePayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid peer share payload");
  }
  if (raw.v !== 1) {
    throw new Error("Unsupported peer share payload version");
  }
  if (typeof raw.origin !== "string" || raw.origin.length < 1 || raw.origin.length > 2048) {
    throw new Error("Invalid peer share origin");
  }
  if (typeof raw.token !== "string" || raw.token.length < 1 || raw.token.length > 2048) {
    throw new Error("Invalid peer share token");
  }
  if (typeof raw.name !== "string" || raw.name.length < 1 || raw.name.length > 120) {
    throw new Error("Invalid peer share name");
  }

  let relayV2;
  if (raw.relayV2 !== undefined) {
    if (!raw.relayV2 || typeof raw.relayV2 !== "object" || Array.isArray(raw.relayV2)) {
      throw new Error("Invalid relayV2 configuration");
    }
    const relayUrl = typeof raw.relayV2.relayUrl === "string" ? raw.relayV2.relayUrl.trim() : "";
    const hostId = typeof raw.relayV2.hostId === "string" ? raw.relayV2.hostId : "";
    if (!relayUrl || relayUrl.length > 1024 || !PAIR_RELAY_HOST_ID_RE.test(hostId)) {
      throw new Error("Invalid relayV2 hostId or relayUrl");
    }
    relayV2 = { relayUrl, hostId };
    if (raw.relayV2.pin !== undefined) {
      if (typeof raw.relayV2.pin !== "string" || !PAIR_RELAY_PIN_RE.test(raw.relayV2.pin)) {
        throw new Error("Invalid relayV2 pin");
      }
      relayV2.pin = raw.relayV2.pin;
    }
    if (raw.relayV2.trustDomain !== undefined) {
      if (raw.relayV2.trustDomain !== "official" && raw.relayV2.trustDomain !== "self-hosted") {
        throw new Error("Invalid relayV2 trustDomain");
      }
      relayV2.trustDomain = raw.relayV2.trustDomain;
    }
  }

  return {
    v: 1,
    origin: raw.origin,
    token: raw.token,
    name: raw.name,
    ...(relayV2 ? { relayV2 } : {}),
  };
}

/** Generate an ephemeral non-extractable ECDH P-256 key pair for one device pairing session. */
export async function generateEphemeralPairKeyPair() {
  const subtle = getPairCrypto().subtle;
  const keyPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  const rawPublic = await subtle.exportKey("raw", keyPair.publicKey);
  if (rawPublic.byteLength !== PAIR_ECDH_RAW_PUBLIC_KEY_BYTES) {
    throw new Error(`Unexpected ECDH P-256 raw public key length: ${rawPublic.byteLength}`);
  }
  return {
    privateKey: keyPair.privateKey,
    publicKeyBase64Url: bytesToBase64Url(new Uint8Array(rawPublic)),
  };
}

/** Import a PKCS#8 base64url-encoded ECDH P-256 private key (used for deterministic vector tests). */
export async function importPairPrivateKeyPkcs8(pkcs8Base64Url) {
  const subtle = getPairCrypto().subtle;
  const keyBytes = base64UrlToBytes(pkcs8Base64Url);
  return subtle.importKey("pkcs8", keyBytes, { name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
}

/** Derive the 6-digit SAS verification code and directional AES-256-GCM keys via ECDH + HKDF-SHA256. */
export async function derivePairSessionKeys({
  ownPrivateKey,
  peerPublicKeyBase64Url,
  requestId,
  fromDeviceId,
  toDeviceId,
}) {
  const subtle = getPairCrypto().subtle;
  const peerRaw = base64UrlToBytes(peerPublicKeyBase64Url);
  if (peerRaw.byteLength !== PAIR_ECDH_RAW_PUBLIC_KEY_BYTES || peerRaw[0] !== 0x04) {
    throw new Error("Invalid peer ECDH P-256 uncompressed public key");
  }

  const peerPublicKey = await subtle.importKey(
    "raw",
    peerRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const sharedBits = await subtle.deriveBits(
    { name: "ECDH", public: peerPublicKey },
    ownPrivateKey,
    256,
  );

  let hkdfKey;
  try {
    hkdfKey = await subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveBits", "deriveKey"]);
  } finally {
    new Uint8Array(sharedBits).fill(0);
  }

  const salt = utf8Encode(requestId);
  const scope = `${fromDeviceId}:${toDeviceId}`;

  const [sasBits, keyBtoA, keyAtoB] = await Promise.all([
    subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: utf8Encode(`codexhost-device-pair-sas-v1:${scope}`),
      },
      hkdfKey,
      32,
    ),
    subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: utf8Encode(`codexhost-device-pair-b2a-v1:${scope}`),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
    subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt,
        info: utf8Encode(`codexhost-device-pair-a2b-v1:${scope}`),
      },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    ),
  ]);

  const sasNumber = new DataView(sasBits).getUint32(0, false) % 1_000_000;
  const sasPadded = String(sasNumber).padStart(6, "0");
  const sasCode = `${sasPadded.slice(0, 3)}-${sasPadded.slice(3, 6)}`;

  return { sasCode, keyBtoA, keyAtoB };
}

/** Encrypt a `PeerShare` payload into `base64url(iv12 || ciphertextAndTag)` bound to session AAD. */
export async function encryptPeerShareEnvelope(key, payload, ctx) {
  const c = getPairCrypto();
  const validated = validatePeerSharePayload(payload);
  const iv = c.getRandomValues(new Uint8Array(PAIR_AES_GCM_IV_BYTES));
  const plaintext = utf8Encode(JSON.stringify(validated));
  const ciphertext = await c.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: buildPairEnvelopeAad(ctx),
      tagLength: PAIR_AES_GCM_TAG_BYTES * 8,
    },
    key,
    plaintext,
  );
  return bytesToBase64Url(concatBytes(iv, new Uint8Array(ciphertext)));
}

/** Decrypt and validate a `PeerShare` envelope with strict AAD and schema verification. */
export async function decryptPeerShareEnvelope(key, ciphertextBase64Url, ctx) {
  const subtle = getPairCrypto().subtle;
  const raw = base64UrlToBytes(ciphertextBase64Url);
  if (raw.byteLength < PAIR_AES_GCM_IV_BYTES + PAIR_AES_GCM_TAG_BYTES) {
    throw new Error("Encrypted peer share envelope is truncated");
  }
  const iv = raw.subarray(0, PAIR_AES_GCM_IV_BYTES);
  const ciphertext = raw.subarray(PAIR_AES_GCM_IV_BYTES);
  const plaintext = await subtle.decrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: buildPairEnvelopeAad(ctx),
      tagLength: PAIR_AES_GCM_TAG_BYTES * 8,
    },
    key,
    ciphertext,
  );
  return validatePeerSharePayload(JSON.parse(utf8Decode(new Uint8Array(plaintext))));
}

export function resolveAccountApiBaseUrl(overrideUrl = "") {
  const raw =
    (typeof overrideUrl === "string" && overrideUrl.trim()) ||
    (typeof globalThis.__CODEXHOST_ACCOUNT_URL__ === "string" &&
      globalThis.__CODEXHOST_ACCOUNT_URL__.trim()) ||
    DEFAULT_ACCOUNT_API_URL;
  return raw.replace(/\/+$/, "");
}

export function resolveRelayV2BaseUrl(overrideUrl = "") {
  const raw =
    (typeof overrideUrl === "string" && overrideUrl.trim()) ||
    (typeof globalThis.__CODEXHOST_RELAY_V2_URL__ === "string" &&
      globalThis.__CODEXHOST_RELAY_V2_URL__.trim()) ||
    DEFAULT_RELAY_V2_URL;
  return raw.replace(/\/+$/, "");
}

function normalizeAccountUser(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.trim()
      ? raw.displayName.trim()
      : typeof raw.email === "string" && raw.email.trim()
        ? raw.email.trim()
        : "CodexHost User";
  const email = typeof raw.email === "string" && raw.email.trim() ? raw.email.trim() : null;
  let avatarUrl = null;
  if (typeof raw.avatarUrl === "string" && raw.avatarUrl.trim()) {
    try {
      const parsed = new URL(raw.avatarUrl.trim());
      if (parsed.protocol === "https:") {
        avatarUrl = parsed.toString();
      }
    } catch {
      avatarUrl = null;
    }
  }
  const tier = typeof raw.tier === "string" && raw.tier.trim() ? raw.tier.trim() : "free";
  return { id, displayName, email, avatarUrl, tier };
}

export function loadAccountSession(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.(ACCOUNT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const accessToken = typeof parsed.accessToken === "string" ? parsed.accessToken.trim() : "";
    const refreshToken = typeof parsed.refreshToken === "string" ? parsed.refreshToken.trim() : "";
    const relayToken =
      typeof parsed.relayToken === "string" && parsed.relayToken.trim()
        ? parsed.relayToken.trim()
        : null;
    const user = normalizeAccountUser(parsed.user);
    if (!accessToken || !refreshToken || !user) return null;
    return { accessToken, refreshToken, ...(relayToken ? { relayToken } : {}), user };
  } catch {
    return null;
  }
}

export function saveAccountSession(session, storage = globalThis.localStorage) {
  const user = normalizeAccountUser(session?.user);
  const accessToken = typeof session?.accessToken === "string" ? session.accessToken.trim() : "";
  const refreshToken = typeof session?.refreshToken === "string" ? session.refreshToken.trim() : "";
  const relayToken =
    typeof session?.relayToken === "string" && session.relayToken.trim()
      ? session.relayToken.trim()
      : null;
  if (!accessToken || !refreshToken || !user) return null;
  const normalized = { accessToken, refreshToken, ...(relayToken ? { relayToken } : {}), user };
  try {
    storage?.setItem?.(ACCOUNT_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota / private-mode errors.
  }
  return normalized;
}

export function clearAccountSession(storage = globalThis.localStorage) {
  try {
    storage?.removeItem?.(ACCOUNT_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export function getOrCreateMobileDeviceId(storage = globalThis.localStorage) {
  try {
    const existing = storage?.getItem?.(MOBILE_DEVICE_ID_STORAGE_KEY);
    if (typeof existing === "string" && existing.trim().length >= 8) {
      return existing.trim();
    }
  } catch {
    // ignore
  }
  const bytes = getPairCrypto().getRandomValues(new Uint8Array(12));
  const id = `web_${bytesToBase64Url(bytes)}`;
  try {
    storage?.setItem?.(MOBILE_DEVICE_ID_STORAGE_KEY, id);
  } catch {
    // ignore
  }
  return id;
}

export function detectWebShellClientMeta(nav = globalThis.navigator) {
  const ua = typeof nav?.userAgent === "string" ? nav.userAgent : "";
  if (/iPhone/i.test(ua)) {
    return { clientName: "CodexHost Web (iPhone)", platform: "ios" };
  }
  if (/iPad/i.test(ua)) {
    return { clientName: "CodexHost Web (iPad)", platform: "ios" };
  }
  if (/Android/i.test(ua)) {
    return { clientName: "CodexHost Web (Android)", platform: "android" };
  }
  if (/Macintosh|Mac OS X/i.test(ua)) {
    return { clientName: "CodexHost Web (macOS)", platform: "web-mac" };
  }
  if (/Windows/i.test(ua)) {
    return { clientName: "CodexHost Web (Windows)", platform: "web-windows" };
  }
  if (/Linux/i.test(ua)) {
    return { clientName: "CodexHost Web (Linux)", platform: "web-linux" };
  }
  return { clientName: "CodexHost Web", platform: "web" };
}

export function classifyAccountDevice(device) {
  if (!device || typeof device !== "object") return "offline";
  if (!device.online) return "offline";
  const hasRelayHostId =
    typeof device.relayHostId === "string" && PAIR_RELAY_HOST_ID_RE.test(device.relayHostId.trim());
  if (hasRelayHostId && device.shareable !== false) {
    return "relay";
  }
  const transportKinds = Array.isArray(device.transportKinds) ? device.transportKinds : [];
  const hasRemoteSignalTransport =
    Boolean(device.supportsSignalPair) &&
    device.shareable !== false &&
    (device.reachability === "global" ||
      device.signalReachability === "tailscale" ||
      transportKinds.includes("self_hosted_relay") ||
      transportKinds.includes("official_relay") ||
      transportKinds.includes("tailscale"));
  if (hasRemoteSignalTransport) {
    return "relay";
  }
  if (device.reachability === "lan" || device.shareable !== false) {
    return "lan-only";
  }
  return "lan-only";
}

export function findMatchingSavedHostForDevice(savedHosts, device) {
  if (!Array.isArray(savedHosts) || !device || typeof device !== "object") {
    return { host: null, fingerprintMatch: false };
  }
  const relayHostId =
    typeof device.relayHostId === "string" ? device.relayHostId.trim().toLowerCase() : "";
  const deviceId = typeof device.deviceId === "string" ? device.deviceId.trim() : "";
  const matched =
    savedHosts.find(
      (h) =>
        (deviceId && h.accountDeviceId === deviceId) ||
        (relayHostId && typeof h.hostId === "string" && h.hostId.toLowerCase() === relayHostId),
    ) || null;
  const deviceFp =
    typeof device.shareFingerprint === "string" ? device.shareFingerprint.trim() : "";
  const savedFp =
    matched && typeof matched.shareFingerprint === "string" ? matched.shareFingerprint.trim() : "";
  const fingerprintMatch = Boolean(matched && deviceFp && savedFp && deviceFp === savedFp);
  return { host: matched, fingerprintMatch };
}

function defaultPairSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function createAbortError() {
  const err = new Error("Aborted");
  err.name = "AbortError";
  err.code = "ABORTED";
  return err;
}

function makeAccountError(message, code, status = 0) {
  const err = new Error(message);
  err.code = code;
  if (status) err.status = status;
  return err;
}

async function safeReadAccountJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function mergeRelayOnlineHostsWithDirectory(
  directoryDevices,
  relayHosts,
  defaultRelayUrl = DEFAULT_RELAY_V2_URL,
) {
  const baseDevices = Array.isArray(directoryDevices)
    ? directoryDevices.map((d) => ({ ...d }))
    : [];
  if (!Array.isArray(relayHosts)) {
    return baseDevices;
  }

  const normalizedDefaultRelay = resolveRelayV2BaseUrl(defaultRelayUrl);
  const matchedIndices = new Set();

  for (const host of relayHosts) {
    if (!host || typeof host !== "object") continue;
    const hostId = typeof host.hostId === "string" ? host.hostId.trim() : "";
    if (!PAIR_RELAY_HOST_ID_RE.test(hostId)) continue;
    const hostDeviceId = typeof host.deviceId === "string" ? host.deviceId.trim() : "";
    const relayUrl =
      typeof host.primaryRelayUrl === "string" && host.primaryRelayUrl.trim()
        ? host.primaryRelayUrl.trim().replace(/\/+$/, "")
        : normalizedDefaultRelay;
    const supportsAccountPair = Boolean(host.supportsAccountPair);
    const connectedAt = Number(host.connectedAt) || 0;

    const matchIdx = baseDevices.findIndex((dev, idx) => {
      if (matchedIndices.has(idx)) return false;
      if (hostDeviceId && dev.deviceId === hostDeviceId) return true;
      return (
        typeof dev.relayHostId === "string" &&
        dev.relayHostId.trim().toLowerCase() === hostId.toLowerCase()
      );
    });

    if (matchIdx >= 0) {
      matchedIndices.add(matchIdx);
      const existing = baseDevices[matchIdx];
      baseDevices[matchIdx] = {
        ...existing,
        name: (typeof host.name === "string" && host.name.trim()) || existing.name,
        platform: (typeof host.platform === "string" && host.platform.trim()) || existing.platform,
        appVersion:
          (typeof host.appVersion === "string" && host.appVersion.trim()) || existing.appVersion,
        relayHostId: hostId,
        relayUrl,
        supportsAccountPair,
        shareable: typeof host.shareable === "boolean" ? host.shareable : existing.shareable,
        shareFingerprint:
          (typeof host.shareFingerprint === "string" && host.shareFingerprint.trim()) ||
          existing.shareFingerprint,
        reachability: "global",
        online: true,
        lastSeenAt: Math.max(Number(existing.lastSeenAt) || 0, connectedAt),
      };
    } else {
      const synthDeviceId = hostDeviceId || hostId;
      baseDevices.push({
        deviceId: synthDeviceId,
        name: (typeof host.name === "string" && host.name.trim()) || hostId.slice(0, 12),
        platform: (typeof host.platform === "string" && host.platform.trim()) || "unknown",
        appVersion: (typeof host.appVersion === "string" && host.appVersion.trim()) || "",
        relayHostId: hostId,
        relayUrl,
        supportsAccountPair,
        shareable: host.shareable !== false,
        shareFingerprint:
          (typeof host.shareFingerprint === "string" && host.shareFingerprint.trim()) || "",
        reachability: "global",
        online: true,
        lastSeenAt: connectedAt || Date.now(),
      });
    }
  }

  return baseDevices;
}

export class AccountPairClient {
  constructor(options = {}) {
    this.baseUrl = resolveAccountApiBaseUrl(options.baseUrl);
    this.relayBaseUrl = resolveRelayV2BaseUrl(options.relayBaseUrl);
    this._fetch = options.fetchImpl || ((input, init) => globalThis.fetch(input, init));
    this._storage =
      options.storage !== undefined
        ? options.storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    this._now = options.now || (() => Date.now());
    this._sleep = options.sleep || defaultPairSleep;
    this._clientMeta = options.clientMeta || detectWebShellClientMeta();
    this._session = loadAccountSession(this._storage);
    this._sessionEpoch = 0;
    this._refreshPromise = null;
    this._relayTokenPromise = null;
    this._relayTokenEpoch = -1;
    this._signalCoordinator = new AccountSignalCoordinator({
      enabled:
        options.enableSignalChannel !== undefined
          ? Boolean(options.enableSignalChannel)
          : globalThis.__CODEXHOST_SIGNAL_ENABLED__ === true,
      signalBaseUrl: options.signalBaseUrl || "",
      webSocketFactory: options.webSocketFactory || null,
      now: this._now,
      getBaseUrl: () => this.baseUrl,
      getSession: () => this.getSession(),
      getSessionEpoch: () => this._sessionEpoch,
      getDeviceId: () => this.getDeviceId(),
      getClientMeta: () => this._clientMeta,
      requestJson: (path, opts) => this._requestJson(path, opts),
      fetchAuthorizedJson: (path, opts) => this.fetchAuthorizedJson(path, opts),
    });
  }

  getSession() {
    if (!this._session) {
      this._session = loadAccountSession(this._storage);
    }
    return this._session;
  }

  isSignedIn() {
    return Boolean(this.getSession());
  }

  getDeviceId() {
    return getOrCreateMobileDeviceId(this._storage);
  }

  async _requestJson(path, { method = "GET", headers = {}, body, signal } = {}) {
    const reqHeaders = { ...headers };
    let payload;
    if (body !== undefined) {
      reqHeaders["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this._fetch(`${this.baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      body: payload,
      signal,
    });
    const data = await safeReadAccountJson(res);
    return { status: res.status, ok: res.ok, data, headers: res.headers };
  }

  async startDeviceLogin({ clientKind = "web", clientName } = {}) {
    const res = await this._requestJson("/v1/device/start", {
      method: "POST",
      body: {
        clientKind,
        clientName: clientName || this._clientMeta.clientName,
      },
    });
    if (!res.ok || !res.data?.deviceCode || !res.data?.userCode) {
      throw makeAccountError(
        res.data?.error || `Device login start failed (${res.status})`,
        res.data?.error || "DEVICE_START_FAILED",
        res.status,
      );
    }
    return res.data;
  }

  async pollDeviceLoginOnce(deviceCode) {
    const res = await this._requestJson("/v1/device/poll", {
      method: "POST",
      body: { deviceCode },
    });
    if (!res.ok || !res.data?.status) {
      throw makeAccountError(
        res.data?.error || `Device login poll failed (${res.status})`,
        res.data?.error || "DEVICE_POLL_FAILED",
        res.status,
      );
    }
    if (res.data.status === "approved") {
      const saved = saveAccountSession(
        {
          accessToken: res.data.accessToken,
          refreshToken: res.data.refreshToken,
          relayToken: res.data.relayToken,
          user: res.data.user,
        },
        this._storage,
      );
      if (!saved) {
        throw makeAccountError("Invalid approved session payload", "INVALID_SESSION", res.status);
      }
      this._sessionEpoch += 1;
      this._session = saved;
      this._resetSignalState();
    }
    return res.data;
  }

  async refreshSession() {
    if (this._refreshPromise) {
      return this._refreshPromise;
    }
    const startEpoch = this._sessionEpoch;
    const cached = this.getSession();
    const storedBefore = loadAccountSession(this._storage);
    if (
      cached &&
      storedBefore &&
      storedBefore.refreshToken &&
      storedBefore.refreshToken !== cached.refreshToken &&
      storedBefore.accessToken !== cached.accessToken
    ) {
      this._session = storedBefore;
      return storedBefore;
    }
    const current = storedBefore || cached;
    if (!current?.refreshToken) {
      this._sessionEpoch += 1;
      this._session = null;
      clearAccountSession(this._storage);
      throw makeAccountError("Session expired", "SESSION_EXPIRED", 401);
    }

    const promise = (async () => {
      const res = await this._requestJson("/v1/auth/refresh", {
        method: "POST",
        body: { refreshToken: current.refreshToken },
      });
      if (this._sessionEpoch !== startEpoch) {
        if (res.ok && typeof res.data?.refreshToken === "string" && res.data.refreshToken) {
          void this._requestJson("/v1/auth/logout", {
            method: "POST",
            body: { refreshToken: res.data.refreshToken },
          }).catch(() => {});
        }
        throw makeAccountError("Session expired", "SESSION_EXPIRED", 401);
      }
      if (!res.ok || !res.data?.accessToken || !res.data?.refreshToken) {
        if (res.status === 409) {
          const latestFromStorage = loadAccountSession(this._storage);
          if (
            latestFromStorage &&
            latestFromStorage.refreshToken &&
            latestFromStorage.refreshToken !== current.refreshToken
          ) {
            this._session = latestFromStorage;
            return latestFromStorage;
          }
        }
        if (res.status === 401 || res.status === 403 || res.status === 400) {
          this._sessionEpoch += 1;
          this._session = null;
          clearAccountSession(this._storage);
          throw makeAccountError(
            res.data?.error || "Session expired",
            res.data?.error === "account_disabled" ? "ACCOUNT_DISABLED" : "SESSION_EXPIRED",
            res.status,
          );
        }
        throw makeAccountError(
          res.data?.error || `Token refresh failed (${res.status})`,
          "REFRESH_FAILED",
          res.status,
        );
      }
      const next = saveAccountSession(
        {
          accessToken: res.data.accessToken,
          refreshToken: res.data.refreshToken,
          relayToken: res.data.relayToken || current.relayToken,
          user: res.data.user || current.user,
        },
        this._storage,
      );
      if (!next) {
        this._sessionEpoch += 1;
        this._session = null;
        clearAccountSession(this._storage);
        throw makeAccountError("Invalid refreshed session", "SESSION_EXPIRED", 401);
      }
      this._session = next;
      return next;
    })().finally(() => {
      if (this._refreshPromise === promise) {
        this._refreshPromise = null;
      }
    });

    this._refreshPromise = promise;
    return promise;
  }

  async fetchAuthorizedJson(path, options = {}) {
    let session = this.getSession();
    if (!session) {
      throw makeAccountError("Not signed in", "NOT_SIGNED_IN", 401);
    }

    const doFetch = (accessToken) =>
      this._requestJson(path, {
        ...options,
        headers: {
          ...(options.headers || {}),
          authorization: `Bearer ${accessToken}`,
        },
      });

    let res = await doFetch(session.accessToken);
    if (res.status === 401) {
      session = await this.refreshSession();
      res = await doFetch(session.accessToken);
    }
    if (res.status === 401) {
      this._sessionEpoch += 1;
      this._session = null;
      this._resetSignalState();
      clearAccountSession(this._storage);
      clearCachedAccountDevices(this._storage);
      throw makeAccountError(res.data?.error || "Session expired", "SESSION_EXPIRED", 401);
    }
    if (res.status === 403 && res.data?.error === "account_disabled") {
      this._sessionEpoch += 1;
      this._session = null;
      this._resetSignalState();
      clearAccountSession(this._storage);
      clearCachedAccountDevices(this._storage);
      throw makeAccountError("Account disabled", "ACCOUNT_DISABLED", 403);
    }
    return res;
  }

  async logout() {
    const current = this.getSession();
    this._sessionEpoch += 1;
    this._session = null;
    this._resetSignalState();
    clearAccountSession(this._storage);
    clearCachedAccountDevices(this._storage);
    if (!current?.refreshToken) return;
    try {
      await this._requestJson("/v1/auth/logout", {
        method: "POST",
        body: { refreshToken: current.refreshToken },
      });
    } catch {
      // Best-effort network revoke; local session is already cleared.
    }
  }

  async fetchMe({ signal } = {}) {
    const res = await this.fetchAuthorizedJson("/v1/me", { method: "GET", signal });
    if (!res.ok || !res.data?.user) {
      throw makeAccountError(
        res.data?.error || `Failed to load profile (${res.status})`,
        res.data?.error || "ME_FAILED",
        res.status,
      );
    }
    const current = this.getSession();
    if (current) {
      const updated = saveAccountSession({ ...current, user: res.data.user }, this._storage);
      if (updated) this._session = updated;
    }
    return res.data;
  }

  async ensureRelayToken({ forceRefresh = false, signal } = {}) {
    const current = this.getSession();
    if (!current) return null;
    if (!forceRefresh && current.relayToken) {
      return current.relayToken;
    }
    const epoch = this._sessionEpoch;
    if (this._relayTokenPromise && this._relayTokenEpoch === epoch) {
      return this._relayTokenPromise;
    }
    const promise = (async () => {
      try {
        const res = await this.fetchAuthorizedJson("/v1/relay-token", {
          method: "POST",
          signal,
        });
        if (this._sessionEpoch !== epoch) return null;
        const token =
          res.ok && typeof res.data?.relayToken === "string" ? res.data.relayToken.trim() : "";
        if (!token) return current.relayToken || null;
        const latest = this.getSession();
        if (latest && this._sessionEpoch === epoch) {
          const updated = saveAccountSession({ ...latest, relayToken: token }, this._storage);
          if (updated) this._session = updated;
        }
        return this._sessionEpoch === epoch ? token : null;
      } catch (err) {
        if (err?.name === "AbortError" || err?.code === "ABORTED") throw err;
        return this._sessionEpoch === epoch ? current.relayToken || null : null;
      }
    })().finally(() => {
      if (this._relayTokenPromise === promise) {
        this._relayTokenPromise = null;
        this._relayTokenEpoch = -1;
      }
    });
    this._relayTokenPromise = promise;
    this._relayTokenEpoch = epoch;
    return promise;
  }

  async _fetchRelayJson(relayBaseUrl, path, { method = "GET", body, signal } = {}) {
    const base = resolveRelayV2BaseUrl(relayBaseUrl || this.relayBaseUrl);
    if (!isAllowedRelayBaseUrl(base, this.relayBaseUrl)) return null;
    let token = this.getSession()?.relayToken || null;
    if (!token) {
      token = await this.ensureRelayToken({ signal });
      if (!token) return null;
    }
    const send = async (bearer) => {
      const headers = { authorization: `Bearer ${bearer}` };
      let payload;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        payload = JSON.stringify(body);
      }
      if (signal?.aborted) {
        throw createAbortError();
      }
      const timeoutController = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => timeoutController.abort();
      signal?.addEventListener?.("abort", onExternalAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
      }, RELAY_HTTP_TIMEOUT_MS);
      if (typeof timer?.unref === "function") timer.unref();
      try {
        const res = await this._fetch(`${base}${path}`, {
          method,
          headers,
          body: payload,
          signal: timeoutController.signal,
        });
        const data = await safeReadAccountJson(res);
        return { status: res.status, ok: res.ok, data };
      } catch (err) {
        if (timedOut && !signal?.aborted) {
          return null;
        }
        if (signal?.aborted) {
          throw err?.name === "AbortError" ? err : createAbortError();
        }
        throw err;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onExternalAbort);
      }
    };
    let res = await send(token);
    if (!res) return null;
    if (res.status === 401) {
      const refreshed = await this.ensureRelayToken({ forceRefresh: true, signal });
      if (!refreshed || refreshed === token) return res;
      token = refreshed;
      res = await send(token);
    }
    return res;
  }

  async fetchRelayOnlineHosts({ signal } = {}) {
    try {
      const res = await this._fetchRelayJson(this.relayBaseUrl, "/v2/account/hosts", {
        method: "GET",
        signal,
      });
      if (!res || !res.ok || !Array.isArray(res.data?.hosts)) {
        return null;
      }
      return res.data.hosts;
    } catch {
      return null;
    }
  }

  _resetSignalState() {
    this._signalCoordinator.reset();
  }

  loadCachedDevices() {
    const userId = this.getSession()?.user?.id;
    return loadCachedAccountDevices(this._storage, userId);
  }

  ensureSignalToken(opts) {
    return this._signalCoordinator.ensureSignalToken(opts);
  }

  fetchSignalDevices(opts) {
    return this._signalCoordinator.fetchSignalDevices(opts);
  }

  async listDevices({ signal } = {}) {
    const userId = this.getSession()?.user?.id || "";
    const selfDeviceId = this.getDeviceId();
    const relayPromise = this.fetchRelayOnlineHosts({ signal });

    if (this._signalCoordinator.enabled && !this._signalCoordinator.isInCooldown(this._now())) {
      const [signalOutcome, relayOutcome] = await Promise.allSettled([
        this._signalCoordinator.fetchSignalDevices({ signal }),
        relayPromise,
      ]);
      const relayHosts = relayOutcome.status === "fulfilled" ? relayOutcome.value : null;

      if (signalOutcome.status === "rejected") {
        const err = signalOutcome.reason;
        if (
          err?.code === "SESSION_EXPIRED" ||
          err?.code === "ACCOUNT_DISABLED" ||
          err?.code === "NOT_SIGNED_IN" ||
          err?.name === "AbortError" ||
          err?.code === "ABORTED"
        ) {
          throw err;
        }
      } else if (signalOutcome.value) {
        const merged = mergeSignalDevicesWithDirectory(
          signalOutcome.value.devices,
          relayHosts,
          this.relayBaseUrl,
          selfDeviceId,
        );
        saveCachedAccountDevices(this._storage, userId, merged, this._now());
        return {
          serverTime: signalOutcome.value.serverTime,
          devices: merged,
        };
      }
    }

    const [dirOutcome, relayOutcome] = await Promise.allSettled([
      this.fetchAuthorizedJson("/v1/devices", { method: "GET", signal }),
      relayPromise,
    ]);

    const relayHosts = relayOutcome.status === "fulfilled" ? relayOutcome.value : null;

    if (dirOutcome.status === "rejected") {
      const err = dirOutcome.reason;
      if (
        err?.code === "SESSION_EXPIRED" ||
        err?.code === "ACCOUNT_DISABLED" ||
        err?.code === "NOT_SIGNED_IN"
      ) {
        throw err;
      }
      if (relayHosts !== null) {
        const merged = mergeRelayOnlineHostsWithDirectory([], relayHosts, this.relayBaseUrl);
        saveCachedAccountDevices(this._storage, userId, merged, this._now());
        return {
          serverTime: this._now(),
          devices: merged,
        };
      }
      const cached = loadCachedAccountDevices(this._storage, userId);
      if (cached.length > 0) {
        return {
          serverTime: this._now(),
          devices: cached,
          fromCache: true,
        };
      }
      throw err;
    }

    const res = dirOutcome.value;
    if (!res.ok || !Array.isArray(res.data?.devices)) {
      if (relayHosts !== null) {
        const merged = mergeRelayOnlineHostsWithDirectory([], relayHosts, this.relayBaseUrl);
        saveCachedAccountDevices(this._storage, userId, merged, this._now());
        return {
          serverTime: this._now(),
          devices: merged,
        };
      }
      const cached = loadCachedAccountDevices(this._storage, userId);
      if (cached.length > 0) {
        return {
          serverTime: this._now(),
          devices: cached,
          fromCache: true,
        };
      }
      throw makeAccountError(
        res.data?.error || `Failed to load devices (${res.status})`,
        res.data?.error || "DEVICES_FAILED",
        res.status,
      );
    }

    const merged = mergeRelayOnlineHostsWithDirectory(
      res.data.devices,
      relayHosts,
      this.relayBaseUrl,
    );
    saveCachedAccountDevices(this._storage, userId, merged, this._now());
    return {
      serverTime: Number(res.data.serverTime) || this._now(),
      devices: merged,
    };
  }

  _tryPairViaSignalWS(device, opts) {
    return this._signalCoordinator.tryPairViaSignalWS(device, opts);
  }

  async _tryPairViaRelay1RTT(device, { signal, onPhase } = {}) {
    const hostId = typeof device?.relayHostId === "string" ? device.relayHostId.trim() : "";
    if (!PAIR_RELAY_HOST_ID_RE.test(hostId) || !device?.supportsAccountPair) {
      return null;
    }

    const fromDeviceId = this.getDeviceId();
    const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();
    const reqBytes = getPairCrypto().getRandomValues(new Uint8Array(12));
    const requestId = `rpair_${bytesToBase64Url(reqBytes)}`;
    const relayBase =
      typeof device.relayUrl === "string" && device.relayUrl.trim()
        ? device.relayUrl.trim()
        : this.relayBaseUrl;

    onPhase?.("requesting");
    let res;
    try {
      res = await this._fetchRelayJson(
        relayBase,
        `/v2/account/pair/${encodeURIComponent(hostId)}`,
        {
          method: "POST",
          body: {
            requestId,
            fromDeviceId,
            fromName: this._clientMeta.clientName,
            fromPlatform: this._clientMeta.platform,
            fromPublicKey: publicKeyBase64Url,
          },
          signal,
        },
      );
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "ABORTED") throw err;
      return null;
    }

    if (!res) return null;
    if (res.status === 403 && (res.data?.code === "rejected" || res.data?.code === "suppressed")) {
      throw makeAccountError(res.data?.error || "Pairing rejected", "PAIR_REJECTED", 403);
    }
    if (!res.ok || !res.data?.ok || !res.data?.toPublicKey || !res.data?.bToACiphertext) {
      return null;
    }

    const reportedToDeviceId =
      typeof res.data.toDeviceId === "string" ? res.data.toDeviceId.trim() : "";
    const expectStrictDeviceId = Boolean(device.deviceId && device.deviceId !== hostId);
    if (expectStrictDeviceId && reportedToDeviceId && reportedToDeviceId !== device.deviceId) {
      throw makeAccountError(
        "Pairing response deviceId does not match target device",
        "DEVICE_ID_MISMATCH",
        409,
      );
    }
    const toDeviceId = expectStrictDeviceId
      ? device.deviceId
      : reportedToDeviceId || device.deviceId;
    onPhase?.("decrypting");
    const { sasCode, keyBtoA } = await derivePairSessionKeys({
      ownPrivateKey: privateKey,
      peerPublicKeyBase64Url: res.data.toPublicKey,
      requestId,
      fromDeviceId,
      toDeviceId,
    });
    const payload = await decryptPeerShareEnvelope(keyBtoA, res.data.bToACiphertext, {
      requestId,
      fromDeviceId,
      toDeviceId,
      direction: "b2a",
    });

    return { requestId, sasCode, payload };
  }

  async pairAndGetRelayProfile(
    device,
    {
      signal,
      pollIntervalMs = PAIR_DEFAULT_POLL_INTERVAL_MS,
      timeoutMs = PAIR_DEFAULT_TIMEOUT_MS,
      onPhase,
    } = {},
  ) {
    if (!device?.deviceId) {
      throw makeAccountError("Invalid target device", "INVALID_DEVICE");
    }

    const signalResult = await this._tryPairViaSignalWS(device, {
      signal,
      timeoutMs,
      onPhase,
    });
    if (signalResult) {
      return signalResult;
    }

    const fastResult = await this._tryPairViaRelay1RTT(device, { signal, onPhase });
    if (fastResult) {
      return fastResult;
    }

    const fromDeviceId = this.getDeviceId();
    const { privateKey, publicKeyBase64Url } = await generateEphemeralPairKeyPair();

    onPhase?.("requesting");
    const createRes = await this.fetchAuthorizedJson("/v1/devices/pair-requests", {
      method: "POST",
      body: {
        fromDeviceId,
        fromName: this._clientMeta.clientName,
        fromPlatform: this._clientMeta.platform,
        toDeviceId: device.deviceId,
        initiatorPubKey: publicKeyBase64Url,
      },
      signal,
    });
    if (!createRes.ok || !createRes.data?.id) {
      throw makeAccountError(
        createRes.data?.error || `Pairing request failed (${createRes.status})`,
        createRes.data?.error || "PAIR_CREATE_FAILED",
        createRes.status,
      );
    }

    const requestId = createRes.data.id;
    const deadline = Math.min(
      this._now() + timeoutMs,
      Number(createRes.data.expiresAt) || this._now() + timeoutMs,
    );
    const reqPath = `/v1/devices/pair-requests/${encodeURIComponent(requestId)}`;

    const cancelOnServer = () => {
      void this.fetchAuthorizedJson(`${reqPath}/reject`, {
        method: "POST",
        body: { deviceId: fromDeviceId },
      }).catch(() => {});
    };

    try {
      let current = createRes.data;
      while (current.status === "pending" || current.status === "verifying") {
        onPhase?.(current.status);
        if (this._now() >= deadline) {
          cancelOnServer();
          throw makeAccountError("Pairing timed out waiting for computer", "PAIR_TIMEOUT");
        }
        await this._sleep(pollIntervalMs, signal);
        const pollRes = await this.fetchAuthorizedJson(reqPath, { method: "GET", signal });
        if (!pollRes.ok || !pollRes.data?.status) {
          if (pollRes.status === 404 || pollRes.status === 410) {
            throw makeAccountError("Pairing request expired", "PAIR_EXPIRED", pollRes.status);
          }
          continue;
        }
        current = pollRes.data;
      }

      if (current.status !== "approved") {
        throw makeAccountError(
          `Pairing ${current.status}`,
          current.status === "rejected" ? "PAIR_REJECTED" : "PAIR_EXPIRED",
        );
      }

      if (!current.responderPubKey || !current.responderCiphertext) {
        throw makeAccountError("Incomplete pairing response from computer", "PAIR_INVALID");
      }

      onPhase?.("decrypting");
      const { sasCode, keyBtoA } = await derivePairSessionKeys({
        ownPrivateKey: privateKey,
        peerPublicKeyBase64Url: current.responderPubKey,
        requestId,
        fromDeviceId,
        toDeviceId: device.deviceId,
      });

      const payload = await decryptPeerShareEnvelope(keyBtoA, current.responderCiphertext, {
        requestId,
        fromDeviceId,
        toDeviceId: device.deviceId,
        direction: "b2a",
      });

      onPhase?.("finalizing");
      try {
        await this.fetchAuthorizedJson(`${reqPath}/finalize`, {
          method: "POST",
          body: {
            deviceId: fromDeviceId,
            initiatorShareUnavailable: true,
          },
          signal,
        });
      } catch {
        // Decryption already succeeded; do not block connection if finalize network call fails.
      }

      return { requestId, sasCode, payload };
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "ABORTED") {
        cancelOnServer();
      }
      throw err;
    }
  }
}
