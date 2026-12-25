import { loadAccountPortalData, renderAccountPortalPage } from "./account-portal.mjs";
import { isAdminUser } from "./admin-routes.mjs";
import { constantTimeEqual } from "./crypto.mjs";
import {
  approveOrDenyDeviceCode,
  deleteUserCascade,
  getDeviceCodeByUserCode,
  normalizeUserCode,
  revokeAllUserSessions,
  revokeUserDeviceOrSession,
} from "./db.mjs";
import {
  jsonResponse,
  readFormBody,
  redirectResponse,
  resolveLang,
  sanitizeNextPath,
} from "./http.mjs";
import { clearSessionCookieHeader, readWebSessionState } from "./oauth.mjs";
import {
  renderDeletedPage,
  renderDevicePage,
  renderDeviceResultPage,
  renderErrorPage,
  renderLoginPage,
} from "./pages.mjs";

function renderDisabledAccountResponse({ url, lang }) {
  const resp = renderErrorPage({
    status: 403,
    url,
    lang,
    titleKey: "account_disabled_title",
    messageKey: "account_disabled_body",
    backHref: `/login?lang=${lang}`,
  });
  resp.headers.append("set-cookie", clearSessionCookieHeader(url.protocol === "https:"));
  return resp;
}

export async function handleHostedPageRoute({
  request,
  url,
  pathname,
  env,
  db,
  bucket,
  keyInfo,
  nowMs,
}) {
  if (pathname === "/") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET, HEAD" });
    }
    const langParam = url.searchParams.get("lang");
    const langSuffix = langParam ? `?lang=${encodeURIComponent(resolveLang(request, url))}` : "";
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState?.disabled) {
      return renderDisabledAccountResponse({ url, lang: resolveLang(request, url) });
    }
    if (sessionState) {
      return redirectResponse(`/account${langSuffix}`);
    }
    return redirectResponse(`/login${langSuffix}`);
  }

  if (pathname === "/login") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const lang = resolveLang(request, url);
    const nextPath = sanitizeNextPath(url.searchParams.get("next"), "/account");
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState && !sessionState.disabled && url.searchParams.has("next")) {
      return redirectResponse(nextPath);
    }
    return renderLoginPage({
      url,
      lang,
      nextPath,
      allowDevAuth: env.ALLOW_DEV_AUTH === "true",
    });
  }

  if (pathname === "/device") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const lang = resolveLang(request, url);
    const rawCode = url.searchParams.get("user_code") || "";
    const userCode = normalizeUserCode(rawCode);
    const deviceRow = userCode ? await getDeviceCodeByUserCode(db, userCode) : null;
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState?.disabled) {
      return renderDisabledAccountResponse({ url, lang });
    }
    const session = sessionState;
    const loginNextHref = userCode
      ? `/device?user_code=${encodeURIComponent(userCode)}`
      : "/device";
    const isValidPending = Boolean(
      deviceRow && deviceRow.status === "pending" && nowMs < Number(deviceRow.expires_at),
    );
    if (isValidPending && !session) {
      return redirectResponse(`/login?next=${encodeURIComponent(loginNextHref)}&lang=${lang}`);
    }
    return renderDevicePage({
      url,
      lang,
      userCode: userCode || rawCode.trim(),
      deviceRow,
      session,
      nowMs,
      loginNextHref,
    });
  }

  if (pathname === "/device/approve") {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const form = await readFormBody(request);
    if (form.errorStatus) {
      return jsonResponse(form.errorStatus, { ok: false, error: form.error });
    }
    const lang = form.params.get("lang") === "zh" ? "zh" : resolveLang(request, url);
    const rawCode = form.params.get("user_code") || "";
    const userCode = normalizeUserCode(rawCode);
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState?.disabled) {
      return renderDisabledAccountResponse({ url, lang });
    }
    const session = sessionState;
    if (!session) {
      const nextHref = userCode ? `/device?user_code=${encodeURIComponent(userCode)}` : "/device";
      return redirectResponse(`/login?next=${encodeURIComponent(nextHref)}&lang=${lang}`);
    }
    const csrf = form.params.get("csrf") || "";
    if (!constantTimeEqual(csrf, session.csrfToken)) {
      return renderErrorPage({
        status: 403,
        url,
        lang,
        titleKey: "oauth_state_invalid_title",
        messageKey: "oauth_state_invalid_body",
        backHref: "/device",
      });
    }
    const action = form.params.get("action") === "deny" ? "deny" : "approve";
    const result = await approveOrDenyDeviceCode(db, {
      userCode,
      userId: session.user.id,
      action,
      nowMs,
    });
    if (!result.ok) {
      return renderDevicePage({
        url,
        lang,
        userCode: userCode || rawCode,
        deviceRow: null,
        session,
        nowMs,
        loginNextHref: "/device",
      });
    }
    return renderDeviceResultPage({ url, lang, approved: result.status === "approved" });
  }

  if (pathname === "/account") {
    if (request.method !== "GET") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "GET" });
    }
    const lang = resolveLang(request, url);
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState?.disabled) {
      return renderDisabledAccountResponse({ url, lang });
    }
    if (!sessionState) {
      return redirectResponse(`/login?next=/account&lang=${lang}`);
    }
    const confirmDelete = url.searchParams.get("confirm_delete") === "1";
    const notice = url.searchParams.get("notice") || "";
    const data = await loadAccountPortalData(db, sessionState.user.id, nowMs);
    return renderAccountPortalPage({
      url,
      lang,
      session: sessionState,
      data,
      nowMs,
      confirmDelete,
      isAdmin: isAdminUser(sessionState.user, env),
      notice,
    });
  }

  if (pathname === "/account/devices/revoke") {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const form = await readFormBody(request);
    if (form.errorStatus) {
      return jsonResponse(form.errorStatus, { ok: false, error: form.error });
    }
    const lang = form.params.get("lang") === "zh" ? "zh" : resolveLang(request, url);
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState?.disabled) {
      return renderDisabledAccountResponse({ url, lang });
    }
    if (!sessionState) {
      return redirectResponse(`/login?next=/account&lang=${lang}`);
    }
    const csrf = form.params.get("csrf") || "";
    if (!constantTimeEqual(csrf, sessionState.csrfToken)) {
      return renderErrorPage({
        status: 403,
        url,
        lang,
        titleKey: "oauth_state_invalid_title",
        messageKey: "oauth_state_invalid_body",
        backHref: "/account",
      });
    }
    const deviceId = (form.params.get("device_id") || "").trim() || null;
    const sessionId = (form.params.get("session_id") || "").trim() || null;
    if (deviceId || sessionId) {
      await revokeUserDeviceOrSession(db, {
        userId: sessionState.user.id,
        deviceId,
        sessionId,
        nowMs,
      });
    }
    return redirectResponse(`/account?notice=device_revoked&lang=${lang}#devices`);
  }

  if (pathname === "/account/logout-all") {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const form = await readFormBody(request);
    if (form.errorStatus) {
      return jsonResponse(form.errorStatus, { ok: false, error: form.error });
    }
    const lang = form.params.get("lang") === "zh" ? "zh" : resolveLang(request, url);
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState?.disabled) {
      return renderDisabledAccountResponse({ url, lang });
    }
    if (!sessionState) {
      return redirectResponse(`/login?lang=${lang}`);
    }
    const csrf = form.params.get("csrf") || "";
    if (!constantTimeEqual(csrf, sessionState.csrfToken)) {
      return renderErrorPage({
        status: 403,
        url,
        lang,
        titleKey: "oauth_state_invalid_title",
        messageKey: "oauth_state_invalid_body",
        backHref: "/account",
      });
    }
    await revokeAllUserSessions(db, sessionState.user.id, nowMs);
    return redirectResponse(`/login?lang=${lang}`, [
      ["set-cookie", clearSessionCookieHeader(url.protocol === "https:")],
    ]);
  }

  if (pathname === "/account/logout") {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const form = await readFormBody(request);
    if (form.errorStatus) {
      return jsonResponse(form.errorStatus, { ok: false, error: form.error });
    }
    const lang = form.params.get("lang") === "zh" ? "zh" : resolveLang(request, url);
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState && !sessionState.disabled) {
      const csrf = form.params.get("csrf") || "";
      if (!constantTimeEqual(csrf, sessionState.csrfToken)) {
        return renderErrorPage({
          status: 403,
          url,
          lang,
          titleKey: "oauth_state_invalid_title",
          messageKey: "oauth_state_invalid_body",
          backHref: "/account",
        });
      }
    }
    return redirectResponse(`/login?lang=${lang}`, [
      ["set-cookie", clearSessionCookieHeader(url.protocol === "https:")],
    ]);
  }

  if (pathname === "/account/delete") {
    if (request.method !== "POST") {
      return jsonResponse(405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    }
    const form = await readFormBody(request);
    if (form.errorStatus) {
      return jsonResponse(form.errorStatus, { ok: false, error: form.error });
    }
    const lang = form.params.get("lang") === "zh" ? "zh" : resolveLang(request, url);
    const sessionState = await readWebSessionState(request, { env, db, keyInfo, nowMs });
    if (sessionState?.disabled) {
      return renderDisabledAccountResponse({ url, lang });
    }
    if (!sessionState) {
      return redirectResponse(`/login?lang=${lang}`);
    }
    const csrf = form.params.get("csrf") || "";
    if (!constantTimeEqual(csrf, sessionState.csrfToken)) {
      return renderErrorPage({
        status: 403,
        url,
        lang,
        titleKey: "oauth_state_invalid_title",
        messageKey: "oauth_state_invalid_body",
        backHref: "/account",
      });
    }
    await deleteUserCascade(db, bucket, sessionState.user.id);
    const resp = renderDeletedPage({ url, lang });
    resp.headers.append("set-cookie", clearSessionCookieHeader(url.protocol === "https:"));
    return resp;
  }

  return null;
}
