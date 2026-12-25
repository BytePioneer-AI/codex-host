import { htmlResponse } from "./http.mjs";
import { buildLangSwitchHref, COPY, escapeHtml, ICONS, layoutHtml } from "./page-layout.mjs";

const PROVIDER_META = {
  github: { label: "GitHub", icon: ICONS.github },
  apple: { label: "Apple", icon: ICONS.apple },
  google: { label: "Google", icon: ICONS.google },
};

function computeInitials(displayName, email) {
  const src = String(displayName || email || "C").trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
}

function renderProviderPills(providers) {
  if (!Array.isArray(providers) || providers.length === 0) return "";
  const items = providers
    .map((p) => {
      const key = String(p).toLowerCase();
      const meta = PROVIDER_META[key];
      const icon = meta ? meta.icon : "";
      const label = meta ? meta.label : escapeHtml(p);
      return `<span class="pill">${icon}<span>${escapeHtml(label)}</span></span>`;
    })
    .join("");
  return `<div class="provider-pills">${items}</div>`;
}

function renderOAuthButton({ href, icon, label, primary = false }) {
  return `<a class="btn${primary ? " btn-primary" : ""}" href="${escapeHtml(href)}">
    <span class="btn-icon">${icon}</span>
    <span>${escapeHtml(label)}</span>
  </a>`;
}

