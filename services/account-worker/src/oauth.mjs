import {
  base64UrlEncodeBytes,
  constantTimeEqual,
  randomBase64Url,
  sha256Bytes,
  sha256Hex,
  signEd25519Jwt,
  verifyEd25519Jwt,
} from "./crypto.mjs";
import { getUserWithProviders, isUserDisabled, toPublicUser, upsertOAuthUser } from "./db.mjs";
import {
  jsonResponse,
  parseCookies,
  readFormBody,
  readJsonBody,
  redirectResponse,
  resolveLang,
  sanitizeNextPath,
  serializeCookie,
} from "./http.mjs";
import {
  exchangeAppleCode,
  exchangeGitHubCode,
  exchangeGoogleCode,
  getOAuthProviderConfig,
} from "./oauth-providers.mjs";
import { renderErrorPage } from "./pages.mjs";

export const SESSION_COOKIE_NAME = "chost_session";
const OAUTH_STATE_COOKIE_NAME = "chost_oauth_state";
const SESSION_TTL_SEC = 7 * 24 * 60 * 60;
const OAUTH_STATE_TTL_SEC = 600;
const WEB_SESSION_AUD = "codexhost-web-session";
const OAUTH_STATE_AUD = "codexhost-oauth-state";

export async function createSessionCookieHeader(
  userId,
  { env, keyInfo, nowMs, isHttps, webSessionVersion = 0 },
) {
  const iat = Math.floor(nowMs / 1000);
  const issuer = (env.ACCOUNT_ISSUER || "https://account.chost.dev").trim();
  const jwt = await signEd25519Jwt(
    {
      iss: issuer,
      aud: WEB_SESSION_AUD,
      sub: userId,
      sv: Number(webSessionVersion ?? 0),
      iat,
      exp: iat + SESSION_TTL_SEC,
    },
    keyInfo,
  );
  return serializeCookie(SESSION_COOKIE_NAME, jwt, {
    path: "/",
    maxAge: SESSION_TTL_SEC,
    httpOnly: true,
    secure: isHttps,
    sameSite: "Lax",
  });
}

export function clearSessionCookieHeader(isHttps) {
  return serializeCookie(SESSION_COOKIE_NAME, "", {
    path: "/",
    maxAge: 0,
    httpOnly: true,
    secure: isHttps,
    sameSite: "Lax",
  });
}

export async function readWebSessionState(request, { env, db, keyInfo, nowMs }) {
  const cookies = parseCookies(request);
  const raw = cookies.get(SESSION_COOKIE_NAME);
  if (!raw || !keyInfo) return null;

  const issuer = (env.ACCOUNT_ISSUER || "https://account.chost.dev").trim();
  const claims = await verifyEd25519Jwt(raw, keyInfo.publicKey, {
    issuer,
    audience: WEB_SESSION_AUD,
    nowMs,
  });
  if (!claims || typeof claims.sub !== "string") return null;

  const user = await getUserWithProviders(db, claims.sub);
  if (!user) return null;
  const tokenSv = typeof claims.sv === "number" && Number.isInteger(claims.sv) ? claims.sv : 0;
  if (tokenSv !== Number(user.webSessionVersion ?? 0)) return null;

  const csrfToken = (await sha256Hex(`csrf:${raw}`)).slice(0, 32);
  if (isUserDisabled(user)) {
    return { user, csrfToken, rawToken: raw, disabled: true };
  }
  return { user, csrfToken, rawToken: raw, disabled: false };
}

export async function readWebSession(request, { env, db, keyInfo, nowMs }) {
  const state = await readWebSessionState(request, { env, db, keyInfo, nowMs });
  if (!state || state.disabled) return null;
  return state;
}

