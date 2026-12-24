const APNS_PRODUCTION_BASE_URL = "https://api.push.apple.com";
const APNS_SANDBOX_BASE_URL = "https://api.sandbox.push.apple.com";
const DEFAULT_APNS_TOPIC = "ai.bytepioneer.codexhost.ios";

const MAX_BODY_BYTES = 4096;
const MAX_PAYLOAD_BYTES = 3072;
const MAX_COLLAPSE_ID_BYTES = 64;
const MAX_RESPONSE_BYTES = 4096;
const JWT_VALIDITY_MS = 45 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 10_000;
const MAX_BUCKET_ENTRIES = 4096;
const BUCKET_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

const IP_BURST = 30;
const IP_RATE_PER_SEC = 120 / 60;
const TOKEN_BURST = 10;
const TOKEN_RATE_PER_SEC = 30 / 60;

const HEX_TOKEN_RE = /^[0-9a-fA-F]{64,256}$/;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

class KeyedRateLimiter {
  constructor(burst, ratePerSec) {
    this.burst = burst;
    this.ratePerSec = ratePerSec;
    this.entries = new Map();
    this.lastCleanup = 0;
  }

  allow(key, nowMs) {
    if (
      this.entries.size >= MAX_BUCKET_ENTRIES ||
      (this.lastCleanup > 0 && nowMs - this.lastCleanup >= BUCKET_IDLE_TIMEOUT_MS)
    ) {
      for (const [k, entry] of this.entries) {
        if (nowMs - entry.lastTick >= BUCKET_IDLE_TIMEOUT_MS) {
          this.entries.delete(k);
        }
      }
      if (this.entries.size >= MAX_BUCKET_ENTRIES) {
        this.entries.clear();
      }
      this.lastCleanup = nowMs;
    }
    if (this.lastCleanup === 0) {
      this.lastCleanup = nowMs;
    }

    const entry = this.entries.get(key);
    if (!entry) {
      this.entries.set(key, { tokens: this.burst - 1, lastTick: nowMs });
      return true;
    }

    const elapsedSec = (nowMs - entry.lastTick) / 1000;
    if (elapsedSec > 0) {
      entry.tokens = Math.min(this.burst, entry.tokens + elapsedSec * this.ratePerSec);
      entry.lastTick = nowMs;
    }
    if (entry.tokens < 1) {
      return false;
    }
    entry.tokens -= 1;
    return true;
  }
}

