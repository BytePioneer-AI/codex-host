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
} from "./crypto.js";
import { RelayV2MuxSession, buildRelayInfoUrl } from "./mux.js";

const STORAGE_KEY = "codexhost.relayV2.hosts.v1";
const ACTIVE_HOST_KEY = "codexhost.relayV2.activeHost.v1";
const LANG_STORAGE_KEY = "codexhost.relayV2.lang";
const OFFICIAL_RELAY_URL = "https://relay.chost.dev";
const OFFICIAL_RELAY_HOST = "relay.chost.dev";
const STREAM_BODY_THRESHOLD = 32 * 1024;
const SUPPORTS_GZIP_DECOMPRESS = typeof DecompressionStream === "function";
const NativeWebSocket = globalThis.WebSocket;
const NativeFetch =
  typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
const NativeEventSource = globalThis.EventSource;
const NativeXMLHttpRequest =
  typeof globalThis.XMLHttpRequest === "function" ? globalThis.XMLHttpRequest : null;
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
  "content-encoding",
  "content-length",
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
    trustBadge: "端到端加密",
    stepRelay: "连接中转节点",
    stepHandshake: "端到端加密握手",
    stepLoad: "加载匹配版本界面",
    stepDoneRelay: "已连接",
    stepDoneHandshake: "已验证",
    stepActive: "进行中",
    statusConnecting: "正在连接 {host}…",
    statusHandshaking: "正在验证加密通道…",
    statusLoading: "正在加载界面",
    statusLoadingGeneric: "正在加载界面…",
    statusOfflineTitle: "电脑当前离线",
    statusOfflineDesc: "等待目标电脑上线，{sec} 秒后自动重连。",
    statusDrainingTitle: "中转节点维护中",
    statusDrainingDesc: "正在迁移连接，预计 {sec} 秒后恢复。",
    statusReconnectingTitle: "连接已中断",
    statusReconnectingDesc: "隧道已断开，{sec} 秒后自动重试。",
    statusTooManyTitle: "远程连接数已满",
    statusTooManyDesc: "连接名额已满，{sec} 秒后自动重试。",
    statusAuthTitle: "访问密钥无效或已更新",
    statusAuthDesc: "目标电脑可能已更新令牌，请重新配对。",
    statusErrorTitle: "无法建立连接",
    statusErrorDesc: "请检查中转地址与网络后重试。",
    statusNoSwTitle: "浏览器不支持隧道模式",
    statusNoSwDesc: "当前浏览器禁用了 Service Worker，且该中转未配置静态资源 CDN。",
    badgeAutoRetry: "自动重试",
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
    recTransient: "保持页面打开将自动重连|或点击「立即重试」",
    recError: "确认网络可访问上方中转|重试或切换其他电脑",
    btnRetryNow: "立即重试",
    btnSwitchHost: "切换电脑",
    btnConnect: "连接",
    btnRemove: "移除",
    btnAddHost: "添加电脑",
    btnBack: "返回",
    btnCancel: "取消",
    btnPaste: "粘贴",
    hostsTitle: "已保存的电脑",
    hostsSavedCount: "已保存 {n} 台",
    addTitle: "添加电脑",
    addEmptyTitle: "连接你的电脑",
    addEmptyDesc: "在桌面端「设置 → 连接设备」复制配对链接，或填写下方凭证。",
    pasteLinkLabel: "粘贴配对链接",
    pasteLinkMeta: "自动识别参数",
    pasteLinkPlaceholder: "app.chost.dev/#v=2...",
    pasteLinkHint: "官方中转与自建中转链接均可自动识别。",
    orManual: "或手动填写凭证",
    relayModeLabel: "中转线路",
    relayOfficial: "官方中转",
    relaySelfHosted: "自建中转",
    relaySelfLabel: "自建中转地址",
    relaySelfPlaceholder: "https://relay.example.com",
    relaySelfHint: "支持域名、IP 或自定义端口。",
    pinLabel: "SPKI 证书指纹",
    pinIpAuto: "IP 直连自动启用",
    pinPlaceholder: "Base64 编码的 SHA-256 指纹",
    pinHint: "用于校验自签名 TLS 证书，防止中间人劫持。",
    hostLabel: "电脑 ID",
    hostPlaceholder: "例如 a7f9c2e1b4d806319542ab",
    keyLabel: "访问密钥",
    keyPlaceholder: "输入目标电脑的访问密钥",
    nameLabel: "备注名称",
    optionalLabel: "可选",
    namePlaceholder: "例如 办公室 Mac Studio",
    manualSubmit: "保存并连接",
    hintOfficialReady: "默认走官方中转 · 零配置",
    hintSelfHosted: "连接至自定义自建中转",
    hintParsedReady: "端到端密钥校验就绪",
    parsedBanner: "已自动识别配对链接，确认后即可直连",
    parsedRepaste: "重新粘贴",
    parsedReady: "参数就绪",
    parsedRelayOfficial: "官方默认",
    parsedRelaySelf: "自建中转",
    parsedSaveNote: "确认无误后将保存至本机浏览器",
    parsedEditRaw: "修改原始参数",
    parsedPinLabel: "SPKI 指纹",
    invalidForm: "请填写有效的中转地址、电脑 ID 与访问密钥。",
    timeJustNow: "刚刚",
    timeMinAgo: "{n} 分钟前",
    timeHourAgo: "{n} 小时前",
    timeDayAgo: "{n} 天前",
    neverConnected: "尚未连接",
    sourceCdn: "CDN 加速",
    sourceTunnel: "加密隧道",
    bannerReconnecting: "连接已断开，正在重连…",
    bannerOffline: "电脑离线，等待上线…",
    bannerAuthError: "密钥失效，请重新扫码",
    bannerRetry: "重试",
    bannerSwitch: "切换电脑",
    securityNote: "密钥仅保存在本机浏览器，中转仅转发密文。",
  },
  en: {
    trustBadge: "E2EE",
    stepRelay: "Connect to relay",
    stepHandshake: "End-to-end encrypted handshake",
    stepLoad: "Load version-matched UI",
    stepDoneRelay: "Connected",
    stepDoneHandshake: "Verified",
    stepActive: "In progress",
    statusConnecting: "Connecting to {host}…",
    statusHandshaking: "Verifying encrypted channel…",
    statusLoading: "Loading interface",
    statusLoadingGeneric: "Loading interface…",
    statusOfflineTitle: "Computer is offline",
    statusOfflineDesc: "Waiting for your computer to come online. Retrying in {sec}s.",
    statusDrainingTitle: "Relay restarting",
    statusDrainingDesc: "Migrating tunnel session. Reconnecting in {sec}s.",
    statusReconnectingTitle: "Connection interrupted",
    statusReconnectingDesc: "Tunnel dropped. Retrying in {sec}s.",
    statusTooManyTitle: "Session limit reached",
    statusTooManyDesc: "All session slots are in use. Retrying in {sec}s.",
    statusAuthTitle: "Access key rejected",
    statusAuthDesc: "This computer may have rotated its token. Re-pair to reconnect.",
    statusErrorTitle: "Unable to connect",
    statusErrorDesc: "Verify the relay URL and network, then retry.",
    statusNoSwTitle: "Browser restricts tunnel mode",
    statusNoSwDesc: "Service Worker is disabled and this relay has no static asset CDN.",
    badgeAutoRetry: "Auto-retry",
    badgeActionReq: "Action required",
    badgeBrowserLimit: "Browser limit",
    badgeConnFailed: "Failed",
    diagComputer: "Computer",
    diagRelay: "Relay node",
    diagHostId: "Host ID",
    diagStatus: "Status",
    recoveryTitle: "NEXT STEPS",
    recOffline:
      "Confirm the computer is awake and CodexHost is running|Check Relay v2 in Settings → Connect Devices",
    recAuth:
      "Open Settings → Connect Devices on the desktop|Scan the fresh QR code or paste the new link",
    recNoSw:
      "Open in standard Safari or a desktop browser|Configure a static asset CDN on self-hosted relays",
    recTooMany: "Close unused remote tabs on other devices|This tab reconnects once a slot opens",
    recTransient:
      "Keep this tab open for automatic retry|Select Retry now to reconnect immediately",
    recError:
      "Confirm your network reaches the relay above|Retry now or switch to another computer",
    btnRetryNow: "Retry now",
    btnSwitchHost: "Switch computer",
    btnConnect: "Connect",
    btnRemove: "Remove",
    btnAddHost: "Add computer",
    btnBack: "Back",
    btnCancel: "Cancel",
    btnPaste: "Paste",
    hostsTitle: "Saved computers",
    hostsSavedCount: "{n} saved",
    addTitle: "Add computer",
    addEmptyTitle: "Connect your computer",
    addEmptyDesc:
      "Copy a pairing link from desktop Settings → Connect Devices, or enter credentials below.",
    pasteLinkLabel: "Paste pairing link",
    pasteLinkMeta: "Auto-detect",
    pasteLinkPlaceholder: "app.chost.dev/#v=2...",
    pasteLinkHint: "Works with both official and self-hosted relay links.",
    orManual: "or enter credentials manually",
    relayModeLabel: "Relay",
    relayOfficial: "Official",
    relaySelfHosted: "Self-hosted",
    relaySelfLabel: "Self-hosted relay URL",
    relaySelfPlaceholder: "https://relay.example.com",
    relaySelfHint: "Supports domain, IP literal, or custom port.",
    pinLabel: "SPKI pin",
    pinIpAuto: "Auto-enabled for IP",
    pinPlaceholder: "Base64 SHA-256 SPKI pin",
    pinHint: "Verifies a self-signed TLS certificate against tampering.",
    hostLabel: "Computer ID",
    hostPlaceholder: "e.g. a7f9c2e1b4d806319542ab",
    keyLabel: "Access key",
    keyPlaceholder: "Enter computer access key",
    nameLabel: "Label",
    optionalLabel: "optional",
    namePlaceholder: "e.g. Office Mac Studio",
    manualSubmit: "Save & connect",
    hintOfficialReady: "Official relay · zero setup",
    hintSelfHosted: "Custom self-hosted relay",
    hintParsedReady: "Encrypted credentials ready",
    parsedBanner: "Pairing link detected — confirm to connect",
    parsedRepaste: "Re-paste",
    parsedReady: "Ready",
    parsedRelayOfficial: "Official",
    parsedRelaySelf: "Self-hosted",
    parsedSaveNote: "Saved locally in this browser after confirmation",
    parsedEditRaw: "Edit raw fields",
    parsedPinLabel: "SPKI pin",
    invalidForm: "Enter a valid relay URL, computer ID, and access key.",
    timeJustNow: "Just now",
    timeMinAgo: "{n}m ago",
    timeHourAgo: "{n}h ago",
    timeDayAgo: "{n}d ago",
    neverConnected: "Not connected",
    sourceCdn: "CDN",
    sourceTunnel: "E2EE tunnel",
    bannerReconnecting: "Connection lost — reconnecting…",
    bannerOffline: "Computer offline — waiting…",
    bannerAuthError: "Key invalid — re-scan required",
    bannerRetry: "Retry",
    bannerSwitch: "Switch",
    securityNote: "Keys stay in this browser. The relay only forwards ciphertext.",
  },
};

