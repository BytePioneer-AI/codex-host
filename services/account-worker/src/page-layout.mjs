export const COPY = {
  en: {
    brand: "CodexHost Account",
    langSwitch: "中文",
    langTarget: "zh",
    loginTitle: "Sign in to CodexHost",
    loginSubtitle:
      "Sign in to sync roles, preferences, and skills across devices. Local usage never requires an account.",
    continueGithub: "Continue with GitHub",
    continueApple: "Continue with Apple",
    continueGoogle: "Continue with Google",
    devSectionTitle: "Local Dev / E2E Test Sign-in",
    devEmailLabel: "Test Email",
    devNameLabel: "Display Name",
    devSignInBtn: "Quick Dev Login",
    privacyNote:
      "Chat history, source code, API keys, and E2EE relay keys are never uploaded to the cloud.",
    deviceTitle: "Authorize Device",
    deviceSubtitle: "Confirm that you want to sign in on this CodexHost device.",
    deviceCodeLabel: "Device Code",
    deviceCodePlaceholder: "ABCD-EFGH",
    deviceClientLabel: "Client",
    deviceAccountLabel: "Signed in as",
    deviceNeedLogin: "Sign in first to authorize this device.",
    deviceSignInBtn: "Sign in to continue",
    deviceLookupBtn: "Check Code",
    deviceApproveBtn: "Authorize Device",
    deviceDenyBtn: "Deny",
    deviceNotFound: "This device code was not found or has expired.",
    deviceApprovedTitle: "Device Authorized",
    deviceApprovedBody: "You can return to CodexHost and close this browser tab.",
    deviceDeniedTitle: "Authorization Denied",
    deviceDeniedBody: "The device login request was rejected.",
    accountTitle: "Account & Sync",
    accountSubtitle: "Manage your sign-in providers, cloud sync storage, and account deletion.",
    signedInAs: "Signed in as",
    providersLabel: "Linked Sign-in Methods",
    syncUsageLabel: "Cloud Sync Storage",
    deviceLinkBtn: "Authorize a Device",
    signOutBtn: "Sign Out",
    dangerTitle: "Delete Account",
    dangerDesc:
      "Permanently delete your CodexHost account, linked sign-in methods, active sessions, and all cloud-synced objects.",
    deleteStartBtn: "Delete Account",
    deleteConfirmPrompt:
      "This action cannot be undone. All cloud sync objects and sessions will be permanently removed.",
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
    backToLogin: "Back to Sign in",
    backToAccount: "Back to Account",
  },
  zh: {
    brand: "CodexHost 账号",
    langSwitch: "English",
    langTarget: "en",
    loginTitle: "登录 CodexHost",
    loginSubtitle:
      "登录后可在多设备间同步自定义角色、界面偏好与纯文本 Skill；不登录也可完整使用全部本地功能。",
    continueGithub: "使用 GitHub 登录",
    continueApple: "使用 Apple 登录",
    continueGoogle: "使用 Google 登录",
    devSectionTitle: "本地开发 / E2E 测试快捷登录",
    devEmailLabel: "测试邮箱",
    devNameLabel: "显示名称",
    devSignInBtn: "测试账号快捷登录",
    privacyNote: "云端绝不存储聊天记录、本地代码、API Key 或端到端连接密钥。",
    deviceTitle: "设备授权确认",
    deviceSubtitle: "请确认是否授权以下 CodexHost 设备登录您的账号。",
    deviceCodeLabel: "设备码",
    deviceCodePlaceholder: "ABCD-EFGH",
    deviceClientLabel: "请求设备",
    deviceAccountLabel: "当前账号",
    deviceNeedLogin: "请先登录账号，再完成此设备授权。",
    deviceSignInBtn: "前往登录并授权",
    deviceLookupBtn: "查询设备码",
    deviceApproveBtn: "确认授权此设备",
    deviceDenyBtn: "拒绝",
    deviceNotFound: "未找到该设备码，或设备码已过期 / 已处理。",
    deviceApprovedTitle: "设备已授权",
    deviceApprovedBody: "授权已完成，您可以关闭此页面并返回 CodexHost。",
    deviceDeniedTitle: "已拒绝授权",
    deviceDeniedBody: "您已拒绝该设备的登录请求。",
    accountTitle: "账号与云同步",
    accountSubtitle: "管理已绑定的登录方式、云同步存储空间以及账号注销。",
    signedInAs: "当前登录账号",
    providersLabel: "已绑定登录源",
    syncUsageLabel: "云端配置同步用量",
    deviceLinkBtn: "授权新设备",
    signOutBtn: "退出登录",
    dangerTitle: "注销账号",
    dangerDesc: "永久删除您的 CodexHost 账号、登录绑定、全部活跃会话及云端同步的配置与头像。",
    deleteStartBtn: "注销账号",
    deleteConfirmPrompt: "此操作不可恢复，将立即清空所有云端配置与账号数据。",
    deleteConfirmBtn: "确认永久注销",
    deleteCancelBtn: "取消",
    deletedTitle: "账号已注销",
    deletedBody: "您的账号及全部云端同步数据已永久删除。",
    oauth_unavailable_title: "登录方式暂不可用",
    oauth_unavailable_body: "当前服务器尚未配置该 OAuth 登录方式。",
    oauth_failed_title: "登录失败",
    oauth_failed_body: "无法完成第三方身份验证，请返回重试。",
    oauth_state_invalid_title: "安全校验未通过",
    oauth_state_invalid_body: "登录状态校验失败或已过期，请重新发起登录。",
    backToLogin: "返回登录页",
    backToAccount: "返回账号页",
  },
};

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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
  <title>${escapeHtml(title)} — ${escapeHtml(t.brand)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-subtle: #f1f3f5;
      --text: #111418;
      --muted: #5c6470;
      --border: #dfe3e8;
      --accent: #0d6efd;
      --accent-text: #ffffff;
      --danger: #d93025;
      --danger-bg: #fdecea;
      --success: #188038;
      --success-bg: #e6f4ea;
      --radius: 12px;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1014;
        --surface: #161b22;
        --surface-subtle: #1f2630;
        --text: #f0f3f6;
        --muted: #9aa4b2;
        --border: #2b333e;
        --accent: #4d9cff;
        --accent-text: #08121f;
        --danger: #ff6b63;
        --danger-bg: #361818;
        --success: #46c96c;
        --success-bg: #132c1b;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
      line-height: 1.5;
    }
    .shell { width: 100%; max-width: 440px; }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 14px;
      font-size: 13px;
      color: var(--muted);
    }
    .brand { font-weight: 600; color: var(--text); }
    .lang-link {
      color: var(--muted);
      text-decoration: none;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 24px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; }
    p.sub { margin: 0 0 20px; font-size: 14px; color: var(--muted); }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 42px;
      padding: 10px 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 14px;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
    }
    .btn:hover { background: var(--surface-subtle); }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-text);
    }
    .btn-primary:hover { opacity: 0.92; background: var(--accent); }
    .btn-danger {
      background: var(--danger);
      border-color: var(--danger);
      color: #ffffff;
    }
    .btn-danger:hover { opacity: 0.92; background: var(--danger); }
    .divider { margin: 18px 0; border-top: 1px solid var(--border); }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 4px; }
    input[type="text"], input[type="email"] {
      width: 100%;
      min-height: 40px;
      padding: 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
    }
    .code-badge {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 24px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-align: center;
      padding: 12px;
      border-radius: 8px;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      margin-bottom: 16px;
    }
    .meta {
      background: var(--surface-subtle);
      border-radius: 8px;
      padding: 12px 14px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    .meta-row { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; }
    .meta-key { color: var(--muted); }
    .meta-val { font-weight: 500; text-align: right; word-break: break-word; }
    .alert { border-radius: 8px; padding: 12px 14px; font-size: 13px; margin-bottom: 16px; }
    .alert-danger { background: var(--danger-bg); color: var(--danger); }
    .alert-success { background: var(--success-bg); color: var(--success); }
    .note { margin: 16px 0 0; font-size: 12px; color: var(--muted); }
  </style>
</head>
<body>
  <main class="shell">
    <header class="topbar">
      <span class="brand">${escapeHtml(t.brand)}</span>
      <a class="lang-link" href="${escapeHtml(switchHref)}">${escapeHtml(t.langSwitch)}</a>
    </header>
    <section class="card">
      ${bodyHtml}
    </section>
  </main>
</body>
</html>`;
}
