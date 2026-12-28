const textDecoder = new TextDecoder("utf-8", { fatal: true });

const MAX_BUCKET_ENTRIES = 4096;
const BUCKET_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data: https://dl.chost.dev https://avatars.githubusercontent.com https://lh3.googleusercontent.com; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

export class KeyedRateLimiter {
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

export function jsonResponse(status, payload, extraHeaders = undefined) {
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

export function htmlResponse(status, html, extraHeaders = undefined) {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": PAGE_CSP,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(html, { status, headers });
}

export function redirectResponse(location, extraHeaders = undefined) {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
  });
  if (extraHeaders) {
    if (Array.isArray(extraHeaders)) {
      for (const [k, v] of extraHeaders) {
        headers.append(k, v);
      }
    } else {
      for (const [k, v] of Object.entries(extraHeaders)) {
        headers.set(k, v);
      }
    }
  }
  return new Response(null, { status: 302, headers });
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readBoundedBytes(request, maxBytes) {
  const declaredLen = request.headers.get("content-length");
  if (declaredLen !== null) {
    const parsed = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { tooLarge: true };
    }
  }
  if (!request.body) {
    return { bytes: new Uint8Array(0) };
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
  return { bytes: merged };
}

export async function readJsonBody(request, maxBytes = 16_384) {
  const read = await readBoundedBytes(request, maxBytes);
  if (read.tooLarge) return { errorStatus: 413, error: "body_too_large" };
  if (read.invalid) return { errorStatus: 400, error: "invalid_body" };
  let text;
  try {
    text = textDecoder.decode(read.bytes);
  } catch {
    return { errorStatus: 400, error: "invalid_utf8" };
  }
  if (!text.trim()) {
    return { data: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { errorStatus: 400, error: "invalid_json" };
  }
  if (!isPlainObject(parsed)) {
    return { errorStatus: 400, error: "invalid_json" };
  }
  return { data: parsed };
}

export async function readFormBody(request, maxBytes = 16_384) {
  const read = await readBoundedBytes(request, maxBytes);
  if (read.tooLarge) return { errorStatus: 413, error: "body_too_large" };
  if (read.invalid) return { errorStatus: 400, error: "invalid_body" };
  let text;
  try {
    text = textDecoder.decode(read.bytes);
  } catch {
    return { errorStatus: 400, error: "invalid_utf8" };
  }
  return { params: new URLSearchParams(text) };
}

export function parseCookies(request) {
  const header = request.headers.get("cookie") || "";
  const map = new Map();
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      map.set(name, decodeURIComponent(val));
    } catch {
      map.set(name, val);
    }
  }
  return map;
}

export function serializeCookie(
  name,
  value,
  { path = "/", maxAge, httpOnly = true, secure = false, sameSite = "Lax" } = {},
) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (typeof maxAge === "number") {
    parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  }
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function parseBearerToken(request) {
  const auth = request.headers.get("authorization");
  if (typeof auth !== "string" || auth.length <= 7) return null;
  if (auth.slice(0, 7).toLowerCase() !== "bearer ") return null;
  const token = auth.slice(7).trim();
  return token || null;
}

export function sanitizeNextPath(raw, fallback = "/account") {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return fallback;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return fallback;
  }
  try {
    const parsed = new URL(trimmed, "https://account.chost.dev");
    if (
      parsed.origin !== "https://account.chost.dev" ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//")
    ) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return fallback;
  }
}

export function resolveLang(request, url) {
  const q = url.searchParams.get("lang");
  if (q === "zh" || q === "en") return q;
  const accept = (request.headers.get("accept-language") || "").toLowerCase();
  if (accept.includes("zh")) return "zh";
  return "en";
}

export function getClientIp(request) {
  return (
    request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}
