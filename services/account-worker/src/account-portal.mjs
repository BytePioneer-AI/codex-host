import { htmlResponse } from "./http.mjs";
import { ASSETS, buildLangSwitchHref, escapeHtml, ICONS } from "./page-layout.mjs";

export const ACCOUNT_DEVICE_ONLINE_MS = 5 * 60 * 1000;

const PORTAL_COPY = {
  en: {
    brand: "CodexHost",
    pageTitle: "Account",
    navHome: "Home",
    navDocs: "Docs",
    navDownload: "Download",
    langSwitch: "中文",
    langTarget: "zh",
    signOut: "Sign out",
    navOverview: "Overview",
    navDevices: "Devices",
    navSync: "Cloud Sync",
    navSecurity: "Account & Security",
    navAdmin: "Admin Console",
    joinedPrefix: "Joined ",
    welcomePrefix: "Welcome back, ",
    welcomeSub: "Manage signed-in devices, cloud preferences, and account security.",
    noticeDeviceRevoked: "Device has been signed out and removed.",
    kpiDevicesTitle: "Signed-in Devices",
    kpiDevicesOnline: "{count} online now",
    kpiDevicesNone: "No active devices",
    kpiDevicesAllOffline: "All currently offline",
    kpiSyncTitle: "Cloud Sync",
    kpiSyncCount: "{count} synced",
    kpiSyncNone: "Not synced yet",
    kpiSyncUpdated: "Updated {time}",
    kpiSyncIdle: "Ready when you enable sync",
    kpiRelayTitle: "Official Relay",
    kpiRelayReady: "Relay v2 Ready",
    kpiRelaySub: "End-to-end encrypted channel",
    devicesTitle: "Devices & Sessions",
    devicesDesc: "Clients currently authorized to access your CodexHost account.",
    authorizeDevice: "Authorize Device",
    onlineLabel: "Online",
    lastActivePrefix: "Last active ",
    revokeBtn: "Sign out",
    emptyDevicesTitle: "No devices connected yet",
    emptyDevicesStep1Title: "Open CodexHost on your machine",
    emptyDevicesStep1Desc:
      "Launch CodexHost Desktop or CLI and start sign-in from Account settings.",
    emptyDevicesStep2Title: "Authorize with pairing code",
    emptyDevicesStep2Desc:
      "Confirm the 8-character code in your browser or click Authorize Device above.",
    syncTitle: "Cloud Sync & Privacy",
    syncDesc: "Configuration modules stored for roaming across your devices.",
    syncEmpty:
      "No cloud-synced modules yet. Enable sync in CodexHost settings to roam preferences.",
    syncUpdatedLabel: "Last synced ",
    privacyNote:
      "Only your selected preferences sync here. Code repositories, conversations, and model API keys always stay on your local device.",
    securityTitle: "Account & Security",
    securityDesc: "Sign-in providers, session controls, and account lifecycle.",
    providersTitle: "Linked Sign-in Methods",
    providersDesc: "Identity providers connected to this account.",
    logoutAllTitle: "Sign Out All Devices",
    logoutAllDesc: "Revoke all active client sessions and require sign-in on every device.",
    logoutAllBtn: "Sign out all devices",
    dangerTitle: "Delete Account",
    dangerDesc:
      "Permanently delete your account, linked providers, active sessions, and cloud-synced settings.",
    deleteStartBtn: "Delete Account",
    deleteConfirmPrompt:
      "This cannot be undone. All cloud-synced settings, devices, and active sessions will be permanently removed.",
    deleteConfirmBtn: "Confirm Permanent Deletion",
    deleteCancelBtn: "Cancel",
    modRoles: "Roles & Prompts",
    modPreferences: "App Preferences",
    modSkills: "Skills Configuration",
    modAvatars: "Custom Avatars ({count})",
    justNow: "just now",
    minsAgo: "{n}m ago",
    hoursAgo: "{n}h ago",
    daysAgo: "{n}d ago",
    platformDesktop: "Desktop",
    platformWeb: "Web",
    platformCli: "CLI",
    platformMobile: "Mobile",
  },
  zh: {
    brand: "CodexHost",
    pageTitle: "账号控制台",
    navHome: "首页",
    navDocs: "文档",
    navDownload: "下载",
    langSwitch: "English",
    langTarget: "en",
    signOut: "退出",
    navOverview: "总览",
    navDevices: "设备",
    navSync: "云端同步",
    navSecurity: "账号与安全",
    navAdmin: "管理后台",
    joinedPrefix: "加入于 ",
    welcomePrefix: "你好，",
    welcomeSub: "查看已登录设备、云端偏好同步状态并管理账号安全。",
    noticeDeviceRevoked: "已将该设备下线并吊销对应会话。",
    kpiDevicesTitle: "已登录设备",
    kpiDevicesOnline: "{count} 台当前在线",
    kpiDevicesNone: "暂未连接设备",
    kpiDevicesAllOffline: "当前均处于离线",
    kpiSyncTitle: "云端同步",
    kpiSyncCount: "{count} 项已同步",
    kpiSyncNone: "尚未同步",
    kpiSyncUpdated: "最近同步 · {time}",
    kpiSyncIdle: "在客户端开启后自动同步",
    kpiRelayTitle: "官方中继",
    kpiRelayReady: "Relay v2 已就绪",
    kpiRelaySub: "端到端加密通道",
    devicesTitle: "设备与会话管理",
    devicesDesc: "当前已授权访问此 CodexHost 账号的客户端与活跃会话。",
    authorizeDevice: "授权新设备",
    onlineLabel: "在线",
    lastActivePrefix: "最近活跃 · ",
    revokeBtn: "下线",
    emptyDevicesTitle: "还没有已连接的设备",
    emptyDevicesStep1Title: "在电脑或终端打开 CodexHost",
    emptyDevicesStep1Desc: "打开 CodexHost 桌面端或 CLI，在账号设置中发起登录。",
    emptyDevicesStep2Title: "完成设备配对授权",
    emptyDevicesStep2Desc: "在浏览器核对 8 位配对码，或点击右上角「授权新设备」手动输入。",
    syncTitle: "云端同步与隐私透明",
    syncDesc: "用于跨设备漫游的偏好与配置模块。",
    syncEmpty: "暂无已同步模块。在 CodexHost 客户端开启云同步后，已选偏好将自动在此展示。",
    syncUpdatedLabel: "最近同步 ",
    privacyNote: "仅同步你选择的偏好配置；代码仓库、对话内容与模型 API Key 始终留在你的本地设备。",
    securityTitle: "账号与安全",
    securityDesc: "管理已绑定的登录方式、全局会话与账号注销。",
    providersTitle: "已绑定登录方式",
    providersDesc: "可用于登录此账号的第三方身份认证。",
    logoutAllTitle: "退出全部设备",
    logoutAllDesc: "立即吊销所有已授权设备的会话令牌，各端需重新登录。",
    logoutAllBtn: "退出全部设备",
    dangerTitle: "删除账号",
    dangerDesc: "永久删除此账号、身份绑定、全部活跃会话及云端同步配置。",
    deleteStartBtn: "删除账号",
    deleteConfirmPrompt: "此操作不可恢复，所有云端配置、设备记录与活跃会话将被永久清除。",
    deleteConfirmBtn: "确认永久删除",
    deleteCancelBtn: "取消",
    modRoles: "角色与提示词",
    modPreferences: "应用偏好设置",
    modSkills: "技能与扩展配置",
    modAvatars: "自定义头像（{count} 项）",
    justNow: "刚刚",
    minsAgo: "{n} 分钟前",
    hoursAgo: "{n} 小时前",
    daysAgo: "{n} 天前",
    platformDesktop: "桌面端",
    platformWeb: "Web",
    platformCli: "CLI",
    platformMobile: "移动端",
  },
};