export async function handleOAuthStart(provider, ctx) {
  const { request, url, env, keyInfo, nowMs } = ctx;
  const lang = resolveLang(request, url);
  const config = getOAuthProviderConfig(provider, env);
  if (!config || !keyInfo) {
    return renderErrorPage({
      status: 503,
      lang,
      titleKey: "oauth_unavailable_title",
      messageKey: "oauth_unavailable_body",
      backHref: "/login",
    });
  }

  const next = sanitizeNextPath(url.searchParams.get("next"), "/account");
  const nonce = randomBase64Url(24);
  const codeVerifier = randomBase64Url(32);
  const iat = Math.floor(nowMs / 1000);
  const issuer = (env.ACCOUNT_ISSUER || "https://account.chost.dev").trim();

  const stateJwt = await signEd25519Jwt(
    {
      iss: issuer,
      aud: OAUTH_STATE_AUD,
      provider,
      nonce,
      next,
      cv: codeVerifier,
      iat,
      exp: iat + OAUTH_STATE_TTL_SEC,
    },
    keyInfo,
  );

  const redirectUri = `${url.origin}/auth/${provider}/callback`;
  let authorizeUrl;

  if (provider === "github") {
    const target = new URL("https://github.com/login/oauth/authorize");
    target.searchParams.set("client_id", config.clientId);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("scope", "read:user user:email");
    target.searchParams.set("state", stateJwt);
    authorizeUrl = target.toString();
  } else if (provider === "google") {
    const challenge = base64UrlEncodeBytes(await sha256Bytes(codeVerifier));
    const target = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    target.searchParams.set("client_id", config.clientId);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("scope", "openid email profile");
    target.searchParams.set("state", stateJwt);
    target.searchParams.set("nonce", nonce);
    target.searchParams.set("code_challenge", challenge);
    target.searchParams.set("code_challenge_method", "S256");
    authorizeUrl = target.toString();
  } else {
    const target = new URL("https://appleid.apple.com/auth/authorize");
    target.searchParams.set("client_id", config.clientId);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("response_mode", "form_post");
    target.searchParams.set("scope", "name email");
    target.searchParams.set("state", stateJwt);
    target.searchParams.set("nonce", nonce);
    authorizeUrl = target.toString();
  }

  const isHttps = url.protocol === "https:";
  const stateCookie = serializeCookie(OAUTH_STATE_COOKIE_NAME, nonce, {
    path: "/auth",
    maxAge: OAUTH_STATE_TTL_SEC,
    httpOnly: true,
    secure: isHttps,
    // Apple response_mode=form_post issues a cross-site POST that requires SameSite=None; Secure.
    sameSite: provider === "apple" && isHttps ? "None" : "Lax",
  });

  return redirectResponse(authorizeUrl, [["set-cookie", stateCookie]]);
}

export async function handleOAuthCallback(provider, ctx) {
  const { request, url, env, db, keyInfo, fetchImpl, nowMs } = ctx;
  const lang = resolveLang(request, url);
  const config = getOAuthProviderConfig(provider, env);
  if (!config || !keyInfo) {
    return renderErrorPage({
      status: 503,
      lang,
      titleKey: "oauth_unavailable_title",
      messageKey: "oauth_unavailable_body",
      backHref: "/login",
    });
  }

  let params;
  if (request.method === "POST") {
    const form = await readFormBody(request);
    if (form.errorStatus) {
      return renderErrorPage({
        status: form.errorStatus,
        lang,
        titleKey: "oauth_failed_title",
        messageKey: "oauth_failed_body",
        backHref: "/login",
      });
    }
    params = form.params;
  } else {
    params = url.searchParams;
  }

  if (params.get("error")) {
    return renderErrorPage({
      status: 400,
      lang,
      titleKey: "oauth_failed_title",
      messageKey: "oauth_failed_body",
      backHref: "/login",
    });
  }

  const code = params.get("code") || "";
  const stateParam = params.get("state") || "";
  const cookies = parseCookies(request);
  const cookieNonce = cookies.get(OAUTH_STATE_COOKIE_NAME) || "";
  const issuer = (env.ACCOUNT_ISSUER || "https://account.chost.dev").trim();

  const stateClaims = await verifyEd25519Jwt(stateParam, keyInfo.publicKey, {
    issuer,
    audience: OAUTH_STATE_AUD,
    nowMs,
  });

  if (
    !code ||
    !stateClaims ||
    stateClaims.provider !== provider ||
    !cookieNonce ||
    !constantTimeEqual(cookieNonce, String(stateClaims.nonce || ""))
  ) {
    return renderErrorPage({
      status: 400,
      lang,
      titleKey: "oauth_state_invalid_title",
      messageKey: "oauth_state_invalid_body",
      backHref: "/login",
    });
  }

  const redirectUri = `${url.origin}/auth/${provider}/callback`;
  let profile;
  try {
    if (provider === "github") {
      profile = await exchangeGitHubCode({ code, redirectUri, config, fetchImpl });
    } else if (provider === "google") {
      profile = await exchangeGoogleCode({
        code,
        codeVerifier: stateClaims.cv,
        redirectUri,
        config,
        fetchImpl,
      });
    } else {
      profile = await exchangeAppleCode({
        code,
        redirectUri,
        config,
        rawUserJson: params.get("user") || "",
        expectedNonce: typeof stateClaims.nonce === "string" ? stateClaims.nonce : "",
        fetchImpl,
        nowMs,
      });
    }
  } catch {
    return renderErrorPage({
      status: 502,
      lang,
      titleKey: "oauth_failed_title",
      messageKey: "oauth_failed_body",
      backHref: "/login",
    });
  }

  const userId = await upsertOAuthUser(db, {
    provider,
    providerSub: profile.providerSub,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    email: profile.email,
    nowMs,
  });

  const isHttps = url.protocol === "https:";
  const clearStateCookie = serializeCookie(OAUTH_STATE_COOKIE_NAME, "", {
    path: "/auth",
    maxAge: 0,
    httpOnly: true,
    secure: isHttps,
    sameSite: provider === "apple" && isHttps ? "None" : "Lax",
  });

  const user = await getUserWithProviders(db, userId);
  if (isUserDisabled(user)) {
    const resp = renderErrorPage({
      status: 403,
      url,
      lang,
      titleKey: "account_disabled_title",
      messageKey: "account_disabled_body",
      backHref: `/login?lang=${lang}`,
    });
    resp.headers.append("set-cookie", clearStateCookie);
    resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
    return resp;
  }

  const sessionCookie = await createSessionCookieHeader(userId, {
    env,
    keyInfo,
    nowMs,
    isHttps,
    webSessionVersion: user?.webSessionVersion ?? 0,
  });
  const nextPath = sanitizeNextPath(stateClaims.next, "/account");

  return redirectResponse(nextPath, [
    ["set-cookie", clearStateCookie],
    ["set-cookie", sessionCookie],
  ]);
}