function detectLang() {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {
    // ignore
  }
  const nav = (navigator.language || "en").toLowerCase();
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

/**
 * Parse `#v=2&relay=...&host=...&key=...[&pin=...][&name=...]` from a hash string or full URL.
 */
export function parseFragmentProfile(raw) {
  if (!raw || typeof raw !== "string") return null;
  let fragment = raw.trim();
  const hashIdx = fragment.indexOf("#");
  if (hashIdx >= 0) {
    fragment = fragment.slice(hashIdx + 1);
  }
  if (!fragment) return null;

  const params = new URLSearchParams(fragment);
  const version = params.get("v");
  const relayUrl = (params.get("relay") || "").trim();
  const hostId = (params.get("host") || "").trim();
  const key = (params.get("key") || "").trim();
  const pin = (params.get("pin") || "").trim();
  const label = (params.get("name") || "").trim();

  if ((version && version !== "2") || !relayUrl || !hostId || !key) {
    return null;
  }
  try {
    const parsed = new URL(relayUrl);
    if (!["https:", "http:", "wss:", "ws:"].includes(parsed.protocol)) return null;
  } catch {
    return null;
  }
  return { relayUrl, hostId, key, pin, label };
}

function isOfficialRelayUrl(relayUrl) {
  if (!relayUrl) return true;
  try {
    const parsed = new URL(relayUrl);
    return parsed.hostname.toLowerCase() === OFFICIAL_RELAY_HOST;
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

function loadSavedHosts() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) =>
        item &&
        typeof item.hostId === "string" &&
        typeof item.relayUrl === "string" &&
        typeof item.key === "string",
    );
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

function upsertHost(profile) {
  const hosts = loadSavedHosts();
  const idx = hosts.findIndex(
    (h) => h.hostId === profile.hostId && h.relayUrl === profile.relayUrl,
  );
  const existing = idx >= 0 ? hosts[idx] : null;
  const entry = {
    hostId: profile.hostId,
    relayUrl: profile.relayUrl,
    key: profile.key,
    pin: profile.pin ?? existing?.pin ?? "",
    label: profile.label || existing?.label || shortHostLabel(profile.hostId),
    lastConnectedAt: profile.lastConnectedAt ?? existing?.lastConnectedAt ?? null,
    lastAppVersion: profile.lastAppVersion ?? existing?.lastAppVersion ?? "",
  };
  if (idx >= 0) {
    hosts.splice(idx, 1);
  }
  hosts.unshift(entry);
  saveHosts(hosts.slice(0, 20));
  return entry;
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
    localStorage.setItem(
      ACTIVE_HOST_KEY,
      JSON.stringify({ hostId: profile.hostId, relayUrl: profile.relayUrl }),
    );
  } catch {
    // ignore
  }
}

