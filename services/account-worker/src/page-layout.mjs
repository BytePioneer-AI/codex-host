export const ASSETS = {
  icon: "https://dl.chost.dev/assets/codexhost-icon.png",
  sceneDay: "https://dl.chost.dev/assets/nordic-cove-day.jpg",
  sceneNight: "https://dl.chost.dev/assets/nordic-cove-night.jpg",
  asideDay: "https://dl.chost.dev/assets/nordic-cove-day.jpg",
  asideNight: "https://dl.chost.dev/assets/nordic-cove-night.jpg",
};

export const COPY = {
  en: {
    brand: "CodexHost",
    langSwitch: "中文",
    langTarget: "zh",
    loginTitle: "Sign in to CodexHost",
    loginSubtitle: "First time? Signing in creates your account automatically—no password needed.",
    continueGithub: "Continue with GitHub",
    continueGoogle: "Continue with Google",
    continueApple: "Continue with Apple",
    devSectionTitle: "Local Dev / E2E Test Sign-in",
    devEmailLabel: "Test Email",
    devNameLabel: "Display Name",
    devSignInBtn: "Quick Dev Login",
    privacyNote: "Chat history, local code, and API keys stay strictly on your device.",
    asideLoginTitle: "What signing in unlocks",
    asideLoginItems: [
      { icon: "sync", text: "Sync roles, preferences, and skills across devices" },
      { icon: "devices", text: "Auto-discover & E2EE pair computers on the same account" },
      { icon: "relay", text: "Official multi-node relay from phone or browser" },
      { icon: "bell", text: "Push notifications & live progress on mobile" },
    ],
    asideLoginFoot: "Using CodexHost on one computer? No account needed.",
    asideDeviceTitle: "Zero-trust device sign-in",
    asideDeviceItems: [
      { icon: "shield", text: "Only confirm if you started this sign-in on your device" },
      { icon: "devices", text: "Revoke any device anytime from your account page" },
      { icon: "sync", text: "End-to-end relay keys never touch our servers" },
    ],
    asideDeviceFoot: "You can close this tab right after authorizing.",
    asideAccountTitle: "Local-first by design",
    asideAccountItems: [
      { icon: "shield", text: "Your conversations and source code never leave your machine" },
      { icon: "sync", text: "Cloud sync stores only lightweight settings and roles" },
      { icon: "devices", text: "Sign in on another Mac, PC, or phone to pair automatically" },
    ],
    asideAccountFoot: "Everything works locally even if you sign out.",
    deviceTitle: "Authorize Device",
    deviceSubtitle: "Confirm the code below matches the one shown in CodexHost.",
    deviceCodeLabel: "Device Code",
    deviceCodePlaceholder: "ABCD-EFGH",
    deviceClientLabel: "Device",
    deviceAccountLabel: "Account",
    deviceNeedLogin: "Sign in first to authorize this device.",
    deviceSignInBtn: "Sign in to continue",
    deviceLookupBtn: "Continue",
    deviceApproveBtn: "Authorize Device",
    deviceDenyBtn: "Deny",
    deviceNotFound: "This device code was not found or has expired.",
    deviceApprovedTitle: "Device Authorized",
    deviceApprovedBody: "You're all set. Return to CodexHost and close this browser tab.",
    deviceDeniedTitle: "Authorization Denied",
    deviceDeniedBody: "The device login request was rejected.",
    accountTitle: "Your Account",
    accountSubtitle: "Manage linked sign-in methods, devices, and account security.",
    signedInAs: "Signed in as",
    providersLabel: "Linked sign-in methods",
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
    backToLogin: "Back to Sign in",
    backToAccount: "Back to Account",
    footerHome: "chost.dev",
    footerPrivacy: "Privacy",
    footerGithub: "GitHub",
  },
  zh: {
    brand: "CodexHost",
    langSwitch: "English",
    langTarget: "en",
    loginTitle: "登录 CodexHost",
    loginSubtitle: "第一次用？登录时会自动创建账号，不用设密码。",
    continueGithub: "使用 GitHub 登录",
    continueGoogle: "使用 Google 登录",
    continueApple: "使用 Apple 登录",
    devSectionTitle: "本地开发 / E2E 测试快捷登录",
    devEmailLabel: "测试邮箱",
    devNameLabel: "显示名称",
    devSignInBtn: "测试账号快捷登录",
    privacyNote: "聊天记录、本地代码与 API Key 始终留在你的设备，绝不上传。",
    asideLoginTitle: "登录以后，多了这些",
    asideLoginItems: [
      { icon: "sync", text: "多设备同步角色、偏好与技能" },
      { icon: "devices", text: "同账号电脑自动发现与端到端配对" },
      { icon: "relay", text: "从手机和浏览器随时连回电脑" },
      { icon: "bell", text: "需要你处理时实时推送到手机" },
    ],
    asideLoginFoot: "只在自己电脑上用，不用登录。",
    asideDeviceTitle: "安全设备授权",
    asideDeviceItems: [
      { icon: "shield", text: "仅在你本人发起登录时点击确认授权" },
      { icon: "devices", text: "随时可在账号页撤销任意已登录设备" },
      { icon: "sync", text: "端到端连接密钥始终只保存在本地设备" },
    ],
    asideDeviceFoot: "授权完成后即可关闭此浏览器标签页。",
    asideAccountTitle: "本地优先，云端轻量",
    asideAccountItems: [
      { icon: "shield", text: "聊天记录、代码与密钥永远不会离开你的电脑" },
      { icon: "sync", text: "云端仅同步轻量配置、自定义角色与技能" },
      { icon: "devices", text: "在其他设备登录同一账号即可自动互联" },
    ],
    asideAccountFoot: "即使退出登录，本地功能也依然完整可用。",
    deviceTitle: "确认授权这台设备",
    deviceSubtitle: "请核对下方授权码与 CodexHost 客户端显示的一致。",
    deviceCodeLabel: "设备授权码",
    deviceCodePlaceholder: "ABCD-EFGH",
    deviceClientLabel: "请求设备",
    deviceAccountLabel: "当前账号",
    deviceNeedLogin: "请先登录账号，再完成此设备授权。",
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
    accountSubtitle: "管理已绑定的登录方式、设备授权与账号安全。",
    signedInAs: "当前登录账号",
    providersLabel: "已绑定登录方式",
    deviceLinkBtn: "授权新设备",
    signOutBtn: "退出登录",
    dangerTitle: "注销账号",
    dangerDesc: "永久删除账号、登录绑定、全部活跃会话及云端同步的配置。",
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
    backToLogin: "返回登录页",
    backToAccount: "返回账号页",
    footerHome: "chost.dev",
    footerPrivacy: "隐私政策",
    footerGithub: "GitHub",
  },
};

