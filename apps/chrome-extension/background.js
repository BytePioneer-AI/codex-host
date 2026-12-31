import { openInbox, packetsFor } from "./framing.js";

const NATIVE_HOST_NAME = "dev.codexhost.browser";
const STORAGE_INSTANCE_ID_KEY = "codexhost.instanceId";
const STORAGE_SHARED_TABS_KEY = "codexhost.sharedTabIds";
const STORAGE_GROUP_ID_KEY = "codexhost.tabGroupId";
const STORAGE_APP_ICON_KEY = "codexhost.appIcon";
const KEEPALIVE_ALARM = "codexhost-keepalive";
const GROUP_TITLE = "CodexHost";
const GROUP_COLOR = "blue";
const DEBUGGER_PROTOCOL_VERSION = "1.3";
const TOOLBAR_ICONS = new Set(["otter-white", "otter-wave", "otter-midnight"]);

let port = null;
let connected = false;
let webAppUrl = null;
let lastError = null;
let lastConnectedAt = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let instanceId = null;
let codexGroupId = null;
let toolbarIcon = "obsidian";
let toolbarUpdate = Promise.resolve();

let inbox = null;
const sharedTabIds = new Set();
const sharedGenerations = new Map(); // tabId -> monotonic generation counter
const attachedTabs = new Map(); // tabId -> { targetId?: string }
const inFlightAttaches = new Map(); // tabId -> { gen: number, promise: Promise<{ targetId?: string }> }

function bumpShareGeneration(tabId) {
  const next = (sharedGenerations.get(tabId) ?? 0) + 1;
  sharedGenerations.set(tabId, next);
  return next;
}

function isCurrentSharedGeneration(tabId, gen) {
  return sharedTabIds.has(tabId) && (sharedGenerations.get(tabId) ?? 0) === gen;
}

function isShareableUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

function detectBrowserMeta() {
  const ua = navigator.userAgent || "";
  const versionMatch = ua.match(/Chrome\/([\d.]+)/);
  let browserId = "chrome";
  let browserName = "Google Chrome";
  if (/Edg\//i.test(ua)) {
    browserId = "edge";
    browserName = "Microsoft Edge";
  } else if (/OPR\//i.test(ua)) {
    browserId = "opera";
    browserName = "Opera";
  } else if (/Vivaldi\//i.test(ua)) {
    browserId = "vivaldi";
    browserName = "Vivaldi";
  }
  return {
    browserId,
    browserName,
    browserVersion: versionMatch ? versionMatch[1] : "",
    userAgent: ua,
  };
}

async function ensureInitialized() {
  if (instanceId) return;
  const stored = await chrome.storage.local.get([
    STORAGE_INSTANCE_ID_KEY,
    STORAGE_SHARED_TABS_KEY,
    STORAGE_GROUP_ID_KEY,
    STORAGE_APP_ICON_KEY,
  ]);
  // Chrome may start before the local desktop app does.
  updateToolbarIcon(stored[STORAGE_APP_ICON_KEY], false);
  if (typeof stored[STORAGE_INSTANCE_ID_KEY] === "string" && stored[STORAGE_INSTANCE_ID_KEY]) {
    instanceId = stored[STORAGE_INSTANCE_ID_KEY];
  } else {
    instanceId = `ch-${crypto.randomUUID().slice(0, 12)}`;
    await chrome.storage.local.set({ [STORAGE_INSTANCE_ID_KEY]: instanceId });
  }
  if (Array.isArray(stored[STORAGE_SHARED_TABS_KEY])) {
    for (const id of stored[STORAGE_SHARED_TABS_KEY]) {
      if (typeof id === "number" && Number.isInteger(id) && id > 0) sharedTabIds.add(id);
    }
  }
  if (typeof stored[STORAGE_GROUP_ID_KEY] === "number") {
    codexGroupId = stored[STORAGE_GROUP_ID_KEY];
  }
  await pruneMissingSharedTabs();
}

async function persistSharedTabs() {
  await chrome.storage.local.set({
    [STORAGE_SHARED_TABS_KEY]: [...sharedTabIds],
    [STORAGE_GROUP_ID_KEY]: codexGroupId,
  });
}

