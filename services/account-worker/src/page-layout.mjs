export const ASSETS = {
  icon: "https://dl.chost.dev/assets/codexhost-icon.png",
  artDay: "https://dl.chost.dev/assets/nordic-cove-day.jpg",
  artNight: "https://dl.chost.dev/assets/nordic-cove-night.jpg",
};

export const COPY = {
  en: {
    brand: "CodexHost",
    langSwitch: "中文",
    langTarget: "zh",
    artAriaLabel: "CodexHost Editorial Canvas",
    editorialQuoteLine1: "Code stays local.",
    editorialQuoteLine2: "Control crosses boundaries.",
    editorialLead:
      "Run multiple coding agents inside one local desktop host, and take over securely from phone or browser over end-to-end encrypted channels.",
    loginTitle: "Sign in to CodexHost",
    loginSubtitle:
      "Authenticate with any trusted provider below. Your account is provisioned automatically—no separate password to manage.",
    continueGithub: "Continue with GitHub",
    continueGoogle: "Continue with Google",
    continueApple: "Continue with Apple",
    capLocal: "Transcripts, repositories, and API keys stay strictly on your machine.",
    capSync: "Enables automatic device pairing, config roaming, and mobile relay.",
    localDisclaimer:
      "Single-machine local usage never requires sign-in; all core host features remain unrestricted.",
    devSectionTitle: "Local Dev / E2E Test Sign-in",
    devEmailLabel: "Test Email",
    devNameLabel: "Display Name",
    devSignInBtn: "Quick Dev Login",
    deviceTitle: "Authorize Device",
    deviceSubtitle: "Verify that the code below matches the one shown in your CodexHost client.",
    deviceCodeLabel: "Device Code",
    deviceCodePlaceholder: "ABCD-EFGH",
    deviceClientLabel: "Client",
    deviceAccountLabel: "Account",
    deviceNeedLogin: "Sign in first to authorize this device.",
    deviceSignInBtn: "Sign in to continue",
    deviceLookupBtn: "Continue",
    deviceApproveBtn: "Authorize Device",
    deviceDenyBtn: "Deny",
    deviceNotFound: "This device code was not found or has expired.",
    deviceApprovedTitle: "Device Authorized",
    deviceApprovedBody: "Authorization succeeded. You can close this tab and return to CodexHost.",
    deviceDeniedTitle: "Authorization Denied",
    deviceDeniedBody: "The device sign-in request was rejected.",
    accountTitle: "Account",
    accountSubtitle:
      "Manage linked identity providers, device authorization, and account security.",
    signedInAs: "Signed in as",
    providersLabel: "Linked providers",
    deviceLinkBtn: "Authorize a Device",
    signOutBtn: "Sign Out",
    dangerTitle: "Delete Account",
    dangerDesc:
      "Permanently delete your account, linked providers, active sessions, and cloud-synced settings.",
    deleteStartBtn: "Delete Account",
    deleteConfirmPrompt:
      "This cannot be undone. All cloud-synced settings and sessions will be permanently removed.",
    deleteConfirmBtn: "Confirm Permanent Deletion",
    deleteCancelBtn: "Cancel",
    deletedTitle: "Account Deleted",
    deletedBody: "Your account and all cloud-synced data have been permanently deleted.",
    oauth_unavailable_title: "Sign-in Method Unavailable",
    oauth_unavailable_body: "This OAuth provider is not configured on this server.",
    oauth_failed_title: "Sign-in Failed",
    oauth_failed_body: "Could not complete sign-in with the identity provider. Please try again.",
    oauth_state_invalid_title: "Session Verification Failed",
    oauth_state_invalid_body:
      "The OAuth state check failed or expired. Please start sign-in again.",
    account_disabled_title: "Account Disabled",
    account_disabled_body:
      "This account has been disabled by an administrator and can no longer sign in.",
    backToLogin: "Back to Sign in",
    backToAccount: "Back to Account",
    footerHome: "chost.dev",
    footerPrivacy: "Privacy",
    footerGithub: "GitHub",
    footerAriaLabel: "Footer links",
  },
  zh: {
    brand: "CodexHost",
    langSwitch: "English",
    langTarget: "en",
    artAriaLabel: "CodexHost 视觉导语",
    editorialQuoteLine1: "代码留在本机，",
    editorialQuoteLine2: "连接跨过边界。",
    editorialLead:
      "在一个本地桌面宿主里并行驱动多个 Agent，通过端到端加密通道随时从手机与浏览器安全接管。",
    loginTitle: "登录 CodexHost",
    loginSubtitle:
      "通过下方任一身份提供商验证即可接入账号，首次认证自动完成建档，无需维护独立密码。",
    continueGithub: "使用 GitHub 登录",
    continueGoogle: "使用 Google 登录",
    continueApple: "使用 Apple 登录",
    capLocal: "对话记录、源码目录与 API 密钥仅留本机，永不上传。",
    capSync: "账号用于多机自动配对、配置漫游与移动端加密直连。",
    localDisclaimer: "单机本地运行可随时跳过登录，核心宿主功能不受限制。",
    devSectionTitle: "本地开发 / E2E 测试快捷登录",
    devEmailLabel: "测试邮箱",
    devNameLabel: "显示名称",
    devSignInBtn: "测试账号快捷登录",
    deviceTitle: "确认授权这台设备",
    deviceSubtitle: "请核对下方授权码与 CodexHost 客户端显示的一致。",
    deviceCodeLabel: "设备授权码",
    deviceCodePlaceholder: "ABCD-EFGH",
    deviceClientLabel: "请求设备",
    deviceAccountLabel: "当前账号",
    deviceNeedLogin: "请先完成账号登录，再确认此设备授权。",
    deviceSignInBtn: "前往登录并授权",
    deviceLookupBtn: "继续",
    deviceApproveBtn: "确认授权此设备",
    deviceDenyBtn: "拒绝",
    deviceNotFound: "未找到该设备码，或设备码已过期 / 已处理。",
    deviceApprovedTitle: "设备已授权",
    deviceApprovedBody: "授权已完成，现在可以关闭此页面并返回 CodexHost。",
    deviceDeniedTitle: "已拒绝授权",
    deviceDeniedBody: "已拒绝该设备的登录请求。",
    accountTitle: "账号管理",
    accountSubtitle: "管理已绑定的身份提供商、设备授权与账号安全。",
    signedInAs: "当前登录账号",
    providersLabel: "已绑定登录方式",
    deviceLinkBtn: "授权新设备",
    signOutBtn: "退出登录",
    dangerTitle: "注销账号",
    dangerDesc: "永久删除账号、身份绑定、全部活跃会话及云端同步的配置。",
    deleteStartBtn: "注销账号",
    deleteConfirmPrompt: "此操作不可恢复，将立即清空所有云端配置与活跃会话。",
    deleteConfirmBtn: "确认永久注销",
    deleteCancelBtn: "取消",
    deletedTitle: "账号已注销",
    deletedBody: "你的账号及全部云端同步数据已永久删除。",
    oauth_unavailable_title: "登录方式暂不可用",
    oauth_unavailable_body: "当前服务器尚未配置该 OAuth 登录方式。",
    oauth_failed_title: "登录失败",
    oauth_failed_body: "无法完成第三方身份验证，请返回重试。",
    oauth_state_invalid_title: "安全校验未通过",
    oauth_state_invalid_body: "登录状态校验失败或已过期，请重新发起登录。",
    account_disabled_title: "账号已被停用",
    account_disabled_body: "该账号已被管理员停用，暂时无法登录或授权设备。",
    backToLogin: "返回登录页",
    backToAccount: "返回账号页",
    footerHome: "chost.dev",
    footerPrivacy: "隐私说明",
    footerGithub: "GitHub",
    footerAriaLabel: "页脚链接",
  },
};

