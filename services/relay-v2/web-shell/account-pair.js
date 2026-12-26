/**
 * CodexHost Account Login & Direct-Connect Auto-Pairing for Relay v2 Web Shell.
 *
 * Implements:
 *  1. WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM pairing envelope crypto
 *     (byte-for-byte compatible with packages/web-server/src/device-pair-crypto.ts).
 *  2. Ed25519 anti-MITM host signature verification against the account directory's `hostPublicKey`.
 *  3. OAuth2-style Device Code login, localStorage persistence, automatic 401 refresh, and logout.
 *  4. Account computer directory (`GET /v1/devices`) and click-to-connect direct knock over
 *     Relay v2 (`0x07`/`0x08`/`0x09`) or LAN/Tailscale (`POST /api/account-connect-pair`).
 */

import {
  PACKET_ACCOUNT_PAIR_ERROR,
  PACKET_ACCOUNT_PAIR_HELLO,
  PACKET_ACCOUNT_PAIR_OK,
  base64UrlToBytes,
  bytesToBase64Url,
  concatBytes,
  utf8Decode,
  utf8Encode,
} from "./crypto.js";

export const ACCOUNT_STORAGE_KEY = "codexhost.relayV2.account.v1";
export const MOBILE_DEVICE_ID_STORAGE_KEY = "codexhost.relayV2.mobileDeviceId.v1";
export const DEFAULT_ACCOUNT_API_URL = "https://account.chost.dev";
export const DEFAULT_RELAY_V2_URL = "https://ws.chost.dev";
export const ACCOUNT_CONNECT_PAIR_TRANSCRIPT_PREFIX = "codexhost-account-connect-pair-v1";

const PAIR_ECDH_RAW_PUBLIC_KEY_BYTES = 65;
const PAIR_AES_GCM_IV_BYTES = 12;
const PAIR_AES_GCM_TAG_BYTES = 16;
const PAIR_RELAY_HOST_ID_RE = /^[a-z2-7]{26}$/;
const PAIR_RELAY_PIN_RE = /^[A-Za-z0-9_-]{43}$/;
const ED25519_PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/;
const ED25519_SIG_RE = /^[A-Za-z0-9_-]{86}$/;
const DIRECT_CONNECT_TIMEOUT_MS = 12_000;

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

export function buildAccountConnectTranscript({
  requestId,
  toDeviceId,
  fromDeviceId,
  clientPubKey,
  serverPubKey,
  ciphertext,
}) {
  return utf8Encode(
    [
      ACCOUNT_CONNECT_PAIR_TRANSCRIPT_PREFIX,
      requestId,
      toDeviceId,
      fromDeviceId,
      clientPubKey,
      serverPubKey,
      ciphertext,
    ].join("\n"),
  );
}

/** Verify the desktop's Ed25519 `hostSignature` against the directory's `hostPublicKey`. */
export async function verifyHostConnectSignature(
  hostPublicKeyBase64Url,
  signatureBase64Url,
  fields,
) {
  if (
    typeof hostPublicKeyBase64Url !== "string" ||
    !ED25519_PUBKEY_RE.test(hostPublicKeyBase64Url) ||
    typeof signatureBase64Url !== "string" ||
    !ED25519_SIG_RE.test(signatureBase64Url)
  ) {
    return false;
  }
  try {
    const subtle = getPairCrypto().subtle;
    const sigBytes = base64UrlToBytes(signatureBase64Url);
    if (sigBytes.byteLength !== 64) return false;
    const pubKey = await subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: hostPublicKeyBase64Url },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await subtle.verify("Ed25519", pubKey, sigBytes, buildAccountConnectTranscript(fields));
  } catch {
    return false;
  }
}

export function encodeAccountPairHelloFrame(payload) {
  const jsonBytes = utf8Encode(JSON.stringify(payload));
  return concatBytes(new Uint8Array([PACKET_ACCOUNT_PAIR_HELLO]), jsonBytes);
}