async function pruneMissingSharedTabs() {
  const allTabs = await chrome.tabs.query({});
  const aliveIds = new Set(allTabs.map((t) => t.id).filter((id) => typeof id === "number"));
  let changed = false;
  for (const id of [...sharedTabIds]) {
    if (!aliveIds.has(id)) {
      sharedTabIds.delete(id);
      bumpShareGeneration(id);
      attachedTabs.delete(id);
      changed = true;
    }
  }
  if (changed) await persistSharedTabs();
}

function notify(method, params) {
  if (connected) sendNative({ method, params });
}

function sendNative(message, destination = port) {
  if (!port || port !== destination) return;
  try {
    for (const frame of packetsFor({ jsonrpc: "2.0", ...message })) {
      port.postMessage(frame);
    }
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    disconnectAndScheduleReconnect();
  }
}

async function collectSharedTabInfos() {
  await pruneMissingSharedTabs();
  const result = [];
  for (const tabId of sharedTabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const attached = attachedTabs.get(tabId);
      result.push({
        tabId,
        url: tab.url || tab.pendingUrl || "",
        title: tab.title || "",
        attached: attached !== undefined,
        inGroup: codexGroupId !== null && tab.groupId === codexGroupId,
        active: Boolean(tab.active),
        ...(attached?.targetId ? { cdpTargetId: attached.targetId } : {}),
      });
    } catch {
      sharedTabIds.delete(tabId);
      attachedTabs.delete(tabId);
    }
  }
  return result;
}

function notifyUiStateChanged() {
  chrome.runtime.sendMessage({ type: "ui:stateChanged" }).catch?.(() => {});
}

function updateToolbarIcon(value, persist = true) {
  const icon = TOOLBAR_ICONS.has(value) ? value : "obsidian";
  // Chrome loads icon files asynchronously. Keep rapid changes in selection order.
  toolbarUpdate = toolbarUpdate
    .then(async () => {
      if (icon !== toolbarIcon) {
        const path =
          icon === "obsidian"
            ? chrome.runtime.getManifest().action.default_icon
            : { 16: `icons/${icon}-16.png`, 32: `icons/${icon}-32.png` };
        await chrome.action.setIcon({ path });
        toolbarIcon = icon;
      }
      // A previous write may have failed after the toolbar already changed.
      if (persist) await chrome.storage.local.set({ [STORAGE_APP_ICON_KEY]: icon });
    })
    .catch(() => {
      // Icon and storage failures must not disconnect shared tabs.
    });
}

async function updateBadge() {
  const count = sharedTabIds.size;
  if (!connected) {
    await chrome.action.setBadgeText({ text: count > 0 ? "!" : "" });
    await chrome.action.setBadgeBackgroundColor({ color: "#6b7280" });
    notifyUiStateChanged();
    return;
  }
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
  notifyUiStateChanged();
}

async function pushSharedTabs() {
  const tabs = await collectSharedTabInfos();
  await updateBadge();
  notify("tabs.replace", { tabs });
}

async function addTabToCodexGroup(tabId, windowId) {
  if (!chrome.tabs.group) return;
  try {
    if (codexGroupId !== null) {
      try {
        await chrome.tabs.group({ groupId: codexGroupId, tabIds: [tabId] });
        return;
      } catch {
        codexGroupId = null;
      }
    }
    const groupId = await chrome.tabs.group({
      ...(typeof windowId === "number" ? { createProperties: { windowId } } : {}),
      tabIds: [tabId],
    });
    codexGroupId = groupId;
    await chrome.tabGroups
      ?.update?.(groupId, { title: GROUP_TITLE, color: GROUP_COLOR })
      .catch?.(() => {});
  } catch {
    // Grouping is optional visual polish; sharing still works without it.
  }
}

