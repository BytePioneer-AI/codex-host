export const SIGNAL_PROTOCOL_VERSION = 1;
export const SIGNAL_WS_SUBPROTOCOL = "codexhost-signal-v1";
export const SIGNAL_WS_TOKEN_SUBPROTOCOL_PREFIX = "codexhost-sig.";

export const DEFAULT_SIGNAL_AUDIENCE = "codexhost-signal";
export const SIGNAL_TOKEN_SCOPE = "signal";
export const DEFAULT_SIGNAL_TOKEN_TTL_SEC = 3600;
export const MIN_SIGNAL_TOKEN_TTL_SEC = 60;
export const MAX_SIGNAL_TOKEN_TTL_SEC = 12 * 3600;

export const SIGNAL_KEEPALIVE_INTERVAL_MS = 60_000;
export const SIGNAL_ONLINE_TIMEOUT_MS = 150_000;
export const SIGNAL_DIRECTORY_RENEW_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const SIGNAL_DIRECTORY_STALE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const SIGNAL_PAIR_REQUEST_TTL_MS = 60_000;
// Strictly greater than MAX_SIGNAL_TOKEN_TTL_SEC (12h) so a revoked signalToken can never
// outlive its local DO revocation tombstone even when configured to the 12h ceiling.
export const SIGNAL_REVOCATION_RETENTION_MS = 13 * 60 * 60 * 1000;
export const SIGNAL_AUTH_RECHECK_INTERVAL_MS = 5 * 60 * 1000;
export const SIGNAL_DISABLED_RETRY_AFTER_SEC = 900;

export const SIGNAL_MAX_MESSAGE_BYTES = 32 * 1024;
export const SIGNAL_MAX_CIPHERTEXT_BYTES = 16 * 1024;
export const SIGNAL_MAX_DEVICES_PER_USER = 64;
export const SIGNAL_MAX_PENDING_PAIRS = 32;

export const WS_CLOSE_SESSION_REVOKED = 4401;
export const WS_CLOSE_ACCOUNT_DISABLED = 4403;
export const WS_CLOSE_KEEPALIVE_TIMEOUT = 4408;
export const WS_CLOSE_REPLACED_BY_NEWER = 4409;
export const WS_CLOSE_SIGNAL_DISABLED = 4410;
export const WS_CLOSE_POLICY_VIOLATION = 4400;

export const VALID_SIGNAL_REACHABILITY = new Set(["global", "tailscale", "lan", "none"]);
export const VALID_SIGNAL_TRANSPORT_KINDS = new Set([
  "official_relay",
  "self_hosted_relay",
  "tailscale",
  "lan",
  "direct",
]);
export const VALID_CLIENT_ROLES = new Set(["host", "client"]);

const BASE64URL_PUBKEY_RE = /^[A-Za-z0-9_-]{40,256}$/;
const SHARE_FINGERPRINT_RE = /^[A-Za-z0-9_-]{8,64}$/;
const RELAY_HOST_ID_RE = /^[a-z2-7]{26}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

const textEncoder = new TextEncoder();

export function getSignalAudience(env) {
  return (
    (typeof env?.SIGNAL_AUDIENCE === "string" && env.SIGNAL_AUDIENCE.trim()) ||
    DEFAULT_SIGNAL_AUDIENCE
  );
}

export function getSignalTokenTtlSec(env) {
  const raw = Number.parseInt(String(env?.SIGNAL_TOKEN_TTL_SEC ?? ""), 10);
  if (!Number.isFinite(raw)) return DEFAULT_SIGNAL_TOKEN_TTL_SEC;
  return Math.max(MIN_SIGNAL_TOKEN_TTL_SEC, Math.min(MAX_SIGNAL_TOKEN_TTL_SEC, raw));
}

export function getSignalRevocationRetentionMs(env) {
  return Math.max(SIGNAL_REVOCATION_RETENTION_MS, (getSignalTokenTtlSec(env) + 3600) * 1000);
}

/**
 * Pure server-side grayscale & instant kill-switch evaluation.
 * - `SIGNAL_ENABLED=false|0|off` disables signaling globally (instant rollback).
 * - `SIGNAL_ALLOWLIST_USER_IDS=u1,u2` restricts signaling to allowlisted accounts for staged rollout.
 */
export function isSignalEnabledForUser(env, userId) {
  const enabledRaw =
    typeof env?.SIGNAL_ENABLED === "string" ? env.SIGNAL_ENABLED.trim().toLowerCase() : "";
  if (enabledRaw === "false" || enabledRaw === "0" || enabledRaw === "off") {
    return false;
  }
  const allowRaw =
    typeof env?.SIGNAL_ALLOWLIST_USER_IDS === "string" ? env.SIGNAL_ALLOWLIST_USER_IDS.trim() : "";
  if (allowRaw.length > 0) {
    const allowed = new Set(
      allowRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    return Boolean(userId && allowed.has(String(userId)));
  }
  return true;
}

export function getSignalPublicWsUrl(url, env) {
  const configured =
    typeof env?.SIGNAL_PUBLIC_URL === "string"
      ? env.SIGNAL_PUBLIC_URL.trim().replace(/\/+$/, "")
      : "";
  const base = configured || url.origin;
  const wsBase = base.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  return `${wsBase}/v1/signal/ws`;
}

export function readTrimmedString(value, maxLen, { required = true } = {}) {
  if (value === undefined || value === null) {
    return required ? { ok: false } : { ok: true, value: null };
  }
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return required ? { ok: false } : { ok: true, value: null };
  if (trimmed.length > maxLen) return { ok: false };
  return { ok: true, value: trimmed };
}

export function isValidPublicKey(value) {
  return typeof value === "string" && BASE64URL_PUBKEY_RE.test(value);
}

export function isValidRequestId(value) {
  return typeof value === "string" && REQUEST_ID_RE.test(value);
}

export function validateCiphertext(value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, code: "invalid_ciphertext" };
  }
  if (textEncoder.encode(value).byteLength > SIGNAL_MAX_CIPHERTEXT_BYTES) {
    return { ok: false, code: "ciphertext_too_large" };
  }
  return { ok: true, value };
}

