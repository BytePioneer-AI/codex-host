import { handleAdminApiRequest } from "./admin-routes.mjs";
import { handleApiRequest, jsonResponse } from "./api-routes.mjs";
import { createShareJwtVerifier, SHARE_ADMIN_TOKEN_AUDIENCE } from "./auth.mjs";
import { runCleanupCron } from "./cleanup-cron.mjs";
import { extractPublicHostLabel, handlePublicRequest } from "./public-router.mjs";

const SERVICE_NAME = "codexhost-artifacts-share";
const SERVICE_VERSION = "0.1.0";

const MAX_RATE_BUCKETS = 4096;
const BUCKET_IDLE_MS = 10 * 60_000;

class KeyedRateLimiter {
  constructor(burst, ratePerSec) {
    this.burst = burst;
    this.ratePerSec = ratePerSec;
    this.entries = new Map();
    this.lastCleanup = 0;
  }

  allow(key, nowMs) {
    if (
      this.entries.size >= MAX_RATE_BUCKETS ||
      (this.lastCleanup > 0 && nowMs - this.lastCleanup >= BUCKET_IDLE_MS)
    ) {
      for (const [k, entry] of this.entries) {
        if (nowMs - entry.lastTick >= BUCKET_IDLE_MS) this.entries.delete(k);
      }
      if (this.entries.size >= MAX_RATE_BUCKETS) this.entries.clear();
      this.lastCleanup = nowMs;
    }
    if (this.lastCleanup === 0) this.lastCleanup = nowMs;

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
    if (entry.tokens < 1) return false;
    entry.tokens -= 1;
    return true;
  }
}

export function createArtifactsShareWorkerHandler(options = {}) {
  const now = options.now ?? (() => Date.now());
  const baseJwtVerifier = createShareJwtVerifier({ fetchImpl: options.fetchImpl });
  const verifyShareJwt = options.verifyShareJwt ?? baseJwtVerifier;
  const verifyAdminJwt =
    options.verifyAdminJwt ??
    ((token, ctx) =>
      baseJwtVerifier(token, {
        ...ctx,
        audience: SHARE_ADMIN_TOKEN_AUDIENCE,
        requireAdminRole: true,
      }));
  const unlockLimiter = new KeyedRateLimiter(10, 0.2);

  async function fetch(request, env = {}) {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const nowMs = now();

    const db = env.SHARE_DB;
    const bucket = env.SHARE_BUCKET;

    // Public visitor domain (*.chost.page) — strictly isolated from management API
    const publicHostLabel = extractPublicHostLabel(url.hostname, env);
    if (publicHostLabel) {
      if (!db || !bucket) {
        return jsonResponse(503, { ok: false, error: "storage_not_configured" });
      }
      return handlePublicRequest({
        request,
        url,
        hostLabel: publicHostLabel,
        slug: publicHostLabel,
        env,
        db,
        bucket,
        unlockLimiter,
        nowMs,
      });
    }

    if (pathname === "/health") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse(
          405,
          { ok: false, error: "method_not_allowed" },
          { allow: "GET, HEAD" },
        );
      }
      return jsonResponse(200, { ok: true, service: SERVICE_NAME, version: SERVICE_VERSION });
    }

    const isManagementApiPath =
      pathname === "/v1/profile" ||
      pathname === "/v1/subdomains" ||
      pathname.startsWith("/v1/subdomains/") ||
      pathname === "/v1/shares" ||
      pathname.startsWith("/v1/shares/");

    const isAdminApiPath = pathname === "/v1/admin" || pathname.startsWith("/v1/admin/");

    if (isManagementApiPath || isAdminApiPath) {
      const configuredApiHost =
        typeof env?.SHARE_API_HOST === "string" ? env.SHARE_API_HOST.trim().toLowerCase() : "";
      const requestHost = url.hostname.toLowerCase();
      if (
        configuredApiHost &&
        requestHost !== configuredApiHost &&
        requestHost !== "localhost" &&
        requestHost !== "127.0.0.1" &&
        !(isAdminApiPath && requestHost === "artifacts-share.internal")
      ) {
        return jsonResponse(404, { ok: false, error: "not_found" });
      }
      if (!db || !bucket) {
        return jsonResponse(503, { ok: false, error: "storage_not_configured" });
      }
      if (isAdminApiPath) {
        return handleAdminApiRequest({
          request,
          url,
          pathname,
          env,
          db,
          verifyAdminJwt,
          nowMs,
        });
      }
      return handleApiRequest({
        request,
        pathname,
        env,
        db,
        bucket,
        verifyShareJwt,
        nowMs,
      });
    }

    return jsonResponse(404, { ok: false, error: "not_found" });
  }

  async function scheduled(_event, env = {}) {
    if (!env.SHARE_DB || !env.SHARE_BUCKET) return;
    await runCleanupCron({
      db: env.SHARE_DB,
      bucket: env.SHARE_BUCKET,
      nowMs: now(),
    });
  }

  return { fetch, scheduled };
}

const defaultWorker = createArtifactsShareWorkerHandler();

export default defaultWorker;