async function attachDebugger(tabId) {
  if (!sharedTabIds.has(tabId)) {
    throw new Error(`Tab ${tabId} is not shared with CodexHost.`);
  }
  const gen = sharedGenerations.get(tabId) ?? 0;
  const inflight = inFlightAttaches.get(tabId);
  if (inflight) {
    if (inflight.gen === gen) return await inflight.promise;
    await inflight.promise.catch(() => {});
    if (!isCurrentSharedGeneration(tabId, gen)) {
      throw new Error(`Tab ${tabId} is not shared with CodexHost.`);
    }
  }
  const existing = attachedTabs.get(tabId);
  if (existing) return existing;

  const promise = (async () => {
    let attachedByCall = false;
    try {
      await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
      attachedByCall = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/Another debugger is already attached/i.test(message)) {
        throw error;
      }
    }

    if (!isCurrentSharedGeneration(tabId, gen)) {
      if (attachedByCall) {
        attachedTabs.delete(tabId);
        await chrome.debugger.detach({ tabId }).catch(() => {});
      }
      throw new Error(`Tab ${tabId} was unshared while attaching debugger.`);
    }

    let targetId;
    try {
      const info = await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo", {});
      if (info && info.targetInfo && typeof info.targetInfo.targetId === "string") {
        targetId = info.targetInfo.targetId;
      }
    } catch {
      // Optional targetId probe.
    }

    if (!isCurrentSharedGeneration(tabId, gen)) {
      attachedTabs.delete(tabId);
      await chrome.debugger.detach({ tabId }).catch(() => {});
      throw new Error(`Tab ${tabId} was unshared while attaching debugger.`);
    }

    const state = { targetId };
    attachedTabs.set(tabId, state);
    return state;
  })();

  const entry = { gen, promise };
  inFlightAttaches.set(tabId, entry);
  try {
    return await promise;
  } finally {
    if (inFlightAttaches.get(tabId) === entry) {
      inFlightAttaches.delete(tabId);
    }
  }
}

async function detachDebugger(tabId) {
  const inflight = inFlightAttaches.get(tabId);
  if (inflight) {
    await inflight.promise.catch(() => {});
  }
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Already detached or tab closed.
  }
}

async function shareTab(tabId) {
  await ensureInitialized();
  const tab = await chrome.tabs.get(tabId);
  if (!isShareableUrl(tab.url || tab.pendingUrl || "")) {
    throw new Error("Only http:// and https:// pages can be shared with CodexHost.");
  }
  if (!sharedTabIds.has(tabId)) {
    bumpShareGeneration(tabId);
    sharedTabIds.add(tabId);
  }
  await addTabToCodexGroup(tabId, tab.windowId);
  await persistSharedTabs();
  await pushSharedTabs();
  return await collectSharedTabInfos();
}

async function unshareTab(tabId) {
  await ensureInitialized();
  sharedTabIds.delete(tabId);
  bumpShareGeneration(tabId);
  await detachDebugger(tabId);
  try {
    await chrome.tabs.ungroup?.([tabId]);
  } catch {
    // Ignore if already ungrouped.
  }
  await persistSharedTabs();
  notify("tabs.removed", { tabId });
  await pushSharedTabs();
  return await collectSharedTabInfos();
}