export function decodeAccountPairReplyFrame(rawBytes) {
  const bytes =
    rawBytes instanceof Uint8Array
      ? rawBytes
      : rawBytes instanceof ArrayBuffer
        ? new Uint8Array(rawBytes)
        : ArrayBuffer.isView(rawBytes)
          ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
          : null;
  if (!bytes || bytes.byteLength < 2) {
    throw new Error("Invalid account pair reply frame");
  }
  const type = bytes[0];
  if (type !== PACKET_ACCOUNT_PAIR_OK && type !== PACKET_ACCOUNT_PAIR_ERROR) {
    throw new Error(`Unexpected account pair reply packet 0x${type.toString(16)}`);
  }
  const data = JSON.parse(utf8Decode(bytes.subarray(1)));
  return { type, data };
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

function isHttpUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/** Classify device entry purely by its public connect entrypoints (ignoring `online`). */
export function classifyAccountDevice(device) {
  if (!device || typeof device !== "object") return "unavailable";
  const hasRelayHostId =
    typeof device.relayHostId === "string" && PAIR_RELAY_HOST_ID_RE.test(device.relayHostId.trim());
  const hasRelayUrl = isHttpUrl(device.relayUrl);
  if (hasRelayHostId && hasRelayUrl) {
    return "relay";
  }
  if (isHttpUrl(device.directOrigin)) {
    return "direct";
  }
  if (hasRelayHostId) {
    return "relay";
  }
  return "unavailable";
}

export function findMatchingSavedHostForDevice(savedHosts, device, currentUserId = "") {
  if (!Array.isArray(savedHosts) || !device || typeof device !== "object") {
    return { host: null, fingerprintMatch: false };
  }
  const relayHostId =
    typeof device.relayHostId === "string" ? device.relayHostId.trim().toLowerCase() : "";
  const deviceId = typeof device.deviceId === "string" ? device.deviceId.trim() : "";
  const matched =
    savedHosts.find((h) => {
      if (currentUserId && h.accountUserId && h.accountUserId !== currentUserId) return false;
      return (
        (deviceId && h.accountDeviceId === deviceId) ||
        (relayHostId && typeof h.hostId === "string" && h.hostId.toLowerCase() === relayHostId)
      );
    }) || null;
  const deviceFp =
    typeof device.shareFingerprint === "string" ? device.shareFingerprint.trim() : "";
  const savedFp =
    matched && typeof matched.shareFingerprint === "string" ? matched.shareFingerprint.trim() : "";
  const fingerprintMatch = Boolean(matched && (!deviceFp || (savedFp && deviceFp === savedFp)));
  return { host: matched, fingerprintMatch };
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

function buildAccountPairRelayWsUrl(relayUrl, hostId) {
  const parsed = new URL(relayUrl.trim());
  parsed.protocol = parsed.protocol === "http:" ? "ws:" : "wss:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/v2/connect/${encodeURIComponent(hostId)}`;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function mapHostPairError(code, message, status = 0) {
  if (code === "rejected") {
    return makeAccountError(
      message || "Same-account auto-connect is disabled",
      "PAIR_REJECTED",
      403,
    );
  }
  if (code === "signed_out" || code === "account_mismatch" || code === "device_mismatch") {
    return makeAccountError(message || "Account verification failed", "PAIR_REJECTED", 403);
  }
  if (code === "invalid_ticket" || code === "replay") {
    return makeAccountError(message || "Connect ticket rejected", "TICKET_INVALID", status || 401);
  }
  if (code === "share_unavailable") {
    return makeAccountError(
      message || "Remote access is unavailable on host",
      "HOST_UNREACHABLE",
      503,
    );
  }
  return makeAccountError(message || "Direct connect handshake failed", "PAIR_FAILED", status);
}

function normalizeDirectoryDevice(raw) {
  if (!raw || typeof raw !== "object") return null;
  const deviceId = typeof raw.deviceId === "string" ? raw.deviceId.trim() : "";
  if (!deviceId) return null;
  const relayHostId = typeof raw.relayHostId === "string" ? raw.relayHostId.trim() : "";
  const relayUrl = typeof raw.relayUrl === "string" ? raw.relayUrl.trim().replace(/\/+$/, "") : "";
  const relayPin = typeof raw.relayPin === "string" ? raw.relayPin.trim() : "";
  const directOrigin =
    typeof raw.directOrigin === "string" ? raw.directOrigin.trim().replace(/\/+$/, "") : "";
  const hostPublicKey = typeof raw.hostPublicKey === "string" ? raw.hostPublicKey.trim() : "";
  return {
    deviceId,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : deviceId,
    platform:
      typeof raw.platform === "string" && raw.platform.trim() ? raw.platform.trim() : "unknown",
    appVersion: typeof raw.appVersion === "string" ? raw.appVersion.trim() : "",
    relayHostId: relayHostId || null,
    relayUrl: relayUrl || null,
    relayPin: relayPin || null,
    directOrigin: directOrigin || null,
    hostPublicKey: hostPublicKey || null,
    shareable: raw.shareable !== false,
    shareFingerprint: typeof raw.shareFingerprint === "string" ? raw.shareFingerprint.trim() : "",
    reachability: typeof raw.reachability === "string" ? raw.reachability.trim() : null,
    lastSeenAt: Number(raw.lastSeenAt) || 0,
  };
}

export class AccountPairClient {
  constructor(options = {}) {
    this.baseUrl = resolveAccountApiBaseUrl(options.baseUrl);
    this.relayBaseUrl = resolveRelayV2BaseUrl(options.relayBaseUrl);
    this._fetch = options.fetchImpl || ((input, init) => globalThis.fetch(input, init));
    this._wsFactory = options.webSocketFactory || ((url) => new globalThis.WebSocket(url));
    this._storage =
      options.storage !== undefined
        ? options.storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    this._now = options.now || (() => Date.now());
    this._clientMeta = options.clientMeta || detectWebShellClientMeta();
    this._session = loadAccountSession(this._storage);
    this._sessionEpoch = 0;
    this._refreshPromise = null;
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
    return { status: res.status, ok: res.ok, data };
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
      clearAccountSession(this._storage);
      throw makeAccountError(res.data?.error || "Session expired", "SESSION_EXPIRED", 401);
    }
    if (res.status === 403 && res.data?.error === "account_disabled") {
      this._sessionEpoch += 1;
      this._session = null;
      clearAccountSession(this._storage);
      throw makeAccountError("Account disabled", "ACCOUNT_DISABLED", 403);
    }
    return res;
  }

  async logout() {
    const current = this.getSession();
    this._sessionEpoch += 1;
    this._session = null;
    clearAccountSession(this._storage);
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

  /** Fetch all computers bound to the signed-in account directly from `/v1/devices` (zero probing). */
  async listDevices({ signal } = {}) {
    const res = await this.fetchAuthorizedJson("/v1/devices", { method: "GET", signal });
    if (!res.ok || !Array.isArray(res.data?.devices)) {
      throw makeAccountError(
        res.data?.error || `Failed to load devices (${res.status})`,
        res.data?.error || "DEVICES_FAILED",
        res.status,
      );
    }
    const devices = res.data.devices.map(normalizeDirectoryDevice).filter(Boolean);
    return {
      serverTime: Number(res.data.serverTime) || this._now(),
      devices,
    };
  }

  /** Mint a 60s single-target Ed25519 connect ticket from the account service. */
  async requestConnectTicket(deviceId, { signal } = {}) {
    const res = await this.fetchAuthorizedJson(
      `/v1/devices/${encodeURIComponent(deviceId)}/connect-ticket`,
      {
        method: "POST",
        body: {
          clientDeviceId: this.getDeviceId(),
          clientName: this._clientMeta.clientName,
          clientPlatform: this._clientMeta.platform,
        },
        signal,
      },
    );
    if (!res.ok || typeof res.data?.ticket !== "string" || !res.data.ticket) {
      throw makeAccountError(
        res.data?.error || `Failed to issue connect ticket (${res.status})`,
        res.data?.error || "CONNECT_TICKET_FAILED",
        res.status,
      );
    }
    return res.data;
  }

  async _knockViaRelayV2(relayUrl, hostId, helloPayload, { signal, timeoutMs }) {
    const wsUrl = buildAccountPairRelayWsUrl(relayUrl, hostId);
    const frameBytes = encodeAccountPairHelloFrame(helloPayload);

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(createAbortError());
        return;
      }

      let ws;
      try {
        ws = this._wsFactory(wsUrl);
      } catch (err) {
        reject(
          makeAccountError(
            err instanceof Error ? err.message : "Unable to connect to relay",
            "HOST_UNREACHABLE",
          ),
        );
        return;
      }

      try {
        ws.binaryType = "arraybuffer";
      } catch {
        // Some custom WebSocket mocks ignore binaryType assignment.
      }

      let settled = false;
      let sentHello = false;

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        ws.removeEventListener?.("message", onMessage);
        ws.removeEventListener?.("error", onError);
        ws.removeEventListener?.("close", onClose);
      };

      const closeQuietly = () => {
        try {
          if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000, "done");
        } catch {
          // ignore
        }
      };

      const finishResolve = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        closeQuietly();
        resolve(value);
      };

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        closeQuietly();
        reject(err);
      };

      const onAbort = () => finishReject(createAbortError());
      signal?.addEventListener?.("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        finishReject(makeAccountError("Timed out connecting to computer", "HOST_UNREACHABLE"));
      }, timeoutMs);
      if (typeof timer?.unref === "function") timer.unref();

      const onMessage = async (event) => {
        if (settled) return;
        const payload = event?.data ?? event;
        if (typeof payload === "string") {
          let msg;
          try {
            msg = JSON.parse(payload);
          } catch {
            return;
          }
          if (msg?.type === "paired" && !sentHello) {
            sentHello = true;
            try {
              ws.send(frameBytes);
            } catch {
              finishReject(
                makeAccountError("Failed to send direct-connect handshake", "HOST_UNREACHABLE"),
              );
            }
          }
          return;
        }

        let bytes;
        try {
          if (payload instanceof ArrayBuffer) {
            bytes = new Uint8Array(payload);
          } else if (ArrayBuffer.isView(payload)) {
            bytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
          } else if (typeof Blob !== "undefined" && payload instanceof Blob) {
            bytes = new Uint8Array(await payload.arrayBuffer());
          } else {
            return;
          }
          const decoded = decodeAccountPairReplyFrame(bytes);
          if (decoded.type === PACKET_ACCOUNT_PAIR_OK) {
            finishResolve(decoded.data);
          } else {
            finishReject(mapHostPairError(decoded.data?.code, decoded.data?.error));
          }
        } catch {
          finishReject(makeAccountError("Malformed direct-connect response", "PAIR_FAILED"));
        }
      };

      const onError = () => {
        finishReject(makeAccountError("Unable to reach computer via relay", "HOST_UNREACHABLE"));
      };

      const onClose = (event) => {
        if (settled) return;
        const code = typeof event?.code === "number" ? event.code : 1006;
        finishReject(
          makeAccountError(
            `Computer is unreachable (close ${code})`,
            "HOST_UNREACHABLE",
            code === 4404 ? 404 : 0,
          ),
        );
      };

      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
    });
  }

  async _knockViaDirectHttp(directOrigin, helloPayload, { signal, timeoutMs }) {
    if (signal?.aborted) throw createAbortError();
    const base = directOrigin.trim().replace(/\/+$/, "");
    const timeoutController = new AbortController();
    let timedOut = false;
    const onAbort = () => timeoutController.abort();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, timeoutMs);
    if (typeof timer?.unref === "function") timer.unref();
    try {
      const res = await this._fetch(`${base}/api/account-connect-pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(helloPayload),
        signal: timeoutController.signal,
      });
      const data = await safeReadAccountJson(res);
      if (res.ok && data?.ok === true) {
        return data;
      }
      throw mapHostPairError(data?.code, data?.error, res.status);
    } catch (err) {
      if (err?.code && err.code !== "ABORTED") throw err;
      if (signal?.aborted && !timedOut) throw createAbortError();
      throw makeAccountError("Unable to reach computer over direct origin", "HOST_UNREACHABLE");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }
  }

  /**
   * 1-click zero-QR direct connect:
   *  1. Mint a 60s Ed25519 connect ticket from Account Worker
   *  2. Knock the computer over Relay v2 (`0x07`/`0x08`) or LAN/Tailscale HTTP
   *  3. Verify `hostSignature` against the directory's `hostPublicKey` (anti-MITM)
   *  4. Decrypt and validate `PeerSharePayload`
   */
  async connectDeviceDirect(
    device,
    { signal, timeoutMs = DIRECT_CONNECT_TIMEOUT_MS, onPhase } = {},
  ) {
    if (!device?.deviceId) {
      throw makeAccountError("Invalid target device", "INVALID_DEVICE");
    }
    const hostPublicKey =
      typeof device.hostPublicKey === "string" ? device.hostPublicKey.trim() : "";
    if (!ED25519_PUBKEY_RE.test(hostPublicKey)) {
      throw makeAccountError(
        "Target computer does not advertise a hostPublicKey yet",
        "HOST_KEY_MISSING",
      );
    }

    const relayHostId = typeof device.relayHostId === "string" ? device.relayHostId.trim() : "";
    const hasValidRelayHostId = PAIR_RELAY_HOST_ID_RE.test(relayHostId);
    const hasDeviceRelayUrl = isHttpUrl(device.relayUrl);
    const directOrigin = isHttpUrl(device.directOrigin) ? device.directOrigin.trim() : "";
    const useRelay =
      hasValidRelayHostId && (hasDeviceRelayUrl || (!directOrigin && isHttpUrl(this.relayBaseUrl)));
    const relayUrl = hasDeviceRelayUrl ? device.relayUrl.trim() : this.relayBaseUrl;
    if (!useRelay && !directOrigin) {
      throw makeAccountError("Target computer has no reachable endpoint", "HOST_UNREACHABLE");
    }

    onPhase?.("ticket");
    const { ticket } = await this.requestConnectTicket(device.deviceId, { signal });

    const fromDeviceId = this.getDeviceId();
    const { privateKey, publicKeyBase64Url: clientPubKey } = await generateEphemeralPairKeyPair();
    const reqBytes = getPairCrypto().getRandomValues(new Uint8Array(12));
    const requestId = `ac_${bytesToBase64Url(reqBytes)}`;

    const helloPayload = {
      v: 1,
      requestId,
      ticket,
      fromDeviceId,
      clientPubKey,
      clientName: this._clientMeta.clientName,
      clientPlatform: this._clientMeta.platform,
    };

    onPhase?.("knocking");
    const reply = useRelay
      ? await this._knockViaRelayV2(relayUrl, relayHostId, helloPayload, { signal, timeoutMs })
      : await this._knockViaDirectHttp(directOrigin, helloPayload, { signal, timeoutMs });

    onPhase?.("verifying");
    if (
      !reply ||
      reply.v !== 1 ||
      reply.ok !== true ||
      reply.requestId !== requestId ||
      reply.toDeviceId !== device.deviceId ||
      typeof reply.serverPubKey !== "string" ||
      typeof reply.ciphertext !== "string" ||
      typeof reply.hostSignature !== "string"
    ) {
      throw makeAccountError("Incomplete direct-connect response", "PAIR_FAILED");
    }

    const validSig = await verifyHostConnectSignature(hostPublicKey, reply.hostSignature, {
      requestId,
      toDeviceId: device.deviceId,
      fromDeviceId,
      clientPubKey,
      serverPubKey: reply.serverPubKey,
      ciphertext: reply.ciphertext,
    });
    if (!validSig) {
      throw makeAccountError(
        "Host identity signature verification failed",
        "HOST_SIGNATURE_INVALID",
      );
    }

    onPhase?.("decrypting");
    const { sasCode, keyBtoA } = await derivePairSessionKeys({
      ownPrivateKey: privateKey,
      peerPublicKeyBase64Url: reply.serverPubKey,
      requestId,
      fromDeviceId,
      toDeviceId: device.deviceId,
    });

    const payload = await decryptPeerShareEnvelope(keyBtoA, reply.ciphertext, {
      requestId,
      fromDeviceId,
      toDeviceId: device.deviceId,
      direction: "b2a",
    });

    return { requestId, sasCode, payload };
  }
}
