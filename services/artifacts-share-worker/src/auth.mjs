const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const SHARE_TOKEN_AUDIENCE = "codexhost-artifacts-share";
export const SHARE_ADMIN_TOKEN_AUDIENCE = "codexhost-artifacts-share-admin";
export const SHARE_ROOT_COOKIE_NAME = "__Host-chost_share";
export const SHARE_SCOPED_COOKIE_NAME = "__Secure-chost_share";
export const SHARE_COOKIE_NAME = SHARE_ROOT_COOKIE_NAME;
export const SHARE_COOKIE_TTL_SEC = 24 * 60 * 60;

const SLUG_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const SLUG_LENGTH = 10;

const ACCESS_CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";
const ACCESS_CODE_LENGTH = 4;
const USER_ACCESS_CODE_PATTERN = /^[a-z0-9]{4,16}$/i;

const PBKDF2_ITERATIONS = 100_000;
const JWKS_CACHE_TTL_MS = 5 * 60_000;
const JWKS_UNKNOWN_KID_COOLDOWN_MS = 10_000;

export function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export function base64UrlEncodeString(str) {
  return base64UrlEncodeBytes(textEncoder.encode(str));
}

export function base64UrlDecodeBytes(input) {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Empty base64url string");
  }
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + padding);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64UrlDecodeString(input) {
  return textDecoder.decode(base64UrlDecodeBytes(input));
}

export function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length === 0 || hex.length % 2 !== 0) {
    throw new Error("Invalid hex string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(byte)) throw new Error("Invalid hex byte");
    bytes[i] = byte;
  }
  return bytes;
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

function randomFromAlphabet(alphabet, length) {
  const maxUnbiased = Math.floor(256 / alphabet.length) * alphabet.length;
  let out = "";
  const buf = new Uint8Array(length * 2);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      if (buf[i] < maxUnbiased) {
        out += alphabet[buf[i] % alphabet.length];
      }
    }
  }
  return out;
}

export function generateShareSlug() {
  return randomFromAlphabet(SLUG_ALPHABET, SLUG_LENGTH);
}

export function generateAccessCode() {
  return randomFromAlphabet(ACCESS_CODE_ALPHABET, ACCESS_CODE_LENGTH);
}

export function normalizeAccessCode(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\s-]+/g, "").toUpperCase();
}

/** Validate a user-supplied access code (4-16 ASCII alphanumeric chars, ignoring whitespace/hyphens). */
export function validateUserAccessCode(raw) {
  if (typeof raw !== "string") return null;
  const stripped = raw.replace(/[\s-]+/g, "");
  if (!USER_ACCESS_CODE_PATTERN.test(stripped)) return null;
  return stripped.toLowerCase();
}

export async function hashAccessCode(code, existingSaltHex = null) {
  const normalized = normalizeAccessCode(code);
  if (!normalized) {
    throw new Error("Access code must not be empty");
  }
  const saltBytes = existingSaltHex
    ? hexToBytes(existingSaltHex)
    : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(normalized),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
    },
    keyMaterial,
    256,
  );
  return {
    saltHex: bytesToHex(saltBytes),
    hashHex: bytesToHex(new Uint8Array(derived)),
  };
}

export async function verifyAccessCode(code, saltHex, expectedHashHex) {
  const normalized = normalizeAccessCode(code);
  if (!normalized || !saltHex || !expectedHashHex) return false;
  try {
    const { hashHex } = await hashAccessCode(normalized, saltHex);
    return constantTimeEqual(hashHex, expectedHashHex);
  } catch {
    return false;
  }
}

async function importHmacKey(secret, usages) {
  if (typeof secret !== "string" || secret.length < 16) {
    throw new Error("SHARE_COOKIE_SECRET must be configured with at least 16 characters");
  }
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    usages,
  );
}