async function handleRequest(destination, id, method, params) {
  try {
    let result = {};
    if (method === "session.ping") return sendNative({ id, result }, destination);
    if (method === "tabs.list") {
      result = { tabs: await collectSharedTabInfos() };
    } else if (method === "tabs.create") {
      const url = typeof params?.url === "string" && params.url ? params.url : "about:blank";
      const active = params?.active !== false;
      const tab = await chrome.tabs.create({ url, active });
      if (typeof tab.id !== "number") throw new Error("Failed to create Chrome tab.");
      bumpShareGeneration(tab.id);
      sharedTabIds.add(tab.id);
      await addTabToCodexGroup(tab.id, tab.windowId);
      await persistSharedTabs();
      const attached = await attachDebugger(tab.id);
      await updateBadge();
      result = {
        tabId: tab.id,
        tab: {
          tabId: tab.id,
          url: tab.url || tab.pendingUrl || url,
          title: tab.title || "",
          attached: true,
          inGroup: true,
          active,
          ...(attached.targetId ? { cdpTargetId: attached.targetId } : {}),
        },
      };
    } else if (method === "tabs.activate") {
      const tabId = Number(params?.tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (typeof tab?.windowId === "number") {
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      }
      result = { ok: true };
    } else if (method === "tabs.close") {
      const tabId = Number(params?.tabId);
      sharedTabIds.delete(tabId);
      bumpShareGeneration(tabId);
      await detachDebugger(tabId);
      await persistSharedTabs();
      await chrome.tabs.remove(tabId).catch(() => {});
      await updateBadge();
      result = { ok: true };
    } else if (method === "cdp.attach") {
      const tabId = Number(params?.tabId);
      const state = await attachDebugger(tabId);
      result = { ok: true, ...(state.targetId ? { targetId: state.targetId } : {}) };
    } else if (method === "cdp.detach") {
      const tabId = Number(params?.tabId);
      await detachDebugger(tabId);
      result = { ok: true };
    } else if (method === "cdp.send") {
      const tabId = Number(params?.tabId);
      const cdpMethod = String(params?.method || "");
      const cdpParams = params?.params && typeof params.params === "object" ? params.params : {};
      const childSessionId =
        typeof params?.sessionId === "string" && params.sessionId ? params.sessionId : undefined;
      if (!attachedTabs.has(tabId)) {
        await attachDebugger(tabId);
      }
      const debuggee = childSessionId ? { tabId, sessionId: childSessionId } : { tabId };
      const response = await chrome.debugger.sendCommand(debuggee, cdpMethod, cdpParams);
      result = response && typeof response === "object" ? response : {};
    } else {
      return sendNative(
        { id, error: { code: -32601, message: `Unknown browser method: ${method}` } },
        destination,
      );
    }
    sendNative({ id, result }, destination);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendNative({ id, error: { code: -32000, message } }, destination);
  }
}

function handleNativeMessage(message) {
  if (!message) return;
  const { jsonrpc, id, method, params, error, result } = message;
  if (jsonrpc !== "2.0") throw new Error("Expected JSON-RPC 2.0");
  if (method === "host.offline") throw new Error(params?.reason || "CodexHost is not running.");
  if (id === "register" && !method && !connected) {
    if (error) throw new Error(`${error.code}: ${error.message}`);
    if (result?.protocolVersion !== 2 || result.instanceId !== instanceId)
      throw new Error("Invalid bridge registration");
    connected = true;
    lastError = null;
    lastConnectedAt = Date.now();
    reconnectAttempt = 0;
    void updateBadge();
    return;
  }
  if (!connected) return;
  if (method === "bridge.syncState" && id === undefined) {
    webAppUrl = typeof params?.webAppUrl === "string" ? params.webAppUrl : null;
    notifyUiStateChanged();
  } else if (method === "bridge.syncAppIcon" && id === undefined) {
    updateToolbarIcon(params?.appIcon);
  } else if (typeof method === "string" && (typeof id === "number" || typeof id === "string")) {
    void handleRequest(port, id, method, params ?? {});
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delayMs = Math.min(30_000, 1_500 * Math.pow(1.6, Math.min(reconnectAttempt, 8)));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectNativeHost();
  }, delayMs);
}

function disconnectAndScheduleReconnect() {
  const previous = port;
  port = null;
  previous?.disconnect();
  connected = false;
  webAppUrl = null;
  inbox?.dispose();
  inbox = null;
  void updateBadge();
  scheduleReconnect();
}

async function connectNativeHost() {
  await ensureInitialized();
  if (port) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  let nextPort = null;
  try {
    nextPort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port = nextPort;
    inbox = openInbox();
    nextPort.onMessage.addListener((msg) => {
      if (port !== nextPort) return;
      try {
        handleNativeMessage(inbox.accept(msg));
      } catch (error) {
        lastError = error.message;
        disconnectAndScheduleReconnect();
      }
    });
    nextPort.onDisconnect.addListener(() => {
      const runtimeError = chrome.runtime.lastError?.message;
      if (port !== nextPort) return;
      if (runtimeError) lastError = runtimeError;
      port = null;
      disconnectAndScheduleReconnect();
    });
    const sharedTabs = await collectSharedTabInfos();
    sendNative(
      {
        id: "register",
        method: "session.register",
        params: {
          protocolVersion: 2,
          instanceId,
          ...detectBrowserMeta(),
          profileName: "Default",
          extensionVersion: chrome.runtime.getManifest().version || "0.1.0",
          extensionId: chrome.runtime.id,
          sharedTabs,
        },
      },
      nextPort,
    );
  } catch (error) {
    if (port !== nextPort) return;
    lastError = error instanceof Error ? error.message : String(error);
    disconnectAndScheduleReconnect();
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== "number" || !connected) return;
  notify("cdp.event", {
    tabId: source.tabId,
    method,
    params: params || {},
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source.tabId !== "number") return;
  attachedTabs.delete(source.tabId);
  if (connected) {
    notify("debugger.detached", { tabId: source.tabId, reason: reason || "detached" });
  }
  void updateBadge();
});