export function renderLoginPage({ url, lang, nextPath, allowDevAuth }) {
  const t = COPY[lang] || COPY.en;
  const nextQuery = `?next=${encodeURIComponent(nextPath)}`;
  const devBlock = allowDevAuth
    ? `<div class="divider"></div>
       <form method="post" action="/auth/dev/login" class="stack">
         <input type="hidden" name="next" value="${escapeHtml(nextPath)}">
         <label>${escapeHtml(t.devSectionTitle)}</label>
         <div class="field">
           <label for="dev-email">${escapeHtml(t.devEmailLabel)}</label>
           <input id="dev-email" type="email" name="email" value="dev@codexhost.local" required>
         </div>
         <div class="field">
           <label for="dev-name">${escapeHtml(t.devNameLabel)}</label>
           <input id="dev-name" type="text" name="displayName" value="Dev User" required>
         </div>
         <button class="btn btn-primary" type="submit">${escapeHtml(t.devSignInBtn)}</button>
       </form>`
    : "";

  const bodyHtml = `
    <h1 class="work-title">${escapeHtml(t.loginTitle)}</h1>
    <p class="work-sub">${escapeHtml(t.loginSubtitle)}</p>
    <div class="oauth-stack">
      ${renderOAuthButton({ href: `/auth/github/start${nextQuery}`, icon: ICONS.github, label: t.continueGithub, primary: true })}
      ${renderOAuthButton({ href: `/auth/google/start${nextQuery}`, icon: ICONS.google, label: t.continueGoogle })}
      ${renderOAuthButton({ href: `/auth/apple/start${nextQuery}`, icon: ICONS.apple, label: t.continueApple })}
    </div>
    ${devBlock}
    <div class="capability-note">
      <ul class="capability-list">
        <li>
          <span class="cap-icon">${ICONS.shield}</span>
          <span>${escapeHtml(t.capLocal)}</span>
        </li>
        <li>
          <span class="cap-icon">${ICONS.devices}</span>
          <span>${escapeHtml(t.capSync)}</span>
        </li>
      </ul>
      <p class="local-disclaimer">${escapeHtml(t.localDisclaimer)}</p>
    </div>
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
        <div class="field">
          <label for="user-code">${escapeHtml(t.deviceCodeLabel)}</label>
          <input id="user-code" class="input-code" type="text" name="user_code" placeholder="${escapeHtml(t.deviceCodePlaceholder)}" autocomplete="off" spellcheck="false" required>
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
          <span class="meta-val">${escapeHtml(deviceRow.client_name)} <span class="kind-tag">${escapeHtml(deviceRow.client_kind)}</span></span>
        </div>
      </div>
      <p class="work-sub" style="margin-bottom:18px;">${escapeHtml(t.deviceNeedLogin)}</p>
      <a class="btn btn-primary" href="/login?next=${encodeURIComponent(loginNextHref)}&lang=${escapeHtml(lang)}">${escapeHtml(t.deviceSignInBtn)}</a>`;
  } else {
    actionBlock = `
      <div class="meta">
        <div class="meta-row">
          <span class="meta-key">${escapeHtml(t.deviceClientLabel)}</span>
          <span class="meta-val">${escapeHtml(deviceRow.client_name)} <span class="kind-tag">${escapeHtml(deviceRow.client_kind)}</span></span>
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
        <button class="btn btn-ghost" type="submit" name="action" value="deny">${escapeHtml(t.deviceDenyBtn)}</button>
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
        <h1 class="work-title">${escapeHtml(t.deviceTitle)}</h1>
        <p class="work-sub">${escapeHtml(t.deviceSubtitle)}</p>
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
  const badgeClass = approved ? "status-badge-success" : "status-badge-danger";
  const badgeIcon = approved ? ICONS.checkCircle : ICONS.alertCircle;

  return htmlResponse(
    200,
    layoutHtml({
      lang,
      title,
      switchHref: buildLangSwitchHref(url, t.langTarget),
      bodyHtml: `
        <div class="status-badge ${badgeClass}">${badgeIcon}</div>
        <h1 class="work-title">${escapeHtml(title)}</h1>
        <p class="work-sub">${escapeHtml(body)}</p>
        <a class="btn btn-primary" href="/account?lang=${escapeHtml(lang)}">${escapeHtml(t.backToAccount)}</a>
      `,
    }),
  );
}

export function renderAccountPage({ url, lang, session, confirmDelete }) {
  const t = COPY[lang] || COPY.en;
  const { user, csrfToken } = session;
  const initials = computeInitials(user.displayName, user.email);
  const safeAvatarUrl =
    typeof user.avatarUrl === "string" && /^https?:\/\//i.test(user.avatarUrl)
      ? user.avatarUrl
      : "";
  const avatarInner = safeAvatarUrl
    ? `<img src="${escapeHtml(safeAvatarUrl)}" alt="" referrerpolicy="no-referrer">`
    : escapeHtml(initials);

  const dangerBlock = confirmDelete
    ? `<div class="alert alert-danger">${escapeHtml(t.deleteConfirmPrompt)}</div>
       <form method="post" action="/account/delete" class="stack">
         <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
         <input type="hidden" name="lang" value="${escapeHtml(lang)}">
         <button class="btn btn-danger" type="submit">${escapeHtml(t.deleteConfirmBtn)}</button>
         <a class="btn btn-ghost" href="/account?lang=${escapeHtml(lang)}">${escapeHtml(t.deleteCancelBtn)}</a>
       </form>`
    : `<a class="btn btn-danger-outline" href="/account?confirm_delete=1&lang=${escapeHtml(lang)}">${escapeHtml(t.deleteStartBtn)}</a>`;

  return htmlResponse(
    200,
    layoutHtml({
      lang,
      title: t.accountTitle,
      switchHref: buildLangSwitchHref(url, t.langTarget),
      bodyHtml: `
        <h1 class="work-title">${escapeHtml(t.accountTitle)}</h1>
        <p class="work-sub" style="margin-bottom:20px;">${escapeHtml(t.accountSubtitle)}</p>
        <div class="profile-head">
          <div class="avatar">${avatarInner}</div>
          <div class="profile-info">
            <p class="profile-name">${escapeHtml(user.displayName)}</p>
            ${user.email ? `<p class="profile-email">${escapeHtml(user.email)}</p>` : ""}
            ${renderProviderPills(user.providers)}
          </div>
        </div>
        <div class="stack">
          <a class="btn btn-primary" href="/device?lang=${escapeHtml(lang)}">${escapeHtml(t.deviceLinkBtn)}</a>
          <form method="post" action="/account/logout">
            <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
            <input type="hidden" name="lang" value="${escapeHtml(lang)}">
            <button class="btn" type="submit">${escapeHtml(t.signOutBtn)}</button>
          </form>
        </div>
        <div class="divider"></div>
        <div class="danger-zone">
          <h2 class="section-title">${escapeHtml(t.dangerTitle)}</h2>
          <p class="work-sub">${escapeHtml(t.dangerDesc)}</p>
          ${dangerBlock}
        </div>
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
        <div class="status-badge status-badge-success">${ICONS.checkCircle}</div>
        <h1 class="work-title">${escapeHtml(t.deletedTitle)}</h1>
        <p class="work-sub">${escapeHtml(t.deletedBody)}</p>
        <a class="btn btn-primary" href="/login?lang=${escapeHtml(lang)}">${escapeHtml(t.backToLogin)}</a>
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
        <div class="status-badge status-badge-danger">${ICONS.alertCircle}</div>
        <h1 class="work-title">${escapeHtml(title)}</h1>
        <p class="work-sub">${escapeHtml(body)}</p>
        <a class="btn btn-primary" href="${escapeHtml(backHref)}">${escapeHtml(t.backToLogin)}</a>
      `,
    }),
  );
}