const PORTAL_ICONS = {
  overview: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="6" height="6" rx="1.5"/><rect x="11" y="3" width="6" height="6" rx="1.5"/><rect x="3" y="11" width="6" height="6" rx="1.5"/><rect x="11" y="11" width="6" height="6" rx="1.5"/></svg>`,
  devices: ICONS.devices,
  sync: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 14.5h9.2a3.3 3.3 0 0 0 .4-6.57A4.7 4.7 0 0 0 6 6.6a3.6 3.6 0 0 0-.5 7.9Z"/></svg>`,
  security: ICONS.shield,
  admin: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10" cy="7" r="3"/><path d="M4.5 16.2a5.5 5.5 0 0 1 11 0"/></svg>`,
  laptop: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="9.5" rx="1.6"/><path d="M1.8 15.75h16.4"/></svg>`,
  terminal: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2"/><path d="M6.5 8.25L9 10.5l-2.5 2.25M10.5 12.75h3"/></svg>`,
  phone: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="2.5" width="9" height="15" rx="2"/><path d="M9.2 14.75h1.6"/></svg>`,
  arrowRight: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9M8.75 4.25L12.5 8l-3.75 3.75"/></svg>`,
  signOut: `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3.5H5.2A1.7 1.7 0 0 0 3.5 5.2v9.6a1.7 1.7 0 0 0 1.7 1.7H8"/><path d="M12.5 13.5L16 10l-3.5-3.5M16 10H8"/></svg>`,
  check: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3 3 6.6-6.8"/></svg>`,
};

const PROVIDER_META = {
  github: { label: "GitHub", icon: ICONS.github },
  google: { label: "Google", icon: ICONS.google },
  apple: { label: "Apple", icon: ICONS.apple },
};

function tpl(str, vars = {}) {
  return String(str).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));
}

function computeInitials(displayName, email) {
  const src = String(displayName || email || "C").trim();
  const parts = src.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return src.slice(0, 2).toUpperCase();
}