function removeHost(hostId, relayUrl) {
  const hosts = loadSavedHosts().filter((h) => !(h.hostId === hostId && h.relayUrl === relayUrl));
  saveHosts(hosts);
  const active = loadActiveHostRef();
  if (active && active.hostId === hostId && active.relayUrl === relayUrl) {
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

function maskAccessKey(key) {
  if (!key) return "";
  if (key.length <= 6) return "••••••";
  return `${"•".repeat(12)}${key.slice(-4)}`;
}

/**
 * Install transparent same-origin WebSocket proxy that bridges `/api/remote.mux`
 * and any other same-origin WS connections over the active E2EE Mux session.
 */
function installWebSocketProxy(getSession) {
  if (globalThis.__CODEXHOST_WS_PROXY_INSTALLED__) return;
  globalThis.__CODEXHOST_WS_PROXY_INSTALLED__ = true;

  class TunnelWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    constructor(url, protocols) {
      super();
      this.CONNECTING = 0;
      this.OPEN = 1;
      this.CLOSING = 2;
      this.CLOSED = 3;

      const { baseHref } = getPageOriginAndBase();
      const parsed = new URL(String(url), baseHref);
      this.url = parsed.toString();
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.extensions = "";
      this.protocol = "";
      this.binaryType = "blob";

      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;

      const session = getSession();
      if (!session) {
        queueMicrotask(() => {
          this.readyState = 3;
          this._emit("error", new Event("error"));
          this._emit("close", new CloseEvent("close", { code: 1006, reason: "Tunnel inactive" }));
        });
        return;
      }

      const path = `${parsed.pathname}${parsed.search}`;
      const protoList = Array.isArray(protocols) ? protocols : protocols ? [protocols] : [];

      this._handle = session.openWebSocket({
        path,
        protocols: protoList,
        onOpen: (protocol) => {
          if (this.readyState !== 0) return;
          this.protocol = protocol || "";
          this.readyState = 1;
          this._emit("open", new Event("open"));
        },
        onMessage: (data, isBinary) => {
          if (this.readyState !== 1) return;
          let payload = data;
          if (isBinary) {
            const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
            if (this.binaryType === "arraybuffer") {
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
          if (this.readyState === 3) return;
          this.readyState = 3;
          this._emit(
            "close",
            new CloseEvent("close", {
              code: typeof code === "number" ? code : 1000,
              reason: reason || "",
              wasClean: code === 1000,
            }),
          );
        },
      });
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

    send(data) {
      if (this.readyState !== 1 || !this._handle) {
        throw new DOMException("WebSocket is not open", "InvalidStateError");
      }
      if (typeof data === "string") {
        void this._handle.sendText(data).catch(() => {});
      } else if (data instanceof Blob) {
        void data
          .arrayBuffer()
          .then((buf) => this._handle.sendBinary(new Uint8Array(buf)))
          .catch(() => {});
      } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
        void this._handle.sendBinary(data).catch(() => {});
      } else {
        void this._handle.sendText(String(data)).catch(() => {});
      }
    }

    close(code = 1000, reason = "") {
      if (this.readyState === 2 || this.readyState === 3) return;
      this.readyState = 2;
      if (this._handle) {
        this._handle.close(code, reason);
      }
      queueMicrotask(() => {
        if (this.readyState !== 3) {
          this.readyState = 3;
          this._emit("close", new CloseEvent("close", { code, reason, wasClean: code === 1000 }));
        }
      });
    }
  }

  function ProxiedWebSocket(url, protocols) {
    const resolved = new URL(String(url), window.location.href);
    const sameOrigin =
      resolved.host === window.location.host &&
      ((resolved.protocol === "wss:" && window.location.protocol === "https:") ||
        (resolved.protocol === "ws:" && window.location.protocol === "http:"));

    if (sameOrigin && getSession()) {
      return new TunnelWebSocket(resolved.toString(), protocols);
    }
    return protocols === undefined ? new NativeWebSocket(url) : new NativeWebSocket(url, protocols);
  }

  ProxiedWebSocket.CONNECTING = 0;
  ProxiedWebSocket.OPEN = 1;
  ProxiedWebSocket.CLOSING = 2;
  ProxiedWebSocket.CLOSED = 3;
  ProxiedWebSocket.prototype = NativeWebSocket.prototype;

  globalThis.WebSocket = ProxiedWebSocket;
}

/**
 * Query `<relay>/v2/info` (best-effort) to learn `cdnBaseUrl`.
 */
async function fetchRelayInfo(relayUrl) {
  try {
    const infoUrl = buildRelayInfoUrl(relayUrl);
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

/**
 * Kick off Service Worker registration immediately so it downloads & activates
 * in parallel with the E2EE WebSocket handshake rather than sequentially after.
 */
const earlySwRegisterPromise =
  typeof navigator !== "undefined" && "serviceWorker" in navigator
    ? navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => null)
    : null;

/**
 * Register `sw.js` and bind a MessageChannel bridging HTTP fetches to `session`.
 */
async function registerAndBindServiceWorker(
  session,
  { appVersion, cdnBaseUrl = "", assetIntegrity = {} },
) {
  if (!("serviceWorker" in navigator)) {
    throw new Error("Service Worker is required for Relay v2 remote access");
  }

  const registration =
    (await earlySwRegisterPromise) ||
    (await navigator.serviceWorker.register("./sw.js", { scope: "./" }));
  const readyReg = await navigator.serviceWorker.ready;
  const worker =
    readyReg.active || registration.active || registration.installing || registration.waiting;
  if (!worker) {
    throw new Error("Service Worker failed to activate");
  }

  // Wait briefly for clients.claim() to take control on first visit.
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      navigator.serviceWorker.addEventListener(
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

  const bindToWorker = async (targetWorker) => {
    if (unbound || !targetWorker) return;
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
      const onMsg = (ev) => {
        if (ev.data && ev.data.type === "TUNNEL_BOUND") {
          navigator.serviceWorker.removeEventListener("message", onMsg);
          resolve();
        }
      };
      navigator.serviceWorker.addEventListener("message", onMsg);
      targetWorker.postMessage(
        {
          type: "BIND_TUNNEL",
          appVersion,
          cdnBaseUrl: currentCdnBaseUrl,
          assetIntegrity: currentAssetIntegrity,
        },
        [channel.port2],
      );
      setTimeout(() => {
        navigator.serviceWorker.removeEventListener("message", onMsg);
        resolve();
      }, 1000);
    });
  };

  const onControllerChange = () => {
    if (unbound) return;
    const nextController = navigator.serviceWorker.controller;
    if (nextController) {
      void bindToWorker(nextController);
    }
  };
  const onWorkerMessage = (event) => {
    if (unbound || !event.data || event.data.type !== "SW_NEED_BIND") return;
    const target = event.source || navigator.serviceWorker.controller || activeWorker || worker;
    if (target) {
      void bindToWorker(target);
    }
  };
  navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
  navigator.serviceWorker.addEventListener("message", onWorkerMessage);

  await bindToWorker(navigator.serviceWorker.controller || worker);

  const setIntegrity = async (integrityMap) => {
    if (unbound) return;
    currentAssetIntegrity = mergeIntegrityMaps(currentAssetIntegrity, integrityMap);
    const target = navigator.serviceWorker.controller || activeWorker || worker;
    if (!target || Object.keys(currentAssetIntegrity).length === 0) return;
    await new Promise((resolve) => {
      const onMsg = (ev) => {
        if (ev.data && ev.data.type === "INTEGRITY_UPDATED") {
          navigator.serviceWorker.removeEventListener("message", onMsg);
          resolve();
        }
      };
      navigator.serviceWorker.addEventListener("message", onMsg);
      try {
        target.postMessage({
          type: "SET_INTEGRITY",
          assetIntegrity: currentAssetIntegrity,
        });
      } catch {
        navigator.serviceWorker.removeEventListener("message", onMsg);
        resolve();
        return;
      }
      setTimeout(() => {
        navigator.serviceWorker.removeEventListener("message", onMsg);
        resolve();
      }, 250);
    });
  };

  const setCdnBaseUrl = (nextCdnBaseUrl) => {
    if (unbound) return;
    const trimmed = typeof nextCdnBaseUrl === "string" ? nextCdnBaseUrl.trim() : "";
    if (!trimmed || trimmed === currentCdnBaseUrl) return;
    currentCdnBaseUrl = trimmed;
    const target = navigator.serviceWorker.controller || activeWorker || worker;
    try {
      target?.postMessage({ type: "SET_CDN_BASE_URL", cdnBaseUrl: currentCdnBaseUrl });
    } catch {
      // ignore
    }
  };

  const unbind = () => {
    unbound = true;
    navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
    navigator.serviceWorker.removeEventListener("message", onWorkerMessage);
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
      (navigator.serviceWorker.controller || activeWorker || worker)?.postMessage({
        type: "UNBIND_TUNNEL",
      });
    } catch {
      // ignore
    }
  };

  return { unbind, setIntegrity, setCdnBaseUrl };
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
function shouldProxySameOriginPath(pathname, method) {
  if (method !== "GET" && method !== "HEAD") return true;
  return (
    pathname === "/__codexhost_app_index__" ||
    pathname === "/__codexhost_asset_integrity__" ||
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/plugins" ||
    pathname.startsWith("/plugins/") ||
    pathname === "/extensions" ||
    pathname.startsWith("/role-avatars/") ||
    pathname.startsWith("/harness-icons/")
  );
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

function buildNoSwHeaders(rawHeaders, extra = {}) {
  const headers = new Headers();
  if (rawHeaders && typeof rawHeaders === "object") {
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (NO_SW_HOP_BY_HOP.has(key.toLowerCase())) continue;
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
    ? "/index.html"
    : rawPathname === "/__codexhost_asset_integrity__"
      ? "/asset-integrity.json"
      : `${rawPathname}${urlObj.search}`;
}

export function fetchOverSessionNoSw(session, urlObj, reqInit, reqObj) {
  const method = (reqInit?.method || reqObj?.method || "GET").toUpperCase();
  const rawPathname = urlObj.pathname;
  const path = resolveNoSwTunnelPath(urlObj);

  const reqHeaders = {};
  const mergedHeaders = new Headers(reqObj?.headers || undefined);
  if (reqInit?.headers) {
    new Headers(reqInit.headers).forEach((val, key) => mergedHeaders.set(key, val));
  }
  mergedHeaders.forEach((value, key) => {
    if (!NO_SW_REQUEST_HOP_BY_HOP.has(key.toLowerCase())) reqHeaders[key] = value;
  });
  const isEventStream =
    getHeaderIgnoreCase(reqHeaders, "accept").toLowerCase().includes("text/event-stream") ||
    rawPathname.endsWith("/events");
  if (
    SUPPORTS_GZIP_DECOMPRESS &&
    !isEventStream &&
    !getHeaderIgnoreCase(reqHeaders, "accept-encoding") &&
    !getHeaderIgnoreCase(reqHeaders, "range")
  ) {
    reqHeaders["accept-encoding"] = "gzip";
  }

  const signal = reqInit?.signal || reqObj?.signal || null;

  return serializeNoSwRequestBody(reqInit?.body, reqObj, method, signal).then(
    ({ bodyBytes, contentType, forceContentType }) => {
      if (signal?.aborted) {
        return Promise.reject(new DOMException("Aborted", "AbortError"));
      }
      applySerializedBodyHeaders(reqHeaders, bodyBytes, contentType, forceContentType);
      return new Promise((resolve, reject) => {
        let settled = false;
        let streamController = null;
        let cancelStream = () => {};

        cancelStream = session.openHttpStream({
          method,
          path,
          headers: reqHeaders,
          body: bodyBytes && bodyBytes.byteLength > 0 ? bodyBytes : null,
          signal,
          onHead(head) {
            if (settled) return;
            settled = true;
            const status = typeof head.status === "number" ? head.status : 200;
            const headers = buildNoSwHeaders(head.headers, {
              "x-codexhost-asset-source": "tunnel",
            });
            if (NO_SW_NULL_BODY_STATUSES.has(status)) {
              resolve(new Response(null, { status, headers }));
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
            const isGz =
              SUPPORTS_GZIP_DECOMPRESS &&
              getHeaderIgnoreCase(head.headers, "content-encoding").trim().toLowerCase() === "gzip";
            const outStream = isGz
              ? rawStream.pipeThrough(new DecompressionStream("gzip"))
              : rawStream;
            resolve(new Response(outStream, { status, headers }));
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
    },
  );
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
        return fetchOverSessionNoSw(session, parsed, init, reqObj);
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
        shouldProxySameOriginPath(parsed.pathname, upperMethod);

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
              const skipSet = responseIsGzip ? NO_SW_HOP_BY_HOP : NO_SW_REQUEST_HOP_BY_HOP;
              for (const [k, v] of Object.entries(rawHeaders)) {
                const lower = k.toLowerCase();
                if (skipSet.has(lower) && lower !== "content-length") continue;
                if (responseIsGzip && lower === "content-length") continue;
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

export function installNoSwHttpProxy(getSession) {
  if (globalThis.__CODEXHOST_NO_SW_PROXY_INSTALLED__) return;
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
      if (parsed.origin !== origin || !shouldProxySameOriginPath(parsed.pathname, method)) {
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

  // Proxy same-origin <img>/<audio>/<video>/<source> elements (role avatars, harness icons,
  // chat attachments, workspace media) over the E2EE tunnel in No-SW mode.
  if (
    typeof document !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const MAX_MEDIA_CACHE = 256;
    const mediaBlobCache = new Map();
    const mediaInflight = new Map();

    const imgSrcDesc =
      typeof HTMLImageElement !== "undefined"
        ? Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")
        : null;
    const mediaSrcDesc =
      typeof HTMLMediaElement !== "undefined"
        ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")
        : null;
    const sourceSrcDesc =
      typeof HTMLSourceElement !== "undefined"
        ? Object.getOwnPropertyDescriptor(HTMLSourceElement.prototype, "src")
        : null;
    const origSetAttr = Element.prototype.setAttribute;

    const getNativeSetter = (el) => {
      if (typeof HTMLImageElement !== "undefined" && el instanceof HTMLImageElement)
        return imgSrcDesc?.set;
      if (typeof HTMLMediaElement !== "undefined" && el instanceof HTMLMediaElement)
        return mediaSrcDesc?.set;
      if (typeof HTMLSourceElement !== "undefined" && el instanceof HTMLSourceElement)
        return sourceSrcDesc?.set;
      return null;
    };

    const resolveProxiedMedia = (rawUrl) => {
      if (typeof rawUrl !== "string") return null;
      const trimmed = rawUrl.trim();
      if (!trimmed || /^(?:blob:|data:|javascript:)/i.test(trimmed)) return null;
      let parsed;
      try {
        parsed = new URL(trimmed, window.location.href);
      } catch {
        return null;
      }
      if (parsed.origin !== window.location.origin) return null;
      if (!shouldProxySameOriginPath(parsed.pathname, "GET")) return null;
      return parsed;
    };

    const fetchMediaBlobUrl = (parsed) => {
      const key = `${parsed.pathname}${parsed.search}`;
      const cached = mediaBlobCache.get(key);
      if (cached) {
        mediaBlobCache.delete(key);
        mediaBlobCache.set(key, cached);
        return Promise.resolve(cached);
      }
      const existing = mediaInflight.get(key);
      if (existing) return existing;
      const session = getSession();
      if (!session) return Promise.resolve("");
      const promise = fetchOverSessionNoSw(session, parsed, { method: "GET" }, null)
        .then(async (res) => {
          if (!res.ok) return "";
          const blob = await res.blob();
          const blobUrl = URL.createObjectURL(blob);
          mediaBlobCache.set(key, blobUrl);
          while (mediaBlobCache.size > MAX_MEDIA_CACHE) {
            const oldestKey = mediaBlobCache.keys().next().value;
            const oldestUrl = mediaBlobCache.get(oldestKey);
            mediaBlobCache.delete(oldestKey);
            if (oldestUrl) {
              try {
                URL.revokeObjectURL(oldestUrl);
              } catch {
                // ignore
              }
            }
          }
          return blobUrl;
        })
        .catch(() => "")
        .finally(() => {
          mediaInflight.delete(key);
        });
      mediaInflight.set(key, promise);
      return promise;
    };

    const applyProxiedSrc = (el, rawUrl, nativeSet) => {
      const parsed = resolveProxiedMedia(rawUrl);
      if (!parsed) {
        el.__codexhostProxiedSrc = "";
        if (nativeSet) nativeSet.call(el, rawUrl);
        else origSetAttr.call(el, "src", rawUrl);
        return;
      }
      const key = `${parsed.pathname}${parsed.search}`;
      el.__codexhostProxiedSrc = key;
      const cached = mediaBlobCache.get(key);
      if (cached) {
        mediaBlobCache.delete(key);
        mediaBlobCache.set(key, cached);
        if (nativeSet) nativeSet.call(el, cached);
        else origSetAttr.call(el, "src", cached);
        return;
      }
      void fetchMediaBlobUrl(parsed).then((blobUrl) => {
        if (!blobUrl || el.__codexhostProxiedSrc !== key) return;
        if (nativeSet) nativeSet.call(el, blobUrl);
        else origSetAttr.call(el, "src", blobUrl);
      });
    };

    const patchProtoSrc = (Proto, desc) => {
      if (!Proto || !desc?.set || !desc.configurable) return;
      Object.defineProperty(Proto, "src", {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(val) {
          applyProxiedSrc(this, val, desc.set);
        },
      });
    };

    if (typeof HTMLImageElement !== "undefined")
      patchProtoSrc(HTMLImageElement.prototype, imgSrcDesc);
    if (typeof HTMLMediaElement !== "undefined")
      patchProtoSrc(HTMLMediaElement.prototype, mediaSrcDesc);
    if (typeof HTMLSourceElement !== "undefined")
      patchProtoSrc(HTMLSourceElement.prototype, sourceSrcDesc);

    Element.prototype.setAttribute = function ProxiedSetAttribute(name, value) {
      if (typeof name === "string" && name.toLowerCase() === "src") {
        const nativeSet = getNativeSetter(this);
        if (nativeSet) {
          applyProxiedSrc(this, String(value), nativeSet);
          return;
        }
      }
      return origSetAttr.call(this, name, value);
    };

    const rewriteNodeTree = (node) => {
      if (!node || node.nodeType !== 1) return;
      const nativeSet = getNativeSetter(node);
      if (nativeSet) {
        const attr = node.getAttribute("src");
        if (attr && resolveProxiedMedia(attr)) {
          applyProxiedSrc(node, attr, nativeSet);
        }
      }
      if (typeof node.querySelectorAll === "function") {
        for (const el of node.querySelectorAll("img[src],video[src],audio[src],source[src]")) {
          const setter = getNativeSetter(el);
          const attr = el.getAttribute("src");
          if (setter && attr && resolveProxiedMedia(attr)) {
            applyProxiedSrc(el, attr, setter);
          }
        }
      }
    };

    if (typeof MutationObserver === "function") {
      const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.type === "childList") {
            for (const added of m.addedNodes) rewriteNodeTree(added);
          } else if (m.type === "attributes" && m.attributeName === "src") {
            rewriteNodeTree(m.target);
          }
        }
      });
      obs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["src"],
      });
    }
  }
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

async function mountTargetWebApp({ setIntegrity, assetCdnPrefix = "" } = {}) {
  const [res, manifestIntegrity] = await Promise.all([
    fetch("/__codexhost_app_index__", { cache: "no-store" }),
    fetchAssetIntegrityManifest(),
  ]);
  if (!res.ok) {
    throw new Error(`Failed to load application shell (HTTP ${res.status})`);
  }
  const source = assetCdnPrefix ? "cdn" : res.headers.get("x-codexhost-asset-source") || "tunnel";
  const html = await res.text();

  const htmlIntegrity = extractHtmlIntegrityMap(html);
  const mergedIntegrity = mergeIntegrityMaps(htmlIntegrity, manifestIntegrity);
  if (typeof setIntegrity === "function" && Object.keys(mergedIntegrity).length > 0) {
    await setIntegrity(mergedIntegrity);
  }

  const parsed = new DOMParser().parseFromString(html, "text/html");

  if (parsed.title) {
    document.title = parsed.title;
  }

  // Copy stylesheets, modulepreloads, icons, and manifests from target head.
  const headNodes = parsed.head.querySelectorAll('link, style, meta[name="theme-color"]');
  for (const node of headNodes) {
    const clone = document.importNode(node, true);
    if (assetCdnPrefix && clone.nodeName === "LINK") {
      const href = clone.getAttribute("href");
      if (href) {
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
    for (const attr of Array.from(oldScript.attributes)) {
      const val =
        assetCdnPrefix && attr.name === "src"
          ? rewriteAssetAttrForCdn(attr.value, assetCdnPrefix)
          : attr.value;
      nextScript.setAttribute(attr.name, val);
    }
    if (assetCdnPrefix && nextScript.src && !nextScript.hasAttribute("crossorigin")) {
      nextScript.setAttribute("crossorigin", "anonymous");
    }
    if (!oldScript.src) {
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

class ShellApp {
  constructor() {
    this.session = null;
    this.swBridge = null;
    this.activeProfile = null;
    this.appMounted = false;
    this.cdnBaseUrl = "";
    this.assetSource = "";
    this._infoFallbackStarted = false;
    this.retryCountdownTimer = null;
    this.retryRemainingSec = 0;
    this.showManualForm = false;
    this.relayMode = "official"; // "official" | "self-hosted"
    this.showKey = false;
    this.formError = "";
    this.parsedFromLink = false;
    this.editingParsed = false;
    this.formState = { paste: "", relayUrl: "", hostId: "", key: "", pin: "", label: "" };
    this.view = { kind: "hosts" }; // hosts | connecting | offline | auth-error | error
    this.bannerHost = null;

    this.root = document.getElementById("shell-root");
    this._bindGlobalHandle();
    installWebSocketProxy(() => this.session);
    installFileUploadHook(() => this.session);
  }

  _bindGlobalHandle() {
    globalThis.__CODEXHOST_RELAY_V2__ = {
      disconnect: () => this.switchHost(),
      switchHost: () => this.switchHost(),
      getCurrentHostName: () =>
        this.activeProfile?.label?.trim() || shortHostLabel(this.activeProfile?.hostId || ""),
      getState: () => ({
        mounted: this.appMounted,
        sessionState: this.session?.state || "idle",
        appVersion: this.session?.meta?.appVersion || "",
        assetSource: this.assetSource,
        hostId: this.activeProfile?.hostId || "",
      }),
    };
  }

  init() {
    window.addEventListener("hashchange", () => {
      this._consumeLocationHash();
    });
    const probeForeground = () => {
      void this.session?.probeLiveness();
    };
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        probeForeground();
      }
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted || document.visibilityState === "visible") {
        probeForeground();
      }
    });
    window.addEventListener("online", probeForeground);
    if (this._consumeLocationHash()) {
      return;
    }

    const activeRef = loadActiveHostRef();
    if (activeRef) {
      const saved = loadSavedHosts().find(
        (h) => h.hostId === activeRef.hostId && h.relayUrl === activeRef.relayUrl,
      );
      if (saved) {
        this.connect(saved);
        return;
      }
      saveActiveHostRef(null);
    }

    this.view = { kind: "hosts" };
    this.render();
  }

  _consumeLocationHash() {
    // Read `#v=2&...` fragment and scrub it immediately so secret never lingers in URL/history.
    const rawHash = window.location.hash;
    if (!rawHash) return false;
    const hashProfile = parseFragmentProfile(rawHash);
    try {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {
      // ignore
    }
    if (!hashProfile) return false;
    const saved = upsertHost(hashProfile);
    this.connect(saved);
    return true;
  }

  switchHost() {
    this._stopCountdown();
    saveActiveHostRef(null);
    if (this.session) {
      this.session.close();
      this.session = null;
    }
    if (this.swBridge) {
      this.swBridge.unbind();
      this.swBridge = null;
    }
    if (this.appMounted) {
      // Cleanest reset once a target SPA has already executed its module graph.
      window.location.replace(window.location.pathname);
      return;
    }
    this.activeProfile = null;
    this.view = { kind: "hosts" };
    this.render();
  }

  connect(profile) {
    this._stopCountdown();
    if (this.session) {
      this.session.close();
      this.session = null;
    }
    this.activeProfile = profile;
    saveActiveHostRef(profile);
    this.cdnBaseUrl = "";
    this.assetSource = "";
    this._infoFallbackStarted = false;
    this.view = { kind: "connecting", step: "relay", version: profile.lastAppVersion || "" };
    this.render();

    const session = new RelayV2MuxSession({
      relayUrl: profile.relayUrl,
      hostId: profile.hostId,
      key: profile.key,
      pin: profile.pin || "",
      WebSocketImpl: NativeWebSocket,
      onStateChange: (ev) => this._onSessionState(session, ev),
    });
    this.session = session;
    session.start();
  }

  async _onSessionState(session, ev) {
    if (this.session !== session) return;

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
      } else if (!this._infoFallbackStarted && this.activeProfile?.relayUrl) {
        // Non-blocking fallback for older relays that do not include cdnBaseUrl in `paired`.
        this._infoFallbackStarted = true;
        void fetchRelayInfo(this.activeProfile.relayUrl).then((info) => {
          if (this.session !== session || this.cdnBaseUrl || !info.cdnBaseUrl) return;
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

      const appVersion = String(ev.meta?.appVersion || "dev");
      if (typeof ev.pairedCdnBaseUrl === "string" && ev.pairedCdnBaseUrl) {
        this.cdnBaseUrl = ev.pairedCdnBaseUrl;
        this.swBridge?.setCdnBaseUrl(this.cdnBaseUrl);
      }

      upsertHost({
        ...this.activeProfile,
        lastConnectedAt: Date.now(),
        lastAppVersion: appVersion,
      });

      // Seamless 60s E2EE session continuity: keep the bound Service Worker, active inner
      // streams, and mounted SPA completely intact without unbinding/rebinding or reloading.
      if (ev.resumed && (this.appMounted || this.swBridge)) {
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
        let swUnavailable = !("serviceWorker" in navigator);
        if (!swUnavailable) {
          try {
            this.swBridge = await registerAndBindServiceWorker(session, {
              appVersion,
              cdnBaseUrl: this.cdnBaseUrl,
            });
          } catch {
            swUnavailable = true;
          }
        }
        if (this.session !== session) return;

        if (swUnavailable) {
          if (!this.cdnBaseUrl && this.activeProfile?.relayUrl) {
            const info = await fetchRelayInfo(this.activeProfile.relayUrl);
            if (this.session !== session) return;
            if (info.cdnBaseUrl) this.cdnBaseUrl = info.cdnBaseUrl;
          }
          if (!this.cdnBaseUrl) {
            this.view = { kind: "error", reason: "sw-unsupported", message: "" };
            this.render();
            return;
          }
          installNoSwHttpProxy(() => this.session);
          if (!this.appMounted) {
            const resolvedCdnBase = new URL(this.cdnBaseUrl, window.location.origin)
              .toString()
              .replace(/\/+$/, "");
            const assetCdnPrefix = `${resolvedCdnBase}/${encodeURIComponent(appVersion)}`;
            const { source } = await mountTargetWebApp({ assetCdnPrefix });
            this.assetSource = source;
            this.appMounted = true;
          }
          return;
        }

        if (!this.appMounted) {
          const { source } = await mountTargetWebApp({
            setIntegrity: (map) => this.swBridge?.setIntegrity(map),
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
      if (this.appMounted) {
        this._updateRuntimeBanner(ev.state === "offline" ? "offline" : "reconnecting");
        return;
      }
      const retryInMs = typeof ev.retryInMs === "number" ? ev.retryInMs : 0;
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
      this._stopCountdown();
      if (this.appMounted) {
        this._updateRuntimeBanner("auth-error");
        return;
      }
      this.view = { kind: "auth-error", message: ev.message || "" };
      this.render();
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
    if (this.view.reason === "too-many") return t("statusTooManyDesc", { sec });
    if (this.view.reason === "sw-unsupported") return t("statusNoSwDesc");
    return this.view.message || t("statusErrorDesc");
  }

  _updateRuntimeBanner(mode) {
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
      mode === "offline"
        ? t("bannerOffline")
        : mode === "auth-error"
          ? t("bannerAuthError")
          : t("bannerReconnecting");
    const isError = mode === "auth-error";
    const shadow = this.bannerHost.shadowRoot;
    const dot = isError ? "#dc2626" : "#d97706";
    const dotDark = isError ? "#f87171" : "#f59e0b";
    shadow.innerHTML = `<style>:host{color-scheme:light dark;--bg:rgba(255,255,255,.92);--fg:#111318;--muted:#525866;--bd:rgba(15,17,21,.095);--sep:rgba(15,17,21,.1);--hv:rgba(15,17,21,.05);--acc:#2563eb;--acc-h:#1d4ed8;--afg:#fff;--dot:${dot}}@media (prefers-color-scheme:dark){:host{--bg:rgba(21,22,26,.92);--fg:#f3f4f6;--muted:#a8aebc;--bd:rgba(255,255,255,.11);--sep:rgba(255,255,255,.11);--hv:rgba(255,255,255,.07);--acc:#2f6feb;--acc-h:#3b7bf6;--afg:#fff;--dot:${dotDark}}}.bar{position:fixed;top:max(12px,env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:2147483646;display:inline-flex;align-items:center;gap:9px;max-width:calc(100vw - 24px);padding:4px 4px 4px 12px;border-radius:10px;border:1px solid var(--bd);background:var(--bg);color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.04),0 10px 26px -10px rgba(0,0,0,.22);font:500 12.5px/18px -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","PingFang SC",sans-serif;letter-spacing:-0.01em;-webkit-font-smoothing:antialiased;backdrop-filter:blur(16px) saturate(150%);-webkit-backdrop-filter:blur(16px) saturate(150%)}.dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--dot);${!isError ? "animation:p 1.6s ease-in-out infinite;" : ""}}.msg{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sep{width:1px;height:14px;background:var(--sep);flex:none}.act{display:inline-flex;align-items:center;gap:3px;flex:none}button{height:28px;border:none;background:transparent;color:var(--muted);border-radius:6px;padding:0 10px;font-family:inherit;font-size:12px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;touch-action:manipulation;user-select:none;-webkit-user-select:none;transition:background-color 130ms ease,color 130ms ease}button.primary{background:var(--acc);color:var(--afg)}button:active{transform:scale(.97)}button:focus-visible{outline:2px solid var(--acc);outline-offset:1px}@media (hover:hover) and (pointer:fine){button:hover{background:var(--hv);color:var(--fg)}button.primary:hover{background:var(--acc-h);color:var(--afg)}}@media (prefers-reduced-transparency:reduce){.bar{background:#fff;backdrop-filter:none;-webkit-backdrop-filter:none}}@media (prefers-reduced-transparency:reduce) and (prefers-color-scheme:dark){.bar{background:#15161a}}@media (prefers-reduced-motion:reduce){.dot{animation:none}}@keyframes p{0%,100%{opacity:1}50%{opacity:.38}}</style><div class="bar" role="status"><span class="dot" aria-hidden="true"></span><span class="msg">${escapeHtml(text)}</span><span class="sep" aria-hidden="true"></span><span class="act">${!isError ? `<button type="button" class="primary" id="retry">${escapeHtml(t("bannerRetry"))}</button>` : ""}<button type="button" class="${isError ? "primary" : ""}" id="switch">${escapeHtml(t("bannerSwitch"))}</button></span></div>`;
    shadow.getElementById("retry")?.addEventListener("click", () => this.session?.retryNow());
    shadow.getElementById("switch")?.addEventListener("click", () => this.switchHost());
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
    this.relayMode = "official";
    this.showKey = false;
    this.formError = "";
    this.parsedFromLink = false;
    this.editingParsed = false;
    this.formState = { paste: "", relayUrl: "", hostId: "", key: "", pin: "", label: "" };
  }

  _applyParsedLink(rawValue) {
    const parsed = parseFragmentProfile(rawValue);
    if (!parsed) return false;
    const official = isOfficialRelayUrl(parsed.relayUrl);
    this.relayMode = official ? "official" : "self-hosted";
    Object.assign(this.formState, {
      paste: rawValue,
      relayUrl: official ? OFFICIAL_RELAY_URL : parsed.relayUrl,
      hostId: parsed.hostId,
      key: parsed.key,
      pin: parsed.pin,
      label: parsed.label || this.formState.label || "",
    });
    this.parsedFromLink = true;
    this.editingParsed = false;
    this.formError = "";
    this.render();
    return true;
  }

  render() {
    if (!this.root) return;
    document.documentElement.lang = currentLang === "zh" ? "zh-CN" : "en";

    let panelClass = "panel";
    let bodyHtml = "";
    if (this.view.kind === "connecting") {
      panelClass = "panel load-panel";
      bodyHtml = this._renderConnectingView();
    } else if (this.view.kind === "hosts") {
      const hosts = loadSavedHosts();
      if (hosts.length > 0 && !this.showManualForm) {
        panelClass = "panel";
        bodyHtml = this._renderHostsList(hosts);
      } else {
        panelClass = "panel add-panel";
        bodyHtml = this._renderAddView(hosts);
      }
    } else {
      panelClass = "panel err-panel";
      bodyHtml = this._renderStatusView();
    }

    const trustClass = currentLang === "en" ? "uc" : "";

    this.root.innerHTML = `
      <main class="stage">
        <header class="topbar">
          <div class="brand">
            <span class="mark" aria-hidden="true">${BRAND_SVG}</span>
            <span class="bname">CodexHost</span>
          </div>
          <div class="topmeta">
            <span class="status-ind"><span class="sdot ok" aria-hidden="true"></span><span class="${trustClass}">${escapeHtml(t("trustBadge"))}</span></span>
            <span class="topsep" aria-hidden="true"></span>
            <div class="ltoggle" role="group" aria-label="Language">
              <button type="button" class="lbtn ${currentLang === "zh" ? "on" : ""}" data-action="set-lang" data-lang="zh" aria-pressed="${currentLang === "zh"}">中文</button>
              <span class="lslash" aria-hidden="true">/</span>
              <button type="button" class="lbtn en ${currentLang === "en" ? "on" : ""}" data-action="set-lang" data-lang="en" aria-pressed="${currentLang === "en"}">EN</button>
            </div>
          </div>
        </header>

        <section class="${panelClass}" aria-live="polite">${bodyHtml}</section>

        <footer class="foot">
          <p><span class="ficon" aria-hidden="true">${LOCK_SVG}</span>${escapeHtml(t("securityNote"))}</p>
        </footer>
      </main>
    `;

    this._wireEvents();
  }

  _renderConnectingView() {
    const profile = this.activeProfile;
    const step = this.view.step;
    const relayDone = step === "handshake" || step === "load";
    const handshakeDone = step === "load";
    const progress = step === "load" ? 0.86 : step === "handshake" ? 0.56 : 0.24;
    const relayHost = formatRelayHost(profile?.relayUrl || "");
    const hostName = profile?.label || shortHostLabel(profile?.hostId);

    const showVersion = step === "load" && this.view.version;
    const headline =
      step === "relay"
        ? t("statusConnecting", { host: hostName })
        : step === "handshake"
          ? t("statusHandshaking")
          : showVersion
            ? t("statusLoading")
            : t("statusLoadingGeneric");

    const loadDetail =
      step === "load" ? (this.view.hasCdn ? t("sourceCdn") : t("sourceTunnel")) : "";

    return `
      <div class="load-head">
        <div class="load-title-row">
          <span class="spin-wrap" aria-hidden="true">${SPINNER_SVG}</span>
          <h1 class="ptitle">${escapeHtml(headline)}</h1>
          ${showVersion ? `<span class="ver mono">v${escapeHtml(this.view.version)}</span>` : ""}
        </div>
        <p class="pmeta tabular">
          <span class="mhost">${escapeHtml(hostName)}</span>
          <span class="sep" aria-hidden="true">/</span>
          <span class="mrel mono">${escapeHtml(relayHost)}</span>
        </p>
      </div>

      <div class="track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress * 100)}">
        <div class="tfill" style="--p:${progress}"></div>
      </div>

      <ol class="steps" aria-label="Connection progress">
        ${renderStep(t("stepRelay"), relayDone ? t("stepDoneRelay") : relayHost, relayDone ? "ok" : "on", !relayDone)}
        ${renderStep(t("stepHandshake"), handshakeDone ? t("stepDoneHandshake") : step === "handshake" ? t("stepActive") : "", handshakeDone ? "ok" : step === "handshake" ? "on" : "wait", false)}
        ${renderStep(t("stepLoad"), loadDetail, step === "load" ? "on" : "wait", false)}
      </ol>

      <div class="load-act">
        <button type="button" class="btn sec sm" data-action="switch-host">${escapeHtml(t("btnSwitchHost"))}</button>
      </div>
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
            : reason === "too-many"
              ? "tooMany"
              : kind === "reconnecting"
                ? "reconnecting"
                : "error";

    const [titleKey, badgeKey, baseCode, recKey] = STATUS_SPECS[key];
    const diagCode = key === "error" && reason === "boot-failed" ? "SHELL_BOOT_ERROR" : baseCode;
    const desc = isAuth ? t("statusAuthDesc") : this._statusDescText();
    const tone = isAuth || kind === "error" ? "err" : "warn";
    const hostName = profile?.label || shortHostLabel(profile?.hostId);
    const relayHost = formatRelayHost(profile?.relayUrl || "");
    const hostIdText = truncateHostId(profile?.hostId || "");

    const rows = [
      [t("diagComputer"), escapeHtml(hostName)],
      [t("diagRelay"), `<span class="mono">${escapeHtml(relayHost || "—")}</span>`],
      ...(hostIdText
        ? [[t("diagHostId"), `<span class="mono">${escapeHtml(hostIdText)}</span>`]]
        : []),
      [
        t("diagStatus"),
        `<span class="diag-code mono"><span class="sdot ${tone}" aria-hidden="true"></span><span>${escapeHtml(diagCode)}</span></span>`,
      ],
    ];

    const rtitleClass = currentLang === "en" ? "rtitle uc" : "rtitle";

    return `
      <div class="err-head">
        <div class="err-top">
          <h1 class="ptitle">${escapeHtml(t(titleKey))}</h1>
          <span class="status-ind"><span class="sdot ${tone}" aria-hidden="true"></span><span>${escapeHtml(t(badgeKey))}</span></span>
        </div>
        <p class="desc tabular" data-retry-desc>${escapeHtml(desc)}</p>
      </div>

      <dl class="diag">
        ${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join("")}
      </dl>

      <div class="rec">
        <p class="${rtitleClass}">${escapeHtml(t("recoveryTitle"))}</p>
        <ul>
          ${t(recKey)
            .split("|")
            .map(
              (line) =>
                `<li><span class="rdot" aria-hidden="true"></span><span>${escapeHtml(line)}</span></li>`,
            )
            .join("")}
        </ul>
      </div>

      <div class="err-act">
        ${!isAuth ? `<button type="button" class="btn pri" data-action="retry-now">${RETRY_SVG}<span>${escapeHtml(t("btnRetryNow"))}</span></button>` : ""}
        <button type="button" class="btn ${isAuth ? "pri" : "sec"}" data-action="switch-host">${escapeHtml(t("btnSwitchHost"))}</button>
      </div>
    `;
  }

  _renderHostsList(hosts) {
    return `
      <div class="hosts-head">
        <div class="tgroup">
          <h1 class="ptitle">${escapeHtml(t("hostsTitle"))}</h1>
          <span class="mcount tabular">${hosts.length}</span>
        </div>
        <button type="button" class="btn pri sm" data-action="toggle-manual">
          ${PLUS_SVG}<span>${escapeHtml(t("btnAddHost"))}</span>
        </button>
      </div>
      <ul class="hosts">
        ${hosts
          .map((host, idx) => {
            const name = host.label || shortHostLabel(host.hostId);
            const seen = host.lastConnectedAt
              ? formatRelativeTime(host.lastConnectedAt)
              : t("neverConnected");
            const dotTone = host.lastConnectedAt ? "ok" : "";
            return `
          <li class="host-row">
            <div class="hid">
              <span class="hdot-col" aria-hidden="true"><span class="sdot ${dotTone}"></span></span>
              <div class="hmain">
                <div class="htrow">
                  <span class="hname">${escapeHtml(name)}</span>
                  ${host.lastAppVersion ? `<span class="ver mono">v${escapeHtml(host.lastAppVersion)}</span>` : ""}
                </div>
                <div class="hmeta tabular">
                  <span class="hrel mono">${escapeHtml(formatRelayHost(host.relayUrl))}</span>
                  <span class="sep" aria-hidden="true">/</span>
                  <span class="hseen">${escapeHtml(seen)}</span>
                </div>
              </div>
            </div>
            <div class="hact">
              <button type="button" class="btn sec sm" data-action="connect-host" data-idx="${idx}">${escapeHtml(t("btnConnect"))}</button>
              <button type="button" class="btn ico" data-action="remove-host" data-idx="${idx}" aria-label="${escapeAttr(t("btnRemove"))}" title="${escapeAttr(t("btnRemove"))}">${TRASH_SVG}</button>
            </div>
          </li>`;
          })
          .join("")}
      </ul>
    `;
  }

  _renderAddView(hosts) {
    const hasSaved = hosts.length > 0;
    const isSelfHosted = this.relayMode === "self-hosted";
    const showPin =
      isSelfHosted &&
      (isIpLiteralUrl(this.formState.relayUrl) || Boolean(this.formState.pin.trim()));
    const canSubmit = this._canSubmitManual();
    const showParsedSummary = this.parsedFromLink && !this.editingParsed;

    const headHtml = hasSaved
      ? `
        <div class="add-head">
          <div class="add-head-left">
            <button type="button" class="back-btn" data-action="toggle-manual" aria-label="${escapeAttr(t("btnBack"))}" title="${escapeAttr(t("btnBack"))}">${BACK_SVG}</button>
            <h1 class="ptitle">${escapeHtml(t("addTitle"))}</h1>
          </div>
          <span class="mcount tabular">${escapeHtml(t("hostsSavedCount", { n: hosts.length }))}</span>
        </div>
      `
      : `
        <div class="load-head">
          <h1 class="ptitle">${escapeHtml(t("addEmptyTitle"))}</h1>
          <p class="desc">${escapeHtml(t("addEmptyDesc"))}</p>
        </div>
      `;

    if (showParsedSummary) {
      const effectiveRelay = isSelfHosted ? this.formState.relayUrl.trim() : OFFICIAL_RELAY_URL;
      const relayHost = formatRelayHost(effectiveRelay);
      const relayTagText = isSelfHosted ? t("parsedRelaySelf") : t("parsedRelayOfficial");
      const displayName = this.formState.label || shortHostLabel(this.formState.hostId);
      const keyDisplay = this.showKey ? this.formState.key : maskAccessKey(this.formState.key);

      return `
        ${headHtml}
        <form class="add-form" data-manual-form>
          <div class="notice ok" role="status">
            <span class="notice-main"><span class="bico" aria-hidden="true">${CHECK_SVG}</span><span>${escapeHtml(t("parsedBanner"))}</span></span>
            <button type="button" class="link-btn" data-action="repaste-link">${escapeHtml(t("parsedRepaste"))}</button>
          </div>

          <div class="parsed-head">
            <div class="parsed-name-wrap">
              <span class="parsed-ico" aria-hidden="true">${COMPUTER_SVG}</span>
              <input type="text" name="label" class="parsed-name-inp" value="${escapeAttr(displayName)}" aria-label="${escapeAttr(t("nameLabel"))}" autocomplete="off" enterkeyhint="go" />
            </div>
            <span class="status-ind"><span class="sdot ok" aria-hidden="true"></span><span>${escapeHtml(t("parsedReady"))}</span></span>
          </div>

          <dl class="diag">
            <dt>${escapeHtml(t("relayModeLabel"))}</dt>
            <dd>
              <span class="mono">${escapeHtml(relayHost)}</span>
              <span class="status-ind"><span class="sdot ${isSelfHosted ? "" : "ok"}" aria-hidden="true"></span><span>${escapeHtml(relayTagText)}</span></span>
            </dd>
            <dt>${escapeHtml(t("hostLabel"))}</dt>
            <dd><span class="mono">${escapeHtml(this.formState.hostId)}</span></dd>
            <dt>${escapeHtml(t("keyLabel"))}</dt>
            <dd>
              <span class="key-inline">
                <span class="mono" data-parsed-key>${escapeHtml(keyDisplay)}</span>
                <button type="button" class="eye-inline" data-action="toggle-key-visibility" aria-label="${escapeAttr(t("keyLabel"))}" aria-pressed="${this.showKey}">${this.showKey ? EYE_OFF_SVG : EYE_SVG}</button>
              </span>
            </dd>
            ${
              this.formState.pin.trim()
                ? `<dt>${escapeHtml(t("parsedPinLabel"))}</dt><dd><span class="mono">${escapeHtml(truncateHostId(this.formState.pin.trim()))}</span></dd>`
                : ""
            }
          </dl>

          <div class="parsed-util">
            <span>${escapeHtml(t("parsedSaveNote"))}</span>
            <button type="button" class="link-btn muted" data-action="edit-parsed">${escapeHtml(t("parsedEditRaw"))}</button>
          </div>

          ${this.formError ? `<div class="notice err" role="alert"><span class="notice-main"><span class="bico" aria-hidden="true">${ALERT_SM_SVG}</span><span>${escapeHtml(this.formError)}</span></span></div>` : ""}

          <div class="act-row">
            <span class="act-hint">${escapeHtml(t("hintParsedReady"))}</span>
            <div class="act-btns">
              ${hasSaved ? `<button type="button" class="btn sec" data-action="toggle-manual">${escapeHtml(t("btnCancel"))}</button>` : ""}
              <button type="submit" class="btn pri" data-submit-btn>${escapeHtml(t("manualSubmit"))}</button>
            </div>
          </div>
        </form>
      `;
    }

    return `
      ${headHtml}
      <form class="add-form" data-manual-form>
        <div class="fld">
          <div class="flbl-row">
            <label class="flbl" for="ch-paste">${escapeHtml(t("pasteLinkLabel"))}</label>
            <span class="fopt">${escapeHtml(t("pasteLinkMeta"))}</span>
          </div>
          <div class="iwrap">
            <span class="ilead" aria-hidden="true">${LINK_SVG}</span>
            <input id="ch-paste" type="text" name="paste" class="inp lead trail-txt mono" value="${escapeAttr(this.formState.paste)}" placeholder="${escapeAttr(t("pasteLinkPlaceholder"))}" ${NO_AUTO} enterkeyhint="next" />
            <button type="button" class="itrail paste-btn" data-action="paste-clipboard">${escapeHtml(t("btnPaste"))}</button>
          </div>
          <span class="fnote">${escapeHtml(t("pasteLinkHint"))}</span>
        </div>

        <div class="ordiv" aria-hidden="true"><span>${escapeHtml(t("orManual"))}</span></div>

        <div class="mode-row">
          <div class="mode-left">
            <span class="flbl">${escapeHtml(t("relayModeLabel"))}</span>
            ${
              !isSelfHosted
                ? `<span class="status-ind"><span class="sdot ok" aria-hidden="true"></span><span class="mono">${OFFICIAL_RELAY_HOST}</span></span>`
                : ""
            }
          </div>
          <div class="seg" role="tablist" aria-label="${escapeAttr(t("relayModeLabel"))}">
            <button type="button" role="tab" class="seg-btn ${!isSelfHosted ? "on" : ""}" aria-selected="${!isSelfHosted}" data-action="set-relay-mode" data-mode="official">${escapeHtml(t("relayOfficial"))}</button>
            <button type="button" role="tab" class="seg-btn ${isSelfHosted ? "on" : ""}" aria-selected="${isSelfHosted}" data-action="set-relay-mode" data-mode="self-hosted">${escapeHtml(t("relaySelfHosted"))}</button>
          </div>
        </div>

        <div class="fields-stack">
          ${
            isSelfHosted
              ? `
            <label class="fld">
              <span class="flbl">${escapeHtml(t("relaySelfLabel"))}</span>
              <input type="url" name="relayUrl" class="inp mono" value="${escapeAttr(this.formState.relayUrl)}" placeholder="${escapeAttr(t("relaySelfPlaceholder"))}" ${NO_AUTO} required />
              <span class="fnote">${escapeHtml(t("relaySelfHint"))}</span>
            </label>
          `
              : ""
          }

          ${
            showPin
              ? `
            <label class="fld">
              <div class="flbl-row">
                <span class="flbl">${escapeHtml(t("pinLabel"))}</span>
                <span class="fopt">${escapeHtml(t("pinIpAuto"))}</span>
              </div>
              <input type="text" name="pin" class="inp mono" value="${escapeAttr(this.formState.pin)}" placeholder="${escapeAttr(t("pinPlaceholder"))}" ${NO_AUTO} />
              <span class="fnote">${escapeHtml(t("pinHint"))}</span>
            </label>
          `
              : ""
          }

          <label class="fld">
            <span class="flbl">${escapeHtml(t("hostLabel"))}</span>
            <input type="text" name="hostId" class="inp mono" value="${escapeAttr(this.formState.hostId)}" placeholder="${escapeAttr(t("hostPlaceholder"))}" ${NO_AUTO} required />
          </label>

          <label class="fld">
            <span class="flbl">${escapeHtml(t("keyLabel"))}</span>
            <div class="iwrap">
              <input type="${this.showKey ? "text" : "password"}" name="key" class="inp mono trail" value="${escapeAttr(this.formState.key)}" placeholder="${escapeAttr(t("keyPlaceholder"))}" ${NO_AUTO} required />
              <button type="button" class="itrail" data-action="toggle-key-visibility" aria-label="${escapeAttr(t("keyLabel"))}" aria-pressed="${this.showKey}">${this.showKey ? EYE_OFF_SVG : EYE_SVG}</button>
            </div>
          </label>

          <label class="fld">
            <span class="flbl-left"><span class="flbl">${escapeHtml(t("nameLabel"))}</span><span class="fopt">${escapeHtml(t("optionalLabel"))}</span></span>
            <input type="text" name="label" class="inp" value="${escapeAttr(this.formState.label)}" placeholder="${escapeAttr(t("namePlaceholder"))}" autocomplete="off" enterkeyhint="go" />
          </label>
        </div>

        ${this.formError ? `<div class="notice err" role="alert"><span class="notice-main"><span class="bico" aria-hidden="true">${ALERT_SM_SVG}</span><span>${escapeHtml(this.formError)}</span></span></div>` : ""}

        <div class="act-row">
          <span class="act-hint">${escapeHtml(isSelfHosted ? t("hintSelfHosted") : t("hintOfficialReady"))}</span>
          <div class="act-btns">
            ${hasSaved ? `<button type="button" class="btn sec" data-action="toggle-manual">${escapeHtml(t("btnCancel"))}</button>` : ""}
            <button type="submit" class="btn pri" data-submit-btn ${canSubmit ? "" : "disabled"}>${escapeHtml(t("manualSubmit"))}</button>
          </div>
        </div>
      </form>
    `;
  }

  _wireEvents() {
    if (!this.root) return;

    this.root.onclick = (event) => {
      const btn = event.target?.closest?.("[data-action]");
      if (!btn || !this.root.contains(btn)) return;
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
      } else if (action === "toggle-manual") {
        this.showManualForm = !this.showManualForm;
        this._resetForm();
        this.render();
      } else if (action === "set-relay-mode") {
        const mode = btn.getAttribute("data-mode");
        if (mode !== "official" && mode !== "self-hosted") return;
        if (mode === this.relayMode) return;
        this.relayMode = mode;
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
                if (pasteInput) {
                  pasteInput.value = cleaned;
                  pasteInput.focus();
                }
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
        this.render();
      } else if (action === "connect-host" || action === "remove-host") {
        const host = loadSavedHosts()[Number(btn.getAttribute("data-idx"))];
        if (!host) return;
        if (action === "connect-host") {
          this.connect(host);
        } else {
          removeHost(host.hostId, host.relayUrl);
          this.render();
        }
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
    };

    const form = this.root.querySelector("[data-manual-form]");
    if (form) {
      form.addEventListener("input", (event) => {
        const target = event.target;
        const name = target?.name;
        if (!name || !(name in this.formState)) return;

        const prevPinVisible =
          this.relayMode === "self-hosted" &&
          (isIpLiteralUrl(this.formState.relayUrl) || Boolean(this.formState.pin.trim()));

        this.formState[name] = target.value;

        if (name === "paste") {
          if (this._applyParsedLink(target.value)) return;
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
        const relayUrl =
          this.relayMode === "official" ? OFFICIAL_RELAY_URL : this.formState.relayUrl.trim();
        const hostId = this.formState.hostId.trim();
        const key = this.formState.key.trim();
        const label = this.formState.label.trim();
        const pin = this.relayMode === "self-hosted" ? this.formState.pin.trim() : "";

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

        const saved = upsertHost({ relayUrl, hostId, key, pin, label });
        this.showManualForm = false;
        this._resetForm();
        this.connect(saved);
      });
    }
  }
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

function truncateHostId(hostId) {
  if (!hostId) return "";
  if (hostId.length <= 16) return hostId;
  return `${hostId.slice(0, 8)}…${hostId.slice(-6)}`;
}

function renderStep(label, value, status, monoValue = false) {
  const markInner =
    status === "ok"
      ? CHECK_SM_SVG
      : status === "on"
        ? '<span class="pulse"></span>'
        : '<span class="wdot"></span>';
  const valCls = monoValue ? "sval mono" : "sval tabular";
  return `<li class="s-${status}"><span class="smark" aria-hidden="true">${markInner}</span><span class="slbl">${escapeHtml(label)}</span>${value ? `<span class="${valCls}">${escapeHtml(value)}</span>` : ""}</li>`;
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

/* Monochrome crisp inline SVG icons (consistent stroke weight) */
const svgIcon = (d, s = 18, w = 1.8) =>
  `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const BRAND_SVG = svgIcon(
  '<rect x="3" y="4" width="18" height="12" rx="2.5"/><path d="M8 20h8M12 16v4M8.5 9.5l2 2-2 2M12.5 13.5h3"/>',
  18,
);
const SPINNER_SVG = `<svg class="spin" viewBox="0 0 24 24" width="16" height="16" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-opacity="0.18" stroke-width="2.2"/><path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`;
const P_CHECK = '<path d="M5 12.5l4.5 4.5L19 7.5"/>';
const P_ALERT = '<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>';
const LOCK_SVG = svgIcon(
  '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  12,
);
const CHECK_SVG = svgIcon(P_CHECK, 14, 2.2);
const CHECK_SM_SVG = svgIcon(P_CHECK, 13, 2.4);
const COMPUTER_SVG = svgIcon(
  '<rect x="3" y="4" width="18" height="12" rx="2.2"/><path d="M8 20h8M12 16v4"/>',
  17,
  1.75,
);
const PLUS_SVG = svgIcon('<path d="M12 5v14M5 12h14"/>', 14, 2);
const BACK_SVG = svgIcon('<path d="M15 18l-6-6 6-6"/>', 16, 1.9);
const LINK_SVG = svgIcon(
  '<path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11.2 4.7M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07l1.6-1.6"/>',
  14,
);
const TRASH_SVG = svgIcon(
  '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/>',
  14.5,
);
const RETRY_SVG = svgIcon('<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5"/>', 14, 1.9);
const ALERT_SM_SVG = svgIcon(P_ALERT, 15);
const P_EYE = '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/>';
const EYE_SVG = svgIcon(`${P_EYE}<circle cx="12" cy="12" r="3"/>`, 14.5);
const EYE_OFF_SVG = svgIcon(`${P_EYE}<path d="M3 3l18 18"/>`, 14.5);

const NO_AUTO = 'autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"';
const STATUS_SPECS = {
  auth: ["statusAuthTitle", "badgeActionReq", "AUTH_KEY_REJECTED", "recAuth"],
  noSw: ["statusNoSwTitle", "badgeBrowserLimit", "SW_UNAVAILABLE", "recNoSw"],
  offline: ["statusOfflineTitle", "badgeAutoRetry", "HOST_OFFLINE", "recOffline"],
  draining: ["statusDrainingTitle", "badgeAutoRetry", "RELAY_DRAINING", "recTransient"],
  tooMany: ["statusTooManyTitle", "badgeAutoRetry", "SESSION_LIMIT", "recTooMany"],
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
