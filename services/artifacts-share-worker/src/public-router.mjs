import {
  SHARE_COOKIE_NAME,
  SHARE_COOKIE_TTL_SEC,
  parseCookies,
  serializeShareCookie,
  signShareCookie,
  verifyAccessCode,
  verifyShareCookie,
} from "./auth.mjs";
import { normalizeShareRelPath } from "./api-routes.mjs";

const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const CONTENT_CSP =
  "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; object-src 'none'; base-uri 'none'; worker-src 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'none'";

export const GATE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; worker-src 'none'; connect-src 'none'";

const UNLOCK_PATH = "/__chost_unlock";
const MAX_FORM_BYTES = 4096;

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

function sanitizeNextPath(raw) {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return "/";
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "/";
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

function renderUnlockHtml({ title, nextPath, errorMessage = null }) {
  const safeTitle = escapeHtml(title || "Protected Artifact");
  const safeNext = escapeHtml(sanitizeNextPath(nextPath));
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
  input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; font-size: 15px;
    border: 1px solid #d4d4d8; border-radius: 8px; background: inherit; color: inherit;
    letter-spacing: 0.08em; }
  button { margin-top: 14px; width: 100%; padding: 10px 14px; border: 0; border-radius: 8px;
    background: #18181b; color: #ffffff; font-size: 14px; font-weight: 600; cursor: pointer; }
  .err { margin: 12px 0 0; color: #dc2626; font-size: 13px; }
  @media (prefers-color-scheme: dark) {
    body { background: #0f0f12; color: #f4f4f5; }
    main { background: #18181b; border-color: #27272a; }
    .sub { color: #a1a1aa; }
    input[type="password"] { border-color: #3f3f46; }
    button { background: #f4f4f5; color: #18181b; }
    .err { color: #f87171; }
  }
</style>
</head>
<body>
<main>
  <h1>${safeTitle}</h1>
  <p class="sub">Enter the access code to view this shared artifact.</p>
  <form method="POST" action="${UNLOCK_PATH}">
    <input type="hidden" name="next" value="${safeNext}">
    <label for="code">Access code</label>
    <input id="code" name="code" type="password" autocomplete="one-time-code" required autofocus>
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

export function extractPublicSlug(hostname, env) {
  const baseDomain = (
    (typeof env?.SHARE_BASE_DOMAIN === "string" && env.SHARE_BASE_DOMAIN.trim().toLowerCase()) ||
    "chost.page"
  ).replace(/^\.+|\.+$/g, "");
  const host = String(hostname || "").toLowerCase();
  const suffix = `.${baseDomain}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (!/^[a-z0-9]{6,32}$/.test(label)) return null;
  return label;
}

export async function handlePublicRequest({
  request,
  url,
  slug,
  env,
  db,
  bucket,
  unlockLimiter,
  nowMs,
}) {
  const row = await db
    .prepare(
      `SELECT slug, title, current_rev, access_mode, code_salt, code_hash,
              auth_epoch, expires_at, revoked_at
       FROM published_shares
       WHERE slug = ?`,
    )
    .bind(slug)
    .first();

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
    row.expires_at !== null && row.expires_at !== undefined && nowMs >= Number(row.expires_at);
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

  const cookieSecret = typeof env?.SHARE_COOKIE_SECRET === "string" ? env.SHARE_COOKIE_SECRET : "";

  if (row.access_mode === "code") {
    if (url.pathname === UNLOCK_PATH) {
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
      if (unlockLimiter && !unlockLimiter.allow(`${slug}:${clientIp}`, nowMs)) {
        return gateHtmlResponse(
          429,
          renderUnlockHtml({
            title: row.title,
            nextPath: "/",
            errorMessage: "Too many attempts. Please wait a moment and try again.",
          }),
        );
      }

      const form = await readFormParams(request);
      if (!form) {
        return gateHtmlResponse(
          400,
          renderUnlockHtml({
            title: row.title,
            nextPath: "/",
            errorMessage: "Invalid request.",
          }),
        );
      }
      const code = form.get("code") || "";
      const nextPath = sanitizeNextPath(form.get("next") || "/");
      const valid = await verifyAccessCode(code, row.code_salt, row.code_hash);
      if (!valid) {
        return gateHtmlResponse(
          403,
          renderUnlockHtml({
            title: row.title,
            nextPath,
            errorMessage: "Incorrect access code. Please try again.",
          }),
        );
      }

      const nowSec = Math.floor(nowMs / 1000);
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
      headers.set("set-cookie", serializeShareCookie(token, maxAgeSec));
      return new Response(null, { status: 303, headers });
    }

    const cookies = parseCookies(request);
    const cookieVal = cookies.get(SHARE_COOKIE_NAME);
    const unlocked = await verifyShareCookie(cookieVal, {
      slug: row.slug,
      authEpoch: Number(row.auth_epoch),
      secret: cookieSecret,
      nowMs,
    });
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
        }),
      );
    }
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    const headers = baseSecurityHeaders(CONTENT_CSP);
    headers.set("allow", "GET, HEAD");
    return new Response(null, { status: 405, headers });
  }

  const candidates = resolveCandidateRelPaths(url.pathname);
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

  const headers = baseSecurityHeaders(CONTENT_CSP);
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