function formatJoinedMonth(ts, lang) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const year = d.getUTCFullYear();
  const monthIdx = d.getUTCMonth();
  if (lang === "zh") {
    return `${year} 年 ${monthIdx + 1} 月`;
  }
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${months[monthIdx]} ${year}`;
}

function formatRelativeTime(ts, nowMs, t, lang) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "—";
  const diff = Math.max(0, nowMs - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return t.justNow;
  if (mins < 60) return tpl(t.minsAgo, { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return tpl(t.hoursAgo, { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 14) return tpl(t.daysAgo, { n: days });
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return lang === "zh" ? `${y}-${m}-${day}` : `${y}-${m}-${day}`;
}

function formatPlatformLabel(raw, t) {
  const s = String(raw || "").trim();
  const lower = s.toLowerCase();
  if (lower.includes("darwin") || lower.includes("mac")) return "macOS";
  if (lower.includes("win")) return "Windows";
  if (lower.includes("linux")) return "Linux";
  if (lower.includes("ios") || lower.includes("android") || lower.includes("mobile")) {
    return t.platformMobile;
  }
  if (lower === "desktop") return t.platformDesktop;
  if (lower === "web") return t.platformWeb;
  if (lower === "cli") return t.platformCli;
  return s || t.platformDesktop;
}

function pickDeviceIcon(rawPlatform) {
  const lower = String(rawPlatform || "").toLowerCase();
  if (lower.includes("cli") || lower.includes("linux") || lower.includes("ssh")) {
    return PORTAL_ICONS.terminal;
  }
  if (lower.includes("ios") || lower.includes("android") || lower.includes("mobile")) {
    return PORTAL_ICONS.phone;
  }
  return PORTAL_ICONS.laptop;
}

export async function loadAccountPortalData(db, userId, nowMs) {
  const [devicesRes, sessionsRes, syncRes] = await Promise.all([
    db
      .prepare(
        `SELECT device_id, name, platform, app_version, reachability, session_id, last_seen_at, updated_at
         FROM account_devices
         WHERE user_id = ?
         ORDER BY last_seen_at DESC, device_id ASC`,
      )
      .bind(userId)
      .all(),
    db
      .prepare(
        `SELECT id, client_kind, client_name, created_at, last_used_at, expires_at
         FROM refresh_sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
         ORDER BY last_used_at DESC, id ASC`,
      )
      .bind(userId, nowMs)
      .all(),
    db
      .prepare(
        `SELECT object_key, size_bytes, updated_at
         FROM sync_metadata
         WHERE user_id = ?
         ORDER BY updated_at DESC, object_key ASC`,
      )
      .bind(userId)
      .all(),
  ]);

  const deviceRows = Array.isArray(devicesRes?.results) ? devicesRes.results : [];
  const sessionRows = Array.isArray(sessionsRes?.results) ? sessionsRes.results : [];
  const syncRows = Array.isArray(syncRes?.results) ? syncRes.results : [];

  const sessionMap = new Map(sessionRows.map((s) => [s.id, s]));
  const coveredSessions = new Set();
  const devices = [];

  for (const row of deviceRows) {
    const linkedSession = row.session_id ? sessionMap.get(row.session_id) : null;
    if (linkedSession) coveredSessions.add(linkedSession.id);
    const lastActiveAt = Math.max(
      Number(row.last_seen_at ?? 0),
      Number(linkedSession?.last_used_at ?? 0),
    );
    devices.push({
      kind: "device",
      deviceId: row.device_id,
      sessionId: row.session_id || null,
      name: row.name,
      platform: row.platform,
      appVersion: row.app_version || null,
      lastActiveAt,
      online: nowMs - lastActiveAt <= ACCOUNT_DEVICE_ONLINE_MS,
    });
  }

  for (const s of sessionRows) {
    if (coveredSessions.has(s.id)) continue;
    const lastActiveAt = Number(s.last_used_at ?? s.created_at ?? 0);
    devices.push({
      kind: "session",
      deviceId: null,
      sessionId: s.id,
      name: s.client_name || s.client_kind || "CodexHost Client",
      platform: s.client_kind || "desktop",
      appVersion: null,
      lastActiveAt,
      online: nowMs - lastActiveAt <= ACCOUNT_DEVICE_ONLINE_MS,
    });
  }

  devices.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return b.lastActiveAt - a.lastActiveAt;
  });

  const syncObjects = syncRows.map((r) => ({
    key: r.object_key,
    sizeBytes: Number(r.size_bytes ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  }));

  return { devices, syncObjects };
}

function buildSyncModules(syncObjects, t) {
  const modules = [];
  let avatarCount = 0;
  let avatarLatest = 0;

  for (const obj of syncObjects) {
    if (obj.key === "v1/roles.json") {
      modules.push({ key: obj.key, label: t.modRoles, updatedAt: obj.updatedAt });
    } else if (obj.key === "v1/preferences.json") {
      modules.push({ key: obj.key, label: t.modPreferences, updatedAt: obj.updatedAt });
    } else if (obj.key === "v1/skills.json") {
      modules.push({ key: obj.key, label: t.modSkills, updatedAt: obj.updatedAt });
    } else if (obj.key.startsWith("v1/avatars/")) {
      avatarCount += 1;
      if (obj.updatedAt > avatarLatest) avatarLatest = obj.updatedAt;
    } else {
      modules.push({ key: obj.key, label: obj.key, updatedAt: obj.updatedAt });
    }
  }

  if (avatarCount > 0) {
    modules.push({
      key: "v1/avatars/*",
      label: tpl(t.modAvatars, { count: avatarCount }),
      updatedAt: avatarLatest,
    });
  }

  modules.sort((a, b) => b.updatedAt - a.updatedAt);
  return modules;
}

function renderProviderPills(providers) {
  if (!Array.isArray(providers) || providers.length === 0) return "";
  return `<div class="provider-list">${providers
    .map((p) => {
      const key = String(p).toLowerCase();
      const meta = PROVIDER_META[key];
      const icon = meta ? meta.icon : "";
      const label = meta ? meta.label : p;
      return `<span class="provider-pill" data-provider="${escapeHtml(key)}">${icon}<span>${escapeHtml(label)}</span></span>`;
    })
    .join("")}</div>`;
}

export function renderAccountPortalPage({
  url,
  lang,
  session,
  data,
  nowMs,
  confirmDelete = false,
  isAdmin = false,
  notice = "",
}) {
  const t = PORTAL_COPY[lang] || PORTAL_COPY.en;
  const { user, csrfToken } = session;
  const switchHref = buildLangSwitchHref(url, t.langTarget);

  const initials = computeInitials(user.displayName, user.email);
  const safeAvatarUrl =
    typeof user.avatarUrl === "string" && /^https?:\/\//i.test(user.avatarUrl)
      ? user.avatarUrl
      : "";
  const avatarInner = safeAvatarUrl
    ? `<img src="${escapeHtml(safeAvatarUrl)}" alt="" referrerpolicy="no-referrer">`
    : escapeHtml(initials);

  const joinedText = formatJoinedMonth(user.createdAt, lang);
  const devices = data?.devices || [];
  const onlineCount = devices.filter((d) => d.online).length;
  const syncModules = buildSyncModules(data?.syncObjects || [], t);
  const latestSyncAt = syncModules.length > 0 ? syncModules[0].updatedAt : 0;

  const deviceSubText =
    devices.length === 0
      ? t.kpiDevicesNone
      : onlineCount > 0
        ? tpl(t.kpiDevicesOnline, { count: onlineCount })
        : t.kpiDevicesAllOffline;

  const syncValueText =
    syncModules.length > 0 ? tpl(t.kpiSyncCount, { count: syncModules.length }) : t.kpiSyncNone;
  const syncSubText =
    latestSyncAt > 0
      ? tpl(t.kpiSyncUpdated, { time: formatRelativeTime(latestSyncAt, nowMs, t, lang) })
      : t.kpiSyncIdle;

  const noticeHtml =
    notice === "device_revoked"
      ? `<div class="notice-bar" role="status"><span class="notice-icon">${PORTAL_ICONS.check}</span><span>${escapeHtml(t.noticeDeviceRevoked)}</span></div>`
      : "";

  const devicesBodyHtml =
    devices.length === 0
      ? `<div class="empty-steps">
           <p class="empty-title">${escapeHtml(t.emptyDevicesTitle)}</p>
           <ol class="step-list">
             <li>
               <span class="step-num">1</span>
               <div>
                 <p class="step-head">${escapeHtml(t.emptyDevicesStep1Title)}</p>
                 <p class="step-desc">${escapeHtml(t.emptyDevicesStep1Desc)}</p>
               </div>
             </li>
             <li>
               <span class="step-num">2</span>
               <div>
                 <p class="step-head">${escapeHtml(t.emptyDevicesStep2Title)}</p>
                 <p class="step-desc">${escapeHtml(t.emptyDevicesStep2Desc)}</p>
               </div>
             </li>
           </ol>
         </div>`
      : `<ul class="item-list">
           ${devices
             .map((d) => {
               const platformLabel = formatPlatformLabel(d.platform, t);
               const versionTag = d.appVersion
                 ? `<span class="meta-dot">·</span><span class="mono">v${escapeHtml(d.appVersion.replace(/^v/i, ""))}</span>`
                 : "";
               const statusHtml = d.online
                 ? `<span class="status-online"><i class="dot-online" aria-hidden="true"></i>${escapeHtml(t.onlineLabel)}</span>`
                 : `<span class="status-offline">${escapeHtml(t.lastActivePrefix)}${escapeHtml(formatRelativeTime(d.lastActiveAt, nowMs, t, lang))}</span>`;
               const hiddenTarget = d.deviceId
                 ? `<input type="hidden" name="device_id" value="${escapeHtml(d.deviceId)}">`
                 : `<input type="hidden" name="session_id" value="${escapeHtml(d.sessionId)}">`;
               return `<li class="device-row">
                 <div class="device-icon">${pickDeviceIcon(d.platform)}</div>
                 <div class="device-main">
                   <div class="device-name-line">
                     <span class="device-name">${escapeHtml(d.name)}</span>
                     <span class="meta-chip">${escapeHtml(platformLabel)}${versionTag}</span>
                   </div>
                   <div class="device-meta">${statusHtml}</div>
                 </div>
                 <form method="post" action="/account/devices/revoke" class="row-action">
                   <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
                   <input type="hidden" name="lang" value="${escapeHtml(lang)}">
                   ${hiddenTarget}
                   <button class="btn-subtle" type="submit">${escapeHtml(t.revokeBtn)}</button>
                 </form>
               </li>`;
             })
             .join("")}
         </ul>`;

  const syncBodyHtml =
    syncModules.length === 0
      ? `<p class="empty-muted">${escapeHtml(t.syncEmpty)}</p>`
      : `<ul class="sync-list">
           ${syncModules
             .map(
               (m) => `<li class="sync-row">
                 <span class="sync-name">${escapeHtml(m.label)}</span>
                 <span class="sync-time">${escapeHtml(t.syncUpdatedLabel)}${escapeHtml(formatRelativeTime(m.updatedAt, nowMs, t, lang))}</span>
               </li>`,
             )
             .join("")}
         </ul>`;

  const dangerActionHtml = confirmDelete
    ? `<div class="danger-confirm">
         <p class="danger-alert">${escapeHtml(t.deleteConfirmPrompt)}</p>
         <form method="post" action="/account/delete" class="danger-actions">
           <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
           <input type="hidden" name="lang" value="${escapeHtml(lang)}">
           <button class="btn-danger" type="submit">${escapeHtml(t.deleteConfirmBtn)}</button>
           <a class="btn-subtle" href="/account?lang=${escapeHtml(lang)}#security">${escapeHtml(t.deleteCancelBtn)}</a>
         </form>
       </div>`
    : `<a class="btn-danger-outline" href="/account?confirm_delete=1&lang=${escapeHtml(lang)}#security">${escapeHtml(t.deleteStartBtn)}</a>`;

  const adminNavHtml = isAdmin
    ? `<div class="nav-divider"></div>
       <a class="side-link side-link-admin" href="/admin">
         <span class="side-icon">${PORTAL_ICONS.admin}</span>
         <span class="side-label">${escapeHtml(t.navAdmin)}</span>
         <span class="side-arrow">${PORTAL_ICONS.arrowRight}</span>
       </a>`
    : "";

  const html = `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <link rel="icon" type="image/png" href="${ASSETS.icon}">
  <link rel="apple-touch-icon" href="${ASSETS.icon}">
  <title>${escapeHtml(t.pageTitle)} — ${escapeHtml(t.brand)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --canvas-bg: #f6f8f9;
      --surface: #ffffff;
      --surface-subtle: #f3f6f8;
      --topbar-bg: rgba(255, 255, 255, 0.82);
      --topbar-border: rgba(17, 24, 39, 0.08);
      --ink-primary: #11161c;
      --ink-secondary: #525e6d;
      --ink-muted: #7a8696;
      --line: #e4e9ee;
      --line-strong: rgba(17, 22, 28, 0.14);
      --accent: #1f5c63;
      --accent-soft: rgba(31, 92, 99, 0.09);
      --btn-primary-bg: #14191f;
      --btn-primary-hover: #252d37;
      --btn-primary-ink: #ffffff;
      --success: #16794c;
      --success-soft: rgba(22, 121, 76, 0.1);
      --success-border: rgba(22, 121, 76, 0.22);
      --danger: #c63643;
      --danger-hover: #ae2b37;
      --danger-soft: rgba(198, 54, 67, 0.08);
      --danger-border: rgba(198, 54, 67, 0.24);
      --shadow-card: 0 1px 2px rgba(15, 23, 42, 0.035), 0 6px 20px -14px rgba(15, 23, 42, 0.08);
      --sky-img: url("${ASSETS.artDay}");
      --sky-fade: linear-gradient(180deg, rgba(246, 248, 249, 0.08) 0%, rgba(246, 248, 249, 0.56) 54%, #f6f8f9 100%);
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --canvas-bg: #0c1015;
        --surface: #131921;
        --surface-subtle: #19212c;
        --topbar-bg: rgba(12, 16, 21, 0.78);
        --topbar-border: rgba(255, 255, 255, 0.08);
        --ink-primary: #eef2f6;
        --ink-secondary: #929fae;
        --ink-muted: #687586;
        --line: #1f2834;
        --line-strong: rgba(255, 255, 255, 0.14);
        --accent: #5ac4b4;
        --accent-soft: rgba(90, 196, 180, 0.12);
        --btn-primary-bg: #eef2f6;
        --btn-primary-hover: #dce3ec;
        --btn-primary-ink: #0c1015;
        --success: #46c486;
        --success-soft: rgba(70, 196, 134, 0.13);
        --success-border: rgba(70, 196, 134, 0.28);
        --danger: #f06d77;
        --danger-hover: #dc5863;
        --danger-soft: rgba(240, 109, 119, 0.12);
        --danger-border: rgba(240, 109, 119, 0.28);
        --shadow-card: 0 2px 10px rgba(0, 0, 0, 0.26);
        --sky-img: url("${ASSETS.artNight}");
        --sky-fade: linear-gradient(180deg, rgba(12, 16, 21, 0.12) 0%, rgba(12, 16, 21, 0.62) 56%, #0c1015 100%);
      }
    }

    *, *::before, *::after { box-sizing: border-box; }
    html { scroll-behavior: smooth; }
    body {
      margin: 0;
      min-height: 100dvh;
      background: var(--canvas-bg);
      color: var(--ink-primary);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif;
      -webkit-font-smoothing: antialiased;
      line-height: 1.5;
      overflow-x: hidden;
    }

    /* Atmospheric skyline strip matching /login Nordic Cove painting */
    .skyline {
      position: relative;
      height: 192px;
      width: 100%;
      background-image: var(--sky-img);
      background-size: cover;
      background-position: 78% 46%;
      background-repeat: no-repeat;
    }
    .skyline::after {
      content: "";
      position: absolute;
      inset: 0;
      background: var(--sky-fade);
      pointer-events: none;
    }

    /* Minimal translucent topbar */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      background: var(--topbar-bg);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      border-bottom: 1px solid var(--topbar-border);
    }
    .topbar-inner {
      max-width: 1120px;
      margin: 0 auto;
      padding: 0 24px;
      height: 54px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 9px;
      text-decoration: none;
      color: var(--ink-primary);
      font-size: 15px;
      font-weight: 650;
      letter-spacing: -0.02em;
      flex: none;
    }
    .brand img {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      display: block;
    }
    .top-nav {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .top-link {
      padding: 5px 10px;
      border-radius: 7px;
      text-decoration: none;
      color: var(--ink-secondary);
      font-size: 13px;
      font-weight: 500;
      transition: color 140ms ease, background-color 140ms ease;
    }
    .top-link:hover {
      color: var(--ink-primary);
      background: var(--surface-subtle);
    }
    .top-sep {
      width: 1px;
      height: 14px;
      background: var(--line);
      margin: 0 4px;
    }
    .top-btn {
      border: 1px solid var(--line-strong);
      background: transparent;
      color: var(--ink-secondary);
      border-radius: 7px;
      padding: 4px 10px;
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      transition: color 140ms ease, background-color 140ms ease, border-color 140ms ease;
    }
    .top-btn:hover {
      color: var(--ink-primary);
      background: var(--surface-subtle);
    }
    .inline-form { margin: 0; display: inline-flex; }

    /* Widescreen two-column portal shell */
    .shell {
      position: relative;
      z-index: 2;
      max-width: 1120px;
      margin: -110px auto 0;
      padding: 0 24px 64px;
      display: grid;
      grid-template-columns: 232px minmax(0, 1fr);
      gap: 28px;
      align-items: start;
    }

    /* Left sidebar */
    .sidebar {
      position: sticky;
      top: 74px;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 18px 14px 14px;
      box-shadow: var(--shadow-card);
    }
    .identity {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      padding: 4px 6px 16px;
      border-bottom: 1px solid var(--line);
      margin-bottom: 10px;
    }
    .avatar {
      width: 48px;
      height: 48px;
      border-radius: 999px;
      overflow: hidden;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: linear-gradient(135deg, #245d63, #173d42);
      color: #ffffff;
      font-size: 16px;
      font-weight: 650;
      margin-bottom: 12px;
      border: 1px solid var(--line);
    }
    .avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .id-name {
      margin: 0;
      font-size: 15.5px;
      font-weight: 650;
      letter-spacing: -0.015em;
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .id-email {
      margin: 2px 0 0;
      font-size: 12.5px;
      color: var(--ink-secondary);
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .id-joined {
      margin: 6px 0 0;
      font-size: 11.5px;
      color: var(--ink-muted);
      font-variant-numeric: tabular-nums;
    }

    .side-nav {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .side-link {
      display: flex;
      align-items: center;
      gap: 9px;
      padding: 8px 10px;
      border-radius: 8px;
      text-decoration: none;
      color: var(--ink-secondary);
      font-size: 13.5px;
      font-weight: 500;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .side-link:hover {
      background: var(--surface-subtle);
      color: var(--ink-primary);
    }
    .side-link-admin {
      color: var(--accent);
    }
    .side-link-admin:hover {
      background: var(--accent-soft);
      color: var(--accent);
    }
    .side-icon {
      width: 16px;
      height: 16px;
      flex: none;
      display: inline-flex;
    }
    .side-icon svg, .side-arrow svg { width: 100%; height: 100%; display: block; }
    .side-label { flex: 1; min-width: 0; }
    .side-arrow { width: 14px; height: 14px; opacity: 0.7; }
    .nav-divider {
      margin: 8px 4px;
      border-top: 1px solid var(--line);
    }

    .side-foot {
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid var(--line);
    }
    .side-signout {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 9px;
      padding: 8px 10px;
      border-radius: 8px;
      border: 0;
      background: transparent;
      color: var(--ink-secondary);
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
      transition: background-color 140ms ease, color 140ms ease;
    }
    .side-signout:hover {
      background: var(--surface-subtle);
      color: var(--ink-primary);
    }

    /* Right wide content column */
    .content {
      display: flex;
      flex-direction: column;
      gap: 20px;
      min-width: 0;
    }

    .notice-bar {
      display: flex;
      align-items: center;
      gap: 9px;
      padding: 11px 14px;
      border-radius: 10px;
      background: var(--success-soft);
      border: 1px solid var(--success-border);
      color: var(--success);
      font-size: 13px;
      font-weight: 500;
    }
    .notice-icon { width: 16px; height: 16px; flex: none; display: inline-flex; }

    .hero-head {
      padding: 8px 2px 4px;
    }
    .hero-title {
      margin: 0 0 4px;
      font-size: 24px;
      font-weight: 650;
      letter-spacing: -0.025em;
      line-height: 1.25;
    }
    .hero-sub {
      margin: 0;
      font-size: 14px;
      color: var(--ink-secondary);
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 13px;
      padding: 18px 20px;
      box-shadow: var(--shadow-card);
      min-width: 0;
    }
    .kpi-label {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--ink-muted);
      margin-bottom: 8px;
    }
    .kpi-value {
      font-size: 22px;
      font-weight: 650;
      letter-spacing: -0.02em;
      line-height: 1.25;
      font-variant-numeric: tabular-nums;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .kpi-value-sm {
      font-size: 17px;
      line-height: 1.45;
    }
    .kpi-sub {
      margin-top: 6px;
      font-size: 12.5px;
      color: var(--ink-secondary);
      font-variant-numeric: tabular-nums;
    }

    /* Section cards */
    .card {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 14px;
      padding: 22px 24px;
      box-shadow: var(--shadow-card);
      scroll-margin-top: 74px;
      min-width: 0;
    }
    .card-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 18px;
    }
    .card-title {
      margin: 0;
      font-size: 16px;
      font-weight: 650;
      letter-spacing: -0.015em;
    }
    .card-desc {
      margin: 3px 0 0;
      font-size: 13px;
      color: var(--ink-secondary);
    }

    .btn-primary {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px 14px;
      border-radius: 8px;
      border: 0;
      background: var(--btn-primary-bg);
      color: var(--btn-primary-ink);
      font-family: inherit;
      font-size: 13px;
      font-weight: 550;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
      flex: none;
      transition: background-color 140ms ease;
    }
    .btn-primary:hover { background: var(--btn-primary-hover); }

    .btn-subtle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 6px 12px;
      border-radius: 8px;
      border: 1px solid var(--line-strong);
      background: transparent;
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 500;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .btn-subtle:hover { background: var(--surface-subtle); }

    .btn-danger-outline {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 7px 13px;
      border-radius: 8px;
      border: 1px solid var(--danger-border);
      background: transparent;
      color: var(--danger);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 550;
      text-decoration: none;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .btn-danger-outline:hover {
      background: var(--danger-soft);
      border-color: var(--danger);
    }

    .btn-danger {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 7px 14px;
      border-radius: 8px;
      border: 0;
      background: var(--danger);
      color: #ffffff;
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 550;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 140ms ease;
    }
    .btn-danger:hover { background: var(--danger-hover); }

    /* Device list */
    .item-list, .sync-list {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .device-row {
      display: flex;
      align-items: center;
      gap: 14px;
      padding: 13px 0;
      border-top: 1px solid var(--line);
    }
    .device-row:first-child { border-top: 0; padding-top: 2px; }
    .device-row:last-child { padding-bottom: 2px; }
    .device-icon {
      width: 36px;
      height: 36px;
      border-radius: 9px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      color: var(--ink-secondary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
    }
    .device-icon svg { width: 18px; height: 18px; display: block; }
    .device-main { flex: 1; min-width: 0; }
    .device-name-line {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .device-name {
      font-size: 14px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 100%;
    }
    .meta-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 1px 7px;
      border-radius: 6px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      font-size: 11.5px;
      color: var(--ink-secondary);
    }
    .meta-dot { opacity: 0.5; }
    .mono {
      font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
      font-size: 11px;
    }
    .device-meta {
      margin-top: 3px;
      font-size: 12.5px;
      color: var(--ink-muted);
      font-variant-numeric: tabular-nums;
    }
    .status-online {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--success);
      font-weight: 500;
    }
    .dot-online {
      display: inline-block;
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: var(--success);
      flex: none;
    }
    .row-action { margin: 0; flex: none; }

    /* Empty device onboarding */
    .empty-steps {
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      border-radius: 11px;
      padding: 16px 18px;
    }
    .empty-title {
      margin: 0 0 12px;
      font-size: 13.5px;
      font-weight: 600;
    }
    .step-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .step-list li {
      display: flex;
      align-items: flex-start;
      gap: 11px;
    }
    .step-num {
      width: 22px;
      height: 22px;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--line-strong);
      color: var(--ink-secondary);
      font-size: 12px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: none;
      margin-top: 1px;
    }
    .step-head { margin: 0; font-size: 13.5px; font-weight: 550; }
    .step-desc { margin: 2px 0 0; font-size: 12.5px; color: var(--ink-secondary); }

    /* Cloud sync list + privacy note */
    .sync-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 0;
      border-top: 1px solid var(--line);
      font-size: 13.5px;
    }
    .sync-row:first-child { border-top: 0; padding-top: 2px; }
    .sync-name { font-weight: 550; }
    .sync-time {
      font-size: 12.5px;
      color: var(--ink-muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .empty-muted {
      margin: 0;
      padding: 8px 0 4px;
      font-size: 13.5px;
      color: var(--ink-secondary);
    }
    .privacy-callout {
      margin-top: 16px;
      padding: 12px 14px;
      border-radius: 10px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      display: flex;
      align-items: flex-start;
      gap: 10px;
      font-size: 12.5px;
      color: var(--ink-secondary);
      line-height: 1.55;
    }
    .privacy-icon {
      width: 16px;
      height: 16px;
      flex: none;
      color: var(--accent);
      margin-top: 2px;
    }
    .privacy-icon svg { width: 100%; height: 100%; display: block; }

    /* Account & Security settings rows */
    .sec-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 18px;
      padding: 16px 0;
      border-top: 1px solid var(--line);
    }
    .sec-row:first-of-type { border-top: 0; padding-top: 2px; }
    .sec-row:last-child { padding-bottom: 2px; }
    .sec-row-stack {
      flex-direction: column;
      align-items: stretch;
      gap: 12px;
    }
    .sec-info { min-width: 0; flex: 1; }
    .sec-label { margin: 0; font-size: 14px; font-weight: 600; }
    .sec-desc { margin: 3px 0 0; font-size: 12.5px; color: var(--ink-secondary); }
    .provider-list { display: flex; flex-wrap: wrap; gap: 6px; }
    .provider-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 10px;
      border-radius: 8px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      font-size: 12.5px;
      font-weight: 550;
      color: var(--ink-primary);
    }
    .provider-pill svg { width: 14px; height: 14px; display: block; }

    .danger-confirm {
      padding: 14px 16px;
      border-radius: 10px;
      background: var(--danger-soft);
      border: 1px solid var(--danger-border);
    }
    .danger-alert {
      margin: 0 0 12px;
      font-size: 13px;
      color: var(--danger);
      line-height: 1.5;
    }
    .danger-actions {
      margin: 0;
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    @media (max-width: 860px) {
      .skyline { height: 120px; }
      .topbar-inner { padding: 0 14px; }
      .top-link-ext { display: none; }
      .shell {
        grid-template-columns: 1fr;
        margin-top: -64px;
        padding: 0 14px 44px;
        gap: 16px;
      }
      .sidebar {
        position: static;
        padding: 14px;
      }
      .identity {
        flex-direction: row;
        align-items: center;
        gap: 12px;
        padding: 0 0 12px;
      }
      .avatar { width: 42px; height: 42px; margin-bottom: 0; flex: none; }
      .identity-text { min-width: 0; flex: 1; }
      .side-nav {
        flex-direction: row;
        overflow-x: auto;
        gap: 6px;
        padding-bottom: 2px;
      }
      .side-link { white-space: nowrap; padding: 7px 10px; font-size: 13px; }
      .nav-divider, .side-foot { display: none; }
      .kpi-grid { grid-template-columns: 1fr; gap: 10px; }
      .card { padding: 18px 16px; }
      .card-head { flex-direction: column; gap: 10px; }
      .sec-row { flex-direction: column; align-items: flex-start; gap: 12px; }
      .device-row { flex-wrap: wrap; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="https://chost.dev" rel="noopener">
        <img src="${ASSETS.icon}" alt="CodexHost">
        <span>${escapeHtml(t.brand)}</span>
      </a>
      <nav class="top-nav" aria-label="Header navigation">
        <a class="top-link top-link-ext" href="https://chost.dev" rel="noopener">${escapeHtml(t.navHome)}</a>
        <a class="top-link top-link-ext" href="https://github.com/BytePioneer-AI/codex-host#readme" rel="noopener">${escapeHtml(t.navDocs)}</a>
        <a class="top-link top-link-ext" href="https://chost.dev/#download" rel="noopener">${escapeHtml(t.navDownload)}</a>
        <span class="top-sep top-link-ext" aria-hidden="true"></span>
        <a class="top-btn" href="${escapeHtml(switchHref)}" lang="${escapeHtml(t.langTarget)}">${escapeHtml(t.langSwitch)}</a>
        <form method="post" action="/account/logout" class="inline-form">
          <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
          <input type="hidden" name="lang" value="${escapeHtml(lang)}">
          <button class="top-btn" type="submit">${escapeHtml(t.signOut)}</button>
        </form>
      </nav>
    </div>
  </header>

  <div class="skyline" aria-hidden="true"></div>

  <div class="shell">
    <aside class="sidebar">
      <div class="identity">
        <div class="avatar">${avatarInner}</div>
        <div class="identity-text">
          <p class="id-name">${escapeHtml(user.displayName)}</p>
          ${user.email ? `<p class="id-email">${escapeHtml(user.email)}</p>` : ""}
          ${joinedText ? `<p class="id-joined">${escapeHtml(t.joinedPrefix)}${escapeHtml(joinedText)}</p>` : ""}
        </div>
      </div>

      <nav class="side-nav" aria-label="Account sections">
        <a class="side-link" href="#overview">
          <span class="side-icon">${PORTAL_ICONS.overview}</span>
          <span class="side-label">${escapeHtml(t.navOverview)}</span>
        </a>
        <a class="side-link" href="#devices">
          <span class="side-icon">${PORTAL_ICONS.devices}</span>
          <span class="side-label">${escapeHtml(t.navDevices)}</span>
        </a>
        <a class="side-link" href="#sync">
          <span class="side-icon">${PORTAL_ICONS.sync}</span>
          <span class="side-label">${escapeHtml(t.navSync)}</span>
        </a>
        <a class="side-link" href="#security">
          <span class="side-icon">${PORTAL_ICONS.security}</span>
          <span class="side-label">${escapeHtml(t.navSecurity)}</span>
        </a>
        ${adminNavHtml}
      </nav>

      <div class="side-foot">
        <form method="post" action="/account/logout" style="margin:0;">
          <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
          <input type="hidden" name="lang" value="${escapeHtml(lang)}">
          <button class="side-signout" type="submit">
            <span class="side-icon">${PORTAL_ICONS.signOut}</span>
            <span>${escapeHtml(t.signOut)}</span>
          </button>
        </form>
      </div>
    </aside>

    <main class="content">
      ${noticeHtml}

      <section id="overview" style="scroll-margin-top:74px;">
        <div class="hero-head">
          <h1 class="hero-title">${escapeHtml(t.welcomePrefix)}${escapeHtml(user.displayName)}</h1>
          <p class="hero-sub">${escapeHtml(t.welcomeSub)}</p>
        </div>
        <div class="kpi-grid" style="margin-top:16px;">
          <div class="kpi-card">
            <div class="kpi-label">${escapeHtml(t.kpiDevicesTitle)}</div>
            <div class="kpi-value">${devices.length}</div>
            <div class="kpi-sub">${escapeHtml(deviceSubText)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">${escapeHtml(t.kpiSyncTitle)}</div>
            <div class="kpi-value kpi-value-sm">${escapeHtml(syncValueText)}</div>
            <div class="kpi-sub">${escapeHtml(syncSubText)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">${escapeHtml(t.kpiRelayTitle)}</div>
            <div class="kpi-value kpi-value-sm"><i class="dot-online" aria-hidden="true"></i>${escapeHtml(t.kpiRelayReady)}</div>
            <div class="kpi-sub">${escapeHtml(t.kpiRelaySub)}</div>
          </div>
        </div>
      </section>

      <section id="devices" class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">${escapeHtml(t.devicesTitle)}</h2>
            <p class="card-desc">${escapeHtml(t.devicesDesc)}</p>
          </div>
          <a class="btn-primary" href="/device?lang=${escapeHtml(lang)}">${escapeHtml(t.authorizeDevice)}</a>
        </div>
        ${devicesBodyHtml}
      </section>

      <section id="sync" class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">${escapeHtml(t.syncTitle)}</h2>
            <p class="card-desc">${escapeHtml(t.syncDesc)}</p>
          </div>
        </div>
        ${syncBodyHtml}
        <div class="privacy-callout">
          <span class="privacy-icon">${ICONS.shield}</span>
          <span>${escapeHtml(t.privacyNote)}</span>
        </div>
      </section>

      <section id="security" class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">${escapeHtml(t.securityTitle)}</h2>
            <p class="card-desc">${escapeHtml(t.securityDesc)}</p>
          </div>
        </div>

        <div class="sec-row">
          <div class="sec-info">
            <p class="sec-label">${escapeHtml(t.providersTitle)}</p>
            <p class="sec-desc">${escapeHtml(t.providersDesc)}</p>
          </div>
          ${renderProviderPills(user.providers)}
        </div>

        <div class="sec-row">
          <div class="sec-info">
            <p class="sec-label">${escapeHtml(t.logoutAllTitle)}</p>
            <p class="sec-desc">${escapeHtml(t.logoutAllDesc)}</p>
          </div>
          <form method="post" action="/account/logout-all" class="row-action">
            <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
            <input type="hidden" name="lang" value="${escapeHtml(lang)}">
            <button class="btn-subtle" type="submit">${escapeHtml(t.logoutAllBtn)}</button>
          </form>
        </div>

        <div class="sec-row${confirmDelete ? " sec-row-stack" : ""}">
          <div class="sec-info">
            <p class="sec-label">${escapeHtml(t.dangerTitle)}</p>
            <p class="sec-desc">${escapeHtml(t.dangerDesc)}</p>
          </div>
          ${dangerActionHtml}
        </div>
      </section>
    </main>
  </div>
</body>
</html>`;

  return htmlResponse(200, html);
}
