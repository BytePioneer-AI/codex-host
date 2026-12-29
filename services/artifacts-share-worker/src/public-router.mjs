import {
  SHARE_COOKIE_TTL_SEC,
  getShareCookieConfig,
  parseCookieValues,
  serializeShareCookie,
  signShareCookie,
  verifyAccessCode,
  verifyShareCookie,
} from "./auth.mjs";
import { normalizeShareRelPath } from "./api-routes.mjs";

const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const CONTENT_CSP =
  "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; worker-src 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'none'";

export const PDF_CONTENT_CSP =
  "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; worker-src 'none'; frame-ancestors 'self'; form-action 'none'; connect-src 'none'";

export const SVG_CONTENT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox";

export const GATE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; worker-src 'none'; connect-src 'none'";

function normalizeMediaType(raw) {
  if (typeof raw !== "string") return "";
  const semi = raw.indexOf(";");
  return (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
}

export function resolveContentCsp(mediaType) {
  const normalized = normalizeMediaType(mediaType);
  if (normalized === "application/pdf") {
    return PDF_CONTENT_CSP;
  }
  if (normalized === "image/svg+xml") {
    return SVG_CONTENT_CSP;
  }
  return CONTENT_CSP;
}

const UNLOCK_PATH = "/__chost_unlock";
const MAX_FORM_BYTES = 4096;

export const UNLOCK_RATE_LIMIT_MAX_FAILURES = 10;
export const UNLOCK_RATE_LIMIT_WINDOW_MS = 5 * 60_000;
export const UNLOCK_RATE_LIMIT_MAX_ENTRIES = 4096;

/**
 * In-memory sliding-window failure limiter keyed by `clientIp:slug`.
 * Blocks further attempts once `maxFailures` failed unlocks occur within `windowMs`,
 * clears the bucket upon successful unlock, and bounds Map size to avoid memory growth.
 */
export function createUnlockFailureLimiter({
  maxFailures = UNLOCK_RATE_LIMIT_MAX_FAILURES,
  windowMs = UNLOCK_RATE_LIMIT_WINDOW_MS,
  maxEntries = UNLOCK_RATE_LIMIT_MAX_ENTRIES,
  now = () => Date.now(),
} = {}) {
  const entries = new Map();

  function pruneEntry(key, nowMs) {
    const timestamps = entries.get(key);
    if (!timestamps) return null;
    const cutoff = nowMs - windowMs;
    let firstValid = 0;
    while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) {
      firstValid += 1;
    }
    if (firstValid === timestamps.length) {
      entries.delete(key);
      return null;
    }
    if (firstValid > 0) {
      const trimmed = timestamps.slice(firstValid);
      entries.set(key, trimmed);
      return trimmed;
    }
    return timestamps;
  }

  function pruneAll(nowMs) {
    const cutoff = nowMs - windowMs;
    for (const [k, timestamps] of entries) {
      let firstValid = 0;
      while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) {
        firstValid += 1;
      }
      if (firstValid === timestamps.length) {
        entries.delete(k);
      } else if (firstValid > 0) {
        entries.set(k, timestamps.slice(firstValid));
      }
    }
    while (entries.size >= maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  }

  return {
    isBlocked(key, nowMs = now()) {
      const timestamps = pruneEntry(key, nowMs);
      if (!timestamps || timestamps.length < maxFailures) {
        return { blocked: false, retryAfterSec: 0 };
      }
      const oldest = timestamps[0];
      const remainingMs = Math.max(1000, oldest + windowMs - nowMs);
      return { blocked: true, retryAfterSec: Math.ceil(remainingMs / 1000) };
    },
    recordFailure(key, nowMs = now()) {
      let timestamps = pruneEntry(key, nowMs);
      if (!timestamps) {
        if (entries.size >= maxEntries) {
          pruneAll(nowMs);
        }
        timestamps = [];
      }
      timestamps.push(nowMs);
      entries.delete(key);
      entries.set(key, timestamps);
      return timestamps.length;
    },
    clear(key) {
      entries.delete(key);
    },
    size() {
      return entries.size;
    },
  };
}

