// SPDX-License-Identifier: LGPL-3.0-only

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { SanitizedAuthError } from "@codexhost/harness-adapter";

import { GROK_API_BASE } from "./checksum.js";

export const SAND_CLIENT_ID = "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB";
export const GROK_LOGIN_BASE = "https://cursor.com";
export const REFRESH_MARGIN_MS = 5 * 60_000;

export interface GrokSandTokens {
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly authId?: string | undefined;
  readonly selectedTeamId?: string | undefined;
  readonly xaiIssuer?: string | undefined;
  readonly xaiClientId?: string | undefined;
  readonly expiresAtMs?: number | undefined;
  readonly authKind?: "cursor" | "xai" | "web" | undefined;
}

export interface GrokPkceChallenge {
  readonly verifier: string;
  readonly challenge: string;
  readonly uuid: string;
}

export interface GrokRefreshResult {
  readonly tokens?: GrokSandTokens | undefined;
  readonly shouldLogout: boolean;
}

export function createGrokPkce(): GrokPkceChallenge {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, uuid: randomUUID() };
}

export function buildGrokLoginUrl(
  challenge: string,
  uuid: string,
  loginBaseUrl: string = GROK_LOGIN_BASE,
): string {
  const base = loginBaseUrl.replace(/\/+$/u, "");
  const query = new URLSearchParams({
    challenge,
    uuid,
    mode: "login",
    redirectTarget: "sand",
    supportsSelectedTeamLogin: "true",
  });
  return `${base}/loginDeepControl?${query.toString()}`;
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const segment = token.split(".")[1];
    if (!segment) return null;
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function tokenExpiresAtMs(accessToken: string, fallbackExpiresAtMs?: number): number | null {
  const payload = decodeJwtPayload(accessToken);
  if (payload && typeof payload["exp"] === "number" && Number.isFinite(payload["exp"])) {
    return payload["exp"] * 1000;
  }
  if (
    typeof fallbackExpiresAtMs === "number" &&
    Number.isFinite(fallbackExpiresAtMs) &&
    fallbackExpiresAtMs > 0
  ) {
    return fallbackExpiresAtMs;
  }
  return null;
}

export function extractAccountHandleFromJwt(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  if (typeof payload["email"] === "string" && payload["email"].trim()) {
    return payload["email"].trim();
  }
  if (typeof payload["preferred_username"] === "string" && payload["preferred_username"].trim()) {
    return payload["preferred_username"].trim();
  }
  if (typeof payload["sub"] === "string" && payload["sub"].trim()) {
    return payload["sub"].trim();
  }
  return undefined;
}

export function extractEmailFromJwt(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  if (typeof payload?.["email"] === "string" && payload["email"].includes("@")) {
    return payload["email"].trim();
  }
  return undefined;
}

function inferClientIdFromJwt(token: string): string | undefined {
  const payload = decodeJwtPayload(token);
  if (!payload) return undefined;
  if (typeof payload["client_id"] === "string" && payload["client_id"]) return payload["client_id"];
  if (typeof payload["azp"] === "string" && payload["azp"]) return payload["azp"];
  if (typeof payload["aud"] === "string" && payload["aud"]) return payload["aud"];
  if (Array.isArray(payload["aud"]) && typeof payload["aud"][0] === "string") {
    return payload["aud"][0];
  }
  return undefined;
}

export function parseWorkosCookieOrToken(
  rawInput: string,
): { accessToken: string; accountSlot?: string | undefined } | null {
  if (!rawInput || !rawInput.trim()) return null;
  let value = rawInput
    .trim()
    .replace(/^['"]|['"]$/gu, "")
    .replace(/^Cookie:\s*/iu, "")
    .replace(/^Authorization:\s*/iu, "")
    .replace(/^Bearer\s+/iu, "")
    .trim();

  const cookieMatch = /(?:WorkosCursorSessionToken|workos_cursor_session_token)=([^;\s]+)/iu.exec(
    value,
  );
  if (cookieMatch?.[1]) value = cookieMatch[1].trim();

  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep raw
  }
  value = value.replace(/^['"]|['"]$/gu, "").trim();

  const parts = value.split("::");
  if (parts.length >= 2) {
    const slot = parts[0]?.trim();
    const jwt = parts.slice(1).join("::").trim();
    if (jwt.startsWith("eyJ") && jwt.length > 40) {
      return {
        accessToken: jwt,
        accountSlot: extractAccountHandleFromJwt(jwt) ?? (slot || undefined),
      };
    }
  }
  if (value.startsWith("eyJ") && value.length > 40) {
    return { accessToken: value, accountSlot: extractAccountHandleFromJwt(value) };
  }
  return null;
}

export function parseSandTokens(raw: unknown): GrokSandTokens | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;

  if (typeof r["xaiAccessToken"] === "string" && r["xaiAccessToken"].length > 0) {
    const xaiAccessToken = r["xaiAccessToken"];
    const expiresSec =
      typeof r["xaiAccessTokenExpiresAt"] === "number" ? r["xaiAccessTokenExpiresAt"] : undefined;
    const expiresAtMs =
      typeof r["expiresAtMs"] === "number"
        ? r["expiresAtMs"]
        : expiresSec !== undefined
          ? expiresSec * 1000
          : undefined;
    return {
      accessToken: xaiAccessToken,
      refreshToken:
        typeof r["xaiRefreshToken"] === "string"
          ? r["xaiRefreshToken"]
          : typeof r["refreshToken"] === "string"
            ? r["refreshToken"]
            : undefined,
      authId:
        typeof r["authId"] === "string" ? r["authId"] : extractAccountHandleFromJwt(xaiAccessToken),
      selectedTeamId:
        typeof r["selectedTeamId"] === "string"
          ? r["selectedTeamId"]
          : typeof r["selectedTeamId"] === "number"
            ? String(r["selectedTeamId"])
            : undefined,
      xaiIssuer: typeof r["xaiIssuer"] === "string" ? r["xaiIssuer"] : undefined,
      xaiClientId:
        typeof r["xaiClientId"] === "string"
          ? r["xaiClientId"]
          : inferClientIdFromJwt(xaiAccessToken),
      expiresAtMs,
      authKind: "xai",
    };
  }

  const accessToken =
    typeof r["accessToken"] === "string"
      ? r["accessToken"]
      : typeof r["access_token"] === "string"
        ? r["access_token"]
        : undefined;
  if (!accessToken) return null;

  const refreshToken =
    typeof r["refreshToken"] === "string"
      ? r["refreshToken"]
      : typeof r["refresh_token"] === "string"
        ? r["refresh_token"]
        : undefined;
  const xaiIssuer = typeof r["xaiIssuer"] === "string" ? r["xaiIssuer"] : undefined;
  const xaiClientId = typeof r["xaiClientId"] === "string" ? r["xaiClientId"] : undefined;
  const authKind: GrokSandTokens["authKind"] =
    r["authKind"] === "xai" || r["authKind"] === "web" || r["authKind"] === "cursor"
      ? r["authKind"]
      : xaiIssuer
        ? "xai"
        : "cursor";

  return {
    accessToken,
    refreshToken,
    authId:
      typeof r["authId"] === "string" ? r["authId"] : extractAccountHandleFromJwt(accessToken),
    selectedTeamId:
      typeof r["selectedTeamId"] === "string"
        ? r["selectedTeamId"]
        : typeof r["selectedTeamId"] === "number"
          ? String(r["selectedTeamId"])
          : undefined,
    xaiIssuer,
    xaiClientId,
    expiresAtMs: typeof r["expiresAtMs"] === "number" ? r["expiresAtMs"] : undefined,
    authKind,
  };
}

export async function exchangeGrokUserApiKey(
  apiKey: string,
  options: {
    apiBaseUrl?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<GrokSandTokens | null> {
  const base = (options.apiBaseUrl ?? GROK_API_BASE).replace(/\/+$/u, "");
  const doFetch = options.fetchImpl ?? fetch;
  const deadline = AbortSignal.timeout(25_000);
  const target = `${base}/auth/exchange_user_api_key`;
  try {
    const res = await doFetch(target, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify({}),
      signal: options.signal ? AbortSignal.any([options.signal, deadline]) : deadline,
    });
    if (res.status === 407) throw new Error("Proxy authentication required (HTTP 407)");
    if (!res.ok) return null;
    return parseSandTokens(await res.json());
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw new SanitizedAuthError(error, { target, extraSecrets: [apiKey] });
  }
}

/**
 * Parses a Token JSON object, WorkosCursorSessionToken Cookie / Bearer JWT, or API key
 * (exchanged via `POST /auth/exchange_user_api_key`).
 */
export async function parseGrokCredentialInput(
  rawInput: string,
  options: {
    apiBaseUrl?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
    signal?: AbortSignal | undefined;
    refreshToken?: string | undefined;
    teamId?: string | undefined;
  } = {},
): Promise<GrokSandTokens | null> {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  const enrich = (tokens: GrokSandTokens): GrokSandTokens => ({
    ...tokens,
    refreshToken: tokens.refreshToken ?? (options.refreshToken?.trim() || undefined),
    selectedTeamId: tokens.selectedTeamId ?? (options.teamId?.trim() || undefined),
    authId: extractAccountHandleFromJwt(tokens.accessToken) ?? tokens.authId,
  });

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
      const sand = parseSandTokens(candidate);
      if (sand?.accessToken) return enrich(sand);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const name = String(rec["name"] ?? "");
          const val = String(rec["value"] ?? "");
          if (/workos.*session|cursor.*session/iu.test(name) && val) {
            const fromCookie = parseWorkosCookieOrToken(val);
            if (fromCookie) {
              return enrich({
                accessToken: fromCookie.accessToken,
                authId: fromCookie.accountSlot,
                authKind: "cursor",
              });
            }
          }
        }
      }
    } catch {
      // Continue to cookie/JWT/API-key parsing
    }
  }

  const cookieOrJwt = parseWorkosCookieOrToken(trimmed);
  if (cookieOrJwt) {
    return enrich({
      accessToken: cookieOrJwt.accessToken,
      authId: cookieOrJwt.accountSlot,
      authKind: "cursor",
    });
  }

  const cleanKey = trimmed
    .replace(/^['"]|['"]$/gu, "")
    .replace(/^Bearer\s+/iu, "")
    .trim();
  if (cleanKey && !cleanKey.startsWith("eyJ") && !/\s/u.test(cleanKey)) {
    const exchanged = await exchangeGrokUserApiKey(cleanKey, options);
    if (exchanged?.accessToken) return enrich(exchanged);
  }

  return null;
}

/**
 * Dual-tenant OAuth token refresh:
 * - xAI Identity: `POST ${xaiIssuer}/oauth2/token` (application/x-www-form-urlencoded)
 * - Cursor Sand: `POST ${apiBaseUrl}/oauth/token` (application/json)
 */
export async function refreshGrokToken(
  tokens: GrokSandTokens,
  options: {
    apiBaseUrl?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
    now?: (() => Date) | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<GrokRefreshResult> {
  if (!tokens.refreshToken) return { shouldLogout: false };
  const doFetch = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const deadline = AbortSignal.timeout(25_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;

  if (tokens.xaiIssuer) {
    const tokenUrl = new URL(
      "oauth2/token",
      `${tokens.xaiIssuer.replace(/\/+$/u, "")}/`,
    ).toString();
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
      ...(tokens.xaiClientId ? { client_id: tokens.xaiClientId } : {}),
    });
    const res = await doFetch(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: params.toString(),
      signal,
    });
    if (res.status === 400 || res.status === 401 || res.status === 403)
      return { shouldLogout: true };
    if (!res.ok) throw new Error(`xAI OAuth token refresh failed (${res.status})`);
    const body = (await res.json()) as Record<string, unknown>;
    const accessToken = typeof body["access_token"] === "string" ? body["access_token"] : undefined;
    if (!accessToken) return { shouldLogout: true };
    const rotated =
      typeof body["refresh_token"] === "string" ? body["refresh_token"] : tokens.refreshToken;
    const expiresIn = typeof body["expires_in"] === "number" ? body["expires_in"] : undefined;
    return {
      shouldLogout: false,
      tokens: {
        ...tokens,
        accessToken,
        refreshToken: rotated,
        authId: extractAccountHandleFromJwt(accessToken) ?? tokens.authId,
        xaiClientId: tokens.xaiClientId ?? inferClientIdFromJwt(accessToken),
        expiresAtMs:
          expiresIn !== undefined ? now().getTime() + expiresIn * 1000 : tokens.expiresAtMs,
        authKind: "xai",
      },
    };
  }

  const base = (options.apiBaseUrl ?? GROK_API_BASE).replace(/\/+$/u, "");
  const res = await doFetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_id: SAND_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
    }),
    signal,
  });
  if (res.status === 400 || res.status === 401 || res.status === 403) return { shouldLogout: true };
  if (!res.ok) throw new Error(`Cursor OAuth token refresh failed (${res.status})`);
  const body = (await res.json()) as Record<string, unknown>;
  const accessToken =
    typeof body["access_token"] === "string"
      ? body["access_token"]
      : typeof body["accessToken"] === "string"
        ? body["accessToken"]
        : undefined;
  if (!accessToken) return { shouldLogout: true };
  const rotated =
    typeof body["refresh_token"] === "string"
      ? body["refresh_token"]
      : typeof body["refreshToken"] === "string"
        ? body["refreshToken"]
        : tokens.refreshToken;
  const selectedTeamId =
    typeof body["selectedTeamId"] === "string" ? body["selectedTeamId"] : tokens.selectedTeamId;
  return {
    shouldLogout: false,
    tokens: {
      ...tokens,
      accessToken,
      refreshToken: rotated,
      authId: extractAccountHandleFromJwt(accessToken) ?? tokens.authId,
      selectedTeamId,
      authKind: "cursor",
    },
  };
}
