import {
  CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
  localizeHarnessPresentation,
  localizeHarnessText,
  type HarnessAuthActiveLogin,
  type HarnessAuthField,
  type HarnessAuthFieldOption,
  type HarnessAuthMethod,
  type HarnessId,
} from "@codexhost/shared-contracts";

export const harnessAuthEnglish = {
  locale: "en",
  sectionTitle: "Sign-in & Accounts",
  accountsSectionTitle: "Agent Sign-in & Accounts",
  manageAction: "Manage",
  switchAction: "Switch",
  statusLoading: "Checking…",
  statusSignedIn: "Signed in",
  statusSignedOut: "Not signed in",
  statusWaiting: "Waiting…",
  currentBadge: "Current",
  addAccount: "Add account",
  signIn: "Sign in",
  signingIn: "Starting…",
  switching: "Switching…",
  removeAccount: "Remove",
  confirmRemove: "Confirm remove",
  removing: "Removing…",
  signOut: "Sign out",
  signingOut: "Signing out…",
  cancel: "Cancel",
  close: "Close",
  refresh: "Refresh",
  recheck: "Check again",
  rechecking: "Checking…",
  openApp: "Open {app}",
  openAppFallback: "Open app",
  openingApp: "Opening…",
  openVerificationPage: "Open verification page",
  openAuthPage: "Open sign-in page",
  reopenAuthPage: "Reopen sign-in page",
  copyCode: "Copy code",
  copyLink: "Copy link",
  copyFailed: "Copy failed",
  copied: "Copied",
  refreshQr: "Refresh QR",
  qrAlt: "Sign-in QR code",
  deviceCodeHint: "Enter this code in your browser.",
  browserOAuthHint: "Complete sign-in in your browser.",
  qrImageHint: "Scan this QR code to sign in.",
  externalAppHint: "Sign in with {app}, then check again.",
  externalAppHintFallback: "Sign in with the official app, then check again.",
  waitingConfirmation: "Waiting for confirmation…",
  waitingBrowserOAuth: "Waiting for browser sign-in…",
  browserOAuthOpenedStatus:
    "Authorization page opened. Complete sign-in in your browser and return here…",
  verifyingSubmission: "Verifying sign-in, please wait…",
  callbackToggle: "Paste callback URL",
  codeToggle: "Enter authorization code",
  callbackOrCodeToggle: "Paste callback URL or code",
  callbackPlaceholder: "Paste redirect URL",
  codePlaceholder: "Enter authorization code",
  callbackOrCodePlaceholder: "Paste callback URL or authorization code",
  submit: "Submit",
  submitting: "Submitting…",
  verifying: "Verifying…",
  connect: "Connect",
  requiredFieldError: "Please fill in {field}.",
  localOnlyHint: "Local Host only",
  noAccounts: "No accounts signed in.",
  openConnections: "Connections",
  errorFallback: "Authentication request failed.",
  loginFailedFallback: "Sign-in did not complete.",
  accountsCountBadge: "{count} accounts",
  switcherHeading: "{harness} accounts",
  addNewAccount: "Add new account",
  moreActions: "More actions",
  reloginAction: "Sign in again",
  reloginHint: "This account needs verification.",
  recheckHint: "We couldn’t verify your sign-in just now.",
  connectedNoQuota: "Connected · no quota data",
  standbyAccount: "Standby",
  refreshQuota: "Refresh quota",
  quotaRefreshing: "Refreshing…",
  quotaRefreshed: "Refreshed",
  quotaRefreshFailed: "Refresh failed · {reason}",
  quotaPreviousResult: "Previous result",
  quotaNoFreshResult: "No fresh quota data returned",
  quotaAccountChanged: "The account changed during refresh",
  quotaSnapshotAt: "Snapshot · {time}",
  pickerTitle: "Add account",
  pickerSearchPlaceholder: "Search installed Agents…",
  pickerGroupAvailable: "Available to sign in",
  pickerGroupSignedIn: "Signed in · add slot",
  pickerSignedInBadge: "{count} signed in",
  pickerEmpty: "No matching installed Agents.",
  pickerNoCandidates: "No installed Agents support in-app sign-in.",
  pickerFooterHint: "↑↓ Navigate · ↵ Select · Esc Close",
  back: "Back",
  activeLoginBanner: "Finishing sign-in for {harness}…",
  continueLogin: "Continue",
  methodHintOAuth: "Browser",
  methodHintDeviceCode: "Device code",
  methodHintQr: "QR code",
  methodHintSecret: "API Key",
  switchedWithInterrupt: "Switched {harness} to {account} (interrupted {count} active sessions).",
  signedOutWithInterrupt: "Signed out of {harness} (interrupted {count} active sessions).",
  externalConflictNotice:
    "Another {harness} client is actively writing state. Forcing this change may collide with its token refresh.",
  forceSwitchAction: "Switch anyway",
  forceSignOutAction: "Sign out anyway",
  forceSignInAction: "Sign in anyway",
  browserOAuthMethodHint:
    "Sign in with your browser, then paste the authorization code or callback URL if prompted.",
  pauseQuotaProbe: "Pause quota probing",
  resumeQuotaProbe: "Resume quota probing",
  quotaProbePausedBadge: "Probing paused",
  quotaProbePausedMessage: "Quota probing paused",
  resumeAction: "Resume",
  codexStoreModeUnsupported:
    'Codex uses "{mode}" credential storage. Set cli_auth_credentials_store = "file" in config.toml to enable multi-account switching.',
  codexEnvOverrideNotice:
    "Environment variable override ({vars}) is active; live Codex credential changes are disabled.",
  codexReloadingWindow: "Codex account updated. Reloading window…",
  accountGroupCollapse: "Collapse {harness} accounts",
  accountGroupExpand: "Expand {harness} accounts",
  codexStandbyAuthExpired: "Sign-in expired · switch to refresh",
};