export function normalizeDeviceProfile(raw, fallback = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_profile" };
  }
  const name = readTrimmedString(raw.name ?? fallback.name, 120);
  const platform = readTrimmedString(raw.platform ?? fallback.platform, 64);
  const appVersion = readTrimmedString(raw.appVersion ?? fallback.appVersion, 64, {
    required: false,
  });
  if (!name.ok || !platform.ok || !appVersion.ok) {
    return { ok: false, error: "invalid_profile_identity" };
  }

  const clientRoleRaw = raw.clientRole ?? fallback.clientRole ?? "host";
  if (typeof clientRoleRaw !== "string" || !VALID_CLIENT_ROLES.has(clientRoleRaw)) {
    return { ok: false, error: "invalid_client_role" };
  }

  const remoteAccessRaw =
    raw.remoteAccessEnabled !== undefined
      ? raw.remoteAccessEnabled
      : fallback.remoteAccessEnabled !== undefined
        ? fallback.remoteAccessEnabled
        : clientRoleRaw === "host";
  if (typeof remoteAccessRaw !== "boolean") {
    return { ok: false, error: "invalid_remote_access_flag" };
  }

  const reachabilityRaw =
    raw.reachability !== undefined
      ? raw.reachability
      : fallback.reachability !== undefined
        ? fallback.reachability
        : remoteAccessRaw
          ? "none"
          : "none";
  if (typeof reachabilityRaw !== "string" || !VALID_SIGNAL_REACHABILITY.has(reachabilityRaw)) {
    return { ok: false, error: "invalid_reachability" };
  }

  let transportKinds = [];
  if (raw.transportKinds !== undefined) {
    if (!Array.isArray(raw.transportKinds) || raw.transportKinds.length > 8) {
      return { ok: false, error: "invalid_transport_kinds" };
    }
    const seen = new Set();
    for (const kind of raw.transportKinds) {
      if (typeof kind !== "string" || !VALID_SIGNAL_TRANSPORT_KINDS.has(kind)) {
        return { ok: false, error: "invalid_transport_kinds" };
      }
      if (!seen.has(kind)) {
        seen.add(kind);
        transportKinds.push(kind);
      }
    }
  } else if (Array.isArray(fallback.transportKinds)) {
    transportKinds = [...fallback.transportKinds];
  }

  let relayHostId = null;
  const rawRelayHostId =
    raw.relayHostId !== undefined ? raw.relayHostId : (fallback.relayHostId ?? null);
  if (rawRelayHostId !== null && rawRelayHostId !== undefined && rawRelayHostId !== "") {
    if (typeof rawRelayHostId !== "string" || !RELAY_HOST_ID_RE.test(rawRelayHostId.trim())) {
      return { ok: false, error: "invalid_relay_host_id" };
    }
    relayHostId = rawRelayHostId.trim();
  }

  let shareFingerprint = null;
  const rawFp =
    raw.shareFingerprint !== undefined ? raw.shareFingerprint : (fallback.shareFingerprint ?? null);
  if (rawFp !== null && rawFp !== undefined && rawFp !== "") {
    if (typeof rawFp !== "string" || !SHARE_FINGERPRINT_RE.test(rawFp.trim())) {
      return { ok: false, error: "invalid_share_fingerprint" };
    }
    shareFingerprint = rawFp.trim();
  }

  const supportsSignalPairRaw =
    raw.supportsSignalPair !== undefined
      ? raw.supportsSignalPair
      : fallback.supportsSignalPair !== undefined
        ? fallback.supportsSignalPair
        : clientRoleRaw === "host";
  if (typeof supportsSignalPairRaw !== "boolean") {
    return { ok: false, error: "invalid_supports_signal_pair" };
  }

  return {
    ok: true,
    profile: {
      name: name.value,
      platform: platform.value,
      appVersion: appVersion.value,
      clientRole: clientRoleRaw,
      remoteAccessEnabled: remoteAccessRaw,
      reachability: remoteAccessRaw ? reachabilityRaw : "none",
      transportKinds: remoteAccessRaw ? transportKinds : [],
      relayHostId: remoteAccessRaw ? relayHostId : null,
      shareFingerprint: remoteAccessRaw ? shareFingerprint : null,
      supportsSignalPair: supportsSignalPairRaw,
    },
  };
}