export async function handleDevLogin(ctx) {
  const { request, url, env, db, keyInfo, nowMs } = ctx;
  if (env.ALLOW_DEV_AUTH !== "true") {
    return jsonResponse(403, { ok: false, error: "dev_auth_disabled" });
  }
  if (!keyInfo) {
    return jsonResponse(503, { ok: false, error: "signing_key_not_configured" });
  }

  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  let email = "dev@codexhost.local";
  let displayName = "Dev User";
  let sub = "dev-user-1";
  let next = url.searchParams.get("next") || "/account";
  const wantsJson = contentType.includes("application/json");

  if (wantsJson) {
    const parsed = await readJsonBody(request);
    if (parsed.errorStatus) {
      return jsonResponse(parsed.errorStatus, { ok: false, error: parsed.error });
    }
    if (typeof parsed.data.email === "string" && parsed.data.email.trim()) {
      email = parsed.data.email.trim();
    }
    if (typeof parsed.data.displayName === "string" && parsed.data.displayName.trim()) {
      displayName = parsed.data.displayName.trim();
    }
    if (typeof parsed.data.sub === "string" && parsed.data.sub.trim()) {
      sub = parsed.data.sub.trim();
    }
    if (typeof parsed.data.next === "string") {
      next = parsed.data.next;
    }
  } else {
    const form = await readFormBody(request);
    if (form.errorStatus) {
      return jsonResponse(form.errorStatus, { ok: false, error: form.error });
    }
    email = (form.params.get("email") || email).trim() || email;
    displayName = (form.params.get("displayName") || displayName).trim() || displayName;
    sub = (form.params.get("sub") || sub).trim() || sub;
    next = form.params.get("next") || next;
  }

  const userId = await upsertOAuthUser(db, {
    provider: "dev",
    providerSub: sub,
    displayName,
    avatarUrl: null,
    email,
    nowMs,
  });

  const isHttps = url.protocol === "https:";
  const user = await getUserWithProviders(db, userId);
  if (isUserDisabled(user)) {
    if (wantsJson) {
      return jsonResponse(
        403,
        { ok: false, error: "account_disabled" },
        { "set-cookie": clearSessionCookieHeader(isHttps) },
      );
    }
    const lang = resolveLang(request, url);
    const resp = renderErrorPage({
      status: 403,
      url,
      lang,
      titleKey: "account_disabled_title",
      messageKey: "account_disabled_body",
      backHref: `/login?lang=${lang}`,
    });
    resp.headers.append("set-cookie", clearSessionCookieHeader(isHttps));
    return resp;
  }

  const sessionCookie = await createSessionCookieHeader(userId, {
    env,
    keyInfo,
    nowMs,
    isHttps,
    webSessionVersion: user?.webSessionVersion ?? 0,
  });

  if (wantsJson) {
    return jsonResponse(
      200,
      { ok: true, user: toPublicUser(user) },
      { "set-cookie": sessionCookie },
    );
  }

  return redirectResponse(sanitizeNextPath(next, "/account"), [["set-cookie", sessionCookie]]);
}