function jsonResponse(status, payload, extraHeaders = undefined) {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function base64UrlEncodeBytes(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function base64UrlEncodeString(str) {
  return base64UrlEncodeBytes(textEncoder.encode(str));
}

function decodePemPkcs8(rawKey) {
  const stripped = String(rawKey)
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
  if (!stripped) {
    throw new Error("Empty APNs private key");
  }
  const binary = atob(stripped);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function constantTimeEqual(a, b) {
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

function bearerTokenMatches(authHeader, expected) {
  if (typeof authHeader !== "string" || authHeader.length <= 7) return false;
  if (authHeader.slice(0, 7).toLowerCase() !== "bearer ") return false;
  return constantTimeEqual(authHeader.slice(7), expected);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidCollapseId(value) {
  if (value === undefined || value === "") return true;
  if (typeof value !== "string") return false;
  const bytes = textEncoder.encode(value);
  if (bytes.length > MAX_COLLAPSE_ID_BYTES) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] < 0x20 || bytes[i] === 0x7f) return false;
  }
  return true;
}

function validateAndCompactPayload(payload) {
  if (!isPlainObject(payload)) {
    return { error: "invalid_payload" };
  }
  if (!Object.prototype.hasOwnProperty.call(payload, "aps") || payload.aps === undefined) {
    return { error: "missing_aps" };
  }
  if (!isPlainObject(payload.aps) || Object.keys(payload.aps).length === 0) {
    return { error: "invalid_aps" };
  }
  const compacted = JSON.stringify(payload);
  if (textEncoder.encode(compacted).length > MAX_PAYLOAD_BYTES) {
    return { error: "payload_too_large" };
  }
  return { compacted };
}

async function readBoundedBody(request, maxBytes) {
  const declaredLen = request.headers.get("content-length");
  if (declaredLen !== null) {
    const parsed = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { tooLarge: true };
    }
  }
  if (!request.body) {
    return { text: "" };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { invalid: true };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { text: textDecoder.decode(merged) };
  } catch {
    return { invalid: true };
  }
}

export function createApnsGatewayHandler(options = {}) {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const ipLimiter = new KeyedRateLimiter(IP_BURST, IP_RATE_PER_SEC);
  const tokenLimiter = new KeyedRateLimiter(TOKEN_BURST, TOKEN_RATE_PER_SEC);

  let cachedKeyFingerprint = "";
  let cachedCryptoKey = null;
  let cachedJwt = "";
  let cachedJwtUntil = 0;

  async function getSigningKey(rawKey, keyId, teamId) {
    const fingerprint = `${keyId}:${teamId}:${rawKey.length}:${rawKey.slice(-24)}`;
    if (cachedCryptoKey && cachedKeyFingerprint === fingerprint) {
      return cachedCryptoKey;
    }
    const der = decodePemPkcs8(rawKey);
    const cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    cachedKeyFingerprint = fingerprint;
    cachedCryptoKey = cryptoKey;
    cachedJwt = "";
    cachedJwtUntil = 0;
    return cryptoKey;
  }

  async function getBearerJwt(rawKey, keyId, teamId) {
    const nowMs = now();
    const cryptoKey = await getSigningKey(rawKey, keyId, teamId);
    if (cachedJwt && nowMs < cachedJwtUntil) {
      return cachedJwt;
    }
    const header = base64UrlEncodeString(JSON.stringify({ alg: "ES256", kid: keyId }));
    const claims = base64UrlEncodeString(
      JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }),
    );
    const signingInput = `${header}.${claims}`;
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      cryptoKey,
      textEncoder.encode(signingInput),
    );
    const jwt = `${signingInput}.${base64UrlEncodeBytes(new Uint8Array(signature))}`;
    cachedJwt = jwt;
    cachedJwtUntil = nowMs + JWT_VALIDITY_MS;
    return jwt;
  }

  return async function handleFetch(request, env = {}) {
    const url = new URL(request.url);
    const keyP8 = typeof env.APNS_KEY_P8 === "string" ? env.APNS_KEY_P8.trim() : "";
    const keyId = typeof env.APNS_KEY_ID === "string" ? env.APNS_KEY_ID.trim() : "";
    const teamId = typeof env.APNS_TEAM_ID === "string" ? env.APNS_TEAM_ID.trim() : "";
    const configured = keyP8.length > 0 && keyId.length > 0 && teamId.length > 0;

    if (url.pathname === "/healthz") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse(
          405,
          { ok: false, reason: "method_not_allowed" },
          { allow: "GET, HEAD" },
        );
      }
      return jsonResponse(200, { ok: true, configured });
    }

    if (url.pathname !== "/v2/push/apns") {
      return jsonResponse(404, { ok: false, reason: "not_found" });
    }

    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, reason: "method_not_allowed" }, { allow: "POST" });
    }

    if (!configured) {
      return jsonResponse(503, { ok: false, reason: "apns_not_configured" });
    }

    const authToken = typeof env.APNS_AUTH_TOKEN === "string" ? env.APNS_AUTH_TOKEN.trim() : "";
    if (authToken && !bearerTokenMatches(request.headers.get("authorization"), authToken)) {
      return jsonResponse(401, { ok: false, reason: "unauthorized" });
    }

    const nowMs = now();
    const clientIp =
      request.headers.get("cf-connecting-ip") ||
      request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "unknown";
    if (!ipLimiter.allow(clientIp, nowMs)) {
      return jsonResponse(429, { ok: false, reason: "rate_limited" });
    }

    const bodyRead = await readBoundedBody(request, MAX_BODY_BYTES);
    if (bodyRead.tooLarge) {
      return jsonResponse(413, { ok: false, reason: "body_too_large" });
    }
    if (bodyRead.invalid) {
      return jsonResponse(400, { ok: false, reason: "invalid_body" });
    }

    let req;
    try {
      req = JSON.parse(bodyRead.text);
    } catch {
      return jsonResponse(400, { ok: false, reason: "invalid_json" });
    }
    if (!isPlainObject(req)) {
      return jsonResponse(400, { ok: false, reason: "invalid_json" });
    }

    if (typeof req.deviceToken !== "string" || !HEX_TOKEN_RE.test(req.deviceToken)) {
      return jsonResponse(400, { ok: false, reason: "invalid_device_token" });
    }
    const normalizedToken = req.deviceToken.toLowerCase();

    if (!tokenLimiter.allow(normalizedToken, nowMs)) {
      return jsonResponse(429, { ok: false, reason: "rate_limited" });
    }

    const allowSandbox = String(env.APNS_ALLOW_SANDBOX ?? "true").toLowerCase() !== "false";
    const prodBase =
      (typeof env.APNS_PRODUCTION_BASE_URL === "string" && env.APNS_PRODUCTION_BASE_URL.trim()) ||
      APNS_PRODUCTION_BASE_URL;
    const sandboxBase =
      (typeof env.APNS_SANDBOX_BASE_URL === "string" && env.APNS_SANDBOX_BASE_URL.trim()) ||
      APNS_SANDBOX_BASE_URL;

    let baseUrl;
    if (req.environment === "production") {
      baseUrl = prodBase.replace(/\/+$/, "");
    } else if (req.environment === "sandbox") {
      if (!allowSandbox) {
        return jsonResponse(403, { ok: false, reason: "sandbox_disabled" });
      }
      baseUrl = sandboxBase.replace(/\/+$/, "");
    } else {
      return jsonResponse(400, { ok: false, reason: "invalid_environment" });
    }

    const baseTopic =
      (typeof env.APNS_TOPIC === "string" && env.APNS_TOPIC.trim()) || DEFAULT_APNS_TOPIC;
    let topic;
    if (req.pushType === "alert") {
      topic = baseTopic;
    } else if (req.pushType === "liveactivity") {
      topic = `${baseTopic}.push-type.liveactivity`;
    } else {
      return jsonResponse(400, { ok: false, reason: "invalid_push_type" });
    }

    if (!isValidCollapseId(req.collapseId)) {
      return jsonResponse(400, { ok: false, reason: "invalid_collapse_id" });
    }
    const collapseId = typeof req.collapseId === "string" ? req.collapseId : "";

    let priority = 10;
    if (req.priority !== undefined && req.priority !== null) {
      if (req.priority !== 1 && req.priority !== 5 && req.priority !== 10) {
        return jsonResponse(400, { ok: false, reason: "invalid_priority" });
      }
      priority = req.priority;
    }

    const payloadCheck = validateAndCompactPayload(req.payload);
    if (payloadCheck.error) {
      return jsonResponse(400, { ok: false, reason: payloadCheck.error });
    }

    let jwt;
    try {
      jwt = await getBearerJwt(keyP8, keyId, teamId);
    } catch {
      return jsonResponse(502, { ok: false, reason: "jwt_sign_failed" });
    }

    const upstreamHeaders = new Headers({
      authorization: `bearer ${jwt}`,
      "apns-push-type": req.pushType,
      "apns-topic": topic,
      "apns-priority": String(priority),
      "content-type": "application/json",
    });
    if (collapseId) {
      upstreamHeaders.set("apns-collapse-id", collapseId);
    }

    let upstreamResp;
    try {
      upstreamResp = await fetchImpl(`${baseUrl}/3/device/${normalizedToken}`, {
        method: "POST",
        headers: upstreamHeaders,
        body: payloadCheck.compacted,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      return jsonResponse(502, { ok: false, reason: "upstream_error" });
    }

    if (upstreamResp.status === 200) {
      const apnsId = (upstreamResp.headers.get("apns-id") || "").trim();
      return jsonResponse(200, apnsId ? { ok: true, apnsId } : { ok: true });
    }

    let appleReason = "";
    try {
      const rawText = (await upstreamResp.text()).slice(0, MAX_RESPONSE_BYTES);
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed.reason === "string") {
        appleReason = parsed.reason.trim();
      }
    } catch {
      // Ignore non-JSON upstream error body.
    }

    if (upstreamResp.status === 410 || appleReason === "Unregistered") {
      return jsonResponse(410, {
        ok: false,
        gone: true,
        reason: appleReason || "Unregistered",
      });
    }

    return jsonResponse(502, {
      ok: false,
      reason: appleReason || `apns_status_${upstreamResp.status}`,
    });
  };
}

const defaultHandler = createApnsGatewayHandler();

export default {
  fetch: defaultHandler,
};