const defaultUnlockLimiter = createUnlockFailureLimiter();

function baseSecurityHeaders(csp) {
  return new Headers({
    "cache-control": "no-store",
    "x-robots-tag": "noindex, nofollow, noarchive",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": csp,
  });
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeNextPath(raw, fallbackPath = "/") {
  if (typeof raw !== "string") return fallbackPath;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return fallbackPath;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return fallbackPath;
  }
  if (fallbackPath !== "/" && !trimmed.startsWith(fallbackPath)) {
    return fallbackPath;
  }
  return trimmed;
}

function renderStatusHtml({ title, heading, message }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #fafafa; color: #18181b; }
  main { max-width: 420px; width: 100%; background: #ffffff; border: 1px solid #e4e4e7;
    border-radius: 12px; padding: 28px; box-sizing: border-box; }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0; color: #52525b; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f0f12; color: #f4f4f5; }
    main { background: #18181b; border-color: #27272a; }
    p { color: #a1a1aa; }
  }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(heading)}</h1>
  <p>${escapeHtml(message)}</p>
</main>
</body>
</html>`;
}

function renderUnlockHtml({
  title,
  nextPath,
  unlockPath = UNLOCK_PATH,
  defaultNextPath = "/",
  errorMessage = null,
}) {
  const safeTitle = escapeHtml(title || "Protected Artifact");
  const safeNext = escapeHtml(sanitizeNextPath(nextPath, defaultNextPath));
  const safeUnlockAction = escapeHtml(unlockPath);
  const errorBlock = errorMessage
    ? `<p class="err" role="alert">${escapeHtml(errorMessage)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<title>Access Code Required - ${safeTitle}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #fafafa; color: #18181b; }
  main { max-width: 400px; width: 100%; background: #ffffff; border: 1px solid #e4e4e7;
    border-radius: 12px; padding: 28px; box-sizing: border-box; }
  h1 { margin: 0 0 6px; font-size: 18px; }
  .sub { margin: 0 0 20px; color: #52525b; font-size: 14px; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input[name="code"] { width: 100%; box-sizing: border-box; padding: 10px 12px; font-size: 15px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    border: 1px solid #d4d4d8; border-radius: 8px; background: inherit; color: inherit;
    letter-spacing: 0.08em; }
  button { margin-top: 14px; width: 100%; padding: 10px 14px; border: 0; border-radius: 8px;
    background: #18181b; color: #ffffff; font-size: 14px; font-weight: 600; cursor: pointer; }
  .err { margin: 12px 0 0; color: #dc2626; font-size: 13px; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f0f12; color: #f4f4f5; }
    main { background: #18181b; border-color: #27272a; }
    .sub { color: #a1a1aa; }
    input[name="code"] { border-color: #3f3f46; }
    button { background: #f4f4f5; color: #18181b; }
    .err { color: #f87171; }
  }
</style>
</head>
<body>
<main>
  <h1>${safeTitle}</h1>
  <p class="sub">Enter the access code (4–16 letters or digits, case-insensitive) to view this shared artifact.</p>
  <form method="POST" action="${safeUnlockAction}">
    <input type="hidden" name="next" value="${safeNext}">
    <label for="code">Access code</label>
    <input id="code" name="code" type="text" inputmode="text" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="e.g. k6sh" maxlength="32" required autofocus>
    ${errorBlock}
    <button type="submit">Continue</button>
  </form>
</main>
</body>
</html>`;
}

function gateHtmlResponse(status, html, extraHeaders = undefined) {
  const headers = baseSecurityHeaders(GATE_CSP);
  headers.set("content-type", "text/html; charset=utf-8");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(html, { status, headers });
}

async function readFormParams(request) {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsed = Number.parseInt(declared, 10);
    if (Number.isFinite(parsed) && parsed > MAX_FORM_BYTES) return null;
  }
  if (!request.body) return new URLSearchParams();
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FORM_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new URLSearchParams(textDecoder.decode(merged));
  } catch {
    return null;
  }
}

function resolveCandidateRelPaths(rawPathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return [];
  }
  if (decoded === "/" || decoded === "") {
    return ["index.html"];
  }
  if (decoded.endsWith("/")) {
    const candidate = normalizeShareRelPath(`${decoded.slice(1)}index.html`);
    return candidate ? [candidate] : [];
  }
  const stripped = decoded.slice(1);
  const exact = normalizeShareRelPath(stripped);
  if (!exact) return [];
  const lastSegment = exact.slice(exact.lastIndexOf("/") + 1);
  if (!lastSegment.includes(".")) {
    const withIndex = normalizeShareRelPath(`${exact}/index.html`);
    return withIndex ? [exact, withIndex] : [exact];
  }
  return [exact];
}

export function extractPublicHostLabel(hostname, env) {
  const baseDomain = (
    (typeof env?.SHARE_BASE_DOMAIN === "string" && env.SHARE_BASE_DOMAIN.trim().toLowerCase()) ||
    "chost.page"
  ).replace(/^\.+|\.+$/g, "");
  const host = String(hostname || "").toLowerCase();
  const suffix = `.${baseDomain}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(label)) return null;
  return label;
}

export const extractPublicSlug = extractPublicHostLabel;

function matchCustomSubdomainRow(rows, pathname) {
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const activeRows = [];
  const revokedRows = [];
  for (const row of rows) {
    if (row.revoked_at === null || row.revoked_at === undefined) {
      activeRows.push(row);
    } else {
      revokedRows.push(row);
    }
  }

  const findMatch = (candidates) => {
    let rootFallback = null;
    for (const row of candidates) {
      const customPath = typeof row.custom_path === "string" ? row.custom_path : "";
      if (!customPath) {
        if (!rootFallback) rootFallback = row;
        continue;
      }
      const prefix = `/${customPath}`;
      if (pathname === prefix) {
        return {
          row,
          customPath,
          needsTrailingSlashRedirect: true,
          strippedPathname: "/",
        };
      }
      if (pathname.startsWith(`${prefix}/`)) {
        return {
          row,
          customPath,
          needsTrailingSlashRedirect: false,
          strippedPathname: pathname.slice(prefix.length),
        };
      }
    }
    if (rootFallback) {
      return {
        row: rootFallback,
        customPath: "",
        needsTrailingSlashRedirect: false,
        strippedPathname: pathname,
      };
    }
    return null;
  };

  return findMatch(activeRows) ?? findMatch(revokedRows);
}

export async function handlePublicRequest({
  request,
  url,
  hostLabel,
  slug,
  env,
  db,
  bucket,
  unlockLimiter = defaultUnlockLimiter,
  now,
  nowMs,
}) {
  const effectiveNowMs =
    typeof nowMs === "number" ? nowMs : typeof now === "function" ? now() : Date.now();
  const label = hostLabel ?? slug;

  // 1. Direct random slug lookup (only shares without a custom subdomain)
  let row = await db
    .prepare(
      `SELECT slug, title, current_rev, access_mode, code_salt, code_hash,
              auth_epoch, expires_at, revoked_at, custom_subdomain, custom_path
       FROM published_shares
       WHERE slug = ? AND custom_subdomain IS NULL`,
    )
    .bind(label)
    .first();

  let customPath = "";
  let needsTrailingSlashRedirect = false;
  let strippedPathname = url.pathname;

  // 2. Fallback to custom subdomain routing with longest-path prefix match
  if (!row) {
    const customRes = await db
      .prepare(
        `SELECT slug, title, current_rev, access_mode, code_salt, code_hash,
                auth_epoch, expires_at, revoked_at, custom_subdomain, custom_path
         FROM published_shares
         WHERE custom_subdomain = ?
         ORDER BY length(COALESCE(custom_path, '')) DESC,
                  CASE WHEN revoked_at IS NULL THEN 0 ELSE 1 END ASC,
                  updated_at DESC`,
      )
      .bind(label)
      .all();

    const matched = matchCustomSubdomainRow(customRes.results || [], url.pathname);
    if (matched) {
      row = matched.row;
      customPath = matched.customPath;
      needsTrailingSlashRedirect = matched.needsTrailingSlashRedirect;
      strippedPathname = matched.strippedPathname;
    }
  }

  if (!row) {
    return gateHtmlResponse(
      404,
      renderStatusHtml({
        title: "Not Found",
        heading: "Share not found",
        message: "This shared link does not exist.",
      }),
    );
  }

  const isRevoked = row.revoked_at !== null && row.revoked_at !== undefined;
  const isExpired =
    row.expires_at !== null &&
    row.expires_at !== undefined &&
    effectiveNowMs >= Number(row.expires_at);
  if (isRevoked || isExpired) {
    return gateHtmlResponse(
      410,
      renderStatusHtml({
        title: "Unavailable",
        heading: isRevoked ? "Share revoked" : "Share expired",
        message: isRevoked
          ? "The owner has revoked access to this shared artifact."
          : "This shared link has expired.",
      }),
    );
  }

  if (needsTrailingSlashRedirect) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      const headers = baseSecurityHeaders(GATE_CSP);
      headers.set("allow", "GET, HEAD");
      return new Response(null, { status: 405, headers });
    }
    const headers = baseSecurityHeaders(GATE_CSP);
    headers.set("location", `/${customPath}/${url.search}`);
    return new Response(null, { status: 301, headers });
  }

  const cookieSecret = typeof env?.SHARE_COOKIE_SECRET === "string" ? env.SHARE_COOKIE_SECRET : "";
  const mountPrefix = customPath ? `/${customPath}` : "";
  const unlockPath = `${mountPrefix}${UNLOCK_PATH}`;
  const defaultNextPath = customPath ? `/${customPath}/` : "/";
  const cookieConfig = getShareCookieConfig(customPath);

  if (row.access_mode === "code") {
    if (url.pathname === unlockPath) {
      if (request.method !== "POST") {
        return gateHtmlResponse(
          405,
          renderStatusHtml({
            title: "Method Not Allowed",
            heading: "Method not allowed",
            message: "Submit the access code form to continue.",
          }),
          { allow: "POST" },
        );
      }
      const clientIp =
        request.headers.get("cf-connecting-ip") ||
        request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        "unknown";
      const rateKey = `${clientIp}:${row.slug}`;
      if (unlockLimiter) {
        if (typeof unlockLimiter.isBlocked === "function") {
          const check = unlockLimiter.isBlocked(rateKey, effectiveNowMs);
          if (check.blocked) {
            return gateHtmlResponse(
              429,
              renderUnlockHtml({
                title: row.title,
                nextPath: defaultNextPath,
                unlockPath,
                defaultNextPath,
                errorMessage: "Too many failed attempts. Please wait 5 minutes and try again.",
              }),
              check.retryAfterSec > 0 ? { "retry-after": String(check.retryAfterSec) } : undefined,
            );
          }
        } else if (
          typeof unlockLimiter.allow === "function" &&
          !unlockLimiter.allow(rateKey, effectiveNowMs)
        ) {
          return gateHtmlResponse(
            429,
            renderUnlockHtml({
              title: row.title,
              nextPath: defaultNextPath,
              unlockPath,
              defaultNextPath,
              errorMessage: "Too many failed attempts. Please wait 5 minutes and try again.",
            }),
          );
        }
      }

      const form = await readFormParams(request);
      if (!form) {
        return gateHtmlResponse(
          400,
          renderUnlockHtml({
            title: row.title,
            nextPath: defaultNextPath,
            unlockPath,
            defaultNextPath,
            errorMessage: "Invalid request.",
          }),
        );
      }
      const code = form.get("code") || "";
      const nextPath = sanitizeNextPath(form.get("next") || defaultNextPath, defaultNextPath);
      const valid = await verifyAccessCode(code, row.code_salt, row.code_hash);
      if (!valid) {
        if (unlockLimiter && typeof unlockLimiter.recordFailure === "function") {
          unlockLimiter.recordFailure(rateKey, effectiveNowMs);
        }
        return gateHtmlResponse(
          403,
          renderUnlockHtml({
            title: row.title,
            nextPath,
            unlockPath,
            defaultNextPath,
            errorMessage: "Incorrect access code. Please try again.",
          }),
        );
      }

      if (unlockLimiter && typeof unlockLimiter.clear === "function") {
        unlockLimiter.clear(rateKey);
      }

      const nowSec = Math.floor(effectiveNowMs / 1000);
      let expSec = nowSec + SHARE_COOKIE_TTL_SEC;
      if (row.expires_at !== null && row.expires_at !== undefined) {
        expSec = Math.min(expSec, Math.floor(Number(row.expires_at) / 1000));
      }
      const maxAgeSec = Math.max(1, expSec - nowSec);
      const token = await signShareCookie({
        slug: row.slug,
        authEpoch: Number(row.auth_epoch),
        expSec,
        secret: cookieSecret,
      });

      const headers = baseSecurityHeaders(GATE_CSP);
      headers.set("location", nextPath);
      headers.set("set-cookie", serializeShareCookie(token, maxAgeSec, cookieConfig));
      return new Response(null, { status: 303, headers });
    }

    const candidateCookieValues = parseCookieValues(request, cookieConfig.name);
    let unlocked = false;
    for (const cookieVal of candidateCookieValues) {
      if (
        await verifyShareCookie(cookieVal, {
          slug: row.slug,
          authEpoch: Number(row.auth_epoch),
          secret: cookieSecret,
          nowMs: effectiveNowMs,
        })
      ) {
        unlocked = true;
        break;
      }
    }
    if (!unlocked) {
      if (request.method === "HEAD") {
        const headers = baseSecurityHeaders(GATE_CSP);
        headers.set("content-type", "text/html; charset=utf-8");
        return new Response(null, { status: 401, headers });
      }
      return gateHtmlResponse(
        401,
        renderUnlockHtml({
          title: row.title,
          nextPath: `${url.pathname}${url.search}`,
          unlockPath,
          defaultNextPath,
        }),
      );
    }
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    const headers = baseSecurityHeaders(CONTENT_CSP);
    headers.set("allow", "GET, HEAD");
    return new Response(null, { status: 405, headers });
  }

  const candidates = resolveCandidateRelPaths(strippedPathname);
  let fileRow = null;
  for (const relPath of candidates) {
    const found = await db
      .prepare(
        `SELECT rel_path, r2_key, media_type, byte_length
         FROM share_files
         WHERE slug = ? AND rev = ? AND rel_path = ?`,
      )
      .bind(row.slug, Number(row.current_rev), relPath)
      .first();
    if (found) {
      fileRow = found;
      break;
    }
  }

  if (!fileRow) {
    return gateHtmlResponse(
      404,
      renderStatusHtml({
        title: "Not Found",
        heading: "File not found",
        message: "The requested asset does not exist in this shared artifact.",
      }),
    );
  }

  const r2Obj = await bucket.get(fileRow.r2_key);
  if (!r2Obj) {
    return gateHtmlResponse(
      404,
      renderStatusHtml({
        title: "Not Found",
        heading: "File not found",
        message: "The requested asset is unavailable.",
      }),
    );
  }

  const headers = baseSecurityHeaders(resolveContentCsp(fileRow.media_type));
  headers.set("content-type", fileRow.media_type || "application/octet-stream");
  if (typeof fileRow.byte_length === "number" || typeof r2Obj.size === "number") {
    headers.set("content-length", String(r2Obj.size ?? fileRow.byte_length));
  }

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const body = r2Obj.body ?? (await r2Obj.arrayBuffer());
  return new Response(body, { status: 200, headers });
}