export type HarnessAuthMessages = typeof harnessAuthEnglish;

export const harnessAuthChinese: HarnessAuthMessages = {
  locale: "zh-CN",
  sectionTitle: "登录与账号",
  accountsSectionTitle: "Agent 登录与账号",
  manageAction: "管理",
  switchAction: "切换",
  statusLoading: "检测中…",
  statusSignedIn: "已登录",
  statusSignedOut: "未登录",
  statusWaiting: "等待授权…",
  currentBadge: "当前",
  addAccount: "添加账号",
  signIn: "登录",
  signingIn: "正在发起…",
  switching: "切换中…",
  removeAccount: "移除",
  confirmRemove: "确认移除",
  removing: "移除中…",
  signOut: "退出当前账号",
  signingOut: "退出中…",
  cancel: "取消",
  close: "关闭",
  refresh: "刷新",
  recheck: "重新检测",
  rechecking: "检测中…",
  openApp: "打开 {app}",
  openAppFallback: "打开应用",
  openingApp: "正在打开…",
  openVerificationPage: "打开验证页",
  openAuthPage: "打开授权页",
  reopenAuthPage: "重新打开授权页",
  copyCode: "复制验证码",
  copyLink: "复制链接",
  copyFailed: "复制失败",
  copied: "已复制",
  refreshQr: "刷新二维码",
  qrAlt: "登录二维码",
  deviceCodeHint: "请在浏览器中输入下方验证码。",
  browserOAuthHint: "请在浏览器中完成授权。",
  qrImageHint: "请扫码完成登录。",
  externalAppHint: "请在 {app} 中完成登录，然后重新检测。",
  externalAppHintFallback: "请在官方应用中完成登录，然后重新检测。",
  waitingConfirmation: "等待确认…",
  waitingBrowserOAuth: "等待在浏览器中完成授权…",
  browserOAuthOpenedStatus: "已打开授权页，请在浏览器完成登录后返回此页…",
  verifyingSubmission: "正在验证登录，请稍候…",
  callbackToggle: "粘贴回调链接",
  codeToggle: "输入授权码",
  callbackOrCodeToggle: "粘贴回调链接或授权码",
  callbackPlaceholder: "粘贴回调链接",
  codePlaceholder: "输入授权码",
  callbackOrCodePlaceholder: "粘贴回调链接或授权码",
  submit: "提交",
  submitting: "提交中…",
  verifying: "验证中…",
  connect: "连接",
  requiredFieldError: "请填写 {field}。",
  localOnlyHint: "仅支持本地 Host",
  noAccounts: "暂未登录账号。",
  openConnections: "连接详情",
  errorFallback: "认证操作失败，请重试。",
  loginFailedFallback: "登录未完成，请重试。",
  accountsCountBadge: "{count} 个账号",
  switcherHeading: "{harness} 账号",
  addNewAccount: "添加新账号",
  moreActions: "更多操作",
  reloginAction: "重新登录",
  reloginHint: "当前账号需要重新验证。",
  recheckHint: "暂时无法验证登录状态。",
  connectedNoQuota: "已连接 · 暂无额度数据",
  standbyAccount: "备用账号",
  refreshQuota: "刷新额度",
  quotaRefreshing: "刷新中…",
  quotaRefreshed: "刷新成功",
  quotaRefreshFailed: "刷新失败 · {reason}",
  quotaPreviousResult: "上次结果",
  quotaNoFreshResult: "未获取到新的额度数据",
  quotaAccountChanged: "刷新期间账号已变更",
  quotaSnapshotAt: "快照 · {time}",
  pickerTitle: "添加账号",
  pickerSearchPlaceholder: "搜索已安装的 Agent…",
  pickerGroupAvailable: "可登录的 Agent",
  pickerGroupSignedIn: "已登录 · 添加新槽位",
  pickerSignedInBadge: "已登 {count}",
  pickerEmpty: "没有匹配的已安装 Agent。",
  pickerNoCandidates: "暂无支持站内登录的已安装 Agent。",
  pickerFooterHint: "↑↓ 选择 · ↵ 继续 · Esc 关闭",
  back: "返回",
  activeLoginBanner: "正在完成 {harness} 登录…",
  continueLogin: "继续",
  methodHintOAuth: "浏览器授权",
  methodHintDeviceCode: "设备码",
  methodHintQr: "扫码登录",
  methodHintSecret: "API Key",
  switchedWithInterrupt: "已将 {harness} 切换至 {account}（已中断 {count} 个运行中会话）。",
  signedOutWithInterrupt: "已退出 {harness} 当前账号（已中断 {count} 个运行中会话）。",
  externalConflictNotice:
    "检测到外部 {harness} 客户端正在活动，强制操作可能与外部 Token 刷新冲突。",
  forceSwitchAction: "仍要切换",
  forceSignOutAction: "仍要退出",
  forceSignInAction: "仍要登录",
  browserOAuthMethodHint: "将在浏览器中打开授权页，完成后可粘贴授权码或回调链接。",
  pauseQuotaProbe: "暂停额度探查",
  resumeQuotaProbe: "恢复额度探查",
  quotaProbePausedBadge: "已暂停探查",
  quotaProbePausedMessage: "已暂停额度探查",
  resumeAction: "恢复",
  codexStoreModeUnsupported:
    'Codex 当前凭据存储模式为 "{mode}"，请在 config.toml 中设置 cli_auth_credentials_store = "file" 以启用多账号切换。',
  codexEnvOverrideNotice: "检测到环境变量覆盖（{vars}），已暂停修改当前 Codex 登录凭据。",
  codexReloadingWindow: "已更新 Codex 账号，正在刷新窗口…",
  accountGroupCollapse: "收起 {harness} 账号",
  accountGroupExpand: "展开 {harness} 账号",
  codexStandbyAuthExpired: "凭证已过期，切换后刷新",
};