export const ICONS = {
  github: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/></svg>`,
  apple: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.365 12.695c-.022-2.297 1.874-3.403 1.96-3.457-1.069-1.563-2.732-1.777-3.322-1.801-1.412-.144-2.76.832-3.478.832-.717 0-1.827-.811-3.005-.789-1.546.023-2.971.9-3.767 2.284-1.606 2.787-.41 6.914 1.154 9.174.765 1.106 1.676 2.349 2.874 2.305 1.154-.046 1.59-.746 2.986-.746 1.396 0 1.787.746 3.005.723 1.242-.023 2.029-1.129 2.789-2.238.88-1.285 1.243-2.531 1.264-2.596-.028-.012-2.427-.931-2.46-3.691ZM14.076 5.915c.636-.771 1.064-1.842.947-2.915-.916.037-2.025.61-2.681 1.38-.588.68-1.104 1.771-.965 2.819 1.022.079 2.063-.513 2.699-1.284Z"/></svg>`,
  google: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.805 12.23c0-.68-.06-1.364-.188-2.03H12.2v3.847h5.394a4.614 4.614 0 0 1-2.001 3.028v2.517h3.237c1.895-1.745 2.975-4.316 2.975-7.362Z"/><path fill="#34A853" d="M12.2 22c2.7 0 4.968-.895 6.625-2.426l-3.237-2.517c-.897.602-2.044.956-3.388.956-2.605 0-4.812-1.758-5.6-4.122H3.255v2.596A10.002 10.002 0 0 0 12.2 22Z"/><path fill="#FBBC05" d="M6.6 13.891a6.012 6.012 0 0 1 0-3.782V7.513H3.255a10.002 10.002 0 0 0 0 8.974L6.6 13.891Z"/><path fill="#EA4335" d="M12.2 5.987c1.469 0 2.787.505 3.825 1.497l2.868-2.868C17.162 2.999 14.896 2 12.2 2a10.002 10.002 0 0 0-8.945 5.513L6.6 10.109c.788-2.364 2.995-4.122 5.6-4.122Z"/></svg>`,
  devices: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="11" height="8.5" rx="1.6"/><path d="M1.5 14.75h10"/><rect x="13" y="7.5" width="4.75" height="8.5" rx="1.2"/></svg>`,
  shield: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2.5L4 5v4.6c0 3.7 2.55 6.95 6 7.9 3.45-.95 6-4.2 6-7.9V5l-6-2.5Z"/><path d="M7.6 10.1l1.6 1.6 3.3-3.4"/></svg>`,
  checkCircle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M8.5 12.3l2.3 2.3 4.8-5"/></svg>`,
  alertCircle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M12 8v4.75"/><circle cx="12" cy="16" r=".8" fill="currentColor" stroke="none"/></svg>`,
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildLangSwitchHref(url, targetLang) {
  const copy = new URL(url.toString());
  copy.searchParams.set("lang", targetLang);
  return `${copy.pathname}${copy.search}`;
}

export function layoutHtml({ lang, title, switchHref, bodyHtml }) {
  const t = COPY[lang] || COPY.en;
  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" type="image/png" href="${ASSETS.icon}">
  <link rel="apple-touch-icon" href="${ASSETS.icon}">
  <title>${escapeHtml(title)} — ${escapeHtml(t.brand)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --canvas-bg: #ffffff;
      --surface-subtle: #f5f7f8;
      --control-bg: #ffffff;
      --control-hover: #f5f7f9;
      --control-active: #eef1f4;
      --ink-primary: #111418;
      --ink-secondary: #535d6a;
      --ink-muted: #7b8694;
      --line-seam: #e4e8ec;
      --line-control: rgba(17, 20, 24, 0.14);
      --line-control-hover: rgba(17, 20, 24, 0.26);
      --btn-primary-bg: #14181f;
      --btn-primary-hover: #242a34;
      --btn-primary-ink: #ffffff;
      --accent: #245d63;
      --accent-soft: rgba(36, 93, 99, 0.08);
      --accent-border: rgba(36, 93, 99, 0.24);
      --danger: #c83e49;
      --danger-hover: #b2323d;
      --danger-soft: rgba(200, 62, 73, 0.08);
      --danger-border: rgba(200, 62, 73, 0.24);
      --success: #18794e;
      --success-soft: rgba(24, 121, 78, 0.085);
      --success-border: rgba(24, 121, 78, 0.22);
      --focus-ring: 0 0 0 3px rgba(36, 93, 99, 0.22);

      --art-img: url("${ASSETS.artDay}");
      --art-fallback: #cfdce0;
      --art-scrim-top: linear-gradient(180deg, rgba(16, 28, 34, 0.42) 0%, rgba(16, 28, 34, 0.12) 48%, rgba(16, 28, 34, 0) 100%);
      --art-scrim-bottom: linear-gradient(0deg, rgba(12, 22, 27, 0.84) 0%, rgba(12, 22, 27, 0.48) 46%, rgba(12, 22, 27, 0.08) 80%, rgba(12, 22, 27, 0) 100%);
      --art-ink: #f6f9fa;
      --art-ink-soft: rgba(240, 246, 248, 0.84);
      --art-ink-muted: rgba(232, 241, 244, 0.72);
      --art-rule: rgba(255, 255, 255, 0.22);
      --art-dot: #7ce3d1;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --canvas-bg: #0d1014;
        --surface-subtle: #141920;
        --control-bg: #151a22;
        --control-hover: #1c222d;
        --control-active: #222936;
        --ink-primary: #f2f5f8;
        --ink-secondary: #929dac;
        --ink-muted: #697484;
        --line-seam: #1e2530;
        --line-control: rgba(255, 255, 255, 0.12);
        --line-control-hover: rgba(255, 255, 255, 0.22);
        --btn-primary-bg: #f1f4f8;
        --btn-primary-hover: #dfe5ee;
        --btn-primary-ink: #0d1014;
        --accent: #56c2b2;
        --accent-soft: rgba(86, 194, 178, 0.13);
        --accent-border: rgba(86, 194, 178, 0.34);
        --danger: #f06d77;
        --danger-hover: #dc5863;
        --danger-soft: rgba(240, 109, 119, 0.12);
        --danger-border: rgba(240, 109, 119, 0.28);
        --success: #45c486;
        --success-soft: rgba(69, 196, 134, 0.12);
        --success-border: rgba(69, 196, 134, 0.28);
        --focus-ring: 0 0 0 3px rgba(86, 194, 178, 0.28);

        --art-img: url("${ASSETS.artNight}");
        --art-fallback: #0b141e;
        --art-scrim-top: linear-gradient(180deg, rgba(6, 12, 18, 0.44) 0%, rgba(6, 12, 18, 0.1) 50%, rgba(6, 12, 18, 0) 100%);
        --art-scrim-bottom: linear-gradient(0deg, rgba(6, 11, 17, 0.86) 0%, rgba(6, 11, 17, 0.46) 46%, rgba(6, 11, 17, 0.08) 78%, rgba(6, 11, 17, 0) 100%);
        --art-ink: #f3f7fa;
        --art-ink-soft: rgba(226, 236, 243, 0.82);
        --art-ink-muted: rgba(196, 212, 224, 0.72);
        --art-rule: rgba(255, 255, 255, 0.16);
        --art-dot: #6fe0cd;
      }
    }

    *, *::before, *::after { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; }

    body {
      min-height: 100dvh;
      background: var(--canvas-bg);
      color: var(--ink-primary);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
      line-height: 1.5;
      overflow-x: hidden;
    }

    .split-shell {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      min-height: 100dvh;
      width: 100%;
    }

    /* Left half: Full-bleed architectural art canvas */
    .art-pane {
      position: relative;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 36px 44px 40px;
      background-color: var(--art-fallback);
      background-image: var(--art-img);
      background-size: cover;
      background-position: 86% 56%;
      background-repeat: no-repeat;
      border-right: 1px solid var(--line-seam);
      overflow: hidden;
    }

    .art-pane::before,
    .art-pane::after {
      content: "";
      position: absolute;
      left: 0;
      right: 0;
      pointer-events: none;
      z-index: 1;
    }

    .art-pane::before {
      top: 0;
      height: 160px;
      background: var(--art-scrim-top);
    }

    .art-pane::after {
      bottom: 0;
      height: 360px;
      background: var(--art-scrim-bottom);
    }

    .art-top,
    .art-bottom {
      position: relative;
      z-index: 2;
    }

    .brand {
      display: inline-flex;
      align-items: center;
      gap: 11px;
      text-decoration: none;
      color: var(--art-ink);
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.02em;
      text-shadow: 0 1px 10px rgba(0, 0, 0, 0.28);
    }

    .brand-logo {
      width: 30px;
      height: 30px;
      border-radius: 8px;
      display: block;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.14);
    }

    .art-bottom {
      max-width: 440px;
      animation: paneReveal 420ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }

    .editorial-quote {
      margin: 0 0 12px;
      font-family: "New York", "Songti SC", "STSong", "Noto Serif CJK SC", Georgia, serif;
      font-size: clamp(26px, 2.5vw, 34px);
      font-weight: 500;
      line-height: 1.28;
      letter-spacing: -0.015em;
      color: var(--art-ink);
      text-shadow: 0 2px 18px rgba(0, 0, 0, 0.34);
    }

    .editorial-lead {
      margin: 0 0 24px;
      font-size: 14px;
      line-height: 1.65;
      color: var(--art-ink-soft);
      max-width: 38ch;
      text-shadow: 0 1px 10px rgba(0, 0, 0, 0.28);
    }

    .art-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding-top: 16px;
      border-top: 1px solid var(--art-rule);
      font-size: 12.5px;
      color: var(--art-ink-muted);
    }

    .signal-tag {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      font-size: 12px;
      letter-spacing: 0.01em;
      color: var(--art-ink);
    }

    .signal-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: var(--art-dot);
      box-shadow: 0 0 8px rgba(124, 227, 209, 0.65);
      flex: none;
    }

    .art-lang-mobile { display: none; }

    /* Right half: Pure distraction-free workbench */
    .work-pane {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      padding: 32px 48px 34px;
      background: var(--canvas-bg);
      min-width: 0;
    }

    .work-top {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      min-height: 32px;
    }

    .lang-link {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 11px;
      border-radius: 8px;
      border: 1px solid var(--line-control);
      background: transparent;
      color: var(--ink-secondary);
      font-size: 12.5px;
      font-weight: 500;
      text-decoration: none;
      transition: color 140ms ease, background-color 140ms ease, border-color 140ms ease;
    }

    .lang-link:hover {
      color: var(--ink-primary);
      background: var(--surface-subtle);
      border-color: var(--line-control-hover);
    }

    .work-center {
      width: 100%;
      max-width: 368px;
      margin: auto;
      padding: 28px 0;
    }

    .status-badge {
      width: 42px;
      height: 42px;
      border-radius: 11px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 16px;
    }
    .status-badge svg { width: 22px; height: 22px; }
    .status-badge-success {
      background: var(--success-soft);
      color: var(--success);
      border: 1px solid var(--success-border);
    }
    .status-badge-danger {
      background: var(--danger-soft);
      color: var(--danger);
      border: 1px solid var(--danger-border);
    }

    .work-title {
      margin: 0 0 8px;
      font-size: 25px;
      font-weight: 650;
      line-height: 1.24;
      letter-spacing: -0.028em;
      color: var(--ink-primary);
    }

    .section-title {
      margin: 0 0 4px;
      font-size: 13.5px;
      font-weight: 600;
      color: var(--ink-primary);
    }

    .work-sub {
      margin: 0 0 26px;
      font-size: 14px;
      line-height: 1.6;
      color: var(--ink-secondary);
    }

    .oauth-stack,
    .stack {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      width: 100%;
      min-height: 46px;
      padding: 10px 16px;
      border-radius: 10px;
      border: 1px solid var(--line-control);
      background: var(--control-bg);
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 14px;
      font-weight: 550;
      letter-spacing: -0.01em;
      text-decoration: none;
      cursor: pointer;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
      transition: background-color 140ms ease, border-color 140ms ease, transform 90ms ease;
    }

    .btn:hover {
      background: var(--control-hover);
      border-color: var(--line-control-hover);
    }

    .btn:active {
      background: var(--control-active);
      transform: scale(0.992);
    }

    .btn:focus-visible,
    input:focus-visible,
    .lang-link:focus-visible,
    .foot-link:focus-visible {
      outline: none;
      box-shadow: var(--focus-ring);
    }

    .btn-primary {
      background: var(--btn-primary-bg);
      border-color: transparent;
      color: var(--btn-primary-ink);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
    }

    .btn-primary:hover,
    .btn-primary:active {
      background: var(--btn-primary-hover);
      border-color: transparent;
    }

    .btn-danger {
      background: var(--danger);
      border-color: transparent;
      color: #ffffff;
    }
    .btn-danger:hover,
    .btn-danger:active {
      background: var(--danger-hover);
      border-color: transparent;
    }

    .btn-danger-outline {
      background: transparent;
      border-color: var(--danger-border);
      color: var(--danger);
      box-shadow: none;
      min-height: 40px;
      font-size: 13px;
    }
    .btn-danger-outline:hover {
      background: var(--danger-soft);
      border-color: var(--danger);
    }

    .btn-ghost {
      background: var(--surface-subtle);
      border-color: transparent;
      color: var(--ink-secondary);
      box-shadow: none;
    }
    .btn-ghost:hover {
      background: var(--control-hover);
      color: var(--ink-primary);
    }

    .btn-icon {
      width: 18px;
      height: 18px;
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .btn-icon svg { width: 100%; height: 100%; display: block; }

    .divider {
      margin: 24px 0;
      border-top: 1px solid var(--line-seam);
    }

    .field { display: flex; flex-direction: column; gap: 6px; }
    label {
      display: block;
      font-size: 12.5px;
      font-weight: 600;
      color: var(--ink-secondary);
    }
    input[type="text"],
    input[type="email"] {
      width: 100%;
      min-height: 44px;
      padding: 10px 13px;
      border-radius: 10px;
      border: 1px solid var(--line-control);
      background: var(--control-bg);
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 14.5px;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    input[type="text"]:focus,
    input[type="email"]:focus { border-color: var(--accent); }

    .input-code {
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      font-size: 18px !important;
      letter-spacing: 0.14em;
      text-align: center;
      text-transform: uppercase;
      font-variant-numeric: tabular-nums;
    }

    .code-badge {
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      font-size: 25px;
      font-weight: 700;
      letter-spacing: 0.15em;
      font-variant-numeric: tabular-nums;
      text-align: center;
      padding: 15px 14px;
      border-radius: 10px;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px dashed var(--accent-border);
      margin-bottom: 18px;
      user-select: all;
    }

    .profile-head {
      display: flex;
      align-items: center;
      gap: 13px;
      padding: 13px 14px;
      border-radius: 11px;
      background: var(--surface-subtle);
      border: 1px solid var(--line-seam);
      margin-bottom: 18px;
    }
    .avatar {
      width: 44px;
      height: 44px;
      border-radius: 999px;
      flex: none;
      overflow: hidden;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: linear-gradient(135deg, #245d63, #173d42);
      color: #ffffff;
      font-size: 15px;
      font-weight: 650;
    }
    .avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .profile-info { min-width: 0; flex: 1; }
    .profile-name {
      margin: 0;
      font-size: 15px;
      font-weight: 650;
      line-height: 1.3;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .profile-email {
      margin: 2px 0 0;
      font-size: 12.5px;
      color: var(--ink-secondary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .provider-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 7px; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 9px;
      border-radius: 6px;
      background: var(--control-bg);
      border: 1px solid var(--line-control);
      font-size: 11.5px;
      font-weight: 550;
      color: var(--ink-secondary);
    }
    .pill svg { width: 12px; height: 12px; display: block; }

    .meta {
      background: var(--surface-subtle);
      border: 1px solid var(--line-seam);
      border-radius: 10px;
      padding: 11px 14px;
      font-size: 13px;
      margin-bottom: 18px;
    }
    .meta-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 0; }
    .meta-row + .meta-row { border-top: 1px solid var(--line-seam); padding-top: 8px; margin-top: 4px; }
    .meta-key { color: var(--ink-secondary); flex: none; }
    .meta-val { font-weight: 550; text-align: right; word-break: break-word; display: inline-flex; align-items: center; gap: 6px; }
    .kind-tag {
      font-size: 10.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--control-bg);
      border: 1px solid var(--line-control);
      color: var(--ink-secondary);
    }

    .alert {
      border-radius: 10px;
      padding: 11px 14px;
      font-size: 13px;
      line-height: 1.5;
      margin-bottom: 18px;
      border: 1px solid transparent;
    }
    .alert-danger { background: var(--danger-soft); border-color: var(--danger-border); color: var(--danger); }
    .alert-success { background: var(--success-soft); border-color: var(--success-border); color: var(--success); }

    .capability-note {
      margin-top: 28px;
      padding-top: 22px;
      border-top: 1px solid var(--line-seam);
    }

    .capability-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 11px;
    }

    .capability-list li {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      font-size: 13px;
      line-height: 1.5;
      color: var(--ink-secondary);
    }

    .cap-icon {
      width: 15px;
      height: 15px;
      margin-top: 2px;
      flex: none;
      color: var(--accent);
    }
    .cap-icon svg { width: 100%; height: 100%; display: block; }

    .local-disclaimer {
      margin: 18px 0 0;
      font-size: 12.5px;
      line-height: 1.55;
      color: var(--ink-muted);
    }

    .danger-zone .work-sub { font-size: 12.5px; margin-bottom: 12px; }

    .work-foot {
      width: 100%;
      max-width: 368px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      font-size: 12.5px;
      color: var(--ink-muted);
    }

    .foot-links {
      display: inline-flex;
      align-items: center;
      gap: 18px;
      flex-wrap: wrap;
    }

    .foot-link {
      color: var(--ink-muted);
      text-decoration: none;
      transition: color 140ms ease;
    }
    .foot-link:hover { color: var(--ink-primary); }

    @keyframes paneReveal {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }

    @media (max-width: 860px) {
      .split-shell {
        grid-template-columns: 1fr;
        grid-template-rows: auto 1fr;
      }

      .art-pane {
        min-height: 212px;
        padding: 18px 20px 20px;
        border-right: none;
        border-bottom: 1px solid var(--line-seam);
        background-position: 82% 62%;
      }

      .art-pane::before { height: 96px; }
      .art-pane::after { height: 168px; }

      .art-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
      }

      .art-lang-mobile {
        display: inline-flex;
        align-items: center;
        padding: 5px 10px;
        border-radius: 8px;
        border: 1px solid rgba(255, 255, 255, 0.28);
        background: rgba(14, 24, 30, 0.34);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        color: #f6f9fa;
        font-size: 12px;
        font-weight: 500;
        text-decoration: none;
      }

      .editorial-quote { font-size: 21px; margin-bottom: 6px; }
      .editorial-lead { display: none; }
      .art-meta { padding-top: 10px; font-size: 11.5px; }

      .work-pane { padding: 24px 20px 26px; }
      .work-top { display: none; }
      .work-center { margin: 0 auto; padding: 0 0 24px; max-width: 100%; }
      .work-title { font-size: 22px; }
      .work-sub { margin-bottom: 22px; font-size: 13.5px; }
      .work-foot { max-width: 100%; padding-top: 16px; border-top: 1px solid var(--line-seam); }
      input[type="text"], input[type="email"] { font-size: 16px; }
    }

    @media (prefers-reduced-motion: reduce) {
      .art-bottom { animation: none; }
      .btn, .lang-link, .foot-link { transition: none; }
    }
  </style>
</head>
<body>
  <div class="split-shell">
    <section class="art-pane" aria-label="${escapeHtml(t.artAriaLabel)}">
      <div class="art-top">
        <a class="brand" href="https://chost.dev" rel="noopener">
          <img class="brand-logo" src="${ASSETS.icon}" alt="CodexHost">
          <span>${escapeHtml(t.brand)}</span>
        </a>
        <a class="art-lang-mobile" href="${escapeHtml(switchHref)}" lang="${escapeHtml(t.langTarget)}">${escapeHtml(t.langSwitch)}</a>
      </div>

      <div class="art-bottom">
        <p class="editorial-quote">${escapeHtml(t.editorialQuoteLine1)}<br>${escapeHtml(t.editorialQuoteLine2)}</p>
        <p class="editorial-lead">${escapeHtml(t.editorialLead)}</p>
        <div class="art-meta">
          <span class="signal-tag"><span class="signal-dot" aria-hidden="true"></span>Local-first · E2EE</span>
          <span>account.chost.dev</span>
        </div>
      </div>
    </section>

    <main class="work-pane">
      <header class="work-top">
        <a class="lang-link" href="${escapeHtml(switchHref)}" lang="${escapeHtml(t.langTarget)}">${escapeHtml(t.langSwitch)}</a>
      </header>

      <section class="work-center">
        ${bodyHtml}
      </section>

      <footer class="work-foot">
        <nav class="foot-links" aria-label="${escapeHtml(t.footerAriaLabel)}">
          <a class="foot-link" href="https://chost.dev" rel="noopener">${escapeHtml(t.footerHome)}</a>
          <a class="foot-link" href="https://github.com/BytePioneer-AI/codex-host/blob/main/docs/PRIVACY.md" rel="noopener">${escapeHtml(t.footerPrivacy)}</a>
          <a class="foot-link" href="https://github.com/BytePioneer-AI/codex-host" rel="noopener">${escapeHtml(t.footerGithub)}</a>
        </nav>
      </footer>
    </main>
  </div>
</body>
</html>`;
}