export const ICONS = {
  github: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/></svg>`,
  apple: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.365 12.695c-.022-2.297 1.874-3.403 1.96-3.457-1.069-1.563-2.732-1.777-3.322-1.801-1.412-.144-2.76.832-3.478.832-.717 0-1.827-.811-3.005-.789-1.546.023-2.971.9-3.767 2.284-1.606 2.787-.41 6.914 1.154 9.174.765 1.106 1.676 2.349 2.874 2.305 1.154-.046 1.59-.746 2.986-.746 1.396 0 1.787.746 3.005.723 1.242-.023 2.029-1.129 2.789-2.238.88-1.285 1.243-2.531 1.264-2.596-.028-.012-2.427-.931-2.46-3.691ZM14.076 5.915c.636-.771 1.064-1.842.947-2.915-.916.037-2.025.61-2.681 1.38-.588.68-1.104 1.771-.965 2.819 1.022.079 2.063-.513 2.699-1.284Z"/></svg>`,
  google: `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M21.805 12.23c0-.68-.06-1.364-.188-2.03H12.2v3.847h5.394a4.614 4.614 0 0 1-2.001 3.028v2.517h3.237c1.895-1.745 2.975-4.316 2.975-7.362Z"/><path fill="#34A853" d="M12.2 22c2.7 0 4.968-.895 6.625-2.426l-3.237-2.517c-.897.602-2.044.956-3.388.956-2.605 0-4.812-1.758-5.6-4.122H3.255v2.596A10.002 10.002 0 0 0 12.2 22Z"/><path fill="#FBBC05" d="M6.6 13.891a6.012 6.012 0 0 1 0-3.782V7.513H3.255a10.002 10.002 0 0 0 0 8.974L6.6 13.891Z"/><path fill="#EA4335" d="M12.2 5.987c1.469 0 2.787.505 3.825 1.497l2.868-2.868C17.162 2.999 14.896 2 12.2 2a10.002 10.002 0 0 0-8.945 5.513L6.6 10.109c.788-2.364 2.995-4.122 5.6-4.122Z"/></svg>`,
  sync: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.8 7.5A6.25 6.25 0 0 0 4.8 6.1M4.2 12.5a6.25 6.25 0 0 0 11 1.4"/><path d="M15.8 3.9v3.6h-3.6M4.2 16.1v-3.6h3.6"/></svg>`,
  devices: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="11" height="8.5" rx="1.6"/><path d="M1.5 14.75h10"/><rect x="13" y="7.5" width="4.75" height="8.5" rx="1.2"/></svg>`,
  relay: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="10" r="7.25"/><path d="M2.9 10h14.2M10 2.75c1.9 2 3 4.55 3 7.25s-1.1 5.25-3 7.25c-1.9-2-3-4.55-3-7.25s1.1-5.25 3-7.25Z"/></svg>`,
  bell: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3a4.5 4.5 0 0 0-4.5 4.5v2.6c0 .8-.35 1.55-.95 2.08l-.55.47h12l-.55-.47a2.8 2.8 0 0 1-.95-2.08V7.5A4.5 4.5 0 0 0 10 3Z"/><path d="M8.3 15.2a1.8 1.8 0 0 0 3.4 0"/></svg>`,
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

export function renderAsidePanel({ title, items, footnote }) {
  const listHtml = items
    .map(
      (item) =>
        `<li class="aside-item"><span class="aside-icon">${ICONS[item.icon] || ICONS.shield}</span><span>${escapeHtml(item.text)}</span></li>`,
    )
    .join("");
  return `
    <aside class="card-aside" aria-label="${escapeHtml(title)}">
      <div class="aside-content">
        <p class="aside-title">${escapeHtml(title)}</p>
        <ul class="aside-list">${listHtml}</ul>
        ${footnote ? `<p class="aside-foot">${escapeHtml(footnote)}</p>` : ""}
      </div>
    </aside>
  `;
}

export function layoutHtml({ lang, title, switchHref, bodyHtml, asideHtml = "" }) {
  const t = COPY[lang] || COPY.en;
  const hasSplit = Boolean(asideHtml);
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
      --scene-img: url("${ASSETS.sceneDay}");
      --aside-img: url("${ASSETS.asideDay}");
      --bg-fallback: #e9f2f4;
      --scene-veil: linear-gradient(180deg, rgba(242, 247, 248, 0.28) 0%, rgba(235, 243, 245, 0.16) 55%, rgba(226, 237, 239, 0.24) 100%);
      --card-bg: rgba(255, 255, 255, 0.96);
      --card-shadow:
        0 0 0 1px rgba(15, 23, 42, 0.06),
        0 24px 64px -20px rgba(15, 34, 46, 0.20),
        0 6px 20px -6px rgba(15, 34, 46, 0.08);
      --control-bg: #ffffff;
      --control-hover: #f6f8fa;
      --subtle-bg: #f4f6f8;
      --text-primary: #11161d;
      --text-secondary: #596372;
      --text-muted: #7f8a99;
      --line-subtle: rgba(15, 23, 42, 0.085);
      --line-strong: rgba(15, 23, 42, 0.14);
      --brand-primary: #151921;
      --brand-primary-hover: #262c38;
      --brand-primary-text: #ffffff;
      --accent: #1d6b61;
      --accent-soft: rgba(29, 107, 97, 0.09);
      --accent-border: rgba(29, 107, 97, 0.24);
      --danger: #c83e49;
      --danger-hover: #b2323d;
      --danger-soft: rgba(200, 62, 73, 0.085);
      --danger-border: rgba(200, 62, 73, 0.24);
      --success: #18794e;
      --success-soft: rgba(24, 121, 78, 0.09);
      --success-border: rgba(24, 121, 78, 0.22);
      --aside-scrim: linear-gradient(180deg, rgba(234, 242, 244, 0.92) 0%, rgba(234, 242, 244, 0.80) 46%, rgba(234, 242, 244, 0.12) 70%, rgba(234, 242, 244, 0.0) 100%);
      --aside-title: #10262b;
      --aside-text: #223c42;
      --aside-icon: #1d6b61;
      --aside-foot: #4d676d;
      --aside-border: rgba(29, 107, 97, 0.12);
      --chrome-text: #122128;
      --chrome-muted: rgba(18, 33, 40, 0.72);
      --chrome-pill-bg: rgba(255, 255, 255, 0.62);
      --focus-ring: 0 0 0 3px rgba(29, 107, 97, 0.24);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --scene-img: url("${ASSETS.sceneNight}");
        --aside-img: url("${ASSETS.asideNight}");
        --bg-fallback: #08101a;
        --scene-veil: linear-gradient(180deg, rgba(11, 20, 30, 0.34) 0%, rgba(11, 20, 30, 0.22) 55%, rgba(11, 20, 30, 0.38) 100%);
        --card-bg: rgba(18, 22, 29, 0.94);
        --card-shadow:
          0 0 0 1px rgba(255, 255, 255, 0.09),
          0 28px 72px -18px rgba(0, 0, 0, 0.72),
          inset 0 1px 0 rgba(255, 255, 255, 0.06);
        --control-bg: #1b212b;
        --control-hover: #232a37;
        --subtle-bg: #171c24;
        --text-primary: #f1f4f8;
        --text-secondary: #9aa5b5;
        --text-muted: #707c8f;
        --line-subtle: rgba(255, 255, 255, 0.08);
        --line-strong: rgba(255, 255, 255, 0.15);
        --brand-primary: #eff3f8;
        --brand-primary-hover: #dce3ec;
        --brand-primary-text: #0f131a;
        --accent: #38bca8;
        --accent-soft: rgba(56, 188, 168, 0.14);
        --accent-border: rgba(56, 188, 168, 0.34);
        --danger: #f06d77;
        --danger-hover: #dc5863;
        --danger-soft: rgba(240, 109, 119, 0.12);
        --danger-border: rgba(240, 109, 119, 0.28);
        --success: #45c486;
        --success-soft: rgba(69, 196, 134, 0.12);
        --success-border: rgba(69, 196, 134, 0.28);
        --aside-scrim: linear-gradient(180deg, rgba(16, 28, 40, 0.90) 0%, rgba(16, 28, 40, 0.78) 46%, rgba(16, 28, 40, 0.14) 70%, rgba(16, 28, 40, 0.0) 100%);
        --aside-title: #eef5f8;
        --aside-text: #c9d8e2;
        --aside-icon: #56d4c0;
        --aside-foot: #8fa6b5;
        --aside-border: rgba(255, 255, 255, 0.09);
        --chrome-text: #eef4f8;
        --chrome-muted: rgba(226, 237, 245, 0.72);
        --chrome-pill-bg: rgba(14, 21, 32, 0.56);
        --focus-ring: 0 0 0 3px rgba(56, 188, 168, 0.30);
      }
    }
    * { box-sizing: border-box; }
    html, body { min-height: 100%; }
    body {
      margin: 0;
      min-height: 100dvh;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif;
      -webkit-font-smoothing: antialiased;
      text-rendering: optimizeLegibility;
      background-color: var(--bg-fallback);
      color: var(--text-primary);
      display: flex;
      flex-direction: column;
      position: relative;
      overflow-x: hidden;
      line-height: 1.5;
    }
    .scene-bg {
      position: fixed;
      inset: 0;
      z-index: 0;
      background-image: var(--scene-veil), var(--scene-img);
      background-size: cover;
      background-position: center bottom;
      background-repeat: no-repeat;
      pointer-events: none;
    }
    .chrome-top {
      position: relative;
      z-index: 2;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 22px 28px 0;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      text-decoration: none;
      color: var(--chrome-text);
      font-weight: 650;
      font-size: 16px;
      letter-spacing: -0.02em;
    }
    .brand-logo {
      width: 28px;
      height: 28px;
      border-radius: 7.5px;
      display: block;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16);
    }
    .stage {
      position: relative;
      z-index: 2;
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px 18px;
    }
    .card {
      width: 100%;
      max-width: ${hasSplit ? "796px" : "440px"};
      background: var(--card-bg);
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      border-radius: 22px;
      box-shadow: var(--card-shadow);
      overflow: hidden;
      animation: chEnter 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }
    .card-split {
      display: grid;
      grid-template-columns: minmax(0, 1.12fr) minmax(0, 0.88fr);
      padding: 10px;
      gap: 10px;
      min-height: 456px;
    }
    .card-main {
      padding: ${hasSplit ? "34px 32px 30px" : "30px 28px 28px"};
      display: flex;
      flex-direction: column;
      justify-content: center;
      min-width: 0;
    }
    .card-aside {
      position: relative;
      border-radius: 15px;
      overflow: hidden;
      border: 1px solid var(--aside-border);
      background-image: var(--aside-scrim), var(--aside-img);
      background-size: cover;
      background-position: 86% 100%;
      background-repeat: no-repeat;
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
      padding: 28px 24px 206px;
      min-width: 0;
    }
    .aside-content { position: relative; z-index: 1; }
    .aside-title {
      margin: 0 0 16px;
      font-size: 14.5px;
      font-weight: 650;
      letter-spacing: -0.015em;
      color: var(--aside-title);
    }
    .aside-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .aside-item {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      font-size: 13px;
      line-height: 1.48;
      color: var(--aside-text);
    }
    .aside-icon {
      width: 16px;
      height: 16px;
      margin-top: 2px;
      flex: none;
      color: var(--aside-icon);
    }
    .aside-icon svg { width: 100%; height: 100%; display: block; }
    .aside-foot {
      margin: 18px 0 0;
      font-size: 12.5px;
      line-height: 1.5;
      color: var(--aside-foot);
    }
    @keyframes chEnter {
      from { opacity: 0; transform: translateY(8px) scale(0.99); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .status-badge {
      width: 44px;
      height: 44px;
      border-radius: 13px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 14px;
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
    h1 {
      margin: 0 0 8px;
      font-size: 23px;
      font-weight: 700;
      line-height: 1.25;
      letter-spacing: -0.028em;
    }
    h2 {
      margin: 0 0 4px;
      font-size: 13.5px;
      font-weight: 600;
    }
    p.sub {
      margin: 0 0 24px;
      font-size: 13.5px;
      color: var(--text-secondary);
      line-height: 1.55;
    }
    .stack { display: flex; flex-direction: column; gap: 11px; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 9px;
      width: 100%;
      min-height: 46px;
      padding: 10px 18px;
      border-radius: 999px;
      border: 1px solid var(--line-strong);
      background: var(--control-bg);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 14px;
      font-weight: 550;
      letter-spacing: -0.01em;
      text-decoration: none;
      cursor: pointer;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
      transition: background-color 140ms ease, border-color 140ms ease, transform 90ms ease, box-shadow 140ms ease;
    }
    .btn:hover {
      background: var(--control-hover);
      border-color: var(--line-strong);
      box-shadow: 0 3px 10px -4px rgba(15, 23, 42, 0.14);
    }
    .btn:active { transform: scale(0.99); }
    .btn:focus-visible, input:focus-visible, .foot-link:focus-visible {
      outline: none;
      box-shadow: var(--focus-ring);
    }
    .btn-oauth-icon {
      width: 18px;
      height: 18px;
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .btn-oauth-icon svg { width: 100%; height: 100%; display: block; }
    .btn-primary {
      background: var(--brand-primary);
      border-color: transparent;
      color: var(--brand-primary-text);
      box-shadow: 0 2px 8px -2px rgba(15, 23, 42, 0.24);
    }
    .btn-primary:hover {
      background: var(--brand-primary-hover);
      border-color: transparent;
    }
    .btn-danger {
      background: var(--danger);
      border-color: transparent;
      color: #ffffff;
    }
    .btn-danger:hover { background: var(--danger-hover); border-color: transparent; }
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
      box-shadow: none;
    }
    .btn-ghost {
      background: var(--subtle-bg);
      border-color: transparent;
      color: var(--text-secondary);
      box-shadow: none;
    }
    .btn-ghost:hover {
      background: var(--control-hover);
      color: var(--text-primary);
      box-shadow: none;
    }
    .divider { margin: 20px 0; border-top: 1px solid var(--line-subtle); }
    .field { display: flex; flex-direction: column; gap: 6px; }
    label {
      display: block;
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text-secondary);
    }
    input[type="text"], input[type="email"] {
      width: 100%;
      min-height: 44px;
      padding: 10px 14px;
      border-radius: 11px;
      border: 1px solid var(--line-strong);
      background: var(--control-bg);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 15px;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    input[type="text"]:focus, input[type="email"]:focus { border-color: var(--accent); }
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
      border-radius: 13px;
      background: var(--accent-soft);
      color: var(--accent);
      border: 1px dashed var(--accent-border);
      margin-bottom: 16px;
      user-select: all;
    }
    .profile-head {
      display: flex;
      align-items: center;
      gap: 13px;
      padding: 13px 14px;
      border-radius: 14px;
      background: var(--subtle-bg);
      border: 1px solid var(--line-subtle);
      margin-bottom: 16px;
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
      background: linear-gradient(135deg, #228679, #15534b);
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
      color: var(--text-secondary);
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
      border-radius: 999px;
      background: var(--control-bg);
      border: 1px solid var(--line-subtle);
      font-size: 11.5px;
      font-weight: 550;
      color: var(--text-secondary);
    }
    .pill svg { width: 12px; height: 12px; display: block; }
    .meta {
      background: var(--subtle-bg);
      border: 1px solid var(--line-subtle);
      border-radius: 13px;
      padding: 11px 14px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    .meta-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 0; }
    .meta-row + .meta-row { border-top: 1px solid var(--line-subtle); padding-top: 8px; margin-top: 4px; }
    .meta-key { color: var(--text-secondary); flex: none; }
    .meta-val { font-weight: 550; text-align: right; word-break: break-word; display: inline-flex; align-items: center; gap: 6px; }
    .kind-tag {
      font-size: 10.5px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--control-bg);
      border: 1px solid var(--line-subtle);
      color: var(--text-secondary);
    }
    .alert {
      border-radius: 12px;
      padding: 11px 14px;
      font-size: 13px;
      line-height: 1.5;
      margin-bottom: 16px;
      border: 1px solid transparent;
    }
    .alert-danger { background: var(--danger-soft); border-color: var(--danger-border); color: var(--danger); }
    .alert-success { background: var(--success-soft); border-color: var(--success-border); color: var(--success); }
    .privacy-line {
      display: flex;
      align-items: flex-start;
      gap: 7px;
      margin: 20px 0 0;
      font-size: 12px;
      line-height: 1.5;
      color: var(--text-muted);
    }
    .privacy-line svg { width: 14px; height: 14px; flex: none; margin-top: 2px; color: var(--accent); opacity: 0.85; }
    .danger-zone p.sub { font-size: 12.5px; margin-bottom: 10px; }
    .chrome-foot {
      position: relative;
      z-index: 2;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-wrap: wrap;
      gap: 8px;
      padding: 0 18px 22px;
      font-size: 12.5px;
      color: var(--chrome-muted);
    }
    .foot-pill {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      padding: 6px 14px;
      border-radius: 999px;
      background: var(--chrome-pill-bg);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
    }
    .foot-link {
      color: var(--chrome-text);
      text-decoration: none;
      opacity: 0.78;
      transition: opacity 140ms ease;
    }
    .foot-link:hover { opacity: 1; }
    .foot-sep { opacity: 0.4; user-select: none; }
    @media (max-width: 760px) {
      .chrome-top { padding: 16px 18px 0; }
      .stage { align-items: flex-start; padding: 18px 14px 20px; }
      .card { max-width: 440px; }
      .card-split { grid-template-columns: 1fr; min-height: auto; padding: 8px; }
      .card-main { padding: 24px 18px 20px; }
      .card-aside { padding: 22px 18px 200px; background-position: 84% 100%; }
      input[type="text"], input[type="email"] { font-size: 16px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .card { animation: none; }
      .btn, .foot-link { transition: none; }
    }
  </style>
</head>
<body>
  <div class="scene-bg" aria-hidden="true"></div>
  <header class="chrome-top">
    <a class="brand" href="https://chost.dev" rel="noopener">
      <img class="brand-logo" src="${ASSETS.icon}" alt="CodexHost">
      <span>${escapeHtml(t.brand)}</span>
    </a>
  </header>
  <main class="stage">
    <section class="card${hasSplit ? " card-split" : ""}">
      <div class="card-main">
        ${bodyHtml}
      </div>
      ${asideHtml}
    </section>
  </main>
  <footer class="chrome-foot">
    <nav class="foot-pill" aria-label="Footer">
      <a class="foot-link" href="https://chost.dev" rel="noopener">${escapeHtml(t.footerHome)}</a>
      <span class="foot-sep" aria-hidden="true">·</span>
      <a class="foot-link" href="https://github.com/BytePioneer-AI/codex-host/blob/main/docs/PRIVACY.md" rel="noopener">${escapeHtml(t.footerPrivacy)}</a>
      <span class="foot-sep" aria-hidden="true">·</span>
      <a class="foot-link" href="https://github.com/BytePioneer-AI/codex-host" rel="noopener">${escapeHtml(t.footerGithub)}</a>
      <span class="foot-sep" aria-hidden="true">·</span>
      <a class="foot-link" href="${escapeHtml(switchHref)}">${escapeHtml(t.langSwitch)}</a>
    </nav>
  </footer>
</body>
</html>`;
}
