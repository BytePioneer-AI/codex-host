import { htmlResponse } from "./http.mjs";
import { buildLangSwitchHref, COPY, escapeHtml, formatBytes, layoutHtml } from "./page-layout.mjs";

export function renderLoginPage({ url, lang, nextPath, allowDevAuth }) {
  const t = COPY[lang] || COPY.en;
  const nextQuery = `?next=${encodeURIComponent(nextPath)}`;
  const devBlock = allowDevAuth
    ? `<div class="divider"></div>
       <form method="post" action="/auth/dev/login" class="stack">
         <input type="hidden" name="next" value="${escapeHtml(nextPath)}">
         <label>${escapeHtml(t.devSectionTitle)}</label>
         <div>
           <label for="dev-email">${escapeHtml(t.devEmailLabel)}</label>
           <input id="dev-email" type="email" name="email" value="dev@codexhost.local" required>
         </div>
         <div>
           <label for="dev-name">${escapeHtml(t.devNameLabel)}</label>
           <input id="dev-name" type="text" name="displayName" value="Dev User" required>
         </div>
         <button class="btn btn-primary" type="submit">${escapeHtml(t.devSignInBtn)}</button>
       </form>`
    : "";

  const bodyHtml = `
    <h1>${escapeHtml(t.loginTitle)}</h1>
    <p class="sub">${escapeHtml(t.loginSubtitle)}</p>
    <div class="stack">
      <a class="btn" href="/auth/github/start${escapeHtml(nextQuery)}">${escapeHtml(t.continueGithub)}</a>
      <a class="btn" href="/auth/apple/start${escapeHtml(nextQuery)}">${escapeHtml(t.continueApple)}</a>
      <a class="btn" href="/auth/google/start${escapeHtml(nextQuery)}">${escapeHtml(t.continueGoogle)}</a>
    </div>
    ${devBlock}
    <p class="note">${escapeHtml(t.privacyNote)}</p>
  `;

  return htmlResponse(
    200,
    layoutHtml({
      lang,
      title: t.loginTitle,
      switchHref: buildLangSwitchHref(url, t.langTarget),
      bodyHtml,
    }),
  );
}

export function renderDevicePage({
  url,
  lang,
  userCode,
  deviceRow,
  session,
  nowMs,
  loginNextHref,
}) {
  const t = COPY[lang] || COPY.en;
  const normalizedCode = deviceRow?.user_code || userCode;
  const isValidPending = Boolean(
    deviceRow && deviceRow.status === "pending" && nowMs < Number(deviceRow.expires_at),
  );

  let actionBlock = "";
  if (!userCode) {
    actionBlock = `
      <form method="get" action="/device" class="stack">
        <input type="hidden" name="lang" value="${escapeHtml(lang)}">
        <div>
          <label for="user-code">${escapeHtml(t.deviceCodeLabel)}</label>
          <input id="user-code" type="text" name="user_code" placeholder="${escapeHtml(t.deviceCodePlaceholder)}" required>
        </div>
        <button class="btn btn-primary" type="submit">${escapeHtml(t.deviceLookupBtn)}</button>
      </form>`;
  } else if (!isValidPending) {
    actionBlock = `<div class="alert alert-danger">${escapeHtml(t.deviceNotFound)}</div>`;
  } else if (!session) {
    actionBlock = `
      <div class="meta">
        <div class="meta-row">
          <span class="meta-key">${escapeHtml(t.deviceClientLabel)}</span>
          <span class="meta-val">${escapeHtml(deviceRow.client_name)} (${escapeHtml(deviceRow.client_kind)})</span>
        </div>
      </div>
      <p class="sub">${escapeHtml(t.deviceNeedLogin)}</p>
      <a class="btn btn-primary" href="/login?next=${encodeURIComponent(loginNextHref)}&lang=${escapeHtml(lang)}">${escapeHtml(t.deviceSignInBtn)}</a>`;
  } else {
    actionBlock = `
      <div class="meta">
        <div class="meta-row">
          <span class="meta-key">${escapeHtml(t.deviceClientLabel)}</span>
          <span class="meta-val">${escapeHtml(deviceRow.client_name)} (${escapeHtml(deviceRow.client_kind)})</span>
        </div>
        <div class="meta-row">
          <span class="meta-key">${escapeHtml(t.deviceAccountLabel)}</span>
          <span class="meta-val">${escapeHtml(session.user.displayName)}${session.user.email ? ` (${escapeHtml(session.user.email)})` : ""}</span>
        </div>
      </div>
      <form method="post" action="/device/approve" class="stack">
        <input type="hidden" name="user_code" value="${escapeHtml(normalizedCode)}">
        <input type="hidden" name="csrf" value="${escapeHtml(session.csrfToken)}">
        <input type="hidden" name="lang" value="${escapeHtml(lang)}">
        <button class="btn btn-primary" type="submit" name="action" value="approve">${escapeHtml(t.deviceApproveBtn)}</button>
        <button class="btn" type="submit" name="action" value="deny">${escapeHtml(t.deviceDenyBtn)}</button>
      </form>`;
  }

  const codeDisplay = normalizedCode
    ? `<div class="code-badge">${escapeHtml(normalizedCode)}</div>`
    : "";

  return htmlResponse(
    200,
    layoutHtml({
      lang,
      title: t.deviceTitle,
      switchHref: buildLangSwitchHref(url, t.langTarget),
      bodyHtml: `
        <h1>${escapeHtml(t.deviceTitle)}</h1>
        <p class="sub">${escapeHtml(t.deviceSubtitle)}</p>
        ${codeDisplay}
        ${actionBlock}
      `,
    }),
  );
}