export async function signShareCookie({ slug, authEpoch, expSec, secret }) {
  const payload = base64UrlEncodeString(JSON.stringify({ slug, epoch: authEpoch, exp: expSec }));
  const key = await importHmacKey(secret, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(payload));
  return `${payload}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

export async function verifyShareCookie(cookieValue, { slug, authEpoch, secret, nowMs }) {
  if (typeof cookieValue !== "string" || !cookieValue || !secret) return false;
  const dot = cookieValue.indexOf(".");
  if (dot <= 0 || dot !== cookieValue.lastIndexOf(".")) return false;
  const payloadB64 = cookieValue.slice(0, dot);
  const sigB64 = cookieValue.slice(dot + 1);
  if (!payloadB64 || !sigB64) return false;

  try {
    const key = await importHmacKey(secret, ["sign"]);
    const expectedSig = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, textEncoder.encode(payloadB64)),
    );
    const expectedB64 = base64UrlEncodeBytes(expectedSig);
    if (!constantTimeEqual(sigB64, expectedB64)) return false;

    const claims = JSON.parse(base64UrlDecodeString(payloadB64));
    if (!claims || claims.slug !== slug || claims.epoch !== authEpoch) return false;
    const nowSec = Math.floor(nowMs / 1000);
    if (typeof claims.exp !== "number" || nowSec >= claims.exp) return false;
    return true;
  } catch {
    return false;
  }
}

export function getShareCookieConfig(customPath) {
  const normalizedPath =
    typeof customPath === "string" ? customPath.trim().replace(/^\/+|\/+$/g, "") : "";
  if (!normalizedPath) {
    return {
      name: SHARE_ROOT_COOKIE_NAME,
      path: "/",
    };
  }
  return {
    name: SHARE_SCOPED_COOKIE_NAME,
    path: `/${normalizedPath}/`,
  };
}

export function serializeShareCookie(value, maxAgeSec, options = {}) {
  const maxAge = Math.max(0, Math.floor(maxAgeSec));
  const name = options.name || SHARE_ROOT_COOKIE_NAME;
  const path = options.path || "/";
  return `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

export function parseCookieValues(request, targetName) {
  const header = request.headers.get("cookie") || "";
  const values = [];
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== targetName) continue;
    const val = part.slice(idx + 1).trim();
    try {
      values.push(decodeURIComponent(val));
    } catch {
      values.push(val);
    }
  }
  return values;
}

export function parseCookies(request) {
  const header = request.headers.get("cookie") || "";
  const map = new Map();
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!name || map.has(name)) continue;
    try {
      map.set(name, decodeURIComponent(val));
    } catch {
      map.set(name, val);
    }
  }
  return map;
}

export function parseBearerToken(request) {
  const auth = request.headers.get("authorization");
  if (typeof auth !== "string" || auth.length <= 7) return null;
  if (auth.slice(0, 7).toLowerCase() !== "bearer ") return null;
  const token = auth.slice(7).trim();
  return token || null;
}

function getExpectedIssuer(env) {
  return (
    (typeof env?.ACCOUNT_ISSUER === "string" && env.ACCOUNT_ISSUER.trim()) ||
    "https://account.chost.dev"
  );
}

function getJwksUrl(env) {
  return (
    (typeof env?.ACCOUNT_JWKS_URL === "string" && env.ACCOUNT_JWKS_URL.trim()) ||
    "https://account.chost.dev/.well-known/jwks.json"
  );
}

async function importEd25519Jwk(jwk) {
  if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") {
    return null;
  }
  try {
    return await crypto.subtle.importKey(
      "jwk",
      { kty: "OKP", crv: "Ed25519", x: jwk.x },
      { name: "Ed25519" },
      false,
      ["verify"],
    );
  } catch {
    return null;
  }
}