function authLocale(messages: HarnessAuthMessages): string {
  return messages.locale || "en";
}

export function localizeHarnessAuthMethod(
  method: HarnessAuthMethod,
  messages: HarnessAuthMessages,
): { readonly label: string; readonly description: string | undefined } {
  return localizeHarnessPresentation(method, authLocale(messages));
}

export function localizeHarnessAuthMethodDescription(
  method: HarnessAuthMethod,
  messages: HarnessAuthMessages,
): string | undefined {
  return (
    localizeHarnessAuthMethod(method, messages).description ??
    (method.primitive === "browser-oauth" ? messages.browserOAuthMethodHint : undefined)
  );
}

export function localizeHarnessAuthField(
  field: HarnessAuthField,
  messages: HarnessAuthMessages,
): { readonly label: string; readonly placeholder: string } {
  const locale = authLocale(messages);
  const { label } = localizeHarnessPresentation(field, locale);
  const placeholder = field.placeholderLocalizations
    ? localizeHarnessText(field.placeholderLocalizations, locale) || field.placeholder || ""
    : (field.placeholder ?? "");
  return { label, placeholder };
}

export function localizeHarnessAuthOption(
  option: HarnessAuthFieldOption,
  messages: HarnessAuthMessages,
): { readonly label: string; readonly description: string | undefined } {
  return localizeHarnessPresentation(option, authLocale(messages));
}

export function localizeHarnessAuthInstructions(
  active: HarnessAuthActiveLogin,
  messages: HarnessAuthMessages,
  fallback: string,
): string {
  if (active.instructionsLocalizations) {
    const localized = localizeHarnessText(active.instructionsLocalizations, authLocale(messages));
    if (localized) return localized;
  }
  return active.instructions ?? fallback;
}

/** Localizes well-known Codex multi-account guard messages while preserving other sanitized errors. */
export function resolveCachedQuotaSummary(
  summary: string | null | undefined,
  messages: HarnessAuthMessages,
): { readonly text: string; readonly expired: boolean } | null {
  if (!summary) return null;
  if (summary === CODEX_STANDBY_AUTH_EXPIRED_SUMMARY) {
    return { text: messages.codexStandbyAuthExpired, expired: true };
  }
  return { text: summary, expired: false };
}

export function formatHarnessAuthError(
  rawError: string,
  messages: HarnessAuthMessages,
  harnessId?: HarnessId,
): string {
  if (harnessId !== "codex") return rawError;
  const storeMatch = /Codex credential storage is (?:configured as|currently) "([^"]+)"/iu.exec(
    rawError,
  );
  if (storeMatch?.[1]) {
    return messages.codexStoreModeUnsupported.replace("{mode}", storeMatch[1]);
  }
  const envMatch = /environment variable override \(([^)]+)\)/iu.exec(rawError);
  if (envMatch?.[1]) {
    return messages.codexEnvOverrideNotice.replace("{vars}", envMatch[1]);
  }
  return rawError;
}