export function renderDeviceResultPage({ url, lang, approved }) {
  const t = COPY[lang] || COPY.en;
  const title = approved ? t.deviceApprovedTitle : t.deviceDeniedTitle;
  const body = approved ? t.deviceApprovedBody : t.deviceDeniedBody;
  const alertClass = approved ? "alert-success" : "alert-danger";

  return htmlResponse(
    200,
    layoutHtml({
      lang,
      title,
      switchHref: buildLangSwitchHref(url, t.langTarget),
      bodyHtml: `
        <h1>${escapeHtml(title)}</h1>
        <div class="alert ${alertClass}">${escapeHtml(body)}</div>
        <a class="btn" href="/account?lang=${escapeHtml(lang)}">${escapeHtml(t.backToAccount)}</a>
      `,
    }),
  );
}

export function renderAccountPage({ url, lang, session, usedBytes, quotaBytes, confirmDelete }) {
  const t = COPY[lang] || COPY.en;
  const { user, csrfToken } = session;
  const providers = user.providers.length > 0 ? user.providers.join(", ") : "-";

  const dangerBlock = confirmDelete
    ? `<div class="alert alert-danger">${escapeHtml(t.deleteConfirmPrompt)}</div>
       <form method="post" action="/account/delete" class="stack">
         <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
         <input type="hidden" name="lang" value="${escapeHtml(lang)}">
         <button class="btn btn-danger" type="submit">${escapeHtml(t.deleteConfirmBtn)}</button>
         <a class="btn" href="/account?lang=${escapeHtml(lang)}">${escapeHtml(t.deleteCancelBtn)}</a>
       </form>`
    : `<a class="btn btn-danger" href="/account?confirm_delete=1&lang=${escapeHtml(lang)}">${escapeHtml(t.deleteStartBtn)}</a>`;

  return htmlResponse(
    200,
    layoutHtml({
      lang,
      title: t.accountTitle,
      switchHref: buildLangSwitchHref(url, t.langTarget),
      bodyHtml: `
        <h1>${escapeHtml(t.accountTitle)}</h1>
        <p class="sub">${escapeHtml(t.accountSubtitle)}</p>
        <div class="meta">
          <div class="meta-row">
            <span class="meta-key">${escapeHtml(t.signedInAs)}</span>
            <span class="meta-val">${escapeHtml(user.displayName)}${user.email ? ` (${escapeHtml(user.email)})` : ""}</span>
          </div>
          <div class="meta-row">
            <span class="meta-key">${escapeHtml(t.providersLabel)}</span>
            <span class="meta-val">${escapeHtml(providers)}</span>
          </div>
          <div class="meta-row">
            <span class="meta-key">${escapeHtml(t.syncUsageLabel)}</span>
            <span class="meta-val">${escapeHtml(formatBytes(usedBytes))} / ${escapeHtml(formatBytes(quotaBytes))}</span>
          </div>
        </div>
        <div class="stack">
          <a class="btn" href="/device?lang=${escapeHtml(lang)}">${escapeHtml(t.deviceLinkBtn)}</a>
          <form method="post" action="/account/logout">
            <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
            <input type="hidden" name="lang" value="${escapeHtml(lang)}">
            <button class="btn" type="submit">${escapeHtml(t.signOutBtn)}</button>
          </form>
        </div>
        <div class="divider"></div>
        <h2 style="margin: 0 0 6px; font-size: 16px;">${escapeHtml(t.dangerTitle)}</h2>
        <p class="sub" style="margin-bottom: 12px;">${escapeHtml(t.dangerDesc)}</p>
        ${dangerBlock}
      `,
    }),
  );
}

export function renderDeletedPage({ url, lang }) {
  const t = COPY[lang] || COPY.en;
  return htmlResponse(
    200,
    layoutHtml({
      lang,
      title: t.deletedTitle,
      switchHref: buildLangSwitchHref(url, t.langTarget),
      bodyHtml: `
        <h1>${escapeHtml(t.deletedTitle)}</h1>
        <div class="alert alert-success">${escapeHtml(t.deletedBody)}</div>
        <a class="btn" href="/login?lang=${escapeHtml(lang)}">${escapeHtml(t.backToLogin)}</a>
      `,
    }),
  );
}

export function renderErrorPage({ status, url, lang, titleKey, messageKey, backHref = "/login" }) {
  const t = COPY[lang] || COPY.en;
  const title = t[titleKey] || titleKey;
  const body = t[messageKey] || messageKey;
  const switchHref = url ? buildLangSwitchHref(url, t.langTarget) : `?lang=${t.langTarget}`;

  return htmlResponse(
    status,
    layoutHtml({
      lang,
      title,
      switchHref,
      bodyHtml: `
        <h1>${escapeHtml(title)}</h1>
        <div class="alert alert-danger">${escapeHtml(body)}</div>
        <a class="btn" href="${escapeHtml(backHref)}">${escapeHtml(t.backToLogin)}</a>
      `,
    }),
  );
}
