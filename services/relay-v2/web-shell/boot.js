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

import { extractHtmlIntegrityMap, mergeIntegrityMaps } from "./crypto.js";
import { RelayV2MuxSession, buildRelayInfoUrl } from "./mux.js";

const STORAGE_KEY = "codexhost.relayV2.hosts.v1";
const ACTIVE_HOST_KEY = "codexhost.relayV2.activeHost.v1";
const LANG_STORAGE_KEY = "codexhost.relayV2.lang";
const STREAM_BODY_THRESHOLD = 32 * 1024;
const SUPPORTS_GZIP_DECOMPRESS = typeof DecompressionStream === "function";
const NativeWebSocket = globalThis.WebSocket;
const NativeFetch =
  typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
const NativeEventSource = globalThis.EventSource;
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
const NO_SW_NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const I18N = {
  zh: {
    brandSub: "端到端加密远程访问",
    langToggle: "EN",
    stepRelay: "连接中转节点",
    stepHandshake: "端到端加密握手",
    stepLoad: "加载匹配版本界面",
    statusConnecting: "正在连接中转服务器…",
    statusHandshaking: "正在完成安全握手…",
    statusLoadingCdn: "正在从 CDN 加载 v{version} 界面…",
    statusLoadingTunnel: "正在通过加密隧道加载 v{version} 界面…",
    statusLoadingGeneric: "正在加载界面…",
    statusOfflineTitle: "电脑当前离线",
    statusOfflineDesc: "正在等待目标电脑上线，{sec} 秒后自动重连。请确认电脑已开机并开启了中转。",
    statusDrainingTitle: "中转节点正在维护重启",
    statusDrainingDesc: "正在自动切换连接，预计 {sec} 秒后恢复。",
    statusReconnectingTitle: "连接已中断，正在重连",
    statusReconnectingDesc: "网络波动或隧道断开，{sec} 秒后自动重试。",
    statusTooManyTitle: "该电脑的远程连接数已满",
    statusTooManyDesc: "请先关闭其他设备上多余的页面，{sec} 秒后自动重试。",
    statusAuthTitle: "访问密钥无效或已更新",
    statusAuthDesc:
      "这台电脑可能已重新生成访问令牌。请回到电脑的「连接设备」重新扫码或粘贴新链接。",
    statusErrorTitle: "无法建立连接",
    statusErrorDesc: "请检查中转地址与网络状态后重试。",
    statusNoSwTitle: "当前浏览器禁用了 Service Worker",
    statusNoSwDesc:
      "当前浏览器（如 iOS 无痕模式、微信/夸克/Chrome 等内置内核）禁用了 Service Worker，且该自建中转未配置静态资源镜像。请改用系统 Safari 普通模式或桌面浏览器打开此链接。",
    btnRetryNow: "立即重试",
    btnSwitchHost: "切换电脑",
    btnConnect: "连接",
    btnRemove: "移除",
    btnAddHost: "添加电脑",
    btnCancel: "取消",
    hostsTitle: "已保存的电脑",
    hostsEmptyTitle: "准备远程连接你的电脑",
    hostsEmptyDesc:
      "在电脑端 CodexHost 打开「设置 → 连接设备」，启用新一代中转并扫描二维码即可秒开。",
    manualToggle: "手动粘贴链接或输入参数",
    pasteLinkLabel: "粘贴远程访问链接",
    pasteLinkPlaceholder: "https://app.chost.dev/#v=2&relay=...&host=...&key=...",
    relayLabel: "中转地址",
    relayPlaceholder: "https://relay.chost.dev",
    hostLabel: "电脑 ID",
    hostPlaceholder: "例如 abcdef123456...",
    keyLabel: "访问密钥",
    keyPlaceholder: "输入或从链接自动识别",
    nameLabel: "备注名称（可选）",
    namePlaceholder: "例如 办公室 Mac Studio",
    manualSubmit: "保存并连接",
    invalidForm: "请填写有效的中转地址、电脑 ID 与访问密钥。",
    parsedHint: "已从链接自动识别连接参数",
    lastSeen: "上次版本 v{version}",
    neverConnected: "尚未连接",
    sourceCdn: "CDN 极速加载",
    sourceTunnel: "安全隧道回退",
    bannerReconnecting: "连接已断开，正在重连电脑…",
    bannerOffline: "电脑离线，正在等待上线…",
    bannerAuthError: "访问密钥失效，请重新扫码。",
    bannerRetry: "重试",
    bannerSwitch: "切换电脑",
    securityNote: "密钥仅保存在当前浏览器本地，中转节点仅转发密文。",
  },
  en: {
    brandSub: "End-to-end encrypted remote access",
    langToggle: "中文",
    stepRelay: "Connect to relay",
    stepHandshake: "Encrypted handshake",
    stepLoad: "Load version-matched UI",
    statusConnecting: "Connecting to relay server…",
    statusHandshaking: "Completing encrypted handshake…",
    statusLoadingCdn: "Loading UI v{version} from CDN…",
    statusLoadingTunnel: "Loading UI v{version} via encrypted tunnel…",
    statusLoadingGeneric: "Loading interface…",
    statusOfflineTitle: "Computer is offline",
    statusOfflineDesc: "Waiting for your computer to come online. Retrying in {sec}s.",
    statusDrainingTitle: "Relay node restarting",
    statusDrainingDesc: "Reconnecting automatically in {sec}s.",
    statusReconnectingTitle: "Connection interrupted",
    statusReconnectingDesc: "Reconnecting automatically in {sec}s.",
    statusTooManyTitle: "Too many active sessions",
    statusTooManyDesc: "Close unused tabs on other devices. Retrying in {sec}s.",
    statusAuthTitle: "Access key rejected",
    statusAuthDesc:
      "The computer may have regenerated its access token. Scan a fresh QR code in Connect Devices.",
    statusErrorTitle: "Unable to connect",
    statusErrorDesc: "Check the relay address and network connection, then try again.",
    statusNoSwTitle: "Browser restricts tunnel mode",
    statusNoSwDesc:
      "This browser (such as iOS Private Browsing or an iOS third-party/in-app browser) disables Service Worker, and this self-hosted relay has no static asset CDN configured. Open this link in standard Safari or a desktop browser.",
    btnRetryNow: "Retry now",
    btnSwitchHost: "Switch computer",
    btnConnect: "Connect",
    btnRemove: "Remove",
    btnAddHost: "Add computer",
    btnCancel: "Cancel",
    hostsTitle: "Saved computers",
    hostsEmptyTitle: "Connect to your computer",
    hostsEmptyDesc:
      "Open Settings -> Connect Devices on CodexHost, enable Relay v2, and scan the QR code to open instantly.",
    manualToggle: "Paste link or enter manually",
    pasteLinkLabel: "Paste remote access link",
    pasteLinkPlaceholder: "https://app.chost.dev/#v=2&relay=...&host=...&key=...",
    relayLabel: "Relay URL",
    relayPlaceholder: "https://relay.chost.dev",
    hostLabel: "Computer ID",
    hostPlaceholder: "e.g. abcdef123456...",
    keyLabel: "Access key",
    keyPlaceholder: "Paste key or auto-filled from link",
    nameLabel: "Label (optional)",
    namePlaceholder: "e.g. Office Mac Studio",
    manualSubmit: "Save & Connect",
    invalidForm: "Enter a valid relay URL, computer ID, and access key.",
    parsedHint: "Connection fields parsed from link",
    lastSeen: "Last version v{version}",
    neverConnected: "Not connected yet",
    sourceCdn: "CDN",
    sourceTunnel: "E2EE tunnel",
    bannerReconnecting: "Connection lost. Reconnecting…",
    bannerOffline: "Computer offline. Waiting…",
    bannerAuthError: "Access key invalid. Please re-scan.",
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

      const parsed = new URL(String(url), window.location.href);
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
  navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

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
 * session for environments where Service Worker is unavailable (e.g., iOS Private Browsing,
 * iOS Chrome/Quark/WeChat WKWebView) while static JS/CSS load directly from CDN with SRI.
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

function fetchOverSessionNoSw(session, urlObj, reqInit, reqObj) {
  const method = (reqInit?.method || reqObj?.method || "GET").toUpperCase();
  const rawPathname = urlObj.pathname;
  const path =
    rawPathname === "/__codexhost_app_index__"
      ? "/index.html"
      : rawPathname === "/__codexhost_asset_integrity__"
        ? "/asset-integrity.json"
        : `${rawPathname}${urlObj.search}`;

  const reqHeaders = {};
  const mergedHeaders = new Headers(reqObj?.headers || undefined);
  if (reqInit?.headers) {
    new Headers(reqInit.headers).forEach((val, key) => mergedHeaders.set(key, val));
  }
  mergedHeaders.forEach((value, key) => {
    if (!NO_SW_HOP_BY_HOP.has(key.toLowerCase())) reqHeaders[key] = value;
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

  const readBody = async () => {
    if (method === "GET" || method === "HEAD") return null;
    if (reqInit && reqInit.body !== undefined && reqInit.body !== null) {
      return new Uint8Array(await new Response(reqInit.body).arrayBuffer());
    }
    if (reqObj) {
      return new Uint8Array(await reqObj.clone().arrayBuffer());
    }
    return null;
  };

  return readBody().then(
    (bodyBytes) =>
      new Promise((resolve, reject) => {
        let settled = false;
        let streamController = null;
        let cancelStream = () => {};
        const signal = reqInit?.signal || reqObj?.signal || null;

        cancelStream = session.openHttpStream({
          method,
          path,
          headers: reqHeaders,
          body: bodyBytes,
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
      }),
  );
}

function installNoSwHttpProxy(getSession) {
  if (globalThis.__CODEXHOST_NO_SW_PROXY_INSTALLED__) return;
  globalThis.__CODEXHOST_NO_SW_PROXY_INSTALLED__ = true;

  if (NativeFetch) {
    globalThis.fetch = function ProxiedFetch(input, init) {
      const reqObj = typeof Request !== "undefined" && input instanceof Request ? input : null;
      const rawUrl = reqObj ? reqObj.url : String(input);
      let parsed;
      try {
        parsed = new URL(rawUrl, window.location.href);
      } catch {
        return NativeFetch(input, init);
      }
      const method = (init?.method || reqObj?.method || "GET").toUpperCase();
      if (
        parsed.origin !== window.location.origin ||
        !shouldProxySameOriginPath(parsed.pathname, method)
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

  class TunnelEventSource extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;

    constructor(url, init) {
      super();
      this.CONNECTING = 0;
      this.OPEN = 1;
      this.CLOSED = 2;
      const parsed = new URL(String(url), window.location.href);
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
    const parsed = new URL(String(url), window.location.href);
    if (parsed.origin === window.location.origin) {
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
      // Once all entry scripts finish executing, dismiss the overlay shortly even if the app
      // rendered outside #root or showed its own boot fallback.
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
    this.formError = "";
    this.parsedFromLink = false;
    this.formState = { paste: "", relayUrl: "", hostId: "", key: "", pin: "", label: "" };
    this.view = { kind: "hosts" }; // hosts | connecting | offline | auth-error | error
    this.bannerHost = null;

    this.root = document.getElementById("shell-root");
    this._bindGlobalHandle();
    installWebSocketProxy(() => this.session);
  }

  _bindGlobalHandle() {
    globalThis.__CODEXHOST_RELAY_V2__ = {
      disconnect: () => this.switchHost(),
      switchHost: () => this.switchHost(),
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
      }

      upsertHost({
        ...this.activeProfile,
        lastConnectedAt: Date.now(),
        lastAppVersion: appVersion,
      });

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
    shadow.innerHTML = `
      <style>
        .bar {
          position: fixed;
          top: max(12px, env(safe-area-inset-top));
          left: 50%;
          transform: translateX(-50%);
          z-index: 2147483646;
          display: flex;
          align-items: center;
          gap: 10px;
          max-width: calc(100vw - 24px);
          padding: 8px 12px;
          border-radius: 10px;
          background: rgba(27, 27, 28, 0.94);
          color: #f5f6f7;
          border: 1px solid rgba(255, 255, 255, 0.12);
          box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
          font: 500 13px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          backdrop-filter: blur(10px);
        }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          flex: none;
          background: ${isError ? "#f25a5a" : "#f59e0b"};
        }
        button {
          border: 1px solid rgba(255, 255, 255, 0.18);
          background: rgba(255, 255, 255, 0.08);
          color: #fff;
          border-radius: 7px;
          padding: 4px 10px;
          font: 500 12px/18px inherit;
          cursor: pointer;
          white-space: nowrap;
        }
        button:hover { background: rgba(255, 255, 255, 0.16); }
      </style>
      <div class="bar" role="status">
        <span class="dot"></span>
        <span>${escapeHtml(text)}</span>
        ${!isError ? `<button type="button" id="retry">${escapeHtml(t("bannerRetry"))}</button>` : ""}
        <button type="button" id="switch">${escapeHtml(t("bannerSwitch"))}</button>
      </div>
    `;
    shadow.getElementById("retry")?.addEventListener("click", () => this.session?.retryNow());
    shadow.getElementById("switch")?.addEventListener("click", () => this.switchHost());
  }

  render() {
    if (!this.root) return;
    document.documentElement.lang = currentLang === "zh" ? "zh-CN" : "en";

    const bodyHtml =
      this.view.kind === "hosts"
        ? this._renderHostsView()
        : this.view.kind === "connecting"
          ? this._renderConnectingView()
          : this._renderStatusView();

    this.root.innerHTML = `
      <main class="shell-stage">
        <header class="shell-topbar">
          <div class="brand">
            <span class="brand-mark" aria-hidden="true">${BRAND_SVG}</span>
            <div class="brand-copy">
              <span class="brand-name">CodexHost</span>
              <span class="brand-sub">${escapeHtml(t("brandSub"))}</span>
            </div>
          </div>
          <button type="button" class="ghost-btn lang-btn" data-action="toggle-lang">
            ${escapeHtml(t("langToggle"))}
          </button>
        </header>

        <section class="card" aria-live="polite">
          ${bodyHtml}
        </section>

        <footer class="shell-footer">
          <span class="lock-icon" aria-hidden="true">${LOCK_SVG}</span>
          <span>${escapeHtml(t("securityNote"))}</span>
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

    const headline =
      step === "relay"
        ? t("statusConnecting")
        : step === "handshake"
          ? t("statusHandshaking")
          : this.view.version
            ? this.view.hasCdn
              ? t("statusLoadingCdn", { version: this.view.version })
              : t("statusLoadingTunnel", { version: this.view.version })
            : t("statusLoadingGeneric");

    return `
      <div class="state-head">
        <div class="spinner-ring" aria-hidden="true"></div>
        <div class="state-head-copy">
          <h1 class="card-title">${escapeHtml(headline)}</h1>
          <p class="card-meta tabular">
            ${escapeHtml(profile?.label || shortHostLabel(profile?.hostId))}
            <span class="sep" aria-hidden="true">/</span>
            ${escapeHtml(formatRelayHost(profile?.relayUrl || ""))}
          </p>
        </div>
      </div>

      <ol class="steps" aria-label="Connection progress">
        ${renderStep(t("stepRelay"), relayDone ? "done" : "active")}
        ${renderStep(t("stepHandshake"), handshakeDone ? "done" : step === "handshake" ? "active" : "pending")}
        ${renderStep(
          this.view.version ? `${t("stepLoad")} (v${this.view.version})` : t("stepLoad"),
          step === "load" ? "active" : "pending",
          step === "load" ? (this.view.hasCdn ? t("sourceCdn") : t("sourceTunnel")) : "",
        )}
      </ol>

      <div class="card-actions">
        <button type="button" class="secondary-btn" data-action="switch-host">
          ${escapeHtml(t("btnSwitchHost"))}
        </button>
      </div>
    `;
  }

  _renderStatusView() {
    const profile = this.activeProfile;
    const kind = this.view.kind;
    const isAuth = kind === "auth-error";
    const isOffline = kind === "offline";
    const isDraining = kind === "draining";

    const title = isAuth
      ? t("statusAuthTitle")
      : isOffline
        ? t("statusOfflineTitle")
        : isDraining
          ? t("statusDrainingTitle")
          : this.view.reason === "too-many"
            ? t("statusTooManyTitle")
            : this.view.reason === "sw-unsupported"
              ? t("statusNoSwTitle")
              : kind === "reconnecting"
                ? t("statusReconnectingTitle")
                : t("statusErrorTitle");

    const desc = isAuth ? t("statusAuthDesc") : this._statusDescText();
    const toneClass = isAuth || kind === "error" ? "tone-error" : "tone-warn";

    return `
      <div class="state-head">
        <div class="status-badge ${toneClass}" aria-hidden="true">
          ${isAuth ? KEY_OFF_SVG : isOffline ? CLOUD_OFF_SVG : ALERT_SVG}
        </div>
        <div class="state-head-copy">
          <h1 class="card-title">${escapeHtml(title)}</h1>
          <p class="card-meta tabular">
            ${escapeHtml(profile?.label || shortHostLabel(profile?.hostId))}
            <span class="sep" aria-hidden="true">/</span>
            ${escapeHtml(formatRelayHost(profile?.relayUrl || ""))}
          </p>
        </div>
      </div>

      <p class="state-desc tabular" data-retry-desc>${escapeHtml(desc)}</p>

      <div class="card-actions">
        ${
          !isAuth
            ? `<button type="button" class="primary-btn" data-action="retry-now">
                 ${RETRY_SVG}
                 <span>${escapeHtml(t("btnRetryNow"))}</span>
               </button>`
            : ""
        }
        <button type="button" class="${isAuth ? "primary-btn" : "secondary-btn"}" data-action="switch-host">
          ${escapeHtml(t("btnSwitchHost"))}
        </button>
      </div>
    `;
  }

  _renderHostsView() {
    const hosts = loadSavedHosts();

    const listSection =
      hosts.length > 0
        ? `
          <div class="section-head">
            <h1 class="card-title">${escapeHtml(t("hostsTitle"))}</h1>
            <button type="button" class="ghost-btn" data-action="toggle-manual">
              ${escapeHtml(this.showManualForm ? t("btnCancel") : t("btnAddHost"))}
            </button>
          </div>
          <ul class="host-list">
            ${hosts
              .map(
                (host, idx) => `
              <li class="host-item">
                <div class="host-main">
                  <div class="host-title-row">
                    <span class="host-icon" aria-hidden="true">${COMPUTER_SVG}</span>
                    <span class="host-name">${escapeHtml(host.label || shortHostLabel(host.hostId))}</span>
                  </div>
                  <div class="host-meta tabular">
                    <span>${escapeHtml(formatRelayHost(host.relayUrl))}</span>
                    <span class="sep" aria-hidden="true">/</span>
                    <span>${escapeHtml(host.lastAppVersion ? t("lastSeen", { version: host.lastAppVersion }) : t("neverConnected"))}</span>
                  </div>
                </div>
                <div class="host-actions">
                  <button type="button" class="primary-btn compact-btn" data-action="connect-host" data-idx="${idx}">
                    ${escapeHtml(t("btnConnect"))}
                  </button>
                  <button type="button" class="icon-btn" data-action="remove-host" data-idx="${idx}" aria-label="${escapeHtml(t("btnRemove"))}" title="${escapeHtml(t("btnRemove"))}">
                    ${TRASH_SVG}
                  </button>
                </div>
              </li>`,
              )
              .join("")}
          </ul>
        `
        : `
          <div class="empty-hero">
            <div class="empty-icon" aria-hidden="true">${COMPUTER_SVG}</div>
            <h1 class="card-title">${escapeHtml(t("hostsEmptyTitle"))}</h1>
            <p class="state-desc">${escapeHtml(t("hostsEmptyDesc"))}</p>
          </div>
          ${
            !this.showManualForm
              ? `<div class="card-actions">
                   <button type="button" class="secondary-btn full-btn" data-action="toggle-manual">
                     ${escapeHtml(t("manualToggle"))}
                   </button>
                 </div>`
              : ""
          }
        `;

    const manualForm = this.showManualForm
      ? `
        <form class="manual-form" data-manual-form>
          <label class="field">
            <span class="field-label">${escapeHtml(t("pasteLinkLabel"))}</span>
            <input
              type="text"
              name="paste"
              class="input"
              value="${escapeAttr(this.formState.paste)}"
              placeholder="${escapeAttr(t("pasteLinkPlaceholder"))}"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </label>
          ${this.parsedFromLink ? `<p class="parsed-hint">${CHECK_SVG}<span>${escapeHtml(t("parsedHint"))}</span></p>` : ""}
          <div class="field-grid">
            <label class="field">
              <span class="field-label">${escapeHtml(t("relayLabel"))}</span>
              <input
                type="url"
                name="relayUrl"
                class="input"
                value="${escapeAttr(this.formState.relayUrl)}"
                placeholder="${escapeAttr(t("relayPlaceholder"))}"
                autocomplete="off"
                autocapitalize="none"
                spellcheck="false"
                required
              />
            </label>
            <label class="field">
              <span class="field-label">${escapeHtml(t("hostLabel"))}</span>
              <input
                type="text"
                name="hostId"
                class="input mono"
                value="${escapeAttr(this.formState.hostId)}"
                placeholder="${escapeAttr(t("hostPlaceholder"))}"
                autocomplete="off"
                autocapitalize="none"
                spellcheck="false"
                required
              />
            </label>
          </div>
          <div class="field-grid">
            <label class="field">
              <span class="field-label">${escapeHtml(t("keyLabel"))}</span>
              <input
                type="password"
                name="key"
                class="input mono"
                value="${escapeAttr(this.formState.key)}"
                placeholder="${escapeAttr(t("keyPlaceholder"))}"
                autocomplete="off"
                required
              />
            </label>
            <label class="field">
              <span class="field-label">${escapeHtml(t("nameLabel"))}</span>
              <input
                type="text"
                name="label"
                class="input"
                value="${escapeAttr(this.formState.label)}"
                placeholder="${escapeAttr(t("namePlaceholder"))}"
                autocomplete="off"
              />
            </label>
          </div>
          ${this.formError ? `<p class="form-error" role="alert">${escapeHtml(this.formError)}</p>` : ""}
          <div class="card-actions">
            <button type="submit" class="primary-btn">${escapeHtml(t("manualSubmit"))}</button>
            <button type="button" class="secondary-btn" data-action="toggle-manual">
              ${escapeHtml(t("btnCancel"))}
            </button>
          </div>
        </form>
      `
      : "";

    return `${listSection}${manualForm}`;
  }

  _wireEvents() {
    if (!this.root) return;

    this.root.querySelector('[data-action="toggle-lang"]')?.addEventListener("click", () => {
      currentLang = currentLang === "zh" ? "en" : "zh";
      try {
        localStorage.setItem(LANG_STORAGE_KEY, currentLang);
      } catch {
        // ignore
      }
      this.render();
    });

    this.root.querySelector('[data-action="retry-now"]')?.addEventListener("click", () => {
      this.session?.retryNow();
    });

    this.root.querySelector('[data-action="switch-host"]')?.addEventListener("click", () => {
      this.switchHost();
    });

    this.root.querySelectorAll('[data-action="toggle-manual"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        this.showManualForm = !this.showManualForm;
        this.formError = "";
        this.parsedFromLink = false;
        this.render();
      });
    });

    this.root.querySelectorAll('[data-action="connect-host"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-idx"));
        const hosts = loadSavedHosts();
        if (hosts[idx]) this.connect(hosts[idx]);
      });
    });

    this.root.querySelectorAll('[data-action="remove-host"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-idx"));
        const hosts = loadSavedHosts();
        if (hosts[idx]) {
          removeHost(hosts[idx].hostId, hosts[idx].relayUrl);
          this.render();
        }
      });
    });

    const form = this.root.querySelector("[data-manual-form]");
    if (form) {
      const pasteInput = form.querySelector('input[name="paste"]');
      const relayInput = form.querySelector('input[name="relayUrl"]');
      const hostInput = form.querySelector('input[name="hostId"]');
      const keyInput = form.querySelector('input[name="key"]');
      const labelInput = form.querySelector('input[name="label"]');

      pasteInput?.addEventListener("input", () => {
        const raw = pasteInput.value;
        this.formState.paste = raw;
        const parsed = parseFragmentProfile(raw);
        if (parsed) {
          this.formState.relayUrl = parsed.relayUrl;
          this.formState.hostId = parsed.hostId;
          this.formState.key = parsed.key;
          this.formState.pin = parsed.pin;
          if (parsed.label) this.formState.label = parsed.label;
          this.parsedFromLink = true;
          this.formError = "";
          if (relayInput) relayInput.value = parsed.relayUrl;
          if (hostInput) hostInput.value = parsed.hostId;
          if (keyInput) keyInput.value = parsed.key;
          if (labelInput && parsed.label) labelInput.value = parsed.label;
          this.render();
        }
      });

      for (const [input, field] of [
        [relayInput, "relayUrl"],
        [hostInput, "hostId"],
        [keyInput, "key"],
        [labelInput, "label"],
      ]) {
        input?.addEventListener("input", () => {
          this.formState[field] = input.value;
        });
      }

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const relayUrl = this.formState.relayUrl.trim();
        const hostId = this.formState.hostId.trim();
        const key = this.formState.key.trim();
        const label = this.formState.label.trim();
        const pin = this.formState.pin.trim();

        let validUrl = false;
        try {
          const u = new URL(relayUrl);
          validUrl = ["https:", "http:", "wss:", "ws:"].includes(u.protocol);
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
        this.formError = "";
        this.formState = { paste: "", relayUrl: "", hostId: "", key: "", pin: "", label: "" };
        this.connect(saved);
      });
    }
  }
}

function renderStep(label, status, tag = "") {
  const icon = status === "done" ? CHECK_SVG : status === "active" ? DOT_SVG : CIRCLE_SVG;
  return `
    <li class="step step-${status}">
      <span class="step-icon" aria-hidden="true">${icon}</span>
      <span class="step-label">${escapeHtml(label)}</span>
      ${tag ? `<span class="step-tag">${escapeHtml(tag)}</span>` : ""}
    </li>
  `;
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

/* Monochrome crisp inline SVG icons (per DESIGN.md) */
const BRAND_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2.5"/><path d="M8 20h8M12 16v4"/><path d="M8.5 9.5l2 2-2 2M12.5 13.5h3"/></svg>`;
const LOCK_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;
const CHECK_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
const DOT_SVG = `<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><circle cx="8" cy="8" r="3.5"/></svg>`;
const CIRCLE_SVG = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="4.5"/></svg>`;
const COMPUTER_SVG = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>`;
const TRASH_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></svg>`;
const RETRY_SVG = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>`;
const CLOUD_OFF_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 2l20 20"/><path d="M9.5 5.6A6 6 0 0 1 18 11h.5a3.5 3.5 0 0 1 2.2 6.2"/><path d="M6.3 6.3A5.5 5.5 0 0 0 5 10.5 4 4 0 0 0 6 18h10"/></svg>`;
const KEY_OFF_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.85 12.15L19 4M18 5l2 2M15 8l2 2"/></svg>`;
const ALERT_SVG = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/></svg>`;

if (typeof document !== "undefined" && document.getElementById("shell-root")) {
  const app = new ShellApp();
  app.init();
}