export function createShareJwtVerifier({
  fetchImpl = (input, init) => fetch(input, init),
  audience: defaultAudience = SHARE_TOKEN_AUDIENCE,
  requireAdminRole: defaultRequireAdminRole = false,
} = {}) {
  let cachedUrl = "";
  let cachedAtMs = 0;
  let cachedKeys = [];
  let cachedInlineRaw = "";
  let cachedInlineKeys = [];

  async function loadInlineJwks(rawJson) {
    if (cachedInlineRaw === rawJson && cachedInlineKeys.length > 0) {
      return cachedInlineKeys;
    }
    let body;
    try {
      body = JSON.parse(rawJson);
    } catch {
      return [];
    }
    const rawKeys = Array.isArray(body?.keys) ? body.keys : body?.kty ? [body] : [];
    const imported = [];
    for (const jwk of rawKeys) {
      const publicKey = await importEd25519Jwk(jwk);
      if (publicKey) {
        imported.push({
          kid: typeof jwk.kid === "string" ? jwk.kid : null,
          publicKey,
        });
      }
    }
    cachedInlineRaw = rawJson;
    cachedInlineKeys = imported;
    return imported;
  }

  async function loadJwks(env, jwksUrl, nowMs, forceRefresh = false) {
    if (!forceRefresh) {
      const inlineRaw =
        typeof env?.ACCOUNT_PUBLIC_JWKS_JSON === "string"
          ? env.ACCOUNT_PUBLIC_JWKS_JSON.trim()
          : "";
      if (inlineRaw.length > 0) {
        const inlineKeys = await loadInlineJwks(inlineRaw);
        if (inlineKeys.length > 0) return inlineKeys;
      }
    }
    if (
      !forceRefresh &&
      cachedUrl === jwksUrl &&
      cachedKeys.length > 0 &&
      nowMs - cachedAtMs < JWKS_CACHE_TTL_MS
    ) {
      return cachedKeys;
    }
    const response = await fetchImpl(jwksUrl, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch JWKS (HTTP ${response.status})`);
    }
    const body = await response.json();
    const rawKeys = Array.isArray(body?.keys) ? body.keys : [];
    const imported = [];
    for (const jwk of rawKeys) {
      const publicKey = await importEd25519Jwk(jwk);
      if (publicKey) {
        imported.push({
          kid: typeof jwk.kid === "string" ? jwk.kid : null,
          publicKey,
        });
      }
    }
    cachedUrl = jwksUrl;
    cachedAtMs = nowMs;
    cachedKeys = imported;
    return imported;
  }

  return async function verifyShareJwt(
    token,
    { env, nowMs, audience = defaultAudience, requireAdminRole = defaultRequireAdminRole },
  ) {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !sigB64) return null;

    let header;
    let claims;
    let sigBytes;
    try {
      header = JSON.parse(base64UrlDecodeString(headerB64));
      claims = JSON.parse(base64UrlDecodeString(payloadB64));
      sigBytes = base64UrlDecodeBytes(sigB64);
    } catch {
      return null;
    }

    if (!header || header.alg !== "EdDSA") return null;
    const expectedIssuer = getExpectedIssuer(env);
    const expectedAudience = audience || SHARE_TOKEN_AUDIENCE;
    if (!claims || claims.iss !== expectedIssuer || claims.aud !== expectedAudience) {
      return null;
    }
    if (requireAdminRole && claims.role !== "admin") {
      return null;
    }
    if (typeof claims.sub !== "string" || claims.sub.length === 0) return null;
    const nowSec = Math.floor(nowMs / 1000);
    if (typeof claims.exp !== "number" || nowSec >= claims.exp) return null;
    if (typeof claims.nbf === "number" && nowSec < claims.nbf) return null;

    const jwksUrl = getJwksUrl(env);
    let keys;
    try {
      keys = await loadJwks(env, jwksUrl, nowMs, false);
    } catch {
      return null;
    }

    const selectCandidates = (list) =>
      typeof header.kid === "string" && header.kid.length > 0
        ? list.filter((entry) => entry.kid === header.kid)
        : list;

    let candidates = selectCandidates(keys);
    if (candidates.length === 0 && nowMs - cachedAtMs >= JWKS_UNKNOWN_KID_COOLDOWN_MS) {
      try {
        keys = await loadJwks(env, jwksUrl, nowMs, true);
        candidates = selectCandidates(keys);
      } catch {
        return null;
      }
    }

    const signingInput = textEncoder.encode(`${headerB64}.${payloadB64}`);
    for (const candidate of candidates) {
      const valid = await crypto.subtle.verify(
        "Ed25519",
        candidate.publicKey,
        sigBytes,
        signingInput,
      );
      if (valid) {
        return {
          userId: claims.sub,
          sessionId: typeof claims.sid === "string" && claims.sid.length > 0 ? claims.sid : null,
          role: typeof claims.role === "string" && claims.role.length > 0 ? claims.role : null,
          claims,
        };
      }
    }
    return null;
  };
}
