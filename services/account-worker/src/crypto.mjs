const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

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

export async function sha256Bytes(input) {
  const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

export async function sha256Hex(input) {
  return bytesToHex(await sha256Bytes(input));
}

export function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomBase64Url(length = 32) {
  return base64UrlEncodeBytes(randomBytes(length));
}

export function randomHex(length = 16) {
  return bytesToHex(randomBytes(length));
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

export function decodePemPkcs8(rawKey) {
  const stripped = String(rawKey)
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  if (!stripped) {
    throw new Error("Empty PKCS8 key");
  }
  const binary = atob(stripped);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function createSigningKeyCache(injectedKeyPair = null) {
  let cachedFingerprint = "";
  let cachedKeyInfo = null;

  return async function getSigningKeyInfo(env = {}) {
    if (injectedKeyPair) {
      if (cachedKeyInfo && cachedFingerprint === "__injected__") {
        return cachedKeyInfo;
      }
      const pubJwk = await crypto.subtle.exportKey("jwk", injectedKeyPair.publicKey);
      const kid =
        (typeof env.JWT_KEY_ID === "string" && env.JWT_KEY_ID.trim()) ||
        (await sha256Hex(pubJwk.x)).slice(0, 16);
      cachedFingerprint = "__injected__";
      cachedKeyInfo = {
        privateKey: injectedKeyPair.privateKey,
        publicKey: injectedKeyPair.publicKey,
        kid,
        publicJwk: {
          kty: "OKP",
          crv: "Ed25519",
          alg: "EdDSA",
          use: "sig",
          kid,
          x: pubJwk.x,
        },
      };
      return cachedKeyInfo;
    }

    const rawJwk = typeof env.JWT_PRIVATE_JWK === "string" ? env.JWT_PRIVATE_JWK.trim() : "";
    const rawPem =
      typeof env.JWT_PRIVATE_KEY_PEM === "string" ? env.JWT_PRIVATE_KEY_PEM.trim() : "";
    const rawKid = typeof env.JWT_KEY_ID === "string" ? env.JWT_KEY_ID.trim() : "";
    if (!rawJwk && !rawPem) {
      return null;
    }

    const fingerprint = await sha256Hex(`${rawKid}\0${rawJwk}\0${rawPem}`);
    if (cachedKeyInfo && cachedFingerprint === fingerprint) {
      return cachedKeyInfo;
    }

    let privateKey;
    if (rawJwk) {
      const parsed = JSON.parse(rawJwk);
      privateKey = await crypto.subtle.importKey("jwk", parsed, { name: "Ed25519" }, true, [
        "sign",
      ]);
    } else {
      const der = decodePemPkcs8(rawPem);
      privateKey = await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, true, ["sign"]);
    }

    const exported = await crypto.subtle.exportKey("jwk", privateKey);
    const publicJwkMaterial = { kty: "OKP", crv: "Ed25519", x: exported.x };
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      publicJwkMaterial,
      { name: "Ed25519" },
      true,
      ["verify"],
    );
    const kid = rawKid || (await sha256Hex(exported.x)).slice(0, 16);

    cachedFingerprint = fingerprint;
    cachedKeyInfo = {
      privateKey,
      publicKey,
      kid,
      publicJwk: {
        kty: "OKP",
        crv: "Ed25519",
        alg: "EdDSA",
        use: "sig",
        kid,
        x: exported.x,
      },
    };
    return cachedKeyInfo;
  };
}

export async function signEd25519Jwt(claims, keyInfo) {
  const header = base64UrlEncodeString(
    JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: keyInfo.kid }),
  );
  const payload = base64UrlEncodeString(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  const sigBuffer = await crypto.subtle.sign(
    "Ed25519",
    keyInfo.privateKey,
    textEncoder.encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sigBuffer))}`;
}

export async function verifyEd25519Jwt(token, publicKey, options = {}) {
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
  if (options.kid && header.kid !== options.kid) return null;

  const verified = await crypto.subtle.verify(
    "Ed25519",
    publicKey,
    sigBytes,
    textEncoder.encode(`${headerB64}.${payloadB64}`),
  );
  if (!verified) return null;

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (typeof claims.exp !== "number" || nowSec >= claims.exp) return null;
  if (typeof claims.nbf === "number" && nowSec < claims.nbf) return null;
  if (options.issuer && claims.iss !== options.issuer) return null;
  if (options.audience && claims.aud !== options.audience) return null;

  return claims;
}

export async function signAppleClientSecret({
  teamId,
  clientId,
  keyId,
  privateKeyPem,
  nowMs = Date.now(),
}) {
  const der = decodePemPkcs8(privateKeyPem);
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 300;
  const header = base64UrlEncodeString(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = base64UrlEncodeString(
    JSON.stringify({
      iss: teamId,
      iat,
      exp,
      aud: "https://appleid.apple.com",
      sub: clientId,
    }),
  );
  const signingInput = `${header}.${claims}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    textEncoder.encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(sig))}`;
}

export async function verifyRs256JwtWithJwks(idToken, jwks, options = {}) {
  if (typeof idToken !== "string") throw new Error("Missing id_token");
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed id_token");
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(base64UrlDecodeString(headerB64));
  const claims = JSON.parse(base64UrlDecodeString(payloadB64));
  const sigBytes = base64UrlDecodeBytes(sigB64);

  if (!header || typeof header.kid !== "string" || header.kid.length === 0) {
    throw new Error("Missing Apple id_token kid");
  }
  if (header.alg !== "RS256") {
    throw new Error(`Unsupported Apple id_token alg: ${header.alg}`);
  }
  const jwk = Array.isArray(jwks?.keys)
    ? jwks.keys.find((k) => k && k.kid === header.kid && k.kty === "RSA")
    : null;
  if (!jwk) {
    throw new Error("Matching Apple JWKS key not found");
  }
  const pubKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    pubKey,
    sigBytes,
    textEncoder.encode(`${headerB64}.${payloadB64}`),
  );
  if (!valid) throw new Error("Invalid Apple id_token signature");

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (typeof claims.exp !== "number" || nowSec >= claims.exp) {
    throw new Error("Expired Apple id_token");
  }
  if (options.issuer && claims.iss !== options.issuer) {
    throw new Error("Invalid Apple id_token issuer");
  }
  if (options.audience && claims.aud !== options.audience) {
    throw new Error("Invalid Apple id_token audience");
  }
  return claims;
}
