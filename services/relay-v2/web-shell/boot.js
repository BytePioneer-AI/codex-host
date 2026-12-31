/**
 * Relay v2 Fixed-Origin Web Entry Bootstrapper.
 *
 * Responsibilities:
 *  1. Parse `#v=2&relay=...&host=...&key=...[&pin=...]` and immediately scrub hash via history.replaceState.
 *  2. Maintain local multi-computer profiles in localStorage for one-tap reconnection.
 *  3. Establish E2EE WSS session (`RelayV2MuxSession`) + query `<relay>/v2/info` for `cdnBaseUrl`.
 *  4. Register `sw.js` and bind a `MessageChannel` bridge for HTTP mux + versioned CDN/tunnel caching.
 *  5. Install same-origin `WebSocket` proxy over E2EE `WS_*` frames and mount the version-matched Web UI.
 */

import {
  concatBytes,
  extractHtmlIntegrityMap,
  mergeIntegrityMaps,
  utf8Decode,
  utf8Encode,
  verifySha256Sri,
} from "./crypto.js";
import {
  RelayV2MuxSession,
  buildRelayConnectWsUrl,
  buildRelayInfoUrl,
  buildRelayNodesUrl,
} from "./mux.js";
import {
  createNativeRelayWebSocketClass,
  fetchJsonViaNativeBridge,
  getNativeRelayTransport,
  parsePinnedNodesCatalog,
} from "./native-transport.js";
import {
  AccountPairClient,
  classifyAccountDevice,
  findMatchingSavedHostForDevice,
} from "./account-pair.js";
import {
  buildCleanSearchAfterPush,
  buildNotificationTargetPath,
  consumeFlashPushNotice,
  formatShortPushHostId,
  getCurrentBrowserPushEndpoint,
  getCurrentBrowserPushSubscription,
  hasPendingPushRebind,
  parsePushNavigationSearch,
  rebindHostWebPushIfPending,
  resolveSavedHostByPushTarget,
  rotatePushSubscriptionIfNeeded,
  saveFlashPushNotice,
  unsubscribeHostWebPush,
} from "./push-routing.js";
import { decodeQrFromImageFile, decodeQrFromSource } from "./qr.js";

const STORAGE_KEY = "codexhost.relayV2.hosts.v1";
const ACTIVE_HOST_KEY = "codexhost.relayV2.activeHost.v1";
const STAGED_LINK_SESSION_KEY = "codexhost.relayV2.stagedLink.v1";
const LAST_PINNED_NODE_KEY = "codexhost.relayV2.lastPinnedNode.v1";
const NODES_CATALOG_STORAGE_KEY = "codexhost.relayV2.nodesCatalog.v1";
const LANG_STORAGE_KEY = "codexhost.relayV2.lang";
const OFFICIAL_RELAY_URL = "https://ws.chost.dev";
const OFFICIAL_RELAY_HOST = "ws.chost.dev";
const OFFICIAL_WEB_ENTRY_HOST = "app.chost.dev";
const COMPACT_HOST_ID_RE = /^[a-z2-7]{26}$/;
const COMPACT_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const COMPACT_BLOB_RE = /^[A-Za-z0-9_-]{64}$/;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE32_DECODE = Object.fromEntries([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));
const BASE64URL_DECODE = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    table[BASE64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();
const STREAM_BODY_THRESHOLD = 32 * 1024;
const MAX_NO_SW_REDIRECT_HOPS = 10;
const DEFAULT_NO_SW_HEAD_TIMEOUT_MS = 30_000;
const MAX_IMAGE_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_AV_MEDIA_BYTES = 64 * 1024 * 1024;
export const RECONNECT_BANNER_GRACE_MS = 3500;
const SUPPORTS_GZIP_DECOMPRESS = typeof DecompressionStream === "function";
const NativeWebSocket = globalThis.WebSocket;
const NativeFetch =
  typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
const NativeEventSource = globalThis.EventSource;
const NativeXMLHttpRequest =
  typeof globalThis.XMLHttpRequest === "function" ? globalThis.XMLHttpRequest : null;
const NativeWorker = typeof globalThis.Worker === "function" ? globalThis.Worker : null;
const NativeSendBeacon =
  typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function"
    ? navigator.sendBeacon.bind(navigator)
    : null;
const NO_SW_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const NO_SW_REQUEST_HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);
const NO_SW_NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const NO_SW_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const HTTP_STATUS_TEXT = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial Content",
  301: "Moved Permanently",
  302: "Found",
  304: "Not Modified",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

const I18N = {
  zh: {
    pageTitle: "CodexHost — 远程连接",
    langToggleAria: "切换语言",
    hubLabel: "端到端加密",
    hubSub: "中转仅转发密文，密钥留存本机",
    hostsTitle: "已保存的电脑",
    btnAddHost: "添加电脑",
    officialBadge: "官方中转",
    selfHostedBadge: "自建中转",
    renameAria: "重命名电脑",
    renameSaveAria: "保存名称",
    renameCancelAria: "取消重命名",
    deleteAria: "移除电脑",
    deleteConfirmMsg: "移除本地密钥？",
    btnConfirm: "确认",
    btnCancel: "取消",
    clearAllBtn: "清除全部已保存电脑",
    clearAllConfirmMsg: "清除全部 {n} 台电脑的本地密钥？",
    clearAllConfirmBtn: "确认清除",
    backHosts: "已保存的电脑",
    addTitle: "添加电脑",
    addEmptyTitle: "连接你的电脑",
    addSub: "在电脑端「设置 → 连接设备」复制链接或扫码",
    pasteLinkLabel: "粘贴连接链接",
    pasteLinkPlaceholder: "https://app.chost.dev/#2.… 或 2.…",
    btnPaste: "粘贴",
    orQr: "或通过二维码配对",
    btnScanQr: "扫码添加",
    scanQrDesc: "调用相机扫描二维码",
    btnUploadQr: "识别二维码图片",
    pickQrDesc: "从相册或截图导入",
    pasteInvalidLink: "未识别为有效的配对链接或配对码，请重新复制后粘贴。",
    qrTitle: "扫码添加",
    qrStatusStarting: "正在开启摄像头…",
    qrStatusScanning: "正在扫描",
    qrStatusError: "摄像头不可用",
    qrHint: "将电脑端「设置 → 连接设备」中的配对二维码置于框内",
    qrChooseImage: "从相册选择二维码",
    qrBackToPaste: "返回",
    qrCameraDenied: "无法访问摄像头，请允许相机权限，或直接选择二维码图片。",
    qrCameraUnavailable: "当前浏览器或环境无法开启摄像头，请直接选择二维码图片或粘贴链接。",
    qrNotFound: "未在图片中识别到二维码，请换一张清晰截图重试。",
    qrInvalidLink: "二维码内容不是有效的 CodexHost 配对链接。",
    manualToggle: "手动填写电脑 ID 与密钥",
    manualDefaultRoute: "默认官方中转",
    relayModeLabel: "中转类型",
    relayOfficialSeg: "官方中转",
    relaySelfHosted: "自建中转",
    relaySelfLabel: "中转服务器地址",
    relaySelfHint: "支持域名或 IP:端口",
    relaySelfPlaceholder: "https://relay.example.com 或 https://198.51.100.24:8443",
    pinLabel: "检测到 IP 中转 · TLS SPKI 证书指纹",
    pinPlaceholder: "base64url SPKI 指纹",
    hostLabel: "电脑 ID",
    hostPlaceholder: "26 位 Host ID",
    keyLabel: "配对密钥",
    keyPlaceholder: "端到端访问密钥",
    nameLabel: "备注名称",
    nameOptionalLabel: "备注名称（可选）",
    namePlaceholder: "例如：办公室 Mac Studio",
    ephemeralLabel: "仅本次会话（不保存密钥）",
    ephemeralHint: "关闭页面后自动清除",
    ephemeralBadge: "临时会话",
    manualSubmit: "保存并连接",
    ephemeralSubmit: "仅本次连接",
    parsedBanner: "已识别配对链接",
    parsedReset: "重新输入",
    parsedEditRaw: "修改原始参数",
    sumRouteK: "中转路由",
    sumHostK: "电脑 ID",
    sumKeyK: "配对密钥",
    sumPinK: "TLS 证书指纹",
    sumE2eeK: "传输安全",
    sumE2eeV: "端到端密钥握手 (E2EE)",
    invalidForm: "请填写有效的中转地址、电脑 ID 与配对密钥。",
    loadingTitle: "正在建立加密连接",
    loadingStageRelay: "连接中转节点",
    loadingStageHandshake: "端到端密钥握手",
    loadingStageLoad: "加载界面",
    loadingDesc: "正在连接 {host} · {stage}",
    btnSwitchHost: "切换电脑",
    btnRetryNow: "立即重试",
    btnClose: "关闭",
    statusOfflineTitle: "电脑当前离线",
    statusOfflineDesc: "等待目标电脑上线，{sec} 秒后自动重连。",
    statusDrainingTitle: "中转节点维护中",
    statusDrainingDesc: "正在迁移连接，预计 {sec} 秒后恢复。",
    statusReconnectingTitle: "连接已中断",
    statusReconnectingDesc: "隧道已断开，{sec} 秒后自动重试。",
    statusTooManyTitle: "远程连接数已满",
    statusTooManyDesc: "连接名额已满，{sec} 秒后自动重试。",
    statusDailyQuotaTitle: "今日中转额度已达上限",
    statusDailyQuotaDesc:
      "今天通过官方中转传输的数据已达上限，明天会自动恢复。你可以登录账号获取更高额度，或切换局域网 / 自建中转继续使用。",
    statusAuthTitle: "访问密钥无效或已更新",
    statusAuthDesc: "目标电脑可能已更新令牌，请重新配对。",
    statusStagedAuthDesc: "该配对链接或密钥已失效，已保留原有已保存的电脑连接未被覆盖。",
    statusErrorTitle: "无法建立连接",
    statusErrorDesc: "请检查中转地址与网络后重试。",
    statusNoSwTitle: "浏览器不支持隧道模式",
    statusNoSwDesc: "当前浏览器禁用了 Service Worker，且该中转未配置静态资源 CDN。",
    badgeAutoRetry: "自动重试",
    badgeDailyQuota: "今日上限",
    badgeActionReq: "需重新配对",
    badgeBrowserLimit: "浏览器受限",
    badgeConnFailed: "连接失败",
    diagComputer: "目标电脑",
    diagRelay: "中转节点",
    diagHostId: "电脑 ID",
    diagStatus: "状态代码",
    recoveryTitle: "排查建议",
    recOffline: "确认电脑已唤醒且 CodexHost 运行中|检查「设置 → 连接设备」在线状态",
    recAuth: "打开「设置 → 连接设备」扫码|或切换电脑粘贴新链接",
    recNoSw: "改用 Safari 普通模式或桌面浏览器|或为中转配置静态资源 CDN",
    recTooMany: "关闭其他设备多余远程标签页|释放后将自动重连",
    recDailyQuota:
      "在电脑端登录 CodexHost 账号获取更高每日额度|或切换至局域网直连、自建中转继续使用|每日额度将在明天自动恢复",
    recTransient: "保持页面打开将自动重连|或点击「立即重试」",
    recError: "确认网络可访问上方中转|重试或切换其他电脑",
    timeJustNow: "刚刚",
    timeMinAgo: "{n} 分钟前",
    timeHourAgo: "{n} 小时前",
    timeDayAgo: "{n} 天前",
    neverConnected: "尚未连接",
    bannerReconnecting: "连接已断开，正在重连…",
    bannerOffline: "电脑离线，等待上线…",
    bannerAuthError: "密钥失效，请重新扫码",
    bannerRetry: "重试",
    bannerSwitch: "切换电脑",
    acctBannerTitle: "登录 CodexHost 账号",
    acctBannerDesc: "自动发现并直连名下所有电脑",
    acctSignInBtn: "登录账号",
    acctStarting: "正在发起登录…",
    acctPendingTitle: "在浏览器中完成授权",
    acctPendingHint: "已为你打开授权页，核对以下配对码并点击确认：",
    acctOpenAuthBtn: "在浏览器中打开",
    acctCopyCode: "复制",
    acctCopied: "已复制",
    acctWaitingApproval: "等待浏览器确认登录…",
    acctDevicesTitle: "账号下的电脑",
    acctRefreshAria: "刷新账号电脑",
    acctSignOutBtn: "退出",
    acctLoadingDevices: "正在加载账号下的电脑…",
    acctEmptyDevices: "当前账号下暂无已绑定电脑，请在电脑端登录 CodexHost 账号。",
    acctBadgeRelay: "远程中继",
    acctBadgeLan: "局域网直连",
    acctBadgeOffline: "离线",
    acctConnectBtn: "直连",
    acctPairing: "正在连接…",
    acctLanOnlyNotice:
      "「{name}」尚未上报可用连接入口，请确认电脑端 CodexHost 已开启远程中继或局域网访问。",
    acctOfflineNotice: "「{name}」当前无法连接，请确认电脑已开机且 CodexHost 正在运行后点击重试。",
    acctPairDenied: "「{name}」已关闭同账号自动直连，请在电脑端开启或改用扫码连接。",
    acctHostKeyMissing: "「{name}」尚未升级支持同账号免扫码直连，请升级电脑端后重试。",
    acctSigInvalid: "「{name}」主机身份签名校验失败，已拦截本次连接。",
    acctPairTimeout: "「{name}」当前无法连接，请确认电脑已开机且 CodexHost 正在运行后重试。",
    acctPairFailed: "「{name}」直连失败，请重试或改用扫码连接。",
    acctLoginDenied: "登录已取消或授权被拒绝。",
    acctLoginExpired: "登录配对码已过期，请重新发起登录。",
    acctLoginFailed: "无法连接账号服务，请检查网络后重试。",
    acctSessionExpired: "账号登录状态已过期，请重新登录。",
    acctLoadFailed: "无法获取账号下的电脑列表，请稍后重试。",
    acctRetry: "重试",
    acctOrPairManual: "或通过链接与二维码配对",
    acctPlatformMac: "macOS",
    acctPlatformWin: "Windows",
    acctPlatformLinux: "Linux",
    acctPlatformOther: "电脑",
    obSubtitle: "电脑上的 Codex、Claude Code 等智能体，离开电脑也能随时接管。",
    obAccountTitle: "登录自动发现，或直接扫码",
    obAccountDetail:
      "登录 CodexHost 账号即可自动发现名下全部电脑，一键建立端到端加密连接；也可完全免登录使用。",
    obQrTitle: "电脑端打开二维码",
    obQrDetail:
      "在电脑版 CodexHost 打开「设置 → 连接设备」复制链接或扫码，中转仅转发密文，密钥留存本机。",
    obSignInPrimary: "登录 CodexHost 账号",
    obContinueWithoutAccount: "暂不登录，扫码或粘贴链接",
    obTrustNoAccount: "免注册",
    obTrustRelay: "端到端加密中继",
    obTrustLocal: "代码留在本机",
    obBack: "返回",
    obEmptySignedInTitle: "账号下还没有在线电脑",
    obEmptySignedInDesc: "在电脑端 CodexHost 登录同一账号并开启远程访问，电脑会自动显示在这里。",
    obRefreshDevicesBtn: "刷新设备列表",
    obManualFallback: "扫码或粘贴连接链接",
    obSectionOnline: "在线电脑",
    obSectionLocal: "本地电脑",
    obSectionOffline: "离线电脑",
    pushUnmatchedNamed: "收到来自「{name}」的通知，但该电脑未保存在此设备上。",
    pushUnmatchedId: "收到来自未保存电脑（{id}）的通知，请先添加或选择目标电脑。",
    pushMissingHost: "收到一条未包含电脑标识的旧版通知，请手动选择对应电脑并更新电脑端 CodexHost。",
  },
  en: {
    pageTitle: "CodexHost — Remote Connect",
    langToggleAria: "Switch language",
    hubLabel: "End-to-End Encrypted",
    hubSub: "Relay forwards ciphertext only; keys stay on device",
    hostsTitle: "Saved Computers",
    btnAddHost: "Add Computer",
    officialBadge: "Official Relay",
    selfHostedBadge: "Self-Hosted",
    renameAria: "Rename computer",
    renameSaveAria: "Save name",
    renameCancelAria: "Cancel rename",
    deleteAria: "Remove computer",
    deleteConfirmMsg: "Remove local key?",
    btnConfirm: "Remove",
    btnCancel: "Cancel",
    clearAllBtn: "Clear all saved",
    clearAllConfirmMsg: "Remove saved keys for all {n} computers?",
    clearAllConfirmBtn: "Clear all",
    backHosts: "Saved Computers",
    addTitle: "Add Computer",
    addEmptyTitle: "Connect your computer",
    addSub: "Copy the link or QR code from Settings → Connect devices",
    pasteLinkLabel: "Paste connection link",
    pasteLinkPlaceholder: "https://app.chost.dev/#2.… or 2.…",
    btnPaste: "Paste",
    orQr: "Or pair with QR code",
    btnScanQr: "Scan QR Code",
    scanQrDesc: "Use camera to scan your screen",
    btnUploadQr: "Import QR Image",
    pickQrDesc: "Choose a screenshot or photo",
    pasteInvalidLink: "Not a valid Relay v2 pairing link or code.",
    qrTitle: "Scan QR Code",
    qrStatusStarting: "Starting camera…",
    qrStatusScanning: "Scanning",
    qrStatusError: "Camera unavailable",
    qrHint: "Align the QR code from Settings → Connect devices inside the frame.",
    qrChooseImage: "Choose QR image",
    qrBackToPaste: "Back",
    qrCameraDenied: "Camera access denied. Allow permission or choose a QR image instead.",
    qrCameraUnavailable: "Camera scanning is unavailable here. Choose a QR image or paste a link.",
    qrNotFound: "No QR code found in this image. Try a clearer screenshot.",
    qrInvalidLink: "This QR code is not a valid CodexHost pairing link.",
    manualToggle: "Enter Computer ID & Key manually",
    manualDefaultRoute: "Default official relay",
    relayModeLabel: "Relay type",
    relayOfficialSeg: "Official Relay",
    relaySelfHosted: "Self-Hosted",
    relaySelfLabel: "Relay server URL",
    relaySelfHint: "Supports domain or IP:port",
    relaySelfPlaceholder: "https://relay.example.com or https://198.51.100.24:8443",
    pinLabel: "IP relay detected · TLS SPKI Pin",
    pinPlaceholder: "base64url SPKI pin",
    hostLabel: "Computer ID",
    hostPlaceholder: "26-char Host ID",
    keyLabel: "Pairing key",
    keyPlaceholder: "End-to-end access key",
    nameLabel: "Remark name",
    nameOptionalLabel: "Remark name (optional)",
    namePlaceholder: "e.g. Office Mac Studio",
    ephemeralLabel: "This session only (don't save key)",
    ephemeralHint: "Cleared when this tab closes",
    ephemeralBadge: "Ephemeral",
    manualSubmit: "Save & Connect",
    ephemeralSubmit: "Connect for this session",
    parsedBanner: "Pairing link recognized",
    parsedReset: "Re-enter",
    parsedEditRaw: "Edit raw fields",
    sumRouteK: "Relay route",
    sumHostK: "Computer ID",
    sumKeyK: "Pairing key",
    sumPinK: "TLS certificate pin",
    sumE2eeK: "Transport security",
    sumE2eeV: "End-to-end key handshake (E2EE)",
    invalidForm: "Enter a valid relay URL, computer ID, and pairing key.",
    loadingTitle: "Establishing encrypted tunnel",
    loadingStageRelay: "Connecting to relay",
    loadingStageHandshake: "E2EE key handshake",
    loadingStageLoad: "Loading interface",
    loadingDesc: "Connecting to {host} · {stage}",
    btnSwitchHost: "Switch Computer",
    btnRetryNow: "Retry now",
    btnClose: "Close",
    statusOfflineTitle: "Computer is offline",
    statusOfflineDesc: "Waiting for your computer to come online. Retrying in {sec}s.",
    statusDrainingTitle: "Relay restarting",
    statusDrainingDesc: "Migrating tunnel session. Reconnecting in {sec}s.",
    statusReconnectingTitle: "Connection interrupted",
    statusReconnectingDesc: "Tunnel dropped. Retrying in {sec}s.",
    statusTooManyTitle: "Session limit reached",
    statusTooManyDesc: "All session slots are in use. Retrying in {sec}s.",
    statusDailyQuotaTitle: "Daily relay limit reached",
    statusDailyQuotaDesc:
      "Today's official relay usage has reached its limit and will reset tomorrow. Sign in for a higher allowance, or switch to LAN / a self-hosted relay to continue.",
    statusAuthTitle: "Access key rejected",
    statusAuthDesc: "This computer may have rotated its token. Re-pair to reconnect.",
    statusStagedAuthDesc:
      "This pairing link or key has expired. Your previously saved computer connection was kept unchanged.",
    statusErrorTitle: "Unable to connect",
    statusErrorDesc: "Verify the relay URL and network, then retry.",
    statusNoSwTitle: "Browser restricts tunnel mode",
    statusNoSwDesc: "Service Worker is disabled and this relay has no static asset CDN.",
    badgeAutoRetry: "Auto-retry",
    badgeDailyQuota: "Daily limit",
    badgeActionReq: "Action required",
    badgeBrowserLimit: "Browser limit",
    badgeConnFailed: "Failed",
    diagComputer: "Computer",
    diagRelay: "Relay node",
    diagHostId: "Host ID",
    diagStatus: "Status",
    recoveryTitle: "Next steps",
    recOffline:
      "Confirm the computer is awake and CodexHost is running|Check Relay v2 in Settings → Connect devices",
    recAuth:
      "Open Settings → Connect devices on the desktop|Scan the fresh QR code or paste the new link",
    recNoSw:
      "Open in standard Safari or a desktop browser|Configure a static asset CDN on self-hosted relays",
    recTooMany: "Close unused remote tabs on other devices|This tab reconnects once a slot opens",
    recDailyQuota:
      "Sign in on desktop for a higher daily allowance|Or switch to LAN / a self-hosted relay to continue|Daily usage resets automatically tomorrow",
    recTransient:
      "Keep this tab open for automatic retry|Select Retry now to reconnect immediately",
    recError:
      "Confirm your network reaches the relay above|Retry now or switch to another computer",
    timeJustNow: "Just now",
    timeMinAgo: "{n} min ago",
    timeHourAgo: "{n} hr ago",
    timeDayAgo: "{n} days ago",
    neverConnected: "Never connected",
    bannerReconnecting: "Connection lost — reconnecting…",
    bannerOffline: "Computer offline — waiting…",
    bannerAuthError: "Key invalid — re-scan required",
    bannerRetry: "Retry",
    bannerSwitch: "Switch",
    acctBannerTitle: "Sign in to CodexHost",
    acctBannerDesc: "Auto-discover and connect all your computers",
    acctSignInBtn: "Sign in",
    acctStarting: "Starting sign-in…",
    acctPendingTitle: "Approve in your browser",
    acctPendingHint: "Confirm the verification code below in the opened browser tab:",
    acctOpenAuthBtn: "Open verification page",
    acctCopyCode: "Copy",
    acctCopied: "Copied",
    acctWaitingApproval: "Waiting for browser approval…",
    acctDevicesTitle: "Account Computers",
    acctRefreshAria: "Refresh account computers",
    acctSignOutBtn: "Sign out",
    acctLoadingDevices: "Loading account computers…",
    acctEmptyDevices:
      "No computers bound to this account yet. Sign in to CodexHost on your computer first.",
    acctBadgeRelay: "Relay",
    acctBadgeLan: "Direct LAN",
    acctBadgeOffline: "Offline",
    acctConnectBtn: "Connect",
    acctPairing: "Connecting…",
    acctLanOnlyNotice:
      '"{name}" has no reachable connect endpoint yet. Enable Remote Relay or LAN access in CodexHost on that computer.',
    acctOfflineNotice:
      'Unable to connect to "{name}". Confirm the computer is awake with CodexHost running, then tap to retry.',
    acctPairDenied: 'Same-account auto-connect is disabled on "{name}".',
    acctHostKeyMissing:
      '"{name}" does not support direct account connect yet. Update CodexHost on that computer and retry.',
    acctSigInvalid: 'Host identity verification failed for "{name}". Connection blocked.',
    acctPairTimeout:
      'Unable to connect to "{name}". Confirm the computer is awake with CodexHost running, then retry.',
    acctPairFailed: 'Direct connect failed for "{name}". Retry or pair with a QR code / link.',
    acctLoginDenied: "Sign-in was cancelled or denied.",
    acctLoginExpired: "Verification code expired. Start sign-in again.",
    acctLoginFailed: "Unable to reach the account service. Check your network and retry.",
    acctSessionExpired: "Account session expired. Sign in again.",
    acctLoadFailed: "Unable to load account computers. Please retry.",
    acctRetry: "Retry",
    acctOrPairManual: "Or pair with link or QR code",
    acctPlatformMac: "macOS",
    acctPlatformWin: "Windows",
    acctPlatformLinux: "Linux",
    acctPlatformOther: "Computer",
    obSubtitle: "Stay connected to Codex, Claude Code, and your local agents anywhere.",
    obAccountTitle: "Sign In or Scan Directly",
    obAccountDetail:
      "Sign in to automatically discover all your computers with one-tap end-to-end encrypted pairing, or stay completely account-free.",
    obQrTitle: "Open QR on Your Computer",
    obQrDetail:
      "Open Settings → Connect devices in CodexHost on your computer to copy a link or scan a QR code. Keys stay on your device.",
    obSignInPrimary: "Sign in to CodexHost",
    obContinueWithoutAccount: "Continue without signing in",
    obTrustNoAccount: "No sign-up",
    obTrustRelay: "Encrypted",
    obTrustLocal: "Code stays local",
    obBack: "Back",
    obEmptySignedInTitle: "No Computers in Your Account",
    obEmptySignedInDesc:
      "Sign in to the same CodexHost account on your computer with Remote Access enabled, and it will appear here automatically.",
    obRefreshDevicesBtn: "Refresh Computers",
    obManualFallback: "Scan QR or Paste Link",
    obSectionOnline: "Online Computers",
    obSectionLocal: "Local Computers",
    obSectionOffline: "Offline Computers",
    pushUnmatchedNamed:
      'Notification from "{name}", but this computer is not saved on this device.',
    pushUnmatchedId:
      "Notification from an unsaved computer ({id}). Add or select the computer manually.",
    pushMissingHost:
      "Received a legacy notification without a computer identity. Select the computer manually and update CodexHost on that computer.",
  },
};

function detectLang() {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {
    // ignore
  }
  const nav = (typeof navigator !== "undefined" ? navigator.language || "en" : "en").toLowerCase();
  return nav.startsWith("zh") ? "zh" : "en";
}

let currentLang = detectLang();

function t(key, vars = {}) {
  const dict = I18N[currentLang] || I18N.en;
  let str = dict[key] || I18N.en[key] || key;
  for (const [k, v] of Object.entries(vars)) {
    str = str.replaceAll(`{${k}}`, String(v));
  }
  return str;
}

export function sanitizeRemoteHostName(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .replace(/\.(?:local|lan)$/iu, "")
    .trim()
    .slice(0, 64)
    .trim();
}

function isDefaultGeneratedLabel(label, hostId = "") {
  const trimmed = String(label || "").trim();
  if (!trimmed) return true;
  if (/^Host\s+/i.test(trimmed)) return true;
  if (hostId && trimmed === hostId) return true;
  return false;
}

export function shouldAdoptAutoHostName(profile) {
  if (!profile || profile.customLabel) return false;
  return isDefaultGeneratedLabel(profile.label, profile.hostId);
}

function normalizePin(pin) {
  return typeof pin === "string" ? pin.trim() : "";
}

function normalizeIdentityRelayUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const normalized = normalizeCatalogRelayUrl(rawUrl, { allowInsecureHttp: true });
  if (normalized) return normalized;
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    else if (parsed.protocol === "ws:") parsed.protocol = "http:";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return trimmed;
  }
}

function hostProfileKey(hostOrId, relayUrl, pin = "") {
  if (hostOrId && typeof hostOrId === "object") {
    if (isOfficialTrustProfile(hostOrId)) {
      return `official\0${hostOrId.hostId || ""}`;
    }
    return `self\0${normalizeIdentityRelayUrl(hostOrId.relayUrl)}\0${normalizePin(hostOrId.pin)}\0${hostOrId.hostId || ""}`;
  }
  return `self\0${normalizeIdentityRelayUrl(relayUrl)}\0${normalizePin(pin)}\0${hostOrId || ""}`;
}

function encodeBase32HostId(bytes) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32HostId(hostId) {
  if (typeof hostId !== "string" || !COMPACT_HOST_ID_RE.test(hostId)) return null;
  const out = new Uint8Array(16);
  let bits = 0;
  let value = 0;
  let offset = 0;
  for (let i = 0; i < hostId.length; i += 1) {
    const idx = BASE32_DECODE[hostId[i]];
    if (idx === undefined) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      if (offset >= 16) return null;
      out[offset] = (value >>> bits) & 0xff;
      offset += 1;
    }
  }
  if (offset !== 16 || bits !== 2 || (value & 0x3) !== 0) return null;
  return encodeBase32HostId(out) === hostId ? out : null;
}

function encodeBase64UrlBytes(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += BASE64URL_ALPHABET[b0 >>> 2];
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)];
    if (has1) out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)];
    if (has2) out += BASE64URL_ALPHABET[b2 & 0x3f];
  }
  return out;
}

function decodeBase64UrlBytes(str) {
  if (typeof str !== "string" || str.length === 0 || str.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((str.length * 3) / 4));
  let offset = 0;
  for (let i = 0; i < str.length; i += 4) {
    const code0 = str.charCodeAt(i);
    const code1 = str.charCodeAt(i + 1);
    const c0 = code0 < 128 ? BASE64URL_DECODE[code0] : -1;
    const c1 = code1 < 128 ? BASE64URL_DECODE[code1] : -1;
    const has2 = i + 2 < str.length;
    const has3 = i + 3 < str.length;
    const code2 = has2 ? str.charCodeAt(i + 2) : -1;
    const code3 = has3 ? str.charCodeAt(i + 3) : -1;
    const c2 = has2 ? (code2 < 128 ? BASE64URL_DECODE[code2] : -1) : -2;
    const c3 = has3 ? (code3 < 128 ? BASE64URL_DECODE[code3] : -1) : -2;
    if (c0 < 0 || c1 < 0 || c2 === -1 || c3 === -1) return null;
    out[offset++] = (c0 << 2) | (c1 >>> 4);
    if (c2 >= 0) out[offset++] = ((c1 & 0x0f) << 4) | (c2 >>> 2);
    if (c3 >= 0) out[offset++] = ((c2 & 0x03) << 6) | c3;
  }
  return encodeBase64UrlBytes(out) === str ? out : null;
}

function normalizeEntryBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl);
    if (!["https:", "http:"].includes(parsed.protocol)) return "";
    const basePath = parsed.pathname.replace(/\/index\.html$/i, "").replace(/\/+$/, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return "";
  }
}

function defaultRelayUrlFromEntry(entryUrl) {
  const normalized = normalizeEntryBaseUrl(entryUrl);
  if (!normalized) return OFFICIAL_RELAY_URL;
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.toLowerCase() === OFFICIAL_WEB_ENTRY_HOST) {
      return OFFICIAL_RELAY_URL;
    }
    return normalized;
  } catch {
    return OFFICIAL_RELAY_URL;
  }
}

function normalizeCompactRelayParam(rawRelay) {
  const trimmed = String(rawRelay || "").trim();
  if (!trimmed) return "";
  const withScheme = /^(?:https?|wss?):\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (!["https:", "http:", "wss:", "ws:"].includes(parsed.protocol)) return "";
    parsed.search = "";
    parsed.hash = "";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return "";
  }
}

/**
 * Encode a compact `#2.<64c>[&r=...][&p=...][&n=...]` fragment (without leading `#`).
 * Returns `null` if `hostId` or `key` is non-canonical.
 */
export function encodeCompactRelayV2Fragment({
  hostId,
  key,
  relayUrl = "",
  webEntryUrl = "",
  pin = "",
  name = "",
}) {
  const hostBytes = decodeBase32HostId(hostId);
  const keyBytes = COMPACT_KEY_RE.test(key || "") ? decodeBase64UrlBytes(key) : null;
  if (!hostBytes || !keyBytes || keyBytes.byteLength !== 32) return null;
  const blob = encodeBase64UrlBytes(concatBytes(hostBytes, keyBytes));
  if (!COMPACT_BLOB_RE.test(blob)) return null;
  const parts = [`2.${blob}`];
  if (relayUrl) {
    const normalizedRelay = normalizeCompactRelayParam(relayUrl)
      .replace(/^wss:/i, "https:")
      .replace(/^ws:/i, "http:");
    if (!normalizedRelay) return null;
    const normalizedEntry = normalizeEntryBaseUrl(webEntryUrl);
    // Only omit `r=` for the default official relay (`ws.chost.dev`); non-default official
    // nodes keep their explicit route param while the display layer hides official URLs.
    const isDefaultOfficialRelay =
      normalizedRelay.toLowerCase() === OFFICIAL_RELAY_URL.toLowerCase();
    const officialEntry =
      !normalizedEntry ||
      new URL(normalizedEntry).hostname.toLowerCase() === OFFICIAL_WEB_ENTRY_HOST;
    const sameAsEntry = Boolean(normalizedEntry) && normalizedRelay === normalizedEntry;
    if (!((isDefaultOfficialRelay && officialEntry) || sameAsEntry)) {
      const shortVal = normalizedRelay.startsWith("https://")
        ? normalizedRelay.slice("https://".length)
        : normalizedRelay;
      const encodedRelay = encodeURIComponent(shortVal).replace(/%3A/gi, ":").replace(/%2F/gi, "/");
      parts.push(`r=${encodedRelay}`);
    }
  }
  const cleanPin = String(pin || "").trim();
  if (cleanPin) parts.push(`p=${encodeURIComponent(cleanPin)}`);
  const cleanName = String(name || "").trim();
  if (cleanName) parts.push(`n=${encodeURIComponent(cleanName)}`);
  return parts.join("&");
}

/**
 * Decode a compact `2.<64c>[&r=...][&p=...][&n=...]` fragment (with or without leading `#`).
 */
export function decodeCompactRelayV2Fragment(rawFragment, options = {}) {
  if (!rawFragment || typeof rawFragment !== "string") return null;
  const fragment = rawFragment.trim().replace(/^#/, "");
  if (!fragment.startsWith("2.")) return null;

  const ampIdx = fragment.indexOf("&");
  const blob = ampIdx >= 0 ? fragment.slice(2, ampIdx) : fragment.slice(2);
  const rest = ampIdx >= 0 ? fragment.slice(ampIdx + 1) : "";
  if (!COMPACT_BLOB_RE.test(blob)) return null;

  const bytes = decodeBase64UrlBytes(blob);
  if (!bytes || bytes.byteLength !== 48) return null;
  const hostId = encodeBase32HostId(bytes.subarray(0, 16));
  const key = encodeBase64UrlBytes(bytes.subarray(16, 48));
  if (!COMPACT_HOST_ID_RE.test(hostId) || !COMPACT_KEY_RE.test(key)) return null;

  const params = rest ? new URLSearchParams(rest) : new URLSearchParams();
  const rawRelay = (params.get("r") || params.get("relay") || "").trim();
  const pin = (params.get("p") || params.get("pin") || "").trim();
  const label = (params.get("n") || params.get("name") || "").trim();
  const relayUrl = rawRelay
    ? normalizeCompactRelayParam(rawRelay)
    : defaultRelayUrlFromEntry(options.entryUrl);
  if (!relayUrl) return null;
  return { relayUrl, hostId, key, pin, label };
}

/**
 * Parse either compact `#2.<64c>[&r=...][&p=...][&n=...]` (or bare `2.<64c>`) or legacy
 * `#v=2&relay=...&host=...&key=...[&pin=...][&name=...]` from a hash string, bare code, or full URL.
 */
export function parseFragmentProfile(raw, options = {}) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let fragment = trimmed;
  let entryUrl = options.entryUrl || "";
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    const beforeHash = trimmed.slice(0, hashIdx).trim();
    if (beforeHash) {
      entryUrl = beforeHash;
    }
    fragment = trimmed.slice(hashIdx + 1).trim();
  }
  if (!fragment) return null;

  if (fragment.startsWith("2.")) {
    return decodeCompactRelayV2Fragment(fragment, { entryUrl });
  }

  const params = new URLSearchParams(fragment);
  const version = params.get("v");
  const rawRelay = (params.get("relay") || "").trim();
  const hostId = (params.get("host") || "").trim();
  const key = (params.get("key") || "").trim();
  const pin = (params.get("pin") || "").trim();
  const label = (params.get("name") || "").trim();

  if (version && version !== "2") return null;
  if (!hostId || !key) return null;
  if (!rawRelay && version !== "2") return null;

  const relayUrl = rawRelay || defaultRelayUrlFromEntry(entryUrl);
  try {
    const parsed = new URL(relayUrl);
    if (!["https:", "http:", "wss:", "ws:"].includes(parsed.protocol)) return null;
  } catch {
    return null;
  }
  return { relayUrl, hostId, key, pin, label };
}

export function parsePasteInput(raw, options = {}) {
  return parseFragmentProfile(raw, options);
}

const NODE_DISCOVERY_COOLDOWN_MS = 10_000;
const NODE_CATALOG_TTL_MS = 60_000;
const NODE_CATALOG_STALE_FALLBACK_MS = 120_000;
const NODE_CATALOG_PERSISTED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PERSISTED_NODES_CATALOG_BYTES = 32 * 1024;
const NODE_CATALOG_FETCH_TIMEOUT_MS = 6_000;
const NODE_PROBE_TIMEOUT_MS = 6_500;
const NODE_PROBE_TOTAL_BUDGET_MS = 14_000;
const PINNED_CONNECT_TIMEOUT_MS = 2_500;
const PINNED_TOTAL_BUDGET_MS = 3_500;
const NODE_PROBE_CONCURRENCY = 4;
const NODE_PROBE_STAGGER_MS = 200;
const OFFICIAL_WEB_ENTRY_URL = "https://app.chost.dev";
const OFFICIAL_RELAY_DIRECTORY_SUFFIX = ".n.chost.dev";

let cachedNodesCatalog = {
  fetchedAt: 0,
  hasSuccess: false,
  nodes: [],
  pinnedNodes: [],
  fetchedViaBridge: false,
};

export function resetNodesCatalogCacheForTests({ clearStorage = true } = {}) {
  cachedNodesCatalog = {
    fetchedAt: 0,
    hasSuccess: false,
    nodes: [],
    pinnedNodes: [],
    fetchedViaBridge: false,
  };
  if (clearStorage) {
    try {
      localStorage.removeItem(NODES_CATALOG_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}

function readPersistedNodesCatalog() {
  try {
    const raw = localStorage.getItem(NODES_CATALOG_STORAGE_KEY);
    if (!raw || raw.length > MAX_PERSISTED_NODES_CATALOG_BYTES) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const fetchedAt =
      typeof parsed.fetchedAt === "number" && Number.isFinite(parsed.fetchedAt)
        ? parsed.fetchedAt
        : 0;
    if (fetchedAt <= 0 || Date.now() - fetchedAt > NODE_CATALOG_PERSISTED_MAX_AGE_MS) {
      return null;
    }
    const nodes = parseNodesCatalog({ nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [] });
    const pinnedNodes = parsePinnedNodesCatalog({
      pinnedNodes: Array.isArray(parsed.pinnedNodes) ? parsed.pinnedNodes : [],
    });
    if (nodes.length === 0 && pinnedNodes.length === 0) return null;
    return { fetchedAt, nodes, pinnedNodes };
  } catch {
    return null;
  }
}

function writePersistedNodesCatalog({ fetchedAt, nodes, pinnedNodes }) {
  try {
    let nextNodes = Array.isArray(nodes) ? nodes : [];
    let nextPinned = Array.isArray(pinnedNodes) ? pinnedNodes : [];
    const encodePayload = (n, p) =>
      JSON.stringify({
        version: 1,
        fetchedAt,
        nodes: n,
        ...(p.length > 0 ? { pinnedNodes: p } : {}),
      });
    let json = encodePayload(nextNodes, nextPinned);
    if (json.length > MAX_PERSISTED_NODES_CATALOG_BYTES) {
      while (json.length > MAX_PERSISTED_NODES_CATALOG_BYTES && nextPinned.length > 0) {
        nextPinned = nextPinned.slice(0, nextPinned.length - 1);
        json = encodePayload(nextNodes, nextPinned);
      }
      while (json.length > MAX_PERSISTED_NODES_CATALOG_BYTES && nextNodes.length > 0) {
        nextNodes = nextNodes.slice(0, nextNodes.length - 1);
        json = encodePayload(nextNodes, nextPinned);
      }
      if (json.length > MAX_PERSISTED_NODES_CATALOG_BYTES) return;
    }
    localStorage.setItem(NODES_CATALOG_STORAGE_KEY, json);
  } catch {
    // ignore storage quota errors
  }
}

function getKnownOfficialNodesCatalog() {
  if (cachedNodesCatalog.hasSuccess && cachedNodesCatalog.nodes.length > 0) {
    return cachedNodesCatalog.nodes;
  }
  return readPersistedNodesCatalog()?.nodes || [];
}

function getHealthyOfficialFallbackCandidates(profile, catalog) {
  if (!isOfficialTrustProfile(profile) || !Array.isArray(catalog) || catalog.length === 0) {
    return null;
  }
  const normalizedCurrent = normalizeCatalogRelayUrl(profile.relayUrl, {
    allowInsecureHttp: true,
  }).toLowerCase();
  if (!normalizedCurrent) return null;
  const currentEntry = catalog.find(
    (node) => node.tier === "official" && node.url.toLowerCase() === normalizedCurrent,
  );
  if (!currentEntry || currentEntry.healthy !== false) {
    return null;
  }
  const healthySiblings = resolveFailoverCandidateUrls(profile.relayUrl, catalog, {
    pin: profile.pin || "",
    trustDomain: profile.trustDomain || "",
  });
  return healthySiblings.length > 0 ? healthySiblings : null;
}

function loadLastPinnedNode(hostId) {
  if (!hostId) return null;
  try {
    const raw = localStorage.getItem(LAST_PINNED_NODE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const entry = parsed && typeof parsed === "object" ? parsed[hostId] : null;
    if (entry && typeof entry.url === "string" && typeof entry.pin === "string") {
      return { url: entry.url, pin: entry.pin };
    }
  } catch {
    // ignore
  }
  return null;
}

function saveLastPinnedNode(hostId, entry) {
  if (!hostId) return;
  try {
    const raw = localStorage.getItem(LAST_PINNED_NODE_KEY);
    const map = raw ? JSON.parse(raw) : {};
    const next = map && typeof map === "object" && !Array.isArray(map) ? { ...map } : {};
    if (entry && entry.url && entry.pin) {
      delete next[hostId];
      next[hostId] = { url: entry.url, pin: entry.pin };
      const keys = Object.keys(next);
      while (keys.length > 20) {
        delete next[keys.shift()];
      }
    } else {
      delete next[hostId];
    }
    localStorage.setItem(LAST_PINNED_NODE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

export function orderPinnedCandidatesForHost(pinnedNodes, hostId) {
  const healthy = (Array.isArray(pinnedNodes) ? pinnedNodes : []).filter(
    (node) => node && node.tier === "official" && node.healthy && node.url && node.pin,
  );
  if (healthy.length <= 1 || !hostId) return healthy;
  const remembered = loadLastPinnedNode(hostId);
  if (!remembered) return healthy;
  const matchIdx = healthy.findIndex(
    (node) =>
      node.url.toLowerCase() === remembered.url.toLowerCase() && node.pin === remembered.pin,
  );
  if (matchIdx <= 0) return healthy;
  return [healthy[matchIdx], ...healthy.slice(0, matchIdx), ...healthy.slice(matchIdx + 1)];
}

function normalizeCatalogRelayUrl(rawUrl, { allowInsecureHttp = false } = {}) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    else if (parsed.protocol === "ws:") parsed.protocol = "http:";
    if (parsed.protocol === "http:" && !allowInsecureHttp) return "";
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${basePath}`;
  } catch {
    return "";
  }
}

export function parseNodesCatalog(raw) {
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.nodes) ? raw.nodes : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim().toLowerCase() : "";
    if (!id || seen.has(id)) continue;
    // Reject plaintext http:// nodes in the official directory.
    const normalizedUrl = normalizeCatalogRelayUrl(String(item.url || ""), {
      allowInsecureHttp: false,
    });
    if (!normalizedUrl) continue;
    // First release: official tier only; reject community and unknown tiers.
    const rawTier =
      typeof item.tier === "string" && item.tier.trim().length > 0
        ? item.tier.trim().toLowerCase()
        : "official";
    if (rawTier !== "official") continue;
    const healthy = typeof item.healthy === "boolean" ? item.healthy : true;
    const legacyConnect = item.legacyConnect === false ? false : undefined;
    seen.add(id);
    out.push({
      id,
      url: normalizedUrl,
      region: typeof item.region === "string" ? item.region.trim() : "",
      label: typeof item.label === "string" ? item.label.trim() : "",
      tier: "official",
      healthy,
      ...(legacyConnect === false ? { legacyConnect: false } : {}),
    });
  }
  return out;
}

/**
 * Resolve official-only sibling relay URLs when a host cannot be reached on `failedRelayUrl`.
 * - Pinned self-signed profiles and self-hosted/private relays return `[]`.
 * - Recognizes official directory nodes (including retired `healthy: false` official URLs and
 *   `ws.chost.dev` / `*.n.chost.dev`), and returns only healthy official siblings.
 * - Never re-injects `ws.chost.dev` if the catalog explicitly marks it `healthy: false`.
 */
export function resolveFailoverCandidateUrls(
  failedRelayUrl,
  catalog,
  { pin = "", trustDomain = "" } = {},
) {
  if (pin || trustDomain === "self-hosted") return [];
  const normalizedFailed = normalizeCatalogRelayUrl(failedRelayUrl, {
    allowInsecureHttp: true,
  }).toLowerCase();
  if (!normalizedFailed) return [];

  const officialDefaultLower = OFFICIAL_RELAY_URL.toLowerCase();
  const list = Array.isArray(catalog) ? catalog : [];
  const matched = list.find(
    (n) => n.tier === "official" && n.url.toLowerCase() === normalizedFailed,
  );
  const isOfficialDefault = normalizedFailed === officialDefaultLower;
  let isOfficialSubdomain = false;
  try {
    isOfficialSubdomain = new URL(normalizedFailed).hostname
      .toLowerCase()
      .endsWith(OFFICIAL_RELAY_DIRECTORY_SUFFIX);
  } catch {
    isOfficialSubdomain = false;
  }
  if (!matched && !isOfficialDefault && !isOfficialSubdomain && trustDomain !== "official") {
    return [];
  }

  const candidates = [];
  const seen = new Set([normalizedFailed]);
  for (const node of list) {
    if (node.tier !== "official" || !node.healthy) continue;
    const key = node.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(node.url);
  }
  const defaultInCatalog = list.find(
    (node) => node.tier === "official" && node.url.toLowerCase() === officialDefaultLower,
  );
  if (!seen.has(officialDefaultLower) && !defaultInCatalog) {
    candidates.push(OFFICIAL_RELAY_URL);
  }
  return candidates;
}

/**
 * Resolve final-round legacy fallback official nodes (`healthy: false` unless explicitly disabled
 * with `legacyConnect: false`), prioritizing `https://ws.chost.dev` so newer clients can still
 * reach older desktop hosts that remain attached to the legacy official relay.
 */
export function resolveLegacyFallbackCandidateUrls(
  failedRelayUrl,
  catalog,
  { pin = "", trustDomain = "", excludeUrls = [] } = {},
) {
  if (normalizePin(pin) || trustDomain === "self-hosted") return [];
  const normalizedFailed = normalizeCatalogRelayUrl(failedRelayUrl, {
    allowInsecureHttp: true,
  }).toLowerCase();
  if (!normalizedFailed) return [];

  const officialDefaultLower = OFFICIAL_RELAY_URL.toLowerCase();
  const list = Array.isArray(catalog) ? catalog : [];
  const matched = list.find(
    (n) => n.tier === "official" && n.url.toLowerCase() === normalizedFailed,
  );
  const isOfficialDefault = normalizedFailed === officialDefaultLower;
  let isOfficialSubdomain = false;
  try {
    isOfficialSubdomain = new URL(normalizedFailed).hostname
      .toLowerCase()
      .endsWith(OFFICIAL_RELAY_DIRECTORY_SUFFIX);
  } catch {
    isOfficialSubdomain = false;
  }
  if (!matched && !isOfficialDefault && !isOfficialSubdomain && trustDomain !== "official") {
    return [];
  }

  const seen = new Set([normalizedFailed]);
  for (const excluded of Array.isArray(excludeUrls) ? excludeUrls : []) {
    const norm = normalizeCatalogRelayUrl(excluded, { allowInsecureHttp: true }).toLowerCase();
    if (norm) seen.add(norm);
  }

  const prioritized = [];
  const others = [];
  for (const node of list) {
    if (node.tier !== "official" || node.healthy !== false || node.legacyConnect === false) {
      continue;
    }
    const key = node.url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === officialDefaultLower) {
      prioritized.push(node.url);
    } else {
      others.push(node.url);
    }
  }
  return [...prioritized, ...others];
}

/**
 * Probe candidate relay nodes in parallel batches within a bounded total duration to locate
 * which node currently holds `hostId`.
 * - By default returns the first winning candidate URL string (closing all probe sockets).
 * - When `keepWinnerSocket: true`, keeps the winning socket open (detaching probe listeners)
 *   and returns `{ url, ws, pairedCdnBaseUrl }` so the caller can run the E2EE handshake directly
 *   on the winning connection without redialing or prematurely overwriting the saved card.
 */
export async function probeHostOnCandidateNodes({
  candidateUrls,
  candidates,
  hostId,
  WebSocketImpl = NativeWebSocket,
  createWebSocketImpl = null,
  timeoutMs = NODE_PROBE_TIMEOUT_MS,
  totalBudgetMs = NODE_PROBE_TOTAL_BUDGET_MS,
  concurrency = NODE_PROBE_CONCURRENCY,
  staggerMs = NODE_PROBE_STAGGER_MS,
  keepWinnerSocket = false,
}) {
  const normalizedCandidates =
    Array.isArray(candidates) && candidates.length > 0
      ? candidates
      : Array.isArray(candidateUrls)
        ? candidateUrls.map((url) => ({ url, pin: "" }))
        : [];
  if (
    normalizedCandidates.length === 0 ||
    !hostId ||
    (!WebSocketImpl && typeof createWebSocketImpl !== "function")
  ) {
    return null;
  }

  const totalCount = normalizedCandidates.length;
  const initialBurst = Math.min(totalCount, Math.max(1, concurrency));
  const budgetMs = Math.max(100, totalBudgetMs);
  const deadline = Date.now() + budgetMs;

  return new Promise((resolve) => {
    let settled = false;
    let nextIndex = 0;
    let completedCount = 0;
    const sockets = [];
    const perSocketTimers = new Set();
    let staggerTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(budgetTimer);
      if (staggerTimer !== null) {
        clearInterval(staggerTimer);
        staggerTimer = null;
      }
      for (const timer of perSocketTimers) {
        clearTimeout(timer);
      }
      perSocketTimers.clear();
      const keptWs = keepWinnerSocket && result ? result.ws : null;
      for (const ws of sockets) {
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws === keptWs) continue;
        try {
          ws.close(1000, "probe done");
        } catch {
          // ignore
        }
      }
      resolve(result);
    };

    const budgetTimer = setTimeout(() => finish(null), budgetMs);

    const launchNext = () => {
      if (settled || nextIndex >= totalCount) return false;
      const remainingBudget = deadline - Date.now();
      if (remainingBudget <= 50) {
        finish(null);
        return false;
      }
      const candidate = normalizedCandidates[nextIndex];
      nextIndex += 1;

      const candidateUrl = typeof candidate === "string" ? candidate : candidate?.url;
      const candidatePin = typeof candidate === "string" ? "" : candidate?.pin || "";
      const WsCtor =
        typeof createWebSocketImpl === "function"
          ? createWebSocketImpl({ url: candidateUrl, pin: candidatePin })
          : WebSocketImpl;

      let handled = false;
      let socketTimer = null;
      const doneOne = () => {
        if (handled || settled) return;
        handled = true;
        if (socketTimer !== null) {
          clearTimeout(socketTimer);
          perSocketTimers.delete(socketTimer);
          socketTimer = null;
        }
        completedCount += 1;
        if (completedCount >= totalCount) {
          finish(null);
          return;
        }
        launchNext();
      };

      if (!candidateUrl || !WsCtor) {
        doneOne();
        return true;
      }

      let ws;
      try {
        ws = new WsCtor(buildRelayConnectWsUrl(candidateUrl, hostId));
      } catch {
        doneOne();
        return true;
      }
      sockets.push(ws);

      const perSocketTimeout = Math.max(50, Math.min(timeoutMs, remainingBudget));
      socketTimer = setTimeout(() => {
        perSocketTimers.delete(socketTimer);
        socketTimer = null;
        if (!settled && !handled) {
          try {
            ws.close(1000, "probe timeout");
          } catch {
            // ignore
          }
          doneOne();
        }
      }, perSocketTimeout);
      perSocketTimers.add(socketTimer);

      ws.onmessage = (event) => {
        if (settled || handled || typeof event.data !== "string") return;
        try {
          const msg = JSON.parse(event.data);
          if (msg?.type === "paired") {
            handled = true;
            const pairedCdnBaseUrl =
              typeof msg.cdnBaseUrl === "string" ? msg.cdnBaseUrl.trim() : "";
            finish(
              keepWinnerSocket
                ? {
                    url: candidateUrl,
                    ...(candidatePin ? { pin: candidatePin } : {}),
                    ws,
                    pairedCdnBaseUrl,
                  }
                : candidateUrl,
            );
          }
        } catch {
          // ignore
        }
      };
      ws.onerror = doneOne;
      ws.onclose = doneOne;
      return true;
    };

    for (let i = 0; i < initialBurst; i += 1) {
      if (!launchNext()) break;
    }

    if (!settled && nextIndex < totalCount && staggerMs > 0) {
      staggerTimer = setInterval(() => {
        if (settled || nextIndex >= totalCount) {
          if (staggerTimer !== null) {
            clearInterval(staggerTimer);
            staggerTimer = null;
          }
          return;
        }
        launchNext();
      }, staggerMs);
    }
  });
}

export async function fetchNodesCatalog({
  force = false,
  timeoutMs = NODE_CATALOG_FETCH_TIMEOUT_MS,
  includePinned = false,
} = {}) {
  const bridge = getNativeRelayTransport();
  const formatResult = (nodes, pinnedNodes) => (includePinned ? { nodes, pinnedNodes } : nodes);
  const now = Date.now();

  if (bridge) {
    if (
      !force &&
      cachedNodesCatalog.hasSuccess &&
      cachedNodesCatalog.fetchedViaBridge &&
      now - cachedNodesCatalog.fetchedAt < NODE_CATALOG_TTL_MS
    ) {
      return formatResult(cachedNodesCatalog.nodes, cachedNodesCatalog.pinnedNodes);
    }
    const fallbackOnError = () => {
      if (
        cachedNodesCatalog.hasSuccess &&
        cachedNodesCatalog.fetchedViaBridge &&
        Date.now() - cachedNodesCatalog.fetchedAt <= NODE_CATALOG_STALE_FALLBACK_MS
      ) {
        return formatResult(cachedNodesCatalog.nodes, cachedNodesCatalog.pinnedNodes);
      }
      const persisted = readPersistedNodesCatalog();
      if (persisted) {
        return formatResult(persisted.nodes, persisted.pinnedNodes);
      }
      return formatResult([], []);
    };
    const res = await fetchJsonViaNativeBridge(bridge, {
      url: buildRelayNodesUrl(OFFICIAL_WEB_ENTRY_URL),
      timeoutMs: Math.max(50, timeoutMs),
    });
    if (!res.ok) return fallbackOnError();
    const json = res.data;
    const isValidContainer = Array.isArray(json) || (json && Array.isArray(json.nodes));
    if (!isValidContainer) return fallbackOnError();
    const nodes = parseNodesCatalog(json);
    const pinnedNodes = parsePinnedNodesCatalog(json);
    const fetchedAt = Date.now();
    cachedNodesCatalog = {
      fetchedAt,
      hasSuccess: true,
      nodes,
      pinnedNodes,
      fetchedViaBridge: true,
    };
    writePersistedNodesCatalog({ fetchedAt, nodes, pinnedNodes });
    return formatResult(nodes, pinnedNodes);
  }

  const fetchImpl = globalThis.fetch || NativeFetch;
  if (!fetchImpl) {
    if (cachedNodesCatalog.hasSuccess) {
      return formatResult(cachedNodesCatalog.nodes, []);
    }
    const persisted = readPersistedNodesCatalog();
    return formatResult(persisted ? persisted.nodes : [], []);
  }
  if (
    !force &&
    cachedNodesCatalog.hasSuccess &&
    now - cachedNodesCatalog.fetchedAt < NODE_CATALOG_TTL_MS
  ) {
    return formatResult(cachedNodesCatalog.nodes, []);
  }
  const fallbackOnError = () => {
    if (
      cachedNodesCatalog.hasSuccess &&
      Date.now() - cachedNodesCatalog.fetchedAt <= NODE_CATALOG_STALE_FALLBACK_MS
    ) {
      return formatResult(cachedNodesCatalog.nodes, []);
    }
    const persisted = readPersistedNodesCatalog();
    if (persisted) {
      return formatResult(persisted.nodes, []);
    }
    return formatResult([], []);
  };
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timer = null;
  try {
    const fetchPromise = fetchImpl(buildRelayNodesUrl(OFFICIAL_WEB_ENTRY_URL), {
      cache: "no-store",
      headers: { accept: "application/json" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(
        () => {
          try {
            controller?.abort();
          } catch {
            // ignore
          }
          reject(new Error("nodes catalog fetch timed out"));
        },
        Math.max(50, timeoutMs),
      );
    });
    const res = await Promise.race([fetchPromise, timeoutPromise]);
    if (!res || !res.ok) return fallbackOnError();
    const json = await res.json();
    const isValidContainer = Array.isArray(json) || (json && Array.isArray(json.nodes));
    if (!isValidContainer) return fallbackOnError();
    const parsed = parseNodesCatalog(json);
    const fetchedAt = Date.now();
    cachedNodesCatalog = {
      fetchedAt,
      hasSuccess: true,
      nodes: parsed,
      pinnedNodes: [],
      fetchedViaBridge: false,
    };
    writePersistedNodesCatalog({ fetchedAt, nodes: parsed, pinnedNodes: [] });
    return formatResult(parsed, []);
  } catch {
    return fallbackOnError();
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function notifyNativeOfficialRelayHint(hostId, nextRelayUrl) {
  if (!hostId || !nextRelayUrl) return false;
  try {
    const bridge =
      globalThis.__codexhostMobileHostSwitcher ||
      globalThis.__codexhostAndroidHostSwitcher ||
      globalThis.__codexhostNativeRelayTransport;
    if (bridge && typeof bridge.notifyOfficialRelayHint === "function") {
      bridge.notifyOfficialRelayHint(String(hostId), String(nextRelayUrl));
      return true;
    }
  } catch {
    // Older native shells without notifyOfficialRelayHint silently ignore.
  }
  return false;
}

export function readNativeStagedAttemptId() {
  try {
    const bridge =
      globalThis.__codexhostMobileHostSwitcher ||
      globalThis.__codexhostAndroidHostSwitcher ||
      globalThis.__codexhostNativeRelayTransport;
    if (!bridge) return "";
    if (typeof bridge.getStagedAttemptId === "function") {
      const value = bridge.getStagedAttemptId();
      return typeof value === "string" ? value.trim() : "";
    }
    if (typeof bridge.stagedAttemptId === "string") {
      return bridge.stagedAttemptId.trim();
    }
  } catch {
    // Older native shells without staged attempt tracking return empty.
  }
  return "";
}

export function notifyNativeStagedAttemptCancelled(attemptId) {
  const cleanId = typeof attemptId === "string" ? attemptId.trim() : "";
  if (!cleanId) return false;
  try {
    const bridge =
      globalThis.__codexhostMobileHostSwitcher ||
      globalThis.__codexhostAndroidHostSwitcher ||
      globalThis.__codexhostNativeRelayTransport;
    if (bridge && typeof bridge.clearStagedAttempt === "function") {
      bridge.clearStagedAttempt(cleanId);
      return true;
    }
  } catch {
    // Older native shells without clearStagedAttempt silently ignore.
  }
  return false;
}

export function notifyNativeSessionReady(hostId, relayUrl, attemptId = "") {
  if (!hostId || !relayUrl) return false;
  try {
    const bridge =
      globalThis.__codexhostMobileHostSwitcher ||
      globalThis.__codexhostAndroidHostSwitcher ||
      globalThis.__codexhostNativeRelayTransport;
    if (bridge && typeof bridge.notifySessionReady === "function") {
      const cleanAttemptId = typeof attemptId === "string" ? attemptId.trim() : "";
      if (cleanAttemptId) {
        bridge.notifySessionReady(String(hostId), String(relayUrl), cleanAttemptId);
      } else {
        bridge.notifySessionReady(String(hostId), String(relayUrl));
      }
      return true;
    }
  } catch {
    // Older native shells without notifySessionReady silently ignore.
  }
  return false;
}

export function migrateSavedHostRelayUrl(hostId, oldRelayUrl, nextRelayUrl, profileMeta = null) {
  if (!hostId || !nextRelayUrl) return null;
  const hosts = loadSavedHosts();
  const lookupProfile = {
    hostId,
    relayUrl: oldRelayUrl || "",
    ...(normalizePin(profileMeta?.pin) ? { pin: normalizePin(profileMeta.pin) } : {}),
    ...(profileMeta?.trustDomain ? { trustDomain: profileMeta.trustDomain } : {}),
  };
  let idx = hosts.findIndex((h) => matchesHostIdentity(h, lookupProfile));
  if (idx < 0 && !normalizePin(profileMeta?.pin) && isOfficialRelayUrl(nextRelayUrl)) {
    idx = hosts.findIndex((h) => isOfficialTrustProfile(h) && h.hostId === hostId);
  }
  if (idx < 0) return null;
  const current = hosts[idx];
  const isOfficial = isOfficialTrustProfile(current);
  if (
    !isOfficial &&
    normalizeIdentityRelayUrl(oldRelayUrl) === normalizeIdentityRelayUrl(nextRelayUrl)
  ) {
    return null;
  }
  if (normalizeIdentityRelayUrl(current.relayUrl) === normalizeIdentityRelayUrl(nextRelayUrl)) {
    if (isOfficial && isOfficialRelayUrl(nextRelayUrl)) {
      notifyNativeOfficialRelayHint(hostId, nextRelayUrl);
    }
    return current;
  }
  const migrated = {
    ...current,
    relayUrl: nextRelayUrl,
    ...(isOfficial ? { trustDomain: "official" } : {}),
  };
  hosts.splice(idx, 1);
  const dupIdx = hosts.findIndex((h) => matchesHostIdentity(h, migrated));
  if (dupIdx >= 0) hosts.splice(dupIdx, 1);
  hosts.unshift(migrated);
  saveHosts(hosts.slice(0, 20));
  const active = loadActiveHostRef();
  if (active && matchesHostIdentity(active, migrated)) {
    saveActiveHostRef(migrated);
  }
  if (isOfficial && isOfficialRelayUrl(nextRelayUrl)) {
    notifyNativeOfficialRelayHint(hostId, nextRelayUrl);
  }
  return migrated;
}

function hasPin(profile) {
  return normalizePin(profile?.pin).length > 0;
}

function isOfficialTrustProfile(profile) {
  if (!profile || typeof profile !== "object") return false;
  if (hasPin(profile)) return false;
  if (profile.trustDomain === "self-hosted") return false;
  if (profile.trustDomain === "official") return true;
  return Boolean(profile.relayUrl) && isOfficialRelayUrl(profile.relayUrl);
}

export function matchesHostIdentity(a, b) {
  if (!a || !b || a.hostId !== b.hostId) return false;
  const aOfficial = isOfficialTrustProfile(a);
  const bOfficial = isOfficialTrustProfile(b);
  if (aOfficial && bOfficial) return true;
  if (aOfficial || bOfficial) return false;
  return (
    normalizeIdentityRelayUrl(a.relayUrl) === normalizeIdentityRelayUrl(b.relayUrl) &&
    normalizePin(a.pin) === normalizePin(b.pin)
  );
}

function isOfficialRelayUrl(relayUrl) {
  if (!relayUrl) return true;
  try {
    const parsed = new URL(relayUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === OFFICIAL_RELAY_HOST || host.endsWith(OFFICIAL_RELAY_DIRECTORY_SUFFIX)) return true;
    const normalized = normalizeCatalogRelayUrl(relayUrl, {
      allowInsecureHttp: false,
    }).toLowerCase();
    const knownNodes = getKnownOfficialNodesCatalog();
    return Boolean(
      normalized &&
      knownNodes.some((n) => n.tier === "official" && n.url.toLowerCase() === normalized),
    );
  } catch {
    return false;
  }
}

function isIpLiteralUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const withScheme = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const host = new URL(withScheme).hostname.replace(/^\[|\]$/g, "");
    if (!host) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      return host.split(".").every((part) => Number(part) <= 255);
    }
    return host.includes(":");
  } catch {
    return false;
  }
}

function normalizeFallbackKeys(keys, primaryKey = "") {
  const out = [];
  const seen = new Set();
  const primary = typeof primaryKey === "string" ? primaryKey.trim() : "";
  if (primary) seen.add(primary);
  for (const raw of Array.isArray(keys) ? keys : []) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 8) break;
  }
  return out;
}

function mergeOfficialHostPair(existing, incoming) {
  const existingTime =
    typeof existing.lastConnectedAt === "number" && Number.isFinite(existing.lastConnectedAt)
      ? existing.lastConnectedAt
      : 0;
  const incomingTime =
    typeof incoming.lastConnectedAt === "number" && Number.isFinite(incoming.lastConnectedAt)
      ? incoming.lastConnectedAt
      : 0;
  const primary = incomingTime > existingTime ? incoming : existing;
  const secondary = primary === incoming ? existing : incoming;

  const primaryCustom =
    Boolean(primary.customLabel) &&
    typeof primary.label === "string" &&
    primary.label.trim().length > 0;
  const secondaryCustom =
    Boolean(secondary.customLabel) &&
    typeof secondary.label === "string" &&
    secondary.label.trim().length > 0;

  let label = primary.label;
  let customLabel = Boolean(primary.customLabel || secondary.customLabel);
  if (primaryCustom) {
    label = primary.label;
  } else if (secondaryCustom) {
    label = secondary.label;
  } else if (
    isDefaultGeneratedLabel(primary.label, primary.hostId) &&
    typeof secondary.label === "string" &&
    secondary.label.trim() &&
    !isDefaultGeneratedLabel(secondary.label, secondary.hostId)
  ) {
    label = secondary.label;
  } else if (!label && secondary.label) {
    label = secondary.label;
  }

  const maxConnectedAt = Math.max(existingTime, incomingTime);
  const lastConnectedAt =
    maxConnectedAt > 0
      ? maxConnectedAt
      : (primary.lastConnectedAt ?? secondary.lastConnectedAt ?? null);
  const platform =
    normalizeRemotePlatform(primary.platform) || normalizeRemotePlatform(secondary.platform);
  const primaryKey = primary.key || secondary.key;
  const fallbackKeys = normalizeFallbackKeys(
    [
      ...(Array.isArray(primary.fallbackKeys) ? primary.fallbackKeys : []),
      ...(secondary.key && secondary.key !== primaryKey ? [secondary.key] : []),
      ...(Array.isArray(secondary.fallbackKeys) ? secondary.fallbackKeys : []),
    ],
    primaryKey,
  );

  const merged = {
    ...secondary,
    ...primary,
    hostId: primary.hostId,
    relayUrl: primary.relayUrl || secondary.relayUrl,
    key: primaryKey,
    pin: "",
    label: label || shortHostLabel(primary.hostId),
    customLabel,
    lastConnectedAt,
    lastAppVersion: primary.lastAppVersion || secondary.lastAppVersion || "",
    trustDomain: "official",
    ...(platform ? { platform } : {}),
  };
  if (fallbackKeys.length > 0) {
    merged.fallbackKeys = fallbackKeys;
  } else {
    delete merged.fallbackKeys;
  }
  return merged;
}

function deduplicateSavedHosts(items) {
  const result = [];
  const officialIndexByHostId = new Map();
  let changed = false;

  for (const item of items) {
    if (isOfficialTrustProfile(item)) {
      const existingIdx = officialIndexByHostId.get(item.hostId);
      if (existingIdx !== undefined) {
        result[existingIdx] = mergeOfficialHostPair(result[existingIdx], item);
        changed = true;
      } else {
        officialIndexByHostId.set(item.hostId, result.length);
        result.push(item);
      }
    } else {
      result.push(item);
    }
  }
  return { hosts: result, changed };
}

function loadSavedHosts() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(
      (item) =>
        item &&
        typeof item.hostId === "string" &&
        typeof item.relayUrl === "string" &&
        typeof item.key === "string",
    );
    const { hosts, changed } = deduplicateSavedHosts(valid);
    if (changed) {
      saveHosts(hosts);
    }
    return hosts;
  } catch {
    return [];
  }
}

function saveHosts(hosts) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(hosts));
  } catch {
    // Storage quota or private mode; keep in memory.
  }
}

function stripTransientProfileFields(profile) {
  if (!profile || typeof profile !== "object") return profile;
  const copy = { ...profile };
  delete copy._stagedCredential;
  delete copy._stagedPreserveExistingLabel;
  delete copy._existingSnapshot;
  delete copy._nativeStagedAttemptId;
  return copy;
}

function upsertHost(profile) {
  const hosts = loadSavedHosts();
  const cleanIncoming = stripTransientProfileFields(profile);
  const idx = hosts.findIndex((h) => matchesHostIdentity(h, cleanIncoming));
  const existing = idx >= 0 ? hosts[idx] : null;
  const rawLabel =
    typeof cleanIncoming.label === "string" ? cleanIncoming.label.trim().slice(0, 64) : "";
  const keepExistingCustom =
    Boolean(existing?.customLabel) && (!rawLabel || cleanIncoming.preserveExistingCustomLabel);
  const label = keepExistingCustom
    ? existing.label
    : rawLabel || existing?.label || shortHostLabel(cleanIncoming.hostId);
  const customLabel = keepExistingCustom
    ? true
    : typeof cleanIncoming.customLabel === "boolean"
      ? cleanIncoming.customLabel
      : Boolean(existing?.customLabel);
  const platform =
    normalizeRemotePlatform(cleanIncoming.platform) || normalizeRemotePlatform(existing?.platform);
  const isOfficial = isOfficialTrustProfile(cleanIncoming) || isOfficialTrustProfile(existing);
  const trustDomain = isOfficial
    ? "official"
    : (cleanIncoming.trustDomain ?? existing?.trustDomain);
  const existingTime =
    typeof existing?.lastConnectedAt === "number" && Number.isFinite(existing.lastConnectedAt)
      ? existing.lastConnectedAt
      : 0;
  const incomingTime =
    typeof cleanIncoming.lastConnectedAt === "number" &&
    Number.isFinite(cleanIncoming.lastConnectedAt)
      ? cleanIncoming.lastConnectedAt
      : 0;
  const maxConnectedAt = Math.max(existingTime, incomingTime);
  const lastConnectedAt =
    maxConnectedAt > 0
      ? maxConnectedAt
      : (cleanIncoming.lastConnectedAt ?? existing?.lastConnectedAt ?? null);
  const clearFallbackKeys = cleanIncoming.clearFallbackKeys === true;
  const nextPin = normalizePin(cleanIncoming.pin ?? existing?.pin ?? "");
  const fallbackKeys = clearFallbackKeys
    ? []
    : normalizeFallbackKeys(
        [
          ...(Array.isArray(cleanIncoming.fallbackKeys) ? cleanIncoming.fallbackKeys : []),
          ...(Array.isArray(existing?.fallbackKeys) ? existing.fallbackKeys : []),
        ],
        cleanIncoming.key,
      );
  const accountDeviceId =
    typeof cleanIncoming.accountDeviceId === "string" && cleanIncoming.accountDeviceId.trim()
      ? cleanIncoming.accountDeviceId.trim()
      : typeof existing?.accountDeviceId === "string" && existing.accountDeviceId.trim()
        ? existing.accountDeviceId.trim()
        : "";
  const accountUserId =
    typeof cleanIncoming.accountUserId === "string" && cleanIncoming.accountUserId.trim()
      ? cleanIncoming.accountUserId.trim()
      : typeof existing?.accountUserId === "string" && existing.accountUserId.trim()
        ? existing.accountUserId.trim()
        : "";
  const shareFingerprint =
    typeof cleanIncoming.shareFingerprint === "string" && cleanIncoming.shareFingerprint.trim()
      ? cleanIncoming.shareFingerprint.trim()
      : typeof existing?.shareFingerprint === "string" && existing.shareFingerprint.trim()
        ? existing.shareFingerprint.trim()
        : "";
  const credentialSource =
    cleanIncoming.credentialSource === "manual"
      ? ""
      : existing
        ? existing.credentialSource === "account"
          ? "account"
          : ""
        : cleanIncoming.credentialSource === "account"
          ? "account"
          : "";
  const entry = {
    ...(existing && typeof existing === "object" ? stripTransientProfileFields(existing) : {}),
    hostId: cleanIncoming.hostId,
    relayUrl: cleanIncoming.relayUrl,
    key: cleanIncoming.key,
    pin: nextPin,
    label,
    customLabel,
    lastConnectedAt,
    lastAppVersion: cleanIncoming.lastAppVersion ?? existing?.lastAppVersion ?? "",
    ...(trustDomain ? { trustDomain } : {}),
    ...(platform ? { platform } : {}),
    ...(accountDeviceId ? { accountDeviceId } : {}),
    ...(accountUserId ? { accountUserId } : {}),
    ...(shareFingerprint ? { shareFingerprint } : {}),
  };
  if (credentialSource === "account") {
    entry.credentialSource = "account";
  } else {
    delete entry.credentialSource;
  }
  delete entry.preserveExistingCustomLabel;
  delete entry.clearFallbackKeys;
  if (fallbackKeys.length > 0) {
    entry.fallbackKeys = fallbackKeys;
  } else {
    delete entry.fallbackKeys;
  }
  if (idx >= 0) {
    hosts.splice(idx, 1);
  }
  hosts.unshift(entry);
  saveHosts(hosts.slice(0, 20));
  return entry;
}

function buildHostIdentityRef(hostId, relayUrl, profileMeta = null) {
  const pin = normalizePin(profileMeta?.pin);
  return {
    hostId,
    relayUrl,
    ...(pin ? { pin } : {}),
    ...(profileMeta?.trustDomain ? { trustDomain: profileMeta.trustDomain } : {}),
  };
}

function findMatchingHostIndex(hosts, hostId, relayUrl, profileMeta = null) {
  const hasExplicitMeta = hasPin(profileMeta) || Boolean(profileMeta?.trustDomain);
  const targetRef = buildHostIdentityRef(hostId, relayUrl, profileMeta);
  if (hasExplicitMeta) {
    return hosts.findIndex((h) => matchesHostIdentity(h, targetRef));
  }
  if (relayUrl) {
    const normalizedRelay = normalizeIdentityRelayUrl(relayUrl);
    const exactIdx = hosts.findIndex(
      (h) => h.hostId === hostId && normalizeIdentityRelayUrl(h.relayUrl) === normalizedRelay,
    );
    if (exactIdx >= 0) return exactIdx;
  }
  return hosts.findIndex((h) => matchesHostIdentity(h, targetRef));
}

export function prepareIncomingLinkProfile(
  incoming,
  { explicitUserLabel = false, ephemeral = false, nativeStagedAttemptId = "" } = {},
) {
  const hosts = loadSavedHosts();
  const normalizedPin = normalizePin(incoming.pin);
  const cleanNativeAttemptId =
    typeof nativeStagedAttemptId === "string" ? nativeStagedAttemptId.trim() : "";
  const candidate = {
    ...incoming,
    pin: normalizedPin,
  };
  const existing = hosts.find((h) => matchesHostIdentity(h, candidate)) || null;
  const rawLabel = typeof incoming.label === "string" ? incoming.label.trim().slice(0, 64) : "";
  const hasNonDefaultIncomingLabel =
    Boolean(rawLabel) && !isDefaultGeneratedLabel(rawLabel, incoming.hostId);

  if (ephemeral) {
    return {
      relayUrl: candidate.relayUrl,
      hostId: candidate.hostId,
      key: candidate.key,
      pin: normalizedPin,
      label: rawLabel || existing?.label || shortHostLabel(candidate.hostId),
      customLabel: explicitUserLabel ? hasNonDefaultIncomingLabel : Boolean(existing?.customLabel),
      ephemeral: true,
      lastConnectedAt: null,
      lastAppVersion: "",
      ...(isOfficialTrustProfile(candidate)
        ? { trustDomain: "official" }
        : candidate.trustDomain
          ? { trustDomain: candidate.trustDomain }
          : {}),
    };
  }

  if (!existing && !cleanNativeAttemptId) {
    return upsertHost({
      ...candidate,
      label: rawLabel,
      customLabel: hasNonDefaultIncomingLabel,
      credentialSource: "manual",
    });
  }

  if (existing && existing.key === candidate.key && !cleanNativeAttemptId) {
    const keepCustom = Boolean(existing.customLabel) && !explicitUserLabel;
    const nextLabel = keepCustom
      ? existing.label
      : rawLabel || existing.label || shortHostLabel(candidate.hostId);
    const nextCustomLabel = keepCustom
      ? true
      : explicitUserLabel && hasNonDefaultIncomingLabel
        ? true
        : Boolean(existing.customLabel || hasNonDefaultIncomingLabel);
    return upsertHost({
      ...candidate,
      label: nextLabel,
      customLabel: nextCustomLabel,
      preserveExistingCustomLabel: keepCustom,
      lastConnectedAt: existing.lastConnectedAt ?? null,
      credentialSource: "manual",
    });
  }

  // Existing card has a different key (or native shell staged this attempt for verification):
  // NEVER overwrite localStorage before E2EE handshake succeeds.
  const preserveExistingCustomLabel = Boolean(existing?.customLabel) && !explicitUserLabel;
  const stagedLabel = preserveExistingCustomLabel
    ? existing.label
    : rawLabel || existing?.label || shortHostLabel(candidate.hostId);
  const stagedCustomLabel = preserveExistingCustomLabel
    ? true
    : explicitUserLabel && hasNonDefaultIncomingLabel
      ? true
      : Boolean(existing?.customLabel || hasNonDefaultIncomingLabel);
  const isOfficial = isOfficialTrustProfile(candidate) || isOfficialTrustProfile(existing);
  const trustDomain = isOfficial ? "official" : (candidate.trustDomain ?? existing?.trustDomain);

  return {
    ...(existing ? stripTransientProfileFields(existing) : {}),
    hostId: candidate.hostId,
    relayUrl: candidate.relayUrl,
    key: candidate.key,
    pin: normalizedPin,
    label: stagedLabel,
    customLabel: stagedCustomLabel,
    ephemeral: false,
    ...(trustDomain ? { trustDomain } : {}),
    _stagedCredential: true,
    _stagedPreserveExistingLabel: preserveExistingCustomLabel,
    ...(existing ? { _existingSnapshot: stripTransientProfileFields(existing) } : {}),
    ...(cleanNativeAttemptId ? { _nativeStagedAttemptId: cleanNativeAttemptId } : {}),
  };
}

function saveStagedSessionProfile(profile) {
  try {
    if (!profile) {
      sessionStorage.removeItem(STAGED_LINK_SESSION_KEY);
      return;
    }
    sessionStorage.setItem(STAGED_LINK_SESSION_KEY, JSON.stringify(profile));
  } catch {
    // ignore
  }
}

function consumeStagedSessionProfile() {
  try {
    const raw = sessionStorage.getItem(STAGED_LINK_SESSION_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(STAGED_LINK_SESSION_KEY);
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.hostId === "string" &&
      typeof parsed.relayUrl === "string" &&
      typeof parsed.key === "string"
    ) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export function renameHost(hostId, relayUrl, nextLabel, profileMeta = null) {
  const cleaned = String(nextLabel || "")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .slice(0, 64)
    .trim();
  if (!cleaned) return null;
  const hosts = loadSavedHosts();
  const idx = findMatchingHostIndex(hosts, hostId, relayUrl, profileMeta);
  if (idx < 0) return null;
  const updated = {
    ...hosts[idx],
    label: cleaned,
    customLabel: true,
  };
  hosts[idx] = updated;
  saveHosts(hosts);
  return updated;
}

export function clearAllHosts() {
  saveHosts([]);
  saveActiveHostRef(null);
}

function loadActiveHostRef() {
  try {
    const raw = localStorage.getItem(ACTIVE_HOST_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.hostId === "string" && typeof parsed.relayUrl === "string") {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

function saveActiveHostRef(profile) {
  try {
    if (!profile) {
      localStorage.removeItem(ACTIVE_HOST_KEY);
      return;
    }
    const payload = buildHostIdentityRef(profile.hostId, profile.relayUrl, profile);
    localStorage.setItem(ACTIVE_HOST_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
}

function removeHost(hostId, relayUrl, profileMeta = null) {
  const targetRef = buildHostIdentityRef(hostId, relayUrl, profileMeta);
  const hosts = loadSavedHosts().filter((h) => !matchesHostIdentity(h, targetRef));
  saveHosts(hosts);
  const active = loadActiveHostRef();
  if (active && matchesHostIdentity(active, targetRef)) {
    saveActiveHostRef(null);
  }
  return hosts;
}

function shortHostLabel(hostId) {
  if (!hostId) return "Computer";
  return hostId.length > 12 ? `Host ${hostId.slice(0, 8)}` : hostId;
}

function formatRelayHost(relayUrl) {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

export function normalizeRemotePlatform(raw) {
  if (typeof raw !== "string") return "";
  const lower = raw.trim().toLowerCase();
  if (lower === "darwin" || lower === "mac" || lower === "macos" || lower.startsWith("darwin-")) {
    return "mac";
  }
  if (
    lower === "win32" ||
    lower === "windows" ||
    lower.startsWith("win32-") ||
    lower.startsWith("windows-")
  ) {
    return "windows";
  }
  if (lower === "linux" || lower.startsWith("linux-")) {
    return "linux";
  }
  return "";
}

export function inferHostPlatform(profile) {
  const explicit = normalizeRemotePlatform(profile?.platform);
  if (explicit) return explicit;
  const text = String(profile?.label || "");
  if (/\bmac(?:book|studio|mini|pro|air)?\b|imac|darwin|macos|macbook|deMac/i.test(text)) {
    return "mac";
  }
  if (/\bwin(?:dows|10|11)?\b|^win-|^desktop-|surface|thinkpad/i.test(text)) {
    return "windows";
  }
  if (
    /linux|ubuntu|debian|centos|fedora|arch|alpine|rocky|alma|vps|server|cloud|rack|nas|^vm-|node\b/i.test(
      text,
    )
  ) {
    return "linux";
  }
  return "unknown";
}

function maskAccessKey(key) {
  if (!key) return "";
  if (key.length <= 6) return "••••••";
  return `${"•".repeat(12)}${key.slice(-4)}`;
}

/**
 * Create a same-origin WebSocket proxy constructor that preserves `instanceof WebSocket`
 * without invoking native brand-checked getters/setters and tracks outbound `bufferedAmount`.
 */
export function createProxiedWebSocketClass(getSession, BaseWebSocket = NativeWebSocket) {
  const createCloseEvent = (code, reason, wasClean) => {
    if (typeof CloseEvent === "function") {
      return new CloseEvent("close", { code, reason, wasClean });
    }
    const ev = new Event("close");
    ev.code = code;
    ev.reason = reason;
    ev.wasClean = wasClean;
    return ev;
  };

  class TunnelWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url, protocols) {
      super();
      const { baseHref } = getPageOriginAndBase();
      const parsed = new URL(String(url), baseHref);

      this._url = parsed.toString();
      this._readyState = 0;
      this._bufferedAmount = 0;
      this._extensions = "";
      this._protocol = "";
      this._binaryType = "blob";
      this._onopen = null;
      this._onmessage = null;
      this._onerror = null;
      this._onclose = null;
      this._sendQueue = Promise.resolve();

      const session = getSession();
      if (!session) {
        queueMicrotask(() => {
          this._readyState = 3;
          this._emit("error", new Event("error"));
          this._emit("close", createCloseEvent(1006, "Tunnel inactive", false));
        });
        return;
      }

      const path = `${parsed.pathname}${parsed.search}`;
      const protoList = Array.isArray(protocols) ? protocols : protocols ? [protocols] : [];

      this._handle = session.openWebSocket({
        path,
        protocols: protoList,
        onOpen: (protocol) => {
          if (this._readyState !== 0) return;
          this._protocol = protocol || "";
          this._readyState = 1;
          this._emit("open", new Event("open"));
        },
        onMessage: (data, isBinary) => {
          if (this._readyState !== 1) return;
          let payload = data;
          if (isBinary) {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            if (this._binaryType === "arraybuffer") {
              payload = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            } else {
              payload = new Blob([bytes]);
            }
          }
          this._emit("message", new MessageEvent("message", { data: payload }));
        },
        onError: () => {
          this._emit("error", new Event("error"));
        },
        onClose: (code, reason) => {
          if (this._readyState === 3) return;
          this._readyState = 3;
          this._emit(
            "close",
            createCloseEvent(typeof code === "number" ? code : 1000, reason || "", code === 1000),
          );
        },
      });
    }

    get CONNECTING() {
      return 0;
    }

    get OPEN() {
      return 1;
    }

    get CLOSING() {
      return 2;
    }

    get CLOSED() {
      return 3;
    }

    get url() {
      return this._url;
    }

    get readyState() {
      return this._readyState;
    }

    get bufferedAmount() {
      return this._bufferedAmount;
    }

    get extensions() {
      return this._extensions;
    }

    get protocol() {
      return this._protocol;
    }

    get binaryType() {
      return this._binaryType;
    }

    set binaryType(val) {
      if (val === "blob" || val === "arraybuffer") {
        this._binaryType = val;
      }
    }

    get onopen() {
      return this._onopen;
    }

    set onopen(fn) {
      this._onopen = typeof fn === "function" ? fn : null;
    }

    get onmessage() {
      return this._onmessage;
    }

    set onmessage(fn) {
      this._onmessage = typeof fn === "function" ? fn : null;
    }

    get onerror() {
      return this._onerror;
    }

    set onerror(fn) {
      this._onerror = typeof fn === "function" ? fn : null;
    }

    get onclose() {
      return this._onclose;
    }

    set onclose(fn) {
      this._onclose = typeof fn === "function" ? fn : null;
    }

    _emit(type, event) {
      const handler = this[`_on${type}`];
      if (typeof handler === "function") {
        try {
          handler.call(this, event);
        } catch (err) {
          console.error(err);
        }
      }
      this.dispatchEvent(event);
    }

    _enqueueSend(byteLen, sendFn) {
      this._bufferedAmount += byteLen;
      const run = () => Promise.resolve().then(sendFn);
      const next = this._sendQueue.then(run, run);
      this._sendQueue = next.catch(() => {});
      void next
        .catch(() => {})
        .finally(() => {
          this._bufferedAmount = Math.max(0, this._bufferedAmount - byteLen);
        });
    }

    send(data) {
      if (this._readyState !== 1 || !this._handle) {
        throw new DOMException("WebSocket is not open", "InvalidStateError");
      }
      const handle = this._handle;
      if (typeof data === "string") {
        const byteLen = utf8Encode(data).byteLength;
        this._enqueueSend(byteLen, () => handle.sendText(data));
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        const byteLen = data.size;
        this._enqueueSend(byteLen, async () => {
          const buf = await data.arrayBuffer();
          return handle.sendBinary(new Uint8Array(buf));
        });
      } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        const copy =
          data instanceof ArrayBuffer
            ? new Uint8Array(data).slice()
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
        this._enqueueSend(copy.byteLength, () => handle.sendBinary(copy));
      } else {
        const str = String(data);
        const byteLen = utf8Encode(str).byteLength;
        this._enqueueSend(byteLen, () => handle.sendText(str));
      }
    }

    close(code = 1000, reason = "") {
      if (this._readyState === 2 || this._readyState === 3) return;
      this._readyState = 2;
      const handle = this._handle;
      const closeDone = this._sendQueue
        .catch(() => {})
        .then(() => {
          if (handle) handle.close(code, reason);
        });
      this._sendQueue = closeDone.catch(() => {});
      void closeDone.finally(() => {
        if (this._readyState !== 3) {
          this._readyState = 3;
          this._emit("close", createCloseEvent(code, reason, code === 1000));
        }
      });
    }
  }

  if (BaseWebSocket && BaseWebSocket.prototype) {
    Object.setPrototypeOf(TunnelWebSocket.prototype, BaseWebSocket.prototype);
  }

  function ProxiedWebSocket(url, protocols) {
    const { baseHref } = getPageOriginAndBase();
    const pageUrl = new URL(baseHref);
    const resolved = new URL(String(url), pageUrl);
    const sameOrigin =
      resolved.host === pageUrl.host &&
      ((resolved.protocol === "wss:" && pageUrl.protocol === "https:") ||
        (resolved.protocol === "ws:" && pageUrl.protocol === "http:"));

    if (sameOrigin && getSession()) {
      return new TunnelWebSocket(resolved.toString(), protocols);
    }
    return protocols === undefined ? new BaseWebSocket(url) : new BaseWebSocket(url, protocols);
  }

  ProxiedWebSocket.CONNECTING = 0;
  ProxiedWebSocket.OPEN = 1;
  ProxiedWebSocket.CLOSING = 2;
  ProxiedWebSocket.CLOSED = 3;
  if (BaseWebSocket && BaseWebSocket.prototype) {
    ProxiedWebSocket.prototype = BaseWebSocket.prototype;
  } else {
    ProxiedWebSocket.prototype = TunnelWebSocket.prototype;
  }

  return ProxiedWebSocket;
}

/**
 * Install transparent same-origin WebSocket proxy that bridges `/api/remote.mux`
 * and any other same-origin WS connections over the active E2EE Mux session.
 */
function installWebSocketProxy(getSession) {
  if (globalThis.__CODEXHOST_WS_PROXY_INSTALLED__) return;
  globalThis.__CODEXHOST_WS_PROXY_INSTALLED__ = true;
  globalThis.WebSocket = createProxiedWebSocketClass(getSession, NativeWebSocket);
}

/**
 * Query `<relay>/v2/info` (best-effort) to learn `cdnBaseUrl`.
 */
export async function fetchRelayInfo(relayUrl, { pin = "" } = {}) {
  try {
    const infoUrl = buildRelayInfoUrl(relayUrl);
    const bridge = getNativeRelayTransport();
    if (bridge && (pin || isOfficialRelayUrl(relayUrl))) {
      const res = await fetchJsonViaNativeBridge(bridge, {
        url: infoUrl,
        pin,
        timeoutMs: 4000,
      });
      if (!res.ok || !res.data || typeof res.data !== "object") return { cdnBaseUrl: "" };
      return {
        cdnBaseUrl: typeof res.data.cdnBaseUrl === "string" ? res.data.cdnBaseUrl.trim() : "",
        version: typeof res.data.version === "string" ? res.data.version : "",
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(infoUrl, {
        mode: "cors",
        credentials: "omit",
        signal: controller.signal,
      });
      if (!res.ok) return { cdnBaseUrl: "" };
      const data = await res.json();
      return {
        cdnBaseUrl: typeof data.cdnBaseUrl === "string" ? data.cdnBaseUrl.trim() : "",
        version: typeof data.version === "string" ? data.version : "",
      };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { cdnBaseUrl: "" };
  }
}

function isSwPermanentlyBlockedError(err) {
  if (!err) return false;
  if (err.name === "SecurityError") return true;
  const msg = typeof err.message === "string" ? err.message : "";
  return /securityerror|ssl certificate error/i.test(msg);
}

/**
 * Manage Service Worker registration with deduplication and permanent SecurityError caching
 * (e.g., self-signed TLS certificates where repeated register() calls spam console errors).
 */
export function createSwRegistrationController(
  getServiceWorker = () =>
    typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : null,
) {
  let permanentlyBlocked = false;
  let blockedError = null;
  let pendingPromise = null;

  const register = () => {
    if (permanentlyBlocked) {
      return Promise.reject(
        blockedError || new DOMException("Service Worker registration is blocked", "SecurityError"),
      );
    }
    const sw = getServiceWorker();
    if (!sw || typeof sw.register !== "function") {
      return Promise.reject(new Error("Service Worker is required for Relay v2 remote access"));
    }
    if (pendingPromise) return pendingPromise;

    let rawAttempt;
    try {
      rawAttempt = Promise.resolve(sw.register("/sw.js", { scope: "/" }));
    } catch (syncErr) {
      rawAttempt = Promise.reject(syncErr);
    }

    const attempt = rawAttempt
      .catch((err) => {
        if (isSwPermanentlyBlockedError(err)) {
          permanentlyBlocked = true;
          blockedError = err;
        }
        throw err;
      })
      .finally(() => {
        if (pendingPromise === attempt) {
          pendingPromise = null;
        }
      });

    pendingPromise = attempt;
    return attempt;
  };

  const kickOffEarly = () => {
    if (permanentlyBlocked) return null;
    const sw = getServiceWorker();
    if (!sw || typeof sw.register !== "function") return null;
    return register().catch(() => null);
  };

  return {
    register,
    kickOffEarly,
    isPermanentlyBlocked: () => permanentlyBlocked,
  };
}

/**
 * Kick off Service Worker registration immediately so it downloads & activates
 * in parallel with the E2EE WebSocket handshake rather than sequentially after.
 */
const swRegistrationController = createSwRegistrationController();
const earlySwRegisterPromise = swRegistrationController.kickOffEarly();

/**
 * Register `/sw.js` and bind a MessageChannel bridging HTTP fetches to `session`.
 */
export async function registerAndBindServiceWorker(
  session,
  { appVersion, hostId = "", cdnBaseUrl = "", assetIntegrity = {}, serviceWorker = null },
) {
  const sw =
    serviceWorker ||
    (typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : null);
  if (!sw || (!serviceWorker && swRegistrationController.isPermanentlyBlocked())) {
    throw new Error("Service Worker is required for Relay v2 remote access");
  }

  const earlyRegistration =
    !serviceWorker && earlySwRegisterPromise ? await earlySwRegisterPromise : null;
  const registration =
    earlyRegistration ||
    (serviceWorker
      ? await sw.register("/sw.js", { scope: "/" })
      : await swRegistrationController.register());
  const readyReg = await sw.ready;
  const worker =
    readyReg.active || registration.active || registration.installing || registration.waiting;
  if (!worker) {
    throw new Error("Service Worker failed to activate");
  }

  // Wait briefly for clients.claim() to take control on first visit.
  if (!sw.controller) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      sw.addEventListener(
        "controllerchange",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }

  let currentPort = null;
  let activeWorker = null;
  let currentCdnBaseUrl = cdnBaseUrl || "";
  let currentAssetIntegrity = mergeIntegrityMaps(assetIntegrity);
  const activeCancels = new Map();
  let unbound = false;
  let inFlightBind = null;
  let inFlightVerify = null;
  let bindGeneration = 0;
  let lastBoundAt = 0;
  const REBIND_COALESCE_MS = 500;

  const isStreamingContentType = (rawHeaders) => {
    if (!rawHeaders || typeof rawHeaders !== "object") return false;
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k.toLowerCase() === "content-type") {
        const ct = String(Array.isArray(v) ? v[0] : v).toLowerCase();
        return (
          ct.includes("text/event-stream") ||
          ct.includes("application/x-ndjson") ||
          ct.includes("multipart/x-mixed-replace")
        );
      }
    }
    return false;
  };

  const parseContentLength = (rawHeaders) => {
    if (!rawHeaders || typeof rawHeaders !== "object") return -1;
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k.toLowerCase() === "content-length") {
        const value = Number(Array.isArray(v) ? v[0] : v);
        return Number.isFinite(value) && value >= 0 ? value : -1;
      }
    }
    return -1;
  };

  const toTransferBuffer = (chunk) =>
    chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
      ? chunk.buffer
      : chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);

  const bindToWorker = async (targetWorker, options = {}) => {
    const force = Boolean(options.force);
    if (unbound || !targetWorker) return;
    if (inFlightBind && inFlightBind.worker === targetWorker) {
      return await inFlightBind.promise;
    }
    if (
      !force &&
      currentPort &&
      activeWorker === targetWorker &&
      Date.now() - lastBoundAt < REBIND_COALESCE_MS
    ) {
      return;
    }

    bindGeneration += 1;
    const run = (async () => {
      activeWorker = targetWorker;
      if (currentPort) {
        try {
          currentPort.close();
        } catch {
          // ignore
        }
        currentPort = null;
      }

      const channel = new MessageChannel();
      const pagePort = channel.port1;
      currentPort = pagePort;

      pagePort.onmessage = (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "HTTP_ABORT" && typeof msg.id === "number") {
          const cancel = activeCancels.get(msg.id);
          if (cancel) {
            activeCancels.delete(msg.id);
            cancel();
          }
          return;
        }
        if (msg.type !== "HTTP_REQ") return;

        let streaming = false;
        let status = 200;
        let resHeaders = {};
        const chunks = [];
        let totalLen = 0;

        const startStreaming = () => {
          if (streaming) return;
          streaming = true;
          pagePort.postMessage({
            type: "RES_STREAM_HEAD",
            id: msg.id,
            status,
            headers: resHeaders,
          });
          for (const buffered of chunks.splice(0)) {
            const buf = toTransferBuffer(buffered);
            pagePort.postMessage({ type: "RES_STREAM_CHUNK", id: msg.id, chunk: buf }, [buf]);
          }
        };

        const cancel = session.openHttpStream({
          method: msg.method,
          path: msg.path,
          headers: msg.headers,
          body: msg.body ? new Uint8Array(msg.body) : null,
          onHead(head) {
            status = head.status;
            resHeaders = head.headers;
            if (
              isStreamingContentType(resHeaders) ||
              parseContentLength(resHeaders) > STREAM_BODY_THRESHOLD
            ) {
              startStreaming();
            }
          },
          onChunk(chunk) {
            if (streaming) {
              const buf = toTransferBuffer(chunk);
              pagePort.postMessage({ type: "RES_STREAM_CHUNK", id: msg.id, chunk: buf }, [buf]);
              return;
            }
            chunks.push(chunk);
            totalLen += chunk.byteLength;
            if (totalLen > STREAM_BODY_THRESHOLD) {
              startStreaming();
            }
          },
          onEnd() {
            activeCancels.delete(msg.id);
            if (streaming) {
              pagePort.postMessage({ type: "RES_STREAM_END", id: msg.id });
              return;
            }
            const merged = new Uint8Array(totalLen);
            let offset = 0;
            for (const part of chunks) {
              merged.set(part, offset);
              offset += part.byteLength;
            }
            const buf = merged.buffer;
            pagePort.postMessage(
              {
                id: msg.id,
                ok: true,
                status,
                headers: resHeaders,
                body: buf,
              },
              [buf],
            );
          },
          onError(err) {
            activeCancels.delete(msg.id);
            const errorText = err && err.message ? err.message : String(err);
            if (streaming) {
              pagePort.postMessage({ type: "RES_STREAM_ERR", id: msg.id, error: errorText });
            } else {
              pagePort.postMessage({ id: msg.id, ok: false, error: errorText });
            }
          },
        });
        activeCancels.set(msg.id, cancel);
      };
      pagePort.start();

      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sw.removeEventListener("message", onMsg);
          resolve();
        };
        const onMsg = (ev) => {
          if (ev.data && ev.data.type === "TUNNEL_BOUND") {
            done();
          }
        };
        const timer = setTimeout(done, 1000);
        sw.addEventListener("message", onMsg);
        targetWorker.postMessage(
          {
            type: "BIND_TUNNEL",
            hostId: hostId || session.hostId || "",
            appVersion,
            cdnBaseUrl: currentCdnBaseUrl,
            assetIntegrity: currentAssetIntegrity,
          },
          [channel.port2],
        );
      });
      if (!unbound && currentPort === pagePort) {
        lastBoundAt = Date.now();
      }
    })();

    const pending = { worker: targetWorker, promise: run };
    inFlightBind = pending;
    try {
      await run;
    } finally {
      if (inFlightBind === pending) {
        inFlightBind = null;
      }
    }
  };

  const onControllerChange = () => {
    if (unbound) return;
    const nextController = sw.controller;
    if (nextController) {
      void bindToWorker(nextController, { force: true });
    }
  };
  const onWorkerMessage = (event) => {
    if (unbound || !event.data) return;
    if (event.data.type === "SW_NEED_BIND") {
      const target = event.source || sw.controller || activeWorker || worker;
      if (target) {
        void bindToWorker(target);
      }
      return;
    }
    if (event.data.type === "SW_PROBE_TUNNEL") {
      if (!currentPort) {
        const target = event.source || sw.controller || activeWorker || worker;
        if (target) {
          void bindToWorker(target);
        }
        return;
      }
      if (typeof session.probeLiveness === "function") {
        void session.probeLiveness();
      }
    }
  };
  sw.addEventListener("controllerchange", onControllerChange);
  sw.addEventListener("message", onWorkerMessage);

  await bindToWorker(sw.controller || worker, { force: true });

  const setIntegrity = async (integrityMap) => {
    if (unbound) return;
    currentAssetIntegrity = mergeIntegrityMaps(currentAssetIntegrity, integrityMap);
    const target = sw.controller || activeWorker || worker;
    if (!target || Object.keys(currentAssetIntegrity).length === 0) return;
    await new Promise((resolve) => {
      const onMsg = (ev) => {
        if (ev.data && ev.data.type === "INTEGRITY_UPDATED") {
          sw.removeEventListener("message", onMsg);
          resolve();
        }
      };
      sw.addEventListener("message", onMsg);
      try {
        target.postMessage({
          type: "SET_INTEGRITY",
          assetIntegrity: currentAssetIntegrity,
        });
      } catch {
        sw.removeEventListener("message", onMsg);
        resolve();
        return;
      }
      setTimeout(() => {
        sw.removeEventListener("message", onMsg);
        resolve();
      }, 250);
    });
  };

  const setCdnBaseUrl = (nextCdnBaseUrl) => {
    if (unbound) return;
    const trimmed = typeof nextCdnBaseUrl === "string" ? nextCdnBaseUrl.trim() : "";
    if (!trimmed || trimmed === currentCdnBaseUrl) return;
    currentCdnBaseUrl = trimmed;
    const target = sw.controller || activeWorker || worker;
    try {
      target?.postMessage({ type: "SET_CDN_BASE_URL", cdnBaseUrl: currentCdnBaseUrl });
    } catch {
      // ignore
    }
  };

  const suspend = () => {
    if (unbound) return;
    lastBoundAt = 0;
    for (const cancel of activeCancels.values()) {
      try {
        cancel();
      } catch {
        // ignore
      }
    }
    activeCancels.clear();
    try {
      currentPort?.close();
      currentPort = null;
      (sw.controller || activeWorker || worker)?.postMessage({
        type: "UNBIND_TUNNEL",
      });
    } catch {
      // ignore
    }
  };

  const verifyOrRebind = async () => {
    if (unbound) return;
    if (inFlightVerify) {
      return await inFlightVerify;
    }
    const task = (async () => {
      if (inFlightBind) {
        await inFlightBind.promise;
        return;
      }
      const target = sw.controller || activeWorker || worker;
      if (!target) return;
      if (!currentPort || target !== activeWorker) {
        await bindToWorker(target, { force: true });
        return;
      }
      const genBefore = bindGeneration;
      const alive = await new Promise((resolve) => {
        let settled = false;
        const done = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sw.removeEventListener("message", onMsg);
          resolve(ok);
        };
        const onMsg = (ev) => {
          if (ev.data?.type === "TUNNEL_ALIVE") done(true);
          else if (ev.data?.type === "SW_NEED_BIND") done(false);
        };
        const timer = setTimeout(() => done(false), 400);
        sw.addEventListener("message", onMsg);
        try {
          target.postMessage({ type: "VERIFY_TUNNEL" });
        } catch {
          done(false);
        }
      });
      if (!alive && !unbound) {
        if (inFlightBind) {
          await inFlightBind.promise;
        } else if (bindGeneration === genBefore) {
          await bindToWorker(sw.controller || activeWorker || worker, { force: true });
        }
      }
    })();
    inFlightVerify = task;
    try {
      await task;
    } finally {
      if (inFlightVerify === task) {
        inFlightVerify = null;
      }
    }
  };

  const unbind = () => {
    unbound = true;
    lastBoundAt = 0;
    sw.removeEventListener("controllerchange", onControllerChange);
    sw.removeEventListener("message", onWorkerMessage);
    for (const cancel of activeCancels.values()) {
      try {
        cancel();
      } catch {
        // ignore
      }
    }
    activeCancels.clear();
    try {
      currentPort?.close();
      currentPort = null;
      (sw.controller || activeWorker || worker)?.postMessage({
        type: "UNBIND_TUNNEL",
      });
    } catch {
      // ignore
    }
  };

  return { unbind, suspend, verifyOrRebind, setIntegrity, setCdnBaseUrl };
}

/**
 * Fetch `/asset-integrity.json` over the E2EE tunnel (best-effort, fail-safe on 404 in dev builds).
 */
async function fetchAssetIntegrityManifest() {
  try {
    const res = await fetch("/__codexhost_asset_integrity__", { cache: "no-store" });
    if (!res.ok) return {};
    const parsed = await res.json();
    return mergeIntegrityMaps(parsed);
  } catch {
    return {};
  }
}

/**
 * Install transparent same-origin `fetch` and `EventSource` proxies over the active E2EE Mux
 * session for environments where Service Worker is unavailable while static JS/CSS load
 * directly from CDN with SRI.
 */
export function shouldProxySameOriginPath(pathname, method = "GET", tunnelOnly = false) {
  if (method !== "GET" && method !== "HEAD") return true;
  if (
    pathname === "/__codexhost_app_index__" ||
    pathname === "/__codexhost_asset_integrity__" ||
    pathname === "/codexhost-settings.js" ||
    pathname === "/artifact-react-runtime.js" ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/plugins" ||
    pathname.startsWith("/plugins/") ||
    pathname === "/extensions" ||
    pathname.startsWith("/role-avatars/") ||
    pathname.startsWith("/harness-icons/")
  ) {
    return true;
  }
  if (tunnelOnly) {
    return pathname.startsWith("/assets/") || pathname.startsWith("/preview/");
  }
  return false;
}

function getHeaderIgnoreCase(rawHeaders, name) {
  if (!rawHeaders || typeof rawHeaders !== "object") return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] ?? "") : v == null ? "" : String(v);
    }
  }
  return "";
}

function buildNoSwHeaders(rawHeaders, extra = {}, options = {}) {
  const stripGzipHeaders = Boolean(options.stripGzipHeaders);
  const headers = new Headers();
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) {
      const lower = key.toLowerCase();
      if (NO_SW_HOP_BY_HOP.has(lower)) continue;
      if (stripGzipHeaders && (lower === "content-encoding" || lower === "content-length")) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, String(item));
      } else if (value !== undefined && value !== null) {
        headers.set(key, String(value));
      }
    }
  }
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return headers;
}

function getPageOriginAndBase() {
  const loc =
    typeof window !== "undefined" && window.location ? window.location : globalThis.location;
  const origin = loc?.origin || "";
  const baseHref =
    (typeof document !== "undefined" && document.baseURI) || loc?.href || "http://localhost/";
  return { origin, baseHref };
}

function makeProgressEvent(type, { lengthComputable = false, loaded = 0, total = 0 } = {}) {
  if (typeof ProgressEvent === "function") {
    return new ProgressEvent(type, { lengthComputable, loaded, total });
  }
  const ev = new Event(type);
  Object.defineProperties(ev, {
    lengthComputable: { value: Boolean(lengthComputable), enumerable: true },
    loaded: { value: Number(loaded) || 0, enumerable: true },
    total: { value: Number(total) || 0, enumerable: true },
  });
  return ev;
}

function setHeaderCaseInsensitive(headersObj, name, value) {
  const target = name.toLowerCase();
  for (const key of Object.keys(headersObj)) {
    if (key.toLowerCase() === target) {
      delete headersObj[key];
    }
  }
  headersObj[target] = value;
}

function deleteHeaderCaseInsensitive(headersObj, name) {
  const target = name.toLowerCase();
  for (const key of Object.keys(headersObj)) {
    if (key.toLowerCase() === target) {
      delete headersObj[key];
    }
  }
}

async function readReadableStreamBytes(stream, signal) {
  const reader = stream.getReader();
  const parts = [];
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      void reader.cancel().catch(() => {});
      throw new DOMException("Aborted", "AbortError");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value instanceof Uint8Array) {
        parts.push(value);
      } else if (ArrayBuffer.isView(value)) {
        parts.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      } else if (value instanceof ArrayBuffer) {
        parts.push(new Uint8Array(value));
      } else if (typeof value === "string") {
        parts.push(utf8Encode(value));
      }
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return parts.length === 0 ? new Uint8Array(0) : concatBytes(...parts);
}

async function serializeNoSwRequestBody(rawBody, reqObj, method, signal) {
  if (method === "GET" || method === "HEAD") {
    return { bodyBytes: null, contentType: "", forceContentType: false };
  }
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof FormData !== "undefined" && rawBody instanceof FormData) {
      const formRes = new Response(rawBody);
      const contentType = formRes.headers.get("content-type") || "";
      const bodyBytes = new Uint8Array(await formRes.arrayBuffer());
      return { bodyBytes, contentType, forceContentType: true };
    }
    if (typeof Blob !== "undefined" && rawBody instanceof Blob) {
      const bodyBytes = new Uint8Array(await rawBody.arrayBuffer());
      return { bodyBytes, contentType: rawBody.type || "", forceContentType: false };
    }
    if (rawBody instanceof ArrayBuffer) {
      return {
        bodyBytes: new Uint8Array(rawBody).slice(),
        contentType: "",
        forceContentType: false,
      };
    }
    if (ArrayBuffer.isView(rawBody)) {
      return {
        bodyBytes: new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength).slice(),
        contentType: "",
        forceContentType: false,
      };
    }
    if (typeof URLSearchParams !== "undefined" && rawBody instanceof URLSearchParams) {
      return {
        bodyBytes: utf8Encode(rawBody.toString()),
        contentType: "application/x-www-form-urlencoded;charset=UTF-8",
        forceContentType: false,
      };
    }
    if (typeof rawBody === "string") {
      return {
        bodyBytes: utf8Encode(rawBody),
        contentType: "text/plain;charset=UTF-8",
        forceContentType: false,
      };
    }
    if (typeof ReadableStream !== "undefined" && rawBody instanceof ReadableStream) {
      const bodyBytes = await readReadableStreamBytes(rawBody, signal);
      return { bodyBytes, contentType: "", forceContentType: false };
    }
    const fallbackRes = new Response(rawBody);
    const contentType = fallbackRes.headers.get("content-type") || "";
    const bodyBytes = new Uint8Array(await fallbackRes.arrayBuffer());
    return { bodyBytes, contentType, forceContentType: false };
  }
  if (reqObj && reqObj.body !== null) {
    const bodyBytes = new Uint8Array(await reqObj.clone().arrayBuffer());
    return { bodyBytes, contentType: "", forceContentType: false };
  }
  return { bodyBytes: null, contentType: "", forceContentType: false };
}

function applySerializedBodyHeaders(reqHeaders, bodyBytes, contentType, forceContentType) {
  if (contentType) {
    const existingCt = getHeaderIgnoreCase(reqHeaders, "content-type").trim();
    if (!existingCt || (forceContentType && !/boundary=/i.test(existingCt))) {
      setHeaderCaseInsensitive(reqHeaders, "content-type", contentType);
    }
  }
  deleteHeaderCaseInsensitive(reqHeaders, "content-length");
  if (bodyBytes && bodyBytes.byteLength > 0) {
    reqHeaders["content-length"] = String(bodyBytes.byteLength);
  }
}

function resolveNoSwTunnelPath(urlObj) {
  const rawPathname = urlObj.pathname;
  return rawPathname === "/__codexhost_app_index__"
    ? `/index.html${urlObj.search}`
    : rawPathname === "/__codexhost_asset_integrity__"
      ? "/asset-integrity.json"
      : `${rawPathname}${urlObj.search}`;
}

function getNoSwHeadTimeoutMs() {
  return typeof globalThis.__CODEXHOST_NO_SW_HEAD_TIMEOUT_MS__ === "number" &&
    globalThis.__CODEXHOST_NO_SW_HEAD_TIMEOUT_MS__ > 0
    ? globalThis.__CODEXHOST_NO_SW_HEAD_TIMEOUT_MS__
    : DEFAULT_NO_SW_HEAD_TIMEOUT_MS;
}

function fetchSingleHopOverSessionNoSw(
  session,
  urlObj,
  method,
  reqHeaders,
  bodyBytes,
  signal,
  options,
) {
  const rawPathname = urlObj.pathname;
  const path = resolveNoSwTunnelPath(urlObj);
  const hopHeaders = { ...reqHeaders };
  const isEventStream =
    getHeaderIgnoreCase(hopHeaders, "accept").toLowerCase().includes("text/event-stream") ||
    rawPathname.endsWith("/events") ||
    rawPathname === "/plugins/shell-events";
  const skipHeadTimeout = isEventStream || options?.disableHeadTimeout === true;
  if (
    SUPPORTS_GZIP_DECOMPRESS &&
    !isEventStream &&
    !getHeaderIgnoreCase(hopHeaders, "accept-encoding") &&
    !getHeaderIgnoreCase(hopHeaders, "range")
  ) {
    hopHeaders["accept-encoding"] = "gzip";
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let streamController = null;
    let cancelStream = () => {};
    let headTimer = null;

    const cleanupHeadWait = () => {
      if (headTimer !== null) {
        clearTimeout(headTimer);
        headTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const armHeadTimer = () => {
      if (skipHeadTimeout || settled) return;
      if (headTimer !== null) {
        clearTimeout(headTimer);
      }
      headTimer = setTimeout(() => {
        headTimer = null;
        if (settled) return;
        settled = true;
        cleanupHeadWait();
        try {
          cancelStream();
        } catch {
          // ignore
        }
        reject(new Error("Tunnel response head timed out"));
      }, getNoSwHeadTimeoutMs());
    };
    const onAbort = () => {
      cleanupHeadWait();
    };
    if (signal) {
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    armHeadTimer();

    cancelStream = session.openHttpStream({
      method,
      path,
      headers: hopHeaders,
      body: bodyBytes && bodyBytes.byteLength > 0 ? bodyBytes : null,
      signal,
      onUploadProgress: armHeadTimer,
      onHead(head) {
        if (settled) return;
        settled = true;
        cleanupHeadWait();
        const status = typeof head.status === "number" ? head.status : 200;
        const rawHeaders = head.headers && typeof head.headers === "object" ? head.headers : {};
        const isNullBody = NO_SW_NULL_BODY_STATUSES.has(status) || method === "HEAD";
        const isGz =
          !isNullBody &&
          SUPPORTS_GZIP_DECOMPRESS &&
          getHeaderIgnoreCase(rawHeaders, "content-encoding").trim().toLowerCase() === "gzip";
        const headers = buildNoSwHeaders(
          rawHeaders,
          { "x-codexhost-asset-source": "tunnel" },
          { stripGzipHeaders: isGz },
        );
        if (isNullBody) {
          resolve({
            status,
            rawHeaders,
            response: new Response(null, { status, headers }),
            cancelStream,
          });
          return;
        }
        const rawStream = new ReadableStream({
          start(controller) {
            streamController = controller;
          },
          cancel() {
            streamController = null;
            cancelStream();
          },
        });
        const outStream = isGz ? rawStream.pipeThrough(new DecompressionStream("gzip")) : rawStream;
        resolve({
          status,
          rawHeaders,
          response: new Response(outStream, { status, headers }),
          cancelStream,
        });
      },
      onChunk(chunk) {
        if (streamController) {
          try {
            streamController.enqueue(chunk);
          } catch {
            streamController = null;
          }
        }
      },
      onEnd() {
        if (streamController) {
          const c = streamController;
          streamController = null;
          try {
            c.close();
          } catch {
            // ignore
          }
        }
      },
      onError(err) {
        if (!settled) {
          settled = true;
          cleanupHeadWait();
          reject(err);
          return;
        }
        if (streamController) {
          const c = streamController;
          streamController = null;
          try {
            c.error(err);
          } catch {
            // ignore
          }
        }
      },
    });
  });
}

export async function fetchOverSessionNoSw(session, urlObj, reqInit, reqObj, options) {
  let method = (reqInit?.method || reqObj?.method || "GET").toUpperCase();
  const redirectMode = reqInit?.redirect || reqObj?.redirect || "follow";

  const reqHeaders = {};
  const mergedHeaders = new Headers(reqObj?.headers || undefined);
  if (reqInit?.headers) {
    new Headers(reqInit.headers).forEach((val, key) => mergedHeaders.set(key, val));
  }
  mergedHeaders.forEach((value, key) => {
    if (!NO_SW_REQUEST_HOP_BY_HOP.has(key.toLowerCase())) reqHeaders[key] = value;
  });

  const signal = reqInit?.signal || reqObj?.signal || null;
  const serialized = await serializeNoSwRequestBody(reqInit?.body, reqObj, method, signal);
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  let bodyBytes = serialized.bodyBytes;
  applySerializedBodyHeaders(
    reqHeaders,
    bodyBytes,
    serialized.contentType,
    serialized.forceContentType,
  );

  let currentUrl = urlObj;
  let hops = 0;
  for (;;) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const { status, rawHeaders, response, cancelStream } = await fetchSingleHopOverSessionNoSw(
      session,
      currentUrl,
      method,
      reqHeaders,
      bodyBytes,
      signal,
      options,
    );

    if (NO_SW_REDIRECT_STATUSES.has(status) && redirectMode !== "manual") {
      const location = getHeaderIgnoreCase(rawHeaders, "location").trim();
      if (location) {
        if (redirectMode === "error") {
          cancelStream();
          throw new TypeError("Failed to fetch: redirect mode is error");
        }
        if (hops >= MAX_NO_SW_REDIRECT_HOPS) {
          cancelStream();
          throw new TypeError("Failed to fetch: too many redirects");
        }
        let nextUrl = null;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          nextUrl = null;
        }
        if (nextUrl && nextUrl.origin === currentUrl.origin) {
          cancelStream();
          hops += 1;
          if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
            method = "GET";
            bodyBytes = null;
            deleteHeaderCaseInsensitive(reqHeaders, "content-type");
            deleteHeaderCaseInsensitive(reqHeaders, "content-length");
          }
          currentUrl = nextUrl;
          continue;
        }
      }
    }

    return response;
  }
}

/**
 * Install the pre-Cordis file-upload carrier (`globalThis.__DSH_FILE_UPLOAD__`) so
 * `FileUploadRuntime` routes raw-byte composer uploads directly through the active E2EE
 * tunnel instead of spawning a Blob Web Worker (which bypasses No-SW proxies and can also
 * bypass Service Workers on WebKit/Safari).
 */
export function installFileUploadHook(getSession) {
  if (globalThis.__DSH_FILE_UPLOAD__) return;
  globalThis.__DSH_FILE_UPLOAD__ = {
    fetch(input, init) {
      const reqObj = typeof Request !== "undefined" && input instanceof Request ? input : null;
      const rawUrl = reqObj ? reqObj.url : String(input);
      const { origin, baseHref } = getPageOriginAndBase();
      let parsed;
      try {
        parsed = new URL(rawUrl, baseHref);
      } catch {
        if (typeof globalThis.fetch === "function") return globalThis.fetch(input, init);
        return Promise.reject(new TypeError(`Invalid upload URL: ${rawUrl}`));
      }
      const session = getSession();
      if (parsed.origin === origin && session) {
        return fetchOverSessionNoSw(session, parsed, init, reqObj, { disableHeadTimeout: true });
      }
      if (typeof globalThis.fetch === "function") {
        return globalThis.fetch(input, init);
      }
      return Promise.resolve(
        new Response("Remote host tunnel is not connected.", {
          status: 503,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
      );
    },
  };
}

async function maybeDecompressGzipBytes(bytes, isGz) {
  if (!isGz || !SUPPORTS_GZIP_DECOMPRESS || bytes.byteLength === 0) {
    return bytes;
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Create a same-origin `XMLHttpRequest` proxy class backed by the active E2EE Mux session
 * while delegating cross-origin and non-proxied paths to `NativeXhr`.
 */
export function createProxiedXMLHttpRequestClass(getSession, NativeXhr = NativeXMLHttpRequest) {
  class TunnelXhrUpload extends EventTarget {
    constructor() {
      super();
      this.onloadstart = null;
      this.onprogress = null;
      this.onabort = null;
      this.onerror = null;
      this.onload = null;
      this.ontimeout = null;
      this.onloadend = null;
    }

    _emit(type, event) {
      const handler = this[`on${type}`];
      if (typeof handler === "function") {
        try {
          handler.call(this, event);
        } catch (err) {
          console.error(err);
        }
      }
      this.dispatchEvent(event);
    }
  }

  class ProxiedXMLHttpRequest extends EventTarget {
    static UNSENT = 0;
    static OPENED = 1;
    static HEADERS_RECEIVED = 2;
    static LOADING = 3;
    static DONE = 4;

    constructor() {
      super();
      this.UNSENT = 0;
      this.OPENED = 1;
      this.HEADERS_RECEIVED = 2;
      this.LOADING = 3;
      this.DONE = 4;

      this.readyState = 0;
      this.status = 0;
      this.statusText = "";
      this.responseURL = "";
      this.responseType = "";
      this.response = "";
      this.responseText = "";
      this.responseXML = null;
      this.timeout = 0;
      this.withCredentials = false;
      this.upload = new TunnelXhrUpload();

      this.onreadystatechange = null;
      this.onloadstart = null;
      this.onprogress = null;
      this.onabort = null;
      this.onerror = null;
      this.onload = null;
      this.ontimeout = null;
      this.onloadend = null;

      this._native = null;
      this._method = "GET";
      this._url = null;
      this._reqHeaders = new Map();
      this._resHeaders = {};
      this._overrideMimeType = "";
      this._sent = false;
      this._done = false;
      this._aborted = false;
      this._hasUploadBody = false;
      this._totalUploadBytes = 0;
      this._uploadComplete = false;
      this._cancelStream = null;
      this._abortController = null;
      this._timeoutTimer = null;
    }

    _emit(type, event) {
      const handler = this[`on${type}`];
      if (typeof handler === "function") {
        try {
          handler.call(this, event);
        } catch (err) {
          console.error(err);
        }
      }
      this.dispatchEvent(event);
    }

    _clearTimer() {
      if (this._timeoutTimer !== null) {
        clearTimeout(this._timeoutTimer);
        this._timeoutTimer = null;
      }
    }

    _syncFromNative(native) {
      this.readyState = native.readyState;
      this.status = native.status;
      this.statusText = native.statusText;
      this.responseURL = native.responseURL || "";
      try {
        this.response = native.response;
      } catch {
        // ignore getter restrictions
      }
      if (!native.responseType || native.responseType === "text") {
        try {
          this.responseText = native.responseText;
        } catch {
          // ignore
        }
      } else {
        this.responseText = "";
      }
    }

    _bindNative(native) {
      const cloneEvent = (type, ev) =>
        type === "readystatechange"
          ? new Event(type)
          : makeProgressEvent(type, {
              lengthComputable: Boolean(ev?.lengthComputable),
              loaded: Number(ev?.loaded) || 0,
              total: Number(ev?.total) || 0,
            });
      const forward = (type) => (ev) => {
        this._syncFromNative(native);
        this._emit(type, cloneEvent(type, ev));
      };
      for (const type of [
        "readystatechange",
        "loadstart",
        "progress",
        "abort",
        "error",
        "load",
        "timeout",
        "loadend",
      ]) {
        native.addEventListener(type, forward(type));
      }
      if (native.upload) {
        for (const type of [
          "loadstart",
          "progress",
          "abort",
          "error",
          "load",
          "timeout",
          "loadend",
        ]) {
          native.upload.addEventListener(type, (ev) => {
            this.upload._emit(type, cloneEvent(type, ev));
          });
        }
      }
    }

    open(method, url, async = true, user, password) {
      if (this._cancelStream) {
        this._cancelStream();
        this._cancelStream = null;
      }
      if (this._abortController) {
        try {
          this._abortController.abort();
        } catch {
          // ignore
        }
        this._abortController = null;
      }
      this._clearTimer();

      const upperMethod = String(method || "GET").toUpperCase();
      const { origin, baseHref } = getPageOriginAndBase();
      let parsed = null;
      try {
        parsed = new URL(String(url), baseHref);
      } catch {
        parsed = null;
      }
      const shouldProxy =
        Boolean(parsed) &&
        parsed.origin === origin &&
        shouldProxySameOriginPath(parsed.pathname, upperMethod, noSwRuntimeConfig.tunnelOnly);

      if (!shouldProxy && NativeXhr) {
        const native = new NativeXhr();
        this._native = native;
        this._bindNative(native);
        if (user !== undefined) {
          native.open(upperMethod, String(url), async, user, password);
        } else {
          native.open(upperMethod, String(url), async);
        }
        this._syncFromNative(native);
        return;
      }

      this._native = null;
      this._method = upperMethod;
      this._url = parsed || new URL(String(url), baseHref);
      this._reqHeaders = new Map();
      this._resHeaders = {};
      this._overrideMimeType = "";
      this._sent = false;
      this._done = false;
      this._aborted = false;
      this._hasUploadBody = false;
      this._totalUploadBytes = 0;
      this._uploadComplete = false;
      this.status = 0;
      this.statusText = "";
      this.responseURL = "";
      this.response = "";
      this.responseText = "";
      this.responseXML = null;
      this.readyState = 1;
      this._emit("readystatechange", new Event("readystatechange"));
    }

    setRequestHeader(name, value) {
      if (this._native) {
        this._native.setRequestHeader(name, value);
        return;
      }
      if (this.readyState !== 1 || this._sent) {
        throw new DOMException("XMLHttpRequest is not in OPENED state", "InvalidStateError");
      }
      const key = String(name);
      const lower = key.toLowerCase();
      const val = String(value);
      const existing = this._reqHeaders.get(lower);
      if (existing) {
        existing.value = `${existing.value}, ${val}`;
      } else {
        this._reqHeaders.set(lower, { name: key, value: val });
      }
    }

    overrideMimeType(mime) {
      if (this._native) {
        this._native.overrideMimeType(mime);
        return;
      }
      this._overrideMimeType = String(mime || "");
    }

    getResponseHeader(name) {
      if (this._native) {
        return this._native.getResponseHeader(name);
      }
      if (this.readyState < 2 || !name) return null;
      const target = String(name).toLowerCase();
      if (target === "set-cookie" || target === "set-cookie2") return null;
      for (const [k, v] of Object.entries(this._resHeaders)) {
        if (k.toLowerCase() === target) {
          if (Array.isArray(v)) return v.map((item) => String(item)).join(", ");
          return v == null ? null : String(v);
        }
      }
      return null;
    }

    getAllResponseHeaders() {
      if (this._native) {
        return this._native.getAllResponseHeaders();
      }
      if (this.readyState < 2) return "";
      const entries = [];
      for (const [k, v] of Object.entries(this._resHeaders)) {
        const lower = k.toLowerCase();
        if (lower === "set-cookie" || lower === "set-cookie2") continue;
        if (Array.isArray(v)) {
          entries.push([lower, v.map((item) => String(item)).join(", ")]);
        } else if (v !== undefined && v !== null) {
          entries.push([lower, String(v)]);
        }
      }
      entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return entries.map(([k, v]) => `${k}: ${v}\r\n`).join("");
    }

    _finishUploadSuccess(totalBytes) {
      if (!this._hasUploadBody || this._uploadComplete) return;
      this._uploadComplete = true;
      const doneEv = makeProgressEvent("load", {
        lengthComputable: totalBytes > 0,
        loaded: totalBytes,
        total: totalBytes,
      });
      this.upload._emit("load", doneEv);
      this.upload._emit(
        "loadend",
        makeProgressEvent("loadend", {
          lengthComputable: totalBytes > 0,
          loaded: totalBytes,
          total: totalBytes,
        }),
      );
    }

    _finishError(kind, totalUploadBytes = 0) {
      if (this._done) return;
      this._done = true;
      this._clearTimer();
      this._cancelStream = null;
      this.status = 0;
      this.statusText = "";
      this.response = this.responseType === "" || this.responseType === "text" ? "" : null;
      this.responseText = "";
      this.readyState = 4;
      this._emit("readystatechange", new Event("readystatechange"));
      if (this._hasUploadBody && !this._uploadComplete) {
        this._uploadComplete = true;
        this.upload._emit(
          kind,
          makeProgressEvent(kind, {
            lengthComputable: false,
            loaded: 0,
            total: totalUploadBytes,
          }),
        );
        this.upload._emit(
          "loadend",
          makeProgressEvent("loadend", {
            lengthComputable: false,
            loaded: 0,
            total: totalUploadBytes,
          }),
        );
      }
      this._emit(kind, makeProgressEvent(kind));
      this._emit("loadend", makeProgressEvent("loadend"));
    }

    send(body = null) {
      if (this._native) {
        this._native.responseType = this.responseType;
        this._native.timeout = this.timeout;
        this._native.withCredentials = this.withCredentials;
        this._native.send(body);
        return;
      }
      if (this.readyState !== 1 || this._sent || !this._url) {
        throw new DOMException("XMLHttpRequest is not in OPENED state", "InvalidStateError");
      }
      this._sent = true;
      this._done = false;
      this._aborted = false;
      const abortController = new AbortController();
      this._abortController = abortController;

      const urlObj = this._url;
      const method = this._method;
      const path = resolveNoSwTunnelPath(urlObj);
      const reqHeaders = {};
      for (const { name, value } of this._reqHeaders.values()) {
        const lower = name.toLowerCase();
        if (!NO_SW_REQUEST_HOP_BY_HOP.has(lower)) {
          reqHeaders[lower] = value;
        }
      }
      const isEventStream =
        getHeaderIgnoreCase(reqHeaders, "accept").toLowerCase().includes("text/event-stream") ||
        urlObj.pathname.endsWith("/events");
      if (
        SUPPORTS_GZIP_DECOMPRESS &&
        !isEventStream &&
        !getHeaderIgnoreCase(reqHeaders, "accept-encoding") &&
        !getHeaderIgnoreCase(reqHeaders, "range")
      ) {
        reqHeaders["accept-encoding"] = "gzip";
      }

      void serializeNoSwRequestBody(body, null, method, abortController.signal)
        .then(({ bodyBytes, contentType, forceContentType }) => {
          if (this._aborted || this._done) return;
          applySerializedBodyHeaders(reqHeaders, bodyBytes, contentType, forceContentType);
          const totalUploadBytes = bodyBytes ? bodyBytes.byteLength : 0;
          this._hasUploadBody = totalUploadBytes > 0;
          this._totalUploadBytes = totalUploadBytes;
          this._uploadComplete = false;

          const session = getSession();
          if (!session) {
            this._finishError("error", totalUploadBytes);
            return;
          }

          this._emit("loadstart", makeProgressEvent("loadstart"));
          if (this._hasUploadBody) {
            this.upload._emit(
              "loadstart",
              makeProgressEvent("loadstart", {
                lengthComputable: true,
                loaded: 0,
                total: totalUploadBytes,
              }),
            );
          }

          if (this.timeout > 0) {
            this._timeoutTimer = setTimeout(() => {
              this._timeoutTimer = null;
              if (this._done || this._aborted) return;
              if (this._cancelStream) {
                const cancel = this._cancelStream;
                this._cancelStream = null;
                cancel();
              }
              this._finishError("timeout", totalUploadBytes);
            }, this.timeout);
          }

          const chunks = [];
          let receivedBytes = 0;
          let expectedTotal = 0;
          let responseIsGzip = false;

          this._cancelStream = session.openHttpStream({
            method,
            path,
            headers: reqHeaders,
            body: totalUploadBytes > 0 ? bodyBytes : null,
            onUploadProgress: ({ loaded, total }) => {
              if (this._aborted || this._done) return;
              this.upload._emit(
                "progress",
                makeProgressEvent("progress", {
                  lengthComputable: true,
                  loaded,
                  total,
                }),
              );
              if (loaded >= total) {
                this._finishUploadSuccess(total);
              }
            },
            onHead: (head) => {
              if (this._aborted || this._done) return;
              this._finishUploadSuccess(totalUploadBytes);
              const status = typeof head.status === "number" ? head.status : 200;
              const rawHeaders =
                head.headers && typeof head.headers === "object" ? head.headers : {};
              responseIsGzip =
                SUPPORTS_GZIP_DECOMPRESS &&
                getHeaderIgnoreCase(rawHeaders, "content-encoding").trim().toLowerCase() === "gzip";
              const rawLen = Number(getHeaderIgnoreCase(rawHeaders, "content-length"));
              expectedTotal = !responseIsGzip && Number.isFinite(rawLen) && rawLen > 0 ? rawLen : 0;

              const cleanHeaders = {};
              for (const [k, v] of Object.entries(rawHeaders)) {
                const lower = k.toLowerCase();
                if (NO_SW_HOP_BY_HOP.has(lower)) continue;
                if (
                  responseIsGzip &&
                  (lower === "content-encoding" || lower === "content-length")
                ) {
                  continue;
                }
                cleanHeaders[lower] = v;
              }
              cleanHeaders["x-codexhost-asset-source"] = "tunnel";

              this.status = status;
              this.statusText = HTTP_STATUS_TEXT[status] || "";
              this.responseURL = urlObj.toString();
              this._resHeaders = cleanHeaders;
              this.readyState = 2;
              this._emit("readystatechange", new Event("readystatechange"));
            },
            onChunk: (chunk) => {
              if (this._aborted || this._done) return;
              chunks.push(chunk);
              receivedBytes += chunk.byteLength;
              this.readyState = 3;
              this._emit("readystatechange", new Event("readystatechange"));
              this._emit(
                "progress",
                makeProgressEvent("progress", {
                  lengthComputable: expectedTotal > 0,
                  loaded: receivedBytes,
                  total: expectedTotal,
                }),
              );
            },
            onEnd: () => {
              if (this._aborted || this._done) return;
              this._clearTimer();
              this._cancelStream = null;
              this._finishUploadSuccess(totalUploadBytes);
              const rawMerged = chunks.length === 0 ? new Uint8Array(0) : concatBytes(...chunks);
              void maybeDecompressGzipBytes(rawMerged, responseIsGzip)
                .then((finalBytes) => {
                  if (this._aborted || this._done) return;
                  const type = this.responseType || "";
                  if (type === "" || type === "text") {
                    const text = utf8Decode(finalBytes);
                    this.responseText = text;
                    this.response = text;
                  } else if (type === "json") {
                    this.responseText = "";
                    try {
                      this.response =
                        finalBytes.byteLength > 0 ? JSON.parse(utf8Decode(finalBytes)) : null;
                    } catch {
                      this.response = null;
                    }
                  } else if (type === "arraybuffer") {
                    this.responseText = "";
                    this.response = finalBytes.buffer.slice(
                      finalBytes.byteOffset,
                      finalBytes.byteOffset + finalBytes.byteLength,
                    );
                  } else if (type === "blob") {
                    this.responseText = "";
                    const mime =
                      this._overrideMimeType ||
                      getHeaderIgnoreCase(this._resHeaders, "content-type") ||
                      "";
                    this.response = new Blob([finalBytes], mime ? { type: mime } : undefined);
                  } else {
                    const text = utf8Decode(finalBytes);
                    this.responseText = text;
                    this.response = text;
                  }
                  this._done = true;
                  this.readyState = 4;
                  const loaded = finalBytes.byteLength;
                  this._emit("readystatechange", new Event("readystatechange"));
                  this._emit(
                    "load",
                    makeProgressEvent("load", {
                      lengthComputable: true,
                      loaded,
                      total: loaded,
                    }),
                  );
                  this._emit(
                    "loadend",
                    makeProgressEvent("loadend", {
                      lengthComputable: true,
                      loaded,
                      total: loaded,
                    }),
                  );
                })
                .catch(() => {
                  this._finishError("error", totalUploadBytes);
                });
            },
            onError: () => {
              this._finishError("error", totalUploadBytes);
            },
          });
        })
        .catch(() => {
          if (!this._aborted && !this._done) {
            this._finishError("error", 0);
          }
        });
    }

    abort() {
      if (this._native) {
        this._native.abort();
        this._syncFromNative(this._native);
        return;
      }
      if (this._done || this.readyState === 0) {
        this.readyState = 0;
        return;
      }
      this._aborted = true;
      this._clearTimer();
      if (this._abortController) {
        try {
          this._abortController.abort();
        } catch {
          // ignore
        }
        this._abortController = null;
      }
      if (this._cancelStream) {
        const cancel = this._cancelStream;
        this._cancelStream = null;
        cancel();
      }
      if (this._sent) {
        this._finishError("abort", this._totalUploadBytes);
      } else {
        this._done = true;
      }
      this.readyState = 0;
    }
  }

  return ProxiedXMLHttpRequest;
}

const noSwRuntimeConfig = {
  assetCdnPrefix: "",
  assetIntegrity: {},
  tunnelOnly: false,
  moduleLoader: null,
};

export function updateNoSwProxyConfig(patch = {}) {
  if (typeof patch.assetCdnPrefix === "string") {
    noSwRuntimeConfig.assetCdnPrefix = patch.assetCdnPrefix;
  }
  if (patch.assetIntegrity && typeof patch.assetIntegrity === "object") {
    noSwRuntimeConfig.assetIntegrity = mergeIntegrityMaps(
      noSwRuntimeConfig.assetIntegrity,
      patch.assetIntegrity,
    );
  }
  if (typeof patch.tunnelOnly === "boolean") {
    noSwRuntimeConfig.tunnelOnly = patch.tunnelOnly;
  }
  if ("moduleLoader" in patch) {
    noSwRuntimeConfig.moduleLoader = patch.moduleLoader || null;
  }
}

export function extractDownloadFilename(anchor, contentDisposition = "", pathname = "") {
  const attrName =
    (typeof anchor?.getAttribute === "function" ? anchor.getAttribute("download") : "") ||
    (typeof anchor?.download === "string" ? anchor.download : "");
  const trimmedAttr = String(attrName || "").trim();
  if (trimmedAttr) {
    return trimmedAttr.replace(/[/\\]+/g, "_");
  }
  if (typeof contentDisposition === "string" && contentDisposition) {
    const extMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\r\n]+)/i.exec(contentDisposition);
    if (extMatch && extMatch[1]) {
      const rawExt = extMatch[1].trim().replace(/^["']|["']$/g, "");
      try {
        const decoded = decodeURIComponent(rawExt).trim();
        if (decoded) return decoded.replace(/[/\\]+/g, "_");
      } catch {
        if (rawExt) return rawExt.replace(/[/\\]+/g, "_");
      }
    }
    const basicMatch = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\s\r\n]+))/i.exec(
      contentDisposition,
    );
    const basicName = (basicMatch?.[1] || basicMatch?.[2] || basicMatch?.[3] || "").trim();
    if (basicName) {
      return basicName.replace(/[/\\]+/g, "_");
    }
  }
  if (typeof pathname === "string" && pathname) {
    const seg = pathname.split("/").filter(Boolean).pop() || "";
    if (seg) {
      try {
        return decodeURIComponent(seg).replace(/[/\\]+/g, "_");
      } catch {
        return seg.replace(/[/\\]+/g, "_");
      }
    }
  }
  return "download";
}

export function parseSrcsetCandidates(srcset) {
  if (typeof srcset !== "string" || !srcset.trim()) return [];
  const results = [];
  let i = 0;
  const len = srcset.length;
  while (i < len) {
    while (i < len && /[\s,]/.test(srcset[i])) i += 1;
    if (i >= len) break;
    const urlStart = i;
    const isData = srcset.slice(i, i + 5).toLowerCase() === "data:";
    while (i < len) {
      const ch = srcset[i];
      if (/\s/.test(ch)) break;
      if (ch === "," && !isData) break;
      i += 1;
    }
    const url = srcset.slice(urlStart, i);
    while (i < len && /\s/.test(srcset[i])) i += 1;
    const descStart = i;
    let inParens = 0;
    while (i < len) {
      const ch = srcset[i];
      if (ch === "(") inParens += 1;
      else if (ch === ")" && inParens > 0) inParens -= 1;
      else if (ch === "," && inParens === 0) break;
      i += 1;
    }
    const descriptor = srcset.slice(descStart, i).trim();
    if (url) results.push({ url, descriptor });
    if (i < len && srcset[i] === ",") i += 1;
  }
  return results;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "instanceof",
]);

function isJsIdentStart(ch) {
  return (
    (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$" || ch > "\x7f"
  );
}

function isJsIdentPart(ch) {
  return isJsIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function decodeJsStringLiteral(rawToken) {
  if (!rawToken || rawToken.length < 2) return "";
  const quote = rawToken[0];
  const inner = rawToken.slice(1, -1);
  if (quote === '"') {
    try {
      return JSON.parse(rawToken);
    } catch {
      return inner;
    }
  }
  const escapedForJson = inner
    .replace(/\\'/g, "'")
    .replace(/(^|[^\\])"/g, '$1\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  try {
    return JSON.parse(`"${escapedForJson}"`);
  } catch {
    return inner;
  }
}

function skipWsAndComments(code, pos) {
  const len = code.length;
  let i = pos;
  while (i < len) {
    const ch = code[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    break;
  }
  return i;
}

function scanQuotedString(code, start) {
  const quote = code[start];
  const len = code.length;
  let i = start + 1;
  while (i < len) {
    const ch = code[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return len;
}

function scanBalancedGroup(code, start, openCh, closeCh) {
  const len = code.length;
  let depth = 0;
  let i = start;
  while (i < len) {
    const ch = code[i];
    if (ch === '"' || ch === "'") {
      i = scanQuotedString(code, i);
      continue;
    }
    if (ch === "`") {
      i += 1;
      let tplDepth = 0;
      while (i < len) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (tplDepth === 0 && code[i] === "`") {
          i += 1;
          break;
        }
        if (code[i] === "$" && code[i + 1] === "{") {
          tplDepth += 1;
          i += 2;
          continue;
        }
        if (tplDepth > 0 && code[i] === "}") {
          tplDepth -= 1;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Lexically scan an ES module source file and locate all static import/export-from
 * specifiers, dynamic `import(` call sites, and `import.meta.url` expressions without
 * touching strings, comments, template literals, or regex literals.
 */
export function scanEsModuleSpecifiers(code) {
  const edits = [];
  const len = code.length;
  let i = 0;
  let prevSig = "op";
  const templateBraceStack = [];

  const scanTemplateChunk = (startIdx) => {
    let p = startIdx;
    while (p < len) {
      const c = code[p];
      if (c === "\\") {
        p += 2;
        continue;
      }
      if (c === "`") {
        prevSig = "val";
        return p + 1;
      }
      if (c === "$" && code[p + 1] === "{") {
        templateBraceStack.push(0);
        prevSig = "op";
        return p + 2;
      }
      p += 1;
    }
    return len;
  };

  while (i < len) {
    const ch = code[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < len && code[i] !== "\n" && code[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < len && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i = Math.min(len, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = scanQuotedString(code, i);
      prevSig = "val";
      continue;
    }
    if (ch === "`") {
      i = scanTemplateChunk(i + 1);
      continue;
    }
    if (ch === "/" && prevSig === "op") {
      // Regex literal
      i += 1;
      let inClass = false;
      while (i < len) {
        const rc = code[i];
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i += 1;
          while (i < len && /[a-zA-Z]/.test(code[i])) i += 1;
          break;
        } else if (rc === "\n" || rc === "\r") {
          break;
        }
        i += 1;
      }
      prevSig = "val";
      continue;
    }
    if (ch === "{") {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      }
      prevSig = "op";
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          i = scanTemplateChunk(i + 1);
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1;
      }
      prevSig = "op";
      i += 1;
      continue;
    }
    if (isJsIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isJsIdentPart(code[i])) i += 1;
      const word = code.slice(start, i);

      if (word === "import" && prevSig !== "dot") {
        let p = skipWsAndComments(code, i);
        // 1. import.meta.url
        if (code[p] === ".") {
          const pMeta = skipWsAndComments(code, p + 1);
          if (code.slice(pMeta, pMeta + 4) === "meta" && !isJsIdentPart(code[pMeta + 4] || "")) {
            const pDot2 = skipWsAndComments(code, pMeta + 4);
            if (code[pDot2] === ".") {
              const pUrl = skipWsAndComments(code, pDot2 + 1);
              if (code.slice(pUrl, pUrl + 3) === "url" && !isJsIdentPart(code[pUrl + 3] || "")) {
                edits.push({ kind: "import-meta-url", start, end: pUrl + 3 });
                i = pUrl + 3;
                prevSig = "val";
                continue;
              }
            }
          }
        }
        // 2. dynamic import(...)
        if (code[p] === "(") {
          const closeEnd = scanBalancedGroup(code, p, "(", ")");
          const afterParen = closeEnd > 0 ? skipWsAndComments(code, closeEnd) : -1;
          if (afterParen < 0 || code[afterParen] !== "{") {
            edits.push({ kind: "dynamic-import", start, end: p + 1 });
            i = p + 1;
            prevSig = "op";
            continue;
          }
        }
        // 3. side-effect static import "spec"
        if (code[p] === '"' || code[p] === "'") {
          const strEnd = scanQuotedString(code, p);
          edits.push({
            kind: "static-specifier",
            start: p,
            end: strEnd,
            rawSpecifier: decodeJsStringLiteral(code.slice(p, strEnd)),
          });
          i = strEnd;
          prevSig = "val";
          continue;
        }
        // 4. static import clause ... from "spec"
        let scan = p;
        let foundFrom = -1;
        while (scan < len) {
          scan = skipWsAndComments(code, scan);
          if (scan >= len) break;
          const sc = code[scan];
          if (sc === ";") break;
          if (sc === "{") {
            const groupEnd = scanBalancedGroup(code, scan, "{", "}");
            if (groupEnd < 0) break;
            scan = groupEnd;
            continue;
          }
          if (sc === "*" || sc === ",") {
            scan += 1;
            continue;
          }
          if (isJsIdentStart(sc)) {
            const wStart = scan;
            scan += 1;
            while (scan < len && isJsIdentPart(code[scan])) scan += 1;
            if (code.slice(wStart, scan) === "from") {
              foundFrom = scan;
              break;
            }
            continue;
          }
          break;
        }
        if (foundFrom > 0) {
          const strStart = skipWsAndComments(code, foundFrom);
          if (code[strStart] === '"' || code[strStart] === "'") {
            const strEnd = scanQuotedString(code, strStart);
            edits.push({
              kind: "static-specifier",
              start: strStart,
              end: strEnd,
              rawSpecifier: decodeJsStringLiteral(code.slice(strStart, strEnd)),
            });
            i = strEnd;
            prevSig = "val";
            continue;
          }
        }
      } else if (word === "export" && prevSig !== "dot") {
        let p = skipWsAndComments(code, i);
        let afterClause = -1;
        if (code[p] === "*") {
          let scan = skipWsAndComments(code, p + 1);
          if (isJsIdentStart(code[scan] || "")) {
            const wStart = scan;
            while (scan < len && isJsIdentPart(code[scan])) scan += 1;
            const kw = code.slice(wStart, scan);
            if (kw === "as") {
              scan = skipWsAndComments(code, scan);
              if (code[scan] === '"' || code[scan] === "'") {
                scan = scanQuotedString(code, scan);
              } else {
                while (scan < len && isJsIdentPart(code[scan])) scan += 1;
              }
              afterClause = scan;
            } else if (kw === "from") {
              afterClause = wStart;
            }
          }
        } else if (code[p] === "{") {
          const groupEnd = scanBalancedGroup(code, p, "{", "}");
          if (groupEnd > 0) afterClause = groupEnd;
        }
        if (afterClause > 0) {
          const fromPos = skipWsAndComments(code, afterClause);
          if (
            code.slice(fromPos, fromPos + 4) === "from" &&
            !isJsIdentPart(code[fromPos + 4] || "")
          ) {
            const strStart = skipWsAndComments(code, fromPos + 4);
            if (code[strStart] === '"' || code[strStart] === "'") {
              const strEnd = scanQuotedString(code, strStart);
              edits.push({
                kind: "static-specifier",
                start: strStart,
                end: strEnd,
                rawSpecifier: decodeJsStringLiteral(code.slice(strStart, strEnd)),
              });
              i = strEnd;
              prevSig = "val";
              continue;
            }
          }
        }
      }

      prevSig = REGEX_PRECEDING_KEYWORDS.has(word) ? "op" : "val";
      continue;
    }

    if (ch === ".") {
      prevSig = "dot";
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      prevSig = "val";
      i += 1;
      continue;
    }
    if ((ch === "+" && code[i + 1] === "+") || (ch === "-" && code[i + 1] === "-")) {
      prevSig = "val";
      i += 2;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      i += 1;
      while (i < len && (isJsIdentPart(code[i]) || code[i] === ".")) i += 1;
      prevSig = "val";
      continue;
    }
    prevSig = "op";
    i += 1;
  }

  return edits;
}

function resolveTunnelModulePath(rawSpecifier, importerPath, origin) {
  if (typeof rawSpecifier !== "string") return null;
  const trimmed = rawSpecifier.trim();
  if (!trimmed || /^(?:blob:|data:|javascript:|mailto:)/i.test(trimmed)) return null;
  const isRelativeOrRoot =
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    (trimmed.startsWith("/") && !trimmed.startsWith("//"));
  const isSameOriginAbs = origin && trimmed.startsWith(`${origin}/`);
  if (!isRelativeOrRoot && !isSameOriginAbs) return null;
  try {
    const base = new URL(importerPath || "/", origin || "https://local.invalid");
    const resolved = new URL(trimmed, base);
    if (origin && resolved.origin !== origin) return null;
    return `${resolved.pathname}${resolved.search}`;
  } catch {
    return null;
  }
}

/**
 * Create a cached ES-module graph loader for Tunnel-Only No-SW Mode.
 * Recursively fetches static dependencies over E2EE, verifies SHA-256 SRI when present,
 * rewrites static/re-export/dynamic `import()` & `import.meta.url`, and handles both
 * diamond DAGs and circular imports cleanly.
 */
export function createTunnelModuleLoader({
  fetchModuleText,
  getIntegrity = () => null,
  createBlobUrl = (code) => URL.createObjectURL(new Blob([code], { type: "text/javascript" })),
  origin = "",
  canUseImportMap = () => false,
  injectImportMap = () => {},
  dynamicImportFn = null,
}) {
  const resolvedOrigin = origin || getPageOriginAndBase().origin || "https://local.invalid";
  const compiledUrlCache = new Map(); // path -> string (blob/data URL)
  const rawModuleCache = new Map(); // path -> Promise<{ code, edits, deps }>
  const inFlightLoads = new Map(); // path -> Promise<string>

  const fetchAndParse = (modulePath) => {
    const existing = rawModuleCache.get(modulePath);
    if (existing) return existing;
    const promise = (async () => {
      const text = await fetchModuleText(modulePath);
      const cleanPathname = new URL(modulePath, resolvedOrigin).pathname;
      const expectedSri = getIntegrity(cleanPathname);
      if (expectedSri) {
        const ok = await verifySha256Sri(utf8Encode(text), expectedSri);
        if (!ok) {
          throw new Error(`SRI verification failed for tunnel module ${cleanPathname}`);
        }
      }
      const edits = scanEsModuleSpecifiers(text);
      const deps = [];
      for (const edit of edits) {
        if (edit.kind === "static-specifier") {
          const depPath = resolveTunnelModulePath(edit.rawSpecifier, modulePath, resolvedOrigin);
          if (depPath) {
            edit.resolvedPath = depPath;
            if (!deps.includes(depPath)) deps.push(depPath);
          }
        }
      }
      return { code: text, edits, deps };
    })().catch((err) => {
      rawModuleCache.delete(modulePath);
      throw err;
    });
    rawModuleCache.set(modulePath, promise);
    return promise;
  };

  const applyEdits = (modulePath, parsed, resolveStaticTarget) => {
    const { code, edits } = parsed;
    if (edits.length === 0) return code;
    const fullModuleUrl = new URL(modulePath, resolvedOrigin).href;
    let out = "";
    let cursor = 0;
    for (const edit of edits) {
      out += code.slice(cursor, edit.start);
      if (edit.kind === "import-meta-url") {
        out += JSON.stringify(fullModuleUrl);
      } else if (edit.kind === "dynamic-import") {
        out += `globalThis.__CODEXHOST_TUNNEL_IMPORT__(${JSON.stringify(modulePath)}, `;
      } else if (edit.kind === "static-specifier") {
        const replacement = edit.resolvedPath ? resolveStaticTarget(edit.resolvedPath) : null;
        out += replacement ? JSON.stringify(replacement) : code.slice(edit.start, edit.end);
      } else {
        out += code.slice(edit.start, edit.end);
      }
      cursor = edit.end;
    }
    out += code.slice(cursor);
    return out;
  };

  const loadTunnelModule = async (rawPath, options = {}) => {
    const normalizedPath =
      resolveTunnelModulePath(rawPath, "/", resolvedOrigin) ||
      (rawPath.startsWith("/") ? rawPath : `/${rawPath}`);
    const cached = compiledUrlCache.get(normalizedPath);
    if (cached) return cached;
    const inflight = inFlightLoads.get(normalizedPath);
    if (inflight) return inflight;

    const loadPromise = (async () => {
      // 1. Discover and fetch the entire reachable uncompiled static subgraph in parallel.
      const graph = new Map();
      const discover = async (path) => {
        if (compiledUrlCache.has(path) || graph.has(path)) return;
        graph.set(path, null);
        const parsed = await fetchAndParse(path);
        graph.set(path, parsed);
        await Promise.all(parsed.deps.map((dep) => discover(dep)));
      };
      await discover(normalizedPath);

      // 2. Detect cycles (3-color DFS) and produce post-order list.
      const color = new Map(); // 0=unvisited, 1=visiting, 2=done
      const postOrder = [];
      const cycleNodes = new Set();
      const dfs = (path, stack) => {
        if (compiledUrlCache.has(path)) return;
        const c = color.get(path) || 0;
        if (c === 2) return;
        if (c === 1) {
          const idx = stack.indexOf(path);
          if (idx >= 0) {
            for (let k = idx; k < stack.length; k += 1) cycleNodes.add(stack[k]);
          }
          return;
        }
        color.set(path, 1);
        stack.push(path);
        const parsed = graph.get(path);
        if (parsed) {
          for (const dep of parsed.deps) {
            dfs(dep, stack);
          }
        }
        stack.pop();
        color.set(path, 2);
        postOrder.push(path);
      };
      dfs(normalizedPath, []);

      // 3. If cycles exist and an importmap can still be injected (initial boot), map cycle
      //    participants via canonical same-origin URLs + <script type="importmap">.
      if (cycleNodes.size > 0 && options.allowImportMap && canUseImportMap()) {
        const importMapEntries = {};
        for (const path of postOrder) {
          if (compiledUrlCache.has(path)) continue;
          const parsed = graph.get(path);
          const rewritten = applyEdits(path, parsed, (depPath) => {
            if (cycleNodes.has(depPath)) {
              return new URL(depPath, resolvedOrigin).href;
            }
            return compiledUrlCache.get(depPath) || new URL(depPath, resolvedOrigin).href;
          });
          const blobUrl = createBlobUrl(rewritten, path);
          compiledUrlCache.set(path, blobUrl);
          if (cycleNodes.has(path)) {
            importMapEntries[new URL(path, resolvedOrigin).href] = blobUrl;
          }
        }
        if (Object.keys(importMapEntries).length > 0) {
          injectImportMap({ imports: importMapEntries });
        }
      } else {
        // Standard DAG topological emission (leaves first -> parents).
        for (const path of postOrder) {
          if (compiledUrlCache.has(path)) continue;
          const parsed = graph.get(path);
          const rewritten = applyEdits(
            path,
            parsed,
            (depPath) => compiledUrlCache.get(depPath) || new URL(depPath, resolvedOrigin).href,
          );
          const blobUrl = createBlobUrl(rewritten, path);
          compiledUrlCache.set(path, blobUrl);
        }
      }

      return compiledUrlCache.get(normalizedPath);
    })().finally(() => {
      inFlightLoads.delete(normalizedPath);
    });

    inFlightLoads.set(normalizedPath, loadPromise);
    return loadPromise;
  };

  const tunnelImport = async (arg1, arg2, arg3) => {
    const rawSpec = arg2 === undefined ? arg1 : arg2;
    const importerPath = arg2 === undefined ? "/" : arg1;
    const doImport =
      dynamicImportFn || ((url, opts) => (opts !== undefined ? import(url, opts) : import(url)));
    if (typeof rawSpec !== "string") return doImport(rawSpec, arg3);
    if (/^(?:blob:|data:)/i.test(rawSpec)) return doImport(rawSpec, arg3);
    const resolved = resolveTunnelModulePath(rawSpec, importerPath, resolvedOrigin);
    if (!resolved) return doImport(rawSpec, arg3);
    const blobUrl = await loadTunnelModule(resolved);
    return doImport(blobUrl, arg3);
  };

  globalThis.__CODEXHOST_TUNNEL_IMPORT__ = tunnelImport;

  return {
    loadModule: loadTunnelModule,
    tunnelImport,
    cache: compiledUrlCache,
  };
}

async function rewriteTunnelCss(cssText, stylesheetPath, fetchBlobUrl, origin) {
  const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi;
  const matches = [];
  let match;
  while ((match = urlRe.exec(cssText)) !== null) {
    const rawRef = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!rawRef || /^(?:data:|blob:|#)/i.test(rawRef)) continue;
    let resolved;
    try {
      resolved = new URL(rawRef, new URL(stylesheetPath, origin));
    } catch {
      continue;
    }
    if (resolved.origin !== origin) continue;
    matches.push({ start: match.index, end: match.index + match[0].length, resolved });
  }
  if (matches.length === 0) return cssText;

  const uniqueKeys = new Map();
  for (const item of matches) {
    const key = `${item.resolved.pathname}${item.resolved.search}`;
    if (!uniqueKeys.has(key)) {
      uniqueKeys.set(key, fetchBlobUrl(item.resolved));
    }
  }
  const resolvedUrls = new Map();
  await Promise.all(
    Array.from(uniqueKeys.entries()).map(async ([key, promise]) => {
      try {
        const blobUrl = await promise;
        if (blobUrl) resolvedUrls.set(key, blobUrl);
      } catch {
        // leave original url on failure
      }
    }),
  );

  let out = "";
  let cursor = 0;
  for (const item of matches) {
    const key = `${item.resolved.pathname}${item.resolved.search}`;
    const blobUrl = resolvedUrls.get(key);
    out += cssText.slice(cursor, item.start);
    out += blobUrl ? `url("${blobUrl}${item.resolved.hash}")` : cssText.slice(item.start, item.end);
    cursor = item.end;
  }
  out += cssText.slice(cursor);
  return out;
}

export function createProxiedWorkerClass(
  getSession,
  { getModuleLoader = () => noSwRuntimeConfig.moduleLoader, BaseWorker = NativeWorker } = {},
) {
  class TunnelWorkerProxy extends EventTarget {
    constructor(parsed, options) {
      super();
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      this._real = null;
      this._terminated = false;
      this._queue = [];
      this._abort = new AbortController();
      this._ownedBlobUrl = "";

      const emit = (type, event) => {
        const handler = this[`on${type}`];
        if (typeof handler === "function") {
          try {
            handler.call(this, event);
          } catch (err) {
            console.error(err);
          }
        }
        this.dispatchEvent(event);
      };

      const isModule = options?.type === "module";
      const targetPath = `${parsed.pathname}${parsed.search}`;

      void (async () => {
        try {
          let blobUrl = "";
          if (isModule) {
            const loader = getModuleLoader();
            if (loader) {
              blobUrl = await loader.loadModule(targetPath);
            }
          }
          if (!blobUrl) {
            const session = getSession();
            if (!session) throw new Error("Tunnel is not connected");
            const res = await fetchOverSessionNoSw(
              session,
              parsed,
              { method: "GET", signal: this._abort.signal },
              null,
            );
            if (!res.ok) throw new Error(`Worker HTTP ${res.status}`);
            const text = await res.text();
            blobUrl = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
            this._ownedBlobUrl = blobUrl;
          }
          if (this._terminated) {
            if (this._ownedBlobUrl) {
              URL.revokeObjectURL(this._ownedBlobUrl);
              this._ownedBlobUrl = "";
            }
            return;
          }
          const real = new BaseWorker(blobUrl, options);
          this._real = real;
          real.addEventListener("message", (ev) => {
            emit("message", new MessageEvent("message", { data: ev.data, ports: ev.ports }));
          });
          real.addEventListener("messageerror", (ev) => {
            emit("messageerror", new MessageEvent("messageerror", { data: ev.data }));
          });
          real.addEventListener("error", (ev) => {
            emit("error", new Event("error"));
            void ev;
          });
          for (const item of this._queue.splice(0)) {
            if (item.transfer !== undefined) real.postMessage(item.msg, item.transfer);
            else real.postMessage(item.msg);
          }
        } catch {
          if (!this._terminated) {
            emit("error", new Event("error"));
          }
        }
      })();
    }

    postMessage(msg, transfer) {
      if (this._terminated) return;
      if (this._real) {
        if (transfer !== undefined) this._real.postMessage(msg, transfer);
        else this._real.postMessage(msg);
      } else {
        this._queue.push({ msg, transfer });
      }
    }

    terminate() {
      if (this._terminated) return;
      this._terminated = true;
      this._queue.length = 0;
      try {
        this._abort.abort();
      } catch {
        // ignore
      }
      if (this._real) {
        this._real.terminate();
        this._real = null;
      }
      if (this._ownedBlobUrl) {
        try {
          URL.revokeObjectURL(this._ownedBlobUrl);
        } catch {
          // ignore
        }
        this._ownedBlobUrl = "";
      }
    }
  }

  function ProxiedWorker(scriptURL, options) {
    const raw = String(scriptURL);
    if (/^(?:blob:|data:)/i.test(raw) || !BaseWorker) {
      return new BaseWorker(scriptURL, options);
    }
    const { origin, baseHref } = getPageOriginAndBase();
    let parsed = null;
    try {
      parsed = new URL(raw, baseHref);
    } catch {
      parsed = null;
    }
    if (
      parsed &&
      parsed.origin === origin &&
      (parsed.pathname.startsWith("/assets/") || parsed.pathname.startsWith("/preview/")) &&
      getSession()
    ) {
      return new TunnelWorkerProxy(parsed, options);
    }
    return new BaseWorker(scriptURL, options);
  }

  if (BaseWorker && BaseWorker.prototype) {
    ProxiedWorker.prototype = BaseWorker.prototype;
  }
  return ProxiedWorker;
}

async function readBoundedResponseBlob(res, maxBytes, controller) {
  const lenHeader = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {
      // ignore
    }
    try {
      controller?.abort();
    } catch {
      // ignore
    }
    throw new Error("Media response exceeds maximum size");
  }
  const mime = res.headers?.get?.("content-type") || "";
  if (!res.body || typeof res.body.getReader !== "function") {
    const blob = await res.blob();
    if (blob.size > maxBytes) {
      throw new Error("Media response exceeds maximum size");
    }
    return blob;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const part =
        value instanceof Uint8Array
          ? value
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      total += part.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          controller?.abort();
        } catch {
          // ignore
        }
        throw new Error("Media response exceeds maximum size");
      }
      chunks.push(part);
    }
  } finally {
    reader.releaseLock();
  }
  return new Blob(chunks, mime ? { type: mime } : undefined);
}

/**
 * Install No-SW DOM interceptors: dynamic `<script>` loader, `<a download>`
 * interceptor, and bounded/abortable media proxy with `srcset` & SVG `<image>`
 * support. Accepts an injectable `env` for isolated unit testing.
 */
export function installNoSwDomProxies(getSession, config = noSwRuntimeConfig, env = globalThis) {
  const doc = env.document;
  const UrlCtor = env.URL || URL;
  if (!doc || typeof UrlCtor?.createObjectURL !== "function") return null;

  const MAX_MEDIA_CACHE = 256;
  const mediaBlobCache = new Map();
  const mediaInflight = new Map();
  const cssBlobCache = new Map();
  const cssBlobInflight = new Map();
  const cssAssetBlobCache = new Map();
  const elementControllers = new WeakMap();
  const elementOneShotUrls = new WeakMap();
  const elementErrorListeners = new WeakMap();

  const getOriginAndBase = () => {
    const loc = env.window?.location || env.location || globalThis.location;
    const origin = loc?.origin || "";
    const baseHref = doc.baseURI || loc?.href || "http://localhost/";
    return { origin, baseHref };
  };

  const isUncacheableMediaPath = (pathname) =>
    pathname === "/api/workspace-file/media" ||
    pathname.startsWith("/api/workspace-file/media/") ||
    pathname === "/api/workspace-file/video" ||
    pathname.startsWith("/api/workspace-file/video/");

  const isAudioVideoElement = (el) => {
    if (!el) return false;
    if (typeof env.HTMLMediaElement === "function" && el instanceof env.HTMLMediaElement) {
      return true;
    }
    if (typeof env.HTMLSourceElement === "function" && el instanceof env.HTMLSourceElement) {
      return true;
    }
    const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
    return tag === "VIDEO" || tag === "AUDIO" || tag === "SOURCE";
  };

  const isSvgImageElement = (el) => {
    if (!el) return false;
    if (typeof env.SVGImageElement === "function" && el instanceof env.SVGImageElement) {
      return true;
    }
    const tag = typeof el.tagName === "string" ? el.tagName.toLowerCase() : "";
    return tag === "image" && el.namespaceURI === "http://www.w3.org/2000/svg";
  };

  const isScriptElement = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (typeof env.HTMLScriptElement === "function" && el instanceof env.HTMLScriptElement) {
      return true;
    }
    return String(el.tagName || "").toUpperCase() === "SCRIPT";
  };

  const isLinkElement = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (typeof env.HTMLLinkElement === "function" && el instanceof env.HTMLLinkElement) {
      return true;
    }
    return String(el.tagName || "").toUpperCase() === "LINK";
  };

  const resolveProxiedUrl = (rawUrl) => {
    if (typeof rawUrl !== "string") return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || /^(?:blob:|data:|javascript:)/i.test(trimmed)) return null;
    const { origin, baseHref } = getOriginAndBase();
    let parsed;
    try {
      parsed = new URL(trimmed, baseHref);
    } catch {
      return null;
    }
    if (parsed.origin !== origin) return null;
    if (!shouldProxySameOriginPath(parsed.pathname, "GET", Boolean(config.tunnelOnly))) {
      return null;
    }
    return parsed;
  };

  const abortElementFetch = (el) => {
    const ctrl = elementControllers.get(el);
    if (ctrl) {
      elementControllers.delete(el);
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
  };

  const revokeElementOneShotUrl = (el) => {
    const prevUrl = elementOneShotUrls.get(el);
    if (prevUrl) {
      elementOneShotUrls.delete(el);
      try {
        UrlCtor.revokeObjectURL(prevUrl);
      } catch {
        // ignore
      }
    }
    const errListener = elementErrorListeners.get(el);
    if (errListener && typeof el.removeEventListener === "function") {
      elementErrorListeners.delete(el);
      el.removeEventListener("error", errListener);
    }
  };

  const cleanupElementMedia = (el) => {
    if (!el || el.nodeType !== 1) return;
    abortElementFetch(el);
    revokeElementOneShotUrl(el);
    el.__codexhostProxiedSrc = "";
    el.__codexhostProxiedSrcset = "";
    el.__codexhostProxiedHref = "";
    if (typeof el.querySelectorAll === "function") {
      for (const child of el.querySelectorAll("img,video,audio,source,image")) {
        abortElementFetch(child);
        revokeElementOneShotUrl(child);
        child.__codexhostProxiedSrc = "";
        child.__codexhostProxiedSrcset = "";
        child.__codexhostProxiedHref = "";
      }
    }
  };

  const putImageCache = (key, blobUrl) => {
    mediaBlobCache.set(key, blobUrl);
    while (mediaBlobCache.size > MAX_MEDIA_CACHE) {
      const oldestKey = mediaBlobCache.keys().next().value;
      const oldestUrl = mediaBlobCache.get(oldestKey);
      mediaBlobCache.delete(oldestKey);
      if (oldestUrl) {
        try {
          UrlCtor.revokeObjectURL(oldestUrl);
        } catch {
          // ignore
        }
      }
    }
  };

  const fetchMediaForElement = async (el, parsed, maxBytesOverride = null) => {
    const isAv = isAudioVideoElement(el);
    const uncacheable = isAv || isUncacheableMediaPath(parsed.pathname);
    const key = `${parsed.pathname}${parsed.search}`;

    if (!uncacheable) {
      const cached = mediaBlobCache.get(key);
      if (cached) {
        mediaBlobCache.delete(key);
        mediaBlobCache.set(key, cached);
        return { blobUrl: cached, oneShot: false };
      }
    }

    const session = getSession();
    if (!session) return { blobUrl: "", oneShot: false };

    const controller = new AbortController();
    elementControllers.set(el, controller);

    const maxAvBytes =
      typeof maxBytesOverride === "number" && maxBytesOverride > 0
        ? maxBytesOverride
        : typeof env.__CODEXHOST_MAX_AV_MEDIA_BYTES__ === "number" &&
            env.__CODEXHOST_MAX_AV_MEDIA_BYTES__ > 0
          ? env.__CODEXHOST_MAX_AV_MEDIA_BYTES__
          : MAX_AV_MEDIA_BYTES;
    const maxImgCacheBytes =
      typeof env.__CODEXHOST_MAX_IMAGE_CACHE_BYTES__ === "number" &&
      env.__CODEXHOST_MAX_IMAGE_CACHE_BYTES__ > 0
        ? env.__CODEXHOST_MAX_IMAGE_CACHE_BYTES__
        : MAX_IMAGE_CACHE_BYTES;

    try {
      const res = await fetchOverSessionNoSw(
        session,
        parsed,
        { method: "GET", signal: controller.signal },
        null,
      );
      if (!res.ok) return { blobUrl: "", oneShot: false };
      const blob = await readBoundedResponseBlob(res, maxAvBytes, controller);
      if (controller.signal.aborted) return { blobUrl: "", oneShot: false };
      const blobUrl = UrlCtor.createObjectURL(blob);
      if (controller.signal.aborted) {
        try {
          UrlCtor.revokeObjectURL(blobUrl);
        } catch {
          // ignore
        }
        return { blobUrl: "", oneShot: false };
      }
      if (!uncacheable && blob.size <= maxImgCacheBytes) {
        putImageCache(key, blobUrl);
        return { blobUrl, oneShot: false };
      }
      return { blobUrl, oneShot: true };
    } catch {
      return { blobUrl: "", oneShot: false };
    } finally {
      if (elementControllers.get(el) === controller) {
        elementControllers.delete(el);
      }
    }
  };

  const fetchSharedImageBlobUrl = (parsed) => {
    const key = `${parsed.pathname}${parsed.search}`;
    const uncacheable = isUncacheableMediaPath(parsed.pathname);
    if (!uncacheable) {
      const cached = mediaBlobCache.get(key);
      if (cached) {
        mediaBlobCache.delete(key);
        mediaBlobCache.set(key, cached);
        return Promise.resolve(cached);
      }
      const existing = mediaInflight.get(key);
      if (existing) return existing;
    }
    const session = getSession();
    if (!session) return Promise.resolve("");
    const promise = fetchOverSessionNoSw(session, parsed, { method: "GET" }, null)
      .then(async (res) => {
        if (!res.ok) return "";
        const blob = await readBoundedResponseBlob(res, MAX_AV_MEDIA_BYTES, null);
        const blobUrl = UrlCtor.createObjectURL(blob);
        if (!uncacheable && blob.size <= MAX_IMAGE_CACHE_BYTES) {
          putImageCache(key, blobUrl);
        }
        return blobUrl;
      })
      .catch(() => "")
      .finally(() => {
        if (!uncacheable) mediaInflight.delete(key);
      });
    if (!uncacheable) mediaInflight.set(key, promise);
    return promise;
  };

  const imgSrcDesc =
    typeof env.HTMLImageElement === "function"
      ? Object.getOwnPropertyDescriptor(env.HTMLImageElement.prototype, "src")
      : null;
  const imgSrcsetDesc =
    typeof env.HTMLImageElement === "function"
      ? Object.getOwnPropertyDescriptor(env.HTMLImageElement.prototype, "srcset")
      : null;
  const mediaSrcDesc =
    typeof env.HTMLMediaElement === "function"
      ? Object.getOwnPropertyDescriptor(env.HTMLMediaElement.prototype, "src")
      : null;
  const sourceSrcDesc =
    typeof env.HTMLSourceElement === "function"
      ? Object.getOwnPropertyDescriptor(env.HTMLSourceElement.prototype, "src")
      : null;
  const ElementProto = env.Element?.prototype;
  const origSetAttr = ElementProto?.setAttribute;
  const origSetAttrNS = ElementProto?.setAttributeNS;
  const origRemoveAttr = ElementProto?.removeAttribute;

  const getNativeSrcSetter = (el) => {
    if (typeof env.HTMLImageElement === "function" && el instanceof env.HTMLImageElement) {
      return imgSrcDesc?.set || null;
    }
    if (typeof env.HTMLMediaElement === "function" && el instanceof env.HTMLMediaElement) {
      return mediaSrcDesc?.set || null;
    }
    if (typeof env.HTMLSourceElement === "function" && el instanceof env.HTMLSourceElement) {
      return sourceSrcDesc?.set || null;
    }
    return null;
  };

  const applyProxiedSrc = (el, rawUrl, nativeSet) => {
    abortElementFetch(el);
    revokeElementOneShotUrl(el);

    const parsed = resolveProxiedUrl(rawUrl);
    if (!parsed) {
      el.__codexhostProxiedSrc = "";
      if (nativeSet) nativeSet.call(el, rawUrl);
      else origSetAttr?.call(el, "src", rawUrl);
      return;
    }
    const key = `${parsed.pathname}${parsed.search}`;
    el.__codexhostProxiedSrc = key;

    const isAv = isAudioVideoElement(el);
    const uncacheable = isAv || isUncacheableMediaPath(parsed.pathname);
    if (!uncacheable) {
      const cached = mediaBlobCache.get(key);
      if (cached) {
        mediaBlobCache.delete(key);
        mediaBlobCache.set(key, cached);
        if (nativeSet) nativeSet.call(el, cached);
        else origSetAttr?.call(el, "src", cached);
        return;
      }
    }

    void fetchMediaForElement(el, parsed).then(({ blobUrl, oneShot }) => {
      if (!blobUrl || el.__codexhostProxiedSrc !== key) {
        if (blobUrl && oneShot) {
          try {
            UrlCtor.revokeObjectURL(blobUrl);
          } catch {
            // ignore
          }
        }
        return;
      }
      if (oneShot) {
        elementOneShotUrls.set(el, blobUrl);
        if (typeof el.addEventListener === "function") {
          const onError = () => revokeElementOneShotUrl(el);
          elementErrorListeners.set(el, onError);
          el.addEventListener("error", onError, { once: true });
        }
      }
      if (nativeSet) nativeSet.call(el, blobUrl);
      else origSetAttr?.call(el, "src", blobUrl);
      if (
        typeof env.HTMLSourceElement === "function" &&
        el instanceof env.HTMLSourceElement &&
        typeof el.parentElement?.load === "function"
      ) {
        el.parentElement.load();
      }
    });
  };

  const applyProxiedSrcset = (el, rawSrcset, nativeSet) => {
    const candidates = parseSrcsetCandidates(rawSrcset);
    const hasProxied = candidates.some((c) => Boolean(resolveProxiedUrl(c.url)));
    if (!hasProxied) {
      el.__codexhostProxiedSrcset = "";
      if (nativeSet) nativeSet.call(el, rawSrcset);
      else origSetAttr?.call(el, "srcset", rawSrcset);
      return;
    }
    el.__codexhostProxiedSrcset = rawSrcset;
    void Promise.all(
      candidates.map(async (cand) => {
        const parsed = resolveProxiedUrl(cand.url);
        if (!parsed) return cand.descriptor ? `${cand.url} ${cand.descriptor}` : cand.url;
        const blobUrl = await fetchSharedImageBlobUrl(parsed);
        const resolved = blobUrl || cand.url;
        return cand.descriptor ? `${resolved} ${cand.descriptor}` : resolved;
      }),
    ).then((parts) => {
      if (el.__codexhostProxiedSrcset !== rawSrcset) return;
      const nextVal = parts.join(", ");
      if (nativeSet) nativeSet.call(el, nextVal);
      else origSetAttr?.call(el, "srcset", nextVal);
    });
  };

  const applyProxiedSvgHref = (el, rawUrl, attrName, ns = null) => {
    abortElementFetch(el);
    revokeElementOneShotUrl(el);
    const parsed = resolveProxiedUrl(rawUrl);
    if (!parsed) {
      el.__codexhostProxiedHref = "";
      if (ns !== null && origSetAttrNS) origSetAttrNS.call(el, ns, attrName, rawUrl);
      else origSetAttr?.call(el, attrName, rawUrl);
      return;
    }
    const key = `${parsed.pathname}${parsed.search}`;
    el.__codexhostProxiedHref = key;
    void fetchMediaForElement(el, parsed).then(({ blobUrl, oneShot }) => {
      if (!blobUrl || el.__codexhostProxiedHref !== key) {
        if (blobUrl && oneShot) {
          try {
            UrlCtor.revokeObjectURL(blobUrl);
          } catch {
            // ignore
          }
        }
        return;
      }
      if (oneShot) {
        elementOneShotUrls.set(el, blobUrl);
      }
      if (ns !== null && origSetAttrNS) origSetAttrNS.call(el, ns, attrName, blobUrl);
      else origSetAttr?.call(el, attrName, blobUrl);
    });
  };

  const patchProtoProp = (Proto, prop, desc, applyFn) => {
    if (!Proto || !desc?.set || !desc.configurable) return;
    Object.defineProperty(Proto, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set(val) {
        applyFn(this, val, desc.set);
      },
    });
  };

  if (typeof env.HTMLImageElement === "function") {
    patchProtoProp(env.HTMLImageElement.prototype, "src", imgSrcDesc, applyProxiedSrc);
    patchProtoProp(env.HTMLImageElement.prototype, "srcset", imgSrcsetDesc, applyProxiedSrcset);
  }
  if (typeof env.HTMLMediaElement === "function") {
    patchProtoProp(env.HTMLMediaElement.prototype, "src", mediaSrcDesc, applyProxiedSrc);
  }
  if (typeof env.HTMLSourceElement === "function") {
    patchProtoProp(env.HTMLSourceElement.prototype, "src", sourceSrcDesc, applyProxiedSrc);
  }

  if (ElementProto && origSetAttr) {
    ElementProto.setAttribute = function ProxiedSetAttribute(name, value) {
      if (typeof name === "string") {
        const lower = name.toLowerCase();
        if (lower === "src") {
          const nativeSet = getNativeSrcSetter(this);
          if (nativeSet) {
            applyProxiedSrc(this, String(value), nativeSet);
            return;
          }
        } else if (
          lower === "srcset" &&
          typeof env.HTMLImageElement === "function" &&
          this instanceof env.HTMLImageElement
        ) {
          applyProxiedSrcset(this, String(value), imgSrcsetDesc?.set || null);
          return;
        } else if ((lower === "href" || lower === "xlink:href") && isSvgImageElement(this)) {
          applyProxiedSvgHref(this, String(value), name, null);
          return;
        }
      }
      return origSetAttr.call(this, name, value);
    };
  }

  if (ElementProto && origSetAttrNS) {
    ElementProto.setAttributeNS = function ProxiedSetAttributeNS(ns, name, value) {
      if (typeof name === "string" && isSvgImageElement(this)) {
        const local = name.includes(":") ? name.split(":")[1] : name;
        if (local.toLowerCase() === "href") {
          applyProxiedSvgHref(this, String(value), name, ns);
          return;
        }
      }
      return origSetAttrNS.call(this, ns, name, value);
    };
  }

  if (ElementProto && origRemoveAttr) {
    ElementProto.removeAttribute = function ProxiedRemoveAttribute(name) {
      if (typeof name === "string") {
        const lower = name.toLowerCase();
        if (lower === "src" || lower === "srcset" || lower === "href" || lower === "xlink:href") {
          abortElementFetch(this);
          revokeElementOneShotUrl(this);
          if (lower === "src") this.__codexhostProxiedSrc = "";
          else if (lower === "srcset") this.__codexhostProxiedSrcset = "";
          else this.__codexhostProxiedHref = "";
        }
      }
      return origRemoveAttr.call(this, name);
    };
  }

  // Dynamic <script> and <link> insertion proxies for /codexhost-settings.js, /plugins/*,
  // /api/extensions/assets/*, and tunnel-only /assets/* & /preview/* preloads/stylesheets.
  const dispatchElementEvent = (el, type) => {
    const ev = new Event(type);
    const handler = el[`on${type}`];
    let calledByDispatch = false;
    if (typeof el.dispatchEvent === "function") {
      // On real HTMLElement, dispatchEvent invokes on<type> automatically; on plain mock
      // EventTargets it does not, so invoke on<type> only if not native HTMLElement.
      const isNativeDom = typeof env.HTMLElement === "function" && el instanceof env.HTMLElement;
      if (isNativeDom) {
        calledByDispatch = true;
      }
      el.dispatchEvent(ev);
    }
    if (!calledByDispatch && typeof handler === "function") {
      try {
        handler.call(el, ev);
      } catch (err) {
        console.error(err);
      }
    }
  };

  const fetchCssAssetBlobUrl = (urlObj) => {
    const key = `${urlObj.pathname}${urlObj.search}`;
    const existing = cssAssetBlobCache.get(key);
    if (existing) return existing;
    const session = getSession();
    if (!session) return Promise.resolve("");
    const promise = fetchOverSessionNoSw(session, urlObj, { method: "GET" }, null)
      .then(async (res) => {
        if (!res.ok) return "";
        const blob = await res.blob();
        return UrlCtor.createObjectURL(blob);
      })
      .catch(() => "")
      .then((blobUrl) => {
        if (!blobUrl) cssAssetBlobCache.delete(key);
        return blobUrl;
      });
    cssAssetBlobCache.set(key, promise);
    return promise;
  };

  const loadTunnelStylesheetBlobUrl = (parsed, fallbackIntegrity = "") => {
    const cacheKey = `${parsed.pathname}${parsed.search}`;
    const cached = cssBlobCache.get(cacheKey);
    if (cached) return Promise.resolve(cached);
    const inflight = cssBlobInflight.get(cacheKey);
    if (inflight) return inflight;

    const promise = (async () => {
      const session = getSession();
      if (!session) throw new Error("Tunnel is not connected");
      const res = await fetchOverSessionNoSw(session, parsed, { method: "GET" }, null);
      if (!res.ok) throw new Error(`Stylesheet HTTP ${res.status} for ${parsed.pathname}`);
      const cssText = await res.text();
      const expectedSri = config.assetIntegrity?.[parsed.pathname] || fallbackIntegrity || null;
      if (expectedSri) {
        const ok = await verifySha256Sri(utf8Encode(cssText), expectedSri);
        if (!ok) throw new Error(`SRI mismatch for ${parsed.pathname}`);
      }
      const { origin } = getOriginAndBase();
      const rewrittenCss = await rewriteTunnelCss(
        cssText,
        parsed.pathname,
        fetchCssAssetBlobUrl,
        origin || parsed.origin,
      );
      const blobUrl = UrlCtor.createObjectURL(new Blob([rewrittenCss], { type: "text/css" }));
      cssBlobCache.set(cacheKey, blobUrl);
      return blobUrl;
    })().finally(() => {
      cssBlobInflight.delete(cacheKey);
    });

    cssBlobInflight.set(cacheKey, promise);
    return promise;
  };

  const resolveProxiedLink = (link) => {
    if (!isLinkElement(link) || link.__codexhostLinkProxied) return null;
    const rawRel =
      (typeof link.getAttribute === "function" ? link.getAttribute("rel") : "") || link.rel || "";
    const relTokens = String(rawRel).trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (relTokens.length === 0) return null;
    const isStylesheet = relTokens.includes("stylesheet");
    const isModulePreload = relTokens.includes("modulepreload");
    const isPreload = relTokens.includes("preload");
    const isPrefetch = relTokens.includes("prefetch");
    if (!isStylesheet && !isModulePreload && !isPreload && !isPrefetch) return null;

    const rawAs =
      (typeof link.getAttribute === "function" ? link.getAttribute("as") : "") || link.as || "";
    const asAttr = String(rawAs).trim().toLowerCase();

    const rawHref =
      (typeof link.getAttribute === "function" ? link.getAttribute("href") : "") || link.href || "";
    const trimmed = String(rawHref).trim();
    if (!trimmed || /^(?:blob:|data:|javascript:)/i.test(trimmed)) return null;

    const { origin, baseHref } = getOriginAndBase();
    let parsed;
    try {
      parsed = new URL(trimmed, baseHref);
    } catch {
      return null;
    }
    if (parsed.origin !== origin) return null;
    const p = parsed.pathname;
    const isTarget =
      p.startsWith("/api/extensions/assets/") ||
      p.startsWith("/plugins/") ||
      (config.tunnelOnly && (p.startsWith("/assets/") || p.startsWith("/preview/")));
    if (!isTarget) return null;

    let kind = "preload-other";
    if (isStylesheet) {
      kind = "stylesheet";
    } else if (isModulePreload || (isPreload && asAttr === "script")) {
      kind = "modulepreload";
    } else if (isPreload && asAttr === "style") {
      kind = "preload-style";
    }
    return { parsed, kind };
  };

  const applyStylesheetBlobToLink = (link, parsed, blobCssUrl) => {
    if (origSetAttr) {
      origSetAttr.call(link, "href", blobCssUrl);
      origSetAttr.call(link, "type", "text/css");
      origSetAttr.call(link, "data-codexhost-tunnel-href", parsed.pathname);
      if (origRemoveAttr) origRemoveAttr.call(link, "integrity");
    } else {
      link.href = blobCssUrl;
      link.type = "text/css";
    }
  };

  const interceptLinkInsertion = (link, insertNative) => {
    const resolved = resolveProxiedLink(link);
    if (!resolved) return false;
    link.__codexhostLinkProxied = true;

    const { parsed, kind } = resolved;
    const cacheKey = `${parsed.pathname}${parsed.search}`;

    if (kind === "stylesheet") {
      const cachedBlobUrl = cssBlobCache.get(cacheKey);
      if (cachedBlobUrl) {
        applyStylesheetBlobToLink(link, parsed, cachedBlobUrl);
        insertNative(link);
        return true;
      }

      let cancelled = false;
      const origRemove = typeof link.remove === "function" ? link.remove.bind(link) : null;
      link.remove = () => {
        cancelled = true;
        if (origRemove) origRemove();
      };

      const fallbackIntegrity = String(
        (typeof link.getAttribute === "function" ? link.getAttribute("integrity") : "") ||
          link.integrity ||
          "",
      ).trim();

      void loadTunnelStylesheetBlobUrl(parsed, fallbackIntegrity)
        .then((blobCssUrl) => {
          if (cancelled) return;
          applyStylesheetBlobToLink(link, parsed, blobCssUrl);
          insertNative(link);
        })
        .catch(() => {
          if (!cancelled) {
            dispatchElementEvent(link, "error");
          }
        });
      return true;
    }

    let cancelled = false;
    const origRemove = typeof link.remove === "function" ? link.remove.bind(link) : null;
    link.remove = () => {
      cancelled = true;
      if (origRemove) origRemove();
    };

    if (kind === "modulepreload") {
      const loader = config.moduleLoader;
      const warmFn =
        loader && typeof loader.loadModule === "function"
          ? loader.loadModule
          : loader && typeof loader.load === "function"
            ? loader.load
            : null;
      if (warmFn) {
        try {
          void Promise.resolve(warmFn.call(loader, cacheKey))
            .then(() => {
              if (!cancelled) dispatchElementEvent(link, "load");
            })
            .catch(() => {
              if (!cancelled) dispatchElementEvent(link, "error");
            });
        } catch {
          queueMicrotask(() => {
            if (!cancelled) dispatchElementEvent(link, "error");
          });
        }
      } else {
        queueMicrotask(() => {
          if (!cancelled) dispatchElementEvent(link, "load");
        });
      }
      return true;
    }

    if (kind === "preload-style") {
      const fallbackIntegrity = String(
        (typeof link.getAttribute === "function" ? link.getAttribute("integrity") : "") ||
          link.integrity ||
          "",
      ).trim();

      void loadTunnelStylesheetBlobUrl(parsed, fallbackIntegrity)
        .then(() => {
          if (!cancelled) dispatchElementEvent(link, "load");
        })
        .catch(() => {
          if (!cancelled) dispatchElementEvent(link, "error");
        });
      return true;
    }

    void fetchCssAssetBlobUrl(parsed).finally(() => {
      if (!cancelled) dispatchElementEvent(link, "load");
    });
    return true;
  };

  const resolveProxiedScript = (script) => {
    if (!isScriptElement(script) || script.__codexhostScriptProxied) return null;
    const rawSrc =
      (typeof script.getAttribute === "function" ? script.getAttribute("src") : "") ||
      script.src ||
      "";
    const trimmed = String(rawSrc).trim();
    if (!trimmed || /^(?:blob:|data:|javascript:)/i.test(trimmed)) return null;
    const { origin, baseHref } = getOriginAndBase();
    let parsed;
    try {
      parsed = new URL(trimmed, baseHref);
    } catch {
      return null;
    }
    if (parsed.origin !== origin) return null;
    const p = parsed.pathname;
    const isTarget =
      p === "/codexhost-settings.js" ||
      p.startsWith("/plugins/") ||
      (config.tunnelOnly && (p.startsWith("/assets/") || p.startsWith("/preview/")));
    return isTarget ? parsed : null;
  };

  const interceptScriptInsertion = (script, insertNative) => {
    const parsed = resolveProxiedScript(script);
    if (!parsed) return false;
    script.__codexhostScriptProxied = true;

    // 1. /codexhost-settings.js with CDN + SRI -> rewrite directly to CDN with SRI.
    const expectedSri = config.assetIntegrity?.[parsed.pathname] || null;
    if (parsed.pathname === "/codexhost-settings.js" && config.assetCdnPrefix && expectedSri) {
      const cdnUrl = `${config.assetCdnPrefix}/codexhost-settings.js`;
      if (origSetAttr) {
        origSetAttr.call(script, "src", cdnUrl);
        if (!script.hasAttribute?.("crossorigin"))
          origSetAttr.call(script, "crossorigin", "anonymous");
        origSetAttr.call(script, "integrity", expectedSri);
      } else {
        script.src = cdnUrl;
        script.crossOrigin = "anonymous";
        script.integrity = expectedSri;
      }
      insertNative(script);
      return true;
    }

    // 2. Load script over E2EE tunnel via Blob URL (using Tunnel ES-Module Loader for type="module").
    let cancelled = false;
    const origRemove = typeof script.remove === "function" ? script.remove.bind(script) : null;
    script.remove = () => {
      cancelled = true;
      if (origRemove) origRemove();
    };

    const isModule =
      String(
        (typeof script.getAttribute === "function" ? script.getAttribute("type") : script.type) ||
          "",
      )
        .trim()
        .toLowerCase() === "module";

    void (async () => {
      try {
        const session = getSession();
        if (!session) throw new Error("Tunnel is not connected");
        let blobUrl = "";
        let shouldRevokeOnSettle = false;
        if (isModule && config.moduleLoader) {
          blobUrl = await config.moduleLoader.loadModule(`${parsed.pathname}${parsed.search}`);
        } else {
          const res = await fetchOverSessionNoSw(session, parsed, { method: "GET" }, null);
          if (!res.ok) throw new Error(`Script HTTP ${res.status}`);
          const text = await res.text();
          if (expectedSri) {
            const ok = await verifySha256Sri(utf8Encode(text), expectedSri);
            if (!ok) throw new Error(`SRI mismatch for ${parsed.pathname}`);
          }
          blobUrl = UrlCtor.createObjectURL(new Blob([text], { type: "text/javascript" }));
          shouldRevokeOnSettle = true;
        }
        if (cancelled) {
          if (shouldRevokeOnSettle) {
            try {
              UrlCtor.revokeObjectURL(blobUrl);
            } catch {
              // ignore
            }
          }
          return;
        }
        if (shouldRevokeOnSettle && typeof script.addEventListener === "function") {
          const revoke = () => {
            try {
              UrlCtor.revokeObjectURL(blobUrl);
            } catch {
              // ignore
            }
          };
          script.addEventListener("load", revoke, { once: true });
          script.addEventListener("error", revoke, { once: true });
        }
        if (origSetAttr) {
          origSetAttr.call(script, "src", blobUrl);
          if (origRemoveAttr) origRemoveAttr.call(script, "integrity");
        } else {
          script.src = blobUrl;
        }
        insertNative(script);
      } catch {
        if (!cancelled) {
          dispatchElementEvent(script, "error");
        }
      }
    })();

    return true;
  };

  const interceptDynamicInsertion = (node, insertNative) =>
    interceptScriptInsertion(node, insertNative) || interceptLinkInsertion(node, insertNative);

  const NodeProto = env.Node?.prototype;
  const origAppendChild = NodeProto?.appendChild;
  const origInsertBefore = NodeProto?.insertBefore;
  if (NodeProto && origAppendChild) {
    NodeProto.appendChild = function ProxiedAppendChild(child) {
      if (interceptDynamicInsertion(child, (node) => origAppendChild.call(this, node))) {
        return child;
      }
      return origAppendChild.call(this, child);
    };
  }
  if (NodeProto && origInsertBefore) {
    NodeProto.insertBefore = function ProxiedInsertBefore(newNode, referenceNode) {
      if (
        interceptDynamicInsertion(newNode, (node) => {
          const ref = referenceNode && referenceNode.parentNode === this ? referenceNode : null;
          return origInsertBefore.call(this, node, ref);
        })
      ) {
        return newNode;
      }
      return origInsertBefore.call(this, newNode, referenceNode);
    };
  }
  if (ElementProto && typeof ElementProto.append === "function") {
    const origAppend = ElementProto.append;
    ElementProto.append = function ProxiedAppend(...nodes) {
      const remaining = [];
      for (const node of nodes) {
        if (
          !interceptDynamicInsertion(node, (el) => {
            if (origAppendChild) origAppendChild.call(this, el);
            else origAppend.call(this, el);
          })
        ) {
          remaining.push(node);
        }
      }
      if (remaining.length > 0) {
        return origAppend.apply(this, remaining);
      }
    };
  }
  if (ElementProto && typeof ElementProto.prepend === "function") {
    const origPrepend = ElementProto.prepend;
    ElementProto.prepend = function ProxiedPrepend(...nodes) {
      const remaining = [];
      for (const node of nodes) {
        if (
          !interceptDynamicInsertion(node, (el) => {
            if (origInsertBefore) {
              origInsertBefore.call(this, el, this.firstChild ?? this.children?.[0] ?? null);
            } else {
              origPrepend.call(this, el);
            }
          })
        ) {
          remaining.push(node);
        }
      }
      if (remaining.length > 0) {
        return origPrepend.apply(this, remaining);
      }
    };
  }

  // Intercept same-origin <a download> via both document capture-phase click AND
  // programmatic HTMLAnchorElement.prototype.click (detached anchors).
  const AnchorProto = env.HTMLAnchorElement?.prototype;
  const origAnchorClick = AnchorProto?.click || null;

  const resolveProxiedDownloadAnchor = (anchor) => {
    if (!anchor || anchor.__codexhostBypassDownload) return null;
    const hasDownload =
      typeof anchor.hasAttribute === "function"
        ? anchor.hasAttribute("download")
        : typeof anchor.download === "string" && anchor.download !== "";
    if (!hasDownload) return null;
    const rawHref =
      (typeof anchor.getAttribute === "function" ? anchor.getAttribute("href") : "") ||
      anchor.href ||
      "";
    return resolveProxiedUrl(String(rawHref));
  };

  const triggerProxiedAnchorDownload = async (anchor, parsed) => {
    const session = getSession();
    if (!session) return false;
    const res = await fetchOverSessionNoSw(session, parsed, { method: "GET" }, null);
    if (!res.ok) return false;
    const blob = await res.blob();
    const filename = extractDownloadFilename(
      anchor,
      res.headers.get("content-disposition") || "",
      parsed.pathname,
    );
    const blobUrl = UrlCtor.createObjectURL(blob);
    const dl = doc.createElement("a");
    dl.__codexhostBypassDownload = true;
    if (origSetAttr) {
      origSetAttr.call(dl, "href", blobUrl);
      origSetAttr.call(dl, "download", filename);
    } else {
      dl.href = blobUrl;
      dl.download = filename;
    }
    if (dl.style) dl.style.display = "none";
    const host = doc.body || doc.documentElement;
    if (host && origAppendChild) {
      origAppendChild.call(host, dl);
    } else if (host && typeof host.appendChild === "function") {
      host.appendChild(dl);
    }
    try {
      if (origAnchorClick) origAnchorClick.call(dl);
      else dl.click?.();
    } finally {
      if (dl.parentNode && typeof dl.parentNode.removeChild === "function") {
        dl.parentNode.removeChild(dl);
      } else {
        dl.remove?.();
      }
      const revokeDelayMs =
        typeof env.__CODEXHOST_DOWNLOAD_REVOKE_DELAY_MS__ === "number"
          ? env.__CODEXHOST_DOWNLOAD_REVOKE_DELAY_MS__
          : 60_000;
      setTimeout(() => {
        try {
          UrlCtor.revokeObjectURL(blobUrl);
        } catch {
          // ignore
        }
      }, revokeDelayMs);
    }
    return true;
  };

  if (AnchorProto && origAnchorClick) {
    AnchorProto.click = function ProxiedAnchorClick() {
      const parsed = resolveProxiedDownloadAnchor(this);
      if (parsed) {
        void triggerProxiedAnchorDownload(this, parsed).catch(() => {});
        return;
      }
      return origAnchorClick.call(this);
    };
  }

  if (typeof doc.addEventListener === "function") {
    doc.addEventListener(
      "click",
      (event) => {
        if (event.defaultPrevented) return;
        const anchor = event.target?.closest?.("a[download]");
        const parsed = resolveProxiedDownloadAnchor(anchor);
        if (!parsed) return;
        event.preventDefault();
        void triggerProxiedAnchorDownload(anchor, parsed).catch(() => {});
      },
      true,
    );
  }

  const rewriteNodeTree = (node) => {
    if (!node || node.nodeType !== 1) return;
    const processElement = (el) => {
      const nativeSrc = getNativeSrcSetter(el);
      if (nativeSrc) {
        const attr = el.getAttribute?.("src");
        if (attr && resolveProxiedUrl(attr)) {
          applyProxiedSrc(el, attr, nativeSrc);
        }
      }
      if (typeof env.HTMLImageElement === "function" && el instanceof env.HTMLImageElement) {
        const srcset = el.getAttribute?.("srcset");
        if (
          srcset &&
          parseSrcsetCandidates(srcset).some((c) => Boolean(resolveProxiedUrl(c.url)))
        ) {
          applyProxiedSrcset(el, srcset, imgSrcsetDesc?.set || null);
        }
      }
      if (isSvgImageElement(el)) {
        const href = el.getAttribute?.("href");
        if (href && resolveProxiedUrl(href)) {
          applyProxiedSvgHref(el, href, "href", null);
        } else {
          const xlinkHref = el.getAttribute?.("xlink:href");
          if (xlinkHref && resolveProxiedUrl(xlinkHref)) {
            applyProxiedSvgHref(el, xlinkHref, "xlink:href", "http://www.w3.org/1999/xlink");
          }
        }
      }
    };
    processElement(node);
    if (typeof node.querySelectorAll === "function") {
      for (const el of node.querySelectorAll(
        "img[src],img[srcset],video[src],audio[src],source[src],image[href],image",
      )) {
        processElement(el);
      }
    }
  };

  if (typeof env.MutationObserver === "function" && doc.documentElement) {
    const obs = new env.MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === "childList") {
          for (const added of m.addedNodes || []) rewriteNodeTree(added);
          for (const removed of m.removedNodes || []) {
            if (!removed?.isConnected) cleanupElementMedia(removed);
          }
        } else if (m.type === "attributes") {
          rewriteNodeTree(m.target);
        }
      }
    });
    obs.observe(doc.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset", "href", "xlink:href"],
    });
  }

  return {
    mediaBlobCache,
    cssBlobCache,
    cssAssetBlobCache,
    elementControllers,
    elementOneShotUrls,
    cleanupElementMedia,
    triggerProxiedAnchorDownload,
    applyProxiedSrc,
    applyProxiedSrcset,
    applyProxiedSvgHref,
  };
}

export function installNoSwHttpProxy(getSession, options = {}) {
  updateNoSwProxyConfig(options);
  if (globalThis.__CODEXHOST_NO_SW_PROXY_INSTALLED__) {
    if (options.tunnelOnly && NativeWorker && !globalThis.__CODEXHOST_WORKER_PROXY_INSTALLED__) {
      globalThis.__CODEXHOST_WORKER_PROXY_INSTALLED__ = true;
      globalThis.Worker = createProxiedWorkerClass(getSession, { BaseWorker: NativeWorker });
    }
    return;
  }
  globalThis.__CODEXHOST_NO_SW_PROXY_INSTALLED__ = true;

  installFileUploadHook(getSession);

  if (NativeFetch) {
    globalThis.fetch = function ProxiedFetch(input, init) {
      const reqObj = typeof Request !== "undefined" && input instanceof Request ? input : null;
      const rawUrl = reqObj ? reqObj.url : String(input);
      const { origin, baseHref } = getPageOriginAndBase();
      let parsed;
      try {
        parsed = new URL(rawUrl, baseHref);
      } catch {
        return NativeFetch(input, init);
      }
      const method = (init?.method || reqObj?.method || "GET").toUpperCase();
      if (
        parsed.origin !== origin ||
        !shouldProxySameOriginPath(parsed.pathname, method, noSwRuntimeConfig.tunnelOnly)
      ) {
        return NativeFetch(input, init);
      }
      const session = getSession();
      if (!session) {
        return Promise.resolve(
          new Response("Remote host tunnel is not connected.", {
            status: 503,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
        );
      }
      return fetchOverSessionNoSw(session, parsed, init, reqObj);
    };
  }

  globalThis.XMLHttpRequest = createProxiedXMLHttpRequestClass(getSession, NativeXMLHttpRequest);

  if (options.tunnelOnly && NativeWorker && !globalThis.__CODEXHOST_WORKER_PROXY_INSTALLED__) {
    globalThis.__CODEXHOST_WORKER_PROXY_INSTALLED__ = true;
    globalThis.Worker = createProxiedWorkerClass(getSession, { BaseWorker: NativeWorker });
  }

  if (typeof navigator !== "undefined" && NativeSendBeacon) {
    try {
      navigator.sendBeacon = function ProxiedSendBeacon(url, data) {
        const { origin, baseHref } = getPageOriginAndBase();
        let parsed;
        try {
          parsed = new URL(String(url), baseHref);
        } catch {
          return NativeSendBeacon(url, data);
        }
        if (parsed.origin !== origin) {
          return NativeSendBeacon(url, data);
        }
        const session = getSession();
        if (!session) return false;
        void fetchOverSessionNoSw(
          session,
          parsed,
          { method: "POST", body: data ?? null },
          null,
        ).catch(() => {});
        return true;
      };
    } catch {
      // Ignore read-only navigator.sendBeacon in restricted environments.
    }
  }

  class TunnelEventSource extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;

    constructor(url, init) {
      super();
      this.CONNECTING = 0;
      this.OPEN = 1;
      this.CLOSED = 2;
      const { baseHref } = getPageOriginAndBase();
      const parsed = new URL(String(url), baseHref);
      this.url = parsed.toString();
      this.withCredentials = Boolean(init?.withCredentials);
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this._closed = false;
      this._abort = null;
      this._reconnectTimer = null;
      this._lastEventId = "";
      this._start(parsed);
    }

    _emit(type, ev) {
      const handler = this[`on${type}`];
      if (typeof handler === "function") {
        try {
          handler.call(this, ev);
        } catch {
          // ignore listener errors
        }
      }
      this.dispatchEvent(ev);
    }

    async _start(parsed) {
      if (this._closed) return;
      const session = getSession();
      if (!session) {
        this._scheduleReconnect(parsed);
        return;
      }
      const controller = new AbortController();
      this._abort = controller;
      try {
        const headers = { accept: "text/event-stream" };
        if (this._lastEventId) headers["last-event-id"] = this._lastEventId;
        const res = await fetchOverSessionNoSw(
          session,
          parsed,
          { method: "GET", headers, signal: controller.signal },
          null,
        );
        if (this._closed) return;
        if (!res.ok || !res.body) {
          throw new Error(`EventSource HTTP ${res.status}`);
        }
        this.readyState = 1;
        this._emit("open", new Event("open"));
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let eventName = "message";
        let dataLines = [];
        const flushEvent = () => {
          if (dataLines.length === 0) {
            eventName = "message";
            return;
          }
          const data = dataLines.join("\n");
          const ev = new MessageEvent(eventName, {
            data,
            origin: parsed.origin,
            lastEventId: this._lastEventId,
          });
          dataLines = [];
          const targetName = eventName;
          eventName = "message";
          if (targetName === "message") {
            this._emit("message", ev);
          } else {
            this.dispatchEvent(ev);
          }
        };
        while (!this._closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            let line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.endsWith("\r")) line = line.slice(0, -1);
            if (line === "") {
              flushEvent();
              continue;
            }
            if (line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon >= 0 ? line.slice(0, colon) : line;
            let val = colon >= 0 ? line.slice(colon + 1) : "";
            if (val.startsWith(" ")) val = val.slice(1);
            if (field === "event") eventName = val || "message";
            else if (field === "data") dataLines.push(val);
            else if (field === "id" && !val.includes("\0")) this._lastEventId = val;
          }
        }
        if (!this._closed) this._scheduleReconnect(parsed);
      } catch {
        if (!this._closed) this._scheduleReconnect(parsed);
      }
    }

    _scheduleReconnect(parsed) {
      if (this._closed) return;
      this.readyState = 0;
      this._emit("error", new Event("error"));
      if (this._reconnectTimer !== null) clearTimeout(this._reconnectTimer);
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        void this._start(parsed);
      }, 2000);
    }

    close() {
      this._closed = true;
      this.readyState = 2;
      if (this._reconnectTimer !== null) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      if (this._abort) {
        try {
          this._abort.abort();
        } catch {
          // ignore
        }
        this._abort = null;
      }
    }
  }

  globalThis.EventSource = function ProxiedEventSource(url, init) {
    const { origin, baseHref } = getPageOriginAndBase();
    const parsed = new URL(String(url), baseHref);
    if (parsed.origin === origin) {
      return new TunnelEventSource(url, init);
    }
    if (NativeEventSource) {
      return new NativeEventSource(url, init);
    }
    return new TunnelEventSource(url, init);
  };
  globalThis.EventSource.CONNECTING = 0;
  globalThis.EventSource.OPEN = 1;
  globalThis.EventSource.CLOSED = 2;

  installNoSwDomProxies(getSession, noSwRuntimeConfig, globalThis);
}

/**
 * Fetch the version-matched target index.html (always via E2EE tunnel as SRI root of trust)
 * and boot it cleanly inside the current document without tearing down the live E2EE session.
 */
function rewriteAssetAttrForCdn(rawVal, assetCdnPrefix) {
  if (!assetCdnPrefix || !rawVal) return rawVal;
  if (/^(?:https?:|data:|blob:|\/\/)/i.test(rawVal)) return rawVal;
  const normalized = rawVal.replace(/^\.\//, "/");
  if (!normalized.startsWith("/")) return rawVal;
  return `${assetCdnPrefix}${normalized}`;
}

const FIXED_ORIGIN_SHELL_ASSET_PATHS = new Set([
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
  "/apple-touch-icon-180x180.png",
  "/apple-touch-icon-180x180-precomposed.png",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/favicon.svg",
  "/favicon-dark.svg",
  "/favicon.ico",
]);

const FIXED_ORIGIN_SHELL_LINK_RELS = new Set([
  "manifest",
  "apple-touch-icon",
  "apple-touch-icon-precomposed",
  "icon",
  "shortcut",
]);

export function isFixedOriginShellLink(node) {
  if (!node || String(node.nodeName || "").toUpperCase() !== "LINK") return false;
  const rel = String(node.getAttribute?.("rel") || "")
    .trim()
    .toLowerCase();
  if (!rel) return false;
  return rel.split(/\s+/).some((token) => FIXED_ORIGIN_SHELL_LINK_RELS.has(token));
}

function shouldRewriteLinkHrefForCdn(rawHref, assetCdnPrefix) {
  if (!assetCdnPrefix || !rawHref) return false;
  if (/^(?:https?:|data:|blob:|\/\/)/i.test(rawHref)) return false;
  const normalized = rawHref.replace(/^\.\//, "/");
  if (FIXED_ORIGIN_SHELL_ASSET_PATHS.has(normalized)) {
    return false;
  }
  if (normalized.startsWith("/assets/") || normalized.startsWith("/preview/")) {
    return true;
  }
  try {
    const { origin } = getPageOriginAndBase();
    const cdnOrigin = new URL(assetCdnPrefix, origin || "https://local.invalid").origin;
    return cdnOrigin === origin && normalized.startsWith("/");
  } catch {
    return false;
  }
}

function shouldRewriteScriptSrcForCdn(rawSrc, assetCdnPrefix, integrityMap = {}) {
  if (!assetCdnPrefix || !rawSrc) return false;
  if (/^(?:https?:|data:|blob:|\/\/)/i.test(rawSrc)) return false;
  const normalized = rawSrc.replace(/^\.\//, "/");
  if (normalized.startsWith("/assets/") || normalized.startsWith("/preview/")) {
    return true;
  }
  if (normalized === "/codexhost-settings.js" && Boolean(integrityMap["/codexhost-settings.js"])) {
    return true;
  }
  return false;
}

function ensureRootBaseTag() {
  if (typeof document === "undefined" || !document.head) return;
  let baseEl = document.head.querySelector("base");
  if (!baseEl) {
    baseEl = document.createElement("base");
    document.head.insertBefore(baseEl, document.head.firstChild);
  }
  baseEl.setAttribute("href", "/");
}

async function mountTargetWebApp({
  setIntegrity,
  assetCdnPrefix = "",
  tunnelOnly = false,
  getSession = null,
} = {}) {
  ensureRootBaseTag();

  const search = typeof window !== "undefined" ? window.location.search || "" : "";
  const pathname = typeof window !== "undefined" ? window.location.pathname || "/" : "/";
  const isExtensionsPage = pathname === "/extensions";

  const [res, manifestIntegrity] = isExtensionsPage
    ? [await fetch(`/extensions${search}`, { cache: "no-store" }), {}]
    : await Promise.all([
        fetch(`/__codexhost_app_index__${search}`, { cache: "no-store" }),
        fetchAssetIntegrityManifest(),
      ]);
  if (!res.ok) {
    throw new Error(`Failed to load application shell (HTTP ${res.status})`);
  }
  const source = tunnelOnly
    ? "tunnel-nosw"
    : assetCdnPrefix
      ? "cdn"
      : res.headers.get("x-codexhost-asset-source") || "tunnel";
  const html = await res.text();

  const htmlIntegrity = isExtensionsPage ? {} : extractHtmlIntegrityMap(html);
  const mergedIntegrity = mergeIntegrityMaps(htmlIntegrity, manifestIntegrity);
  if (typeof setIntegrity === "function" && Object.keys(mergedIntegrity).length > 0) {
    await setIntegrity(mergedIntegrity);
  }

  let moduleLoader = null;
  let importMapInjected = false;
  const tunnelAssetBlobCache = new Map();
  const { origin } = getPageOriginAndBase();

  const fetchTunnelAssetBlob = (urlObj) => {
    const key = `${urlObj.pathname}${urlObj.search}`;
    const existing = tunnelAssetBlobCache.get(key);
    if (existing) return existing;
    const p = (async () => {
      const session = typeof getSession === "function" ? getSession() : null;
      if (!session) return "";
      const assetRes = await fetchOverSessionNoSw(session, urlObj, { method: "GET" }, null);
      if (!assetRes.ok) return "";
      const blob = await assetRes.blob();
      return URL.createObjectURL(blob);
    })();
    tunnelAssetBlobCache.set(key, p);
    return p;
  };

  if (tunnelOnly || assetCdnPrefix) {
    const sessionGetter = typeof getSession === "function" ? getSession : () => null;
    moduleLoader = createTunnelModuleLoader({
      origin,
      getIntegrity: (p) => mergedIntegrity[p] || null,
      fetchModuleText: async (modPath) => {
        const session = sessionGetter();
        if (!session) throw new Error("Tunnel is not connected");
        const modRes = await fetchOverSessionNoSw(
          session,
          new URL(modPath, origin),
          { method: "GET" },
          null,
        );
        if (!modRes.ok) throw new Error(`Module HTTP ${modRes.status} for ${modPath}`);
        return await modRes.text();
      },
      canUseImportMap: () => tunnelOnly && !importMapInjected && typeof document !== "undefined",
      injectImportMap: (mapObj) => {
        importMapInjected = true;
        const mapScript = document.createElement("script");
        mapScript.type = "importmap";
        mapScript.textContent = JSON.stringify(mapObj);
        document.head.appendChild(mapScript);
      },
    });
    updateNoSwProxyConfig({
      assetCdnPrefix,
      assetIntegrity: mergedIntegrity,
      tunnelOnly,
      moduleLoader,
    });
  }

  const parsed = new DOMParser().parseFromString(html, "text/html");

  if (parsed.title) {
    document.title = parsed.title;
  }

  // Copy stylesheets, modulepreloads, and theme metadata from target head while preserving the
  // fixed-origin shell's PWA icons and manifest so iOS Safari and browsers always fetch them
  // directly from the relay origin rather than over blob:/CDN/tunnel URLs.
  const headNodes = parsed.head.querySelectorAll('link, style, meta[name="theme-color"]');
  for (const node of headNodes) {
    if (isFixedOriginShellLink(node)) {
      continue;
    }
    if (!isExtensionsPage && tunnelOnly && node.nodeName === "LINK") {
      const rel = (node.getAttribute("rel") || "").toLowerCase();
      const rawHref = node.getAttribute("href") || "";
      if (rel === "modulepreload") {
        continue;
      }
      if (rel === "stylesheet" && rawHref && !/^(?:https?:|data:|blob:|\/\/)/i.test(rawHref)) {
        const resolvedCss = new URL(rawHref, `${origin}/`);
        if (resolvedCss.origin === origin) {
          const session = typeof getSession === "function" ? getSession() : null;
          if (session) {
            const cssRes = await fetchOverSessionNoSw(
              session,
              resolvedCss,
              { method: "GET" },
              null,
            );
            if (!cssRes.ok) {
              throw new Error(`Failed to load stylesheet ${resolvedCss.pathname}`);
            }
            const cssText = await cssRes.text();
            const expectedSri = mergedIntegrity[resolvedCss.pathname] || null;
            if (expectedSri) {
              const verified = await verifySha256Sri(utf8Encode(cssText), expectedSri);
              if (!verified) {
                throw new Error(`SRI verification failed for ${resolvedCss.pathname}`);
              }
            }
            const rewrittenCss = await rewriteTunnelCss(
              cssText,
              resolvedCss.pathname,
              fetchTunnelAssetBlob,
              origin,
            );
            const styleEl = document.createElement("style");
            styleEl.setAttribute("data-codexhost-tunnel-href", resolvedCss.pathname);
            styleEl.textContent = rewrittenCss;
            document.head.appendChild(styleEl);
            continue;
          }
        }
      }
      if (rawHref && !/^(?:https?:|data:|blob:|\/\/)/i.test(rawHref)) {
        const clone = document.importNode(node, true);
        clone.__codexhostLinkProxied = true;
        const resolvedLink = new URL(rawHref, `${origin}/`);
        if (resolvedLink.origin === origin) {
          const blobUrl = await fetchTunnelAssetBlob(resolvedLink).catch(() => "");
          if (blobUrl) clone.setAttribute("href", blobUrl);
        }
        document.head.appendChild(clone);
        continue;
      }
    }

    const clone = document.importNode(node, true);
    if (!isExtensionsPage && assetCdnPrefix && clone.nodeName === "LINK") {
      const href = clone.getAttribute("href");
      if (href && shouldRewriteLinkHrefForCdn(href, assetCdnPrefix)) {
        clone.setAttribute("href", rewriteAssetAttrForCdn(href, assetCdnPrefix));
        if (!clone.hasAttribute("crossorigin")) clone.setAttribute("crossorigin", "anonymous");
      }
    }
    document.head.appendChild(clone);
  }

  // Mount target body containers while keeping #shell-root visible as an overlay until the
  // target SPA renders into #root, avoiding a blank white/black screen during bundle download.
  const scriptsToRun = [];
  for (const headScript of Array.from(parsed.head.querySelectorAll("script"))) {
    scriptsToRun.push(headScript);
  }
  for (const child of Array.from(parsed.body.childNodes)) {
    if (child.nodeName === "SCRIPT") {
      scriptsToRun.push(child);
    } else {
      document.body.appendChild(document.importNode(child, true));
    }
  }

  let dismissed = false;
  let observer = null;
  let fallbackTimer = null;
  const dismissShellOverlay = () => {
    if (dismissed) return;
    dismissed = true;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    const shellStyles = document.getElementById("shell-styles");
    if (shellStyles) {
      shellStyles.disabled = true;
      if (shellStyles.sheet) shellStyles.sheet.disabled = true;
    }
    const shellRoot = document.getElementById("shell-root");
    if (shellRoot) {
      shellRoot.hidden = true;
      shellRoot.setAttribute("aria-hidden", "true");
    }
  };

  const appRoot = document.getElementById("root");
  if (appRoot && typeof MutationObserver === "function") {
    observer = new MutationObserver(() => {
      if (appRoot.childElementCount > 0 || (appRoot.textContent || "").trim().length > 0) {
        dismissShellOverlay();
      }
    });
    observer.observe(appRoot, { childList: true, subtree: true });
  }

  const externalScripts = [];
  for (const oldScript of scriptsToRun) {
    const nextScript = document.createElement("script");
    const rawSrc = oldScript.getAttribute("src") || "";

    if (
      !isExtensionsPage &&
      tunnelOnly &&
      rawSrc &&
      !/^(?:https?:|data:|blob:|\/\/)/i.test(rawSrc)
    ) {
      const resolvedScript = new URL(rawSrc, `${origin}/`);
      const isModule = (oldScript.getAttribute("type") || "").trim().toLowerCase() === "module";
      for (const attr of Array.from(oldScript.attributes)) {
        if (attr.name === "src" || attr.name === "integrity") continue;
        nextScript.setAttribute(attr.name, attr.value);
      }
      nextScript.setAttribute("data-codexhost-boot-script", "1");
      nextScript.__codexhostScriptProxied = true;

      let scriptBlobUrl = "";
      let revokeAfterLoad = false;
      if (isModule && moduleLoader) {
        scriptBlobUrl = await moduleLoader.loadModule(
          `${resolvedScript.pathname}${resolvedScript.search}`,
          { allowImportMap: true },
        );
      } else {
        const session = typeof getSession === "function" ? getSession() : null;
        if (!session) throw new Error("Tunnel is not connected");
        const sRes = await fetchOverSessionNoSw(session, resolvedScript, { method: "GET" }, null);
        if (!sRes.ok) throw new Error(`Script HTTP ${sRes.status}`);
        const sText = await sRes.text();
        const expectedSri = mergedIntegrity[resolvedScript.pathname] || null;
        if (expectedSri) {
          const ok = await verifySha256Sri(utf8Encode(sText), expectedSri);
          if (!ok) throw new Error(`SRI verification failed for ${resolvedScript.pathname}`);
        }
        scriptBlobUrl = URL.createObjectURL(new Blob([sText], { type: "text/javascript" }));
        revokeAfterLoad = true;
      }
      nextScript.setAttribute("src", scriptBlobUrl);
      externalScripts.push(
        new Promise((resolve) => {
          const finish = (ok) => {
            if (revokeAfterLoad) {
              try {
                URL.revokeObjectURL(scriptBlobUrl);
              } catch {
                // ignore
              }
            }
            resolve(ok);
          };
          nextScript.addEventListener("load", () => finish(true), { once: true });
          nextScript.addEventListener("error", () => finish(false), { once: true });
        }),
      );
      document.body.appendChild(nextScript);
      continue;
    }

    let rewrittenForCdn = false;
    for (const attr of Array.from(oldScript.attributes)) {
      let val = attr.value;
      if (
        !isExtensionsPage &&
        assetCdnPrefix &&
        attr.name === "src" &&
        shouldRewriteScriptSrcForCdn(attr.value, assetCdnPrefix, mergedIntegrity)
      ) {
        val = rewriteAssetAttrForCdn(attr.value, assetCdnPrefix);
        rewrittenForCdn = true;
      }
      nextScript.setAttribute(attr.name, val);
    }
    if (rewrittenForCdn) {
      if (!nextScript.hasAttribute("crossorigin")) {
        nextScript.setAttribute("crossorigin", "anonymous");
      }
      nextScript.setAttribute("data-codexhost-boot-script", "1");
    }
    if (!rawSrc) {
      nextScript.textContent = oldScript.textContent;
    } else {
      externalScripts.push(
        new Promise((resolve) => {
          nextScript.addEventListener("load", () => resolve(true), { once: true });
          nextScript.addEventListener("error", () => resolve(false), { once: true });
        }),
      );
    }
    document.body.appendChild(nextScript);
  }

  if (externalScripts.length > 0) {
    void Promise.all(externalScripts).then(() => {
      if (!dismissed) {
        fallbackTimer = setTimeout(dismissShellOverlay, 300);
      }
    });
  } else {
    dismissShellOverlay();
  }

  return { source };
}

/* =========================== Shell UI Controller =========================== */

export class ShellApp {
  constructor(options = {}) {
    this.session = null;
    this.swBridge = null;
    this.activeProfile = null;
    this.appMounted = false;
    this.noSw = false;
    this.cdnBaseUrl = "";
    this.assetSource = "";
    this.assetIntegrity = {};
    this._wsImpl = options.WebSocketImpl || NativeWebSocket;
    this._hasCustomWsImpl = Boolean(options.WebSocketImpl);
    this._connectSeq = 0;
    this._infoFallbackStarted = false;
    this.retryCountdownTimer = null;
    this.retryRemainingSec = 0;
    this.showManualForm = false;
    this.manualExpanded = false;
    this.qrScannerOpen = false;
    this.qrStatus = "idle"; // idle | starting | scanning | error
    this.qrError = "";
    this._qrStream = null;
    this._qrTimer = null;
    this._qrCanvas = null;
    this._qrScanBusy = false;
    this._qrScanToken = 0;
    this.relayMode = "official"; // "official" | "self-hosted"
    this.showKey = false;
    this.formError = "";
    this.parsedFromLink = false;
    this.editingParsed = false;
    this.editingHostKey = null;
    this.editingDraft = "";
    this.confirmDeleteKey = null;
    this.confirmClearAll = false;
    this.formState = {
      paste: "",
      relayUrl: "",
      hostId: "",
      key: "",
      pin: "",
      label: "",
      ephemeral: false,
    };
    this.view = { kind: "hosts" }; // hosts | connecting | offline | auth-error | error
    this.bannerHost = null;
    this._bannerTimer = null;
    this._pendingBannerMode = null;
    this._beamRaf = null;
    this._beamHovered = -1;
    this._beamCardNodes = [];
    this._beamLens = [80, 54, 80];
    this._beamWave = {
      active: false,
      mode: "broadcast",
      src: 0,
      start: 0,
      dur: 1500,
      pulsed: false,
      hit: [false, false, false],
    };
    this._beamNextAuto = 0;
    this._beamCycle = 0;
    this._onResizeBound = () => this._layoutBeams();

    this.accountClient = new AccountPairClient({
      baseUrl: options.accountBaseUrl,
      fetchImpl: options.accountFetchImpl,
      storage: options.accountStorage,
    });
    this.accountLoginPending = null;
    this.accountLoginStarting = false;
    this.accountCodeCopied = false;
    this._accountCodeCopyTimer = null;
    this._accountPollTimer = null;
    this._accountLoginSeq = 0;
    this.accountDevices = [];
    this.accountDevicesLoading = false;
    this.accountDevicesLoadedOnce = false;
    this.accountDevicesError = "";
    this.accountLastFetchedAt = 0;
    this.accountNotice = null;
    this.pushNotice = null;
    this.pairingDeviceId = "";
    this._pairingAbort = null;
    this._pushUnsubscribe = options.unsubscribeHostWebPush || unsubscribeHostWebPush;
    this._getPushEndpoint = options.getCurrentBrowserPushEndpoint || null;
    this._getPushSubscription =
      options.getCurrentBrowserPushSubscription || getCurrentBrowserPushSubscription;
    this._getPushRegistration = options.getPushRegistration || null;
    this._getNotificationPermission =
      options.getNotificationPermission ||
      (() => (typeof Notification !== "undefined" ? Notification.permission : "default"));
    this._rebindHostWebPush = options.rebindHostWebPushIfPending || rebindHostWebPushIfPending;
    this._pushRebindInFlight = null;

    this.root =
      options.root !== undefined
        ? options.root
        : typeof document !== "undefined"
          ? document.getElementById("shell-root")
          : null;
    this._bindGlobalHandle();
    installWebSocketProxy(() => this.session);
    installFileUploadHook(() => this.session);
  }

  _bindGlobalHandle() {
    const app = this;
    globalThis.__CODEXHOST_RELAY_V2__ = {
      get hostId() {
        return app.activeProfile?.hostId || "";
      },
      get noSw() {
        return Boolean(app.noSw);
      },
      disconnect: () => app.switchHost(),
      switchHost: () => app.switchHost(),
      listSavedHosts: () => app.listSavedHostsForBridge(),
      connectSavedHost: (hostId, relayUrl, profileMeta) =>
        app.connectSavedHost(hostId, relayUrl, profileMeta),
      signOut: () => app.signOut(),
      updateCurrentHostKey: (nextSecret) => app.updateCurrentHostKey(nextSecret),
      getCurrentHostName: () =>
        app.activeProfile?.label?.trim() || shortHostLabel(app.activeProfile?.hostId || ""),
      getState: () => ({
        mounted: app.appMounted,
        sessionState: app.session?.state || "idle",
        appVersion: app.session?.meta?.appVersion || "",
        assetSource: app.assetSource,
        hostId: app.activeProfile?.hostId || "",
        noSw: Boolean(app.noSw),
        ephemeral: Boolean(app.activeProfile?.ephemeral),
      }),
    };
  }

  init() {
    window.addEventListener("hashchange", () => {
      this._consumeLocationHash();
    });
    window.addEventListener("resize", this._onResizeBound);
    const probeForeground = () => {
      void this.session?.probeLiveness();
      void this.swBridge?.verifyOrRebind();
      if (this.session?.state === "ready" && hasPendingPushRebind(this.activeProfile?.hostId)) {
        void this._maybeRebindPendingWebPush();
      }
      if (!this.appMounted && this.view.kind === "hosts") {
        if (this.accountLoginPending) {
          this._scheduleAccountPoll(200);
        } else if (
          this.accountClient.isSignedIn() &&
          !this.accountDevicesLoading &&
          Date.now() - this.accountLastFetchedAt > 15_000
        ) {
          void this._refreshAccountDevices({ silent: true });
        }
      }
    };
    const suspendBridge = () => {
      this._stopQrScanner();
      this._stopBeams();
      this._clearRuntimeBannerTimer();
      this._cancelAccountPairing();
      this._stopAccountPoll();
      this.swBridge?.suspend();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (
          this._pendingBannerMode === "reconnecting" &&
          this._bannerTimer === null &&
          !this.bannerHost
        ) {
          this._scheduleReconnectBanner();
        }
        probeForeground();
      } else if (this._bannerTimer !== null) {
        clearTimeout(this._bannerTimer);
        this._bannerTimer = null;
      }
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted || document.visibilityState === "visible") {
        probeForeground();
      }
    });
    window.addEventListener("pagehide", suspendBridge);
    window.addEventListener("beforeunload", suspendBridge);
    window.addEventListener("online", probeForeground);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", (event) => {
        if (event.data?.type === "SW_NEED_BIND" && !this.swBridge && !this.session) {
          try {
            (event.source || navigator.serviceWorker.controller)?.postMessage({
              type: "SW_NO_TUNNEL",
            });
          } catch {
            // ignore
          }
          return;
        }
        if (event.data?.type === "codexhost/open-session") {
          this._handleServiceWorkerOpenSession(event.data);
        }
      });
    }
    const flashPushNotice = consumeFlashPushNotice();
    if (flashPushNotice) {
      this._setPushNotice(flashPushNotice);
    }
    if (this._consumeLocationHash()) {
      return;
    }

    const stagedProfile = consumeStagedSessionProfile();
    if (stagedProfile) {
      this.connect(stagedProfile);
      return;
    }

    const pushTarget = parsePushNavigationSearch(window.location?.search || "");
    if (pushTarget) {
      const resolved = resolveSavedHostByPushTarget(loadSavedHosts(), pushTarget);
      if (resolved.status === "matched" && resolved.host) {
        const nextSearch = buildCleanSearchAfterPush(window.location?.search || "", {
          keepTarget: true,
        });
        try {
          history.replaceState(null, "", (window.location?.pathname || "/") + nextSearch);
        } catch {
          // ignore
        }
        this.pushNotice = null;
        saveActiveHostRef(resolved.host);
        this.connect(resolved.host);
        return;
      }
      const cleanSearch = buildCleanSearchAfterPush(window.location?.search || "", {
        keepTarget: false,
      });
      try {
        history.replaceState(null, "", (window.location?.pathname || "/") + cleanSearch);
      } catch {
        // ignore
      }
      this._setPushNotice({
        kind: resolved.status === "missing-host-binding" ? "missing-host-binding" : "unmatched",
        hostId: pushTarget.hostId,
        hostName: pushTarget.hostName,
      });
      this.view = { kind: "hosts" };
      this.render();
      if (this.accountClient.isSignedIn()) {
        void this._refreshAccountDevices({ silent: false });
      }
      return;
    }

    const activeRef = loadActiveHostRef();
    if (activeRef && !this.pushNotice) {
      const saved = loadSavedHosts().find((h) => matchesHostIdentity(h, activeRef));
      if (saved) {
        this.connect(saved);
        return;
      }
      saveActiveHostRef(null);
    }

    this.view = { kind: "hosts" };
    this.render();
    if (this.accountClient.isSignedIn()) {
      void this._refreshAccountDevices({ silent: false });
    }
  }

  _setPushNotice(payload) {
    if (!payload) {
      this.pushNotice = null;
      return;
    }
    this.pushNotice = {
      kind: payload.kind === "missing-host-binding" ? "missing-host-binding" : "unmatched",
      hostId: typeof payload.hostId === "string" ? payload.hostId.trim() : "",
      hostName: typeof payload.hostName === "string" ? payload.hostName.trim() : "",
    };
  }

  _formatPushNoticeText() {
    if (!this.pushNotice) return "";
    if (this.pushNotice.kind === "missing-host-binding") {
      return t("pushMissingHost");
    }
    const cleanName = sanitizeRemoteHostName(this.pushNotice.hostName);
    if (cleanName) {
      return t("pushUnmatchedNamed", { name: cleanName });
    }
    return t("pushUnmatchedId", {
      id: formatShortPushHostId(this.pushNotice.hostId) || "—",
    });
  }

  _handleServiceWorkerOpenSession(data) {
    if (!data || data.type !== "codexhost/open-session") return;
    const hostId = typeof data.hostId === "string" ? data.hostId.trim() : "";
    const hostName = typeof data.hostName === "string" ? data.hostName.trim() : "";
    const sessionId = typeof data.sessionId === "string" ? data.sessionId.trim() : "";
    const roomId = typeof data.roomId === "string" ? data.roomId.trim() : "";
    const resolved = resolveSavedHostByPushTarget(loadSavedHosts(), {
      hostId,
      hostBindingMissing: data.hostBindingMissing === true,
    });

    if (resolved.status === "matched" && resolved.host) {
      const sameHostActive =
        Boolean(this.activeProfile) &&
        !this.activeProfile._stagedCredential &&
        this.activeProfile.hostId === resolved.host.hostId;
      if (sameHostActive && (this.appMounted || this.session)) {
        // Active tab already belongs to this computer; mounted Web UI handles opening the session.
        return;
      }
      this._connectSeq += 1;
      this._cancelActiveNativeStagedAttempt();
      this._stopQrScanner();
      this._stopCountdown();
      this._stopBeams();
      this._clearRuntimeBannerTimer();
      this.pushNotice = null;
      saveActiveHostRef(resolved.host);
      if (this.session) {
        this.session.close();
        this.session = null;
      }
      if (this.swBridge) {
        this.swBridge.unbind();
        this.swBridge = null;
      }
      this.noSw = false;
      if (this.appMounted) {
        const targetPath = buildNotificationTargetPath({
          hostId: resolved.host.hostId,
          hostName,
          sessionId,
          roomId,
        });
        window.location?.replace?.(targetPath);
        return;
      }
      const targetQuery = buildCleanSearchAfterPush(
        buildNotificationTargetPath({ sessionId, roomId }).replace(/^\/+/, ""),
        { keepTarget: true },
      );
      try {
        history.replaceState(null, "", (window.location?.pathname || "/") + targetQuery);
      } catch {
        // ignore
      }
      this.connect(resolved.host);
      return;
    }

    const noticePayload = {
      kind: resolved.status === "missing-host-binding" ? "missing-host-binding" : "unmatched",
      hostId,
      hostName,
    };
    this._connectSeq += 1;
    this._cancelActiveNativeStagedAttempt();
    this._cancelAccountPairing();
    this._stopQrScanner();
    this._stopCountdown();
    this._stopBeams();
    this._clearRuntimeBannerTimer();
    saveActiveHostRef(null);
    if (this.session) {
      this.session.close();
      this.session = null;
    }
    if (this.swBridge) {
      this.swBridge.unbind();
      this.swBridge = null;
    }
    this.noSw = false;
    if (this.appMounted) {
      saveFlashPushNotice(noticePayload);
      window.location?.replace?.("/");
      return;
    }
    this.activeProfile = null;
    this._setPushNotice(noticePayload);
    this.view = { kind: "hosts" };
    this.render();
    if (this.accountClient.isSignedIn()) {
      void this._refreshAccountDevices({ silent: false });
    }
  }

  _createUnsubscribeSession(profile) {
    const bridge = getNativeRelayTransport();
    const wsImpl =
      bridge && profile?.pin
        ? createNativeRelayWebSocketClass(bridge, { pin: profile.pin })
        : this._resolvePublicWebSocketImpl(bridge);
    return new RelayV2MuxSession({
      relayUrl: profile.relayUrl,
      hostId: profile.hostId,
      key: profile.key,
      pin: profile.pin || "",
      WebSocketImpl: wsImpl,
    });
  }

  async _unsubscribeHostsWebPush(
    profiles,
    { activeSession = null, timeoutMs = 2500, remainingHosts = null } = {},
  ) {
    const list = (Array.isArray(profiles) ? profiles : []).filter(
      (profile) => profile && typeof profile.hostId === "string" && profile.hostId.trim(),
    );
    if (list.length === 0) return;

    const subscription = await this._getPushSubscription();
    const endpoint =
      (subscription && typeof subscription.endpoint === "string"
        ? subscription.endpoint.trim()
        : "") || (this._getPushEndpoint ? await this._getPushEndpoint() : "");

    const unsubscribeResults = endpoint
      ? await Promise.all(
          list.map((profile) =>
            this._pushUnsubscribe(profile, {
              endpoint,
              activeSession:
                activeSession && (!activeSession.hostId || activeSession.hostId === profile.hostId)
                  ? activeSession
                  : null,
              createSession: (target) => this._createUnsubscribeSession(target),
              timeoutMs,
            }).catch(() => false),
          ),
        )
      : [];

    const remaining = Array.isArray(remainingHosts) ? remainingHosts : loadSavedHosts();
    await rotatePushSubscriptionIfNeeded({
      removedProfiles: list,
      remainingProfiles: remaining,
      unsubscribeResults,
      subscription,
      permission: this._getNotificationPermission(),
    });
  }

  _maybeRebindPendingWebPush() {
    const profile = this.activeProfile;
    const session = this.session;
    if (!profile?.hostId || !session || session.state !== "ready") return Promise.resolve();
    if (!hasPendingPushRebind(profile.hostId)) return Promise.resolve();
    if (this._pushRebindInFlight) return this._pushRebindInFlight;
    const otherHostIds = loadSavedHosts()
      .map((host) => (typeof host?.hostId === "string" ? host.hostId.trim() : ""))
      .filter((id) => id && id !== profile.hostId);
    const task = Promise.resolve(
      this._rebindHostWebPush(profile, session, {
        getRegistration: this._getPushRegistration,
        permission: this._getNotificationPermission(),
        otherHostIds,
      }),
    )
      .catch(() => ({ attempted: true, rebound: false }))
      .finally(() => {
        if (this._pushRebindInFlight === task) {
          this._pushRebindInFlight = null;
        }
      });
    this._pushRebindInFlight = task;
    return task;
  }

  _cancelActiveNativeStagedAttempt() {
    const attemptId =
      typeof this.activeProfile?._nativeStagedAttemptId === "string"
        ? this.activeProfile._nativeStagedAttemptId.trim()
        : "";
    if (!attemptId) return;
    delete this.activeProfile._nativeStagedAttemptId;
    notifyNativeStagedAttemptCancelled(attemptId);
  }

  _consumeLocationHash() {
    // Read `#2.<64c>` or `#v=2&...` fragment and scrub it immediately so secret never lingers in URL/history.
    const rawHash = window.location.hash;
    if (!rawHash) return false;
    const entryUrl =
      window.location.origin && window.location.origin !== "null"
        ? window.location.origin + (window.location.pathname || "")
        : "";
    const hashProfile = parseFragmentProfile(rawHash, { entryUrl });
    try {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {
      // ignore
    }
    if (!hashProfile) return false;
    this._cancelActiveNativeStagedAttempt();
    const nativeStagedAttemptId = !this._nativeStagedAttemptConsumed
      ? readNativeStagedAttemptId()
      : "";
    if (nativeStagedAttemptId) {
      this._nativeStagedAttemptConsumed = true;
    }
    const prepared = prepareIncomingLinkProfile(hashProfile, {
      explicitUserLabel: false,
      nativeStagedAttemptId,
    });
    if (this.appMounted) {
      this._stopQrScanner();
      this._stopCountdown();
      this._stopBeams();
      this._clearRuntimeBannerTimer();
      if (prepared._stagedCredential) {
        saveStagedSessionProfile(prepared);
      } else {
        saveActiveHostRef(prepared);
      }
      if (this.session) {
        this.session.close();
        this.session = null;
      }
      if (this.swBridge) {
        this.swBridge.unbind();
        this.swBridge = null;
      }
      this.noSw = false;
      window.location.replace("/");
      return true;
    }
    this.connect(prepared);
    return true;
  }

  listSavedHostsForBridge() {
    const active = this.activeProfile;
    const rawSaved = loadSavedHosts();
    const saved = rawSaved.map((host) => ({
      hostId: host.hostId,
      relayUrl: host.relayUrl,
      ...(normalizePin(host.pin) ? { pin: normalizePin(host.pin) } : {}),
      name: host.label?.trim() || shortHostLabel(host.hostId),
      ...(host.platform ? { platform: host.platform } : {}),
      active: Boolean(active && matchesHostIdentity(active, host)),
    }));
    if (active && !saved.some((item) => item.active)) {
      saved.unshift({
        hostId: active.hostId,
        relayUrl: active.relayUrl,
        ...(normalizePin(active.pin) ? { pin: normalizePin(active.pin) } : {}),
        name: active.label?.trim() || shortHostLabel(active.hostId),
        ...(active.platform ? { platform: active.platform } : {}),
        active: true,
      });
    }
    return saved;
  }

  connectSavedHost(hostId, relayUrl, profileMeta = null) {
    const targetHostId = typeof hostId === "string" ? hostId.trim() : "";
    const targetRelayUrl = typeof relayUrl === "string" ? relayUrl.trim() : "";
    if (!targetHostId) return false;
    const savedHosts = loadSavedHosts();
    const saved = targetRelayUrl
      ? (() => {
          const idx = findMatchingHostIndex(savedHosts, targetHostId, targetRelayUrl, profileMeta);
          return idx >= 0 ? savedHosts[idx] : undefined;
        })()
      : savedHosts.find((host) => host.hostId === targetHostId);
    if (!saved) return false;
    if (
      this.activeProfile &&
      !this.activeProfile._stagedCredential &&
      matchesHostIdentity(this.activeProfile, saved)
    ) {
      return true;
    }
    this._cancelActiveNativeStagedAttempt();
    this._stopQrScanner();
    this._stopCountdown();
    this._stopBeams();
    saveActiveHostRef(saved);
    if (this.session) {
      this.session.close();
      this.session = null;
    }
    if (this.swBridge) {
      this.swBridge.unbind();
      this.swBridge = null;
    }
    this.noSw = false;
    if (this.appMounted) {
      window.location.replace("/");
      return true;
    }
    this.connect(saved);
    return true;
  }

  updateCurrentHostKey(nextSecret) {
    if (typeof nextSecret !== "string") return false;
    const trimmed = nextSecret.trim();
    if (!trimmed || !this.activeProfile) return false;
    this.activeProfile = { ...this.activeProfile, key: trimmed };
    if (!this.activeProfile.ephemeral && !this.activeProfile._stagedCredential) {
      upsertHost({ ...this.activeProfile, clearFallbackKeys: true });
    }
    if (this.session && this.session.key !== trimmed) {
      this._nodeDiscovery?.abort();
      this.session.key = trimmed;
    }
    return true;
  }

  renameSavedHost(hostId, relayUrl, nextLabel, profileMeta = null) {
    const updated = renameHost(hostId, relayUrl, nextLabel, profileMeta);
    if (!updated) return null;
    if (this.activeProfile && matchesHostIdentity(this.activeProfile, updated)) {
      this.activeProfile = {
        ...this.activeProfile,
        label: updated.label,
        customLabel: true,
      };
    }
    return updated;
  }

  clearAllSavedHosts() {
    const existing = loadSavedHosts();
    clearAllHosts();
    void this._unsubscribeHostsWebPush(existing);
    this.editingHostKey = null;
    this.confirmDeleteKey = null;
    this.confirmClearAll = false;
    this.showManualForm = false;
    this._resetForm();
  }

  signOut() {
    this._connectSeq += 1;
    this._cancelActiveNativeStagedAttempt();
    this._stopQrScanner();
    this._stopCountdown();
    this._stopBeams();
    const profile = this.activeProfile;
    const prevSession = this.session;
    const prevSwBridge = this.swBridge;
    const wasMounted = this.appMounted;
    saveActiveHostRef(null);
    if (profile && !profile.ephemeral && !profile._stagedCredential) {
      removeHost(profile.hostId, profile.relayUrl, profile);
    }
    this.session = null;
    this.swBridge = null;
    this.activeProfile = null;
    this.noSw = false;
    this.assetSource = "";
    const finishTeardown = () => {
      if (prevSession) {
        prevSession.close();
      }
      if (prevSwBridge) {
        prevSwBridge.unbind();
      }
      if (wasMounted && typeof window !== "undefined" && window.location?.replace) {
        window.location.replace("/");
      }
    };
    if (wasMounted) {
      if (profile) {
        return this._unsubscribeHostsWebPush([profile], {
          activeSession: prevSession,
          timeoutMs: 1500,
        }).finally(finishTeardown);
      }
      finishTeardown();
      return Promise.resolve();
    }
    const cleanup = profile
      ? this._unsubscribeHostsWebPush([profile], {
          activeSession: prevSession,
          timeoutMs: 1500,
        }).finally(() => {
          prevSession?.close();
        })
      : (prevSession?.close(), Promise.resolve());
    if (prevSwBridge) {
      prevSwBridge.unbind();
    }
    this.editingHostKey = null;
    this.confirmDeleteKey = null;
    this.confirmClearAll = false;
    this.view = { kind: "hosts" };
    this.render();
    if (this.accountClient.isSignedIn()) {
      void this._refreshAccountDevices({ silent: false });
    }
    return cleanup;
  }

  switchHost() {
    this._connectSeq += 1;
    this._cancelActiveNativeStagedAttempt();
    this._stopQrScanner();
    this._stopCountdown();
    this._stopBeams();
    this._clearRuntimeBannerTimer();
    saveActiveHostRef(null);
    if (this.session) {
      this.session.close();
      this.session = null;
    }
    if (this.swBridge) {
      this.swBridge.unbind();
      this.swBridge = null;
    }
    this.noSw = false;
    if (this.appMounted) {
      // Cleanest reset once a target SPA has already executed its module graph.
      window.location.replace("/");
      return;
    }
    this.activeProfile = null;
    this.editingHostKey = null;
    this.confirmDeleteKey = null;
    this.confirmClearAll = false;
    this.view = { kind: "hosts" };
    this.render();
    if (this.accountClient.isSignedIn()) {
      void this._refreshAccountDevices({ silent: false });
    }
  }

  _resolvePublicWebSocketImpl(bridge) {
    if (bridge && !this._hasCustomWsImpl) {
      return createNativeRelayWebSocketClass(bridge, { pin: "" });
    }
    return this._wsImpl;
  }

  connect(profile, { preserveFallbackQueue = false } = {}) {
    const connectSeq = ++this._connectSeq;
    const prevAttemptId =
      typeof this.activeProfile?._nativeStagedAttemptId === "string"
        ? this.activeProfile._nativeStagedAttemptId.trim()
        : "";
    const nextAttemptId =
      typeof profile?._nativeStagedAttemptId === "string"
        ? profile._nativeStagedAttemptId.trim()
        : "";
    if (prevAttemptId && prevAttemptId !== nextAttemptId) {
      this._cancelActiveNativeStagedAttempt();
    }
    this._stopQrScanner();
    this._stopCountdown();
    this._stopBeams();
    this._clearRuntimeBannerTimer();
    this._cancelAccountPairing();
    this._stopAccountPoll();
    this.accountLoginPending = null;
    this.accountLoginStarting = false;
    if (this.session) {
      this.session.close();
      this.session = null;
    }
    this.activeProfile = profile;
    if (!preserveFallbackQueue) {
      this._remainingFallbackKeys =
        profile?._stagedCredential || profile?._nativeStagedAttemptId
          ? []
          : normalizeFallbackKeys(profile?.fallbackKeys, profile?.key);
    }
    if (!profile.ephemeral && !profile._stagedCredential) {
      saveActiveHostRef(profile);
    }
    this.noSw = false;
    this.cdnBaseUrl = "";
    this.assetSource = "";
    this.assetIntegrity = {};
    this._infoFallbackStarted = false;
    this._nodeDiscovery = null;
    this._lastNodeDiscoveryAt = 0;
    this._pendingRelayMigration = null;
    this.editingHostKey = null;
    this.confirmDeleteKey = null;
    this.confirmClearAll = false;
    this.view = { kind: "connecting", step: "relay", version: profile.lastAppVersion || "" };
    this.render();

    const isOfficialProfile = isOfficialTrustProfile(profile);
    const bridge = getNativeRelayTransport();
    if (bridge) {
      if (profile.pin) {
        const wsImpl = createNativeRelayWebSocketClass(bridge, { pin: profile.pin });
        const session = new RelayV2MuxSession({
          relayUrl: profile.relayUrl,
          hostId: profile.hostId,
          key: profile.key,
          pin: profile.pin,
          WebSocketImpl: wsImpl,
          onStateChange: (ev) => this._onSessionState(session, ev),
        });
        this.session = session;
        session.start();
        return;
      }
      if (isOfficialProfile) {
        void this._connectOfficialWithNativeBridge(profile, bridge, connectSeq);
        return;
      }
    }

    if (isOfficialProfile) {
      const knownCatalog = getKnownOfficialNodesCatalog();
      const healthyFallbacks = getHealthyOfficialFallbackCandidates(profile, knownCatalog);
      if (healthyFallbacks && healthyFallbacks.length > 0) {
        void this._connectOfficialSkippingUnhealthy(profile, healthyFallbacks, connectSeq);
        return;
      }
    }

    const session = new RelayV2MuxSession({
      relayUrl: profile.relayUrl,
      hostId: profile.hostId,
      key: profile.key,
      pin: profile.pin || "",
      WebSocketImpl: this._wsImpl,
      onStateChange: (ev) => this._onSessionState(session, ev),
    });
    this.session = session;
    session.start();

    if (
      isOfficialProfile &&
      (!cachedNodesCatalog.hasSuccess ||
        Date.now() - cachedNodesCatalog.fetchedAt >= NODE_CATALOG_TTL_MS)
    ) {
      const staleCheckTimer = setTimeout(() => {
        if (connectSeq !== this._connectSeq || this.session !== session) return;
        if (session.state === "ready" || session._closedByUser) return;
        void fetchNodesCatalog().then((catalog) => {
          if (connectSeq !== this._connectSeq || this.session !== session) return;
          if (session.state === "ready" || session._closedByUser) return;
          if (getHealthyOfficialFallbackCandidates(profile, catalog)) {
            void this._maybeDiscoverHostNode(session);
          }
        });
      }, 1_200);
      if (typeof staleCheckTimer.unref === "function") staleCheckTimer.unref();
    }
  }

  async _connectOfficialSkippingUnhealthy(profile, candidateUrls, connectSeq) {
    const winner = await probeHostOnCandidateNodes({
      candidateUrls,
      hostId: profile.hostId,
      WebSocketImpl: this._wsImpl,
      keepWinnerSocket: true,
    });
    if (connectSeq !== this._connectSeq) {
      if (winner?.ws) {
        try {
          winner.ws.close(1000, "cancelled");
        } catch {
          // ignore
        }
      }
      return;
    }
    if (winner) {
      const session = new RelayV2MuxSession({
        relayUrl: winner.url,
        hostId: profile.hostId,
        key: this.activeProfile.key,
        pin: "",
        WebSocketImpl: this._wsImpl,
        onStateChange: (ev) => this._onSessionState(session, ev),
      });
      this._pendingRelayMigration = {
        session,
        fromRelayUrl: profile.relayUrl,
        fromPin: "",
        fromWebSocketImpl: this._wsImpl,
        toRelayUrl: winner.url,
        toPin: "",
        isPinned: false,
      };
      this.session = session;
      session.start({
        prePairedWs: winner.ws,
        pairedCdnBaseUrl: winner.pairedCdnBaseUrl,
      });
      return;
    }

    // All healthy candidates did not answer; fall back to the saved relayUrl.
    const session = new RelayV2MuxSession({
      relayUrl: profile.relayUrl,
      hostId: profile.hostId,
      key: this.activeProfile.key,
      pin: "",
      WebSocketImpl: this._wsImpl,
      onStateChange: (ev) => this._onSessionState(session, ev),
    });
    this.session = session;
    session.start();
  }

  async _connectOfficialWithNativeBridge(profile, bridge, connectSeq) {
    const catalogResult = await fetchNodesCatalog({
      force: !cachedNodesCatalog.fetchedViaBridge,
      includePinned: true,
    });
    if (connectSeq !== this._connectSeq) return;

    const orderedPinned = orderPinnedCandidatesForHost(catalogResult.pinnedNodes, profile.hostId);
    if (orderedPinned.length > 0) {
      const winner = await probeHostOnCandidateNodes({
        candidates: orderedPinned,
        hostId: profile.hostId,
        createWebSocketImpl: (cand) => createNativeRelayWebSocketClass(bridge, { pin: cand.pin }),
        timeoutMs: PINNED_CONNECT_TIMEOUT_MS,
        totalBudgetMs: PINNED_TOTAL_BUDGET_MS,
        keepWinnerSocket: true,
      });
      if (connectSeq !== this._connectSeq) {
        if (winner?.ws) {
          try {
            winner.ws.close(1000, "cancelled");
          } catch {
            // ignore
          }
        }
        return;
      }
      if (winner) {
        saveLastPinnedNode(profile.hostId, { url: winner.url, pin: winner.pin });
        const pinnedWsImpl = createNativeRelayWebSocketClass(bridge, { pin: winner.pin });
        const session = new RelayV2MuxSession({
          relayUrl: winner.url,
          hostId: profile.hostId,
          key: this.activeProfile.key,
          pin: winner.pin,
          WebSocketImpl: pinnedWsImpl,
          onStateChange: (ev) => this._onSessionState(session, ev),
        });
        this.session = session;
        session.start({
          prePairedWs: winner.ws,
          pairedCdnBaseUrl: winner.pairedCdnBaseUrl,
        });
        return;
      }
    }

    if (connectSeq !== this._connectSeq) return;
    const publicWsImpl = this._resolvePublicWebSocketImpl(bridge);
    const healthyFallbacks = getHealthyOfficialFallbackCandidates(profile, catalogResult.nodes);
    if (healthyFallbacks && healthyFallbacks.length > 0) {
      const winner = await probeHostOnCandidateNodes({
        candidateUrls: healthyFallbacks,
        hostId: profile.hostId,
        WebSocketImpl: publicWsImpl,
        keepWinnerSocket: true,
      });
      if (connectSeq !== this._connectSeq) {
        if (winner?.ws) {
          try {
            winner.ws.close(1000, "cancelled");
          } catch {
            // ignore
          }
        }
        return;
      }
      if (winner) {
        const session = new RelayV2MuxSession({
          relayUrl: winner.url,
          hostId: profile.hostId,
          key: this.activeProfile.key,
          pin: "",
          WebSocketImpl: publicWsImpl,
          onStateChange: (ev) => this._onSessionState(session, ev),
        });
        this._pendingRelayMigration = {
          session,
          fromRelayUrl: profile.relayUrl,
          fromPin: "",
          fromWebSocketImpl: publicWsImpl,
          toRelayUrl: winner.url,
          toPin: "",
          isPinned: false,
        };
        this.session = session;
        session.start({
          prePairedWs: winner.ws,
          pairedCdnBaseUrl: winner.pairedCdnBaseUrl,
        });
        return;
      }
    }

    if (connectSeq !== this._connectSeq) return;
    // Fallback seamlessly to public official `nodes[]` domain relay when pinned nodes are empty,
    // unreachable, or host is an older desktop without dual-attachment.
    const session = new RelayV2MuxSession({
      relayUrl: profile.relayUrl,
      hostId: profile.hostId,
      key: this.activeProfile.key,
      pin: "",
      WebSocketImpl: publicWsImpl,
      onStateChange: (ev) => this._onSessionState(session, ev),
    });
    this.session = session;
    session.start();
  }

  async _onSessionState(session, ev) {
    if (this.session !== session) return;

    // The original relay keeps retrying during discovery and candidate authentication.
    if (
      ev.state === "ready" ||
      ev.state === "auth-error" ||
      ev.state === "closed" ||
      (ev.state === "error" && ev.nodeFailoverEligible !== true)
    ) {
      if (ev.state !== "closed") this._connectSeq += 1;
      this._nodeDiscovery?.abort();
      this._nodeDiscovery = null;
    }

    if (ev.state === "connecting") {
      this._stopCountdown();
      if (!this.appMounted) {
        this.view = { kind: "connecting", step: "relay", version: "" };
        this.render();
      } else {
        this._updateRuntimeBanner("reconnecting");
      }
      return;
    }

    if (ev.state === "handshaking") {
      this._stopCountdown();
      if (typeof ev.pairedCdnBaseUrl === "string" && ev.pairedCdnBaseUrl) {
        this.cdnBaseUrl = ev.pairedCdnBaseUrl;
      } else if (!this._infoFallbackStarted && (session.relayUrl || this.activeProfile?.relayUrl)) {
        // Non-blocking fallback for older relays that do not include cdnBaseUrl in `paired`.
        this._infoFallbackStarted = true;
        const infoTargetUrl = session.relayUrl || this.activeProfile.relayUrl;
        const infoPin = session.pin || "";
        void fetchRelayInfo(infoTargetUrl, { pin: infoPin }).then((info) => {
          if (
            this.session !== session ||
            session.relayUrl !== infoTargetUrl ||
            session.pin !== infoPin ||
            this.cdnBaseUrl ||
            !info.cdnBaseUrl
          )
            return;
          this.cdnBaseUrl = info.cdnBaseUrl;
          this.swBridge?.setCdnBaseUrl(info.cdnBaseUrl);
        });
      }
      if (!this.appMounted) {
        this.view = { kind: "connecting", step: "handshake", version: "" };
        this.render();
      }
      return;
    }

    if (ev.state === "ready") {
      this._stopCountdown();
      this._updateRuntimeBanner(null);
      void this._maybeRebindPendingWebPush();

      // Commit pending node migration atomically ONLY after E2EE handshake succeeds.
      if (
        this._pendingRelayMigration &&
        this._pendingRelayMigration.session === session &&
        session.relayUrl === this._pendingRelayMigration.toRelayUrl &&
        this.activeProfile
      ) {
        const { toRelayUrl, isPinned, toPin } = this._pendingRelayMigration;
        this._pendingRelayMigration = null;
        if (isPinned) {
          saveLastPinnedNode(this.activeProfile.hostId, { url: toRelayUrl, pin: toPin || "" });
        } else {
          const previousProfileRelayUrl = this.activeProfile.relayUrl;
          this.activeProfile = { ...this.activeProfile, relayUrl: toRelayUrl };
          if (!this.activeProfile.ephemeral && !this.activeProfile._stagedCredential) {
            migrateSavedHostRelayUrl(
              this.activeProfile.hostId,
              previousProfileRelayUrl,
              toRelayUrl,
              this.activeProfile,
            );
          }
        }
      } else if (this._pendingRelayMigration?.session === session) {
        this._pendingRelayMigration = null;
      }

      const appVersion = String(ev.meta?.appVersion || "dev");
      if (typeof ev.pairedCdnBaseUrl === "string" && ev.pairedCdnBaseUrl) {
        this.cdnBaseUrl = ev.pairedCdnBaseUrl;
        this.swBridge?.setCdnBaseUrl(this.cdnBaseUrl);
      }

      const remoteHostName = sanitizeRemoteHostName(ev.meta?.hostName);
      if (remoteHostName && shouldAdoptAutoHostName(this.activeProfile)) {
        this.activeProfile = {
          ...this.activeProfile,
          label: remoteHostName,
        };
      }

      const remotePlatform = normalizeRemotePlatform(ev.meta?.platform);
      if (remotePlatform && this.activeProfile) {
        this.activeProfile = {
          ...this.activeProfile,
          platform: remotePlatform,
        };
      }

      this._remainingFallbackKeys = [];
      const verifiedStagedAttemptId =
        typeof this.activeProfile?._nativeStagedAttemptId === "string"
          ? this.activeProfile._nativeStagedAttemptId.trim()
          : "";
      if (this.activeProfile?.ephemeral) {
        const cleanedEphemeral = stripTransientProfileFields(this.activeProfile);
        this.activeProfile = {
          ...cleanedEphemeral,
          lastConnectedAt: Date.now(),
          lastAppVersion: appVersion,
        };
      } else if (this.activeProfile) {
        const wasStaged = Boolean(this.activeProfile._stagedCredential);
        const preserveExistingCustomLabel = Boolean(
          this.activeProfile._stagedPreserveExistingLabel,
        );
        const committed = upsertHost({
          ...stripTransientProfileFields(this.activeProfile),
          ...(preserveExistingCustomLabel ? { preserveExistingCustomLabel: true } : {}),
          clearFallbackKeys: true,
          lastConnectedAt: Date.now(),
          lastAppVersion: appVersion,
        });
        this.activeProfile = committed;
        saveActiveHostRef(committed);
        if (
          wasStaged &&
          isOfficialTrustProfile(committed) &&
          isOfficialRelayUrl(committed.relayUrl)
        ) {
          notifyNativeOfficialRelayHint(committed.hostId, committed.relayUrl);
        }
      }

      if (this.activeProfile) {
        notifyNativeSessionReady(
          this.activeProfile.hostId,
          session.relayUrl || this.activeProfile.relayUrl,
          verifiedStagedAttemptId,
        );
      }

      // Seamless 60s E2EE session continuity: keep the mounted SPA and active streams intact,
      // while proactively verifying the SW port survived idle sleep.
      if (ev.resumed && (this.appMounted || this.swBridge)) {
        void this.swBridge?.verifyOrRebind();
        return;
      }

      if (!this.appMounted) {
        this.view = {
          kind: "connecting",
          step: "load",
          version: appVersion,
          hasCdn: Boolean(this.cdnBaseUrl),
        };
        this.render();
      }

      try {
        if (this.swBridge) {
          this.swBridge.unbind();
          this.swBridge = null;
        }
        let swUnavailable =
          !("serviceWorker" in navigator) || swRegistrationController.isPermanentlyBlocked();
        if (!swUnavailable) {
          try {
            this.swBridge = await registerAndBindServiceWorker(session, {
              appVersion,
              hostId: this.activeProfile?.hostId || "",
              cdnBaseUrl: this.cdnBaseUrl,
              assetIntegrity: this.assetIntegrity,
            });
          } catch {
            swUnavailable = true;
          }
        }
        if (this.session !== session) return;

        if (swUnavailable) {
          this.noSw = true;
          if (!this.cdnBaseUrl && (session.relayUrl || this.activeProfile?.relayUrl)) {
            const info = await fetchRelayInfo(session.relayUrl || this.activeProfile.relayUrl, {
              pin: session.pin || "",
            });
            if (this.session !== session) return;
            if (info.cdnBaseUrl) this.cdnBaseUrl = info.cdnBaseUrl;
          }
          if (!this.cdnBaseUrl) {
            // Bare-IP / self-signed relay without CDN: mount in Tunnel-Only No-SW Mode.
            installNoSwHttpProxy(() => this.session, { tunnelOnly: true, assetCdnPrefix: "" });
            if (!this.appMounted) {
              const { source } = await mountTargetWebApp({
                tunnelOnly: true,
                getSession: () => this.session,
              });
              this.assetSource = source;
              this.appMounted = true;
            }
            return;
          }
          const resolvedCdnBase = new URL(this.cdnBaseUrl, window.location.origin)
            .toString()
            .replace(/\/+$/, "");
          const assetCdnPrefix = `${resolvedCdnBase}/${encodeURIComponent(appVersion)}`;
          installNoSwHttpProxy(() => this.session, { tunnelOnly: false, assetCdnPrefix });
          if (!this.appMounted) {
            const { source } = await mountTargetWebApp({
              assetCdnPrefix,
              getSession: () => this.session,
            });
            this.assetSource = source;
            this.appMounted = true;
          }
          return;
        }

        this.noSw = false;
        if (!this.appMounted) {
          const { source } = await mountTargetWebApp({
            setIntegrity: (map) => {
              this.assetIntegrity = mergeIntegrityMaps(this.assetIntegrity, map);
              return this.swBridge?.setIntegrity(map);
            },
          });
          this.assetSource = source;
          this.appMounted = true;
        }
      } catch (err) {
        if (this.session !== session) return;
        this.view = {
          kind: "error",
          reason: "boot-failed",
          message: err?.message || String(err),
        };
        this.render();
      }
      return;
    }

    if (
      ev.state === "offline" ||
      ev.state === "draining" ||
      ev.state === "reconnecting" ||
      ev.state === "error"
    ) {
      // If a candidate failover socket failed before reaching `ready`, keep the original saved
      // card intact and revert the session's target URL back to the original node.
      if (
        this._pendingRelayMigration &&
        this._pendingRelayMigration.session === session &&
        session.relayUrl === this._pendingRelayMigration.toRelayUrl
      ) {
        const { fromRelayUrl, fromPin, fromWebSocketImpl } = this._pendingRelayMigration;
        this._pendingRelayMigration = null;
        session.relayUrl = fromRelayUrl;
        if (fromPin !== undefined) session.pin = fromPin;
        if (fromWebSocketImpl) session._WebSocket = fromWebSocketImpl;
      }
      if (ev.nodeFailoverEligible === true) {
        void this._maybeDiscoverHostNode(session, ev.failoverSignal);
      }
      if (this.appMounted) {
        const bannerMode =
          ev.reason === "daily_quota_exceeded"
            ? "daily-quota"
            : ev.state === "offline"
              ? "offline"
              : "reconnecting";
        const immediate =
          ev.state === "error" && !(typeof ev.retryInMs === "number" && ev.retryInMs > 0);
        this._updateRuntimeBanner(bannerMode, { immediate });
        return;
      }
      const retryInMs =
        ev.reason === "daily_quota_exceeded"
          ? 0
          : typeof ev.retryInMs === "number"
            ? ev.retryInMs
            : 0;
      this.view = {
        kind: ev.state === "error" && !retryInMs ? "error" : ev.state,
        reason: ev.reason || "",
        message: ev.message || "",
      };
      if (retryInMs > 0) {
        this._startCountdown(retryInMs);
      } else {
        this._stopCountdown();
      }
      this.render();
      return;
    }

    if (ev.state === "auth-error") {
      this._cancelActiveNativeStagedAttempt();
      if (
        this._pendingRelayMigration &&
        this._pendingRelayMigration.session === session &&
        session.relayUrl === this._pendingRelayMigration.toRelayUrl
      ) {
        const { fromRelayUrl, fromPin, fromWebSocketImpl } = this._pendingRelayMigration;
        this._pendingRelayMigration = null;
        session.relayUrl = fromRelayUrl;
        if (fromPin !== undefined) session.pin = fromPin;
        if (fromWebSocketImpl) session._WebSocket = fromWebSocketImpl;
      }
      if (
        this.activeProfile &&
        !this.activeProfile._stagedCredential &&
        Array.isArray(this._remainingFallbackKeys) &&
        this._remainingFallbackKeys.length > 0
      ) {
        const nextKey = this._remainingFallbackKeys.shift();
        if (nextKey) {
          this.connect(
            {
              ...this.activeProfile,
              key: nextKey,
            },
            { preserveFallbackQueue: true },
          );
          return;
        }
      }
      this._stopCountdown();
      if (this.appMounted) {
        this._updateRuntimeBanner("auth-error");
        return;
      }
      this.view = { kind: "auth-error", message: ev.message || "" };
      this.render();
    }
  }

  async _maybeDiscoverHostNode(session, failoverSignal) {
    if (this.session !== session || !this.activeProfile) return;
    // Bind a delayed refusal to this round only, including an already running probe.
    const discovery = this._nodeDiscovery ?? new AbortController();
    failoverSignal?.addEventListener("abort", () => discovery.abort(), { once: true });
    if (this._nodeDiscovery) return;
    const now = Date.now();
    if (
      this._lastNodeDiscoveryAt > 0 &&
      now - this._lastNodeDiscoveryAt < NODE_DISCOVERY_COOLDOWN_MS
    ) {
      return;
    }
    const profile = this.activeProfile;
    if (profile.pin || profile.trustDomain === "self-hosted") return;
    if (profile.trustDomain !== "official" && !isOfficialRelayUrl(profile.relayUrl)) {
      return;
    }

    this._nodeDiscovery = discovery;
    const isCurrent = () => this.session === session && !discovery.signal.aborted;
    this._lastNodeDiscoveryAt = now;
    try {
      const bridge = getNativeRelayTransport();
      const catalogResult = await fetchNodesCatalog({ force: true, includePinned: true });
      const catalog = catalogResult.nodes;
      if (!isCurrent()) return;

      const currentSessionUrl = session.relayUrl || profile.relayUrl;
      const currentSessionPin = session.pin || "";
      const currentSessionWsImpl = session._WebSocket;
      const switchTo = (winner, WebSocketImpl) =>
        session.switchRelayUrl(winner.url, {
          prePairedWs: winner.ws,
          pairedCdnBaseUrl: winner.pairedCdnBaseUrl,
          WebSocketImpl,
          pin: winner.pin || "",
          signal: discovery.signal,
          onSwitch: () => {
            this._pendingRelayMigration = {
              session,
              fromRelayUrl: currentSessionUrl,
              fromPin: currentSessionPin,
              fromWebSocketImpl: currentSessionWsImpl,
              toRelayUrl: winner.url,
              toPin: winner.pin || "",
              isPinned: Boolean(winner.pin),
            };
          },
        });

      // In native shells, try remaining healthy pinnedNodes[] first before falling back to public nodes[].
      if (bridge) {
        const pinnedCandidates = orderPinnedCandidatesForHost(
          catalogResult.pinnedNodes,
          profile.hostId,
        ).filter(
          (node) =>
            node.url.toLowerCase() !== currentSessionUrl.toLowerCase() ||
            node.pin !== currentSessionPin,
        );
        if (pinnedCandidates.length > 0) {
          const pinnedWinner = await probeHostOnCandidateNodes({
            candidates: pinnedCandidates,
            hostId: profile.hostId,
            createWebSocketImpl: (cand) =>
              createNativeRelayWebSocketClass(bridge, { pin: cand.pin }),
            timeoutMs: PINNED_CONNECT_TIMEOUT_MS,
            totalBudgetMs: PINNED_TOTAL_BUDGET_MS,
            keepWinnerSocket: true,
          });
          if (pinnedWinner) {
            if (!isCurrent()) {
              try {
                pinnedWinner.ws.close(1000, "cancelled");
              } catch {
                // ignore
              }
              return;
            }
            await switchTo(
              pinnedWinner,
              createNativeRelayWebSocketClass(bridge, { pin: pinnedWinner.pin }),
            );
            return;
          }
        }
      }

      if (!isCurrent()) return;
      const publicCandidates = resolveFailoverCandidateUrls(profile.relayUrl, catalog, {
        pin: profile.pin || "",
        trustDomain: profile.trustDomain || "",
      });
      const profileCatalogEntry = catalog.find(
        (node) =>
          node.tier === "official" && node.url.toLowerCase() === profile.relayUrl.toLowerCase(),
      );
      const profileHealthy = !profileCatalogEntry || profileCatalogEntry.healthy !== false;
      // When failing over away from a pinned IP node, also allow falling back to profile.relayUrl
      // (putting unhealthy profile.relayUrl last so healthy siblings win first).
      const candidates =
        currentSessionPin && profile.relayUrl
          ? profileHealthy
            ? [
                profile.relayUrl,
                ...publicCandidates.filter(
                  (u) => u.toLowerCase() !== profile.relayUrl.toLowerCase(),
                ),
              ]
            : [
                ...publicCandidates.filter(
                  (u) => u.toLowerCase() !== profile.relayUrl.toLowerCase(),
                ),
                profile.relayUrl,
              ]
          : publicCandidates;
      const publicWsImpl = this._resolvePublicWebSocketImpl(bridge);
      let winner =
        candidates.length > 0
          ? await probeHostOnCandidateNodes({
              candidateUrls: candidates,
              hostId: profile.hostId,
              WebSocketImpl: publicWsImpl,
              keepWinnerSocket: true,
            })
          : null;

      if (!winner && isCurrent()) {
        // Final-round legacy fallback: try unhealthy official compatibility nodes (e.g. ws.chost.dev)
        // only after all healthy official nodes fail to answer, so newer clients still reach older hosts.
        const legacyCandidates = resolveLegacyFallbackCandidateUrls(profile.relayUrl, catalog, {
          pin: profile.pin || "",
          trustDomain: profile.trustDomain || "",
          excludeUrls: [currentSessionUrl, ...candidates],
        });
        if (legacyCandidates.length > 0) {
          winner = await probeHostOnCandidateNodes({
            candidateUrls: legacyCandidates,
            hostId: profile.hostId,
            WebSocketImpl: publicWsImpl,
            keepWinnerSocket: true,
          });
        }
      }
      if (!winner || !isCurrent()) {
        if (winner?.ws) {
          try {
            winner.ws.close(1000, "cancelled");
          } catch {
            // ignore
          }
        }
        return;
      }
      const previousUrl = this.activeProfile?.relayUrl || profile.relayUrl;
      if (!currentSessionPin && winner.url === previousUrl) {
        try {
          winner.ws.close(1000, "same node");
        } catch {
          // ignore
        }
        return;
      }

      await switchTo(winner, publicWsImpl);
    } finally {
      if (this._nodeDiscovery === discovery) this._nodeDiscovery = null;
    }
  }

  _startCountdown(ms) {
    this._stopCountdown();
    this.retryRemainingSec = Math.max(1, Math.ceil(ms / 1000));
    this.retryCountdownTimer = setInterval(() => {
      if (this.retryRemainingSec > 1) {
        this.retryRemainingSec -= 1;
        const el = this.root?.querySelector("[data-retry-desc]");
        if (el) {
          el.textContent = this._statusDescText();
        }
      }
    }, 1000);
  }

  _stopCountdown() {
    if (this.retryCountdownTimer !== null) {
      clearInterval(this.retryCountdownTimer);
      this.retryCountdownTimer = null;
    }
  }

  _statusDescText() {
    const sec = this.retryRemainingSec || 2;
    if (this.view.kind === "offline") return t("statusOfflineDesc", { sec });
    if (this.view.kind === "draining") return t("statusDrainingDesc", { sec });
    if (this.view.kind === "reconnecting") return t("statusReconnectingDesc", { sec });
    if (this.view.reason === "daily_quota_exceeded") return t("statusDailyQuotaDesc");
    if (this.view.reason === "too-many") return t("statusTooManyDesc", { sec });
    if (this.view.reason === "sw-unsupported") return t("statusNoSwDesc");
    return this.view.message || t("statusErrorDesc");
  }

  _clearRuntimeBannerTimer() {
    if (this._bannerTimer !== null) {
      clearTimeout(this._bannerTimer);
      this._bannerTimer = null;
    }
    this._pendingBannerMode = null;
  }

  _scheduleReconnectBanner() {
    if (this._bannerTimer !== null) {
      clearTimeout(this._bannerTimer);
    }
    this._bannerTimer = setTimeout(() => {
      this._bannerTimer = null;
      if (this._pendingBannerMode === "reconnecting" && !this.bannerHost) {
        this._pendingBannerMode = null;
        this._renderRuntimeBanner("reconnecting");
      }
    }, RECONNECT_BANNER_GRACE_MS);
  }

  _updateRuntimeBanner(mode, { immediate = false } = {}) {
    if (!mode) {
      this._clearRuntimeBannerTimer();
      this._renderRuntimeBanner(null);
      return;
    }
    if (mode === "reconnecting" && !immediate && !this.bannerHost) {
      if (this._pendingBannerMode === "reconnecting") {
        // Keep the existing grace timer running across retry ticks so prolonged outages surface promptly.
        if (this._bannerTimer === null && document.visibilityState !== "hidden") {
          this._scheduleReconnectBanner();
        }
        return;
      }
      this._pendingBannerMode = "reconnecting";
      if (document.visibilityState !== "hidden") {
        this._scheduleReconnectBanner();
      }
      return;
    }
    this._clearRuntimeBannerTimer();
    this._renderRuntimeBanner(mode);
  }

  _renderRuntimeBanner(mode) {
    if (!mode) {
      if (this.bannerHost) {
        this.bannerHost.remove();
        this.bannerHost = null;
      }
      return;
    }
    if (!this.bannerHost) {
      this.bannerHost = document.createElement("div");
      this.bannerHost.attachShadow({ mode: "open" });
      document.body.appendChild(this.bannerHost);
    }
    const text =
      mode === "daily-quota"
        ? t("statusDailyQuotaTitle")
        : mode === "offline"
          ? t("bannerOffline")
          : mode === "auth-error"
            ? t("bannerAuthError")
            : t("bannerReconnecting");
    const isError = mode === "auth-error";
    const shadow = this.bannerHost.shadowRoot;
    const dot = isError ? "#c83e49" : "#b4720d";
    const dotDark = isError ? "#ef6a74" : "#e5a93c";
    shadow.innerHTML = `<style>:host{color-scheme:light dark;--bg:rgba(255,255,255,.92);--fg:#14171c;--muted:#5c6472;--bd:rgba(15,23,42,.1);--sep:rgba(15,23,42,.12);--hv:rgba(15,23,42,.05);--acc:#1e6b61;--acc-h:#195c53;--afg:#fff;--dot:${dot}}@media (prefers-color-scheme:dark){:host{--bg:rgba(20,22,27,.92);--fg:#eef1f5;--muted:#98a1b0;--bd:rgba(255,255,255,.11);--sep:rgba(255,255,255,.11);--hv:rgba(255,255,255,.07);--acc:#1f8274;--acc-h:#259585;--afg:#fff;--dot:${dotDark}}}.bar{position:fixed;top:max(12px,env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:2147483646;display:inline-flex;align-items:center;gap:9px;max-width:calc(100vw - 24px);padding:5px 5px 5px 13px;border-radius:999px;border:.5px solid var(--bd);background:var(--bg);color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.05),0 12px 28px -12px rgba(0,0,0,.22);font:500 12.5px/18px -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif;letter-spacing:-0.01em;-webkit-font-smoothing:antialiased;backdrop-filter:blur(16px) saturate(150%);-webkit-backdrop-filter:blur(16px) saturate(150%)}.dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dot);${!isError ? "animation:p 1.6s ease-in-out infinite;" : ""}}.msg{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sep{width:1px;height:14px;background:var(--sep);flex:none}.act{display:inline-flex;align-items:center;gap:4px;flex:none}button{height:28px;border:none;background:transparent;color:var(--muted);border-radius:999px;padding:0 11px;font-family:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;touch-action:manipulation;user-select:none;-webkit-user-select:none;transition:background-color 140ms ease,color 140ms ease}button.primary{background:var(--acc);color:var(--afg)}button:active{transform:scale(.97)}button:focus-visible{outline:2px solid var(--acc);outline-offset:1px}@media (hover:hover) and (pointer:fine){button:hover{background:var(--hv);color:var(--fg)}button.primary:hover{background:var(--acc-h);color:var(--afg)}}@media (prefers-reduced-transparency:reduce){.bar{background:#fff;backdrop-filter:none;-webkit-backdrop-filter:none}}@media (prefers-reduced-transparency:reduce) and (prefers-color-scheme:dark){.bar{background:#14161b}}@media (prefers-reduced-motion:reduce){.dot{animation:none}}@keyframes p{0%,100%{opacity:1}50%{opacity:.38}}</style><div class="bar" role="status"><span class="dot" aria-hidden="true"></span><span class="msg">${escapeHtml(text)}</span><span class="sep" aria-hidden="true"></span><span class="act">${!isError ? `<button type="button" class="primary" id="retry">${escapeHtml(t("bannerRetry"))}</button>` : ""}<button type="button" class="${isError ? "primary" : ""}" id="switch">${escapeHtml(t("bannerSwitch"))}</button></span></div>`;
    shadow.getElementById("retry")?.addEventListener("click", () => this.session?.retryNow());
    shadow.getElementById("switch")?.addEventListener("click", () => this.switchHost());
  }

  _resolveEffectiveFormRelayUrl() {
    const candidate = this.formState.relayUrl.trim();
    if (this.relayMode === "official") {
      return candidate && isOfficialRelayUrl(candidate) ? candidate : OFFICIAL_RELAY_URL;
    }
    return candidate;
  }

  _canSubmitManual() {
    const hostOk = this.formState.hostId.trim().length > 0;
    const keyOk = this.formState.key.trim().length > 0;
    if (!hostOk || !keyOk) return false;
    if (this.relayMode === "self-hosted") {
      return this.formState.relayUrl.trim().length > 0;
    }
    return true;
  }

  _resetForm() {
    this._stopQrScanner();
    this.manualExpanded = false;
    this.relayMode = "official";
    this.showKey = false;
    this.formError = "";
    this.qrError = "";
    this.parsedFromLink = false;
    this.editingParsed = false;
    this.formState = {
      paste: "",
      relayUrl: "",
      hostId: "",
      key: "",
      pin: "",
      label: "",
      ephemeral: false,
    };
  }

  _stopQrScanner() {
    this._qrScanToken += 1;
    if (this._qrTimer !== null) {
      clearTimeout(this._qrTimer);
      this._qrTimer = null;
    }
    if (this._qrStream) {
      try {
        for (const track of this._qrStream.getTracks()) {
          track.stop();
        }
      } catch {
        // ignore
      }
      this._qrStream = null;
    }
    this._qrScanBusy = false;
    this.qrScannerOpen = false;
    this.qrStatus = "idle";
  }

  async _startQrScanner() {
    this._stopQrScanner();
    const token = ++this._qrScanToken;
    this.qrScannerOpen = true;
    this.qrStatus = "starting";
    this.qrError = "";
    this.formError = "";
    this.render();

    const getUserMedia = navigator?.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    if (!getUserMedia) {
      if (token !== this._qrScanToken || !this.qrScannerOpen) return;
      this.qrStatus = "error";
      this.qrError = t("qrCameraUnavailable");
      this.render();
      return;
    }

    let stream = null;
    try {
      try {
        stream = await getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
      } catch (firstErr) {
        if (firstErr?.name === "NotAllowedError" || firstErr?.name === "PermissionDeniedError") {
          throw firstErr;
        }
        stream = await getUserMedia({ video: true, audio: false });
      }
    } catch (err) {
      if (token !== this._qrScanToken || !this.qrScannerOpen) return;
      const denied = err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError";
      this.qrStatus = "error";
      this.qrError = denied ? t("qrCameraDenied") : t("qrCameraUnavailable");
      this.render();
      return;
    }

    if (token !== this._qrScanToken || !this.qrScannerOpen) {
      try {
        for (const track of stream.getTracks()) track.stop();
      } catch {
        // ignore
      }
      return;
    }

    this._qrStream = stream;
    this.qrStatus = "scanning";
    this.render();
    this._scheduleQrFrame(token);
  }

  _scheduleQrFrame(token) {
    if (token !== this._qrScanToken || !this.qrScannerOpen || this.qrStatus !== "scanning") return;
    if (this._qrTimer !== null) clearTimeout(this._qrTimer);
    this._qrTimer = setTimeout(() => {
      this._qrTimer = null;
      void this._scanQrVideoTick(token);
    }, 150);
  }

  async _scanQrVideoTick(token) {
    if (token !== this._qrScanToken || !this.qrScannerOpen || this.qrStatus !== "scanning") return;
    if (this._qrScanBusy) {
      this._scheduleQrFrame(token);
      return;
    }
    const video = this.root?.querySelector("[data-qr-video]");
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
      this._scheduleQrFrame(token);
      return;
    }
    this._qrScanBusy = true;
    try {
      if (!this._qrCanvas && typeof document !== "undefined") {
        this._qrCanvas = document.createElement("canvas");
      }
      const decoded = await decodeQrFromSource(video, { maxDim: 800, canvas: this._qrCanvas });
      if (token !== this._qrScanToken || !this.qrScannerOpen) return;
      if (decoded) {
        if (this._applyParsedLink(decoded)) return;
        this.formError = t("qrInvalidLink");
        const errBox = this.root?.querySelector("[data-qr-inline-err]");
        const errText = this.root?.querySelector("[data-qr-inline-err-text]");
        if (errBox && errText) {
          errText.textContent = this.formError;
          errBox.hidden = false;
        }
      }
    } catch {
      // Ignore transient frame read failures and continue scanning.
    } finally {
      this._qrScanBusy = false;
    }
    this._scheduleQrFrame(token);
  }

  async _handleQrImageFile(file) {
    if (!file) return;
    this.formError = "";
    try {
      const decoded = await decodeQrFromImageFile(file);
      if (!decoded) {
        this.formError = t("qrNotFound");
        this.render();
        return;
      }
      if (!this._applyParsedLink(decoded)) {
        this.formError = t("qrInvalidLink");
        this.render();
      }
    } catch {
      this.formError = t("qrNotFound");
      this.render();
    }
  }

  _applyParsedLink(rawValue) {
    const entryUrl =
      typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
        ? window.location.origin + (window.location.pathname || "")
        : "";
    const parsed = parsePasteInput(rawValue, { entryUrl });
    if (!parsed) return false;
    this._stopQrScanner();
    const official = isOfficialRelayUrl(parsed.relayUrl);
    this.relayMode = official ? "official" : "self-hosted";
    Object.assign(this.formState, {
      paste: rawValue,
      // Preserve the exact parsed relayUrl (never rewrite non-default official nodes back to default).
      relayUrl: parsed.relayUrl,
      hostId: parsed.hostId,
      key: parsed.key,
      pin: parsed.pin,
      label: parsed.label || this.formState.label || "",
    });
    this.parsedFromLink = true;
    this.editingParsed = false;
    this.manualExpanded = false;
    this.formError = "";
    this.qrError = "";
    this.render();
    return true;
  }

  _stopBeams() {
    if (this._beamRaf !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._beamRaf);
    }
    this._beamRaf = null;
    this._beamCardNodes = [];
    this._beamHovered = -1;
  }

  _getBottomRowCards(gridEl) {
    if (!gridEl || typeof gridEl.querySelectorAll !== "function") return [];
    const cards = Array.from(gridEl.querySelectorAll("[data-host-card]"));
    if (cards.length <= 3) return cards;
    let maxBottom = -Infinity;
    const rects = cards.map((card) => {
      const rect = card.getBoundingClientRect();
      if (rect.bottom > maxBottom) maxBottom = rect.bottom;
      return { card, rect };
    });
    const bottomRow = rects
      .filter((entry) => Math.abs(entry.rect.bottom - maxBottom) <= 12)
      .map((entry) => entry.card);
    return (bottomRow.length > 0 ? bottomRow : cards).slice(0, 3);
  }

  _layoutBeams() {
    if (!this.root || typeof this.root.querySelector !== "function") return;
    const beamBand = this.root.querySelector("#beam-band");
    const gridEl = this.root.querySelector("#hosts-grid");
    if (!beamBand || !gridEl) return;
    const W = beamBand.offsetWidth;
    const H = beamBand.offsetHeight;
    if (!W || !H) return;

    const cards = this._getBottomRowCards(gridEl);
    this._beamCardNodes = cards;
    const gr = gridEl.getBoundingClientRect();
    const cx = W / 2;
    const count = Math.min(3, cards.length);
    const hubOff = count === 3 ? [-20, 0, 20] : count === 2 ? [-14, 14] : [0];

    for (let i = 0; i < 3; i += 1) {
      const tr = this.root.querySelector(`#bt-${i}`);
      const hv = this.root.querySelector(`#bh-${i}`);
      const gl = this.root.querySelector(`#bgl-${i}`);
      const co = this.root.querySelector(`#bco-${i}`);
      const pt = this.root.querySelector(`#bp-${i}`);
      const rp = this.root.querySelector(`#br-${i}`);
      if (!tr || !hv || !gl || !co) continue;

      const card = cards[i];
      if (!card || i >= count) {
        tr.setAttribute("d", "");
        hv.setAttribute("d", "");
        gl.setAttribute("d", "");
        co.setAttribute("d", "");
        if (pt) pt.style.display = "none";
        if (rp) rp.style.display = "none";
        continue;
      }

      if (pt) pt.style.display = "";
      if (rp) rp.style.display = "";
      const r = card.getBoundingClientRect();
      const xCard = r.left - gr.left + r.width / 2;
      const xHub = cx + hubOff[i];
      const isStraight = Math.abs(xCard - xHub) < 8;
      const d = isStraight
        ? `M ${xHub} ${H} L ${xCard + 0.05} 0`
        : `M ${xHub} ${H} C ${xHub} ${H * 0.48}, ${xCard} ${H * 0.52}, ${xCard} 0`;
      tr.setAttribute("d", d);
      hv.setAttribute("d", d);
      gl.setAttribute("d", d);
      co.setAttribute("d", d);
      this._beamLens[i] = typeof tr.getTotalLength === "function" ? tr.getTotalLength() || 60 : 60;
      if (pt) {
        pt.setAttribute("cx", String(xCard));
        pt.setAttribute("cy", "0");
      }
      if (rp) {
        rp.setAttribute("cx", String(xCard));
        rp.setAttribute("cy", "0");
      }
    }
  }

  _syncBeamHover() {
    if (!this.root || typeof this.root.querySelector !== "function") return;
    for (let i = 0; i < 3; i += 1) {
      const st = this._beamHovered === -1 ? "idle" : this._beamHovered === i ? "active" : "peer";
      const hv = this.root.querySelector(`#bh-${i}`);
      if (hv) hv.setAttribute("data-state", st);
      const pt = this.root.querySelector(`#bp-${i}`);
      if (pt) pt.setAttribute("data-state", st);
    }
  }

  _setBeamSegment(i, tailF, headF, op) {
    if (!this.root || typeof this.root.querySelector !== "function") return;
    const g = this.root.querySelector(`#bgl-${i}`);
    const c = this.root.querySelector(`#bco-${i}`);
    const gr = this.root.querySelector(`#bg-${i}`);
    const tr = this.root.querySelector(`#bt-${i}`);
    const L = this._beamLens[i];
    if (
      !g ||
      !c ||
      !gr ||
      !tr ||
      !tr.getAttribute("d") ||
      typeof tr.getPointAtLength !== "function"
    ) {
      return;
    }
    if (op <= 0.01 || Math.abs(headF - tailF) < 0.01) {
      g.style.opacity = "0";
      c.style.opacity = "0";
      return;
    }
    const p1 = tr.getPointAtLength(Math.max(0, Math.min(1, tailF)) * L);
    const p2 = tr.getPointAtLength(Math.max(0, Math.min(1, headF)) * L);
    gr.setAttribute("x1", String(p1.x));
    gr.setAttribute("y1", String(p1.y));
    gr.setAttribute("x2", String(p2.x));
    gr.setAttribute("y2", String(p2.y));
    const a = Math.min(tailF, headF) * L;
    const b = Math.max(tailF, headF) * L;
    const dash = `${Math.max(1, b - a)} ${L + 40}`;
    g.setAttribute("stroke-dasharray", dash);
    g.setAttribute("stroke-dashoffset", String(-a));
    g.style.opacity = String(op * 0.62);
    c.setAttribute("stroke-dasharray", dash);
    c.setAttribute("stroke-dashoffset", String(-a));
    c.style.opacity = String(op);
  }

  _setBeamRipple(i, p) {
    if (!this.root || typeof this.root.querySelector !== "function") return;
    const rp = this.root.querySelector(`#br-${i}`);
    if (!rp) return;
    if (p <= 0 || p >= 1) {
      rp.style.opacity = "0";
      return;
    }
    rp.setAttribute("r", String(3.2 + p * 8.5));
    rp.style.opacity = String((1 - p) * 0.72);
  }

  _pulseHub() {
    const hub = this.root?.querySelector?.("#sync-hub");
    if (!hub) return;
    hub.classList.add("is-pulsing");
    setTimeout(() => hub.classList.remove("is-pulsing"), 360);
  }

  _flashBeamCard(i) {
    const card = this._beamCardNodes[i];
    if (!card) return;
    card.classList.add("is-synced");
    setTimeout(() => card.classList.remove("is-synced"), 420);
  }

  _startBeamWave(mode, src = -1) {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    this._beamWave = {
      active: true,
      mode,
      src,
      start: now,
      dur: mode === "broadcast" ? 1450 : 1650,
      pulsed: false,
      hit: [false, false, false],
    };
    this._beamNextAuto = now + (mode === "broadcast" ? 2600 : 2800);
  }

  _startBeams() {
    this._stopBeams();
    if (typeof window === "undefined" || typeof requestAnimationFrame !== "function") return;
    if (!this.root?.querySelector?.("#beam-band")) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    this._beamNextAuto = now + 520;
    requestAnimationFrame(() => {
      this._layoutBeams();
      this._syncBeamHover();
    });
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      return;
    }
    const tick = () => {
      if (!this.root?.querySelector?.("#beam-band")) {
        this._beamRaf = null;
        return;
      }
      const tNow = typeof performance !== "undefined" ? performance.now() : Date.now();
      const count = Math.min(3, this._beamCardNodes.length);
      if (count > 0) {
        if (!this._beamWave.active && tNow >= this._beamNextAuto) {
          if (this._beamCycle % 2 === 0 || count === 1) {
            this._startBeamWave("broadcast", -1);
          } else {
            this._startBeamWave("relay", Math.floor(this._beamCycle / 2) % count);
          }
          this._beamCycle += 1;
        }
        if (this._beamWave.active) {
          const w = this._beamWave;
          const p = (tNow - w.start) / w.dur;
          if (p >= 1) {
            w.active = false;
            for (let k = 0; k < 3; k += 1) {
              this._setBeamSegment(k, 0, 0, 0);
              this._setBeamRipple(k, 0);
            }
          } else if (w.mode === "broadcast") {
            if (!w.pulsed) {
              w.pulsed = true;
              this._pulseHub();
            }
            const pb = easeInOutCubic(Math.min(1, p / 0.78));
            const fadeB = p < 0.08 ? p / 0.08 : p > 0.74 ? Math.max(0, (0.86 - p) / 0.12) : 1;
            for (let b = 0; b < count; b += 1) {
              if (p <= 0.86) this._setBeamSegment(b, Math.max(0, pb - 0.38), pb, fadeB);
              else this._setBeamSegment(b, 0, 0, 0);
              if (p >= 0.72 && !w.hit[b]) {
                w.hit[b] = true;
                this._flashBeamCard(b);
              }
              if (p >= 0.68) this._setBeamRipple(b, Math.min(1, (p - 0.68) / 0.32));
            }
          } else {
            if (p <= 0.44) {
              const pin = easeInOutCubic(Math.min(1, p / 0.41));
              const hd = 1 - pin;
              const tl = Math.min(1, hd + 0.36);
              const fIn = p < 0.06 ? p / 0.06 : p > 0.39 ? (0.44 - p) / 0.05 : 1;
              this._setBeamSegment(w.src, tl, hd, fIn);
              for (let o = 0; o < 3; o += 1) {
                if (o !== w.src) this._setBeamSegment(o, 0, 0, 0);
              }
            }
            if (p >= 0.39 && !w.pulsed) {
              w.pulsed = true;
              this._pulseHub();
            }
            if (p >= 0.44) {
              const poutR = (p - 0.44) / 0.44;
              const pout = easeInOutCubic(Math.min(1, Math.max(0, poutR)));
              const fOut =
                poutR < 0.08 ? poutR / 0.08 : poutR > 0.85 ? Math.max(0, (1 - poutR) / 0.15) : 1;
              this._setBeamSegment(w.src, 0, 0, 0);
              for (let j = 0; j < count; j += 1) {
                if (j === w.src) continue;
                if (poutR <= 1) this._setBeamSegment(j, Math.max(0, pout - 0.36), pout, fOut);
                else this._setBeamSegment(j, 0, 0, 0);
                if (poutR >= 0.85 && !w.hit[j]) {
                  w.hit[j] = true;
                  this._flashBeamCard(j);
                }
                if (poutR >= 0.8) this._setBeamRipple(j, Math.min(1, (poutR - 0.8) / 0.4));
              }
            }
          }
        }
      }
      this._beamRaf = requestAnimationFrame(tick);
    };
    this._beamRaf = requestAnimationFrame(tick);
  }

  _stopAccountPoll() {
    if (this._accountPollTimer !== null) {
      clearTimeout(this._accountPollTimer);
      this._accountPollTimer = null;
    }
  }

  _cancelAccountPairing() {
    if (this._pairingAbort) {
      try {
        this._pairingAbort.abort();
      } catch {
        // ignore
      }
      this._pairingAbort = null;
    }
    this.pairingDeviceId = "";
  }

  async _startAccountLogin(preOpenedPopup = null) {
    const seq = ++this._accountLoginSeq;
    this._stopAccountPoll();
    this.accountLoginPending = null;
    this.accountLoginStarting = true;
    this.accountNotice = null;
    this.accountCodeCopied = false;
    this.render();

    try {
      const started = await this.accountClient.startDeviceLogin();
      if (seq !== this._accountLoginSeq) {
        try {
          preOpenedPopup?.close?.();
        } catch {
          // ignore
        }
        return;
      }
      const intervalSec = Math.max(2, Number(started.interval) || 5);
      const expiresIn = Math.max(60, Number(started.expiresIn) || 600);
      this.accountLoginStarting = false;
      this.accountLoginPending = {
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        verificationUriComplete: started.verificationUriComplete || started.verificationUri,
        intervalSec,
        expiresAt: Date.now() + expiresIn * 1000,
      };
      if (preOpenedPopup && !preOpenedPopup.closed) {
        try {
          preOpenedPopup.opener = null;
          preOpenedPopup.location.replace(this.accountLoginPending.verificationUriComplete);
        } catch {
          // Fallback link stays visible in the Device Code panel.
        }
      }
      this.render();
      this._scheduleAccountPoll(intervalSec * 1000);
    } catch {
      try {
        preOpenedPopup?.close?.();
      } catch {
        // ignore
      }
      if (seq !== this._accountLoginSeq) return;
      this.accountLoginStarting = false;
      this.accountLoginPending = null;
      this.accountNotice = { tone: "error", text: t("acctLoginFailed") };
      this.render();
    }
  }

  _cancelAccountLogin({ render = true } = {}) {
    this._accountLoginSeq += 1;
    this._stopAccountPoll();
    this.accountLoginStarting = false;
    this.accountLoginPending = null;
    this.accountCodeCopied = false;
    if (render) this.render();
  }

  _scheduleAccountPoll(delayMs) {
    this._stopAccountPoll();
    if (!this.accountLoginPending) return;
    const seq = this._accountLoginSeq;
    this._accountPollTimer = setTimeout(
      () => {
        this._accountPollTimer = null;
        void this._pollAccountLoginTick(seq);
      },
      Math.max(200, delayMs),
    );
  }

  async _pollAccountLoginTick(seq) {
    const pending = this.accountLoginPending;
    if (!pending || seq !== this._accountLoginSeq) return;
    if (Date.now() >= pending.expiresAt) {
      this.accountLoginPending = null;
      this.accountNotice = { tone: "warn", text: t("acctLoginExpired") };
      this.render();
      return;
    }

    try {
      const res = await this.accountClient.pollDeviceLoginOnce(pending.deviceCode);
      if (seq !== this._accountLoginSeq || !this.accountLoginPending) return;

      if (res.status === "approved") {
        this._stopAccountPoll();
        this.accountLoginPending = null;
        this.accountNotice = null;
        this.showManualForm = false;
        this.render();
        void this._refreshAccountDevices({ silent: false });
        return;
      }
      if (res.status === "denied") {
        this._stopAccountPoll();
        this.accountLoginPending = null;
        this.accountNotice = { tone: "warn", text: t("acctLoginDenied") };
        this.render();
        return;
      }
      if (res.status === "expired") {
        this._stopAccountPoll();
        this.accountLoginPending = null;
        this.accountNotice = { tone: "warn", text: t("acctLoginExpired") };
        this.render();
        return;
      }
      if (res.status === "slow_down" && typeof res.interval === "number") {
        pending.intervalSec = Math.max(pending.intervalSec, res.interval);
      }
      this._scheduleAccountPoll(pending.intervalSec * 1000);
    } catch {
      if (seq !== this._accountLoginSeq || !this.accountLoginPending) return;
      this._scheduleAccountPoll(Math.min(15_000, pending.intervalSec * 1000 + 2_000));
    }
  }

  async _refreshAccountDevices({ silent = false } = {}) {
    if (!this.accountClient.isSignedIn()) return;
    this.accountDevicesLoading = true;
    this.accountDevicesError = "";
    if (!silent || !this.accountDevicesLoadedOnce) {
      this.render();
    }
    try {
      const { devices } = await this.accountClient.listDevices();
      if (!this.accountClient.isSignedIn()) return;
      this.accountDevices = devices;
      this.accountDevicesLoadedOnce = true;
      this.accountLastFetchedAt = Date.now();
      this.accountDevicesLoading = false;
      this.accountDevicesError = "";
      this.render();
    } catch (err) {
      this.accountDevicesLoading = false;
      if (err?.code === "SESSION_EXPIRED" || err?.code === "ACCOUNT_DISABLED") {
        this._cancelAccountPairing();
        this._clearAccountCachedCredentials();
        this.accountDevices = [];
        this.accountDevicesLoadedOnce = false;
        this.accountNotice = { tone: "warn", text: t("acctSessionExpired") };
      } else {
        this.accountDevicesError = t("acctLoadFailed");
      }
      this.render();
    }
  }

  _clearAccountCachedCredentials() {
    this._directCredsCache?.clear?.();
    const hosts = loadSavedHosts();
    let changed = false;
    const kept = [];
    const removed = [];
    for (const h of hosts) {
      if (h.credentialSource === "account") {
        changed = true;
        removed.push(h);
        continue;
      }
      if (h.accountDeviceId || h.accountUserId || h.shareFingerprint) {
        const copy = { ...h };
        delete copy.accountDeviceId;
        delete copy.accountUserId;
        delete copy.shareFingerprint;
        kept.push(copy);
        changed = true;
      } else {
        kept.push(h);
      }
    }
    if (changed) {
      saveHosts(kept);
    }
    return removed;
  }

  async _signOutAccount() {
    this._cancelAccountPairing();
    this._cancelAccountLogin();
    const removed = this._clearAccountCachedCredentials();
    if (removed.length > 0) {
      void this._unsubscribeHostsWebPush(removed);
    }
    this.accountDevices = [];
    this.accountDevicesLoadedOnce = false;
    this.accountDevicesLoading = false;
    this.accountDevicesError = "";
    this.accountNotice = null;
    await this.accountClient.logout();
    this.render();
  }

  async _handleAccountDeviceClick(deviceId) {
    const dev = this.accountDevices.find((d) => d.deviceId === deviceId);
    if (!dev) return;

    if (this.pairingDeviceId === dev.deviceId) return;

    const kind = classifyAccountDevice(dev);
    if (kind === "unavailable") {
      this.accountNotice = {
        tone: "warn",
        text: t("acctLanOnlyNotice", { name: dev.name || dev.deviceId }),
      };
      this.render();
      return;
    }

    const currentUserId = this.accountClient.getSession()?.user?.id || "";
    const { host: savedMatch, fingerprintMatch } = findMatchingSavedHostForDevice(
      loadSavedHosts(),
      dev,
      currentUserId,
    );
    if (savedMatch && fingerprintMatch) {
      this.accountNotice = null;
      this.connect(savedMatch);
      return;
    }

    const cachedDirect = this._directCredsCache?.get?.(dev.deviceId);
    if (
      kind === "direct" &&
      cachedDirect &&
      cachedDirect.userId === currentUserId &&
      (!dev.shareFingerprint || cachedDirect.shareFingerprint === dev.shareFingerprint)
    ) {
      this.accountNotice = null;
      const targetOrigin = cachedDirect.origin.replace(/\/+$/, "");
      if (typeof window !== "undefined" && window.location) {
        window.location.href = `${targetOrigin}/#token=${encodeURIComponent(cachedDirect.token)}`;
      }
      return;
    }

    this._cancelAccountPairing();
    const abortCtrl = new AbortController();
    this._pairingAbort = abortCtrl;
    this.pairingDeviceId = dev.deviceId;
    this.accountNotice = null;
    this.render();

    try {
      const { payload } = await this.accountClient.connectDeviceDirect(dev, {
        signal: abortCtrl.signal,
      });
      if (this._pairingAbort !== abortCtrl) return;
      this._pairingAbort = null;
      this.pairingDeviceId = "";

      if (payload.relayV2) {
        const relayUrl = payload.relayV2.relayUrl;
        const trustDomain =
          payload.relayV2.trustDomain ||
          (isOfficialRelayUrl(relayUrl) ? "official" : "self-hosted");
        const saved = upsertHost({
          relayUrl,
          hostId: payload.relayV2.hostId,
          key: payload.token,
          pin: payload.relayV2.pin || "",
          label: payload.name || dev.name || "",
          platform: normalizeRemotePlatform(dev.platform),
          trustDomain,
          credentialSource: "account",
          accountDeviceId: dev.deviceId,
          accountUserId: currentUserId,
          shareFingerprint: dev.shareFingerprint || "",
          lastAppVersion: dev.appVersion || "",
          clearFallbackKeys: true,
        });
        this.connect(saved);
        return;
      }

      if (!this._directCredsCache) this._directCredsCache = new Map();
      this._directCredsCache.set(dev.deviceId, {
        userId: currentUserId,
        origin: payload.origin,
        token: payload.token,
        shareFingerprint: dev.shareFingerprint || "",
      });
      const targetOrigin = payload.origin.replace(/\/+$/, "");
      if (typeof window !== "undefined" && window.location) {
        window.location.href = `${targetOrigin}/#token=${encodeURIComponent(payload.token)}`;
      }
    } catch (err) {
      if (this._pairingAbort !== abortCtrl) return;
      this._pairingAbort = null;
      this.pairingDeviceId = "";
      if (err?.name === "AbortError" || err?.code === "ABORTED") {
        this.render();
        return;
      }
      const devName = dev.name || dev.deviceId;
      if (err?.code === "SESSION_EXPIRED" || err?.code === "ACCOUNT_DISABLED") {
        this._clearAccountCachedCredentials();
        this.accountDevices = [];
        this.accountDevicesLoadedOnce = false;
        this.accountNotice = { tone: "warn", text: t("acctSessionExpired") };
      } else if (err?.code === "PAIR_REJECTED") {
        this.accountNotice = { tone: "warn", text: t("acctPairDenied", { name: devName }) };
      } else if (err?.code === "HOST_KEY_MISSING") {
        this.accountNotice = { tone: "warn", text: t("acctHostKeyMissing", { name: devName }) };
      } else if (err?.code === "HOST_SIGNATURE_INVALID") {
        this.accountNotice = { tone: "error", text: t("acctSigInvalid", { name: devName }) };
      } else if (
        err?.code === "HOST_UNREACHABLE" ||
        err?.code === "PAIR_TIMEOUT" ||
        err?.code === "PAIR_EXPIRED"
      ) {
        this.accountNotice = { tone: "warn", text: t("acctOfflineNotice", { name: devName }) };
      } else {
        this.accountNotice = { tone: "error", text: t("acctPairFailed", { name: devName }) };
      }
      this.render();
    }
  }

  _renderAccountNotice() {
    if (!this.accountNotice) return "";
    return `
      <div class="acct-notice acct-notice--${this.accountNotice.tone}" role="${this.accountNotice.tone === "error" ? "alert" : "status"}">
        ${ALERT_SM_SVG}
        <span class="acct-notice-text">${escapeHtml(this.accountNotice.text)}</span>
        <button type="button" class="acct-notice-close" data-action="acct-dismiss-notice" aria-label="${escapeAttr(t("btnClose"))}">${CLOSE_SM_SVG}</button>
      </div>
    `;
  }

  _renderPushNotice() {
    if (!this.pushNotice) return "";
    const text = this._formatPushNoticeText();
    if (!text) return "";
    return `
      <div class="acct-notice acct-notice--warn push-notice" data-push-notice role="status">
        ${ALERT_SM_SVG}
        <span class="acct-notice-text">${escapeHtml(text)}</span>
        <button type="button" class="acct-notice-close" data-action="dismiss-push-notice" aria-label="${escapeAttr(t("btnClose"))}">${CLOSE_SM_SVG}</button>
      </div>
    `;
  }

  _renderAccountPendingCard() {
    const p = this.accountLoginPending;
    if (!p) return "";
    return `
      <section class="ob-glass ob-pending-card" aria-live="polite">
        <div class="acct-pending-head">
          <div class="acct-pending-title-wrap">
            <span class="ob-row-icon" aria-hidden="true">${USER_SVG}</span>
            <div class="acct-copy">
              <h2 class="acct-title">${escapeHtml(t("acctPendingTitle"))}</h2>
              <p class="acct-sub">${escapeHtml(t("acctPendingHint"))}</p>
            </div>
          </div>
          <button type="button" class="icon-action" data-action="acct-cancel-login" aria-label="${escapeAttr(t("btnCancel"))}" title="${escapeAttr(t("btnCancel"))}">${CLOSE_SM_SVG}</button>
        </div>
        <div class="acct-code-row">
          <code class="acct-user-code mono">${escapeHtml(p.userCode)}</code>
          <button type="button" class="btn btn--secondary acct-copy-btn" data-action="acct-copy-code">
            ${this.accountCodeCopied ? CHECK_SVG : CLIPBOARD_SVG}
            <span>${escapeHtml(this.accountCodeCopied ? t("acctCopied") : t("acctCopyCode"))}</span>
          </button>
        </div>
        <a class="ob-btn" href="${escapeAttr(p.verificationUriComplete)}" target="_blank" rel="noopener noreferrer">
          ${EXT_LINK_SVG}<span>${escapeHtml(t("acctOpenAuthBtn"))}</span>
        </a>
        <div class="ob-poll-row">
          <span class="acct-poll-status">
            <span class="acct-poll-dot" aria-hidden="true"></span>
            <span>${escapeHtml(t("acctWaitingApproval"))}</span>
          </span>
        </div>
      </section>
    `;
  }

  _renderOnboardingView() {
    const noticeHtml = this._renderAccountNotice();
    const pushNoticeHtml = this._renderPushNotice();
    const pending = Boolean(this.accountLoginPending);

    return `
      <main id="view-onboarding" class="body body--onboarding">
        <div class="ob-head">
          <h1 class="ob-title">${escapeHtml(t("addEmptyTitle"))}</h1>
          <p class="ob-subtitle">${escapeHtml(t("obSubtitle"))}</p>
        </div>

        ${pushNoticeHtml}

        ${
          pending
            ? `${this._renderAccountPendingCard()}${noticeHtml}`
            : `
          <section class="ob-glass ob-guide-card" aria-label="${escapeAttr(t("addEmptyTitle"))}">
            <div class="ob-guide-row">
              <span class="ob-row-icon" aria-hidden="true">${USER_SVG}</span>
              <div class="ob-guide-copy">
                <h2 class="ob-guide-title">${escapeHtml(t("obAccountTitle"))}</h2>
                <p class="ob-guide-detail">${escapeHtml(t("obAccountDetail"))}</p>
              </div>
            </div>
            <div class="ob-guide-divider" aria-hidden="true"></div>
            <div class="ob-guide-row">
              <span class="ob-row-icon" aria-hidden="true">${QR_SVG}</span>
              <div class="ob-guide-copy">
                <h2 class="ob-guide-title">${escapeHtml(t("obQrTitle"))}</h2>
                <p class="ob-guide-detail">${escapeHtml(t("obQrDetail"))}</p>
              </div>
            </div>
          </section>

          ${noticeHtml}

          <div class="ob-actions">
            <button type="button" class="ob-btn" data-action="acct-start-login" ${this.accountLoginStarting ? "disabled" : ""}>
              ${this.accountLoginStarting ? `<span class="acct-btn-spin" aria-hidden="true">${SPINNER_SM_SVG}</span>` : USER_SVG}
              <span>${escapeHtml(this.accountLoginStarting ? t("acctStarting") : t("obSignInPrimary"))}</span>
            </button>
            <button type="button" class="ob-secondary-btn" data-action="continue-without-account">
              ${escapeHtml(t("obContinueWithoutAccount"))}
            </button>
          </div>
        `
        }

        <div class="ob-trust-row" id="sync-hub">
          <span class="ob-trust-item"><span class="ob-trust-dot" aria-hidden="true"></span>${escapeHtml(t("obTrustNoAccount"))}</span>
          <span class="ob-trust-item"><span class="ob-trust-dot" aria-hidden="true"></span>${escapeHtml(t("obTrustRelay"))}</span>
          <span class="ob-trust-item"><span class="ob-trust-dot" aria-hidden="true"></span>${escapeHtml(t("obTrustLocal"))}</span>
        </div>
      </main>
    `;
  }

  _renderAccountDeviceRow(dev, savedHosts) {
    const kind = classifyAccountDevice(dev);
    const platform = normalizeRemotePlatform(dev.platform) || "unknown";
    const platformLabel =
      platform === "mac"
        ? t("acctPlatformMac")
        : platform === "windows"
          ? t("acctPlatformWin")
          : platform === "linux"
            ? t("acctPlatformLinux")
            : t("acctPlatformOther");
    const isPairing = this.pairingDeviceId === dev.deviceId;
    const currentUserId = this.accountClient.getSession()?.user?.id || "";
    const { fingerprintMatch } = findMatchingSavedHostForDevice(savedHosts, dev, currentUserId);

    const routeLabel =
      kind === "relay"
        ? dev.relayUrl && !isOfficialRelayUrl(dev.relayUrl)
          ? `${t("selfHostedBadge")} · ${formatRelayHost(dev.relayUrl)}`
          : t("acctBadgeRelay")
        : kind === "direct"
          ? t("acctBadgeLan")
          : "";

    const metaParts = [platformLabel, routeLabel].filter(Boolean);
    const connectable = kind === "relay" || kind === "direct";

    const actionHtml = isPairing
      ? `
        <span class="acct-pairing-pill">
          <span class="acct-btn-spin" aria-hidden="true">${SPINNER_SM_SVG}</span>
          <span>${escapeHtml(t("acctPairing"))}</span>
        </span>
        <button type="button" class="acct-cancel-pair" data-action="acct-cancel-pair" aria-label="${escapeAttr(t("btnCancel"))}">${CLOSE_SM_SVG}</button>
      `
      : connectable
        ? `<span class="acct-row-arrow${fingerprintMatch ? " is-cached" : ""}" aria-hidden="true">${ARROW_RIGHT_SVG}</span>`
        : "";

    return `
      <div class="acct-dev-row acct-dev-row--${connectable ? "relay" : "lan-only"}${isPairing ? " is-pairing" : ""}" role="listitem" tabindex="0" data-acct-device="${escapeAttr(dev.deviceId)}">
        <span class="acct-dev-os-wrap">
          <span class="acct-dev-os" aria-hidden="true">${osIconSvg(platform)}</span>
        </span>
        <span class="acct-dev-main">
          <span class="acct-dev-name">${escapeHtml(dev.name || dev.deviceId)}</span>
          <span class="acct-dev-meta tnum">${escapeHtml(metaParts.join(" · "))}</span>
        </span>
        <span class="acct-dev-right">${actionHtml}</span>
      </div>
    `;
  }

  _renderSignedInHostsView(hosts) {
    const session = this.accountClient.getSession();
    const user = session.user;
    const initial = (user.displayName || user.email || "U").trim().slice(0, 1).toUpperCase();
    const avatarHtml = user.avatarUrl
      ? `<img class="acct-avatar-img" src="${escapeAttr(user.avatarUrl)}" alt="" referrerpolicy="no-referrer" />`
      : `<span class="acct-avatar-fallback" aria-hidden="true">${escapeHtml(initial)}</span>`;
    const noticeHtml = this._renderAccountNotice();

    const accountDevices = this.accountDevices;
    const localOnlyHosts = hosts.filter(
      (host) =>
        !accountDevices.some((dev) =>
          Boolean(findMatchingSavedHostForDevice([host], dev, user.id).host),
        ),
    );
    const hasAnyComputer = accountDevices.length > 0 || localOnlyHosts.length > 0;

    const accountBarHtml = `
      <section class="ob-glass ob-account-bar" aria-label="${escapeAttr(t("acctDevicesTitle"))}">
        <div class="acct-user">
          <span class="acct-avatar">${avatarHtml}</span>
          <div class="acct-user-copy">
            <span class="acct-user-name">${escapeHtml(user.displayName)}</span>
            ${user.email ? `<span class="acct-user-email">${escapeHtml(user.email)}</span>` : ""}
          </div>
        </div>
        <div class="acct-bar-actions">
          <button type="button" class="icon-action acct-refresh-btn${this.accountDevicesLoading ? " is-spinning" : ""}" data-action="acct-refresh-devices" aria-label="${escapeAttr(t("acctRefreshAria"))}" title="${escapeAttr(t("acctRefreshAria"))}" ${this.accountDevicesLoading ? "disabled" : ""}>${RETRY_SVG}</button>
          <button type="button" class="btn btn--ghost acct-signout-btn" data-action="acct-sign-out">${escapeHtml(t("acctSignOutBtn"))}</button>
        </div>
      </section>
    `;

    let contentHtml = "";
    if (this.accountDevicesLoading && !this.accountDevicesLoadedOnce && !hasAnyComputer) {
      contentHtml = `
        <section class="ob-glass ob-empty-card">
          <div class="acct-empty-state">
            <span class="acct-btn-spin" aria-hidden="true">${SPINNER_SM_SVG}</span>
            <span>${escapeHtml(t("acctLoadingDevices"))}</span>
          </div>
          <button type="button" class="ob-secondary-btn" data-action="toggle-manual">
            ${escapeHtml(t("obManualFallback"))}
          </button>
        </section>
      `;
    } else if (!hasAnyComputer) {
      contentHtml = `
        <section class="ob-glass ob-empty-card">
          <h1 class="ob-empty-title">${escapeHtml(t("obEmptySignedInTitle"))}</h1>
          <p class="ob-empty-desc">${escapeHtml(t("obEmptySignedInDesc"))}</p>
          ${this.accountDevicesError ? `<p class="ob-empty-err">${escapeHtml(this.accountDevicesError)}</p>` : ""}
          <button type="button" class="ob-btn" data-action="acct-refresh-devices" ${this.accountDevicesLoading ? "disabled" : ""}>
            ${this.accountDevicesLoading ? `<span class="acct-btn-spin" aria-hidden="true">${SPINNER_SM_SVG}</span>` : RETRY_SVG}
            <span>${escapeHtml(t("obRefreshDevicesBtn"))}</span>
          </button>
          <button type="button" class="ob-secondary-btn" data-action="toggle-manual">
            ${escapeHtml(t("obManualFallback"))}
          </button>
        </section>
      `;
    } else {
      let addActionPlaced = false;
      const renderSectionHeader = (title, count) => {
        const addBtn = !addActionPlaced
          ? `<button type="button" class="acct-add-link" data-action="toggle-manual">${PLUS_SVG}<span>${escapeHtml(t("btnAddHost"))}</span></button>`
          : "";
        addActionPlaced = true;
        return `
          <div class="ob-section-head">
            <div class="acct-devices-head-left">
              <span class="ob-section-title">${escapeHtml(title)}</span>
              <span class="acct-devices-count tnum">${count}</span>
            </div>
            ${addBtn}
          </div>
        `;
      };

      const sections = [];
      if (accountDevices.length > 0) {
        sections.push(`
          <div class="ob-section">
            ${renderSectionHeader(t("acctDevicesTitle"), accountDevices.length)}
            <section class="ob-glass ob-group-card">
              <div class="acct-dev-list" role="list">
                ${accountDevices.map((dev) => this._renderAccountDeviceRow(dev, hosts)).join("")}
              </div>
            </section>
          </div>
        `);
      }

      if (localOnlyHosts.length > 0) {
        const localRows = localOnlyHosts
          .map((host) => {
            const idx = hosts.indexOf(host);
            const key = hostProfileKey(host);
            const isEditing = this.editingHostKey === key;
            const isConfirmDelete = this.confirmDeleteKey === key;
            const name = host.label || shortHostLabel(host.hostId);
            const official = isOfficialTrustProfile(host);
            const relayHost = official ? "" : formatRelayHost(host.relayUrl);
            const platform = inferHostPlatform(host);
            const seen = host.lastConnectedAt
              ? formatRelativeTime(host.lastConnectedAt)
              : t("neverConnected");
            const routeMeta = official
              ? t("officialBadge")
              : relayHost
                ? `${t("selfHostedBadge")} · ${relayHost}`
                : t("selfHostedBadge");
            const meta = [routeMeta, seen, shortHostId(host.hostId)].filter(Boolean).join(" · ");

            if (isEditing) {
              return `
                <div class="acct-dev-row acct-dev-row--local is-editing" role="listitem" tabindex="-1" data-host-card data-idx="${idx}" data-editing="true" data-confirm-delete="false">
                  <span class="acct-dev-os-wrap">
                    <span class="acct-dev-os" aria-hidden="true">${osIconSvg(platform)}</span>
                  </span>
                  <form class="rename-form acct-rename-form" data-rename-form data-idx="${idx}">
                    <input type="text" class="rename-input" data-rename-input value="${escapeAttr(this.editingDraft)}" maxlength="64" aria-label="${escapeAttr(t("renameAria"))}" ${NO_AUTO} />
                    <button type="submit" class="icon-action icon-action--save" aria-label="${escapeAttr(t("renameSaveAria"))}" title="${escapeAttr(t("renameSaveAria"))}">${CHECK_SVG}</button>
                    <button type="button" class="icon-action" data-action="cancel-rename" aria-label="${escapeAttr(t("renameCancelAria"))}" title="${escapeAttr(t("renameCancelAria"))}">${CLOSE_SM_SVG}</button>
                  </form>
                </div>
              `;
            }

            if (isConfirmDelete) {
              return `
                <div class="acct-dev-row acct-dev-row--local is-confirm-delete" role="listitem" tabindex="-1" data-host-card data-idx="${idx}" data-editing="false" data-confirm-delete="true">
                  <span class="acct-dev-os-wrap">
                    <span class="acct-dev-os" aria-hidden="true">${osIconSvg(platform)}</span>
                  </span>
                  <span class="acct-dev-main">
                    <span class="acct-dev-name">${escapeHtml(name)}</span>
                    <span class="acct-dev-meta tnum" title="${escapeAttr(meta)}">${escapeHtml(meta)}</span>
                  </span>
                  <span class="acct-dev-right">
                    <button type="button" class="icon-action icon-action--delete is-active" data-action="cancel-delete" data-idx="${idx}" aria-label="${escapeAttr(t("deleteAria"))}" title="${escapeAttr(t("deleteAria"))}">${TRASH_SVG}</button>
                  </span>
                  <div class="delete-confirm-bar acct-delete-confirm" data-delete-confirm>
                    <span class="delete-confirm-msg">${escapeHtml(t("deleteConfirmMsg"))}</span>
                    <span class="delete-confirm-actions">
                      <button type="button" class="confirm-btn confirm-btn--danger" data-action="confirm-delete" data-idx="${idx}">${escapeHtml(t("btnConfirm"))}</button>
                      <button type="button" class="confirm-btn confirm-btn--cancel" data-action="cancel-delete">${escapeHtml(t("btnCancel"))}</button>
                    </span>
                  </div>
                </div>
              `;
            }

            return `
              <div class="acct-dev-row acct-dev-row--relay acct-dev-row--local" role="listitem" tabindex="0" data-host-card data-idx="${idx}" data-editing="false" data-confirm-delete="false">
                <span class="acct-dev-os-wrap">
                  <span class="acct-dev-os" aria-hidden="true">${osIconSvg(platform)}</span>
                </span>
                <span class="acct-dev-main">
                  <span class="acct-dev-name">${escapeHtml(name)}</span>
                  <span class="acct-dev-meta tnum" title="${escapeAttr(meta)}">${escapeHtml(meta)}</span>
                </span>
                <span class="acct-dev-right">
                  <button type="button" class="icon-action acct-local-action" data-action="start-rename" data-idx="${idx}" aria-label="${escapeAttr(t("renameAria"))}" title="${escapeAttr(t("renameAria"))}">${PENCIL_SVG}</button>
                  <button type="button" class="icon-action icon-action--delete acct-local-action" data-action="prompt-delete" data-idx="${idx}" aria-label="${escapeAttr(t("deleteAria"))}" title="${escapeAttr(t("deleteAria"))}">${TRASH_SVG}</button>
                  <span class="acct-row-arrow is-cached" aria-hidden="true">${ARROW_RIGHT_SVG}</span>
                </span>
              </div>
            `;
          })
          .join("");
        const clearAllHtml =
          localOnlyHosts.length >= 2
            ? this.confirmClearAll
              ? `
                <div class="clear-all-confirm" data-clear-all-confirm>
                  <span>${escapeHtml(t("clearAllConfirmMsg", { n: hosts.length }))}</span>
                  <button type="button" class="confirm-btn confirm-btn--danger" data-action="confirm-clear-all">${escapeHtml(t("clearAllConfirmBtn"))}</button>
                  <button type="button" class="confirm-btn confirm-btn--cancel" data-action="cancel-clear-all">${escapeHtml(t("btnCancel"))}</button>
                </div>
              `
              : `
                <button type="button" class="foot-clear-btn" data-action="prompt-clear-all">${escapeHtml(t("clearAllBtn"))}</button>
              `
            : "";
        sections.push(`
          <div class="ob-section">
            ${renderSectionHeader(t("obSectionLocal"), localOnlyHosts.length)}
            <section class="ob-glass ob-group-card">
              <div class="acct-dev-list" role="list">${localRows}</div>
            </section>
            ${clearAllHtml ? `<div class="ob-section-foot">${clearAllHtml}</div>` : ""}
          </div>
        `);
      }

      contentHtml = sections.join("");
    }

    return `
      <main id="view-hosts" class="body body--narrow body--signed-in">
        ${accountBarHtml}
        ${this._renderPushNotice()}
        ${noticeHtml}
        ${
          this.accountDevicesError && hasAnyComputer
            ? `<div class="acct-notice acct-notice--warn" role="status">${ALERT_SM_SVG}<span class="acct-notice-text">${escapeHtml(this.accountDevicesError)}</span></div>`
            : ""
        }
        ${contentHtml}
        ${this._renderE2eeHub(true)}
      </main>
    `;
  }

  _renderAccountSection() {
    const session = this.accountClient.getSession();
    const noticeHtml = this._renderAccountNotice();

    if (!session) {
      if (this.accountLoginPending) {
        return this._renderAccountPendingCard();
      }

      return `
        <section class="ob-glass acct-strip acct-card--signed-out">
          <div class="acct-strip-main">
            <span class="acct-strip-icon" aria-hidden="true">${USER_SVG}</span>
            <span class="acct-strip-text">${escapeHtml(t("acctBannerTitle"))}</span>
          </div>
          <button type="button" class="acct-strip-btn" data-action="acct-start-login" ${this.accountLoginStarting ? "disabled" : ""}>
            ${this.accountLoginStarting ? `<span class="acct-btn-spin" aria-hidden="true">${SPINNER_SM_SVG}</span>` : ""}
            <span>${escapeHtml(this.accountLoginStarting ? t("acctStarting") : t("acctSignInBtn"))}</span>
          </button>
          ${noticeHtml}
        </section>
      `;
    }

    return "";
  }

  _renderLangToggle() {
    return `
      <div class="lang-toggle" role="group" aria-label="${escapeAttr(t("langToggleAria"))}">
        <button type="button" class="lang-option" data-action="set-lang" data-lang="zh" data-active="${currentLang === "zh"}" aria-pressed="${currentLang === "zh"}">中文</button>
        <button type="button" class="lang-option" data-action="set-lang" data-lang="en" data-active="${currentLang === "en"}" aria-pressed="${currentLang === "en"}">EN</button>
      </div>
    `;
  }

  _renderE2eeHub(spaced = false) {
    return `
      <div class="hub-row${spaced ? " hub-row--spaced" : ""}">
        <div class="sync-hub" id="sync-hub">
          <span class="hub-core-dot" aria-hidden="true"></span>
          <span class="hub-label">${escapeHtml(t("hubLabel"))}</span>
          <span class="hub-sep" aria-hidden="true"></span>
          <span class="hub-sub">${escapeHtml(t("hubSub"))}</span>
        </div>
      </div>
    `;
  }

  _renderEphemeralToggle() {
    const checked = Boolean(this.formState.ephemeral);
    return `
      <label class="ephemeral-row${checked ? " is-checked" : ""}" data-ephemeral-row>
        <input type="checkbox" name="ephemeral" class="ephemeral-check" ${checked ? "checked" : ""} />
        <span class="ephemeral-copy">
          <span class="ephemeral-title">${escapeHtml(t("ephemeralLabel"))}</span>
          <span class="ephemeral-hint">${escapeHtml(t("ephemeralHint"))}</span>
        </span>
      </label>
    `;
  }

  render() {
    if (!this.root) return;
    if (document.documentElement) {
      document.documentElement.lang = currentLang === "zh" ? "zh-CN" : "en";
    }
    if (typeof document !== "undefined" && "title" in document) {
      document.title = t("pageTitle");
    }

    if (this.view.kind === "connecting") {
      this._stopBeams();
      this.root.innerHTML = this._renderConnectingView();
      this._wireEvents();
      return;
    }

    if (this.view.kind !== "hosts") {
      this._stopBeams();
      this.root.innerHTML = this._renderStatusView();
      this._wireEvents();
      return;
    }

    const hosts = loadSavedHosts();
    const isSignedIn = this.accountClient.isSignedIn();
    const wantsManualAdd = this.showManualForm || this.qrScannerOpen || this.parsedFromLink;
    const isSignedInHosts = isSignedIn && !wantsManualAdd;
    const isSavedHostsList = !isSignedIn && hosts.length > 0 && !wantsManualAdd;
    const isOnboarding = !isSignedIn && hosts.length === 0 && !wantsManualAdd;
    const immersiveView =
      isSignedInHosts || isSavedHostsList ? "hosts" : isOnboarding ? "onboarding" : "add";
    const stageHtml = isSignedInHosts
      ? this._renderSignedInHostsView(hosts)
      : isSavedHostsList
        ? this._renderHostsList(hosts)
        : isOnboarding
          ? this._renderOnboardingView()
          : this._renderAddView(hosts);

    const existingImmersive = this.root.querySelector?.("[data-immersive-shell]");
    const existingStageSlot = existingImmersive?.querySelector?.("[data-stage-slot]");
    if (existingImmersive && existingStageSlot) {
      existingImmersive.setAttribute("data-view", immersiveView);
      const topLangSlot = existingImmersive.querySelector?.("[data-top-lang-slot]");
      if (topLangSlot) {
        topLangSlot.innerHTML = this._renderLangToggle();
      }
      existingStageSlot.innerHTML = stageHtml;
    } else {
      this.root.innerHTML = `
        <div class="immersive-shell" data-immersive-shell data-view="${immersiveView}">
          <div class="hero">
            <img class="hero-img hero-img--day" src="/cove-otter-day.webp" alt="" decoding="async" />
            <img class="hero-img hero-img--night" src="/cove-otter-night.webp" alt="" decoding="async" />
            <div class="hero-melt"></div>
            <header class="top-bar">
              <div class="brand-pill">
                <span class="brand-icon" aria-hidden="true">${OTTER_SVG}</span>
                <span>CodexHost</span>
              </div>
              <div data-top-lang-slot>${this._renderLangToggle()}</div>
            </header>
          </div>
          <div class="shell-stage-slot" data-stage-slot>${stageHtml}</div>
        </div>
      `;
    }

    this._wireEvents();
    if (isSavedHostsList) {
      this._startBeams();
    } else {
      this._stopBeams();
    }
  }

  _renderConnectingView() {
    const profile = this.activeProfile;
    const step = this.view.step;
    const official = isOfficialTrustProfile(profile);
    const relayHost = formatRelayHost(profile?.relayUrl || OFFICIAL_RELAY_URL);
    const hostName = profile?.label || shortHostLabel(profile?.hostId);
    const versionSuffix = step === "load" && this.view.version ? ` v${this.view.version}` : "";
    const stageText =
      step === "handshake"
        ? t("loadingStageHandshake")
        : step === "load"
          ? `${t("loadingStageLoad")}${versionSuffix}`
          : t("loadingStageRelay");
    const routeLabel = official ? t("officialBadge") : `${t("selfHostedBadge")} · ${relayHost}`;
    const routeSuffix = profile?.ephemeral ? ` · ${t("ephemeralBadge")}` : "";

    return `
      <main class="connecting-stage">
        <section class="loading-card" data-status="connecting" aria-live="polite">
          <div class="loading-lang-corner">${this._renderLangToggle()}</div>
          <div class="loading-emblem" aria-hidden="true">${OTTER_SVG}</div>
          <h1 class="loading-title">${escapeHtml(t("loadingTitle"))}</h1>
          <p class="loading-description tnum">${escapeHtml(t("loadingDesc", { host: hostName, stage: stageText }))}</p>
          <div class="loading-route-chip">
            <span class="loading-route-dot" aria-hidden="true"></span>
            <span class="mono">${escapeHtml(routeLabel + routeSuffix)}</span>
          </div>
          <div class="loading-bar" role="progressbar" aria-label="${escapeAttr(t("loadingTitle"))}"></div>
          <div class="loading-actions">
            <button type="button" class="btn btn--secondary" data-action="switch-host">
              ${SWITCH_SVG}<span>${escapeHtml(t("btnSwitchHost"))}</span>
            </button>
            <button type="button" class="btn btn--ghost" data-action="switch-host">
              <span>${escapeHtml(t("btnCancel"))}</span>
            </button>
          </div>
        </section>
      </main>
    `;
  }

  _renderStatusView() {
    const profile = this.activeProfile;
    const { kind, reason } = this.view;
    const isAuth = kind === "auth-error";
    const key = isAuth
      ? "auth"
      : reason === "sw-unsupported"
        ? "noSw"
        : kind === "offline"
          ? "offline"
          : kind === "draining"
            ? "draining"
            : reason === "daily_quota_exceeded"
              ? "dailyQuota"
              : reason === "too-many"
                ? "tooMany"
                : kind === "reconnecting"
                  ? "reconnecting"
                  : "error";

    const [titleKey, badgeKey, baseCode, recKey] = STATUS_SPECS[key];
    const diagCode = key === "error" && reason === "boot-failed" ? "SHELL_BOOT_ERROR" : baseCode;
    const desc = isAuth
      ? profile?._stagedCredential
        ? t("statusStagedAuthDesc")
        : t("statusAuthDesc")
      : this._statusDescText();
    const isErrTone = isAuth || (kind === "error" && reason !== "daily_quota_exceeded");
    const hostName = profile?.label || shortHostLabel(profile?.hostId);
    const official = isOfficialTrustProfile(profile);
    const relayDisplay = official ? t("officialBadge") : formatRelayHost(profile?.relayUrl || "");
    const hostIdText = truncateHostId(profile?.hostId || "");

    const rows = [
      [t("diagComputer"), escapeHtml(hostName)],
      [
        t("diagRelay"),
        official
          ? escapeHtml(relayDisplay)
          : `<span class="mono">${escapeHtml(relayDisplay || "—")}</span>`,
      ],
      ...(hostIdText
        ? [[t("diagHostId"), `<span class="mono">${escapeHtml(hostIdText)}</span>`]]
        : []),
      [t("diagStatus"), `<span class="mono">${escapeHtml(diagCode)}</span>`],
    ];

    return `
      <main class="connecting-stage">
        <section class="loading-card status-card" aria-live="polite">
          <div class="loading-lang-corner">${this._renderLangToggle()}</div>
          <div class="status-head">
            <div class="status-head-main">
              <span class="icon-tile ${isErrTone ? "icon-tile--error" : "icon-tile--warn"}" aria-hidden="true">${ALERT_SM_SVG}</span>
              <div class="status-title-col">
                <div class="status-title-row">
                  <h1 class="status-title">${escapeHtml(t(titleKey))}</h1>
                  <span class="status-badge ${isErrTone ? "status-badge--err" : "status-badge--warn"}">
                    <span class="sdot ${isErrTone ? "sdot--err" : "sdot--warn"}" aria-hidden="true"></span>
                    <span>${escapeHtml(t(badgeKey))}</span>
                  </span>
                </div>
                <p class="status-desc tnum" data-retry-desc>${escapeHtml(desc)}</p>
              </div>
            </div>
          </div>

          <div class="summary-grid">
            ${rows
              .map(
                ([k, v]) =>
                  `<div class="summary-row"><span class="summary-key">${escapeHtml(k)}</span><span class="summary-val">${v}</span></div>`,
              )
              .join("")}
          </div>

          <div class="rec-box">
            <p class="rec-title">${escapeHtml(t("recoveryTitle"))}</p>
            <ul class="rec-list">
              ${t(recKey)
                .split("|")
                .map(
                  (line) =>
                    `<li><span class="rec-dot" aria-hidden="true"></span><span>${escapeHtml(line)}</span></li>`,
                )
                .join("")}
            </ul>
          </div>

          <div class="status-actions">
            ${!isAuth ? `<button type="button" class="btn btn--primary" data-action="retry-now">${RETRY_SVG}<span>${escapeHtml(t("btnRetryNow"))}</span></button>` : ""}
            <button type="button" class="btn ${isAuth ? "btn--primary" : "btn--secondary"}" data-action="switch-host">${escapeHtml(t("btnSwitchHost"))}</button>
          </div>
        </section>
      </main>
    `;
  }

  _renderHostsList(hosts) {
    const isSignedInWithDevices = this.accountClient.isSignedIn() && this.accountDevices.length > 0;
    const visibleHosts = isSignedInWithDevices
      ? hosts.filter(
          (host) =>
            !this.accountDevices.some((dev) =>
              Boolean(findMatchingSavedHostForDevice([host], dev).host),
            ),
        )
      : hosts;

    if (isSignedInWithDevices && visibleHosts.length === 0) {
      return `
        <main id="view-hosts" class="body body--narrow">
          ${this._renderPushNotice()}
          ${this._renderAccountSection()}
          ${this._renderE2eeHub(true)}
        </main>
      `;
    }

    const countMode = visibleHosts.length === 1 ? "1" : visibleHosts.length === 2 ? "2" : "many";
    const bodyMod =
      visibleHosts.length === 1
        ? " body--hosts-1"
        : visibleHosts.length === 2
          ? " body--hosts-2"
          : visibleHosts.length === 4
            ? " body--hosts-4"
            : "";

    const cardsHtml = visibleHosts
      .map((host) => {
        const idx = hosts.indexOf(host);
        const key = hostProfileKey(host);
        const isEditing = this.editingHostKey === key;
        const isConfirmDelete = this.confirmDeleteKey === key;
        const name = host.label || shortHostLabel(host.hostId);
        const official = isOfficialTrustProfile(host);
        const relayHost = formatRelayHost(host.relayUrl);
        const seen = host.lastConnectedAt
          ? formatRelativeTime(host.lastConnectedAt)
          : t("neverConnected");
        const platform = inferHostPlatform(host);

        const headHtml = isEditing
          ? `
            <form class="rename-form" data-rename-form data-idx="${idx}">
              <input type="text" class="rename-input" data-rename-input value="${escapeAttr(this.editingDraft)}" maxlength="64" aria-label="${escapeAttr(t("renameAria"))}" ${NO_AUTO} />
              <button type="submit" class="icon-action icon-action--save" aria-label="${escapeAttr(t("renameSaveAria"))}" title="${escapeAttr(t("renameSaveAria"))}">${CHECK_SVG}</button>
              <button type="button" class="icon-action" data-action="cancel-rename" aria-label="${escapeAttr(t("renameCancelAria"))}" title="${escapeAttr(t("renameCancelAria"))}">${CLOSE_SM_SVG}</button>
            </form>
          `
          : `
            <h2 class="c-card-title">${escapeHtml(name)}</h2>
            <button type="button" class="icon-action icon-action--rename" data-action="start-rename" data-idx="${idx}" aria-label="${escapeAttr(t("renameAria"))}" title="${escapeAttr(t("renameAria"))}">${PENCIL_SVG}</button>
          `;

        const routeBadge = official
          ? `<span class="c-card-tag c-card-tag--accent">${escapeHtml(t("officialBadge"))}</span>`
          : `<span class="c-card-tag">${LOCK_SM_SVG}<span>${escapeHtml(t("selfHostedBadge"))}</span></span>`;

        const footerHtml = isConfirmDelete
          ? `
            <div class="delete-confirm-bar" data-delete-confirm>
              <span class="delete-confirm-msg">${escapeHtml(t("deleteConfirmMsg"))}</span>
              <span class="delete-confirm-actions">
                <button type="button" class="confirm-btn confirm-btn--danger" data-action="confirm-delete" data-idx="${idx}">${escapeHtml(t("btnConfirm"))}</button>
                <button type="button" class="confirm-btn confirm-btn--cancel" data-action="cancel-delete">${escapeHtml(t("btnCancel"))}</button>
              </span>
            </div>
          `
          : `
            <div class="c-card-meta">
              <span class="meta-left tnum">${CLOCK_SVG}<span>${escapeHtml(seen)}</span></span>
              <span class="meta-id mono">${escapeHtml(shortHostId(host.hostId))}</span>
            </div>
          `;

        return `
          <div class="c-card" role="listitem" tabindex="${isEditing || isConfirmDelete ? "-1" : "0"}" data-host-card data-idx="${idx}" data-editing="${isEditing}" data-confirm-delete="${isConfirmDelete}">
            <div class="c-card-top">
              <span class="icon-tile icon-tile--os icon-tile--os-${platform}" data-os="${platform}" aria-hidden="true">${osIconSvg(platform)}</span>
              <span class="c-card-top-r">
                <button type="button" class="icon-action icon-action--delete${isConfirmDelete ? " is-active" : ""}" data-action="${isConfirmDelete ? "cancel-delete" : "prompt-delete"}" data-idx="${idx}" aria-label="${escapeAttr(t("deleteAria"))}" title="${escapeAttr(t("deleteAria"))}">${TRASH_SVG}</button>
                ${isConfirmDelete ? "" : `<span aria-hidden="true">${ARROW_RIGHT_SVG}</span>`}
              </span>
            </div>
            <div class="c-card-head">${headHtml}</div>
            <div class="route-row">
              ${routeBadge}
              ${official ? "" : `<span class="route-addr mono">${escapeHtml(relayHost)}</span>`}
            </div>
            ${footerHtml}
          </div>
        `;
      })
      .join("");

    const clearAllHtml =
      visibleHosts.length >= 2
        ? this.confirmClearAll
          ? `
            <div class="clear-all-confirm" data-clear-all-confirm>
              <span>${escapeHtml(t("clearAllConfirmMsg", { n: visibleHosts.length }))}</span>
              <button type="button" class="confirm-btn confirm-btn--danger" data-action="confirm-clear-all">${escapeHtml(t("clearAllConfirmBtn"))}</button>
              <button type="button" class="confirm-btn confirm-btn--cancel" data-action="cancel-clear-all">${escapeHtml(t("btnCancel"))}</button>
            </div>
          `
          : `
            <button type="button" class="foot-clear-btn" data-action="prompt-clear-all">${escapeHtml(t("clearAllBtn"))}</button>
          `
        : "";

    return `
      <main id="view-hosts" class="body${bodyMod}">
        ${this._renderPushNotice()}
        ${this._renderAccountSection()}
        <div class="stage-header">
          <div class="stage-title-group">
            <h1 id="hosts-heading" class="heading">${escapeHtml(t("hostsTitle"))}</h1>
            <span class="heading-count tnum">${visibleHosts.length}</span>
          </div>
          ${
            isSignedInWithDevices
              ? ""
              : `<button type="button" class="btn btn--primary" data-action="toggle-manual">
            ${PLUS_SVG}<span>${escapeHtml(t("btnAddHost"))}</span>
          </button>`
          }
        </div>

        <div class="sync-zone">
          <div id="hosts-grid" class="cards-grid" data-count="${countMode}" role="list" aria-labelledby="hosts-heading">${cardsHtml}</div>

          <div id="beam-band" class="beam-band" aria-hidden="true">
            <svg id="beam-svg">
              <defs>
                <linearGradient id="bg-0" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stop-color="var(--accent)" stop-opacity="0" />
                  <stop offset="48%" stop-color="var(--accent)" stop-opacity="0.92" />
                  <stop offset="82%" stop-color="var(--accent-bright)" stop-opacity="1" />
                  <stop offset="100%" stop-color="var(--accent-bright)" stop-opacity="0" />
                </linearGradient>
                <linearGradient id="bg-1" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stop-color="var(--accent)" stop-opacity="0" />
                  <stop offset="48%" stop-color="var(--accent)" stop-opacity="0.92" />
                  <stop offset="82%" stop-color="var(--accent-bright)" stop-opacity="1" />
                  <stop offset="100%" stop-color="var(--accent-bright)" stop-opacity="0" />
                </linearGradient>
                <linearGradient id="bg-2" gradientUnits="userSpaceOnUse">
                  <stop offset="0%" stop-color="var(--accent)" stop-opacity="0" />
                  <stop offset="48%" stop-color="var(--accent)" stop-opacity="0.92" />
                  <stop offset="82%" stop-color="var(--accent-bright)" stop-opacity="1" />
                  <stop offset="100%" stop-color="var(--accent-bright)" stop-opacity="0" />
                </linearGradient>
              </defs>
              <path class="b-track" id="bt-0" />
              <path class="b-track" id="bt-1" />
              <path class="b-track" id="bt-2" />
              <path class="b-hover" id="bh-0" />
              <path class="b-hover" id="bh-1" />
              <path class="b-hover" id="bh-2" />
              <path class="b-glow" id="bgl-0" stroke="url(#bg-0)" />
              <path class="b-core" id="bco-0" stroke="url(#bg-0)" />
              <path class="b-glow" id="bgl-1" stroke="url(#bg-1)" />
              <path class="b-core" id="bco-1" stroke="url(#bg-1)" />
              <path class="b-glow" id="bgl-2" stroke="url(#bg-2)" />
              <path class="b-core" id="bco-2" stroke="url(#bg-2)" />
              <circle class="b-rip" id="br-0" r="3.5" />
              <circle class="b-port" id="bp-0" r="3" />
              <circle class="b-rip" id="br-1" r="3.5" />
              <circle class="b-port" id="bp-1" r="3" />
              <circle class="b-rip" id="br-2" r="3.5" />
              <circle class="b-port" id="bp-2" r="3" />
            </svg>
          </div>

          ${this._renderE2eeHub(false)}
        </div>

        ${clearAllHtml ? `<div class="card-foot">${clearAllHtml}</div>` : ""}
      </main>
    `;
  }

  _renderAddView(hosts) {
    const hasSaved = hosts.length > 0;
    const isSignedIn = this.accountClient.isSignedIn();
    const showBackToHosts = hasSaved || isSignedIn || this.showManualForm;
    const backLabel = hasSaved ? t("backHosts") : t("obBack");
    const isSelfHosted = this.relayMode === "self-hosted";
    const showPin =
      isSelfHosted &&
      (isIpLiteralUrl(this.formState.relayUrl) || Boolean(this.formState.pin.trim()));
    const canSubmit = this._canSubmitManual();
    const showParsedSummary = this.parsedFromLink && !this.editingParsed;
    const submitLabel = this.formState.ephemeral ? t("ephemeralSubmit") : t("manualSubmit");

    const backRowHtml = showBackToHosts
      ? `
        <div class="back-row">
          <button type="button" class="back-btn" data-action="toggle-manual">
            ${BACK_SVG}<span>${escapeHtml(backLabel)}</span>
          </button>
        </div>
      `
      : "";

    const headerHtml = `
      ${backRowHtml}
      <div class="stage-header stage-header--add">
        <h1 class="heading">${escapeHtml(hasSaved ? t("addTitle") : t("addEmptyTitle"))}</h1>
        <p class="subheading">${escapeHtml(t("addSub"))}</p>
      </div>
    `;

    if (this.qrScannerOpen) {
      const isScanning = this.qrStatus === "scanning";
      const isError = this.qrStatus === "error";
      const statusDot = isScanning ? "sdot--ok" : isError ? "sdot--err" : "sdot--warn";
      const statusText = isScanning
        ? t("qrStatusScanning")
        : isError
          ? t("qrStatusError")
          : t("qrStatusStarting");

      return `
        <main id="view-add" class="body body--narrow">
          ${headerHtml}
          <section class="panel-card qr-scanner" aria-label="${escapeAttr(t("qrTitle"))}">
            <div class="qr-head">
              <div class="qr-head-left">
                <h2 class="qr-title">${escapeHtml(t("qrTitle"))}</h2>
                <span class="qr-status-pill">
                  <span class="sdot ${statusDot}" aria-hidden="true"></span>
                  <span>${escapeHtml(statusText)}</span>
                </span>
              </div>
              <button type="button" class="icon-action" data-action="close-qr-scanner" aria-label="${escapeAttr(t("btnClose"))}" title="${escapeAttr(t("btnClose"))}">${CLOSE_SVG}</button>
            </div>

            <div class="qr-stage">
              <video class="qr-video" data-qr-video playsinline muted autoplay ${isScanning ? "" : "hidden"}></video>
              ${
                isScanning
                  ? `
                <div class="qr-reticle-wrap" aria-hidden="true">
                  <div class="qr-reticle">
                    <span class="qr-corner tl"></span>
                    <span class="qr-corner tr"></span>
                    <span class="qr-corner bl"></span>
                    <span class="qr-corner br"></span>
                    <span class="qr-scanline"></span>
                  </div>
                </div>
              `
                  : isError
                    ? `
                <div class="qr-placeholder">
                  <span class="qr-placeholder-ico" aria-hidden="true">${CAM_OFF_SVG}</span>
                  <p class="qr-placeholder-txt">${escapeHtml(this.qrError || t("qrCameraUnavailable"))}</p>
                </div>
              `
                    : `
                <div class="qr-placeholder">
                  <span aria-hidden="true">${SPINNER_SVG}</span>
                  <p class="qr-placeholder-txt">${escapeHtml(t("qrStatusStarting"))}</p>
                </div>
              `
              }
            </div>

            <p class="qr-hint">${escapeHtml(t("qrHint"))}</p>

            <div class="feedback-banner feedback-banner--error" role="alert" data-qr-inline-err ${this.formError ? "" : "hidden"}>
              ${ALERT_SM_SVG}<span data-qr-inline-err-text>${escapeHtml(this.formError)}</span>
            </div>

            <input type="file" accept="image/*" hidden data-qr-file />

            <div class="qr-foot">
              <button type="button" class="btn ${isError ? "btn--primary" : "btn--secondary"}" data-action="pick-qr-image">
                ${IMAGE_SM_SVG}<span>${escapeHtml(t("qrChooseImage"))}</span>
              </button>
              <button type="button" class="btn btn--ghost" data-action="close-qr-scanner">${escapeHtml(t("qrBackToPaste"))}</button>
            </div>
          </section>
          ${this._renderE2eeHub(true)}
        </main>
      `;
    }

    if (showParsedSummary) {
      const effectiveRelay = this._resolveEffectiveFormRelayUrl();
      const relayHost = formatRelayHost(effectiveRelay);
      const hasPin = Boolean(this.formState.pin.trim());
      const routeText = !isSelfHosted
        ? t("officialBadge")
        : `${t("selfHostedBadge")} · ${relayHost}`;
      const existingHost = hosts.find((h) =>
        matchesHostIdentity(h, {
          hostId: this.formState.hostId,
          relayUrl: effectiveRelay,
          pin: this.formState.pin,
          trustDomain: this.relayMode,
        }),
      );
      const displayName =
        this.formState.label || existingHost?.label || shortHostLabel(this.formState.hostId);
      const keyDisplay = this.showKey ? this.formState.key : maskAccessKey(this.formState.key);

      return `
        <main id="view-add" class="body body--narrow">
          ${headerHtml}
          <form class="add-form" data-manual-form>
            <section class="panel-card confirm-stage" aria-label="${escapeAttr(t("parsedBanner"))}">
              <div class="parsed-banner" role="status">
                <span class="parsed-banner-left">
                  ${CHECK_CIRCLE_SVG}<span>${escapeHtml(t("parsedBanner"))}</span>
                </span>
                <button type="button" class="parsed-reset" data-action="repaste-link">${escapeHtml(t("parsedReset"))}</button>
              </div>

              <div>
                <div class="field-label-row">
                  <label for="ch-parsed-label" class="field-label">${escapeHtml(t("nameLabel"))}</label>
                </div>
                <div class="remark-field">
                  <button type="button" class="icon-action" data-action="focus-label" aria-label="${escapeAttr(t("nameLabel"))}">${PENCIL_SVG}</button>
                  <input id="ch-parsed-label" name="label" type="text" value="${escapeAttr(displayName)}" placeholder="${escapeAttr(t("namePlaceholder"))}" autocomplete="off" enterkeyhint="go" />
                </div>
              </div>

              <div class="summary-grid">
                <div class="summary-row">
                  <span class="summary-key">${escapeHtml(t("sumRouteK"))}</span>
                  <span class="summary-val">${escapeHtml(routeText)}</span>
                </div>
                <div class="summary-row">
                  <span class="summary-key">${escapeHtml(t("sumHostK"))}</span>
                  <span class="summary-val mono">${escapeHtml(shortHostId(this.formState.hostId))}</span>
                </div>
                <div class="summary-row">
                  <span class="summary-key">${escapeHtml(t("sumKeyK"))}</span>
                  <span class="summary-val">
                    <span class="mono" data-parsed-key>${escapeHtml(keyDisplay)}</span>
                    <button type="button" class="eye-inline" data-action="toggle-key-visibility" aria-label="${escapeAttr(t("keyLabel"))}" aria-pressed="${this.showKey}">${this.showKey ? EYE_OFF_SVG : EYE_SVG}</button>
                  </span>
                </div>
                ${
                  hasPin
                    ? `
                  <div class="summary-row">
                    <span class="summary-key">${escapeHtml(t("sumPinK"))}</span>
                    <span class="summary-val mono">${escapeHtml(truncateHostId(this.formState.pin.trim()))}</span>
                  </div>
                `
                    : ""
                }
                <div class="summary-row">
                  <span class="summary-key">${escapeHtml(t("sumE2eeK"))}</span>
                  <span class="summary-val">${escapeHtml(t("sumE2eeV"))}</span>
                </div>
              </div>

              ${this._renderEphemeralToggle()}

              <div class="parsed-util">
                <button type="button" class="text-link-btn" data-action="edit-parsed">${escapeHtml(t("parsedEditRaw"))}</button>
              </div>

              ${this.formError ? `<div class="feedback-banner feedback-banner--error" role="alert">${ALERT_SM_SVG}<span>${escapeHtml(this.formError)}</span></div>` : ""}

              <div class="confirm-actions">
                <button type="submit" class="btn btn--primary btn--lg" data-submit-btn>
                  <span data-submit-label>${escapeHtml(submitLabel)}</span>
                </button>
              </div>
            </section>
          </form>
          ${this._renderE2eeHub(true)}
        </main>
      `;
    }

    return `
      <main id="view-add" class="body body--narrow">
        ${headerHtml}
        <form class="add-form" data-manual-form>
          <section class="panel-card">
            <div class="field-label-row">
              <label for="ch-paste" class="field-label">${escapeHtml(t("pasteLinkLabel"))}</label>
            </div>
            <div class="paste-box">
              ${LINK_SVG}
              <input id="ch-paste" name="paste" class="paste-input" type="text" value="${escapeAttr(this.formState.paste)}" placeholder="${escapeAttr(t("pasteLinkPlaceholder"))}" ${NO_AUTO} enterkeyhint="go" />
              <button type="button" class="btn btn--secondary paste-btn" data-action="paste-clipboard">
                ${CLIPBOARD_SVG}<span>${escapeHtml(t("btnPaste"))}</span>
              </button>
            </div>

            <div class="or-divider"><span>${escapeHtml(t("orQr"))}</span></div>

            <div class="qr-grid">
              <button type="button" class="qr-tile" data-action="open-qr-scanner">
                <span class="icon-tile icon-tile--official" aria-hidden="true">${QR_SVG}</span>
                <span class="qr-tile-copy">
                  <span class="qr-tile-title">${escapeHtml(t("btnScanQr"))}</span>
                  <span class="qr-tile-desc">${escapeHtml(t("scanQrDesc"))}</span>
                </span>
              </button>
              <button type="button" class="qr-tile" data-action="pick-qr-image">
                <span class="icon-tile icon-tile--selfhosted" aria-hidden="true">${IMAGE_SVG}</span>
                <span class="qr-tile-copy">
                  <span class="qr-tile-title">${escapeHtml(t("btnUploadQr"))}</span>
                  <span class="qr-tile-desc">${escapeHtml(t("pickQrDesc"))}</span>
                </span>
              </button>
            </div>
            <input type="file" accept="image/*" hidden data-qr-file />

            ${
              !this.manualExpanded && this.formError
                ? `<div class="feedback-banner feedback-banner--error" role="alert">${ALERT_SM_SVG}<span>${escapeHtml(this.formError)}</span></div>`
                : ""
            }
          </section>

          <section class="disclosure-card">
            <button type="button" class="disclosure-trigger" data-action="toggle-manual-fields" aria-expanded="${this.manualExpanded}" aria-controls="ch-manual-section">
              <span class="disclosure-left">
                ${KEY_SVG}<span>${escapeHtml(t("manualToggle"))}</span>
              </span>
              <span class="disclosure-right">
                <span class="default-route-pill">${escapeHtml(t("manualDefaultRoute"))}</span>
                ${CHEVRON_DOWN_SVG}
              </span>
            </button>

            ${
              this.manualExpanded
                ? `
              <div class="disclosure-body" id="ch-manual-section">
                <div class="segmented" role="group" aria-label="${escapeAttr(t("relayModeLabel"))}">
                  <button type="button" class="seg-btn" aria-pressed="${!isSelfHosted}" data-action="set-relay-mode" data-mode="official">${escapeHtml(t("relayOfficialSeg"))}</button>
                  <button type="button" class="seg-btn" aria-pressed="${isSelfHosted}" data-action="set-relay-mode" data-mode="self-hosted">${escapeHtml(t("relaySelfHosted"))}</button>
                </div>

                ${
                  isSelfHosted
                    ? `
                  <div>
                    <div class="field-label-row">
                      <label for="ch-relay-url" class="field-label">${escapeHtml(t("relaySelfLabel"))}</label>
                      <span class="field-hint">${escapeHtml(t("relaySelfHint"))}</span>
                    </div>
                    <input id="ch-relay-url" name="relayUrl" class="text-input mono" type="url" value="${escapeAttr(this.formState.relayUrl)}" placeholder="${escapeAttr(t("relaySelfPlaceholder"))}" ${NO_AUTO} required />
                  </div>
                `
                    : ""
                }

                ${
                  showPin
                    ? `
                  <div class="spki-box">
                    <div class="spki-head">
                      <span>${escapeHtml(t("pinLabel"))}</span>
                      <span class="mono">SHA-256</span>
                    </div>
                    <input id="ch-spki-pin" name="pin" class="text-input mono" type="text" value="${escapeAttr(this.formState.pin)}" placeholder="${escapeAttr(t("pinPlaceholder"))}" ${NO_AUTO} />
                  </div>
                `
                    : ""
                }

                <div class="form-grid-2">
                  <div>
                    <div class="field-label-row">
                      <label for="ch-host-id" class="field-label">${escapeHtml(t("hostLabel"))}</label>
                    </div>
                    <input id="ch-host-id" name="hostId" class="text-input mono" type="text" value="${escapeAttr(this.formState.hostId)}" placeholder="${escapeAttr(t("hostPlaceholder"))}" ${NO_AUTO} required />
                  </div>
                  <div>
                    <div class="field-label-row">
                      <label for="ch-key" class="field-label">${escapeHtml(t("keyLabel"))}</label>
                    </div>
                    <div class="input-wrap">
                      <input id="ch-key" name="key" class="text-input text-input--trail mono" type="${this.showKey ? "text" : "password"}" value="${escapeAttr(this.formState.key)}" placeholder="${escapeAttr(t("keyPlaceholder"))}" ${NO_AUTO} required />
                      <button type="button" class="input-trail-btn" data-action="toggle-key-visibility" aria-label="${escapeAttr(t("keyLabel"))}" aria-pressed="${this.showKey}">${this.showKey ? EYE_OFF_SVG : EYE_SVG}</button>
                    </div>
                  </div>
                </div>

                <div>
                  <div class="field-label-row">
                    <label for="ch-label" class="field-label">${escapeHtml(t("nameOptionalLabel"))}</label>
                  </div>
                  <input id="ch-label" name="label" class="text-input" type="text" value="${escapeAttr(this.formState.label)}" placeholder="${escapeAttr(t("namePlaceholder"))}" autocomplete="off" enterkeyhint="go" />
                </div>

                ${this._renderEphemeralToggle()}

                ${this.formError ? `<div class="feedback-banner feedback-banner--error" role="alert">${ALERT_SM_SVG}<span>${escapeHtml(this.formError)}</span></div>` : ""}

                <button type="submit" class="btn btn--primary btn--lg" data-submit-btn ${canSubmit ? "" : "disabled"}>
                  <span data-submit-label>${escapeHtml(submitLabel)}</span>
                </button>
              </div>
            `
                : ""
            }
          </section>
        </form>
        ${this._renderE2eeHub(true)}
      </main>
    `;
  }

  _wireEvents() {
    if (!this.root) return;

    this.root.onclick = (event) => {
      const btn = event.target?.closest?.("[data-action]");
      if (btn && this.root.contains(btn)) {
        const action = btn.getAttribute("data-action");
        if (action === "set-lang") {
          const nextLang = btn.getAttribute("data-lang");
          if (nextLang !== "zh" && nextLang !== "en") return;
          if (nextLang === currentLang) return;
          currentLang = nextLang;
          try {
            localStorage.setItem(LANG_STORAGE_KEY, currentLang);
          } catch {
            // ignore
          }
          this.render();
        } else if (action === "retry-now") {
          this.session?.retryNow();
        } else if (action === "switch-host") {
          this.switchHost();
        } else if (action === "continue-without-account") {
          this._cancelAccountLogin({ render: false });
          this.showManualForm = true;
          this.accountNotice = null;
          this._resetForm();
          this.render();
        } else if (action === "toggle-manual") {
          this.showManualForm = !this.showManualForm;
          this.editingHostKey = null;
          this.confirmDeleteKey = null;
          this.confirmClearAll = false;
          this._resetForm();
          this.render();
        } else if (action === "toggle-manual-fields") {
          this.manualExpanded = !this.manualExpanded;
          this.formError = "";
          this.render();
        } else if (action === "open-qr-scanner") {
          void this._startQrScanner();
        } else if (action === "close-qr-scanner") {
          this._stopQrScanner();
          this.formError = "";
          this.render();
        } else if (action === "pick-qr-image") {
          const fileInput = this.root.querySelector("[data-qr-file]");
          if (fileInput) {
            fileInput.value = "";
            fileInput.click();
          }
        } else if (action === "focus-label") {
          const labelInput = this.root.querySelector('input[name="label"]');
          if (labelInput) {
            labelInput.focus();
            labelInput.select?.();
          }
        } else if (action === "set-relay-mode") {
          const mode = btn.getAttribute("data-mode");
          if (mode !== "official" && mode !== "self-hosted") return;
          if (mode === this.relayMode) return;
          this.relayMode = mode;
          if (mode === "official" && !isOfficialRelayUrl(this.formState.relayUrl.trim())) {
            this.formState.relayUrl = "";
            this.formState.pin = "";
          }
          this.formError = "";
          this.render();
        } else if (action === "paste-clipboard") {
          const pasteInput = this.root.querySelector('input[name="paste"]');
          if (navigator.clipboard?.readText) {
            void navigator.clipboard
              .readText()
              .then((text) => {
                const cleaned = (text || "").trim();
                if (!cleaned) {
                  pasteInput?.focus();
                  return;
                }
                this.formState.paste = cleaned;
                if (!this._applyParsedLink(cleaned)) {
                  this.formError = t("pasteInvalidLink");
                  this.render();
                  this.root?.querySelector('input[name="paste"]')?.focus();
                }
              })
              .catch(() => {
                pasteInput?.focus();
              });
          } else {
            pasteInput?.focus();
          }
        } else if (action === "repaste-link") {
          this._resetForm();
          this.render();
          this.root.querySelector('input[name="paste"]')?.focus();
        } else if (action === "edit-parsed") {
          this.editingParsed = true;
          this.manualExpanded = true;
          this.render();
        } else if (action === "start-rename") {
          const host = loadSavedHosts()[Number(btn.getAttribute("data-idx"))];
          if (!host) return;
          const targetKey = hostProfileKey(host);
          if (this.confirmDeleteKey === targetKey) this.confirmDeleteKey = null;
          this.confirmClearAll = false;
          this.editingHostKey = targetKey;
          this.editingDraft = host.label || shortHostLabel(host.hostId);
          this.render();
          const renameInput = this.root.querySelector?.("[data-rename-input]");
          if (renameInput) {
            renameInput.focus();
            renameInput.select?.();
          }
        } else if (action === "cancel-rename") {
          this.editingHostKey = null;
          this.render();
        } else if (action === "prompt-delete") {
          const host = loadSavedHosts()[Number(btn.getAttribute("data-idx"))];
          if (!host) return;
          const targetKey = hostProfileKey(host);
          if (this.editingHostKey === targetKey) this.editingHostKey = null;
          this.confirmClearAll = false;
          this.confirmDeleteKey = targetKey;
          this.render();
        } else if (action === "cancel-delete") {
          this.confirmDeleteKey = null;
          this.render();
        } else if (action === "confirm-delete" || action === "remove-host") {
          const host = loadSavedHosts()[Number(btn.getAttribute("data-idx"))];
          if (!host) return;
          removeHost(host.hostId, host.relayUrl, host);
          void this._unsubscribeHostsWebPush([host]);
          this.confirmDeleteKey = null;
          this.render();
        } else if (action === "prompt-clear-all") {
          this.editingHostKey = null;
          this.confirmDeleteKey = null;
          this.confirmClearAll = true;
          this.render();
        } else if (action === "cancel-clear-all") {
          this.confirmClearAll = false;
          this.render();
        } else if (action === "confirm-clear-all") {
          this.clearAllSavedHosts();
          this.render();
        } else if (action === "connect-host") {
          const host = loadSavedHosts()[Number(btn.getAttribute("data-idx"))];
          if (host) this.connect(host);
        } else if (action === "acct-start-login") {
          let popup = null;
          try {
            popup = window.open("", "_blank");
          } catch {
            popup = null;
          }
          void this._startAccountLogin(popup);
        } else if (action === "acct-cancel-login") {
          this._cancelAccountLogin();
        } else if (action === "acct-copy-code") {
          const code = this.accountLoginPending?.userCode || "";
          if (code && navigator.clipboard?.writeText) {
            void navigator.clipboard
              .writeText(code)
              .then(() => {
                this.accountCodeCopied = true;
                this.render();
                if (this._accountCodeCopyTimer) clearTimeout(this._accountCodeCopyTimer);
                this._accountCodeCopyTimer = setTimeout(() => {
                  this._accountCodeCopyTimer = null;
                  this.accountCodeCopied = false;
                  this.render();
                }, 1800);
              })
              .catch(() => {});
          }
        } else if (action === "acct-refresh-devices") {
          void this._refreshAccountDevices({ silent: false });
        } else if (action === "acct-sign-out") {
          void this._signOutAccount();
        } else if (action === "acct-cancel-pair") {
          this._cancelAccountPairing();
          this.render();
        } else if (action === "acct-dismiss-notice") {
          this.accountNotice = null;
          this.render();
        } else if (action === "dismiss-push-notice") {
          this.pushNotice = null;
          this.render();
        } else if (action === "toggle-key-visibility") {
          this.showKey = !this.showKey;
          const keyInput = this.root.querySelector('input[name="key"]');
          if (keyInput) keyInput.type = this.showKey ? "text" : "password";
          const parsedKeyEl = this.root.querySelector("[data-parsed-key]");
          if (parsedKeyEl) {
            parsedKeyEl.textContent = this.showKey
              ? this.formState.key
              : maskAccessKey(this.formState.key);
          }
          btn.setAttribute("aria-pressed", String(this.showKey));
          btn.innerHTML = this.showKey ? EYE_OFF_SVG : EYE_SVG;
        }
        return;
      }

      if (event.target?.closest?.("[data-rename-form],[data-delete-confirm]")) {
        return;
      }

      const acctRow = event.target?.closest?.("[data-acct-device]");
      if (acctRow && this.root.contains(acctRow)) {
        const deviceId = acctRow.getAttribute("data-acct-device");
        if (deviceId) {
          void this._handleAccountDeviceClick(deviceId);
        }
        return;
      }

      const card = event.target?.closest?.("[data-host-card]");
      if (card && this.root.contains(card)) {
        if (card.getAttribute("data-editing") === "true") return;
        if (card.getAttribute("data-confirm-delete") === "true") {
          this.confirmDeleteKey = null;
          this.render();
          return;
        }
        const host = loadSavedHosts()[Number(card.getAttribute("data-idx"))];
        if (host) {
          this.connect(host);
        }
      }
    };

    const acctRows = this.root.querySelectorAll?.("[data-acct-device]") || [];
    acctRows.forEach((row) => {
      row.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          if (ev.target !== row) return;
          ev.preventDefault();
          const deviceId = row.getAttribute("data-acct-device");
          if (deviceId) void this._handleAccountDeviceClick(deviceId);
        }
      });
    });

    const cards = this.root.querySelectorAll?.("[data-host-card]") || [];
    cards.forEach((card) => {
      card.addEventListener("pointerenter", () => {
        const beamIdx = this._beamCardNodes.indexOf(card);
        if (beamIdx >= 0) {
          this._beamHovered = beamIdx;
          this._syncBeamHover();
          if (this._beamCardNodes.length > 1) {
            this._startBeamWave("relay", beamIdx);
          }
        }
      });
      card.addEventListener("pointerleave", () => {
        this._beamHovered = -1;
        this._syncBeamHover();
      });
      card.addEventListener("keydown", (ev) => {
        if (card.getAttribute("data-editing") === "true") return;
        if (card.getAttribute("data-confirm-delete") === "true") {
          if (ev.key === "Escape") {
            ev.preventDefault();
            this.confirmDeleteKey = null;
            this.render();
          }
          return;
        }
        if (ev.key === "Enter" || ev.key === " ") {
          if (ev.target !== card) return;
          ev.preventDefault();
          const host = loadSavedHosts()[Number(card.getAttribute("data-idx"))];
          if (host) this.connect(host);
        }
      });
    });

    const renameForm = this.root.querySelector?.("[data-rename-form]");
    if (renameForm) {
      const renameInput = renameForm.querySelector("[data-rename-input]");
      const commitRename = () => {
        const idx = Number(renameForm.getAttribute("data-idx"));
        const host = loadSavedHosts()[idx];
        const nextVal = renameInput ? renameInput.value.trim() : this.editingDraft.trim();
        if (host && nextVal) {
          this.renameSavedHost(host.hostId, host.relayUrl, nextVal, host);
        }
        this.editingHostKey = null;
        this.render();
      };
      if (renameInput) {
        renameInput.addEventListener("input", () => {
          this.editingDraft = renameInput.value;
        });
        renameInput.addEventListener("keydown", (ev) => {
          if (ev.isComposing) return;
          if (ev.key === "Enter") {
            ev.preventDefault();
            commitRename();
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            this.editingHostKey = null;
            this.render();
          }
        });
      }
      renameForm.addEventListener("submit", (ev) => {
        ev.preventDefault();
        commitRename();
      });
    }

    const qrVideo = this.root.querySelector("[data-qr-video]");
    if (qrVideo && this.qrScannerOpen && this._qrStream) {
      if (qrVideo.srcObject !== this._qrStream) {
        qrVideo.srcObject = this._qrStream;
      }
      void qrVideo.play?.().catch(() => {});
    }

    const qrFileInput = this.root.querySelector("[data-qr-file]");
    if (qrFileInput) {
      qrFileInput.onchange = (event) => {
        const file = event.target?.files?.[0];
        if (file) {
          void this._handleQrImageFile(file);
        }
      };
    }

    const form = this.root.querySelector("[data-manual-form]");
    if (form) {
      form.addEventListener("change", (event) => {
        const target = event.target;
        if (target?.name === "ephemeral") {
          this.formState.ephemeral = Boolean(target.checked);
          const row = form.querySelector("[data-ephemeral-row]");
          if (row) row.classList.toggle("is-checked", this.formState.ephemeral);
          const lbl = form.querySelector("[data-submit-label]");
          if (lbl) {
            lbl.textContent = this.formState.ephemeral ? t("ephemeralSubmit") : t("manualSubmit");
          }
        }
      });

      form.addEventListener("input", (event) => {
        const target = event.target;
        const name = target?.name;
        if (!name || name === "ephemeral" || !(name in this.formState)) return;

        const prevPinVisible =
          this.relayMode === "self-hosted" &&
          (isIpLiteralUrl(this.formState.relayUrl) || Boolean(this.formState.pin.trim()));

        this.formState[name] = target.value;

        if (name === "paste") {
          if (this._applyParsedLink(target.value)) return;
          if (this.formError) {
            this.formError = "";
            const errEl = form.querySelector(".feedback-banner--error");
            if (errEl) errEl.remove();
          }
          if (this.parsedFromLink) {
            this.parsedFromLink = false;
            this.editingParsed = false;
            this.render();
          }
          return;
        }

        const nextPinVisible =
          this.relayMode === "self-hosted" &&
          (isIpLiteralUrl(this.formState.relayUrl) || Boolean(this.formState.pin.trim()));

        if (name === "relayUrl" && prevPinVisible !== nextPinVisible) {
          const selStart = target.selectionStart;
          const selEnd = target.selectionEnd;
          this.render();
          const nextInput = this.root?.querySelector('input[name="relayUrl"]');
          if (nextInput) {
            nextInput.focus();
            if (typeof selStart === "number" && typeof selEnd === "number") {
              nextInput.setSelectionRange(selStart, selEnd);
            }
          }
          return;
        }

        const submitBtn = form.querySelector("[data-submit-btn]");
        if (submitBtn) {
          submitBtn.disabled = !this._canSubmitManual();
        }
      });

      form.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && event.isComposing) event.preventDefault();
      });

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!this.manualExpanded && !(this.parsedFromLink && !this.editingParsed)) {
          const rawPaste = this.formState.paste.trim();
          if (rawPaste && this._applyParsedLink(rawPaste)) return;
          this.formError = t("pasteInvalidLink");
          this.render();
          return;
        }
        const relayUrl = this._resolveEffectiveFormRelayUrl();
        const hostId = this.formState.hostId.trim();
        const key = this.formState.key.trim();
        const label = this.formState.label.trim();
        const pin = this.relayMode === "self-hosted" ? this.formState.pin.trim() : "";
        const ephemeral = Boolean(this.formState.ephemeral);

        let validUrl = false;
        try {
          validUrl = ["https:", "http:", "wss:", "ws:"].includes(new URL(relayUrl).protocol);
        } catch {
          validUrl = false;
        }

        if (!validUrl || !hostId || !key) {
          this.formError = t("invalidForm");
          this.render();
          return;
        }

        const profile = prepareIncomingLinkProfile(
          {
            relayUrl,
            hostId,
            key,
            pin,
            label,
            trustDomain: this.relayMode === "self-hosted" ? "self-hosted" : "official",
          },
          {
            explicitUserLabel: Boolean(label) && !isDefaultGeneratedLabel(label, hostId),
            ephemeral,
          },
        );
        this.showManualForm = false;
        this._resetForm();
        this.connect(profile);
      });
    }
  }
}

function easeInOutCubic(x) {
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function formatRelativeTime(ts) {
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (!Number.isFinite(diffSec) || diffSec < 60) return t("timeJustNow");
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t("timeMinAgo", { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("timeHourAgo", { n: hours });
  const days = Math.floor(hours / 24);
  return t("timeDayAgo", { n: days });
}

function shortHostId(id) {
  if (!id || id.length <= 12) return id || "";
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

function truncateHostId(hostId) {
  if (!hostId) return "";
  if (hostId.length <= 16) return hostId;
  return `${hostId.slice(0, 8)}…${hostId.slice(-6)}`;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function escapeAttr(str) {
  return escapeHtml(str).replaceAll("'", "&#39;");
}

function osIconSvg(platform) {
  if (platform === "mac") {
    return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.52 12.63c-.02-2.06 1.68-3.05 1.76-3.1-.96-1.4-2.45-1.59-2.98-1.61-1.26-.13-2.47.74-3.11.74-.64 0-1.63-.72-2.69-.7-1.38.02-2.66.8-3.37 2.04-1.44 2.5-.37 6.2 1.03 8.23.69.99 1.51 2.11 2.59 2.07 1.04-.04 1.43-.67 2.69-.67 1.25 0 1.61.67 2.7.65 1.12-.02 1.82-1.01 2.5-2.01.79-1.15 1.12-2.27 1.13-2.33-.02-.01-2.23-.86-2.25-3.31zM14.47 6.46c.57-.69.96-1.65.85-2.61-.82.03-1.82.55-2.41 1.24-.53.61-.99 1.59-.87 2.53.92.07 1.86-.47 2.43-1.16z"/></svg>';
  }
  if (platform === "windows") {
    return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4.5" y="4.5" width="6.85" height="6.85" rx="0.9"/><rect x="12.65" y="4.5" width="6.85" height="6.85" rx="0.9"/><rect x="4.5" y="12.65" width="6.85" height="6.85" rx="0.9"/><rect x="12.65" y="12.65" width="6.85" height="6.85" rx="0.9"/></svg>';
  }
  if (platform === "linux") {
    return '<svg viewBox="-0.8 -0.8 25.6 25.6" aria-hidden="true"><path class="linux-tux-backdrop" d="M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139z"/><path class="linux-tux-body" d="M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z"/></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="11.5" rx="2.2"/><path d="M8.5 19.5h7"/><path d="M12 16v3.5"/></svg>';
}

const OTTER_SVG = '<img src="/favicon.svg" alt="" draggable="false" />';

const svg16 = (d, w = 1.65, cls = "") =>
  `<svg${cls ? ` class="${cls}"` : ""} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const svg24 = (d, s = 18, w = 1.8) =>
  `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

const PLUS_SVG = svg16('<path d="M8 3.2v9.6"/><path d="M3.2 8h9.6"/>', 1.8);
const BACK_SVG = svg16('<path d="M10.5 3.5 6 8l4.5 4.5"/>', 1.7);
const PENCIL_SVG = svg16(
  '<path d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L5.8 12.4l-2.9.8.8-2.9 7.6-7.6Z"/>',
  1.6,
);
const TRASH_SVG = svg16(
  '<path d="M2.8 4.4h10.4"/><path d="M6.2 2.6h3.6"/><path d="M4.2 4.4l.6 8.2a1.3 1.3 0 0 0 1.3 1.2h3.8a1.3 1.3 0 0 0 1.3-1.2l.6-8.2"/>',
  1.55,
);
const ARROW_RIGHT_SVG = svg16(
  '<path d="M3.5 8h9"/><path d="M8.5 4 12.5 8 8.5 12"/>',
  1.7,
  "arrow-ic",
);
const CHECK_SVG = svg16('<path d="M3.6 8.3 6.6 11.3 12.6 5"/>', 1.9);
const CHECK_CIRCLE_SVG = svg16(
  '<circle cx="8" cy="8" r="6.25"/><path d="M5.4 8.2 7.2 10 10.7 6.3"/>',
  1.8,
);
const CLOSE_SM_SVG = svg16('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>', 1.75);
const CLOSE_SVG = svg24('<path d="M18 6L6 18M6 6l12 12"/>', 15, 1.9);
const LOCK_SM_SVG = svg16(
  '<rect x="3.5" y="7.2" width="9" height="6.2" rx="1.5"/><path d="M5.6 7.2V5.4a2.4 2.4 0 0 1 4.8 0v1.8"/>',
  1.6,
);
const CLOCK_SVG = svg16('<circle cx="8" cy="8" r="5.8"/><path d="M8 5v3.2l2.1 1.3"/>', 1.55);
const LINK_SVG = svg16(
  '<path d="M6.8 9.2a3.2 3.2 0 0 0 4.5 0l1.6-1.6a3.2 3.2 0 0 0-4.5-4.5l-.9.9"/><path d="M9.2 6.8a3.2 3.2 0 0 0-4.5 0L3.1 8.4a3.2 3.2 0 0 0 4.5 4.5l.9-.9"/>',
  1.6,
  "paste-box-icon",
);
const CLIPBOARD_SVG = svg16(
  '<path d="M6 3.2H4.6A1.4 1.4 0 0 0 3.2 4.6v8a1.4 1.4 0 0 0 1.4 1.4h6.8a1.4 1.4 0 0 0 1.4-1.4v-8a1.4 1.4 0 0 0-1.4-1.4H10"/><rect x="5.8" y="2" width="4.4" height="2.4" rx="0.8"/>',
  1.55,
);
const KEY_SVG = svg16(
  '<circle cx="5.4" cy="8" r="2.7"/><path d="M8.1 8h5.4"/><path d="M11.6 8v2.1"/><path d="M13.5 8v1.5"/>',
  1.6,
);
const CHEVRON_DOWN_SVG = svg16('<path d="M4.2 6.2 8 10l3.8-3.8"/>', 1.7, "chevron-ic");
const SWITCH_SVG = svg16('<path d="M3 5.2h8.8L9.6 3"/><path d="M13 10.8H4.2l2.2 2.2"/>', 1.65);
const ALERT_SM_SVG = svg16(
  '<circle cx="8" cy="8" r="6.25"/><path d="M8 5v3.4"/><circle cx="8" cy="10.9" r="0.55" fill="currentColor" stroke="none"/>',
  1.7,
);
const RETRY_SVG = svg24('<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5"/>', 14, 1.9);
const QR_SVG = svg24(
  '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><rect x="8" y="8" width="3" height="3" rx="0.6"/><rect x="13" y="8" width="3" height="3" rx="0.6"/><rect x="8" y="13" width="3" height="3" rx="0.6"/><path d="M13 13h3v3"/>',
  18,
  1.8,
);
const IMAGE_SVG = svg24(
  '<rect x="3.5" y="4.5" width="17" height="15" rx="2.6"/><circle cx="9" cy="9.5" r="1.4"/><path d="m20.5 15.5-4.3-4.3a1.4 1.4 0 0 0-2 0L6.5 19"/>',
  18,
  1.75,
);
const IMAGE_SM_SVG = svg24(
  '<rect x="3.5" y="4.5" width="17" height="15" rx="2.6"/><circle cx="9" cy="9.5" r="1.4"/><path d="m20.5 15.5-4.3-4.3a1.4 1.4 0 0 0-2 0L6.5 19"/>',
  14,
  1.8,
);
const P_EYE = '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/>';
const EYE_SVG = svg24(`${P_EYE}<circle cx="12" cy="12" r="3"/>`, 14.5, 1.8);
const EYE_OFF_SVG = svg24(`${P_EYE}<path d="M3 3l18 18"/>`, 14.5, 1.8);
const SPINNER_SVG =
  '<svg class="spin" viewBox="0 0 24 24" width="22" height="22" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity="0.22" stroke-width="2.2"/><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
const SPINNER_SM_SVG =
  '<svg class="spin" viewBox="0 0 24 24" width="14" height="14" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity="0.22" stroke-width="2.4"/><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
const USER_SVG = svg16(
  '<circle cx="8" cy="5.4" r="2.7"/><path d="M3.2 13.4c.7-2.2 2.5-3.4 4.8-3.4s4.1 1.2 4.8 3.4"/>',
  1.65,
);
const EXT_LINK_SVG = svg16(
  '<path d="M9.5 3h3.5v3.5"/><path d="M7.5 8.5 13 3"/><path d="M12.5 9v3a1.5 1.5 0 0 1-1.5 1.5H4.5A1.5 1.5 0 0 1 3 12V5.5A1.5 1.5 0 0 1 4.5 4h3"/>',
  1.6,
);
const CAM_OFF_SVG = svg24(
  '<path d="M2 2l20 20M10.5 6h5.5l2 2h2a2 2 0 0 1 2 2v7.5M18 18H4a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h2.5"/><path d="M14.5 14.5A3 3 0 0 1 9.5 10.5"/>',
  26,
  1.6,
);

const NO_AUTO = 'autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"';
const STATUS_SPECS = {
  auth: ["statusAuthTitle", "badgeActionReq", "AUTH_KEY_REJECTED", "recAuth"],
  noSw: ["statusNoSwTitle", "badgeBrowserLimit", "SW_UNAVAILABLE", "recNoSw"],
  offline: ["statusOfflineTitle", "badgeAutoRetry", "HOST_OFFLINE", "recOffline"],
  draining: ["statusDrainingTitle", "badgeAutoRetry", "RELAY_DRAINING", "recTransient"],
  tooMany: ["statusTooManyTitle", "badgeAutoRetry", "SESSION_LIMIT", "recTooMany"],
  dailyQuota: ["statusDailyQuotaTitle", "badgeDailyQuota", "DAILY_QUOTA_EXCEEDED", "recDailyQuota"],
  reconnecting: [
    "statusReconnectingTitle",
    "badgeAutoRetry",
    "TUNNEL_RECONNECTING",
    "recTransient",
  ],
  error: ["statusErrorTitle", "badgeConnFailed", "CONNECTION_ERROR", "recError"],
};

if (typeof document !== "undefined" && document.getElementById("shell-root")) {
  const app = new ShellApp();
  app.init();
}