chrome.tabs.onActivated.addListener(() => {
  notifyUiStateChanged();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.url || changeInfo.title || changeInfo.status === "complete")) {
    notifyUiStateChanged();
  }
  if (!sharedTabIds.has(tabId)) return;
  if (!changeInfo.url && !changeInfo.title && changeInfo.status !== "complete") return;
  const attached = attachedTabs.get(tabId);
  if (connected) {
    notify("tabs.updated", {
      tab: {
        tabId,
        url: tab.url || tab.pendingUrl || "",
        title: tab.title || "",
        attached: attached !== undefined,
        inGroup: codexGroupId !== null && tab.groupId === codexGroupId,
        active: Boolean(tab.active),
        ...(attached?.targetId ? { cdpTargetId: attached.targetId } : {}),
      },
    });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (!sharedTabIds.has(tabId)) return;
  sharedTabIds.delete(tabId);
  bumpShareGeneration(tabId);
  attachedTabs.delete(tabId);
  void persistSharedTabs();
  notify("tabs.removed", { tabId });
  void updateBadge();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM && !port) {
    void connectNativeHost();
  }
});

function configureSidePanelBehavior() {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch?.(() => {});
}

chrome.action?.onClicked?.addListener((tab) => {
  if (typeof tab?.windowId === "number") {
    chrome.sidePanel?.open?.({ windowId: tab.windowId }).catch?.(() => {});
  }
});

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanelBehavior();
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connectNativeHost();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanelBehavior();
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  void connectNativeHost();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    await ensureInitialized();
    try {
      if (message?.type === "popup:getState") {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const sharedTabs = await collectSharedTabInfos();
        sendResponse({
          ok: true,
          connected,
          webAppUrl,
          lastError,
          lastConnectedAt,
          instanceId,
          extensionId: chrome.runtime.id,
          activeTab: activeTab
            ? {
                tabId: activeTab.id,
                url: activeTab.url || activeTab.pendingUrl || "",
                title: activeTab.title || "",
                shareable: isShareableUrl(activeTab.url || activeTab.pendingUrl || ""),
                shared: typeof activeTab.id === "number" && sharedTabIds.has(activeTab.id),
              }
            : null,
          sharedTabs,
        });
        return;
      }
      if (message?.type === "popup:shareTab" && typeof message.tabId === "number") {
        const sharedTabs = await shareTab(message.tabId);
        sendResponse({ ok: true, sharedTabs });
        return;
      }
      if (message?.type === "popup:unshareTab" && typeof message.tabId === "number") {
        const sharedTabs = await unshareTab(message.tabId);
        sendResponse({ ok: true, sharedTabs });
        return;
      }
      if (message?.type === "popup:focusTab" && typeof message.tabId === "number") {
        const tab = await chrome.tabs.update(message.tabId, { active: true });
        if (typeof tab?.windowId === "number") {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }
        sendResponse({ ok: true });
        return;
      }
      if (message?.type === "popup:reconnect") {
        reconnectAttempt = 0;
        disconnectAndScheduleReconnect();
        await connectNativeHost();
        sendResponse({ ok: true, connected, lastError });
        return;
      }
      sendResponse({ ok: false, error: "Unknown popup message." });
    } catch (error) {
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  })();
  return true;
});

configureSidePanelBehavior();
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
void connectNativeHost();
